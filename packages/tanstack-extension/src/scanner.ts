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
  collectSourceFiles,
  computePriority,
  findConfigFile,
  findFileRow,
  getVitePluginOptions,
  initRouteTables,
  joinRoutePath,
  listTables,
  normalizeRoutePath,
  refreshRouteTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  toProjectPath,
} from "@nexiq/extension-sdk";
import { extractSource } from "./extract.js";
import type {
  ExtractedCodeRoute,
  ExtractedLink,
  ExtractedSource,
} from "./extract.js";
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
 * Default directory scanned for file-based routes (TanStack Router's
 * default). A `routesDirectory` configured in `tsr.config.json` or in the
 * Vite plugin options takes precedence — see `resolveRoutesDirectory`.
 */
const ROUTES_DIR_CANDIDATES = [path.join("src", "routes")] as const;

/** TanStack Router CLI config file consulted for `routesDirectory`. */
const TSR_CONFIG_FILENAME = "tsr.config.json";
/** Vite plugin callee names whose options may carry `routesDirectory`. */
const TANSTACK_VITE_PLUGIN_NAMES = ["tanstackRouter"] as const;

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
] as const;

const ROUTER_DEPENDENCIES = ["@tanstack/react-router"] as const;

/** Cheap text gate for the project-wide link scan: only files importing the
 * router module are parsed for navigation links. */
const ROUTER_MODULE = "@tanstack/react-router";

/**
 * Call names that mark code-based TanStack Router routes, for the cheap
 * textual detection gate. `createRoute(`/`createRouter(` never matches the
 * file-based `createFileRoute(` factory (no word boundary inside the camel
 * case), and `[({<]` also admits generic calls such as `createRoute<T>(...)`.
 */
const CODE_ROUTE_CALL_PATTERN =
  /\b(?:createRootRoute|createRoute|createRouter)\s*[({<]/;

/** Source extensions scanned for code-based routes. */
const CODE_ROUTE_EXTENSIONS = new Set([".ts", ".tsx"]);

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

/** Stable route id of a code-based route (`tsr:/src/router.tsx#<index>`). */
function codeRouteId(filePath: string, index: number): string {
  return `${ROUTE_ID_PREFIX}${filePath}#${index}`;
}

/**
 * Convert TanStack's `$param` path segments to the `:param` syntax shared
 * with the file-based scanner (`posts/$postId` -> `posts/:postId`; a bare
 * `$` splat segment becomes `*`).
 */
function convertTanstackPath(raw: string): string {
  return raw
    .split("/")
    .map((segment) => {
      if (segment === "$") {
        return "*";
      }
      return segment.startsWith("$") ? `:${segment.slice(1)}` : segment;
    })
    .join("/");
}

/**
 * Cheap textual probe for code-based route definitions. Runs only when the
 * `src/routes/` fast path fails: walks every `.ts`/`.tsx` source file and
 * greps for the `createRootRoute`/`createRoute`/`createRouter` call names
 * without parsing. Note the walk cost on large projects — bounded by
 * `collectSourceFiles` (ignored directories are skipped) and a first regex
 * hit short-circuits.
 */
function hasCodeRouteCalls(root: string): boolean {
  for (const file of collectSourceFiles(root)) {
    if (!CODE_ROUTE_EXTENSIONS.has(path.extname(file))) {
      continue;
    }
    let source: string;
    try {
      source = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (CODE_ROUTE_CALL_PATTERN.test(source)) {
      return true;
    }
  }
  return false;
}

/** File row (or fallback path) resolved for an absolute source file. */
function resolveFileRow(
  scope: ScanScope,
  absoluteFile: string,
): { filePath: string; fileId: number | null } {
  const primaryPath = toProjectPath(scope.projectRoot, absoluteFile);
  const candidates = [
    ...new Set([
      primaryPath,
      ...scope.roots.map((root) => toProjectPath(root, absoluteFile)),
    ]),
  ];
  const fileRow = findFileRow(scope.db, scope.tables, candidates);
  return {
    filePath: fileRow?.path ?? primaryPath,
    fileId: fileRow?.id ?? null,
  };
}

/** Build the `route_links` rows extracted from a single source file. */
function buildFileLinks(
  scope: ScanScope,
  filePath: string,
  fileId: number | null,
  links: readonly ExtractedLink[],
): PersistLinkRow[] {
  return links.map((link, index) => ({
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
  }));
}

function scanRoots(context: RouteScanContext): string[] {
  const roots =
    context.analysisPaths && context.analysisPaths.length > 0
      ? context.analysisPaths
      : [context.projectRoot];
  return [...new Set(roots)].sort((a, b) => a.localeCompare(b));
}

/** True when `dir` exists and is a directory. */
function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `routesDirectory` from the project's TanStack config, when configured:
 * `tsr.config.json` first (the CLI source of truth), then the Vite plugin
 * options (`tanstackRouter({ routesDirectory })`). Resolved relative to the
 * project root. Returns null when nothing usable is configured.
 */
export function resolveConfiguredRoutesDirectory(root: string): string | null {
  const tsrConfig = findConfigFile(root, [TSR_CONFIG_FILENAME]);
  if (tsrConfig !== null) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(tsrConfig, "utf8"));
      const dir =
        parsed !== null && typeof parsed === "object"
          ? (parsed as Record<string, unknown>).routesDirectory
          : undefined;
      if (typeof dir === "string" && dir.length > 0) {
        return path.resolve(root, dir);
      }
    } catch {
      // fall through to the Vite plugin options
    }
  }
  const viteOptions = getVitePluginOptions(root, TANSTACK_VITE_PLUGIN_NAMES);
  const viteDir = viteOptions?.routesDirectory;
  if (typeof viteDir === "string" && viteDir.length > 0) {
    return path.resolve(root, viteDir);
  }
  return null;
}

/** Find the file-route directory of a project root (`src/routes/`). */
export function findRoutesDir(root: string): string | null {
  const configured = resolveConfiguredRoutesDirectory(root);
  if (configured !== null && isDirectory(configured)) {
    return configured;
  }
  for (const candidate of ROUTES_DIR_CANDIDATES) {
    const routesDir = path.join(root, candidate);
    if (isDirectory(routesDir)) {
      return routesDir;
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
 * Route scanner for TanStack Router projects, both the file-based routes
 * convention (`src/routes/`) and the code-based API (`createRootRoute` /
 * `createRoute` calls in regular source files). Emits one row per route
 * file — `__root.tsx` root, `index.tsx` pages, `route.tsx`/`_layout.tsx`
 * pathless layouts, `$param` dynamic segments — with `$param` URL segments
 * stored in the `:param` syntax shared with the react-router scanner.
 * `.lazy.tsx` twins are merged into their non-lazy sibling. Code-based
 * routes emit one row per definition, keyed by per-file definition order.
 */
export class TanstackScanner implements RouteScanner {
  readonly id = SCANNER_ID;
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    for (const root of scanRoots(context)) {
      const manifest = readManifest(path.join(root, "package.json"));
      if (!manifest || !declaresRouter(manifest)) {
        continue;
      }
      if (findRoutesDir(root) !== null || hasCodeRouteCalls(root)) {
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
    /** Absolute source files whose links a scan pass already emitted. */
    const linkScanned = new Set<string>();

    for (const root of roots) {
      const scope: ScanScope = { db, tables, projectRoot, roots };
      const routesDir = findRoutesDir(root);
      if (routesDir !== null) {
        this.walkDirectory(
          scope,
          routesDir,
          { urlSegments: [], parentRouteId: null },
          routes,
          links,
          linkScanned,
        );
      }
      this.scanCodeRoutes(scope, root, routes, links, linkScanned);
      this.scanProjectLinks(scope, root, links, linkScanned);
    }

    refreshRouteTables(
      db,
      routes,
      links,
      { routeFramework: FRAMEWORK, routeLinkIdPrefix: LINK_ID_PREFIX },
    );
  }

  /**
   * Collect code-based routes (`createRootRoute`/`createRoute` calls) from
   * every walked `.ts`/`.tsx` source file. `createRouter({ routeTree })`
   * boilerplate is ignored — only the per-route factories emit rows, and a
   * file without matching definitions is skipped after the cheap regex gate.
   */
  private scanCodeRoutes(
    scope: ScanScope,
    root: string,
    routes: PersistRouteRow[],
    links: PersistLinkRow[],
    linkScanned: Set<string>,
  ): void {
    for (const file of collectSourceFiles(root)) {
      if (!CODE_ROUTE_EXTENSIONS.has(path.extname(file))) {
        continue;
      }
      let source: string;
      try {
        source = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (!CODE_ROUTE_CALL_PATTERN.test(source)) {
        continue;
      }
      const extracted = extractSource(source);
      if (extracted === null || extracted.codeRoutes.length === 0) {
        continue;
      }
      linkScanned.add(file);
      this.emitCodeRoutes(scope, file, extracted, routes, links);
    }
  }

  /**
   * Collect navigation links from every walked source file, not only the
   * route files and code-route factories: feature components commonly hold
   * `<Link to>`/`useNavigate` calls that belong to no route definition.
   * Gated by a cheap text probe for the router module name so only files
   * importing `@tanstack/react-router` are parsed; files whose links a route
   * or code-route pass already emitted are skipped.
   */
  private scanProjectLinks(
    scope: ScanScope,
    root: string,
    links: PersistLinkRow[],
    linkScanned: Set<string>,
  ): void {
    for (const file of collectSourceFiles(root)) {
      if (linkScanned.has(file)) {
        continue;
      }
      let source: string;
      try {
        source = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      if (!source.includes(ROUTER_MODULE)) {
        continue;
      }
      linkScanned.add(file);
      const extracted = extractSource(source);
      if (extracted === null || extracted.links.length === 0) {
        continue;
      }
      const { filePath, fileId } = resolveFileRow(scope, file);
      links.push(...buildFileLinks(scope, filePath, fileId, extracted.links));
    }
  }

  /**
   * Emit rows for the code-based route definitions of one source file.
   * Parenting is resolved within the same file only: `getParentRoute: () => X`
   * links to the route call assigned to the local variable `X`; a parent that
   * is not a local route definition (e.g. imported) resolves to null. The
   * full URL path joins the raw `path` prop (TanStack `$param` syntax) onto
   * the parent's path, memoized and cycle-safe.
   */
  private emitCodeRoutes(
    scope: ScanScope,
    absoluteFile: string,
    extracted: ExtractedSource,
    routes: PersistRouteRow[],
    links: PersistLinkRow[],
  ): void {
    const { filePath, fileId } = resolveFileRow(scope, absoluteFile);

    const defs = extracted.codeRoutes;
    const byName = new Map<string, ExtractedCodeRoute>();
    for (const def of defs) {
      if (def.name !== null && !byName.has(def.name)) {
        byName.set(def.name, def);
      }
    }

    const fullPaths = new Map<number, string>();
    const resolvePath = (def: ExtractedCodeRoute): string => {
      const cached = fullPaths.get(def.index);
      if (cached !== undefined) {
        return cached;
      }
      // Root routes are always the URL root; the early "/" write also
      // terminates `getParentRoute` cycles as the "/" base.
      fullPaths.set(def.index, "/");
      if (def.factory === "createRootRoute") {
        return "/";
      }
      let base = "/";
      if (def.parentName !== null) {
        const parent = byName.get(def.parentName);
        if (parent) {
          base = resolvePath(parent);
        }
      }
      const raw = def.path === null ? null : convertTanstackPath(def.path);
      // TanStack joins child paths onto the parent even when the child path
      // carries a leading slash (`/store` under `/app` -> `/app/store`), so
      // the slash is stripped before joining instead of resetting to root.
      const relative = raw === null ? null : raw.replace(/^\//, "");
      const fullPath = relative === null ? base : joinRoutePath(base, relative);
      fullPaths.set(def.index, fullPath);
      return fullPath;
    };

    for (const def of defs) {
      const fullPath = resolvePath(def);
      const analyzed = analyzePath(fullPath);
      const isRoot = def.factory === "createRootRoute";
      const isIndex =
        !isRoot &&
        (def.path === null ||
          normalizeRoutePath(convertTanstackPath(def.path)) === "/");
      const parent =
        !isRoot && def.parentName !== null
          ? (byName.get(def.parentName) ?? null)
          : null;

      const data: RouteData = {
        fullPath,
        segmentNames: analyzed.segmentNames,
        dynamicParams: analyzed.dynamicParams,
        hasParams: analyzed.dynamicParams.length > 0,
      };
      if (def.hasLoader) {
        data.hasLoader = true;
      }

      const componentSymbolId =
        def.componentName !== null
          ? resolveComponentSymbol(scope.db, scope.tables, fileId, def.componentName)
          : null;

      const depth = data.segmentNames.length + data.dynamicParams.length;
      routes.push({
        id: codeRouteId(filePath, def.index),
        framework: FRAMEWORK,
        pathPattern: fullPath,
        routeType: isRoot ? "root" : "page",
        routeKind: analyzed.routeKind,
        filePath,
        componentSymbolId,
        parentRouteId: parent ? codeRouteId(filePath, parent.index) : null,
        params:
          data.dynamicParams.length > 0
            ? JSON.stringify(data.dynamicParams)
            : null,
        priority: computePriority(
          analyzed.routeKind,
          depth,
          isIndex,
          isRoot,
        ),
        data,
      });
    }

    links.push(...buildFileLinks(scope, filePath, fileId, extracted.links));
  }

  private walkDirectory(
    scope: ScanScope,
    dir: string,
    state: DirectoryState,
    routes: PersistRouteRow[],
    links: PersistLinkRow[],
    linkScanned: Set<string>,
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
    // Layout rows keyed by their URL path, so dot-notation leaves and child
    // directories can parent onto the matching `*.route.tsx` layout.
    const layoutByPath = new Map<string, string>();

    const rootFile = merged.find((file) => file.kind === "root");
    if (rootFile) {
      const built = this.buildRow(scope, path.join(dir, rootFile.fileName), {
        pathPattern: dirPath,
        routeType: "root",
        isIndex: false,
        isRoot: true,
        parentRouteId: state.parentRouteId,
        flags: [],
      }, linkScanned);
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
        // Folder-form `route.tsx` has no segments (the directory is the
        // path); dot-form `posts.route.tsx` carries its segments along.
        const layoutPath = buildUrlPath([
          ...state.urlSegments,
          ...file.segments,
        ]);
        const built = this.buildRow(scope, path.join(dir, file.fileName), {
          pathPattern: layoutPath,
          routeType: "layout",
          isIndex: false,
          isRoot: false,
          parentRouteId: rootRouteId,
          flags: file.lazy ? ["lazy"] : [],
        }, linkScanned);
        routes.push(built.row);
        links.push(...built.links);
        layoutByPath.set(layoutPath, built.row.id);
        if (file.segments.length === 0) {
          dirRouteId = built.row.id;
        }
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
        }, linkScanned);
        routes.push(built.row);
        links.push(...built.links);
        pathlessIds.set(file.layoutName ?? "", built.row.id);
        continue;
      }
      // Index files collapse onto their segments: folder-form `index.tsx`
      // has none, dot-form `posts.index.tsx` carries the `posts` segment.
      const leafPath = buildUrlPath([
        ...state.urlSegments,
        ...file.segments,
      ]);
      const built = this.buildRow(scope, path.join(dir, file.fileName), {
        pathPattern: leafPath,
        routeType: "page",
        isIndex: file.kind === "index",
        isRoot: false,
        parentRouteId:
          (file.pathlessParentName !== null
            ? pathlessIds.get(file.pathlessParentName)
            : undefined) ??
          layoutByPath.get(leafPath) ??
          dirRouteId ??
          rootRouteId,
        flags: file.lazy ? ["lazy"] : [],
      }, linkScanned);
      routes.push(built.row);
      links.push(...built.links);
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      // TanStack ignores `-`-prefixed folders (e.g. `-components`) entirely.
      if (entry.name.startsWith("-")) {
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
            linkScanned,
          );
          continue;
        }
        const segment = dirUrlSegment(entry.name);
        if (segment === null) {
          // `(group)` folder: URL-invisible, but routes inside still count.
          this.walkDirectory(
            scope,
            path.join(dir, entry.name),
            {
              urlSegments: state.urlSegments,
              parentRouteId: dirRouteId ?? rootRouteId,
            },
            routes,
            links,
            linkScanned,
          );
          continue;
        }
        const childSegments = [...state.urlSegments, segment];
        this.walkDirectory(
          scope,
          path.join(dir, entry.name),
          {
            urlSegments: childSegments,
            parentRouteId:
              layoutByPath.get(buildUrlPath(childSegments)) ??
              dirRouteId ??
              rootRouteId,
          },
          routes,
          links,
          linkScanned,
        );
    }
  }

  private buildRow(
    scope: ScanScope,
    absoluteFile: string,
    args: RowArgs,
    linkScanned: Set<string>,
  ): { row: PersistRouteRow; links: PersistLinkRow[] } {
    linkScanned.add(absoluteFile);
    const { filePath, fileId } = resolveFileRow(scope, absoluteFile);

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

    const fileLinks = buildFileLinks(
      scope,
      filePath,
      fileId,
      extracted?.links ?? [],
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
