import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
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
}

interface SeedRelationSpec {
  from: string;
  to: string;
  kind: string;
  line?: number;
  column?: number;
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
  const scopeIds = new Map<string, string>();
  const entityIds = new Map<string, string>();

  const ensureFile = (file: string): { fileId: number; scopeId: string } => {
    const existing = fileIds.get(file);
    if (existing !== undefined) {
      return { fileId: existing, scopeId: scopeIds.get(file)! };
    }
    const info = db
      .prepare("INSERT INTO files (path, hash, fingerprint) VALUES (?, '', '')")
      .run(file);
    const scopeId = `scope:${file}`;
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
      `INSERT INTO entities (id, scope_id, kind, name, line, "column")
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      spec.entityId,
      scopeId,
      spec.kind,
      spec.name,
      spec.line ?? 1,
      spec.column ?? 1,
    );
    if (spec.symbolId) {
      db.prepare(
        "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
      ).run(spec.symbolId, spec.entityId, scopeId, spec.name);
    }
    entityIds.set(spec.name, spec.entityId);
  }

  // An alias symbol on the same entity: name resolution must collapse it.
  const buttonScope = scopeIds.get("/src/Button.tsx");
  if (buttonScope) {
    db.prepare(
      "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
    ).run("sym-button-alt", "ent-button", buttonScope, "Button");
  }

  for (const rel of relations) {
    const from = entityIds.get(rel.from);
    const to = entityIds.get(rel.to);
    if (!from || !to) throw new Error(`Unknown relation endpoint ${rel.from}`);
    db.prepare(
      `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column")
       VALUES (NULL, ?, ?, ?, ?, ?)`,
    ).run(
      from,
      to,
      rel.kind,
      rel.line ?? 1,
      rel.column ?? 1,
    );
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
      .run("ent-target", "symbol:import:/src/Importer.ts:Target");
    writer
      .prepare(
        `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column")
         VALUES (NULL, ?, ?, 're-export', 1, 1)`,
      )
      // Unresolvable barrel with no relation file: skipped rather than reported
      // with an empty path.
      .run("symbol:re-export:/src/index.ts:Target", "ent-target");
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
    insert.run("ent-app", "/src/Lazy.tsx");
    insert.run("scope:module:/src/Loader.ts", "/src/Lazy.tsx");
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
      .update(root)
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
