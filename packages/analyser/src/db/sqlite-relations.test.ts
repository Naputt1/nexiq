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
      .prepare("SELECT file_id FROM relations ORDER BY kind, from_id")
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
