import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import { encodeRowPayload } from "@nexiq/shared/db";
import { ProjectManager } from "./projectManager.js";
import {
  computeChangeImpact,
  isTestFilePath,
  resolveChangeImpactSeed,
  type ChangeImpactOptions,
  type ChangeImpactSeed,
  type ImpactSource,
} from "./changeImpact.js";

vi.mock("@parcel/watcher", () => ({
  subscribe: vi.fn(async () => ({ unsubscribe: vi.fn(async () => {}) })),
}));

// Analysis is not under test: the DBs are seeded by hand with the analyser's
// real schema and `analyzeProject` is a no-op.
vi.mock("@nexiq/analyser", () => ({
  analyzeProject: vi.fn(async () => ({ src: "", files: {}, edges: [] })),
  readMemoryBudget: vi.fn(() => ({
    totalMB: 8192,
    totalWorkers: 4,
    parentHeapMB: 512,
    workerHeapMB: 1024,
    gcInterval: 0,
  })),
  discoverWorkspacePackages: vi.fn(() => []),
  getWorkspacePatterns: vi.fn(() => []),
}));

interface SeedEntitySpec {
  entityId: string;
  symbolId?: string;
  name: string;
  kind: string;
  file: string;
  line?: number;
  column?: number;
  data?: Record<string, unknown>;
  rawData?: string;
}

interface SeedExportSpec {
  file: string;
  exportId: string;
  name: string;
  isDefault?: boolean;
}

interface SeedBlobSpec {
  file: string;
  data?: unknown;
  raw?: string;
}

interface SeedRelationSpec {
  from: string;
  to: string;
  kind: string;
  line?: number;
  column?: number;
  file?: string;
  data?: Record<string, unknown>;
}

/** Relations endpoints are id_map integers (schema v21); intern text ids. */
function internId(db: Database.Database, txt: string): number {
  const row = db
    .prepare("SELECT n FROM id_map WHERE txt = ?")
    .get(txt) as { n: number } | undefined;
  if (row) return row.n;
  return Number(
    db.prepare("INSERT INTO id_map (txt) VALUES (?)").run(txt).lastInsertRowid,
  );
}

function createFixtureDb(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const schema = new SqliteDB(dbPath);
  schema.close();
  return new Database(dbPath);
}

function seedFixture(
  dbPath: string,
  entities: SeedEntitySpec[],
  relations: SeedRelationSpec[],
): void {
  const db = createFixtureDb(dbPath);
  db.exec(`
    CREATE TABLE routes (
      id TEXT PRIMARY KEY,
      framework TEXT NOT NULL,
      path_pattern TEXT NOT NULL,
      route_type TEXT NOT NULL,
      route_kind TEXT NOT NULL,
      file_path TEXT,
      component_symbol_id TEXT,
      parent_route_id TEXT,
      params TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      data_json TEXT
    );
  `);

  const fileIds = new Map<string, number>();
  const scopeIds = new Map<string, number>();
  const entityIds = new Map<string, string>();

  const ensureFile = (file: string): { fileId: number; scopeId: number } => {
    const existing = fileIds.get(file);
    if (existing !== undefined) {
      return { fileId: existing, scopeId: scopeIds.get(file)! };
    }
    const info = db
      .prepare("INSERT INTO files (path, hash, fingerprint) VALUES (?, '', '')")
      .run(file);
    const scopeId = internId(db, `scope:${file}`);
    db.prepare(
      "INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')",
    ).run(scopeId, Number(info.lastInsertRowid));
    fileIds.set(file, Number(info.lastInsertRowid));
    scopeIds.set(file, scopeId);
    return { fileId: Number(info.lastInsertRowid), scopeId };
  };

  for (const spec of entities) {
    const { scopeId } = ensureFile(spec.file);
    db.prepare(
      `INSERT INTO entities (id, scope_id, kind, name, line, "column", data_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      internId(db, spec.entityId),
      scopeId,
      spec.kind,
      spec.name,
      spec.line ?? 1,
      spec.column ?? 1,
      spec.rawData ?? (spec.data ? JSON.stringify(spec.data) : null),
    );
    if (spec.symbolId) {
      db.prepare(
        "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
      ).run(
        internId(db, spec.symbolId),
        internId(db, spec.entityId),
        scopeId,
        spec.name,
      );
    }
    entityIds.set(spec.name, spec.entityId);
  }

  // An alias symbol on the same entity: name resolution must collapse it.
  const buttonScope = scopeIds.get("/src/Button.tsx");
  if (buttonScope) {
    db.prepare(
      "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
    ).run(
      internId(db, "sym-button-alt"),
      internId(db, "ent-button"),
      buttonScope,
      "Button",
    );
  }

  for (const rel of relations) {
    const from = entityIds.get(rel.from) ?? rel.from;
    const to = entityIds.get(rel.to) ?? rel.to;
    db.prepare(
      `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column", data_json, label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rel.file ? ensureFile(rel.file).fileId : null,
      internId(db, from),
      internId(db, to),
      rel.kind,
      rel.line ?? 1,
      rel.column ?? 1,
      rel.data ? encodeRowPayload(JSON.stringify(rel.data)) : null,
      typeof rel.data?.displayLabel === "string"
        ? rel.data.displayLabel
        : typeof rel.data?.name === "string"
          ? rel.data.name
          : null,
    );
  }
  db.close();
}

function seedExtras(
  dbPath: string,
  exports: SeedExportSpec[] = [],
  blobs: SeedBlobSpec[] = [],
): void {
  const db = new Database(dbPath);
  const fileId = db.prepare("SELECT id FROM files WHERE path = ?");
  const scopeId = db.prepare(
    "SELECT id FROM scopes WHERE file_id = ? AND kind = 'module' LIMIT 1",
  );
  for (const spec of exports) {
    const file = fileId.get(spec.file) as { id: number } | undefined;
    if (!file) throw new Error(`Unknown export file ${spec.file}`);
    const scope = scopeId.get(file.id) as { id: string } | undefined;
    if (!scope) throw new Error(`Missing module scope for ${spec.file}`);
    db.prepare(
      `INSERT OR REPLACE INTO exports
         (id, scope_id, symbol_id, entity_id, name, is_default, export_kind)
       VALUES (?, ?, NULL, ?, ?, ?, 'value')`,
    ).run(
      internId(db, spec.exportId),
      scope.id,
      internId(db, spec.exportId),
      spec.name,
      spec.isDefault ? 1 : 0,
    );
  }
  for (const spec of blobs) {
    db.prepare(
      "INSERT OR REPLACE INTO file_blobs (path, data_json) VALUES (?, ?)",
    ).run(spec.file, spec.raw ?? JSON.stringify(spec.data));
  }
  db.close();
}

const ENTITIES: SeedEntitySpec[] = [
  { entityId: "ent-button", symbolId: "sym-button", name: "Button", kind: "component", file: "/src/Button.tsx" },
  { entityId: "ent-app", symbolId: "sym-app", name: "App", kind: "component", file: "/src/App.tsx" },
  { entityId: "ent-card", symbolId: "sym-card", name: "Card", kind: "component", file: "/src/Card.tsx" },
  { entityId: "ent-dep", symbolId: "sym-dep", name: "Dep", kind: "component", file: "/src/Dep.tsx" },
  { entityId: "ent-zone", symbolId: "sym-zone", name: "Zone", kind: "variable", file: "/src/Zone.tsx" },
  { entityId: "ent-layout", symbolId: "sym-layout", name: "Layout", kind: "component", file: "/src/Layout.tsx" },
  { entityId: "ent-page", symbolId: "sym-page", name: "Page", kind: "component", file: "/src/Page.tsx" },
  { entityId: "ent-shell", symbolId: "sym-shell", name: "Shell", kind: "component", file: "/src/Shell.tsx" },
  { entityId: "ent-test", symbolId: "sym-test", name: "ButtonTest", kind: "component", file: "/src/Button.test.tsx" },
  { entityId: "ent-cycle-a", symbolId: "sym-cycle-a", name: "CycleA", kind: "function", file: "/src/cycle.ts" },
  { entityId: "ent-cycle-b", symbolId: "sym-cycle-b", name: "CycleB", kind: "function", file: "/src/cycle.ts" },
  { entityId: "ent-anon", name: "Anon", kind: "function", file: "/src/cycle.ts" },
  { entityId: "ent-dup-1", symbolId: "sym-dup-1", name: "Dup", kind: "component", file: "/src/One.tsx" },
  { entityId: "ent-dup-2", symbolId: "sym-dup-2", name: "Dup", kind: "component", file: "/src/Two.tsx" },
  ...Array.from({ length: 12 }, (_, index) => ({
    entityId: `ent-widget-${index}`,
    symbolId: `sym-widget-${index}`,
    name: `Widget${String(index + 1).padStart(2, "0")}`,
    kind: "component",
    file: `/src/Widget${index}.tsx`,
  })),
];

// Edges follow the analyzer's real direction: `render`, `import`, `dependency`
// and `usage-read` store the consumed endpoint in `from_id` and the consumer in
// `to_id`; `usage-call` (and the other consumer-oriented kinds) store the
// consumer in `from_id`. `App` renders `Button` means `Button -> App`.
const RELATIONS: SeedRelationSpec[] = [
  { from: "Button", to: "App", kind: "render", line: 10, column: 5 },
  { from: "Button", to: "Card", kind: "usage-read", line: 20, column: 3 },
  { from: "Button", to: "Dep", kind: "dependency", line: 5, column: 1 },
  { from: "Button", to: "Zone", kind: "import", line: 0, column: -1 },
  { from: "ButtonTest", to: "Button", kind: "usage-call" },
  { from: "App", to: "Layout", kind: "render" },
  { from: "Layout", to: "Page", kind: "render" },
  // Diamond: App and Card both reach Shell.
  { from: "App", to: "Shell", kind: "render" },
  { from: "Card", to: "Shell", kind: "usage-read" },
  { from: "CycleB", to: "CycleA", kind: "usage-call" },
  { from: "CycleA", to: "CycleB", kind: "usage-call" },
  { from: "Anon", to: "CycleA", kind: "usage-call" },
];

const OPTIONS: ChangeImpactOptions = {
  maxDepth: 5,
  kinds: [
    "render",
    "import",
    "dependency",
    "re-export",
    "dynamic-import",
    "usage-read",
    "usage-call",
    "usage-write",
    "usage-render-call",
  ],
  includeTests: false,
  includeRoutes: false,
  limit: 200,
};

function resolveSeed(sources: ImpactSource[], symbol: string): ChangeImpactSeed {
  const resolution = resolveChangeImpactSeed(sources, { symbol });
  if ("error" in resolution) throw new Error(resolution.error);
  return resolution.seed;
}

describe("changeImpact", () => {
  let tmpRoot: string;
  let dbPath: string;
  let sources: ImpactSource[];

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-change-impact-"));
    dbPath = path.join(tmpRoot, "project.sqlite");
    seedFixture(dbPath, ENTITIES, RELATIONS);
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, file_path, component_symbol_id)
       VALUES ('r1', 'react-router', '/button', 'page', 'component', '/src/routes.tsx', 'sym-button')`,
    ).run();
    db.prepare(
      `INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, file_path, component_symbol_id)
       VALUES ('r2', 'react-router', '/app', 'page', 'component', '/src/routes.tsx', 'sym-app')`,
    ).run();
    db.prepare(
      `INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, file_path, component_symbol_id)
       VALUES ('r3', 'react-router', '/fileless', 'page', 'component', NULL, 'sym-button')`,
    ).run();
    db.close();
    sources = [
      {
        db: new Database(dbPath, { readonly: true }),
        dbPath,
        mapFile: (file) => file,
      },
    ];
  });

  afterEach(() => {
    for (const db of new Set(sources.map((source) => source.db))) db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("resolves the seed by exact symbol name and reports distance plus via chains", () => {
    const seed = resolveSeed(sources, "Button");
    expect(seed.symbolId).toBe("sym-button");
    expect(seed.name).toBe("Button");

    const result = computeChangeImpact(sources, seed, OPTIONS);

    expect(result.seed).toMatchObject({
      symbolId: "sym-button",
      distance: 0,
      via: "",
    });
    expect(result.affected.map((row) => [row.name, row.distance, row.via])).toEqual([
      ["App", 1, "render"],
      ["Card", 1, "usage-read"],
      ["Dep", 1, "dependency"],
      ["Zone", 1, "import"],
      ["Layout", 2, "render<-render"],
      ["Shell", 2, "render<-render"],
      ["Page", 3, "render<-render<-render"],
    ]);
    expect(result.truncated).toBe(false);
    expect(result.total).toBe(7);
    expect(result.completeness).toBe("partial");
    expect(result.partialReason).toContain("may be incomplete");
    expect(result.partialReason).toContain("dynamic imports");
  });

  it("maps 0/-1 location sentinels back to null", () => {
    const seed = resolveSeed(sources, "Button");
    const result = computeChangeImpact(sources, seed, OPTIONS);
    const zone = result.affected.find((row) => row.name === "Zone");
    expect(zone?.line).toBeNull();
    expect(zone?.column).toBeNull();

    const app = result.affected.find((row) => row.name === "App");
    expect(app?.line).toBe(10);
    expect(app?.column).toBe(5);
  });

  it("filters by relation kind", () => {
    const seed = resolveSeed(sources, "Button");
    const result = computeChangeImpact(sources, seed, {
      ...OPTIONS,
      kinds: ["render"],
    });
    expect(result.affected.map((row) => row.name)).toEqual([
      "App",
      "Layout",
      "Shell",
      "Page",
    ]);
  });

  it("respects maxDepth", () => {
    const seed = resolveSeed(sources, "Button");
    const result = computeChangeImpact(sources, seed, {
      ...OPTIONS,
      maxDepth: 1,
    });
    expect(result.affected.map((row) => row.name)).toEqual([
      "App",
      "Card",
      "Dep",
      "Zone",
    ]);
  });

  it("truncates at limit and marks the result partial", () => {
    const seed = resolveSeed(sources, "Button");
    const result = computeChangeImpact(sources, seed, {
      ...OPTIONS,
      limit: 2,
    });
    expect(result.truncated).toBe(true);
    expect(result.affected).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.partialReason).toContain("truncated at limit 2");
  });

  it("excludes test files unless includeTests is set", () => {
    const seed = resolveSeed(sources, "Button");
    const withoutTests = computeChangeImpact(sources, seed, OPTIONS);
    expect(withoutTests.affected.map((row) => row.name)).not.toContain(
      "ButtonTest",
    );

    const withTests = computeChangeImpact(sources, seed, {
      ...OPTIONS,
      includeTests: true,
    });
    expect(withTests.affected.map((row) => row.name)).toContain("ButtonTest");
    expect(withTests.total).toBe(8);
  });

  it("survives cycles and falls back to entity identity without a symbol", () => {
    const seed = resolveSeed(sources, "CycleA");
    const result = computeChangeImpact(sources, seed, OPTIONS);
    expect(result.affected.map((row) => [row.name, row.symbolId])).toEqual([
      ["Anon", "ent-anon"],
      ["CycleB", "sym-cycle-b"],
    ]);
    expect(result.affected[0]!.distance).toBe(1);
  });

  it("never walks render/usage-read edges toward the seed's children", () => {
    const result = computeChangeImpact(
      sources,
      resolveSeed(sources, "App"),
      OPTIONS,
    );
    expect(result.affected.map((row) => row.name)).toEqual([
      "Layout",
      "Shell",
      "Page",
    ]);
    expect(result.affected.map((row) => row.name)).not.toContain("Button");
  });

  it("walks consumer-oriented kinds backward and resolves import bindings", () => {
    const kindsDbPath = path.join(tmpRoot, "kinds.sqlite");
    seedFixture(
      kindsDbPath,
      [
        { entityId: "ent-target", symbolId: "sym-target", name: "Target", kind: "component", file: "/src/Target.tsx" },
        { entityId: "ent-caller", symbolId: "sym-caller", name: "Caller", kind: "function", file: "/src/Caller.ts" },
        { entityId: "ent-renderer", symbolId: "sym-renderer", name: "Renderer", kind: "component", file: "/src/Renderer.tsx" },
        { entityId: "ent-writer", symbolId: "sym-writer", name: "Writer", kind: "function", file: "/src/Writer.ts" },
        { entityId: "ent-dependent", symbolId: "sym-dependent", name: "Dependent", kind: "component", file: "/src/Dependent.tsx" },
        { entityId: "ent-wrapper", symbolId: "sym-wrapper", name: "Wrapper", kind: "component", file: "/src/Wrapper.tsx" },
        { entityId: "ent-screen", symbolId: "sym-screen", name: "Screen", kind: "component", file: "/src/Screen.tsx" },
      ],
      [
        // Consumer stored in `from_id`.
        { from: "Caller", to: "Target", kind: "usage-call" },
        { from: "Renderer", to: "Target", kind: "usage-render-call" },
        { from: "Writer", to: "Target", kind: "usage-write" },
        { from: "Wrapper", to: "Target", kind: "usage-render-call" },
        // Consumed symbol stored in `from_id`.
        { from: "Target", to: "Dependent", kind: "dependency" },
        { from: "Wrapper", to: "Screen", kind: "render" },
      ],
    );
    const writer = new Database(kindsDbPath);
    writer
      .prepare(
        `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column")
         VALUES (NULL, ?, ?, 'import', 1, 1)`,
      )
      // Real analyzer shape: imported export -> `symbol:import:<file>:<name>`.
      .run(
        internId(writer, "ent-target"),
        internId(writer, "symbol:import:/src/Importer.ts:Target"),
      );
    writer
      .prepare(
        `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column")
         VALUES (NULL, ?, ?, 're-export', 1, 1)`,
      )
      // Unresolvable barrel with no relation file: skipped rather than reported
      // with an empty path.
      .run(
        internId(writer, "symbol:re-export:/src/index.ts:Target"),
        internId(writer, "ent-target"),
      );
    writer.close();

    const kindsSource: ImpactSource = {
      db: new Database(kindsDbPath, { readonly: true }),
      dbPath: kindsDbPath,
      mapFile: (file) => file,
    };
    const result = computeChangeImpact(
      [kindsSource],
      resolveSeed([kindsSource], "Target"),
      OPTIONS,
    );
    kindsSource.db.close();

    expect(
      result.affected.map((row) => [
        row.name,
        row.kind,
        row.distance,
        row.via,
        row.file,
      ]),
    ).toEqual([
      ["Caller", "function", 1, "usage-call", "/src/Caller.ts"],
      ["Dependent", "component", 1, "dependency", "/src/Dependent.tsx"],
      ["Target", "import", 1, "import", "/src/Importer.ts"],
      ["Renderer", "component", 1, "usage-render-call", "/src/Renderer.tsx"],
      ["Wrapper", "component", 1, "usage-render-call", "/src/Wrapper.tsx"],
      ["Writer", "function", 1, "usage-write", "/src/Writer.ts"],
      ["Screen", "component", 2, "usage-render-call<-render", "/src/Screen.tsx"],
    ]);
  });

  it("follows dynamic-import relations into loaded files", () => {
    const dynamicDbPath = path.join(tmpRoot, "dynamic.sqlite");
    seedFixture(
      dynamicDbPath,
      [
        { entityId: "ent-lazy", symbolId: "sym-lazy", name: "Lazy", kind: "component", file: "/src/Lazy.tsx" },
        { entityId: "ent-app", symbolId: "sym-app", name: "App", kind: "component", file: "/src/App.tsx" },
        { entityId: "ent-layout", symbolId: "sym-layout", name: "Layout", kind: "component", file: "/src/Layout.tsx" },
      ],
      [{ from: "App", to: "Layout", kind: "render" }],
    );
    const writer = new Database(dynamicDbPath);
    const insert = writer.prepare(
      `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column")
       VALUES (NULL, ?, ?, 'dynamic-import', 1, 1)`,
    );
    // Entity-owned import and a module-scope import of the same file.
    insert.run(internId(writer, "ent-app"), internId(writer, "/src/Lazy.tsx"));
    insert.run(
      internId(writer, "scope:module:/src/Loader.ts"),
      internId(writer, "/src/Lazy.tsx"),
    );
    writer.close();

    const dynamicSource: ImpactSource = {
      db: new Database(dynamicDbPath, { readonly: true }),
      dbPath: dynamicDbPath,
      mapFile: (file) => file,
    };
    const seed = resolveSeed([dynamicSource], "Lazy");
    const result = computeChangeImpact([dynamicSource], seed, OPTIONS);
    dynamicSource.db.close();

    expect(result.affected).toEqual([
      expect.objectContaining({
        name: "App",
        kind: "component",
        file: "/src/App.tsx",
        distance: 1,
        via: "dynamic-import",
      }),
      expect.objectContaining({
        name: "/src/Loader.ts",
        kind: "module",
        file: "/src/Loader.ts",
        distance: 1,
        via: "dynamic-import",
      }),
      expect.objectContaining({
        name: "Layout",
        distance: 2,
        via: "dynamic-import<-render",
      }),
    ]);

    const withoutDynamic = computeChangeImpact(
      [
        {
          db: new Database(dynamicDbPath, { readonly: true }),
          dbPath: dynamicDbPath,
          mapFile: (file) => file,
        },
      ],
      seed,
      { ...OPTIONS, kinds: ["render"] },
    );
    expect(withoutDynamic.affected).toEqual([]);
    expect(withoutDynamic.partialReason).toContain("No incoming relations");
  });

  it("groups affected files by max distance", () => {
    const seed = resolveSeed(sources, "Button");
    const result = computeChangeImpact(sources, seed, OPTIONS);
    expect(result.files[0]).toEqual({
      file: "/src/App.tsx",
      maxDistance: 1,
      count: 1,
    });
    expect(result.files.find((row) => row.file === "/src/Page.tsx")?.maxDistance).toBe(3);
  });

  it("appends route hits for the seed and affected components", () => {
    const seed = resolveSeed(sources, "Button");
    const emptyPath = path.join(tmpRoot, "empty.sqlite");
    const emptyDb = createFixtureDb(emptyPath);
    try {
      const result = computeChangeImpact(
        [...sources, { db: emptyDb, dbPath: emptyPath, mapFile: (file) => file }],
        seed,
        {
          ...OPTIONS,
          includeRoutes: true,
        },
      );
      expect(result.routes?.map((row) => [row.name, row.distance, row.via])).toEqual([
        ["/app", 1, "route"],
        ["/button", 0, "route"],
        ["/fileless", 0, "route"],
      ]);
      expect(result.files.find((row) => row.file === "/src/routes.tsx")?.count).toBe(2);
      expect(result.total).toBe(10);
    } finally {
      emptyDb.close();
    }
  });

  it("returns an empty result when no relation kinds are requested", () => {
    const seed = resolveSeed(sources, "Button");
    const result = computeChangeImpact(sources, seed, { ...OPTIONS, kinds: [] });
    expect(result.affected).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.partialReason).toContain("No incoming relations");
  });

  it("caps close candidates", () => {
    const resolution = resolveChangeImpactSeed(sources, { symbol: "Widget" });
    expect("error" in resolution).toBe(true);
    if ("error" in resolution) {
      expect(resolution.candidates).toHaveLength(10);
    }
  });

  it("deduplicates close candidates across sources", () => {
    const duplicate: ImpactSource = {
      db: new Database(dbPath, { readonly: true }),
      dbPath,
      mapFile: (file) => file,
    };
    try {
      const resolution = resolveChangeImpactSeed([...sources, duplicate], {
        symbol: "Cycle",
      });
      expect("error" in resolution).toBe(true);
      if ("error" in resolution) {
        expect(resolution.candidates?.map((row) => row.name)).toEqual([
          "CycleA",
          "CycleB",
        ]);
      }
    } finally {
      duplicate.db.close();
    }
  });

  it("resolves the seed by symbolId", () => {
    const resolution = resolveChangeImpactSeed(sources, { symbolId: "sym-app" });
    expect("error" in resolution).toBe(false);
    if (!("error" in resolution)) {
      expect(resolution.seed.name).toBe("App");
    }
  });

  it("lists candidates when the name is ambiguous", () => {
    const resolution = resolveChangeImpactSeed(sources, { symbol: "Dup" });
    expect("error" in resolution).toBe(true);
    if ("error" in resolution) {
      expect(resolution.error).toContain("ambiguous");
      expect(resolution.candidates?.map((row) => row.file).sort()).toEqual([
        "/src/One.tsx",
        "/src/Two.tsx",
      ]);
    }
  });

  it("offers close candidates when nothing matches exactly", () => {
    const resolution = resolveChangeImpactSeed(sources, { symbol: "Butto" });
    expect("error" in resolution).toBe(true);
    if ("error" in resolution) {
      expect(resolution.error).toContain("not found");
      expect(resolution.candidates?.some((row) => row.name === "Button")).toBe(true);
    }
  });

  it("rejects a selector with both or neither fields", () => {
    expect(resolveChangeImpactSeed(sources, {})).toMatchObject({
      error: "Pass one of symbolId or symbol.",
    });
    expect(
      resolveChangeImpactSeed(sources, { symbolId: "sym-app", symbol: "App" }),
    ).toMatchObject({ error: "Pass exactly one of symbolId or symbol, not both." });
  });

  it("reports an unknown symbolId", () => {
    const resolution = resolveChangeImpactSeed(sources, { symbolId: "nope" });
    expect("error" in resolution).toBe(true);
    if ("error" in resolution) {
      expect(resolution.error).toContain("nope");
      expect(resolution.candidates).toBeUndefined();
    }
  });

  it("follows import bindings and transparent re-exports to consumers", () => {
    const aliasPath = path.join(tmpRoot, "aliases.sqlite");
    const importData = (
      localName: string,
      source: string,
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      localName,
      importedName: localName,
      source,
      type: "named",
      importKind: "value",
      ...overrides,
    });
    const targetImport = (file: string, id: string): SeedEntitySpec => ({
      entityId: id,
      name: "Target",
      kind: "import",
      file,
      data: importData("Target", "/src/Target.tsx"),
    });
    const entities: SeedEntitySpec[] = [
      { entityId: "ent-target", symbolId: "sym-target", name: "Target", kind: "component", file: "/src/Target.tsx" },
      { entityId: "ent-caller", name: "Caller", kind: "component", file: "/src/Caller.tsx" },
      targetImport("/src/Caller.tsx", "imp-caller"),
      { entityId: "ent-relative", name: "Relative", kind: "component", file: "/src/Relative.tsx" },
      { entityId: "imp-relative", name: "Target", kind: "import", file: "/src/Relative.tsx", data: importData("Target", "./Target") },
      { entityId: "ent-deep", name: "Deep", kind: "component", file: "/src/Deep.tsx" },
      { entityId: "imp-deep", name: "Target", kind: "import", file: "/src/Deep.tsx", data: importData("Target", "/src/IndexOnly") },
      { entityId: "ent-wrapper", name: "Wrapper", kind: "component", file: "/src/Wrapper.tsx" },
      targetImport("/src/Wrapper.tsx", "imp-wrapper"),
      { entityId: "ent-screen", name: "Screen", kind: "component", file: "/src/Screen.tsx" },
      { entityId: "imp-screen", name: "Target", kind: "import", file: "/src/Screen.tsx", data: importData("Target", "/src/Wrapper.tsx") },
      { entityId: "ent-blob-wrapper", name: "BlobWrapper", kind: "component", file: "/src/BlobWrapper.tsx" },
      targetImport("/src/BlobWrapper.tsx", "imp-blob-wrapper"),
      { entityId: "ent-screen-blob", name: "ScreenBlob", kind: "component", file: "/src/ScreenBlob.tsx" },
      { entityId: "imp-screen-blob", name: "Target", kind: "import", file: "/src/ScreenBlob.tsx", data: importData("Target", "/src/BlobWrapper.tsx") },
      { entityId: "ent-hoc", name: "Hoc", kind: "component", file: "/src/Hoc.tsx" },
      targetImport("/src/Hoc.tsx", "imp-hoc"),
      { entityId: "ent-type-user", name: "TypeUser", kind: "component", file: "/src/TypeUser.tsx" },
      { entityId: "imp-type", name: "Target", kind: "import", file: "/src/TypeUser.tsx", data: importData("Target", "/src/Target.tsx", { importKind: "type" }) },
      { entityId: "ent-ns-user", name: "NamespaceUser", kind: "component", file: "/src/NamespaceUser.tsx" },
      { entityId: "imp-ns", name: "Target", kind: "import", file: "/src/NamespaceUser.tsx", data: importData("Target", "/src/Target.tsx", { type: "namespace" }) },
      { entityId: "ent-bare-user", name: "BareUser", kind: "component", file: "/src/BareUser.tsx" },
      { entityId: "imp-bare", name: "Target", kind: "import", file: "/src/BareUser.tsx", data: importData("Target", "some-package") },
      { entityId: "ent-missing-user", name: "MissingUser", kind: "component", file: "/src/MissingUser.tsx" },
      { entityId: "imp-missing", name: "Target", kind: "import", file: "/src/MissingUser.tsx", data: importData("Target", "./Missing") },
      { entityId: "ent-non-a", name: "NonImport", kind: "component", file: "/src/NonImport.tsx" },
      { entityId: "ent-non-b", name: "NonImportConsumer", kind: "component", file: "/src/NonImportConsumer.tsx" },
      { entityId: "ent-bad-json", name: "BadJson", kind: "component", file: "/src/BadJson.tsx" },
      targetImport("/src/BadJson.tsx", "imp-bad-json"),
      { entityId: "ent-bad-exports", name: "BadExports", kind: "component", file: "/src/BadExports.tsx" },
      targetImport("/src/BadExports.tsx", "imp-bad-exports"),
      { entityId: "ent-bad-entry", name: "BadEntry", kind: "component", file: "/src/BadEntry.tsx" },
      targetImport("/src/BadEntry.tsx", "imp-bad-entry"),
      { entityId: "ent-bad-id", name: "BadId", kind: "component", file: "/src/BadId.tsx" },
      targetImport("/src/BadId.tsx", "imp-bad-id"),
      { entityId: "ent-no-data", name: "NoData", kind: "component", file: "/src/NoData.tsx" },
      { entityId: "imp-no-data", name: "Target", kind: "import", file: "/src/NoData.tsx" },
      { entityId: "ent-invalid-binding", name: "InvalidBinding", kind: "component", file: "/src/InvalidBinding.tsx" },
      { entityId: "imp-invalid-binding", name: "Target", kind: "import", file: "/src/InvalidBinding.tsx", rawData: "{" },
      { entityId: "ent-null-binding", name: "NullBinding", kind: "component", file: "/src/NullBinding.tsx" },
      { entityId: "imp-null-binding", name: "Target", kind: "import", file: "/src/NullBinding.tsx", rawData: "null" },
      { entityId: "ent-bad-null", name: "BadNull", kind: "component", file: "/src/BadNull.tsx" },
      targetImport("/src/BadNull.tsx", "imp-bad-null"),
      { entityId: "ent-unknown-export", name: "UnknownExport", kind: "component", file: "/src/UnknownExport.tsx" },
      { entityId: "imp-unknown-export", name: "Target", kind: "import", file: "/src/UnknownExport.tsx", data: importData("Target", "/src/Target.tsx", { importedName: "Missing" }) },
    ];
    const read = (file: string, explicit = false): SeedRelationSpec => ({
      from: `symbol:import:${file}:Target`,
      to: explicit ? `scope:module:${file}` : "PLACEHOLDER",
      kind: "usage-read",
      data: { displayLabel: "Target" },
    });
    const relations: SeedRelationSpec[] = [
      { ...read("/src/Caller.tsx"), to: "Caller" },
      { ...read("/src/Caller.tsx"), to: "Hoc" },
      { ...read("/src/Relative.tsx"), to: "Relative" },
      { ...read("/src/Deep.tsx"), to: "Deep" },
      read("/src/Wrapper.tsx", true),
      { from: "Screen", to: "symbol:import:/src/Screen.tsx:Target", kind: "usage-render-call", data: { displayLabel: "Target" } },
      read("/src/BlobWrapper.tsx", true),
      { from: "ScreenBlob", to: "symbol:import:/src/ScreenBlob.tsx:Target", kind: "usage-render-call", data: { displayLabel: "Target" } },
      { ...read("/src/Hoc.tsx"), to: "Hoc" },
      { from: "symbol:import:/src/TypeUser.tsx:Target", to: "TypeUser", kind: "usage-read", data: { displayLabel: "Target" } },
      { from: "symbol:import:/src/NamespaceUser.tsx:Target", to: "NamespaceUser", kind: "usage-read", data: { displayLabel: "Target" } },
      { from: "symbol:import:/src/BareUser.tsx:Target", to: "BareUser", kind: "usage-read", data: { displayLabel: "Target" } },
      { from: "symbol:import:/src/MissingUser.tsx:Target", to: "MissingUser", kind: "usage-read", data: { displayLabel: "Target" } },
      { from: "NonImport", to: "NonImportConsumer", kind: "usage-read", data: { displayLabel: "Target" } },
      read("/src/BadJson.tsx", true),
      read("/src/BadExports.tsx", true),
      read("/src/BadEntry.tsx", true),
      read("/src/BadId.tsx", true),
      { ...read("/src/NoData.tsx"), to: "NoData" },
      { ...read("/src/InvalidBinding.tsx"), to: "InvalidBinding" },
      { ...read("/src/NullBinding.tsx"), to: "NullBinding" },
      read("/src/BadNull.tsx", true),
      { ...read("/src/UnknownExport.tsx"), to: "UnknownExport" },
      { from: "symbol:import:garbage", to: "Caller", kind: "usage-read", data: { displayLabel: "Target" } },
      { from: "ent-weird", to: "ent-target", kind: "re-export" },
      { from: "ent-target", to: "symbol:import:garbage", kind: "usage-read" },
      { from: "symbol:re-export:/src/IndexOnly/index.ts:Target", to: "ent-target", kind: "re-export", line: 1, column: 1, file: "/src/IndexOnly/index.ts", data: { name: "Target" } },
    ];
    seedFixture(aliasPath, entities, relations);
    seedExtras(
      aliasPath,
      [
        { file: "/src/Target.tsx", exportId: "ent-target", name: "Target" },
        { file: "/src/Wrapper.tsx", exportId: "ent-wrapper-export", name: "Target", isDefault: true },
        { file: "/src/Hoc.tsx", exportId: "ent-hoc-export", name: "Target" },
      ],
      [
        { file: "/src/BlobWrapper.tsx", data: { export: { Target: { id: "ent-blob-export", name: "Target", type: "default" } } } },
        { file: "/src/BadJson.tsx", raw: "not json" },
        { file: "/src/BadNull.tsx", data: null },
        { file: "/src/BadExports.tsx", data: { export: null } },
        { file: "/src/BadEntry.tsx", data: { export: { Target: "not-an-object" } } },
        { file: "/src/BadId.tsx", data: { export: { Target: { name: "Target" } } } },
      ],
    );
    const db = new Database(aliasPath, { readonly: true });
    const aliasSources: ImpactSource[] = [
      { db, dbPath: aliasPath, mapFile: (file) => file },
    ];
    try {
      const seed = resolveSeed(aliasSources, "Target");
      const result = computeChangeImpact(aliasSources, seed, { ...OPTIONS, maxDepth: 2 });
      const byName = new Map(result.affected.map((row) => [row.name, row]));

      expect([...byName.keys()].sort()).toEqual(
        [
          "/src/BadEntry.tsx",
          "/src/BadExports.tsx",
          "/src/BadId.tsx",
          "/src/BadJson.tsx",
          "/src/BadNull.tsx",
          "Caller",
          "Deep",
          "Hoc",
          "Relative",
          "Screen",
          "ScreenBlob",
        ].sort(),
      );
      expect(byName.get("Caller")?.via).toBe("import<-usage-read");
      expect(byName.get("Relative")?.via).toBe("import<-usage-read");
      expect(byName.get("Deep")?.via).toBe("import<-usage-read");
      expect(byName.get("Screen")?.via).toBe("re-export<-import<-usage-render-call");
      expect(byName.get("ScreenBlob")?.via).toBe("re-export<-import<-usage-render-call");
    } finally {
      db.close();
    }
  });

  it("resolves imports through another source's file prefix", () => {
    const rootPath = path.join(tmpRoot, "root-prefix.sqlite");
    const packagePath = path.join(tmpRoot, "package-prefix.sqlite");
    const relativePath = path.join(tmpRoot, "relative-prefix.sqlite");
    seedFixture(
      rootPath,
      [
        { entityId: "ent-cross", name: "Cross", kind: "component", file: "/src/Cross.tsx" },
        { entityId: "imp-cross", name: "TargetB", kind: "import", file: "/src/Cross.tsx", data: { localName: "TargetB", importedName: "TargetB", source: "/pkg/src/TargetB.tsx", type: "named", importKind: "value" } },
      ],
      [
        { from: "symbol:import:/src/Cross.tsx:TargetB", to: "Cross", kind: "usage-read", data: { displayLabel: "TargetB" } },
      ],
    );
    seedFixture(
      packagePath,
      [
        { entityId: "ent-target-b", symbolId: "sym-target-b", name: "TargetB", kind: "component", file: "/src/TargetB.tsx" },
      ],
      [],
    );
    seedExtras(packagePath, [
      { file: "/src/TargetB.tsx", exportId: "ent-target-b", name: "TargetB" },
    ]);
    seedFixture(
      relativePath,
      [
        { entityId: "ent-rel", name: "Rel", kind: "component", file: "/src/Rel.tsx" },
        { entityId: "imp-rel", name: "TargetB", kind: "import", file: "/src/Rel.tsx", data: { localName: "TargetB", importedName: "TargetB", source: "./TargetB", type: "named", importKind: "value" } },
      ],
      [
        { from: "symbol:import:/src/Rel.tsx:TargetB", to: "Rel", kind: "usage-read", data: { displayLabel: "TargetB" } },
      ],
    );
    const rootDb = new Database(rootPath, { readonly: true });
    const packageDb = new Database(packagePath, { readonly: true });
    const relativeDb = new Database(relativePath, { readonly: true });
    const prefixSources: ImpactSource[] = [
      { db: rootDb, dbPath: rootPath, mapFile: (file) => file },
      { db: packageDb, dbPath: packagePath, mapFile: (file) => `/pkg${file}` },
      { db: relativeDb, dbPath: relativePath, mapFile: (file) => file.replace(/^\//, "") },
    ];
    try {
      const seed = resolveSeed(prefixSources, "TargetB");
      expect(seed.sourceIndex).toBe(1);
      const result = computeChangeImpact(prefixSources, seed, {
        ...OPTIONS,
        maxDepth: 1,
        kinds: ["usage-read"],
      });
      expect(result.affected.map((row) => [row.name, row.file, row.distance])).toEqual([
        ["Cross", "/src/Cross.tsx", 1],
      ]);
    } finally {
      rootDb.close();
      packageDb.close();
      relativeDb.close();
    }
  });

  it("detects test-file paths with the project conventions", () => {
    expect(isTestFilePath("/src/Button.test.tsx")).toBe(true);
    expect(isTestFilePath("/src/Button.spec.ts")).toBe(true);
    expect(isTestFilePath("/src/__tests__/Button.tsx")).toBe(true);
    expect(isTestFilePath("/src/tests/helper.ts")).toBe(true);
    expect(isTestFilePath("/src/Button.tsx")).toBe(false);
  });
});

describe("ProjectManager.getChangeImpact", () => {
  let projectManager: ProjectManager;
  let tmpRoot: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    projectManager = new ProjectManager();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-change-impact-pm-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function centralDbPath(root: string): string {
    const pathHash = crypto
      .createHash("sha256")
      .update(fs.realpathSync(root))
      .digest("hex")
      .slice(0, 8);
    const safeBaseName = path
      .basename(root)
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 50);
    return path.join(root, ".nexiq", "cache", `${safeBaseName}-${pathHash}.sqlite`);
  }

  it("runs the reverse traversal end-to-end over the project DB", async () => {
    const root = path.join(tmpRoot, "app");
    fs.mkdirSync(root, { recursive: true });
    seedFixture(centralDbPath(root), ENTITIES, RELATIONS);

    const result = await projectManager.getChangeImpact(
      root,
      { symbol: "Button" },
      { maxDepth: 2, kinds: ["render"] },
    );
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.affected.map((row) => row.name)).toEqual([
        "App",
        "Layout",
        "Shell",
      ]);
    }
  });

  it("clamps maxDepth into 1–10", async () => {
    const root = path.join(tmpRoot, "app");
    fs.mkdirSync(root, { recursive: true });
    seedFixture(centralDbPath(root), ENTITIES, RELATIONS);

    const shallow = await projectManager.getChangeImpact(
      root,
      { symbol: "Button" },
      { maxDepth: 0 },
    );
    expect("error" in shallow).toBe(false);
    if (!("error" in shallow)) {
      expect(shallow.affected.every((row) => row.distance === 1)).toBe(true);
    }
  });

  it("returns an error with candidates for an unknown symbol", async () => {
    const root = path.join(tmpRoot, "app");
    fs.mkdirSync(root, { recursive: true });
    seedFixture(centralDbPath(root), ENTITIES, RELATIONS);

    const result = await projectManager.getChangeImpact(root, {
      symbol: "Butto",
    });
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toContain("not found");
      expect(result.candidates?.length).toBeGreaterThan(0);
    }
  });
});
