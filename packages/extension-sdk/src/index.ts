import type { Database } from "better-sqlite3";
import { decodeRowPayload } from "@nexiq/shared/db";
import fs from "node:fs";
import path from "node:path";
import type {
  TypeDataDeclare,
  ComponentFileVar,
  VariableName,
  DatabaseData,
  GraphViewType,
  WorkspacePackageRow,
  PackageRow,
  PackageDependencyRow,
  FileRow,
  ScopeRow,
  EntityRow,
  SymbolRow,
  RenderRow,
  ExportRow,
  RelationRow,
  VariableScope,
  VariableLoc,
  PropData,
  TypeData,
  TypeDataParam,
  ComponentInfoRender,
  RouteRow,
  RouteLinkRow,
  EndpointRow,
  StoreRow,
  StoreLinkRow,
  Completeness,
} from "@nexiq/shared";

// Re-exporting these from shared for convenience if needed by extensions
export type {
  TypeDataDeclare,
  ComponentFileVar,
  VariableName,
  DatabaseData,
  GraphViewType,
  VariableScope,
  VariableLoc,
  PropData,
  TypeData,
  TypeDataParam,
  ComponentInfoRender,
  RouteRow,
  RouteLinkRow,
  EndpointRow,
  StoreRow,
  StoreLinkRow,
};
export type {
  RouteFramework,
  RouteType,
  RouteKind,
  RouteLinkType,
  RouteData,
} from "@nexiq/shared";

export type { Completeness, CompletenessFields } from "@nexiq/shared";

export type {
  StoreContract,
  StoreLink,
  StoreData,
  StoreLinkData,
  StoreFramework,
  StoreKind,
  StoreLinkDirection,
} from "@nexiq/shared";

/**
 * Result returned by an MCP tool. Graph query tools may carry the completeness
 * contract (`completeness` + `partialReason`) in `structuredContent`; WebSocket
 * clients also receive it mirrored on the tool_result envelope.
 */
export interface ToolResult {
  content?: unknown;
  structuredContent?: Record<string, unknown>;
  completeness?: Completeness;
  partialReason?: string;
  [key: string]: unknown;
}

export interface UsageOccurrence {
  usageId: string;
  filePath: string;
  line: number;
  column: number;
  ownerId: string;
  ownerKind: string;
  accessPath?: string[] | undefined;
  isOptional?: boolean | undefined;
  isComputed?: boolean | undefined;
  hiddenIntermediate?: string | undefined;
  displayLabel?: string | undefined;
}

export interface NodeAppearance {
  color?: string | undefined;
  radius?: number | undefined;
}

// Registry for custom node types registered by extensions.
const customNodeAppearances = new Map<string, NodeAppearance>();

export function registerNodeType(type: string, appearance: NodeAppearance): void {
  customNodeAppearances.set(type, appearance);
}

export function getRegisteredNodeAppearance(type: string): NodeAppearance | undefined {
  return customNodeAppearances.get(type);
}

export interface GraphAppearance {
  nodeHighlight?: string;
  comboHighlight?: string;
  arrowColor?: string;
  directFlowColor?: string;
  sideEffectFlowColor?: string;
  labelColor?: string;
  gitAdded?: string;
  gitModified?: string;
  gitDeleted?: string;
  nodes?: Partial<
    Record<
      | "package"
      | "scope"
      | "component"
      | "hook"
      | "renderGroup"
      | "sourceGroup"
      | "pathGroup"
      | "callback"
      | "state"
      | "memo"
      | "ref"
      | "effect"
      | "prop"
      | "render"
      | "variable"
      | "attribute"
      | "entry",
      NodeAppearance
    >
  > & Record<string, NodeAppearance | undefined>;
  typeKeyword?: string;
  typeLiteral?: string;
  typeString?: string;
  typeNumber?: string;
  typeBoolean?: string;
  typePunctuation?: string;
  typeReference?: string;
  typeComponent?: string;
  typeDefault?: string;
  genericsColor?: string;
}

export type CustomColors = GraphAppearance;

export const DEFAULT_GRAPH_APPEARANCE: GraphAppearance = {
  directFlowColor: "#2563eb",
  sideEffectFlowColor: "#f59e0b",
  gitAdded: "#22c55e",
  gitModified: "#f59e0b",
  gitDeleted: "#ef4444",
  nodes: {
    package: { color: "#0f766e", radius: 24 },
    scope: { color: "#475569", radius: 18 },
    component: { color: "#2563eb", radius: 20 },
    hook: { color: "#7c3aed", radius: 18 },
    renderGroup: { color: "#0ea5e9", radius: 18 },
    sourceGroup: { color: "#14b8a6", radius: 16 },
    pathGroup: { color: "#64748b", radius: 14 },
    callback: { color: "#ef4444", radius: 14 },
    state: { color: "#ef4444", radius: 16 },
    memo: { color: "#ef4444", radius: 14 },
    ref: { color: "#ef4444", radius: 14 },
    effect: { color: "#eab308", radius: 14 },
    prop: { color: "#22c55e", radius: 12 },
    render: { color: "#2563eb", radius: 14 },
    variable: { color: "#60a5fa", radius: 14 },
    attribute: { color: "#f59e0b", radius: 14 },
    entry: { color: "#22c55e", radius: 20 },
  },
  typeKeyword: "#c084fc",
  typeLiteral: "#fdba74",
  typeString: "#86efac",
  typeNumber: "#93c5fd",
  typeBoolean: "#fde047",
  typePunctuation: "#6b7280",
  typeReference: "#60a5fa",
  typeComponent: "#67e8f9",
  typeDefault: "#d1d5db",
  genericsColor: "#fde047",
};

type LegacyNodeColorKeys = Partial<
  Record<
    | "stateNode"
    | "memoNode"
    | "callbackNode"
    | "refNode"
    | "effectNode"
    | "propNode"
    | "componentNode"
    | "hookNode"
    | "renderNode"
    | "packageNode",
    string
  >
>;

export function normalizeGraphAppearance(
  appearance?: GraphAppearance | null,
): GraphAppearance {
  const legacy = (appearance || {}) as GraphAppearance & LegacyNodeColorKeys;
  const nodes = {
    package: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.package,
      color:
        legacy.packageNode ||
        appearance?.nodes?.package?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.package?.color,
      radius:
        appearance?.nodes?.package?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.package?.radius,
    },
    scope: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.scope,
      color:
        appearance?.nodes?.scope?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.scope?.color,
      radius:
        appearance?.nodes?.scope?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.scope?.radius,
    },
    component: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.component,
      color:
        legacy.componentNode ||
        appearance?.nodes?.component?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.component?.color,
      radius:
        appearance?.nodes?.component?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.component?.radius,
    },
    hook: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.hook,
      color:
        legacy.hookNode ||
        appearance?.nodes?.hook?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.hook?.color,
      radius:
        appearance?.nodes?.hook?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.hook?.radius,
    },
    renderGroup: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.renderGroup,
      color:
        appearance?.nodes?.renderGroup?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.renderGroup?.color,
      radius:
        appearance?.nodes?.renderGroup?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.renderGroup?.radius,
    },
    sourceGroup: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.sourceGroup,
      color:
        appearance?.nodes?.sourceGroup?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.sourceGroup?.color,
      radius:
        appearance?.nodes?.sourceGroup?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.sourceGroup?.radius,
    },
    pathGroup: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.pathGroup,
      color:
        appearance?.nodes?.pathGroup?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.pathGroup?.color,
      radius:
        appearance?.nodes?.pathGroup?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.pathGroup?.radius,
    },
    callback: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.callback,
      color:
        legacy.callbackNode ||
        appearance?.nodes?.callback?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.callback?.color,
      radius:
        appearance?.nodes?.callback?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.callback?.radius,
    },
    state: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.state,
      color:
        legacy.stateNode ||
        appearance?.nodes?.state?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.state?.color,
      radius:
        appearance?.nodes?.state?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.state?.radius,
    },
    memo: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.memo,
      color:
        legacy.memoNode ||
        appearance?.nodes?.memo?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.memo?.color,
      radius:
        appearance?.nodes?.memo?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.memo?.radius,
    },
    ref: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.ref,
      color:
        legacy.refNode ||
        appearance?.nodes?.ref?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.ref?.color,
      radius:
        appearance?.nodes?.ref?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.ref?.radius,
    },
    effect: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.effect,
      color:
        legacy.effectNode ||
        appearance?.nodes?.effect?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.effect?.color,
      radius:
        appearance?.nodes?.effect?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.effect?.radius,
    },
    prop: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.prop,
      color:
        legacy.propNode ||
        appearance?.nodes?.prop?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.prop?.color,
      radius:
        appearance?.nodes?.prop?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.prop?.radius,
    },
    render: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.render,
      color:
        legacy.renderNode ||
        appearance?.nodes?.render?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.render?.color,
      radius:
        appearance?.nodes?.render?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.render?.radius,
    },
    variable: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.variable,
      color:
        appearance?.nodes?.variable?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.variable?.color,
      radius:
        appearance?.nodes?.variable?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.variable?.radius,
    },
    attribute: {
      ...DEFAULT_GRAPH_APPEARANCE.nodes?.attribute,
      color:
        appearance?.nodes?.attribute?.color ||
        DEFAULT_GRAPH_APPEARANCE.nodes?.attribute?.color,
      radius:
        appearance?.nodes?.attribute?.radius ??
        DEFAULT_GRAPH_APPEARANCE.nodes?.attribute?.radius,
    },
  };

  return {
    ...DEFAULT_GRAPH_APPEARANCE,
    ...appearance,
    nodes,
  };
}

export interface GraphItemPosition {
  x: number;
  y: number;
}

export interface AppearanceOverride {
  color?: string;
  radius?: number;
  collapsedRadius?: number;
  expandedRadius?: number;
}

export interface GraphNodeDetail {
  id: string;
  projectPath?: string;
  fileName?: string;
  pureFileName?: string;
  loc?: VariableLoc;
  declarationKind?: "const" | "let" | "var" | "using" | "await using";
  tag?: string;
  componentType?: "function" | "class" | string | null;
  raw?: ComponentFileVar;
  scope?: VariableScope | string;
  props?: PropData[];
  propData?: PropData;
  propType?: TypeData;
  type?:
    | "component"
    | "hook"
    | "type"
    | "interface"
    | "state"
    | "render"
    | "effect"
    | "memo"
    | "callback"
    | "ref"
    | "prop"
    | "jsx"
    | "normal"
    | (string & {});
  typeParams?: TypeDataParam[];
  extends?: string[];
  children?: Record<string, ComponentInfoRender>;
  hooks?: string[];
  gitStatus?: "added" | "modified" | "deleted";
  [key: string]: unknown;
}

export interface GraphNodeData {
  id: string;
  name: VariableName | string;
  type?: string;
  radius?: number;
  color?: string;
  combo?: string;
  gitStatus?: "added" | "modified" | "deleted";
  appearanceOverride?: AppearanceOverride;
  displayName?: string;
  [key: string]: unknown;
}

export interface GraphComboData extends GraphNodeData {
  collapsed?: boolean;
  collapsedRadius?: number;
  expandedRadius?: number;
  padding?: number;
  appearanceOverride?: AppearanceOverride;
  [key: string]: unknown;
}

export interface GraphArrowData {
  id: string;
  source: string;
  target: string;
  name?: string;
  edgeKind?: string;
  category?: string;
  flowRole?: "direct" | "side-effect" | null;
  usageCount?: number;
  usages?: UsageOccurrence[];
  highlighted?: boolean;
  dimmed?: boolean;
  opensTo?: { fileName: string; line: number; column: number };
  combo?: string;
  [key: string]: unknown;
}

export interface useGraphProps {
  nodes: GraphNodeData[];
  edges: GraphArrowData[];
  combos: GraphComboData[];
}

export interface GraphViewResult extends useGraphProps {
  typeData: Record<string, TypeDataDeclare>;
  details?: Record<string, GraphNodeDetail>;
}

/**
 * Context provided to tasks during graph view generation.
 */
export interface TaskContext {
  /**
   * Database instance for querying graph data.
   */
  db?: Database;
  /**
   * Root path of the project being analyzed.
   */
  projectRoot: string;
  /**
   * Specific paths within the project to focus analysis on.
   */
  analysisPaths?: string[];
  /**
   * The type of view being generated.
   */
  viewType: GraphViewType;
  /**
   * Optional pre-loaded snapshot data, for backward compatibility or when already available.
   */
  snapshotData?: DatabaseData;
  /**
   * Request-scoped cache for aggregated task data so multiple tasks do not reread SQLite.
   */
  taskDataCache?: DatabaseData;
  /**
   * Path to the original Cache Database. Native Rust tasks use this to ATTACH the database directly.
   */
  cacheDbPath?: string;
  /**
   * Optional stage profiler provided by the caller.
   */
  profileStage?: (
    name: string,
    startedAt: number,
    detail?: string,
  ) => void | Promise<void>;
  /**
   * Buffer for storing node, edge, and combo data in FlatBuffer format.
   */
  nodeDataBuffer?: SharedArrayBuffer;
  /**
   * Shared buffer for storing node details.
   */
  detailBuffer?: SharedArrayBuffer;
  /**
   * Read-only source database the task should query. Native tasks can attach it
   * and expose its tables through views instead of receiving a serialized copy.
   */
  sourceDbPath?: string;
  /**
   * Serialized SQLite database buffer containing both input data and output tables.
   */
  sqliteBuffer?: Uint8Array;
  /**
   * Generate a skeleton that can be expanded on demand instead of the full graph.
   */
  lazy?: boolean;
  /**
   * Combo or package ids whose children should be included in a lazy view.
   */
  expandedIds?: string[];
}

/**
 * Helper to retrieve required graph data from either TaskContext.snapshotData or TaskContext.db.
 * It handles workspace databases and qualifies IDs to avoid collisions.
 */
export function getTaskData(context: TaskContext): DatabaseData {
  const { db, snapshotData, analysisPaths, taskDataCache, projectRoot } =
    context;

  if (snapshotData) {
    return snapshotData;
  }

  if (taskDataCache) {
    return taskDataCache;
  }

  if (!db) {
    const empty = {
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
      routes: [],
      route_links: [],
      endpoint_contracts: [],
      store_contracts: [],
      store_links: [],
    };
    context.taskDataCache = empty;
    return empty;
  }

  const existingTables = new Set(
    (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') UNION SELECT name FROM sqlite_temp_master WHERE type IN ('table', 'view')",
        )
        .all() as { name: string }[]
    ).map((row) => row.name),
  );
  const tableExists = (name: string) => existingTables.has(name);

  if (tableExists("workspace_packages")) {
    const workspacePackages = db
      .prepare("SELECT * FROM workspace_packages")
      .all() as WorkspacePackageRow[];
    const filteredPackages =
      analysisPaths && analysisPaths.length > 0
        ? workspacePackages.filter((p) => analysisPaths.includes(p.path))
        : workspacePackages;

    const aggregated: DatabaseData = {
      packages: [],
      package_dependencies: [],
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
      routes: [],
      route_links: [],
      endpoint_contracts: [],
      store_contracts: [],
      store_links: [],
    };

    filteredPackages.forEach((pkg, index) => {
      let pkgDbPath = pkg.db_path;
      if (!path.isAbsolute(pkgDbPath)) {
        pkgDbPath = path.resolve(projectRoot, pkgDbPath);
      }

      if (!fs.existsSync(pkgDbPath)) {
        console.warn(
          `Package database not found at ${pkgDbPath} (original: ${pkg.db_path})`,
        );
        return;
      }

      // Open individual package databases one by one to avoid SQLITE_LIMIT_ATTACHED
      const DbConstructor = db.constructor as new (
        path: string,
        options?: { readonly?: boolean },
      ) => Database;

      let pkgDb: Database;
      try {
        pkgDb = new DbConstructor(pkgDbPath, { readonly: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Extension SDK: Failed to open package database at ${pkgDbPath}: ${msg}`,
          { cause: err },
        );
      }

      try {
        const fileIdOffset = (index + 1) * 1000000;
        const pkgPrefix = `workspace:${pkg.package_id}:`;
        const pkgId = pkg.package_id;

        const pkgExistingTables = new Set(
          (
            pkgDb
              .prepare(
                "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')",
              )
              .all() as { name: string }[]
          ).map((row) => row.name),
        );
        const pkgTableExists = (name: string) => pkgExistingTables.has(name);

        // 1. Packages & Dependencies
        const pkgRows = pkgTableExists("packages")
          ? (pkgDb.prepare("SELECT * FROM packages").all() as PackageRow[])
          : [];

        if (pkgRows.length > 0) {
          aggregated.packages!.push(
            ...pkgRows.map((p) => ({
              ...p,
              id: pkgId, // Force ID consistency with workspace remapping
            })),
          );
        } else {
          aggregated.packages!.push({
            id: pkgId,
            name: pkg.name,
            version: pkg.version || "0.0.0",
            path: pkg.path,
          });
        }

        if (pkgTableExists("package_dependencies")) {
          aggregated.package_dependencies!.push(
            ...(pkgDb
              .prepare("SELECT * FROM package_dependencies")
              .all() as PackageDependencyRow[]),
          );
        }

        // 2. Files
        const fRows = pkgDb.prepare("SELECT * FROM files").all() as FileRow[];
        aggregated.files.push(
          ...fRows.map((f) => {
            let relativePath = f.path;
            if (projectRoot && pkg.path) {
              const absPkgPath = path.isAbsolute(pkg.path)
                ? pkg.path
                : path.resolve(projectRoot, pkg.path);
              const absFilePath = path.join(
                absPkgPath,
                f.path.startsWith("/") ? f.path.slice(1) : f.path,
              );
              relativePath =
                "/" +
                path
                  .relative(projectRoot, absFilePath)
                  .replaceAll(path.sep, "/");
            }
            return {
              ...f,
              id: f.id + fileIdOffset,
              package_id: f.package_id || pkgId,
              path: relativePath,
            };
          }),
        );

        // Schema v21+ interned ids into id_map; pre-v21 package DBs store
        // TEXT ids (and may be TEXT staging copies) — read those verbatim.
        const hasIdMap = pkgTableExists("id_map");
        const pkgColumnExists = (table: string, column: string): boolean =>
          pkgDb
            .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?")
            .get(table, column) !== undefined;
        // scopes.parent_ref exists in real cache DBs but not in every TEXT
        // staging copy; relations.label landed in schema v22. Select each
        // only when the column is present.
        const hasParentRef = pkgColumnExists("scopes", "parent_ref");
        const parentRefSelect = !hasParentRef
          ? ""
          : hasIdMap
            ? `CASE WHEN s.parent_ref IS NOT NULL THEN '${pkgPrefix}' || m_pref.txt ELSE NULL END as parent_ref,`
            : `CASE WHEN parent_ref IS NOT NULL THEN '${pkgPrefix}' || parent_ref ELSE NULL END as parent_ref,`;
        const parentRefJoin =
          hasParentRef && hasIdMap
            ? `LEFT JOIN id_map m_pref ON m_pref.n = s.parent_ref`
            : "";
        const relationsLabelExpr = pkgColumnExists("relations", "label")
          ? ", r.label"
          : "";

        // 3. Scopes
        const sRows = pkgDb
          .prepare(
            hasIdMap
              ? `SELECT
              '${pkgPrefix}' || m_id.txt as id,
              file_id + ${fileIdOffset} as file_id,
              CASE WHEN parent_id IS NOT NULL THEN '${pkgPrefix}' || m_parent.txt ELSE NULL END as parent_id,
              CASE WHEN entity_id IS NOT NULL THEN '${pkgPrefix}' || m_entity.txt ELSE NULL END as entity_id,
              ${parentRefSelect}
              kind, data_json
            FROM scopes s
            JOIN id_map m_id ON m_id.n = s.id
            LEFT JOIN id_map m_parent ON m_parent.n = s.parent_id
            LEFT JOIN id_map m_entity ON m_entity.n = s.entity_id
            ${parentRefJoin}`
              : `SELECT
              '${pkgPrefix}' || id as id,
              file_id + ${fileIdOffset} as file_id,
              CASE WHEN parent_id IS NOT NULL THEN '${pkgPrefix}' || parent_id ELSE NULL END as parent_id,
              CASE WHEN entity_id IS NOT NULL THEN '${pkgPrefix}' || entity_id ELSE NULL END as entity_id,
              ${parentRefSelect}
              kind, data_json
            FROM scopes s`,
          )
          .all() as ScopeRow[];
        aggregated.scopes.push(...sRows);

        // 4. Entities
        const eRows = pkgDb
          .prepare(
            hasIdMap
              ? `SELECT
              '${pkgPrefix}' || m_id.txt as id,
              '${pkgPrefix}' || m_scope.txt as scope_id,
              kind, name, type, line, "column", end_line, end_column, declaration_kind, data_json
            FROM entities e
            JOIN id_map m_id ON m_id.n = e.id
            JOIN id_map m_scope ON m_scope.n = e.scope_id`
              : `SELECT
              '${pkgPrefix}' || id as id,
              '${pkgPrefix}' || scope_id as scope_id,
              kind, name, type, line, "column", end_line, end_column, declaration_kind, data_json
            FROM entities e`,
          )
          .all() as EntityRow[];
        for (const row of eRows) {
          if (Buffer.isBuffer(row.data_json)) {
            row.data_json = decodeRowPayload(row.data_json);
          }
        }
        aggregated.entities.push(...eRows);

        // 5. Symbols
        const symRows = pkgDb
          .prepare(
            hasIdMap
              ? `SELECT
              '${pkgPrefix}' || m_id.txt as id,
              '${pkgPrefix}' || m_entity.txt as entity_id,
              '${pkgPrefix}' || m_scope.txt as scope_id,
              name, path, is_alias, has_default, data_json
            FROM symbols s
            JOIN id_map m_id ON m_id.n = s.id
            JOIN id_map m_entity ON m_entity.n = s.entity_id
            JOIN id_map m_scope ON m_scope.n = s.scope_id`
              : `SELECT
              '${pkgPrefix}' || id as id,
              '${pkgPrefix}' || entity_id as entity_id,
              '${pkgPrefix}' || scope_id as scope_id,
              name, path, is_alias, has_default, data_json
            FROM symbols s`,
          )
          .all() as SymbolRow[];
        aggregated.symbols.push(...symRows);

        // 6. Renders
        const rRows = pkgDb
          .prepare(
            hasIdMap
              ? `SELECT
              '${pkgPrefix}' || m_id.txt as id,
              file_id + ${fileIdOffset} as file_id,
              '${pkgPrefix}' || m_parent.txt as parent_entity_id,
              CASE WHEN parent_render_id IS NOT NULL THEN '${pkgPrefix}' || m_prender.txt ELSE NULL END as parent_render_id,
              CASE WHEN symbol_id IS NOT NULL THEN '${pkgPrefix}' || m_symbol.txt ELSE NULL END as symbol_id,
              tag, render_index, line, "column", kind, data_json
            FROM renders r
            JOIN id_map m_id ON m_id.n = r.id
            JOIN id_map m_parent ON m_parent.n = r.parent_entity_id
            LEFT JOIN id_map m_prender ON m_prender.n = r.parent_render_id
            LEFT JOIN id_map m_symbol ON m_symbol.n = r.symbol_id`
              : `SELECT
              '${pkgPrefix}' || id as id,
              file_id + ${fileIdOffset} as file_id,
              '${pkgPrefix}' || parent_entity_id as parent_entity_id,
              CASE WHEN parent_render_id IS NOT NULL THEN '${pkgPrefix}' || parent_render_id ELSE NULL END as parent_render_id,
              CASE WHEN symbol_id IS NOT NULL THEN '${pkgPrefix}' || symbol_id ELSE NULL END as symbol_id,
              tag, render_index, line, "column", kind, data_json
            FROM renders r`,
          )
          .all() as RenderRow[];
        aggregated.renders.push(...rRows);

        // 7. Exports
        if (pkgTableExists("exports")) {
          const expRows = pkgDb
            .prepare(
              hasIdMap
                ? `SELECT
                '${pkgPrefix}' || m_id.txt as id,
                '${pkgPrefix}' || m_scope.txt as scope_id,
                CASE WHEN symbol_id IS NOT NULL THEN '${pkgPrefix}' || m_symbol.txt ELSE NULL END as symbol_id,
                CASE WHEN entity_id IS NOT NULL THEN '${pkgPrefix}' || m_entity.txt ELSE NULL END as entity_id,
                name, is_default
              FROM exports ex
              JOIN id_map m_id ON m_id.n = ex.id
              JOIN id_map m_scope ON m_scope.n = ex.scope_id
              LEFT JOIN id_map m_symbol ON m_symbol.n = ex.symbol_id
              LEFT JOIN id_map m_entity ON m_entity.n = ex.entity_id`
                : `SELECT
                '${pkgPrefix}' || id as id,
                '${pkgPrefix}' || scope_id as scope_id,
                CASE WHEN symbol_id IS NOT NULL THEN '${pkgPrefix}' || symbol_id ELSE NULL END as symbol_id,
                CASE WHEN entity_id IS NOT NULL THEN '${pkgPrefix}' || entity_id ELSE NULL END as entity_id,
                name, is_default
              FROM exports ex`,
            )
            .all() as ExportRow[];
          aggregated.exports.push(...expRows);
        }

        // 8. Relations
        const relRows = pkgDb
          .prepare(
            hasIdMap
              ? `SELECT
              '${pkgPrefix}' || mf.txt as from_id,
              '${pkgPrefix}' || mt.txt as to_id,
              r.kind, NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column", r.data_json${relationsLabelExpr}
            FROM relations r
            JOIN id_map mf ON mf.n = r.from_id
            JOIN id_map mt ON mt.n = r.to_id`
              : `SELECT
              '${pkgPrefix}' || r.from_id as from_id,
              '${pkgPrefix}' || r.to_id as to_id,
              r.kind, NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column", r.data_json${relationsLabelExpr}
            FROM relations r`,
          )
          .all() as RelationRow[];
        for (const row of relRows) {
          if (Buffer.isBuffer(row.data_json)) {
            row.data_json = decodeRowPayload(row.data_json);
          }
        }
        aggregated.relations.push(...relRows);

        // 9. Routes & route links
        if (pkgTableExists("routes")) {
          const routeRows = pkgDb
            .prepare(
              `SELECT 
                '${pkgPrefix}' || id as id,
                framework, path_pattern, route_type, route_kind, file_path,
                CASE WHEN component_symbol_id IS NOT NULL THEN '${pkgPrefix}' || component_symbol_id ELSE NULL END as component_symbol_id,
                CASE WHEN parent_route_id IS NOT NULL THEN '${pkgPrefix}' || parent_route_id ELSE NULL END as parent_route_id,
                params, priority, data_json
              FROM routes`,
            )
            .all() as RouteRow[];
          aggregated.routes!.push(...routeRows);
        }

        if (pkgTableExists("route_links")) {
          const linkRows = pkgDb
            .prepare(
              `SELECT 
                '${pkgPrefix}' || id as id,
                CASE WHEN from_entity_id IS NOT NULL THEN '${pkgPrefix}' || from_entity_id ELSE NULL END as from_entity_id,
                CASE WHEN to_route_id IS NOT NULL THEN '${pkgPrefix}' || to_route_id ELSE NULL END as to_route_id,
                path_pattern, link_type, line, "column", file_path, data_json
              FROM route_links`,
            )
            .all() as RouteLinkRow[];
          aggregated.route_links!.push(...linkRows);
        }

        // 10. Endpoint contracts
        if (pkgTableExists("endpoint_contracts")) {
          const endpointRows = pkgDb
            .prepare(
              `SELECT
                '${pkgPrefix}' || id as id,
                contract_id, kind, role, framework, source, method,
                path_pattern,
                CASE WHEN symbol_id IS NOT NULL THEN '${pkgPrefix}' || symbol_id ELSE NULL END as symbol_id,
                file_path, line, "column", confidence, data_json
              FROM endpoint_contracts`,
            )
            .all() as EndpointRow[];
          aggregated.endpoint_contracts!.push(...endpointRows);
        }

        // 11. Store contracts & links. Unlike endpoint rows there is
        // no separate contract_id column — the contract row id IS the
        // canonical id — so links' contract_id must be prefixed with
        // the same prefix or the contract↔link join breaks.
        if (pkgTableExists("store_contracts")) {
          const storeRows = pkgDb
            .prepare(
              `SELECT
                '${pkgPrefix}' || id as id,
                kind, framework, source, name,
                CASE WHEN symbol_id IS NOT NULL THEN '${pkgPrefix}' || symbol_id ELSE NULL END as symbol_id,
                file_path, line, "column", confidence, data_json
              FROM store_contracts`,
            )
            .all() as StoreRow[];
          aggregated.store_contracts!.push(...storeRows);
        }

        if (pkgTableExists("store_links")) {
          const linkRows = pkgDb
            .prepare(
              `SELECT
                '${pkgPrefix}' || id as id,
                '${pkgPrefix}' || contract_id as contract_id,
                CASE WHEN from_entity_id IS NOT NULL THEN '${pkgPrefix}' || from_entity_id ELSE NULL END as from_entity_id,
                direction, file_path, line, "column", confidence, data_json
              FROM store_links`,
            )
            .all() as StoreLinkRow[];
          aggregated.store_links!.push(...linkRows);
        }
      } finally {
        pkgDb.close();
      }
    });

    context.taskDataCache = aggregated;
    return {
      ...aggregated,
      diff: context.snapshotData?.diff || context.taskDataCache?.diff,
    };
  }

  // Single project database fallback
  const hasPackages = tableExists("packages");
  const hasDeps = tableExists("package_dependencies");
  const hasExports = tableExists("exports");
  const hasRoutes = tableExists("routes");
  const hasRouteLinks = tableExists("route_links");
  const hasEndpoints = tableExists("endpoint_contracts");
  const hasStores = tableExists("store_contracts");
  const hasStoreLinks = tableExists("store_links");

  // relations.label landed in schema v22; select it only when present.
  const relationsLabelExprSingle =
    db
      .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?")
      .get("relations", "label") !== undefined
      ? ", r.label"
      : "";

  // Schema v21+: id columns are id_map integers; reconstruct TEXT ids.
  const idText = new Map<number, string>();
  if (tableExists("id_map")) {
    for (const row of db.prepare("SELECT n, txt FROM id_map").all() as {
      n: number;
      txt: string;
    }[]) {
      idText.set(row.n, row.txt);
    }
  }
  const demapRows = <T extends object>(
    rows: T[],
    cols: readonly string[],
  ): T[] =>
    rows.map((row) => {
      const out: Record<string, unknown> = {
        ...(row as Record<string, unknown>),
      };
      for (const col of cols) {
        const v = out[col];
        if (col === "data_json" && Buffer.isBuffer(v)) {
          out[col] = decodeRowPayload(v);
        } else if (typeof v === "number") {
          out[col] = idText.get(v) ?? v;
        }
      }
      return out as T;
    });

  const singleProjectData = {
    packages: hasPackages
      ? (db.prepare("SELECT * FROM packages").all() as PackageRow[])
      : [],
    package_dependencies: hasDeps
      ? (db
          .prepare("SELECT * FROM package_dependencies")
          .all() as PackageDependencyRow[])
      : [],
    files: db.prepare("SELECT * FROM files").all() as FileRow[],
    entities: demapRows(
      db.prepare("SELECT * FROM entities").all() as EntityRow[],
      ["id", "scope_id", "data_json"],
    ),
    scopes: demapRows(db.prepare("SELECT * FROM scopes").all() as ScopeRow[], [
      "id",
      "parent_id",
      "parent_ref",
      "entity_id",
    ]),
    symbols: demapRows(
      db.prepare("SELECT * FROM symbols").all() as SymbolRow[],
      ["id", "entity_id", "scope_id"],
    ),
    renders: demapRows(
      db.prepare("SELECT * FROM renders").all() as RenderRow[],
      ["id", "parent_entity_id", "parent_render_id", "symbol_id"],
    ),
    exports: hasExports
      ? demapRows(db.prepare("SELECT * FROM exports").all() as ExportRow[], [
          "id",
          "scope_id",
          "symbol_id",
          "entity_id",
        ])
      : [],
    relations: db
      .prepare(
        tableExists("id_map")
          ? `SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind,
                NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column",
                r.data_json${relationsLabelExprSingle}
         FROM relations r
         JOIN id_map mf ON mf.n = r.from_id
         JOIN id_map mt ON mt.n = r.to_id`
          : `SELECT r.file_id, r.from_id, r.to_id, r.kind,
                NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column",
                r.data_json${relationsLabelExprSingle}
         FROM relations r`,
      )
      .all() as RelationRow[],
    routes: hasRoutes
      ? (db.prepare("SELECT * FROM routes").all() as RouteRow[])
      : [],
    route_links: hasRouteLinks
      ? (db.prepare("SELECT * FROM route_links").all() as RouteLinkRow[])
      : [],
    endpoint_contracts: hasEndpoints
      ? demapRows(
          db.prepare("SELECT * FROM endpoint_contracts").all() as EndpointRow[],
          ["symbol_id"],
        )
      : [],
    store_contracts: hasStores
      ? demapRows(
          db.prepare("SELECT * FROM store_contracts").all() as StoreRow[],
          ["symbol_id"],
        )
      : [],
    store_links: hasStoreLinks
      ? demapRows(
          db.prepare("SELECT * FROM store_links").all() as StoreLinkRow[],
          ["from_entity_id"],
        )
      : [],
    diff: context.snapshotData?.diff || context.taskDataCache?.diff,
  };
  context.taskDataCache = singleProjectData;
  return singleProjectData;
}

/**
 * A task that contributes to the construction of a graph view.
 */
export interface GraphViewTask {
  id: string;
  priority: number;
  extensionPath?: string;
  /**
   * Run the task to update the graph result.
   *
   * @param result The current graph result to be updated
   * @param context Context containing database and project information
   * @returns Updated GraphViewResult
   */
  run?: (result: GraphViewResult, context: TaskContext) => GraphViewResult;
  /**
   * Run the task using buffers for improved performance.
   *
   * @param nodeData Shared buffer for node/edge/combo data
   * @param detailBuffer Shared buffer for node details
   * @param context Context containing database and project information
   */
  runBuffer?: (
    nodeData: SharedArrayBuffer,
    detailBuffer: SharedArrayBuffer,
    context: TaskContext,
  ) => number | void;
  /**
   * Run the task using an in-memory SQLite database.
   * The database is expected to be initialized with input data and out_* tables.
   */
  runSqlite?: (
    context: TaskContext,
  ) => void | Promise<void> | Uint8Array | Promise<Uint8Array>;
  /**
   * Run a lightweight lazy request, such as the initial skeleton or a package
   * expansion. The task owns the source schema and must not assume that
   * source tables have been aggregated into `context.db`.
   */
  runLazySqlite?: (
    context: TaskContext,
  ) => void | Promise<void> | Uint8Array | Promise<Uint8Array>;
}

export interface DetailSectionProps<TGraph = unknown> {
  selectedId: string;
  item: GraphNodeData | GraphComboData;
  graph: TGraph;
  projectPath: string;
  typeData: Record<string, TypeDataDeclare>;
  detail?: GraphNodeDetail;
  onSelect?: (id: string) => void;
  renderNodes?: GraphNodeData[];
}

export interface DetailSection<TGraph = unknown> {
  id: string;
  title: string;
  priority: number;
  component: React.ComponentType<DetailSectionProps<TGraph>>;
  shouldShow: (
    item: GraphNodeData | GraphComboData,
    detail?: GraphNodeDetail,
  ) => boolean;
  defaultOpen?: boolean;
}

export interface MCPToolHandlerArgs {
  projectPath?: string;
  projectManager: unknown; // We use unknown here to avoid dependency on server package
  [key: string]: unknown;
}

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  handler: (args: MCPToolHandlerArgs) => Promise<unknown>;
}

/**
 * Context provided to a route scanner after project analysis completes.
 * The database is the project cache database (read/write); scanners may
 * create their own tables (e.g. `routes`, `route_links`) and query the
 * standard tables (files/scopes/entities/symbols/exports) to resolve
 * component references.
 */
export interface RouteScanContext {
  /**
   * Read/write database instance for querying graph data and writing route rows.
   */
  db: Database;
  /**
   * Root path of the project being analyzed.
   */
  projectRoot: string;
  /**
   * Specific paths within the project to focus analysis on.
   */
  analysisPaths?: string[];
}

/**
 * A framework-specific router scanner. Scanners run after the main analysis
 * pass and persist route data (e.g. into `routes`/`route_links` tables) that
 * later GraphViewTasks and MCP tools can consume.
 */
export interface RouteScanner {
  /**
   * Unique id of the scanner, e.g. "nextjs" | "tanstack".
   */
  id: string;
  /**
   * Framework name this scanner handles.
   */
  framework: string;
  /**
   * Optional detection: return false to skip scanning when the project does
   * not use this framework.
   */
  supported?: (context: RouteScanContext) => boolean;
  /**
   * Scan the project for routes and persist them into the database.
   */
  scan: (context: RouteScanContext) => Promise<void> | void;
}

export interface Extension<TGraph = unknown> {
  id: string;
  viewTasks?: Record<string, GraphViewTask[]>; // Mapping of GraphViewType to tasks
  detailSections?: DetailSection<TGraph>[];
  mcpTools?: MCPTool[];
  nodeTypes?: Record<string, NodeAppearance>; // Custom node types to register
  routeScanner?: RouteScanner | RouteScanner[];
}

/**
 * Initialize standard output tables in a SQLite database for extension results.
 */
export function initOutputTables(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS out_nodes (
      id TEXT PRIMARY KEY,
      name TEXT,
      type TEXT,
      combo_id TEXT,
      color TEXT,
      radius REAL,
      display_name TEXT,
      git_status TEXT,
      meta_json TEXT
    );
    CREATE TABLE IF NOT EXISTS out_edges (
      id TEXT PRIMARY KEY,
      source TEXT,
      target TEXT,
      name TEXT,
      kind TEXT,
      category TEXT,
      meta_json TEXT
    );
    CREATE TABLE IF NOT EXISTS out_combos (
      id TEXT PRIMARY KEY,
      name TEXT,
      type TEXT,
      parent_id TEXT,
      color TEXT,
      radius REAL,
      collapsed INTEGER,
      display_name TEXT,
      git_status TEXT,
      meta_json TEXT
    );
    CREATE TABLE IF NOT EXISTS out_details (
      id TEXT PRIMARY KEY,
      file_name TEXT,
      project_path TEXT,
      line INTEGER,
      column INTEGER,
      data_json TEXT
    );
  `);
}

/**
 * Initialize the standard route tables in a SQLite database for route-scanner
 * extensions. Scanners write `RouteRow`s into `routes` and `RouteLinkRow`s into
 * `route_links`; GraphViewTasks and MCP tools read them back.
 */
export function initRouteTables(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routes (
      id TEXT PRIMARY KEY,
      framework TEXT NOT NULL,
      path_pattern TEXT NOT NULL,
      route_type TEXT NOT NULL,
      route_kind TEXT NOT NULL,
      file_path TEXT,
      component_symbol_id TEXT,
      parent_route_id TEXT,
      params TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      data_json TEXT
    );
    CREATE TABLE IF NOT EXISTS route_links (
      id TEXT PRIMARY KEY,
      from_entity_id TEXT,
      to_route_id TEXT,
      path_pattern TEXT,
      link_type TEXT NOT NULL,
      line INTEGER,
      "column" INTEGER,
      file_path TEXT,
      data_json TEXT
    );
  `);
}

export type * from "./db.js";
export * from "./scannerUtils.js";
export * from "./endpoints.js";
export * from "./stores.js";
export * from "./httpConsumers.js";
