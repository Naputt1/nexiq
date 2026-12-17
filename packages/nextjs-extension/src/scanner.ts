import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";
import type { EndpointContract, RouteKind, RouteType } from "@nexiq/shared";
import type { RouteScanner, RouteScanContext } from "@nexiq/extension-sdk";
import {
  buildHttpContractId,
  computePriority,
  findFileRow,
  initEndpointTables,
  initRouteTables,
  listTables,
  nodePosition,
  parseSource,
  refreshEndpointTables,
  refreshRouteTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  resolveEndpointSymbol,
  toProjectPath,
  walkAst,
  type PersistLinkRow,
  type PersistRouteRow,
} from "@nexiq/extension-sdk";
import type * as t from "@babel/types";
import {
  buildRouteData,
  buildUrlPath,
  classifyRouteKind,
  findDefaultExportName,
  parseSegment,
  pickRouteFiles,
  ROUTE_FILE_EXTENSIONS,
  type ParsedSegment,
} from "./paths.js";
import { extractLinks } from "./links.js";

/** Unique scanner id persisted in route rows' framework column. */
export const SCANNER_ID = "nextjs";
export const FRAMEWORK = "nextjs";
/** Deterministic route id prefix: `nx:/app/blog/[slug]/page.tsx`. */
export const ROUTE_ID_PREFIX = "nx:";
/**
 * Route link id prefix, scoping the link delete step of refreshRouteTables so
 * concurrent scanners never clobber each other.
 */
export const LINK_ID_PREFIX = "nxl:";

/** Source modules a link-bearing file must mention before it gets parsed. */
const LINK_MODULE_PATTERN = ["next/link", "next/navigation"] as const;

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

/** HTTP verbs a Next.js route handler may export. */
const HTTP_VERBS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * HTTP-verb export names declared by one `export ...` statement:
 * function/class declarations, variable declarators, and specifiers
 * (`export { handler as GET }`).
 */
function exportedHttpVerbs(
  node: t.ExportNamedDeclaration,
): Array<{ name: string; localName: string; line: number; column: number }> {
  const found: Array<{
    name: string;
    localName: string;
    line: number;
    column: number;
  }> = [];
  const consider = (
    name: string | null,
    localName: string | null,
    at: t.Node,
  ): void => {
    if (name !== null && HTTP_VERBS.has(name)) {
      const pos = nodePosition(at);
      found.push({ name, localName: localName ?? name, line: pos.line, column: pos.column });
    }
  };
  const declaration = node.declaration;
  if (declaration !== null && declaration !== undefined) {
    if (
      declaration.type === "FunctionDeclaration" ||
      declaration.type === "ClassDeclaration"
    ) {
      consider(declaration.id?.name ?? null, declaration.id?.name ?? null, declaration);
    } else if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type === "Identifier") {
          consider(declarator.id.name, declarator.id.name, declarator.id);
        }
      }
    }
  }
  for (const specifier of node.specifiers) {
    if (
      specifier.type === "ExportSpecifier" &&
      specifier.exported.type === "Identifier"
    ) {
      // `export { handler as GET }`: the verb is the exported name, but
      // the symbol to resolve is the local binding.
      const localName =
        specifier.local.type === "Identifier" ? specifier.local.name : null;
      consider(specifier.exported.name, localName, specifier);
    }
  }
  return found;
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
    initEndpointTables(db);

    const tables = listTables(db);
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [projectRoot];
    const routes: PersistRouteRow[] = [];
    const links: PersistLinkRow[] = [];
    const endpoints: EndpointContract[] = [];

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
        links,
        endpoints,
      );
    }

    refreshRouteTables(
      db,
      routes,
      links,
      { routeFramework: FRAMEWORK, routeLinkIdPrefix: LINK_ID_PREFIX },
    );
    // One provider contract per exported HTTP verb of each route.ts file,
    // so backend consumers (fetch/axios/OpenAPI) can pair with handlers.
    refreshEndpointTables(db, endpoints, { framework: FRAMEWORK });
  }

  private walkDirectory(
    scope: ScanScope,
    dir: string,
    state: DirectoryState,
    routes: PersistRouteRow[],
    links: PersistLinkRow[],
    endpoints: EndpointContract[],
  ): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    this.scanDirectoryLinks(scope, dir, entries, links);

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
      const absoluteFile = path.join(dir, entry.fileName);
      const row = this.buildRow(scope, absoluteFile, {
        pathPattern,
        routeType: entry.routeType,
        routeKind,
        depth,
        segments: state.segments,
        groups: state.groups,
        slots: state.slots,
        parentRouteId: entry.routeType === "route" ? null : layoutRouteId,
      });
      routes.push(row);
      if (entry.routeType === "route") {
        endpoints.push(
          ...this.buildVerbEndpoints(scope, absoluteFile, pathPattern),
        );
      }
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
        links,
        endpoints,
      );
    }
  }

  /**
   * One HTTP provider contract per HTTP verb a `route.ts` file exports
   * (`export async function GET()`, `export const POST = ...`,
   * `export { handler as DELETE }`). The folder path is the wire path;
   * the verb export name is resolved to a symbol best-effort.
   */
  private buildVerbEndpoints(
    scope: ScanScope,
    absoluteFile: string,
    pathPattern: string,
  ): EndpointContract[] {
    let source: string;
    try {
      source = fs.readFileSync(absoluteFile, "utf8");
    } catch {
      return [];
    }
    const ast = parseSource(source);
    if (ast === null) {
      return [];
    }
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

    const contracts: EndpointContract[] = [];
    walkAst(ast, [], (node) => {
      if (node.type !== "ExportNamedDeclaration") {
        return;
      }
      for (const verb of exportedHttpVerbs(node)) {
        const symbolId = resolveEndpointSymbol(
          scope.db,
          scope.tables,
          fileId,
          verb.localName,
        );
        contracts.push({
          id: buildHttpContractId(verb.name, pathPattern),
          kind: "http",
          role: "provider",
          framework: FRAMEWORK,
          source: "file-based",
          confidence: 0.95,
          method: verb.name,
          path: pathPattern,
          symbolId,
          filePath,
          line: verb.line,
          column: verb.column,
          data: { exportedVerb: verb.name },
        });
      }
    });
    return contracts;
  }

  /**
   * Parse the source files of one walked directory for navigation links and
   * append resolved rows. The directory walk already covers every file, so no
   * additional filesystem traversal happens; only files that mention a
   * next/link or next/navigation import are parsed.
   */
  private scanDirectoryLinks(
    scope: ScanScope,
    dir: string,
    entries: readonly fs.Dirent[],
    links: PersistLinkRow[],
  ): void {
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const extension = path.extname(entry.name);
      if (!(ROUTE_FILE_EXTENSIONS as readonly string[]).includes(extension)) {
        continue;
      }
      const absoluteFile = path.join(dir, entry.name);
      let source: string;
      try {
        source = fs.readFileSync(absoluteFile, "utf8");
      } catch {
        continue;
      }
      if (!LINK_MODULE_PATTERN.some((module) => source.includes(module))) {
        continue;
      }
      const extracted = extractLinks(source);
      if (extracted === null || extracted.links.length === 0) {
        continue;
      }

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

      extracted.links.forEach((link, index) => {
        links.push({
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
        });
      });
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
