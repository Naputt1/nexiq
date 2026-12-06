import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";
import type { RouteData, RouteType } from "@nexiq/shared";
import type {
  PersistLinkRow,
  PersistRouteRow,
  RouteScanContext,
  RouteScanner,
} from "@nexiq/extension-sdk";
import {
  analyzePath,
  computePriority,
  findFileRow,
  initRouteTables,
  listTables,
  refreshRouteTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  toProjectPath,
} from "@nexiq/extension-sdk";
import { extractSource } from "./extract.js";
import type { ExtractedSource } from "./extract.js";
import {
  buildUrlPath,
  dirUrlSegment,
  mergeLazyFiles,
  parseRouteFileName,
} from "./paths.js";
import type { ParsedRouteFile } from "./paths.js";

/** Unique scanner id persisted in route rows' framework column. */
export const SCANNER_ID = "tanstack";
export const FRAMEWORK = "tanstack";
/**
 * Deterministic route id prefix: `tsr:/src/routes/about.tsx`. Distinct from
 * the other scanners' prefixes so rows can coexist in the shared tables.
 */
export const ROUTE_ID_PREFIX = "tsr:";
/** Route link id prefix (`tsrl:/src/routes/about.tsx#0`); scopes the link
 * delete step of refreshRouteTables so concurrent scanners never clobber
 * each other. */
export const LINK_ID_PREFIX = "tsrl:";

/**
 * Directory convention scanned for file-based routes. Only `src/routes/` is
 * recognized (TanStack Router's default file-route directory); other roots
 * such as `app/routes/` are intentionally not scanned.
 */
const ROUTES_DIR_CANDIDATES = [path.join("src", "routes")] as const;

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
] as const;

const ROUTER_DEPENDENCIES = ["@tanstack/react-router"] as const;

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

function scanRoots(context: RouteScanContext): string[] {
  const roots =
    context.analysisPaths && context.analysisPaths.length > 0
      ? context.analysisPaths
      : [context.projectRoot];
  return [...new Set(roots)].sort((a, b) => a.localeCompare(b));
}

/** Find the file-route directory of a project root (`src/routes/`). */
export function findRoutesDir(root: string): string | null {
  for (const candidate of ROUTES_DIR_CANDIDATES) {
    const routesDir = path.join(root, candidate);
    try {
      if (fs.statSync(routesDir).isDirectory()) {
        return routesDir;
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/** The tables and roots a scan shares across the directory walk. */
interface ScanScope {
  db: Database;
  tables: Set<string>;
  projectRoot: string;
  roots: readonly string[];
}

/** Accumulated URL semantics of the directories above the current one. */
interface DirectoryState {
  urlSegments: string[];
  parentRouteId: string | null;
}

interface RowArgs {
  pathPattern: string;
  routeType: RouteType;
  isIndex: boolean;
  isRoot: boolean;
  parentRouteId: string | null;
  flags: string[];
}

/**
 * Route scanner for TanStack Router projects using the file-based routes
 * convention (`src/routes/`). Emits one row per route file — `__root.tsx`
 * root, `index.tsx` pages, `route.tsx`/`_layout.tsx` pathless layouts,
 * `$param` dynamic segments — with `$param` URL segments stored in the
 * `:param` syntax shared with the react-router scanner. `.lazy.tsx` twins are
 * merged into their non-lazy sibling.
 */
export class TanstackScanner implements RouteScanner {
  readonly id = SCANNER_ID;
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    for (const root of scanRoots(context)) {
      const manifest = readManifest(path.join(root, "package.json"));
      if (
        manifest &&
        declaresRouter(manifest) &&
        findRoutesDir(root) !== null
      ) {
        return true;
      }
    }
    return false;
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initRouteTables(db);

    const tables = listTables(db);
    const roots = scanRoots(context);
    const routes: PersistRouteRow[] = [];
    const links: PersistLinkRow[] = [];

    for (const root of roots) {
      const routesDir = findRoutesDir(root);
      if (routesDir === null) {
        continue;
      }
      this.walkDirectory(
        { db, tables, projectRoot, roots },
        routesDir,
        { urlSegments: [], parentRouteId: null },
        routes,
        links,
      );
    }

    refreshRouteTables(
      db,
      routes,
      links,
      { routeFramework: FRAMEWORK, routeLinkIdPrefix: LINK_ID_PREFIX },
    );
  }

  private walkDirectory(
    scope: ScanScope,
    dir: string,
    state: DirectoryState,
    routes: PersistRouteRow[],
    links: PersistLinkRow[],
  ): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const parsedFiles = entries
      .filter((entry) => entry.isFile())
      .map((entry) => parseRouteFileName(entry.name))
      .filter((file): file is ParsedRouteFile => file !== null);
    const merged = mergeLazyFiles(parsedFiles);

    const dirPath = buildUrlPath(state.urlSegments);
    let rootRouteId = state.parentRouteId;
    let dirRouteId: string | null = null;
    const pathlessIds = new Map<string, string>();

    const rootFile = merged.find((file) => file.kind === "root");
    if (rootFile) {
      const built = this.buildRow(scope, path.join(dir, rootFile.fileName), {
        pathPattern: dirPath,
        routeType: "root",
        isIndex: false,
        isRoot: true,
        parentRouteId: state.parentRouteId,
        flags: [],
      });
      routes.push(built.row);
      links.push(...built.links);
      rootRouteId = built.row.id;
    }

    // Layout rows must exist before page rows reference them as parents,
    // regardless of file name order.
    const ordered = [
      ...merged.filter((file) => file.kind === "dirLayout"),
      ...merged.filter((file) => file.kind === "pathless"),
      ...merged.filter((file) => file.kind === "leaf" || file.kind === "index"),
    ];

    for (const file of ordered) {
      if (file.kind === "root") {
        continue;
      }
      if (file.kind === "dirLayout") {
        const built = this.buildRow(scope, path.join(dir, file.fileName), {
          pathPattern: dirPath,
          routeType: "layout",
          isIndex: false,
          isRoot: false,
          parentRouteId: rootRouteId,
          flags: file.lazy ? ["lazy"] : [],
        });
        routes.push(built.row);
        links.push(...built.links);
        dirRouteId = built.row.id;
        continue;
      }
      if (file.kind === "pathless") {
        const built = this.buildRow(scope, path.join(dir, file.fileName), {
          pathPattern: dirPath,
          routeType: "layout",
          isIndex: false,
          isRoot: false,
          parentRouteId: dirRouteId ?? rootRouteId,
          flags: file.lazy ? ["pathless", "lazy"] : ["pathless"],
        });
        routes.push(built.row);
        links.push(...built.links);
        pathlessIds.set(file.layoutName ?? "", built.row.id);
        continue;
      }
      const fileSegments = file.kind === "index" ? [] : file.segments;
      const built = this.buildRow(scope, path.join(dir, file.fileName), {
        pathPattern: buildUrlPath([...state.urlSegments, ...fileSegments]),
        routeType: "page",
        isIndex: file.kind === "index",
        isRoot: false,
        parentRouteId: dirRouteId ?? rootRouteId,
        flags: file.lazy ? ["lazy"] : [],
      });
      routes.push(built.row);
      links.push(...built.links);
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name.startsWith("_") && entry.name.length > 1) {
        const layoutName = entry.name.slice(1);
        this.walkDirectory(
          scope,
          path.join(dir, entry.name),
          {
            urlSegments: state.urlSegments,
            parentRouteId:
              pathlessIds.get(layoutName) ?? dirRouteId ?? rootRouteId,
          },
          routes,
          links,
        );
        continue;
      }
      const segment = dirUrlSegment(entry.name);
      if (segment === null) {
        continue;
      }
      this.walkDirectory(
        scope,
        path.join(dir, entry.name),
        {
          urlSegments: [...state.urlSegments, segment],
          parentRouteId: dirRouteId ?? rootRouteId,
        },
        routes,
        links,
      );
    }
  }

  private buildRow(
    scope: ScanScope,
    absoluteFile: string,
    args: RowArgs,
  ): { row: PersistRouteRow; links: PersistLinkRow[] } {
    const primaryPath = toProjectPath(scope.projectRoot, absoluteFile);
    const candidates = [
      ...new Set([
        primaryPath,
        ...scope.roots.map((root) => toProjectPath(root, absoluteFile)),
      ]),
    ];
    const fileRow = findFileRow(scope.db, scope.tables, candidates);
    const filePath = fileRow?.path ?? primaryPath;
    const fileId = fileRow?.id ?? null;

    let source: string | null;
    try {
      source = fs.readFileSync(absoluteFile, "utf8");
    } catch {
      source = null;
    }
    let extracted: ExtractedSource | null = null;
    if (source !== null) {
      extracted = extractSource(source);
    }

    const analyzed = analyzePath(args.pathPattern);
    const data: RouteData = {
      fullPath: args.pathPattern,
      segmentNames: analyzed.segmentNames,
      dynamicParams: analyzed.dynamicParams,
      hasParams: analyzed.dynamicParams.length > 0,
    };
    if (args.flags.length > 0) {
      data.flags = [...args.flags];
    }
    if (extracted?.meta.hasLoader) {
      data.hasLoader = true;
    }

    const componentName =
      extracted?.meta.routeComponentName ?? extracted?.meta.defaultExportName ?? null;
    const componentSymbolId =
      componentName !== null
        ? resolveComponentSymbol(scope.db, scope.tables, fileId, componentName)
        : null;

    const fileLinks: PersistLinkRow[] = (extracted?.links ?? []).map(
      (link, index) => ({
        id: `${LINK_ID_PREFIX}${filePath}#${index}`,
        fromEntityId:
          fileId !== null && link.entityName !== null
            ? resolveEnclosingEntity(
                scope.db,
                scope.tables,
                fileId,
                link.entityName,
                link.line,
              )
            : null,
        pathPattern: link.pathPattern,
        linkType: link.linkType,
        line: link.line,
        column: link.column,
        filePath,
      }),
    );

    const depth = data.segmentNames.length + data.dynamicParams.length;
    return {
      row: {
        id: `${ROUTE_ID_PREFIX}${filePath}`,
        framework: FRAMEWORK,
        pathPattern: data.fullPath,
        routeType: args.routeType,
        routeKind: analyzed.routeKind,
        filePath,
        componentSymbolId,
        parentRouteId: args.parentRouteId,
        params:
          data.dynamicParams.length > 0
            ? JSON.stringify(data.dynamicParams)
            : null,
        priority: computePriority(
          analyzed.routeKind,
          depth,
          args.isIndex,
          args.isRoot,
        ),
        data,
      },
      links: fileLinks,
    };
  }
}
