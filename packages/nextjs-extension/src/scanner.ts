import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";
import type { RouteKind, RouteType } from "@nexiq/shared";
import type { RouteScanner, RouteScanContext } from "@nexiq/extension-sdk";
import {
  computePriority,
  findFileRow,
  initRouteTables,
  listTables,
  refreshRouteTables,
  resolveComponentSymbol,
  toProjectPath,
  type PersistRouteRow,
} from "@nexiq/extension-sdk";
import {
  buildRouteData,
  buildUrlPath,
  classifyRouteKind,
  findDefaultExportName,
  parseSegment,
  pickRouteFiles,
  type ParsedSegment,
} from "./paths.js";

/** Unique scanner id persisted in route rows' framework column. */
export const SCANNER_ID = "nextjs";
export const FRAMEWORK = "nextjs";
/** Deterministic route id prefix: `nx:/app/blog/[slug]/page.tsx`. */
export const ROUTE_ID_PREFIX = "nx:";
/**
 * Route link id prefix. This slice does not detect links (next/link requires
 * JSX parsing), but the prefix scopes the link delete step of
 * refreshRouteTables so concurrent scanners never clobber each other.
 */
export const LINK_ID_PREFIX = "nxl:";

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
] as const;

const NEXT_DEPENDENCIES = ["next"] as const;

const APP_DIR_CANDIDATES = ["app", path.join("src", "app")] as const;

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

function declaresNext(manifest: Record<string, unknown>): boolean {
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = manifest[field];
    if (typeof dependencies !== "object" || dependencies === null) {
      continue;
    }
    for (const dependency of NEXT_DEPENDENCIES) {
      if (dependency in dependencies) {
        return true;
      }
    }
  }
  return false;
}

/** Find the App Router directory of a project root (`app/` or `src/app/`). */
export function findAppDir(root: string): string | null {
  for (const candidate of APP_DIR_CANDIDATES) {
    const appDir = path.join(root, candidate);
    try {
      if (fs.statSync(appDir).isDirectory()) {
        return appDir;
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
  segments: ParsedSegment[];
  groups: string[];
  slots: string[];
  parentRouteId: string | null;
}

interface RowArgs {
  pathPattern: string;
  routeType: RouteType;
  routeKind: RouteKind;
  depth: number;
  segments: readonly ParsedSegment[];
  groups: readonly string[];
  slots: readonly string[];
  parentRouteId: string | null;
  dataFlags?: string[];
}

/**
 * Route scanner for Next.js App Router projects (`app/` directory
 * convention). Emits one row per special file (page, layout, loading, error,
 * not-found, template, route handler, parallel default) with Next.js folder
 * syntax preserved in `path_pattern` (e.g. `/blog/[slug]`).
 */
export class NextjsScanner implements RouteScanner {
  readonly id = SCANNER_ID;
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [context.projectRoot];
    for (const root of roots) {
      const manifest = readManifest(path.join(root, "package.json"));
      if (manifest && declaresNext(manifest) && findAppDir(root) !== null) {
        return true;
      }
    }
    return false;
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initRouteTables(db);

    const tables = listTables(db);
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [projectRoot];
    const routes: PersistRouteRow[] = [];

    for (const root of roots) {
      const appDir = findAppDir(root);
      if (appDir === null) {
        continue;
      }
      this.walkDirectory(
        { db, tables, projectRoot, roots },
        appDir,
        { segments: [], groups: [], slots: [], parentRouteId: null },
        routes,
      );
    }

    refreshRouteTables(
      db,
      routes,
      [],
      { routeFramework: FRAMEWORK, routeLinkIdPrefix: LINK_ID_PREFIX },
    );
  }

  private walkDirectory(
    scope: ScanScope,
    dir: string,
    state: DirectoryState,
    routes: PersistRouteRow[],
  ): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const fileNames = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    const routeFiles = pickRouteFiles(fileNames);
    const layoutEntry =
      routeFiles.find((entry) => entry.routeType === "layout") ?? null;

    const pathPattern = buildUrlPath(state.segments);
    const routeKind = classifyRouteKind(state.segments);
    const depth = state.segments.filter(
      (segment) => segment.urlSegment !== null,
    ).length;
    const isRootLevel =
      state.segments.length === 0 &&
      state.groups.length === 0 &&
      state.slots.length === 0;

    // The top-level layout doubles as the tree's root row (priority 1000);
    // its "layout" nature is preserved in data.flags.
    let layoutRouteId = state.parentRouteId;
    if (layoutEntry) {
      const routeType: RouteType = isRootLevel ? "root" : "layout";
      const row = this.buildRow(
        scope,
        path.join(dir, layoutEntry.fileName),
        {
          pathPattern,
          routeType,
          routeKind,
          depth,
          segments: state.segments,
          groups: state.groups,
          slots: state.slots,
          parentRouteId: state.parentRouteId,
          dataFlags: isRootLevel ? ["layout"] : undefined,
        },
      );
      routes.push(row);
      layoutRouteId = row.id;
    }

    for (const entry of routeFiles) {
      if (entry === layoutEntry) {
        continue;
      }
      // Route handlers are not wrapped by layouts.
      const row = this.buildRow(
        scope,
        path.join(dir, entry.fileName),
        {
          pathPattern,
          routeType: entry.routeType,
          routeKind,
          depth,
          segments: state.segments,
          groups: state.groups,
          slots: state.slots,
          parentRouteId:
            entry.routeType === "route" ? null : layoutRouteId,
        },
      );
      routes.push(row);
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const parsed = parseSegment(entry.name);
      this.walkDirectory(
        scope,
        path.join(dir, entry.name),
        {
          segments:
            parsed.kind === "invisible"
              ? state.segments
              : [...state.segments, parsed],
          groups: parsed.isGroup
            ? [...state.groups, entry.name.slice(1, -1)]
            : state.groups,
          slots: parsed.isSlot
            ? [...state.slots, entry.name.slice(1)]
            : state.slots,
          parentRouteId: layoutRouteId,
        },
        routes,
      );
    }
  }

  private buildRow(
    scope: ScanScope,
    absoluteFile: string,
    args: RowArgs,
  ): PersistRouteRow {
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

    // Best-effort component symbol resolution from the default export name;
    // route handlers export HTTP verbs, not components.
    let componentSymbolId: string | null = null;
    if (args.routeType !== "route") {
      let source: string | null;
      try {
        source = fs.readFileSync(absoluteFile, "utf8");
      } catch {
        source = null;
      }
      const componentName = source === null ? null : findDefaultExportName(source);
      if (componentName !== null) {
        componentSymbolId = resolveComponentSymbol(
          scope.db,
          scope.tables,
          fileId,
          componentName,
        );
      }
    }

    const data = buildRouteData(args.segments, args.groups, args.slots, args.dataFlags);
    return {
      id: `${ROUTE_ID_PREFIX}${filePath}`,
      framework: FRAMEWORK,
      pathPattern: args.pathPattern,
      routeType: args.routeType,
      routeKind: args.routeKind,
      filePath,
      componentSymbolId,
      parentRouteId: args.parentRouteId,
      params:
        data.dynamicParams.length > 0 ? JSON.stringify(data.dynamicParams) : null,
      priority: computePriority(
        args.routeKind,
        args.depth,
        args.routeType === "page",
        args.routeType === "root",
      ),
      data,
    };
  }
}
