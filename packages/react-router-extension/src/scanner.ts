import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";
import type { RouteScanner, RouteScanContext } from "@nexiq/extension-sdk";
import { initRouteTables } from "@nexiq/extension-sdk";
import { extractSource } from "./extract.js";
import type { ExtractedLink, ExtractedRoute } from "./extract.js";
import {
  collectSourceFiles,
  normalizeRoutePath,
  toProjectPath,
} from "./paths.js";

interface FileLookup {
  id: number;
  path: string;
}

interface PendingRoute extends ExtractedRoute {
  id: string;
  filePath: string;
  componentSymbolId: string | null;
  params: string | null;
  parentRouteId: string | null;
}

interface PendingLink extends ExtractedLink {
  id: string;
  filePath: string;
  fromEntityId: string | null;
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
] as const;

const ROUTER_DEPENDENCIES = ["react-router", "react-router-dom"] as const;

function readManifest(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function declaresRouter(manifest: Record<string, unknown>): boolean {
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = manifest[field];
    if (typeof dependencies !== "object" || dependencies === null) {
      continue;
    }
    for (const dependency of ROUTER_DEPENDENCIES) {
      if (dependency in dependencies) {
        return true;
      }
    }
  }
  return false;
}

function loadTables(db: Database): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

function findFileRow(
  db: Database,
  tables: Set<string>,
  candidates: string[],
): FileLookup | null {
  if (!tables.has("files") || candidates.length === 0) {
    return null;
  }
  const placeholders = candidates.map(() => "?").join(", ");
  const row = db
    .prepare(`SELECT id, path FROM files WHERE path IN (${placeholders}) LIMIT 1`)
    .get(...candidates) as FileLookup | undefined;
  return row ?? null;
}

function resolveEnclosingEntity(
  db: Database,
  tables: Set<string>,
  fileId: number,
  name: string,
  line: number,
): string | null {
  if (!tables.has("entities") || !tables.has("scopes")) {
    return null;
  }
  const row = db
    .prepare(
      `SELECT e.id AS id
       FROM entities e
       JOIN scopes s ON s.id = e.scope_id
       WHERE s.file_id = ?
         AND e.name = ?
         AND (e.line IS NULL OR e.line <= ?)
         AND (e.end_line IS NULL OR e.end_line >= ?)
       ORDER BY e.line DESC
       LIMIT 1`,
    )
    .get(fileId, name, line, line) as { id: string } | undefined;
  return row?.id ?? null;
}

function resolveComponentSymbol(
  db: Database,
  tables: Set<string>,
  fileId: number | null,
  name: string,
): string | null {
  if (
    !tables.has("symbols") ||
    !tables.has("entities") ||
    !tables.has("scopes") ||
    !tables.has("exports")
  ) {
    return null;
  }
  const row = db
    .prepare(
      `SELECT sy.id AS id
       FROM symbols sy
       JOIN entities e ON e.id = sy.entity_id
       JOIN scopes sc ON sc.id = sy.scope_id
       LEFT JOIN exports ex ON ex.entity_id = e.id
       WHERE e.name = ? OR sy.name = ? OR ex.name = ?
       ORDER BY CASE WHEN sc.file_id = ? THEN 0 ELSE 1 END,
                CASE WHEN e.kind = 'component' THEN 0 ELSE 1 END,
                sy.id
       LIMIT 1`,
    )
    .get(name, name, name, fileId ?? -1) as { id: string } | undefined;
  return row?.id ?? null;
}

function resolveRouteId(
  routeIds: Map<string, string>,
  pathPattern: string | null,
): string | null {
  if (!pathPattern) {
    return null;
  }
  const exact = routeIds.get(pathPattern);
  if (exact) {
    return exact;
  }
  if (pathPattern.startsWith("/")) {
    return routeIds.get(normalizeRoutePath(pathPattern)) ?? null;
  }
  return null;
}

function persist(
  db: Database,
  routes: PendingRoute[],
  links: PendingLink[],
): void {
  const routeIds = new Map<string, string>();
  for (const route of routes) {
    if (!routeIds.has(route.pathPattern)) {
      routeIds.set(route.pathPattern, route.id);
    }
    const normalized = normalizeRoutePath(route.pathPattern);
    if (!routeIds.has(normalized)) {
      routeIds.set(normalized, route.id);
    }
  }

  const insertRoute = db.prepare(
    `INSERT OR REPLACE INTO routes (
       id, framework, path_pattern, route_type, route_kind, file_path,
       component_symbol_id, parent_route_id, params, priority, data_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertLink = db.prepare(
    `INSERT OR REPLACE INTO route_links (
       id, from_entity_id, to_route_id, path_pattern, link_type, line,
       "column", file_path, data_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  db.transaction(() => {
    db.prepare("DELETE FROM route_links WHERE id LIKE 'rrl:%'").run();
    db.prepare("DELETE FROM routes WHERE framework = 'react-router'").run();
    for (const route of routes) {
      insertRoute.run(
        route.id,
        "react-router",
        route.pathPattern,
        route.routeType,
        route.routeKind,
        route.filePath,
        route.componentSymbolId,
        route.parentRouteId,
        route.params,
        route.priority,
        JSON.stringify(route.data),
      );
    }
    for (const link of links) {
      insertLink.run(
        link.id,
        link.fromEntityId,
        resolveRouteId(routeIds, link.pathPattern),
        link.pathPattern,
        link.linkType,
        link.line,
        link.column,
        link.filePath,
        null,
      );
    }
  })();
}

/**
 * Route scanner for projects that declare routes with React Router.
 *
 * Handles declarative `<Routes>/<Route>` trees, `createBrowserRouter` /
 * `createHashRouter` / `useRoutes` configuration arrays and navigation
 * references from `<Link>`, `<Navigate>`, `useNavigate()` and `navigate()`.
 */
export class ReactRouterScanner implements RouteScanner {
  readonly id = "react-router";
  readonly framework = "react-router";

  supported(context: RouteScanContext): boolean {
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [context.projectRoot];
    let foundManifest = false;
    for (const root of roots) {
      const manifest = readManifest(path.join(root, "package.json"));
      if (!manifest) {
        continue;
      }
      foundManifest = true;
      if (declaresRouter(manifest)) {
        return true;
      }
    }
    return !foundManifest;
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initRouteTables(db);

    const tables = loadTables(db);
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [projectRoot];
    const files = [...new Set(roots.flatMap(collectSourceFiles))].sort(
      (a, b) => a.localeCompare(b),
    );

    const routes: PendingRoute[] = [];
    const links: PendingLink[] = [];

    for (const absolutePath of files) {
      const primaryPath = toProjectPath(projectRoot, absolutePath);
      const candidates = [
        ...new Set([
          primaryPath,
          ...roots.map((root) => toProjectPath(root, absolutePath)),
        ]),
      ];
      const fileRow = findFileRow(db, tables, candidates);
      const filePath = fileRow?.path ?? primaryPath;
      const fileId = fileRow?.id ?? null;

      let source: string;
      try {
        source = fs.readFileSync(absolutePath, "utf8");
      } catch {
        continue;
      }

      const extracted = extractSource(source);
      if (!extracted) {
        continue;
      }

      const fileRoutes = extracted.routes.map((route, index) => ({
        ...route,
        id: `rr:${filePath}#${index}`,
        filePath,
        componentSymbolId: route.componentName
          ? resolveComponentSymbol(db, tables, fileId, route.componentName)
          : null,
        params:
          route.data.dynamicParams.length > 0
            ? JSON.stringify(route.data.dynamicParams)
            : null,
        parentRouteId:
          route.parentIndex === null
            ? null
            : `rr:${filePath}#${route.parentIndex}`,
      }));
      routes.push(...fileRoutes);

      const fileLinks = extracted.links.map((link, index) => ({
        ...link,
        id: `rrl:${filePath}#${index}`,
        filePath,
        fromEntityId:
          fileId !== null && link.entityName !== null
            ? resolveEnclosingEntity(
                db,
                tables,
                fileId,
                link.entityName,
                link.line,
              )
            : null,
      }));
      links.push(...fileLinks);
    }

    persist(db, routes, links);
  }
}
