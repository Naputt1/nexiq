import fs from "node:fs";
import path from "node:path";
import type { RouteScanner, RouteScanContext } from "@nexiq/extension-sdk";
import {
  collectSourceFiles,
  findFileRow,
  initRouteTables,
  listTables,
  refreshRouteTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  toProjectPath,
} from "@nexiq/extension-sdk";
import { extractSource } from "./extract.js";
import type { ExtractedLink, ExtractedRoute } from "./extract.js";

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

/**
 * Route scanner for projects that declare routes with React Router.
 *
 * Handles declarative `<Routes>/<Route>` trees, React Router v5
 * `<Switch>/<Route>` trees, `createBrowserRouter` / `createHashRouter` /
 * `useRoutes` configuration arrays and navigation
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

    const tables = listTables(db);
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

    refreshRouteTables(
      db,
      routes.map((route) => ({ ...route, framework: "react-router" })),
      links.map((link) => ({
        id: link.id,
        fromEntityId: link.fromEntityId,
        pathPattern: link.pathPattern,
        linkType: link.linkType,
        line: link.line,
        column: link.column,
        filePath: link.filePath,
      })),
      { routeFramework: "react-router", routeLinkIdPrefix: "rrl:" },
    );
  }
}
