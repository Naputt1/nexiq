import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  initOutputTables,
  initRouteTables,
  type RouteLinkRow,
  type RouteRow,
  type TaskContext,
} from "@nexiq/extension-sdk";
import { routeTask } from "../src/routeTask.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Base analyser tables the in-memory view database carries (subset of the
 * rust-core init_data_tables schema — getTaskData's single-project fallback
 * queries these unconditionally).
 */
const BASE_SCHEMA = `
  CREATE TABLE packages (id TEXT PRIMARY KEY, name TEXT, version TEXT, path TEXT);
  CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, package_id TEXT, hash TEXT, fingerprint TEXT, entry_point TEXT);
  CREATE TABLE scopes (id TEXT PRIMARY KEY, file_id INTEGER NOT NULL, parent_id TEXT, kind TEXT NOT NULL, entity_id TEXT, data_json TEXT);
  CREATE TABLE entities (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT, type TEXT, line INTEGER, "column" INTEGER, end_line INTEGER, end_column INTEGER, declaration_kind TEXT, data_json TEXT);
  CREATE TABLE symbols (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, scope_id TEXT NOT NULL, name TEXT NOT NULL, path TEXT, is_alias BOOLEAN DEFAULT 0, has_default BOOLEAN DEFAULT 0, data_json TEXT);
  CREATE TABLE renders (id TEXT PRIMARY KEY, file_id INTEGER NOT NULL, parent_entity_id TEXT NOT NULL, parent_render_id TEXT, render_index INTEGER NOT NULL, tag TEXT NOT NULL, symbol_id TEXT, line INTEGER, "column" INTEGER, kind TEXT NOT NULL, data_json TEXT);
  CREATE TABLE exports (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, symbol_id TEXT, entity_id TEXT, name TEXT, is_default BOOLEAN DEFAULT 0);
  CREATE TABLE relations (from_id TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL, file_id INTEGER, line INTEGER, "column" INTEGER, data_json TEXT, PRIMARY KEY (from_id, to_id, kind, line, "column"));
`;

type RouteSeed = Pick<
  RouteRow,
  "id" | "framework" | "path_pattern" | "route_type" | "route_kind"
> &
  Partial<RouteRow>;

function insertRoute(
  db: DatabaseType,
  row: RouteSeed,
): void {
  db.prepare(
    `INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, file_path, component_symbol_id, parent_route_id, params, priority, data_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.framework ?? "react-router",
    row.path_pattern,
    row.route_type ?? "page",
    row.route_kind,
    row.file_path ?? null,
    row.component_symbol_id ?? null,
    row.parent_route_id ?? null,
    row.params ?? null,
    row.priority ?? 0,
    row.data_json ?? null,
  );
}

type LinkSeed = Pick<RouteLinkRow, "id" | "link_type"> &
  Partial<RouteLinkRow>;

function insertLink(db: DatabaseType, row: LinkSeed): void {
  db.prepare(
    `INSERT INTO route_links (id, from_entity_id, to_route_id, path_pattern, link_type, line, "column", file_path, data_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.from_entity_id ?? null,
    row.to_route_id ?? null,
    row.path_pattern ?? null,
    row.link_type,
    row.line ?? null,
    row.column ?? null,
    row.file_path ?? null,
    row.data_json ?? null,
  );
}

function createViewDb(withRouteTables: boolean = true): DatabaseType {
  const db = new Database(":memory:");
  db.exec(BASE_SCHEMA);
  initOutputTables(db);
  if (withRouteTables) initRouteTables(db);
  return db;
}

function createContext(
  db: DatabaseType | undefined,
  overrides: Partial<TaskContext> = {},
): TaskContext {
  return {
    projectRoot: "/root",
    viewType: "router",
    ...(db ? { db } : {}),
    ...overrides,
  };
}

function runTask(context: TaskContext): void {
  routeTask.runSqlite(context);
}

function outNodes(db: DatabaseType) {
  return db
    .prepare(
      "SELECT id, name, type, combo_id, radius, display_name FROM out_nodes ORDER BY id",
    )
    .all() as {
    id: string;
    name: string;
    type: string;
    combo_id: string | null;
    radius: number;
    display_name: string;
  }[];
}

function outCombos(db: DatabaseType) {
  return db
    .prepare(
      "SELECT id, name, type, parent_id, radius, collapsed, display_name FROM out_combos ORDER BY id",
    )
    .all() as {
    id: string;
    name: string;
    type: string;
    parent_id: string | null;
    radius: number;
    collapsed: number;
    display_name: string;
  }[];
}

function outEdges(db: DatabaseType) {
  return db
    .prepare(
      "SELECT id, source, target, name, kind, meta_json FROM out_edges ORDER BY id",
    )
    .all() as {
    id: string;
    source: string;
    target: string;
    name: string;
    kind: string;
    meta_json: string | null;
  }[];
}

describe("routeTask", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "route-view-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates one node per route row", () => {
    const db = createViewDb();
    insertRoute(db, { id: "rr:/src/App.tsx#0", route_kind: "static", path_pattern: "/" });
    insertRoute(db, {
      id: "rr:/src/App.tsx#1",
      route_kind: "dynamic",
      path_pattern: "/users/:id",
    });

    runTask(createContext(db));

    const nodes = outNodes(db);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]).toMatchObject({
      id: "rr:/src/App.tsx#0",
      name: "/",
      type: "route",
      combo_id: null,
      display_name: "/",
    });
    expect(nodes[1]).toMatchObject({
      id: "rr:/src/App.tsx#1",
      name: "/users/:id",
      type: "route",
      display_name: "/users/:id · dynamic",
    });
  });

  it("nests child routes under a group combo per parent route", () => {
    const db = createViewDb();
    insertRoute(db, { id: "rr:root", route_kind: "static", path_pattern: "/" });
    insertRoute(db, {
      id: "rr:users",
      route_kind: "static",
      path_pattern: "/users",
      parent_route_id: "rr:root",
    });
    insertRoute(db, {
      id: "rr:users-id",
      route_kind: "dynamic",
      path_pattern: "/users/:id",
      parent_route_id: "rr:users",
    });
    // Parent reference pointing at a route that does not exist is ignored.
    insertRoute(db, {
      id: "rr:orphan",
      route_kind: "static",
      path_pattern: "/orphan",
      parent_route_id: "rr:missing",
    });

    runTask(createContext(db));

    const combos = outCombos(db);
    expect(combos).toHaveLength(2);
    expect(combos[0]).toMatchObject({
      id: "route-group:rr:root",
      name: "/",
      type: "route",
      parent_id: null,
      collapsed: 1,
      display_name: "/",
    });
    expect(combos[1]).toMatchObject({
      id: "route-group:rr:users",
      name: "/users",
      type: "route",
      parent_id: "route-group:rr:root",
      display_name: "/users",
    });

    const nodes = outNodes(db);
    expect(nodes.find((n) => n.id === "rr:root")?.combo_id).toBeNull();
    expect(nodes.find((n) => n.id === "rr:users")?.combo_id).toBe(
      "route-group:rr:root",
    );
    expect(nodes.find((n) => n.id === "rr:users-id")?.combo_id).toBe(
      "route-group:rr:users",
    );
    // Unknown parent reference leaves the node ungrouped.
    expect(nodes.find((n) => n.id === "rr:orphan")?.combo_id).toBeNull();
  });

  it("creates edges only for links whose endpoints resolve to nodes", () => {
    const db = createViewDb();
    // Base graph node for the linking component (as the router view input
    // would already contain).
    db.prepare(
      "INSERT INTO out_nodes (id, name, type, radius, display_name) VALUES (?, ?, ?, ?, ?)",
    ).run("e-nav", "Nav", "component", 20, "Nav");

    insertRoute(db, { id: "rr:home", route_kind: "static", path_pattern: "/" });
    insertRoute(db, { id: "rr:users", route_kind: "static", path_pattern: "/users" });

    insertLink(db, {
      id: "rrl:1",
      from_entity_id: "e-nav",
      to_route_id: "rr:users",
      link_type: "Link",
      file_path: "/src/Nav.tsx",
      line: 10,
      column: 5,
    });
    // Source entity has no node in the view -> skipped.
    insertLink(db, {
      id: "rrl:2",
      from_entity_id: "e-ghost",
      to_route_id: "rr:users",
      link_type: "useNavigate",
    });
    // Target route does not exist -> skipped.
    insertLink(db, {
      id: "rrl:3",
      from_entity_id: "e-nav",
      to_route_id: "rr:missing",
      link_type: "Link",
    });
    // No source at all -> skipped.
    insertLink(db, { id: "rrl:4", to_route_id: "rr:home", link_type: "redirect" });

    runTask(createContext(db));

    const edges = outEdges(db);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      id: "route-link:rrl:1",
      source: "e-nav",
      target: "rr:users",
      name: "Link",
      kind: "route-link",
    });
    expect(JSON.parse(edges[0].meta_json ?? "{}")).toEqual({
      opensTo: { fileName: "/src/Nav.tsx", line: 10, column: 5 },
    });
  });

  it("does not duplicate rows when run twice", () => {
    const db = createViewDb();
    insertRoute(db, { id: "rr:root", route_kind: "static", path_pattern: "/" });
    insertRoute(db, {
      id: "rr:users",
      route_kind: "static",
      path_pattern: "/users",
      parent_route_id: "rr:root",
    });
    db.prepare(
      "INSERT INTO out_nodes (id, name, type, radius, display_name) VALUES (?, ?, ?, ?, ?)",
    ).run("e-nav", "Nav", "component", 20, "Nav");
    insertLink(db, {
      id: "rrl:1",
      from_entity_id: "e-nav",
      to_route_id: "rr:users",
      link_type: "Link",
    });

    const context = createContext(db);
    runTask(context);
    const first = {
      nodes: outNodes(db),
      combos: outCombos(db),
      edges: outEdges(db),
    };

    runTask(context);
    expect(outNodes(db)).toEqual(first.nodes);
    expect(outCombos(db)).toEqual(first.combos);
    expect(outEdges(db)).toEqual(first.edges);
  });

  it("writes nothing and does not crash when the route tables are absent", () => {
    const db = createViewDb(false);

    runTask(createContext(db));

    expect(outNodes(db)).toEqual([]);
    expect(outCombos(db)).toEqual([]);
    expect(outEdges(db)).toEqual([]);
  });

  it("does nothing without a database", () => {
    expect(() => runTask(createContext(undefined))).not.toThrow();
  });

  it("reads unprefixed routes from the cache database when the view db lacks them", () => {
    const viewDb = createViewDb(false);
    const cachePath = path.join(tempDir, "cache.sqlite");
    const cacheDb = new Database(cachePath);
    cacheDb.exec(BASE_SCHEMA);
    initRouteTables(cacheDb);
    insertRoute(cacheDb, {
      id: "rr:/src/App.tsx#0",
      route_kind: "static",
      path_pattern: "/",
    });
    cacheDb.close();

    runTask(
      createContext(viewDb, { cacheDbPath: cachePath }),
    );

    const nodes = outNodes(viewDb);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      id: "rr:/src/App.tsx#0",
      name: "/",
      type: "route",
    });
  });

  it("aggregates workspace package routes with remapped ids via the cache db", () => {
    const viewDb = createViewDb(false);

    // Package database holding the routes for pkg-a.
    const pkgDbPath = path.join(tempDir, "pkg-a.sqlite");
    const pkgDb = new Database(pkgDbPath);
    pkgDb.exec(BASE_SCHEMA);
    initRouteTables(pkgDb);
    insertRoute(pkgDb, {
      id: "rr:/src/Home.tsx#0",
      route_kind: "static",
      path_pattern: "/",
    });
    pkgDb.close();

    // Root cache database with the workspace_packages index.
    const cachePath = path.join(tempDir, "workspace-cache.sqlite");
    const cacheDb = new Database(cachePath);
    cacheDb.exec(BASE_SCHEMA);
    cacheDb.exec(
      "CREATE TABLE workspace_packages (package_id TEXT PRIMARY KEY, name TEXT, version TEXT, path TEXT, db_path TEXT)",
    );
    cacheDb
      .prepare(
        "INSERT INTO workspace_packages (package_id, name, version, path, db_path) VALUES (?, ?, ?, ?, ?)",
      )
      .run("pkg-a", "pkg-a", "0.0.0", "packages/pkg-a", pkgDbPath);
    cacheDb.close();

    runTask(
      createContext(viewDb, { cacheDbPath: cachePath }),
    );

    const nodes = outNodes(viewDb);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      id: "workspace:pkg-a:rr:/src/Home.tsx#0",
      name: "/",
      type: "route",
    });
  });
});
