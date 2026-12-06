import { afterEach, describe, expect, it } from "vitest";
import { SqliteDB as AnalyserSqliteDB } from "./sqlite.ts";
import { SqliteDB } from "@nexiq/shared";

const ROUTES_DDL = `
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
    priority INTEGER NOT NULL DEFAULT 1000,
    data_json TEXT
  );
`;

const ROUTE_LINKS_DDL = `
  CREATE TABLE route_links (
    id TEXT PRIMARY KEY,
    from_entity_id TEXT,
    to_route_id TEXT,
    path_pattern TEXT,
    link_type TEXT NOT NULL,
    line INTEGER,
    "column" INTEGER,
    file_path TEXT,
    data_json TEXT
  );
`;

const dbs: { close(): void }[] = [];
afterEach(() => {
  while (dbs.length) {
    dbs.pop()?.close();
  }
});

describe("SqliteDB.getAllData route tables", () => {
  it("returns undefined routes and route_links when the tables are absent", () => {
    const analyserDb = new AnalyserSqliteDB(":memory:");
    dbs.push(analyserDb);
    const db = new SqliteDB(analyserDb.db);
    dbs.push(db);

    const data = db.getAllData();
    expect(data.routes).toBeUndefined();
    expect(data.route_links).toBeUndefined();
  });

  it("returns route rows when the tables exist", () => {
    const analyserDb = new AnalyserSqliteDB(":memory:");
    dbs.push(analyserDb);
    analyserDb.db.exec(`${ROUTES_DDL}\n${ROUTE_LINKS_DDL}`);
    analyserDb.db
      .prepare(
        `INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority)
         VALUES ('rr:a#0', 'react-router', '/', 'root', 'static', 1000)`,
      )
      .run();
    analyserDb.db
      .prepare(
        `INSERT INTO route_links (id, link_type, "column")
         VALUES ('rrl:a#0', 'Link', 8)`,
      )
      .run();
    const db = new SqliteDB(analyserDb.db);
    dbs.push(db);

    const data = db.getAllData();
    expect(data.routes).toHaveLength(1);
    expect(data.routes?.[0]).toMatchObject({
      id: "rr:a#0",
      framework: "react-router",
      path_pattern: "/",
    });
    expect(data.route_links).toHaveLength(1);
    expect(data.route_links?.[0]).toMatchObject({
      id: "rrl:a#0",
      link_type: "Link",
      column: 8,
    });
  });

  it("reads each route table independently", () => {
    const analyserDb = new AnalyserSqliteDB(":memory:");
    dbs.push(analyserDb);
    analyserDb.db.exec(ROUTES_DDL);
    const db = new SqliteDB(analyserDb.db);
    dbs.push(db);

    const data = db.getAllData();
    expect(data.routes).toHaveLength(0);
    expect(data.route_links).toBeUndefined();
  });
});
