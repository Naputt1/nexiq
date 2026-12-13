import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteDB } from "./sqlite.ts";
import { File as AnalyserFile } from "./fileDB.ts";
import type { DataEdge } from "@nexiq/shared";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

// Relations as the analyser produces them, including the two shapes that hit
// the fragile persistence paths: a usage edge without a source location and a
// parent-child edge (line/column always absent in the persisted row).
const relations = [
  {
    from_id: "a",
    to_id: "b",
    kind: "usage-read",
    line: null,
    column: null,
    data_json: null,
  },
  {
    from_id: "b",
    to_id: "c",
    kind: "usage-call",
    line: 12,
    column: 3,
    data_json: { extra: "call" },
  },
  {
    from_id: "p",
    to_id: "q",
    kind: "parent-child",
    line: null,
    column: null,
    data_json: null,
  },
];

// packageMaster persists in exactly this order every run: file rows first
// (saveFileResultsBatch), then every in-memory edge re-upserted by saveEdges.
const edges: DataEdge[] = [
  { from: "a", to: "b", label: "usage-read" },
  { from: "b", to: "c", label: "usage-call", line: 12, column: 3 },
  { from: "p", to: "q", label: "parent-child" },
];

function makeFile(): AnalyserFile {
  const file = new AnalyserFile();
  file.load(
    {
      path: "/rel.ts",
      fingerPrint: "1:1",
      hash: "rel-hash",
      package_id: undefined,
      import: {},
      export: {},
      starExports: [],
      defaultExport: null,
      tsTypes: {},
      var: {},
      relations,
    },
    true,
  );
  return file;
}

describe("relations persistence across runs", () => {
  let tmpDir: string;
  let _dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-relations-test-"));
    _dbPath = path.join(tmpDir, "test.sqlite");
  });

  afterEach(() => {
    try {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  });

  function openDb(name: string): SqliteDB {
    const db = new SqliteDB(path.join(tmpDir, name));
    db.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-1", tmpDir, "running", new Date().toISOString());
    return db;
  }

  it("keeps relations.file_id after the post-persist saveEdges pass", () => {
    const db = openDb("single-run.sqlite");
    db.saveFileResultsBatch([makeFile()], "run-1");
    db.saveEdges(edges);

    const rows = db.db
      .prepare("SELECT r.file_id FROM relations r JOIN id_map mf ON mf.n = r.from_id ORDER BY r.kind, mf.txt")
      .all() as { file_id: number | null }[];
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.file_id !== null)).toBe(true);
  });

  it("re-saving the same file keeps a stable files id", () => {
    const db = openDb("rowid.sqlite");
    db.saveFileResultsBatch([makeFile()], "run-1");
    const id1 = (
      db.db.prepare("SELECT id FROM files WHERE path = ?").get("/rel.ts") as {
        id: number;
      }
    ).id;

    db.saveFileResultsBatch([makeFile()], "run-1");
    const id2 = (
      db.db.prepare("SELECT id FROM files WHERE path = ?").get("/rel.ts") as {
        id: number;
      }
    ).id;

    expect(id2).toBe(id1);
  });

  it("re-running the same analysis does not duplicate relations", () => {
    const db = openDb("dupes.sqlite");
    db.saveFileResultsBatch([makeFile()], "run-1");
    db.saveEdges(edges);
    const count1 = (
      db.db.prepare("SELECT COUNT(*) AS n FROM relations").get() as { n: number }
    ).n;

    db.saveFileResultsBatch([makeFile()], "run-1");
    db.saveEdges(edges);
    const count2 = (
      db.db.prepare("SELECT COUNT(*) AS n FROM relations").get() as { n: number }
    ).n;

    expect(count1).toBe(3);
    expect(count2).toBe(3);
  });

  it("rehydrates identical relations after a warm run", () => {
    const db = openDb("rehydrate.sqlite");
    db.saveFileResultsBatch([makeFile()], "run-1");
    db.saveEdges(edges);
    db.saveFileResultsBatch([makeFile()], "run-1");
    db.saveEdges(edges);

    const rehydrated = db.loadFileResults("/rel.ts");
    expect(rehydrated?.relations).toEqual(relations);
  });
});

describe("cross-package import relations", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-cross-rel-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function openDb(): SqliteDB {
    const db = new SqliteDB(path.join(tmpDir, "pkg.sqlite"));
    db.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-1", tmpDir, "running", new Date().toISOString());
    db.saveFileResultsBatch([makeFile()], "run-1");
    return db;
  }

  function importRows(db: SqliteDB) {
    return db.db
      .prepare(
        "SELECT mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.file_id FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'import' ORDER BY mt.txt",
      )
      .all() as {
      from_id: string;
      to_id: string;
      kind: string;
      line: number;
      column: number;
      file_id: number | null;
    }[];
  }

  it("replaces the whole import kind and ties rows to the importing file", () => {
    const db = openDb();
    const fileId = (
      db.db.prepare("SELECT id FROM files WHERE path = ?").get("/rel.ts") as {
        id: number;
      }
    ).id;

    db.replaceCrossPackageImportRelations([
      { sourceFilePath: "/rel.ts", fromId: "target:one", toId: "imp:one" },
      { sourceFilePath: "/rel.ts", fromId: "target:two", toId: "imp:two" },
    ]);
    // Graph edges stay out of the file's in-memory relations so a warm run
    // rehydrates exactly what a cold run produced.
    expect(db.loadFileResults("/rel.ts")?.relations).toEqual(relations);
    expect(importRows(db)).toEqual([
      {
        from_id: "target:one",
        to_id: "imp:one",
        kind: "import",
        line: 0,
        column: -1,
        file_id: fileId,
      },
      {
        from_id: "target:two",
        to_id: "imp:two",
        kind: "import",
        line: 0,
        column: -1,
        file_id: fileId,
      },
    ]);

    // A later run with a different target for the same import must not keep
    // the old row, and an empty result must clear every import row.
    db.replaceCrossPackageImportRelations([
      { sourceFilePath: "/rel.ts", fromId: "target:three", toId: "imp:one" },
    ]);
    expect(importRows(db).map((row) => [row.from_id, row.to_id])).toEqual([
      ["target:three", "imp:one"],
    ]);

    db.replaceCrossPackageImportRelations([]);
    expect(importRows(db)).toEqual([]);
  });

  it("stores a null file_id when the source file is not in this database", () => {
    const db = openDb();

    db.replaceCrossPackageImportRelations([
      { sourceFilePath: "/missing.ts", fromId: "target", toId: "imp" },
    ]);
    expect(importRows(db)).toEqual([
      {
        from_id: "target",
        to_id: "imp",
        kind: "import",
        line: 0,
        column: -1,
        file_id: null,
      },
    ]);
  });
});
