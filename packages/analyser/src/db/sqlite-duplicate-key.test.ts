import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteDB } from "./sqlite.ts";
import { decodeRowPayload } from "@nexiq/shared/db";
import { File as AnalyserFile } from "./fileDB.ts";
import type { ComponentRelation } from "@nexiq/shared";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

/**
 * Multi-row INSERT OR REPLACE chunks must keep the same duplicate-key
 * semantics as the per-row statements they replaced: rows are applied in
 * order, so a later row with the same primary key replaces an earlier one and
 * the last write wins. Relations exercise the widest primary key
 * (from_id, to_id, kind, line, column) and the tiniest rows, so a batch can
 * hold thousands of them.
 */
function makeFile(relations: ComponentRelation[]): AnalyserFile {
  const file = new AnalyserFile();
  file.load(
    {
      path: "/dup.ts",
      fingerPrint: "1:1",
      hash: "dup-hash",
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

function duplicateKey(
  from: string,
  to: string,
  kind: string,
  data: Record<string, unknown>,
): ComponentRelation {
  return {
    from_id: from,
    to_id: to,
    kind,
    line: 1,
    column: 2,
    data_json: data,
  };
}

describe("multi-row INSERT OR REPLACE duplicate keys", () => {
  let tmpDir: string;
  let db: SqliteDB;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-duplicate-key-"));
    db = new SqliteDB(path.join(tmpDir, "dup.sqlite"));
    db.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-1", tmpDir, "running", new Date().toISOString());
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function rows() {
    const raw = db.db
      .prepare(
        "SELECT mf.txt AS from_id, mt.txt AS to_id, r.kind, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id ORDER BY mf.txt, mt.txt",
      )
      .all() as {
      from_id: string;
      to_id: string;
      kind: string;
      data_json: string;
    }[];
    return raw.map((row) => ({
      ...row,
      data_json: decodeRowPayload(row.data_json),
    }));
  }

  it("keeps the last write for a duplicate primary key in one chunk", () => {
    db.saveFileResultsBatch(
      [
        makeFile([
          duplicateKey("a", "b", "usage-read", { value: 1 }),
          duplicateKey("a", "b", "usage-read", { value: 2 }),
        ]),
      ],
      "run-1",
    );

    expect(rows()).toEqual([
      {
        from_id: "a",
        to_id: "b",
        kind: "usage-read",
        data_json: '{"value":2}',
      },
    ]);
  });

  it("keeps the last write across the 512-row chunk boundary", () => {
    const relations: ComponentRelation[] = [];
    // 512 distinct rows fill the first chunk exactly; the duplicate pair sits
    // in the second chunk, so a chunk-local dedupe bug cannot hide it.
    for (let i = 0; i < 512; i++) {
      relations.push(duplicateKey(`f${i}`, "t", "usage-read", { value: i }));
    }
    relations.push(duplicateKey("a", "b", "usage-read", { value: 1 }));
    relations.push(duplicateKey("a", "b", "usage-read", { value: 2 }));

    db.saveFileResultsBatch([makeFile(relations)], "run-1");

    const all = rows();
    expect(all).toHaveLength(513);
    expect(
      all.find((row) => row.from_id === "a" && row.to_id === "b"),
    ).toEqual({
      from_id: "a",
      to_id: "b",
      kind: "usage-read",
      data_json: '{"value":2}',
    });
  });
});
