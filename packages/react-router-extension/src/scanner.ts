import fs from "node:fs";
import path from "node:path";
import type { RouteScanner, RouteScanContext } from "@nexiq/extension-sdk";
import {
  collectSourceFiles,
  exportedLocalNames,
  findConfigFile,
  findFileRow,
  getDefaultExportStringProps,
  initRouteTables,
  listTables,
  parseSource,
  refreshRouteTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  toProjectPath,
} from "@nexiq/extension-sdk";
import { extractSource } from "./extract.js";
import type { ExtractedLink, ExtractedRoute } from "./extract.js";
import { extractFrameworkRoutes } from "./framework.js";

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

/** React Router framework config files that may set `appDirectory`. */
const REACT_ROUTER_CONFIG_FILENAMES = [
  "react-router.config.ts",
  "react-router.config.mts",
  "react-router.config.js",
  "react-router.config.mjs",
] as const;

/** Framework-mode route declaration files inside the app directory. */
const FRAMEWORK_ROUTES_FILENAMES = [
  "routes.ts",
  "routes.tsx",
  "routes.js",
  "routes.jsx",
  "routes.mts",
  "routes.mjs",
] as const;

/** Default framework app directory when the config does not say otherwise. */
const DEFAULT_APP_DIRECTORY = "app";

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
 * `useRoutes` configuration arrays, framework-mode `routes.ts`
 * declarations (`route()` / `index()` / `layout()` / `prefix()`) and
 * navigation references from `<Link>`, `<Navigate>`, `useNavigate()` and
 * `navigate()`.
 */
export class ReactRouterScanner implements RouteScanner {
  readonly id = "react-router";
  readonly framework = "react-router";

  /**
   * The framework app directory of a project root: `appDirectory` from
   * `react-router.config.*` when configured, else the default `app/`.
   */
  private resolveAppDirectory(root: string): string {
    const configFile = findConfigFile(root, REACT_ROUTER_CONFIG_FILENAMES);
    const props =
      configFile !== null ? getDefaultExportStringProps(configFile) : null;
    const appDirectory = props?.appDirectory;
    return path.join(
      root,
      typeof appDirectory === "string" && appDirectory.length > 0
        ? appDirectory
        : DEFAULT_APP_DIRECTORY,
    );
  }

  /**
   * Routes declared by a framework-mode `routes.ts` under the app
   * directory, when one exists. File references resolve relative to the
   * app directory. The component symbol resolves through the referenced
   * file's default export when it can be identified; otherwise the row
   * stays file-referenced only.
   */
  private frameworkRoutesForRoot(
    db: RouteScanContext["db"],
    tables: Set<string>,
    projectRoot: string,
    root: string,
  ): PendingRoute[] {
    const appDir = this.resolveAppDirectory(root);
    const routesFile = findConfigFile(appDir, FRAMEWORK_ROUTES_FILENAMES);
    if (routesFile === null) {
      return [];
    }
    let source: string;
    try {
      source = fs.readFileSync(routesFile, "utf8");
    } catch {
      return [];
    }
    const extracted = extractFrameworkRoutes(source);
    if (extracted.length === 0) {
      return [];
    }
    const routesFilePath = toProjectPath(projectRoot, routesFile);
    return extracted.map((route, index) => {
      const absoluteFile = path.resolve(appDir, route.fileRef);
      const candidates = [
        ...new Set([
          toProjectPath(projectRoot, absoluteFile),
          toProjectPath(root, absoluteFile),
        ]),
      ];
      const fileRow = findFileRow(db, tables, candidates);
      let componentSymbolId: string | null = null;
      if (fileRow?.id != null) {
        try {
          const ast = parseSource(fs.readFileSync(absoluteFile, "utf8"));
          const localName = ast
            ? exportedLocalNames(ast).get("default")
            : undefined;
          if (localName !== undefined) {
            componentSymbolId = resolveComponentSymbol(
              db,
              tables,
              fileRow.id,
              localName,
            );
          }
        } catch {
          componentSymbolId = null;
        }
      }
      return {
        pathPattern: route.pathPattern,
        routeType: route.routeType,
        routeKind: route.routeKind,
        componentName: null,
        parentIndex: route.parentIndex,
        data: route.data,
        priority: route.priority,
        id: `rrf:${routesFilePath}#${index}`,
        filePath: fileRow?.path ?? candidates[0] ?? route.fileRef,
        componentSymbolId,
        params:
          route.data.dynamicParams.length > 0
            ? JSON.stringify(route.data.dynamicParams)
            : null,
        parentRouteId:
          route.parentIndex === null
            ? null
            : `rrf:${routesFilePath}#${route.parentIndex}`,
      };
    });
  }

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

  /**
   * Roots that actually declare React Router (or have no manifest, the
   * scan-anyway fallback). In a multi-root workspace the sibling packages
   * without the dependency must not contribute routes merely because
   * another root declared the router.
   */
  private routerRoots(roots: readonly string[]): string[] {
    const kept = roots.filter((root) => {
      const manifest = readManifest(path.join(root, "package.json"));
      return manifest === null || declaresRouter(manifest);
    });
    return kept.length > 0 ? [...kept] : [...roots];
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initRouteTables(db);

    const tables = listTables(db);
    const roots = this.routerRoots(
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [projectRoot],
    );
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

    for (const root of [...new Set(roots)]) {
      routes.push(
        ...this.frameworkRoutesForRoot(db, tables, projectRoot, root),
      );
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
