import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import { encodeRowPayload } from "@nexiq/shared/db";
import {
  findUnusedExportCandidates,
  type UnusedExportSource,
  type UnusedExportsOptions,
} from "./unusedExports.js";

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

interface FixtureExport {
  name: string | null;
  kind?: string;
  entityId?: string;
  isDefault?: boolean;
  exportKind?: string | null;
  line?: number | null;
  column?: number;
}

interface FixtureEntity {
  id: string;
  name: string;
  kind?: string;
  line?: number | null;
}

interface FixtureFile {
  path: string;
  entryPoint?: string;
  entities?: FixtureEntity[];
  exports: FixtureExport[];
}

interface FixtureRelation {
  filePath: string;
  from: string;
  to: string;
  kind: string;
  data?: Record<string, unknown>;
  line?: number;
  column?: number;
}

interface Fixture {
  files: FixtureFile[];
  relations?: FixtureRelation[];
}

describe("findUnusedExportCandidates", () => {
  let tmpDir: string;
  let dbCounter = 0;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-unused-"));
    dbCounter = 0;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const seedSource = (
    fixture: Fixture,
    packageName = "app",
  ): UnusedExportSource => {
    const dbPath = path.join(tmpDir, `pkg-${dbCounter++}.sqlite`);
    new SqliteDB(dbPath).close();
    const db = new Database(dbPath);
    const fileIds = new Map<string, number>();

    for (const file of fixture.files) {
      const fileId = Number(
        db
          .prepare(
            "INSERT INTO files (path, hash, fingerprint, entry_point) VALUES (?, '', '', ?)",
          )
          .run(file.path, file.entryPoint ?? null).lastInsertRowid,
      );
      fileIds.set(file.path, fileId);
      const scopeId = internId(db, `scope:${file.path}`);
      db.prepare("INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')")
        .run(scopeId, fileId);

      for (const entity of file.entities ?? []) {
        db.prepare(
          `INSERT INTO entities (id, scope_id, kind, name, line, "column")
           VALUES (?, ?, ?, ?, ?, 0)`,
        ).run(
          internId(db, entity.id),
          scopeId,
          entity.kind ?? "function",
          entity.name,
          entity.line === undefined ? 1 : entity.line,
        );
      }

      for (const exp of file.exports) {
        const entityId = exp.entityId ?? `ent:${file.path}:${exp.name}`;
        if (!exp.entityId) {
          db.prepare(
            `INSERT INTO entities (id, scope_id, kind, name, line, "column")
             VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            internId(db, entityId),
            scopeId,
            exp.kind ?? "function",
            exp.name ?? "anonymous",
            exp.line === undefined ? 1 : exp.line,
            exp.column ?? 0,
          );
        }
        db.prepare(
          `INSERT INTO exports (id, scope_id, symbol_id, entity_id, name, is_default, export_kind)
           VALUES (?, ?, NULL, ?, ?, ?, ?)`,
        ).run(
          internId(
            db,
            exp.entityId
              ? `${entityId}:export:${file.path}:${exp.name}`
              : `exp:${file.path}:${exp.name}`,
          ),
          scopeId,
          internId(db, entityId),
          exp.name,
          exp.isDefault ? 1 : 0,
          exp.exportKind === undefined ? "value" : exp.exportKind,
        );
      }
    }

    let relationCounter = 0;
    for (const relation of fixture.relations ?? []) {
      db.prepare(
        `INSERT INTO relations (file_id, from_id, to_id, kind, line, column, data_json, label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        fileIds.get(relation.filePath) ?? null,
        internId(db, relation.from),
        internId(db, relation.to),
        relation.kind,
        relation.line ?? relationCounter,
        relation.column ?? 0,
        relation.data ? encodeRowPayload(JSON.stringify(relation.data)) : null,
        typeof relation.data?.displayLabel === "string"
          ? relation.data.displayLabel
          : typeof relation.data?.name === "string"
            ? relation.data.name
            : null,
      );
      relationCounter += 1;
    }

    db.close();

    return {
      db: new Database(dbPath, { readonly: true }),
      dbPath,
      packageName,
      mapFile: (file) => file,
    };
  };

  const run = (fixture: Fixture, options: UnusedExportsOptions = {}) => {
    const source = seedSource(fixture);
    return findUnusedExportCandidates([source], options);
  };

  it("reports a named export with no evidence as a high-confidence candidate", () => {
    const result = run({
      files: [
        {
          path: "/src/unused.ts",
          exports: [{ name: "UnusedThing", kind: "component", line: 7 }],
        },
      ],
    });

    expect(result.total).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.completeness).toBe("partial");
    expect(result.partialReason).toContain("grep_search");
    expect(result.candidates[0]).toMatchObject({
      exportName: "UnusedThing",
      kind: "component",
      file: "/src/unused.ts",
      line: 7,
      packageName: "app",
      confidence: "high",
      evidence: {
        declarationSite: {
          file: "/src/unused.ts",
          line: 7,
          column: 0,
          kind: "component",
          name: "UnusedThing",
        },
        usagesSearched: {
          scope: "app",
          relationsChecked: 0,
          filesSearched: 1,
        },
      },
    });
    expect(result.candidates[0]!.evidence.similarNames).toBeUndefined();
    expect(result.partialReason).toContain("Answer directly");
  });

  it("suppresses exports of a dynamically imported file", () => {
    const result = run({
      files: [
        {
          path: "/src/lazy.ts",
          exports: [{ name: "Lazy", kind: "component" }],
        },
        {
          path: "/src/plus.ts",
          exports: [{ name: "Plus", kind: "component" }],
        },
      ],
      relations: [
        {
          filePath: "/src/App.ts",
          from: "scope:module:/src/App.ts",
          to: "/src/lazy.ts",
          kind: "dynamic-import",
        },
      ],
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "Plus",
    ]);
    expect(result.partialReason).toContain("dynamic import() targets");
  });

  it("treats a usage displayLabel as evidence of a consumer", () => {
    const result = run({
      files: [{ path: "/src/used.ts", exports: [{ name: "UsedFn" }] }],
      relations: [
        {
          filePath: "/src/consumer.ts",
          from: "caller",
          to: "symbol:import:/src/consumer.ts:UsedFn",
          kind: "usage-call",
          data: { displayLabel: "UsedFn" },
        },
      ],
    });

    expect(result.total).toBe(0);
    expect(result.candidates).toEqual([]);
  });

  it("treats an outgoing render edge as evidence of a consumer", () => {
    const result = run({
      files: [
        {
          path: "/src/widget.tsx",
          exports: [{ name: "Widget", kind: "component" }],
        },
      ],
      relations: [
        {
          filePath: "/src/widget.tsx",
          from: "ent:/src/widget.tsx:Widget",
          to: "ent:/src/page.tsx:Page",
          kind: "render",
        },
      ],
    });

    expect(result.total).toBe(0);
  });

  it("keeps re-exported barrel members as medium confidence on the declaration file", () => {
    const result = run({
      files: [
        { path: "/src/real.tsx", exports: [{ name: "Real", kind: "component" }] },
        {
          path: "/src/barrel.ts",
          exports: [
            {
              name: "Real",
              entityId: "ent:/src/real.tsx:Real",
              kind: "component",
              isDefault: false,
            },
          ],
        },
      ],
      relations: [
        {
          filePath: "/src/barrel.ts",
          from: "symbol:re-export:/src/barrel.ts:Real",
          to: "ent:/src/real.tsx:Real",
          kind: "re-export",
          data: { name: "Real", importedName: "Real", source: "/src/real.tsx" },
        },
      ],
    });

    expect(result.total).toBe(1);
    expect(result.candidates[0]).toMatchObject({
      exportName: "Real",
      file: "/src/real.tsx",
      confidence: "medium",
    });
    expect(result.candidates[0]!.reason).toContain("barrel /src/barrel.ts");
  });

  it("reports the declaration file when only a barrel export row exists", () => {
    const result = run({
      files: [
        {
          path: "/src/real.ts",
          entities: [{ id: "ent:real:OnlyBarrel", name: "OnlyBarrel", line: 5 }],
          exports: [],
        },
        {
          path: "/src/barrel.ts",
          exports: [{ name: "OnlyBarrel", entityId: "ent:real:OnlyBarrel" }],
        },
      ],
      relations: [
        {
          filePath: "/src/barrel.ts",
          from: "symbol:re-export:/src/barrel.ts:OnlyBarrel",
          to: "ent:real:OnlyBarrel",
          kind: "re-export",
        },
      ],
    });

    expect(result.candidates[0]).toMatchObject({
      exportName: "OnlyBarrel",
      file: "/src/real.ts",
      line: 5,
      confidence: "medium",
    });
  });

  it("describes multiple barrels and falls back to export kinds", () => {
    const result = run({
      files: [
        {
          path: "/src/real.ts",
          exports: [
            {
              name: "Helper",
              entityId: "ent:external:Helper",
              exportKind: null,
            },
            {
              name: "Klass",
              entityId: "ent:external:Klass",
              exportKind: "class",
            },
          ],
        },
        {
          path: "/src/barrel-a.ts",
          exports: [{ name: "Helper", entityId: "ent:external:Helper" }],
        },
        {
          path: "/src/barrel-b.ts",
          exports: [{ name: "Helper", entityId: "ent:external:Helper" }],
        },
      ],
      relations: [
        {
          filePath: "/src/barrel-a.ts",
          from: "symbol:re-export:/src/barrel-a.ts:Helper",
          to: "ent:external:Helper",
          kind: "re-export",
        },
        {
          filePath: "/src/barrel-b.ts",
          from: "symbol:re-export:/src/barrel-b.ts:Helper",
          to: "ent:external:Helper",
          kind: "re-export",
        },
      ],
    });

    const helper = result.candidates.find(
      (candidate) => candidate.exportName === "Helper",
    );
    const klass = result.candidates.find(
      (candidate) => candidate.exportName === "Klass",
    );
    expect(helper).toMatchObject({ kind: "unknown", confidence: "medium" });
    expect(helper!.reason).toContain("2 barrels");
    expect(klass).toMatchObject({ kind: "class", confidence: "high" });
  });

  it("excludes default exports of config entry files and detected entry points", () => {
    const result = run(
      {
        files: [
          {
            path: "/src/entry.tsx",
            exports: [{ name: "App", isDefault: true, kind: "component" }],
          },
          {
            path: "/src/main.tsx",
            entryPoint: JSON.stringify({ kind: "createRoot" }),
            exports: [{ name: "Root", isDefault: true, kind: "component" }],
          },
          {
            path: "/src/named.ts",
            exports: [{ name: "Orphan", kind: "function" }],
          },
        ],
      },
      { entry: "./src/entry.tsx" },
    );

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "Orphan",
    ]);
  });

  it("excludes analysisPath package roots and their default exports", () => {
    const result = run(
      {
        files: [
          {
            path: "/packages/ui/src/index.ts",
            exports: [{ name: "UiRoot", isDefault: true }],
          },
          {
            path: "/packages/ui/src/loose.ts",
            exports: [{ name: "Loose", isDefault: true }],
          },
        ],
      },
      { analysisPaths: ["packages/ui"] },
    );

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "Loose",
    ]);
  });

  it("accepts an analysisPath that points at a file entry", () => {
    const result = run(
      {
        files: [
          {
            path: "/packages/ui/index.ts",
            exports: [{ name: "UiDefault", isDefault: true }],
          },
          {
            path: "/packages/ui/loose.ts",
            exports: [{ name: "Loose", isDefault: true }],
          },
        ],
      },
      { analysisPaths: ["packages/ui/index.ts"] },
    );

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "Loose",
    ]);
  });

  it("skips export rows without a name", () => {
    const result = run({
      files: [
        {
          path: "/src/anon.ts",
          exports: [{ name: null }, { name: "Named" }],
        },
      ],
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "Named",
    ]);
  });

  it("collapses several export rows for one entity into one candidate", () => {
    const result = run({
      files: [
        {
          path: "/src/a.ts",
          exports: [
            { name: "Bee", entityId: "ent:shared" },
            { name: "Aye", entityId: "ent:shared" },
            { name: "Default", entityId: "ent:shared", isDefault: true },
          ],
        },
        {
          path: "/src/z.ts",
          exports: [{ name: "Zed", entityId: "ent:shared" }],
        },
      ],
    });

    expect(result.total).toBe(1);
    expect(result.candidates[0]).toMatchObject({
      exportName: "Aye",
      file: "/src/a.ts",
      line: null,
    });
  });

  it("orders candidates by line with unknown lines last", () => {
    const result = run({
      files: [
        {
          path: "/src/ordered.ts",
          exports: [
            { name: "A", line: 9 },
            { name: "B", line: null },
            { name: "C", line: 3 },
          ],
        },
      ],
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "C",
      "A",
      "B",
    ]);
  });

  it("excludes test files", () => {
    const result = run({
      files: [
        { path: "/src/thing.test.ts", exports: [{ name: "helper" }] },
        { path: "/src/__tests__/util.ts", exports: [{ name: "testOnly" }] },
        { path: "/src/keep.ts", exports: [{ name: "keepMe" }] },
      ],
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "keepMe",
    ]);
  });

  it("excludes framework page defaults but keeps named exports", () => {
    const result = run({
      files: [
        {
          path: "/src/pages/Home.tsx",
          exports: [
            { name: "Home", isDefault: true, kind: "component" },
            { name: "getHomeTitle", kind: "function" },
          ],
        },
        {
          path: "/src/app/dashboard/page.tsx",
          exports: [{ name: "Page", isDefault: true, kind: "component" }],
        },
      ],
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "getHomeTitle",
    ]);
  });

  it("honours includeTypes", () => {
    const fixture: Fixture = {
      files: [
        {
          path: "/src/types.ts",
          exports: [
            { name: "Shape", kind: "type", exportKind: "type" },
            { name: "helper", kind: "function" },
          ],
        },
      ],
    };

    const withTypes = run(fixture);
    expect(withTypes.candidates.map((candidate) => candidate.exportName)).toEqual([
      "helper",
      "Shape",
    ]);

    const withoutTypes = run(fixture, { includeTypes: false });
    expect(
      withoutTypes.candidates.map((candidate) => candidate.exportName),
    ).toEqual(["helper"]);
  });

  it("applies exclude globs", () => {
    const result = run(
      {
        files: [
          { path: "/src/legacy/old.ts", exports: [{ name: "Old" }] },
          { path: "/src/new.ts", exports: [{ name: "New" }] },
        ],
      },
      { exclude: ["**/legacy/**"] },
    );

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "New",
    ]);
  });

  it("truncates the candidate list but keeps the true total", () => {
    const result = run(
      {
        files: [
          {
            path: "/src/many.ts",
            exports: [{ name: "A" }, { name: "B" }, { name: "C" }],
          },
        ],
      },
      { limit: 2 },
    );

    expect(result.total).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.candidates).toHaveLength(2);
    expect(result.partialReason).toContain("Showing 2 of 3");
  });

  it("emits fully unused files with their export lists when includeFiles is set", () => {
    const result = run(
      {
        files: [
          {
            path: "/src/aaa.ts",
            exports: [{ name: "Alpha" }],
          },
          {
            path: "/src/orphan.ts",
            exports: [{ name: "A" }, { name: "B" }],
          },
          {
            path: "/src/mixed.ts",
            exports: [{ name: "Used" }, { name: "Unused" }],
          },
        ],
        relations: [
          {
            filePath: "/src/mixed.ts",
            from: "caller",
            to: "symbol:import:/src/consumer.ts:Used",
            kind: "usage-call",
            data: { displayLabel: "Used" },
          },
        ],
      },
      { includeFiles: true },
    );

    expect(result.files).toEqual([
      { file: "/src/aaa.ts", packageName: "app", exports: ["Alpha"] },
      { file: "/src/orphan.ts", packageName: "app", exports: ["A", "B"] },
    ]);
    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "Alpha",
      "Unused",
      "A",
      "B",
    ]);
  });

  it("scopes to a package and explains an unknown package", () => {
    const app = seedSource({
      files: [{ path: "/src/app.ts", exports: [{ name: "FromApp" }] }],
    });
    const ui = seedSource(
      {
        files: [{ path: "/src/ui.ts", exports: [{ name: "FromUi" }] }],
      },
      "ui",
    );

    const scoped = findUnusedExportCandidates([app, ui], {
      packageName: "ui",
    });
    expect(scoped.candidates.map((candidate) => candidate.exportName)).toEqual([
      "FromUi",
    ]);
    expect(scoped.candidates[0]!.packageName).toBe("ui");
    expect(scoped.candidates[0]!.evidence.usagesSearched.scope).toBe(
      "workspace",
    );

    const missing = findUnusedExportCandidates([app, ui], {
      packageName: "missing",
    });
    expect(missing.candidates).toEqual([]);
    expect(missing.partialReason).toContain("No analysed package named");
  });

  it("counts a cross-package import stored in the importing package's DB", () => {
    const targetId = "ent:/src/index.ts:WebSocketMessage";
    const client = seedSource(
      {
        files: [
          {
            path: "/src/index.ts",
            exports: [{ name: "WebSocketMessage", kind: "type" }],
          },
        ],
      },
      "@acme/client",
    );
    const app = seedSource(
      {
        files: [{ path: "/components/msg.tsx", exports: [] }],
        relations: [
          {
            filePath: "/components/msg.tsx",
            from: targetId,
            to: "symbol:import:/components/msg.tsx:WebSocketMessage",
            kind: "import",
          },
        ],
      },
      "@acme/app",
    );

    const used = findUnusedExportCandidates([client, app], {
      packageName: "@acme/client",
      includeTypes: true,
    });
    expect(used.candidates).toEqual([]);

    // Without the importing DB the same export is (correctly) a candidate:
    // the suppression comes from the cross-package relation, not from a
    // broader rule change.
    const control = findUnusedExportCandidates([client], {
      packageName: "@acme/client",
      includeTypes: true,
    });
    expect(control.candidates.map((candidate) => candidate.exportName)).toEqual([
      "WebSocketMessage",
    ]);
    expect(control.candidates[0]!.evidence.usagesSearched).toMatchObject({
      scope: "@acme/client",
      filesSearched: 1,
    });
  });

  it("maps the 0/-1 line sentinel to null and marks default exports low", () => {
    const result = run({
      files: [
        {
          path: "/src/orphan.tsx",
          exports: [{ name: "Orphan", isDefault: true, line: 0 }],
        },
      ],
    });

    expect(result.candidates[0]).toMatchObject({
      line: null,
      confidence: "low",
    });
    expect(result.candidates[0]!.evidence.declarationSite).toMatchObject({
      file: "/src/orphan.tsx",
      line: null,
      name: "Orphan",
    });
  });

  it("reports the declaration site and counts incoming relation rows", () => {
    const entityId = "ent:/src/orphan.ts:Orphan";
    const result = run({
      files: [
        {
          path: "/src/orphan.ts",
          exports: [{ name: "Orphan", kind: "function", line: 12, column: 2 }],
        },
      ],
      relations: [
        {
          filePath: "/src/orphan.ts",
          from: "ent:child-a",
          to: entityId,
          kind: "parent-child",
        },
        {
          filePath: "/src/orphan.ts",
          from: "ent:child-b",
          to: entityId,
          kind: "parent-child",
        },
      ],
    });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.confidence).toBe("high");
    expect(result.candidates[0]!.evidence).toEqual({
      declarationSite: {
        file: "/src/orphan.ts",
        line: 12,
        column: 2,
        kind: "function",
        name: "Orphan",
      },
      usagesSearched: {
        scope: "app",
        relationsChecked: 2,
        filesSearched: 1,
      },
    });
  });

  it("lists a used name that extends the unused export name", () => {
    const result = run({
      files: [
        {
          path: "/src/names.ts",
          exports: [{ name: "Foo" }, { name: "FooBar" }],
        },
      ],
      relations: [
        {
          filePath: "/src/consumer.ts",
          from: "caller",
          to: "symbol:import:/src/consumer.ts:FooBar",
          kind: "usage-call",
          data: { displayLabel: "FooBar" },
        },
      ],
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "Foo",
    ]);
    expect(result.candidates[0]!.evidence.similarNames).toEqual(["FooBar"]);
  });

  it("lists a used name that the export extends", () => {
    const result = run({
      files: [
        { path: "/src/names.ts", exports: [{ name: "FooBar" }] },
      ],
      relations: [
        {
          filePath: "/src/consumer.ts",
          from: "caller",
          to: "symbol:import:/src/consumer.ts:Foo",
          kind: "usage-call",
          data: { displayLabel: "Foo" },
        },
      ],
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "FooBar",
    ]);
    expect(result.candidates[0]!.evidence.similarNames).toEqual(["Foo"]);
  });

  it("lists a used typo variant but not a distant name", () => {
    const result = run({
      files: [{ path: "/src/load.ts", exports: [{ name: "loadData" }] }],
      relations: [
        {
          filePath: "/src/consumer.ts",
          from: "caller",
          to: "symbol:import:/src/consumer.ts:loadDta",
          kind: "usage-call",
          data: { displayLabel: "loadDta" },
        },
        {
          filePath: "/src/consumer.ts",
          from: "caller",
          to: "symbol:import:/src/consumer.ts:wxyzabcd",
          kind: "usage-call",
          data: { displayLabel: "wxyzabcd" },
        },
        {
          filePath: "/src/consumer.ts",
          from: "caller",
          to: "symbol:import:/src/consumer.ts:qrstuvwx",
          kind: "usage-call",
          data: { displayLabel: "qrstuvwx" },
        },
      ],
    });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.evidence.similarNames).toEqual(["loadDta"]);
  });
});
