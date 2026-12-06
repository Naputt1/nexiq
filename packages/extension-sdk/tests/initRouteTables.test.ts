import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteLinkRow, RouteRow } from "@nexiq/shared";
import { initRouteTables } from "../src/index.js";

interface TableInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: 0 | 1;
  dflt_value: string | null;
  pk: number;
}

interface TableNameRow {
  name: string;
}

const open = (): Database.Database => new Database(":memory:");

const tableInfo = (db: Database.Database, table: string): TableInfoRow[] =>
  db.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];

const tableNames = (db: Database.Database): string[] =>
  (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as TableNameRow[]
  ).map((row) => row.name);

const notNullColumns = (db: Database.Database, table: string): string[] =>
  tableInfo(db, table)
    .filter((column) => column.notnull === 1)
    .map((column) => column.name);

describe("initRouteTables", () => {
  const databases: Database.Database[] = [];

  const createDb = (): Database.Database => {
    const db = open();
    databases.push(db);
    return db;
  };

  afterEach(() => {
    while (databases.length > 0) {
      databases.pop()?.close();
    }
  });

  it("creates the routes table with the expected columns", () => {
    const db = createDb();
    initRouteTables(db);

    expect(tableInfo(db, "routes").map((column) => column.name)).toEqual([
      "id",
      "framework",
      "path_pattern",
      "route_type",
      "route_kind",
      "file_path",
      "component_symbol_id",
      "parent_route_id",
      "params",
      "priority",
      "data_json",
    ]);
    expect(notNullColumns(db, "routes")).toEqual([
      "framework",
      "path_pattern",
      "route_type",
      "route_kind",
      "priority",
    ]);
    expect(tableInfo(db, "routes")[0]).toMatchObject({ name: "id", pk: 1 });
  });

  it("creates the route_links table with the expected columns", () => {
    const db = createDb();
    initRouteTables(db);

    expect(tableInfo(db, "route_links").map((column) => column.name)).toEqual([
      "id",
      "from_entity_id",
      "to_route_id",
      "path_pattern",
      "link_type",
      "line",
      "column",
      "file_path",
      "data_json",
    ]);
    expect(notNullColumns(db, "route_links")).toEqual(["link_type"]);
    expect(tableInfo(db, "route_links")[0]).toMatchObject({ name: "id", pk: 1 });
  });

  it("is idempotent", () => {
    const db = createDb();
    initRouteTables(db);
    const before = tableNames(db);
    expect(() => initRouteTables(db)).not.toThrow();
    expect(tableNames(db)).toEqual(before);
    expect(tableInfo(db, "routes")).toHaveLength(11);
    expect(tableInfo(db, "route_links")).toHaveLength(9);
  });

  it("leaves pre-existing tables untouched", () => {
    const db = createDb();
    db.exec("CREATE TABLE pre_existing (id TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT INTO pre_existing (id, value) VALUES (?, ?)").run(
      "a",
      "keep",
    );

    initRouteTables(db);

    expect(tableNames(db).sort()).toEqual(
      ["pre_existing", "route_links", "routes"].sort(),
    );
    expect(tableNames(db)).toContain("pre_existing");
    expect(
      db.prepare("SELECT id, value FROM pre_existing").all(),
    ).toEqual([{ id: "a", value: "keep" }]);
  });

  it("round-trips route and route link rows", () => {
    const db = createDb();
    initRouteTables(db);

    const route: RouteRow = {
      id: "route:dashboard",
      framework: "nextjs",
      path_pattern: "/dashboard/[id]",
      route_type: "page",
      route_kind: "dynamic",
      file_path: "app/dashboard/[id]/page.tsx",
      component_symbol_id: "symbol:123",
      parent_route_id: null,
      params: "id",
      priority: 5,
      data_json: JSON.stringify({ fullPath: "/dashboard/[id]" }),
    };
    const link: RouteLinkRow = {
      id: "link:1",
      from_entity_id: "entity:1",
      to_route_id: route.id,
      path_pattern: "/dashboard/[id]",
      link_type: "Link",
      line: 12,
      column: 8,
      file_path: "app/page.tsx",
      data_json: null,
    };

    db.prepare(
      `INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, file_path, component_symbol_id, parent_route_id, params, priority, data_json)
       VALUES (@id, @framework, @path_pattern, @route_type, @route_kind, @file_path, @component_symbol_id, @parent_route_id, @params, @priority, @data_json)`,
    ).run(route);
    db.prepare(
      `INSERT INTO route_links (id, from_entity_id, to_route_id, path_pattern, link_type, line, "column", file_path, data_json)
       VALUES (@id, @from_entity_id, @to_route_id, @path_pattern, @link_type, @line, @column, @file_path, @data_json)`,
    ).run(link);

    expect(db.prepare("SELECT * FROM routes").all()).toEqual([route]);
    expect(db.prepare("SELECT * FROM route_links").all()).toEqual([link]);
  });
});
