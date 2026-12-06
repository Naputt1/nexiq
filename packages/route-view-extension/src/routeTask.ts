import fs from "node:fs";
import {
  getTaskData,
  type GraphViewTask,
  type RouteLinkRow,
  type RouteRow,
  type TaskContext,
} from "@nexiq/extension-sdk";

/** Node (and group combo) type emitted for route rows. */
const ROUTE_TYPE = "route";
const ROUTE_RADIUS = 18;
const GROUP_RADIUS = 22;
const GROUP_PREFIX = "route-group:";
const EDGE_PREFIX = "route-link:";

type SqliteDatabase = NonNullable<TaskContext["db"]>;

interface RouteRows {
  routes: RouteRow[];
  route_links: RouteLinkRow[];
}

const EMPTY_ROWS: RouteRows = { routes: [], route_links: [] };

/** Group combo id representing a route's children. */
function groupId(routeId: string): string {
  return `${GROUP_PREFIX}${routeId}`;
}

/**
 * Node label: static routes show the bare pattern, dynamic ones append the
 * route kind (e.g. "/users/:id · dynamic").
 */
function displayName(row: Pick<RouteRow, "path_pattern" | "route_kind">): string {
  return row.route_kind === "static"
    ? row.path_pattern
    : `${row.path_pattern} · ${row.route_kind}`;
}

function listTables(db: SqliteDatabase): Set<string> {
  return new Set(
    (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') UNION SELECT name FROM sqlite_temp_master WHERE type IN ('table', 'view')",
        )
        .all() as { name: string }[]
    ).map((row) => row.name),
  );
}

function selectRouteRows(db: SqliteDatabase, tables: Set<string>): RouteRows {
  return {
    routes: tables.has("routes")
      ? (db.prepare("SELECT * FROM routes").all() as RouteRow[])
      : [],
    route_links: tables.has("route_links")
      ? (db.prepare("SELECT * FROM route_links").all() as RouteLinkRow[])
      : [],
  };
}

/**
 * Read route rows for the view task. Route data surfaces through up to four
 * channels, tried in order:
 *
 * 1. an aggregated task data cache the caller provided,
 * 2. the task's SQLite context database when it was seeded with the
 *    aggregated `routes`/`route_links` tables (IDs already remapped),
 * 3. the extension-sdk `getTaskData` aggregation over the workspace package
 *    databases (or the context database in single-project mode),
 * 4. the real cache database behind `cacheDbPath` — the in-memory view
 *    database is initialized with the base analyser tables only, so a
 *    single-project cache keeps its route tables out of context.db.
 *
 * Every channel yields the same workspace-remapped IDs (or the same local IDs
 * in single-project mode), so node IDs stay consistent with the input graph.
 */
function readRouteRows(context: TaskContext): RouteRows {
  const cached = context.taskDataCache;
  if (cached?.routes?.length || cached?.route_links?.length) {
    return {
      routes: cached.routes ?? [],
      route_links: cached.route_links ?? [],
    };
  }

  const db = context.db;
  if (!db) return EMPTY_ROWS;

  const tables = listTables(db);
  if (tables.has("routes") || tables.has("route_links")) {
    return selectRouteRows(db, tables);
  }

  // getTaskData reads the base analyser tables unconditionally, so only call
  // it when they (or the workspace marker) are present.
  if (tables.has("workspace_packages") || tables.has("files")) {
    const aggregated = getTaskData({ ...context, taskDataCache: undefined });
    if (aggregated.routes?.length || aggregated.route_links?.length) {
      return {
        routes: aggregated.routes ?? [],
        route_links: aggregated.route_links ?? [],
      };
    }
  }

  const cacheDbPath = context.cacheDbPath;
  if (!cacheDbPath || !fs.existsSync(cacheDbPath)) return EMPTY_ROWS;

  const DbConstructor = db.constructor as new (
    path: string,
    options?: { readonly?: boolean },
  ) => SqliteDatabase;
  let cacheDb: SqliteDatabase;
  try {
    cacheDb = new DbConstructor(cacheDbPath, { readonly: true });
  } catch {
    return EMPTY_ROWS;
  }

  try {
    const cacheTables = listTables(cacheDb);
    if (cacheTables.has("workspace_packages")) {
      const aggregated = getTaskData({
        ...context,
        db: cacheDb,
        taskDataCache: undefined,
      });
      return {
        routes: aggregated.routes ?? [],
        route_links: aggregated.route_links ?? [],
      };
    }
    return selectRouteRows(cacheDb, cacheTables);
  } finally {
    cacheDb.close();
  }
}

/**
 * Task that renders scanned routes (written by the route scanner extensions
 * into `routes`/`route_links`) as graph nodes in the router view.
 *
 * Output:
 * - one `route` node per route row, labelled with its path pattern;
 * - one `route-group` combo per route that has children, so layout/root
 *   routes contain their child routes (matching the file view's combo
 *   containment convention);
 * - one `route-link` edge per navigation link whose endpoints resolve to
 *   nodes in the view.
 */
export const routeTask: GraphViewTask = {
  id: "route-view",
  priority: 20,
  runSqlite: (context: TaskContext) => {
    const db = context.db;
    if (!db) return;

    const { routes, route_links } = readRouteRows(context);
    if (routes.length === 0 && route_links.length === 0) return;

    const routeIds = new Set(routes.map((route) => route.id));
    // A route is a container when other routes reference it as their parent.
    const parents = new Set(
      routes
        .map((route) => route.parent_route_id)
        .filter(
          (parentId): parentId is string =>
            parentId !== null && routeIds.has(parentId),
        ),
    );

    const insCombo = db.prepare(
      "INSERT OR IGNORE INTO out_combos (id, name, type, parent_id, radius, collapsed, display_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const insNode = db.prepare(
      "INSERT OR IGNORE INTO out_nodes (id, name, type, combo_id, radius, display_name) VALUES (?, ?, ?, ?, ?, ?)",
    );

    // One group combo per route with children, nested under the
    // grandparent's group when the route tree is deeper than one level.
    for (const route of routes) {
      if (!parents.has(route.id)) continue;
      const parentGroupId =
        route.parent_route_id && parents.has(route.parent_route_id)
          ? groupId(route.parent_route_id)
          : null;
      insCombo.run(
        groupId(route.id),
        route.path_pattern,
        ROUTE_TYPE,
        parentGroupId,
        GROUP_RADIUS,
        1,
        displayName(route),
      );
    }

    // One node per route; child routes sit inside their parent's group.
    for (const route of routes) {
      const comboId =
        route.parent_route_id && parents.has(route.parent_route_id)
          ? groupId(route.parent_route_id)
          : null;
      insNode.run(
        route.id,
        route.path_pattern,
        ROUTE_TYPE,
        comboId,
        ROUTE_RADIUS,
        displayName(route),
      );
    }

    // One edge per navigation link. The source resolves against the nodes
    // already in the view (route rows contribute the targets); links whose
    // source entity or target route has no node are skipped.
    const insEdge = db.prepare(
      "INSERT OR IGNORE INTO out_edges (id, source, target, name, kind, meta_json) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const nodeExists = db.prepare("SELECT 1 FROM out_nodes WHERE id = ?");
    for (const link of route_links) {
      const target = link.to_route_id;
      if (!target || !routeIds.has(target)) continue;

      const source = link.from_entity_id;
      if (!source || !nodeExists.get(source)) continue;

      const meta =
        link.file_path && link.line
          ? JSON.stringify({
              opensTo: {
                fileName: link.file_path,
                line: link.line,
                column: link.column ?? 0,
              },
            })
          : null;

      insEdge.run(
        `${EDGE_PREFIX}${link.id}`,
        source,
        target,
        link.link_type,
        "route-link",
        meta,
      );
    }
  },
};
