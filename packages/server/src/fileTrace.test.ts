import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  getFileTraceSummary,
  instrumentDatabase,
  recordFile,
  resetFileTrace,
  withToolTrace,
} from "./fileTrace.js";

afterEach(() => {
  delete process.env.NEXIQ_TRACE_FILES;
  resetFileTrace();
});

describe("fileTrace", () => {
  it("is inert when NEXIQ_TRACE_FILES is unset", async () => {
    await withToolTrace("list_files", async () => {
      recordFile("/src/a.ts");
    });

    expect(getFileTraceSummary()).toEqual({
      enabled: false,
      calls: [],
      distinctFiles: 0,
      files: [],
    });
  });

  it("records a per-call set and the running union", async () => {
    process.env.NEXIQ_TRACE_FILES = "1";

    await withToolTrace("one", async () => {
      recordFile("/src/a.ts");
      recordFile("src/b.ts");
    });
    await withToolTrace("two", async () => {
      recordFile("/src/a.ts");
    });

    const summary = getFileTraceSummary();
    expect(summary.calls).toEqual([
      {
        tool: "one",
        files: ["/src/a.ts", "/src/b.ts"],
        unionSize: 2,
      },
      { tool: "two", files: ["/src/a.ts"], unionSize: 2 },
    ]);
    expect(summary.distinctFiles).toBe(2);
  });

  it("scans detail rows and prefixes package paths", async () => {
    process.env.NEXIQ_TRACE_FILES = "1";
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT);
      CREATE TABLE entities (id INTEGER PRIMARY KEY, file_id INTEGER);
      INSERT INTO files (id, path) VALUES (1, '/src/a.ts'), (2, '/src/b.ts');
      INSERT INTO entities (id, file_id) VALUES (10, 1), (11, 2);
    `);
    instrumentDatabase(db, "/packages/web");

    await withToolTrace("get_symbol_info", async () => {
      const row = db
        .prepare(
          "SELECT e.id, f.path AS file FROM entities e JOIN files f ON f.id = e.file_id WHERE e.id = 10",
        )
        .get();
      expect(row).toEqual({ id: 10, file: "/src/a.ts" });
      db.prepare(
        "SELECT f.path AS fileName FROM entities e JOIN files f ON f.id = e.file_id WHERE e.id = 11",
      ).get();
    });

    expect(getFileTraceSummary().files).toEqual([
      "/packages/web/src/a.ts",
      "/packages/web/src/b.ts",
    ]);
    db.close();
  });

  it("resolves file_id-only rows", async () => {
    process.env.NEXIQ_TRACE_FILES = "1";
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT);
      CREATE TABLE scopes (id INTEGER PRIMARY KEY, file_id INTEGER);
      INSERT INTO files (id, path) VALUES (1, '/src/a.ts');
      INSERT INTO scopes (id, file_id) VALUES (7, 1);
    `);
    instrumentDatabase(db);

    await withToolTrace("get_relations", async () => {
      db.prepare("SELECT id, file_id FROM scopes").all();
    });

    expect(getFileTraceSummary().files).toEqual(["/src/a.ts"]);
    db.close();
  });
});
