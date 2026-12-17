import * as parser from "@babel/parser";
import * as t from "@babel/types";
import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";
import type { DatabaseData, RouteKind } from "@nexiq/shared";
import type { MCPTool, MCPToolHandlerArgs } from "./index.js";

/** Source extensions route scanners understand. */
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);

/** Directories that never contain application source files. */
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "out-build",
  ".output",
  ".next",
  ".vite",
  ".git",
  ".nexiq",
]);

const RESOLVABLE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
];

/**
 * Resolve a relative import specifier to an existing file on disk.
 * NodeNext/ESM TypeScript imports carry a `.js` (or `.mjs`/`.cjs`) suffix
 * while the source on disk is `.ts`/`.tsx`, so a suffixed specifier is
 * also retried with the suffix stripped. Returns null when nothing exists.
 */
function resolveFromBase(base: string): string | null {
  const stripped = base.replace(/\.(js|mjs|cjs)$/, "");
  const bases = stripped === base ? [base] : [base, stripped];
  const seen = new Set<string>();
  for (const candidateBase of bases) {
    const candidates = [
      ...RESOLVABLE_EXTENSIONS.map((ext) => candidateBase + ext),
      ...RESOLVABLE_EXTENSIONS.map((ext) =>
        path.join(candidateBase, `index${ext}`),
      ),
      candidateBase,
    ];
    for (const candidate of candidates) {
      if (seen.has(candidate)) {
        continue;
      }
      seen.add(candidate);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // keep trying
      }
    }
  }
  return null;
}

export function resolveRelativeImport(
  fromFile: string,
  source: string,
): string | null {
  return resolveFromBase(path.resolve(path.dirname(fromFile), source));
}

/**
 * Resolve an import specifier to a file: relative specifiers via
 * `resolveRelativeImport`, the ubiquitous `@/` alias (Vite/tsconfig
 * convention) via `<root>/src/<rest>` then `<root>/<rest>`, and bare
 * specifiers via the webpack `resolve.modules` convention (`src/` then
 * root) — mattermost-style apps import `reducers` / `store` bare.
 * Returns null when nothing exists (e.g. real package specifiers).
 */
export function resolveImportToFile(
  fromFile: string,
  source: string,
  roots: string[],
): string | null {
  if (source.startsWith(".")) {
    return resolveRelativeImport(fromFile, source);
  }
  if (source.startsWith("@/")) {
    const rest = source.slice(2);
    for (const root of roots) {
      const hit =
        resolveFromBase(path.join(root, "src", rest)) ??
        resolveFromBase(path.join(root, rest));
      if (hit !== null) {
        return hit;
      }
    }
    return null;
  }
  if (!source.startsWith("@")) {
    // Bare specifier (including `pkg/sub`): resolved against src/ then
    // root; file existence gates, so real packages in node_modules
    // (not under src/) simply miss.
    for (const root of roots) {
      const hit =
        resolveFromBase(path.join(root, "src", source)) ??
        resolveFromBase(path.join(root, source));
      if (hit !== null) {
        return hit;
      }
    }
  }
  return null;
}

/**
 * Map of exported name -> local binding name for a module AST: covers
 * `export const x`, `export function f`, `export { x as y }`, and
 * `export default x` (key `"default"`). Mount-fact receivers must use
 * the *target file's* local name — the importer's alias differs for
 * default imports and aliased named imports.
 */
export function exportedLocalNames(ast: t.File): Map<string, string> {
  const names = new Map<string, string>();
  for (const stmt of ast.program.body) {
    if (stmt.type === "ExportNamedDeclaration") {
      const decl = stmt.declaration;
      if (decl !== null && decl !== undefined) {
        if (decl.type === "VariableDeclaration") {
          for (const declarator of decl.declarations) {
            if (declarator.id.type === "Identifier") {
              names.set(declarator.id.name, declarator.id.name);
            }
          }
        } else if (
          decl.type === "FunctionDeclaration" ||
          decl.type === "ClassDeclaration"
        ) {
          const declId = decl.id;
          if (declId !== null && declId !== undefined) {
            names.set(declId.name, declId.name);
          }
        }
      }
      for (const specifier of stmt.specifiers) {
        if (specifier.type === "ExportSpecifier") {
          const exported =
            specifier.exported.type === "Identifier"
              ? specifier.exported.name
              : null;
          const local =
            specifier.local.type === "Identifier"
              ? specifier.local.name
              : null;
          if (exported !== null && local !== null) {
            names.set(exported, local);
          }
        }
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (decl.type === "Identifier") {
        names.set("default", decl.name);
      } else if (
        (decl.type === "FunctionDeclaration" ||
          decl.type === "ClassDeclaration") &&
        decl.id
      ) {
        names.set("default", decl.id.name);
      }
    }
  }
  return names;
}

/**
 * Normalize a route path to the leading-slash, no-trailing-slash form used by
 * `routes.path_pattern` (e.g. "users//:id/" -> "/users/:id"). Dot segments are
 * resolved; an empty result is the root path "/".
 */
export function normalizeRoutePath(input: string): string {
  const segments: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

/**
 * Join a parent route path with a child `path` prop. An absolute child resets
 * to the root; a missing child (index route) keeps the parent path.
 */
export function joinRoutePath(parent: string, child: string | null): string {
  if (child === null) {
    return normalizeRoutePath(parent);
  }
  if (child.startsWith("/")) {
    return normalizeRoutePath(child);
  }
  const base = normalizeRoutePath(parent);
  if (normalizeRoutePath(child) === "/") {
    return base;
  }
  return normalizeRoutePath(`${base === "/" ? "" : base}/${child}`);
}

export interface AnalyzedPath {
  fullPath: string;
  segmentNames: string[];
  dynamicParams: string[];
  routeKind: RouteKind;
}

/** Split a full path into static segment names, dynamic params and a kind. */
export function analyzePath(fullPath: string): AnalyzedPath {
  const segments = normalizeRoutePath(fullPath).split("/").filter(Boolean);
  const segmentNames: string[] = [];
  const dynamicParams: string[] = [];
  let routeKind: RouteKind = "static";

  for (const segment of segments) {
    if (segment === "*") {
      dynamicParams.push("*");
      routeKind = "catch-all";
      continue;
    }
    if (segment.startsWith(":")) {
      const raw = segment.slice(1);
      const optional = raw.endsWith("?");
      const splat = raw.endsWith("*");
      dynamicParams.push(raw.replace(/[*?]$/, ""));
      if (splat) {
        routeKind = "catch-all";
      } else if (optional) {
        routeKind = "optional-catch-all";
      } else if (routeKind === "static") {
        routeKind = "dynamic";
      }
      continue;
    }
    segmentNames.push(segment);
  }

  return {
    fullPath: normalizeRoutePath(fullPath),
    segmentNames,
    dynamicParams,
    routeKind,
  };
}

/**
 * Deterministic priority: root wins, then index routes, then static segments,
 * dynamic params, optional catch-alls and finally catch-alls. Deeper routes
 * rank higher within the same kind.
 */
export function computePriority(
  kind: RouteKind,
  depth: number,
  isIndex: boolean,
  isRoot: boolean,
): number {
  if (isRoot) {
    return 1000;
  }
  if (isIndex) {
    return 900 + depth;
  }
  const base =
    kind === "static"
      ? 600
      : kind === "dynamic"
        ? 400
        : kind === "optional-catch-all"
          ? 200
          : 100;
  return base + depth;
}

/** Recursively collect source files under a root, sorted and deduplicated. */
export function collectSourceFiles(root: string): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    return [];
  }
  if (stat.isFile()) {
    return SOURCE_EXTENSIONS.has(path.extname(root)) ? [root] : [];
  }

  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) {
          walk(fullPath);
        }
      } else if (
        entry.isFile() &&
        SOURCE_EXTENSIONS.has(path.extname(entry.name))
      ) {
        files.push(fullPath);
      }
    }
  };
  walk(root);
  return files;
}

/**
 * Convert an absolute source path to the leading-slash, project-relative form
 * used as `files.path` by the analyser. Paths outside `root` fall back to the
 * absolute path with POSIX separators.
 */
export function toProjectPath(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return absolutePath.split(path.sep).join("/");
  }
  return `/${relative.split(path.sep).join("/")}`;
}

/** A `files` table row resolved by path candidates. */
export interface FileLookup {
  id: number;
  path: string;
}

/** List the user tables of a SQLite database as a set of names. */
export function listTables(db: Database): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

/**
 * Resolve a file row from the standard `files` table, trying each
 * project-relative path candidate in order. Returns null when the table does
 * not exist or no candidate matches.
 */
export function findFileRow(
  db: Database,
  tables: Set<string>,
  candidates: string[],
): FileLookup | null {
  if (!tables.has("files") || candidates.length === 0) {
    return null;
  }
  const placeholders = candidates.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT id, path FROM files WHERE path IN (${placeholders})`)
    .all(...candidates) as FileLookup[];
  // Candidate order is the caller's priority order; pick the first
  // candidate that has a row instead of relying on storage order.
  const byPath = new Map(rows.map((row) => [row.path, row]));
  for (const candidate of candidates) {
    const row = byPath.get(candidate);
    if (row) {
      return row;
    }
  }
  return null;
}

/**
 * Resolve the id of the entity in the standard `entities`/`scopes` tables that
 * encloses a source position in a file (used to attribute route links to the
 * component that declares them). Returns null when the tables do not exist.
 */
export function resolveEnclosingEntity(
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

/**
 * Resolve the symbol id of a component reference against the standard
 * `symbols`/`entities`/`scopes`/`exports` tables, preferring symbols from the
 * same file and component-kind entities. Returns null when the tables do not
 * exist or no symbol matches.
 */
export function resolveComponentSymbol(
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

/** A route row to persist into the `routes` table. */
export interface PersistRouteRow {
  id: string;
  framework: string;
  pathPattern: string;
  routeType: string;
  routeKind: string;
  filePath: string;
  componentSymbolId: string | null;
  parentRouteId: string | null;
  params: string | null;
  priority: number;
  /** JSON-serializable payload stored in `data_json`. */
  data: unknown;
}

/** A navigation link row to persist into the `route_links` table. */
export interface PersistLinkRow {
  id: string;
  fromEntityId: string | null;
  pathPattern: string | null;
  linkType: string;
  line: number | null;
  column: number | null;
  filePath: string;
  dataJson?: string | null;
}

/**
 * Scope of the delete step inside {@link refreshRouteTables}. When an option
 * is omitted, all rows of the corresponding table are deleted; when set, only
 * the rows matching the scanner's own scope are removed so multiple scanners
 * can share the tables.
 */
export interface RefreshRouteTablesOptions {
  /**
   * Delete only route rows whose `framework` column equals this value
   * (e.g. "react-router"); omit to delete all route rows.
   */
  routeFramework?: string;
  /**
   * Delete only route_link rows whose `id` starts with this prefix
   * (e.g. "rrl:"); omit to delete all route_link rows.
   */
  routeLinkIdPrefix?: string;
}

function buildRouteIdIndex(routes: PersistRouteRow[]): Map<string, string> {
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
  return routeIds;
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
    const normalized = normalizeRoutePath(pathPattern);
    const normalizedHit = routeIds.get(normalized);
    if (normalizedHit) {
      return normalizedHit;
    }
    // TanStack links address dynamic segments in their `$param` syntax while
    // route rows store them as `:param`, so convert before the last lookup.
    const converted = normalized
      .split("/")
      .map((segment) =>
        segment.startsWith("$") ? `:${segment.slice(1)}` : segment,
      )
      .join("/");
    if (converted !== normalized) {
      return routeIds.get(converted) ?? null;
    }
  }
  return null;
}

/**
 * Refresh the standard route tables inside a single transaction: delete the
 * rows scoped by {@link RefreshRouteTablesOptions}, then insert the given
 * route and route link rows. Link targets are resolved against the inserted
 * routes by exact or normalized path pattern. The operation is idempotent —
 * re-running it with the same rows yields the same table contents.
 */
export function refreshRouteTables(
  db: Database,
  routes: PersistRouteRow[],
  links: PersistLinkRow[],
  options: RefreshRouteTablesOptions = {},
): void {
  const routeIds = buildRouteIdIndex(routes);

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
    if (options.routeLinkIdPrefix !== undefined) {
      db.prepare("DELETE FROM route_links WHERE id LIKE ?").run(
        `${options.routeLinkIdPrefix}%`,
      );
    } else {
      db.prepare("DELETE FROM route_links").run();
    }
    if (options.routeFramework !== undefined) {
      db.prepare("DELETE FROM routes WHERE framework = ?").run(
        options.routeFramework,
      );
    } else {
      db.prepare("DELETE FROM routes").run();
    }
    for (const route of routes) {
      insertRoute.run(
        route.id,
        route.framework,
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
        link.dataJson ?? null,
      );
    }
  })();
}

/**
 * Minimal surface of the server's ProjectManager that route tools rely on.
 * The server injects itself as `projectManager` (typed unknown in the SDK)
 * when dispatching extension MCP tools.
 */
interface ProjectManagerLike {
  getDatabaseData(projectPath: string, subProject?: string): Promise<DatabaseData>;
}

function getProjectManager(args: MCPToolHandlerArgs): ProjectManagerLike {
  const pm = args.projectManager as ProjectManagerLike | undefined;
  if (!pm || typeof pm.getDatabaseData !== "function") {
    throw new Error(
      "get_routes requires an open nexiq project (projectManager missing from tool arguments)",
    );
  }
  return pm;
}

function requireProjectPath(args: MCPToolHandlerArgs): string {
  const projectPath = args.projectPath;
  if (typeof projectPath !== "string" || projectPath.length === 0) {
    throw new Error("projectPath is required and must be a non-empty string");
  }
  return projectPath;
}

/**
 * Build the standard `get_routes` MCP tool that returns the routes and route
 * links persisted by a route scanner extension. The description differs per
 * extension; the implementation is shared.
 */
export function createGetRoutesTool(description: string): MCPTool {
  return {
    name: "get_routes",
    description,
    inputSchema: {
      type: "object",
      properties: {
        projectPath: {
          type: "string",
          description: "Absolute path of the analyzed project (as passed to open_project).",
        },
        subProject: {
          type: "string",
          description: "Workspace sub-project whose package route tables to read; omit for the root package.",
        },
      },
      required: ["projectPath"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const projectPath = requireProjectPath(args);
      const pm = getProjectManager(args);
      const subProject =
        typeof args.subProject === "string" && args.subProject.length > 0
          ? args.subProject
          : undefined;
      const data = await pm.getDatabaseData(projectPath, subProject);
      const routes = data.routes ?? [];
      const routeLinks = data.route_links ?? [];
      return {
        routes,
        route_links: routeLinks,
        total: routes.length,
        link_total: routeLinks.length,
      };
    },
  };
}

/**
 * Babel AST plumbing shared by the route scanner extensions. These helpers are
 * framework-agnostic; which JSX elements and import sources count as routes or
 * links stays with each scanner.
 */

/** Type-narrowing check for entries of `VISITOR_KEYS` arrays. */
function isNode(value: unknown): value is t.Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/** Visitor invoked for every node with the chain of its ancestors. */
export type AstVisitor = (node: t.Node, ancestors: t.Node[]) => void;

/**
 * Depth-first walk over every AST child, tracking the ancestor chain. The
 * `ancestors` array is mutated while walking and always excludes the visited
 * node itself.
 */
export function walkAst(
  node: t.Node,
  ancestors: t.Node[],
  visit: AstVisitor,
): void {
  visit(node, ancestors);
  ancestors.push(node);
  const record = node as unknown as Record<string, unknown>;
  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          walkAst(item, ancestors, visit);
        }
      }
    } else if (isNode(value)) {
      walkAst(value, ancestors, visit);
    }
  }
  ancestors.pop();
}

/** Parse options shared by all route scanner extensions. */
export function parseSource(code: string): t.File | null {
  try {
    return parser.parse(code, {
      sourceType: "module",
      plugins: ["typescript", "jsx", "decorators"],
      errorRecovery: true,
    });
  } catch {
    return null;
  }
}

/** Unwrap containers/type-only expressions to reach the meaningful node. */
export function unwrapExpression(
  value: t.Node | null | undefined,
): t.Node | null {
  let current = value ?? null;
  while (
    current !== null &&
    (t.isJSXExpressionContainer(current) ||
      t.isParenthesizedExpression(current) ||
      t.isTSAsExpression(current) ||
      t.isTSSatisfiesExpression(current) ||
      t.isTSNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * String value of a literal expression: string literals and template literals
 * without interpolation. Anything dynamic resolves to null.
 */
export function literalString(node: t.Node | null | undefined): string | null {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) {
    return null;
  }
  if (t.isStringLiteral(unwrapped)) {
    return unwrapped.value;
  }
  if (t.isTemplateLiteral(unwrapped) && unwrapped.expressions.length === 0) {
    return unwrapped.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

/** Name of an object property key: identifiers and string literals only. */
export function propertyName(key: t.Node): string | null {
  if (t.isIdentifier(key)) {
    return key.name;
  }
  if (t.isStringLiteral(key)) {
    return key.value;
  }
  return null;
}

/** Value of the object property with the given key name, or null. */
export function objectProperty(
  node: t.ObjectExpression,
  name: string,
): t.Node | null {
  for (const property of node.properties) {
    if (t.isObjectProperty(property) && propertyName(property.key) === name) {
      return property.value;
    }
  }
  return null;
}

/** Vite config file names recognized when looking for plugin options. */
export const VITE_CONFIG_FILENAMES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
] as const;

/** First existing file of `fileNames` under `root`, or null. */
export function findConfigFile(
  root: string,
  fileNames: readonly string[],
): string | null {
  for (const name of fileNames) {
    const candidate = path.join(root, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/** The `vite.config.*` of a project root, or null. */
export function findViteConfigFile(root: string): string | null {
  return findConfigFile(root, VITE_CONFIG_FILENAMES);
}

function collectVariableInits(file: t.File): Map<string, t.Node> {
  const variables = new Map<string, t.Node>();
  walkAst(file, [], (node) => {
    if (
      t.isVariableDeclarator(node) &&
      t.isIdentifier(node.id) &&
      node.init
    ) {
      variables.set(node.id.name, node.init);
    }
  });
  return variables;
}

function stringPropsOf(
  node: t.Node | null | undefined,
  variables: Map<string, t.Node>,
): Record<string, string> | null {
  let current = unwrapExpression(node);
  if (current && t.isIdentifier(current)) {
    current = unwrapExpression(variables.get(current.name) ?? null);
  }
  if (!current || !t.isObjectExpression(current)) {
    return null;
  }
  const props: Record<string, string> = {};
  for (const property of current.properties) {
    if (!t.isObjectProperty(property) || property.computed) {
      continue;
    }
    const key = propertyName(property.key);
    if (key === null) {
      continue;
    }
    const value = literalString(property.value);
    if (value !== null) {
      props[key] = value;
    }
  }
  return props;
}

function callCalleeName(node: t.CallExpression): string | null {
  if (t.isIdentifier(node.callee)) {
    return node.callee.name;
  }
  if (
    t.isMemberExpression(node.callee) &&
    t.isIdentifier(node.callee.property)
  ) {
    return node.callee.property.name;
  }
  return null;
}

/**
 * String-literal options of the first Vite plugin call named by
 * `calleeNames` in the project's `vite.config.*` (e.g.
 * `tanstackRouter({ routesDirectory: "app/routes" })` inside
 * `defineConfig({ plugins: [...] })`). One hop through a `const` options
 * object is resolved; non-literal values are omitted. Null when the project
 * has no vite config or no matching call.
 */
export function getVitePluginOptions(
  root: string,
  calleeNames: readonly string[],
): Record<string, string> | null {
  const configFile = findViteConfigFile(root);
  if (configFile === null) {
    return null;
  }
  let source: string;
  try {
    source = fs.readFileSync(configFile, "utf8");
  } catch {
    return null;
  }
  const ast = parseSource(source);
  if (ast === null) {
    return null;
  }
  const variables = collectVariableInits(ast);
  const names = new Set(calleeNames);
  // Merge across every matching call (later calls win per key) so a
  // config that calls the plugin more than once — or calls it under two
  // alias names — resolves deterministically instead of depending on
  // traversal order.
  const merged: Record<string, string> = {};
  let seen = false;
  walkAst(ast, [], (node) => {
    if (!t.isCallExpression(node)) {
      return;
    }
    const name = callCalleeName(node);
    if (name === null || !names.has(name)) {
      return;
    }
    seen = true;
    Object.assign(
      merged,
      stringPropsOf(node.arguments[0] ?? null, variables) ?? {},
    );
  });
  return seen ? merged : null;
}

/**
 * String-literal props of a config module's default-exported object (one hop
 * through a `const` binding or a `defineConfig({...})`-style call), or null
 * when the module has no default-exported object.
 */
export function getDefaultExportStringProps(
  filePath: string,
): Record<string, string> | null {
  let source: string;
  try {
    source = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const ast = parseSource(source);
  if (ast === null) {
    return null;
  }
  const variables = collectVariableInits(ast);
  let declaration: t.Node | null = null;
  for (const statement of ast.program.body) {
    if (t.isExportDefaultDeclaration(statement)) {
      declaration = statement.declaration;
    }
  }
  if (declaration === null) {
    return null;
  }
  const unwrapped = unwrapExpression(declaration);
  if (unwrapped && t.isCallExpression(unwrapped)) {
    return stringPropsOf(unwrapped.arguments[0] ?? null, variables);
  }
  return stringPropsOf(unwrapped, variables);
}

/** The named JSX attribute of an opening element, or null. */
export function findJsxAttribute(
  node: t.JSXOpeningElement,
  name: string,
): t.JSXAttribute | null {
  for (const attribute of node.attributes) {
    if (t.isJSXAttribute(attribute) && attribute.name.name === name) {
      return attribute;
    }
  }
  return null;
}

/** Tag name of a JSX element name node: `Link`, `Link.Button`, `ns:Link`. */
export function jsxTagName(node: t.JSXOpeningElement["name"]): string | null {
  if (t.isJSXIdentifier(node)) {
    return node.name;
  }
  if (t.isJSXMemberExpression(node)) {
    return `${jsxTagName(node.object) ?? ""}.${node.property.name}`;
  }
  if (t.isJSXNamespacedName(node)) {
    return `${node.namespace.name}:${node.name.name}`;
  }
  return null;
}

/**
 * Component name from a JSX `element`/`component` prop value: the tag name of
 * a JSX element or the name of an identifier; null otherwise.
 */
export function componentNameFromValue(value: t.Node | null): string | null {
  const node = unwrapExpression(value);
  if (!node) {
    return null;
  }
  if (t.isJSXElement(node)) {
    return jsxTagName(node.openingElement.name);
  }
  if (t.isIdentifier(node)) {
    return node.name;
  }
  return null;
}

/**
 * Name of the nearest enclosing named function (declaration, or a variable or
 * property — including a class field — the function is assigned to), so links
 * inside anonymous callbacks still attribute to their component. Returns null
 * when no such ancestor
 * exists. By default the walk continues past anonymous functions to the
 * enclosing named entity; with `walkPastAnonymous: false` it stops there and
 * returns null instead.
 */
export function enclosingEntityName(
  ancestors: readonly t.Node[],
  options: { walkPastAnonymous?: boolean } = {},
): string | null {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index];
    if (!node || !t.isFunction(node)) {
      continue;
    }
    if (t.isFunctionDeclaration(node)) {
      return node.id?.name ?? null;
    }
    if (t.isClassMethod(node) || t.isObjectMethod(node)) {
      return propertyName(node.key);
    }
    const parent = ancestors[index - 1];
    if (parent && t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) {
      return parent.id.name;
    }
    if (
      parent &&
      (t.isObjectProperty(parent) || t.isClassProperty(parent))
    ) {
      return propertyName(parent.key);
    }
    if (t.isFunctionExpression(node)) {
      return node.id?.name ?? null;
    }
    if (options.walkPastAnonymous === false) {
      return null;
    }
    // Anonymous arrow/callback: keep walking to the enclosing named entity.
  }
  return null;
}

/**
 * True when `prefix` is a prefix of the ancestor `chain` (by identity), used
 * to scope-track a binding declared in an enclosing scope.
 */
export function isPrefix(
  prefix: readonly t.Node[],
  chain: readonly t.Node[],
): boolean {
  if (prefix.length > chain.length) {
    return false;
  }
  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== chain[index]) {
      return false;
    }
  }
  return true;
}

/** Name a specifier imports: identifiers and string aliases only. */
export function importedName(
  node: t.ImportSpecifier["imported"],
): string | null {
  if (t.isIdentifier(node)) {
    return node.name;
  }
  if (t.isStringLiteral(node)) {
    return node.value;
  }
  return null;
}

/** Start position of a node, defaulting to line/column 0 when unknown. */
export interface NodePosition {
  line: number;
  column: number;
}

export function nodePosition(node: t.Node): NodePosition {
  return {
    line: node.loc?.start.line ?? 0,
    column: node.loc?.start.column ?? 0,
  };
}

const MANIFEST_DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    if (parsed !== null && typeof parsed === "object") {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/** Workspace member directories named by a root manifest or pnpm-workspace.yaml. */
function workspaceEntries(
  root: string,
  rootManifest: Record<string, unknown> | null,
): string[] {
  const entries: string[] = [];
  const workspaces = rootManifest?.workspaces;
  if (Array.isArray(workspaces)) {
    for (const entry of workspaces) {
      if (typeof entry === "string") {
        entries.push(entry);
      }
    }
  } else if (
    workspaces !== null &&
    typeof workspaces === "object" &&
    Array.isArray((workspaces as Record<string, unknown>).packages)
  ) {
    for (const entry of (workspaces as Record<string, unknown>).packages as unknown[]) {
      if (typeof entry === "string") {
        entries.push(entry);
      }
    }
  }
  try {
    const yaml = fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
    let inPackages = false;
    for (const line of yaml.split("\n")) {
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
        continue;
      }
      if (inPackages) {
        const match = /^\s*-\s*['"]?([^'"\s]+)['"]?\s*$/.exec(line);
        if (match?.[1] !== undefined && !match[1].startsWith("!")) {
          entries.push(match[1]);
        } else if (/^\S/.test(line)) {
          inPackages = false;
        }
      }
    }
  } catch {
    // No pnpm-workspace.yaml; npm workspaces alone may still apply.
  }
  return entries;
}

function expandWorkspaceEntry(root: string, entry: string): string[] {
  const dirs: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      dirs.push(dir);
    }
    if (depth <= 0) {
      return;
    }
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (
        child.isDirectory() &&
        child.name !== "node_modules" &&
        !child.name.startsWith(".")
      ) {
        visit(path.join(dir, child.name), depth - 1);
      }
    }
  };
  if (entry.endsWith("/**")) {
    visit(path.join(root, entry.slice(0, -3)), 2);
  } else if (entry.endsWith("/*")) {
    visit(path.join(root, entry.slice(0, -2)), 0);
    // Depth 0 records only the base dir itself; expand one level explicitly.
    const base = path.join(root, entry.slice(0, -2));
    try {
      for (const child of fs.readdirSync(base, { withFileTypes: true })) {
        if (child.isDirectory() && child.name !== "node_modules") {
          const dir = path.join(base, child.name);
          if (fs.existsSync(path.join(dir, "package.json"))) {
            dirs.push(dir);
          }
        }
      }
    } catch {
      // Base directory missing; nothing to expand.
    }
  } else {
    dirs.push(path.join(root, entry));
  }
  return dirs;
}

/**
 * Whether any dependency named in `names` appears in the root manifest
 * or in a workspace member manifest (npm `workspaces` or
 * `pnpm-workspace.yaml`). Returns null when there is no manifest
 * evidence at all (no readable manifest, or no dependency sections),
 * so callers can fall back to assuming support.
 */
export function hasManifestDependency(
  root: string,
  names: readonly string[],
): boolean | null {
  const rootManifest = readManifest(root);
  const manifests: Array<Record<string, unknown>> = [];
  if (rootManifest !== null) {
    manifests.push(rootManifest);
  }
  for (const entry of workspaceEntries(root, rootManifest)) {
    for (const dir of expandWorkspaceEntry(root, entry)) {
      const manifest = readManifest(dir);
      if (manifest !== null) {
        manifests.push(manifest);
      }
    }
  }
  let sawDepsSection = false;
  for (const manifest of manifests) {
    for (const field of MANIFEST_DEP_FIELDS) {
      const section = manifest[field];
      if (section !== null && typeof section === "object") {
        sawDepsSection = true;
        const depNames = Object.keys(section as Record<string, unknown>);
        if (depNames.some((name) => names.includes(name))) {
          return true;
        }
      }
    }
  }
  return sawDepsSection ? false : null;
}
