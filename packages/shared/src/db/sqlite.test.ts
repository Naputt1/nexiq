import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteDB } from "./sqlite.js";

// Minimal DDL for every table getAllData reads with SELECT *.
const BASE_DDL = `
  CREATE TABLE packages (id TEXT PRIMARY KEY, name TEXT);
  CREATE TABLE package_dependencies (id TEXT PRIMARY KEY);
  CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT);
  CREATE TABLE entities (id TEXT PRIMARY KEY, scope_id TEXT, data_json TEXT);
  CREATE TABLE scopes (id TEXT PRIMARY KEY, file_id INTEGER, data_json TEXT);
  CREATE TABLE symbols (id TEXT PRIMARY KEY, entity_id TEXT, scope_id TEXT, data_json TEXT);
  CREATE TABLE renders (id TEXT PRIMARY KEY, parent_entity_id TEXT, data_json TEXT);
  CREATE TABLE exports (id TEXT PRIMARY KEY, scope_id TEXT, name TEXT, is_default INTEGER);
  CREATE TABLE analysis_runs (id TEXT PRIMARY KEY);
  CREATE TABLE file_run_status (file_id INTEGER PRIMARY KEY);
  CREATE TABLE file_analysis_errors (id TEXT PRIMARY KEY);
  CREATE TABLE resolve_errors (id TEXT PRIMARY KEY);
`;

function openDb(
  relationsDdl: string,
  setup: (db: Database.Database) => void,
): SqliteDB {
  const raw = new Database(":memory:");
  raw.exec(BASE_DDL);
  raw.exec(relationsDdl);
  setup(raw);
  return new SqliteDB(raw);
}

describe("SqliteDB legacy relations schemas (#263)", () => {
  it("reads a v21 database (id_map present, no relations.label column)", () => {
    const db = openDb(
      `
      CREATE TABLE id_map (n INTEGER PRIMARY KEY, txt TEXT NOT NULL);
      CREATE TABLE relations (
        file_id INTEGER, from_id INTEGER, to_id INTEGER, kind TEXT,
        line INTEGER, "column" INTEGER, data_json TEXT
      );
      `,
      (raw) => {
        raw
          .prepare("INSERT INTO id_map (n, txt) VALUES (?, ?)")
          .run(1, "a.vue:A");
        raw
          .prepare("INSERT INTO id_map (n, txt) VALUES (?, ?)")
          .run(2, "b.vue:B");
        raw
          .prepare(
            `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column", data_json)
             VALUES (1, 1, 2, 'imports', 3, 2, '{}')`,
          )
          .run();
      },
    );

    const data = db.getAllData();
    expect(data.relations).toHaveLength(1);
    const rel = data.relations[0];
    expect(rel?.from_id).toBe("a.vue:A");
    expect(rel?.to_id).toBe("b.vue:B");
    expect(rel?.label).toBeUndefined();
    expect(db.getEdges()).toEqual([
      { from: "a.vue:A", to: "b.vue:B", label: "imports" },
    ]);
    db.db.close();
  });

  it("reads a pre-v21 TEXT database (no id_map, TEXT endpoints)", () => {
    const db = openDb(
      `
      CREATE TABLE relations (
        file_id INTEGER, from_id TEXT, to_id TEXT, kind TEXT,
        line INTEGER, "column" INTEGER, data_json TEXT
      );
      `,
      (raw) => {
        raw
          .prepare(
            `INSERT INTO relations (file_id, from_id, to_id, kind, line, "column", data_json)
             VALUES (1, 'a.vue:A', 'b.vue:B', 'imports', 0, -1, '{}')`,
          )
          .run();
      },
    );

    const data = db.getAllData();
    expect(data.relations).toHaveLength(1);
    const rel = data.relations[0];
    expect(rel?.from_id).toBe("a.vue:A");
    expect(rel?.to_id).toBe("b.vue:B");
    // Storage sentinels still map back to NULL on the TEXT path.
    expect(rel?.line).toBeNull();
    expect(rel?.column).toBeNull();
    expect(rel?.label).toBeUndefined();
    expect(db.getEdges()).toEqual([
      { from: "a.vue:A", to: "b.vue:B", label: "imports" },
    ]);
    db.db.close();
  });
});
