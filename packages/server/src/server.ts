import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ProjectManager,
  SymbolInfo,
  type SymbolSearchResult,
} from "./projectManager.js";
import {
  getDisplayName,
  type BackendRequestMap,
  type BackendMessageType,
  type BackendToolResult,
} from "@nexiq/shared";
import { WebSocketServer, WebSocket } from "ws";
import { minimatch } from "minimatch";
import path from "node:path";
import { withToolTrace } from "./fileTrace.js";
import { runWithDeepenProgress } from "./deepenProgress.js";

export interface GetSymbolInfoArgs {
  projectPath: string;
  subProject?: string;
  query?: string;
  queries?: string[];
  strict?: boolean;
  props?: boolean;
  usages?: boolean;
  loc?: boolean;
  contextLines?: number;
  exclude?: string[];
  fields?: string[];
}

export interface GetFieldAccessesArgs {
  projectPath: string;
  subProject?: string;
  query: string;
  fieldPath: string;
  contextLines?: number;
  fields?: string[];
}

export interface FindFilesArgs {
  projectPath: string;
  subProject?: string;
  pattern: string;
  fields?: string[];
}

export interface GetFileImportsArgs {
  projectPath: string;
  subProject?: string;
  filePath: string;
  fields?: string[];
}

export interface GetComponentHierarchyArgs {
  projectPath: string;
  subProject?: string;
  componentName: string;
  depth?: number;
  fields?: string[];
}

export interface GetSymbolLocationArgs {
  projectPath: string;
  subProject?: string;
  query: string;
  fields?: string[];
}

export interface GetSymbolContentArgs {
  projectPath: string;
  subProject?: string;
  query: string;
  contextLines?: number;
  fields?: string[];
}

export interface AddLabelArgs {
  projectPath: string;
  subProject?: string;
  id: string;
  label: string;
}

export interface ListLabelsArgs {
  projectPath: string;
  subProject?: string;
}

export interface SearchByLabelArgs {
  projectPath: string;
  subProject?: string;
  label: string;
}

export interface ListDirectoryArgs {
  projectPath: string;
  subProject?: string;
  dirPath: string;
}

export interface GetFileOutlineArgs {
  projectPath: string;
  subProject?: string;
  filePath: string;
  fields?: string[];
}

export interface ReadFileArgs {
  projectPath: string;
  subProject?: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
}

export interface GrepSearchArgs {
  projectPath: string;
  subProject?: string;
  pattern: string;
  exclude?: string[];
}

export interface RunShellCommandArgs {
  projectPath: string;
  subProject?: string;
  command: string;
}

export interface ListFilesArgs {
  projectPath: string;
  subProject?: string;
  fields?: string[];
  exclude?: string[];
}

export interface GetRelationsArgs {
  projectPath: string;
  subProject?: string;
  symbolId: string;
  kind?: string;
  direction?: "outgoing" | "incoming" | "both";
  fields?: string[];
}

export interface TraceDataFlowArgs {
  projectPath: string;
  subProject?: string;
  componentName: string;
  fieldPath: string;
  maxDepth?: number;
  fields?: string[];
}

export interface GetChangeImpactArgs {
  projectPath: string;
  subProject?: string;
  symbolId?: string;
  symbol?: string;
  maxDepth?: number;
  kinds?: string[];
  includeRoutes?: boolean;
  includeTests?: boolean;
  limit?: number;
  fields?: string[];
}

export interface GetWorkspaceInfoArgs {
  projectPath: string;
  subProject?: string;
}

export interface SearchWorkspaceSymbolArgs {
  projectPath: string;
  symbol: string;
  packageName?: string;
  subProject?: string;
  fields?: string[];
}

export interface FindEntityArgs {
  projectPath: string;
  subProject?: string;
  query: string;
  kinds?: string[];
  exportsOnly?: boolean;
  packageName?: string;
  fileGlob?: string;
  limit?: number;
  fields?: string[];
}

export interface GetTaskContextArgs {
  projectPath: string;
  subProject?: string;
  task: string;
  tokenBudget?: number;
  maxSymbols?: number;
  includeSource?: boolean;
  fields?: string[];
}

export interface FindUnusedExportsArgs {
  projectPath: string;
  packageName?: string;
  includeFiles?: boolean;
  includeTypes?: boolean;
  limit?: number;
  exclude?: string[];
}

export interface GetPackageImportsArgs {
  projectPath: string;
  filePath: string;
  subProject?: string;
  fields?: string[];
}

export interface GetPropDefinitionsArgs {
  projectPath: string;
  subProject?: string;
  componentName: string;
  fields?: string[];
}

export interface WriteFileArgs {
  projectPath: string;
  subProject?: string;
  filePath: string;
  content: string;
}

export interface ReplaceFileContentArgs {
  projectPath: string;
  subProject?: string;
  filePath: string;
  oldString: string;
  newString: string;
}

export interface MultiReplaceFileContentArgs {
  projectPath: string;
  subProject?: string;
  filePath: string;
  replacements: { oldString: string; newString: string }[];
}

export interface GetAnalysisStatusArgs {
  projectPath: string;
  subProject?: string;
}

export interface CancelAnalysisArgs {
  projectPath: string;
  subProject?: string;
}

export interface ToolsSearchArgs {
  query?: string;
  names?: string[];
}

export interface ToolArgsMap {
  get_analysis_status: GetAnalysisStatusArgs;
  cancel_analysis: CancelAnalysisArgs;
  get_symbol_info: GetSymbolInfoArgs;
  get_field_accesses: GetFieldAccessesArgs;
  get_relations: GetRelationsArgs;
  trace_data_flow: TraceDataFlowArgs;
  get_change_impact: GetChangeImpactArgs;
  get_workspace_info: GetWorkspaceInfoArgs;
  search_workspace_symbol: SearchWorkspaceSymbolArgs;
  find_entity: FindEntityArgs;
  get_task_context: GetTaskContextArgs;
  find_unused_exports: FindUnusedExportsArgs;
  get_package_imports: GetPackageImportsArgs;
  get_prop_definitions: GetPropDefinitionsArgs;
  find_files: FindFilesArgs;
  get_file_imports: GetFileImportsArgs;
  list_files: ListFilesArgs;
  get_component_hierarchy: GetComponentHierarchyArgs;
  get_symbol_location: GetSymbolLocationArgs;
  get_symbol_content: GetSymbolContentArgs;
  add_label: AddLabelArgs;
  list_labels: ListLabelsArgs;
  search_by_label: SearchByLabelArgs;
  list_directory: ListDirectoryArgs;
  get_file_outline: GetFileOutlineArgs;
  read_file: ReadFileArgs;
  grep_search: GrepSearchArgs;
  run_shell_command: RunShellCommandArgs;
  write_file: WriteFileArgs;
  replace_file_content: ReplaceFileContentArgs;
  multi_replace_file_content: MultiReplaceFileContentArgs;
  tools_search: ToolsSearchArgs;
}

type KnownToolCall = {
  [K in keyof ToolArgsMap]: {
    name: K;
    args: ToolArgsMap[K];
  };
}[keyof ToolArgsMap];

type UnknownToolCall = {
  name: Exclude<string, keyof ToolArgsMap>;
  args: Record<string, unknown>;
};

type ToolCall = KnownToolCall | UnknownToolCall;

export type SymbolInfoResult =
  | {
      type: "definition";
      kind: string;
      name: string;
      file: string;
      loc: { line: number; column: number };
      props?: unknown[];
      in?: string;
    }
  | {
      type: "usage";
      kind: string;
      name: string;
      in: string;
      file: string;
      loc: { line: number; column: number };
    };

type WsMessage = {
  [K in BackendMessageType]: {
    type: K;
    payload: BackendRequestMap[K]["payload"];
    requestId?: string;
  };
}[BackendMessageType];

const DEFAULT_EXCLUDES = [
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/test/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/__snapshots__/**",
  "**/.nexiq/**",
];

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
}

export type ToolProfile = "full" | "core" | "minimal";

/**
 * Tools listed by default under the `core` profile: the discovery/traversal
 * set the skill steers agents to, plus bounded file fallback. Everything
 * else (edits, shell, labels, package/file niche queries, extension tools)
 * stays callable but unlisted, discoverable via `tools_search`. Tool
 * schemas are re-sent every turn, so listing fewer tools is a per-turn
 * token saving independent of result size.
 */
export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "get_task_context",
  "find_entity",
  "get_symbol_info",
  "get_field_accesses",
  "get_prop_definitions",
  "get_relations",
  "get_component_hierarchy",
  "trace_data_flow",
  "get_change_impact",
  "find_unused_exports",
  "get_symbol_content",
  "find_files",
  "get_workspace_info",
  "get_analysis_status",
  "list_directory",
  "read_file",
  "grep_search",
]);

/**
 * Tools listed by default under the `minimal` profile: the discovery
 * essentials for read-only agents (task context, identity/symbol lookup,
 * bounded source, file fallback). Traversal/impact tools (`get_relations`,
 * `trace_data_flow`, `get_change_impact`, …) are deferred but discoverable
 * via `tools_search`, exactly as under `core`.
 */
export const MINIMAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "get_task_context",
  "find_entity",
  "get_symbol_info",
  "get_symbol_content",
  "find_files",
  "get_workspace_info",
  "get_analysis_status",
  "list_directory",
  "read_file",
  "grep_search",
]);

/** Names listed by default under a reduced profile (`full` lists everything). */
export function listedToolNames(profile: ToolProfile): ReadonlySet<string> {
  if (profile === "core") return CORE_TOOL_NAMES;
  if (profile === "minimal") return MINIMAL_TOOL_NAMES;
  return new Set();
}

export const TOOLS_SEARCH_TOOL: ToolDefinition = {
  name: "tools_search",
  description:
    "Search tools not listed by default (core/minimal profiles); returns full schemas for matches, callable by name. Empty query lists available deferred names. query grammar: `select:a,b` exact tools, `+name` always include, else keyword on name/description. names[] also exact-selects.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Keyword matched against deferred tool names and descriptions",
      },
      names: {
        type: "array",
        items: { type: "string" },
        description: "Exact deferred tool names to return schemas for",
      },
    },
  },
  outputSchema: {
    type: "object",
    properties: {
      tools: { type: "array" },
      totalDeferred: { type: "number" },
      truncated: { type: "boolean" },
      available: { type: "array", items: { type: "string" } },
      hint: { type: "string" },
    },
  },
};

export function resolveToolProfile(
  envValue: string | undefined,
): ToolProfile {
  const value = envValue?.trim().toLowerCase();
  return value === "core" || value === "minimal" ? value : "full";
}

export function applyToolProfile(
  tools: ToolDefinition[],
  profile: ToolProfile,
): ToolDefinition[] {
  if (profile === "full") {
    return tools;
  }
  const listed = listedToolNames(profile);
  const kept = tools.filter((tool) => listed.has(tool.name));
  return [...kept, TOOLS_SEARCH_TOOL];
}

export interface DeferredToolSearchResult {
  tools: ToolDefinition[];
  totalDeferred: number;
  truncated: boolean;
  /** Every deferred tool name — browse mode (empty query) returns these
   * without schemas so the agent can pick what to expand. */
  available: string[];
}

export function searchDeferredTools(
  tools: ToolDefinition[],
  query: string | undefined,
  names: string[] | undefined,
  profile: ToolProfile = "core",
): DeferredToolSearchResult {
  // Under `full` nothing is deferred; under reduced profiles the deferred
  // set is everything the active profile does not list.
  const listed = profile === "full" ? null : listedToolNames(profile);
  const deferred =
    listed === null ? [] : tools.filter((tool) => !listed.has(tool.name));
  const available = deferred.map((tool) => tool.name);

  // Query grammar: `select:a,b` exact-selects; `+name` tokens are always
  // included; any remaining text is a keyword matched against
  // name+description (name hits outrank description hits). names[] is
  // exact-select too. Required/exact matches come first, in ask order.
  const exact: string[] = [];
  const required: string[] = [];
  const keywordTokens: string[] = [];
  const raw = query?.trim() ?? "";
  const isSelect = /^select:/i.test(raw);
  const body = isSelect ? raw.slice("select:".length) : raw;
  for (const token of body.split(/[\s,]+/).filter((t) => t.length > 0)) {
    if (token.startsWith("+")) required.push(token.slice(1));
    else if (isSelect) exact.push(token);
    else keywordTokens.push(token);
  }
  for (const name of names ?? []) {
    const trimmed = name.trim();
    if (trimmed.length > 0) exact.push(trimmed);
  }
  const keyword = keywordTokens.join(" ").toLowerCase();

  const ranked: ToolDefinition[] = [];
  const seen = new Set<string>();
  const push = (tool: ToolDefinition): void => {
    if (!seen.has(tool.name)) {
      seen.add(tool.name);
      ranked.push(tool);
    }
  };
  for (const name of [...required, ...exact]) {
    const tool = deferred.find((t) => t.name === name);
    if (tool) push(tool);
  }
  if (keyword.length > 0) {
    const scored = deferred
      .filter((tool) => !seen.has(tool.name))
      .map((tool) => ({
        tool,
        score:
          (tool.name.toLowerCase().includes(keyword) ? 2 : 0) +
          (tool.description.toLowerCase().includes(keyword) ? 1 : 0),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    for (const { tool } of scored) push(tool);
  }
  const capped = ranked.slice(0, 20);
  return {
    tools: capped,
    totalDeferred: deferred.length,
    truncated: ranked.length > capped.length,
    available,
  };
}

/** Result-size diet caps, applied at the handler layer only. The PM stays
 * complete for internal consumers (stale-gate scope checks, task context);
 * truncation downgrades verified→partial and preserves true totals. */
const MAX_SYMBOL_LIST = 50;
const MAX_RELATION_EDGES = 100;
const MAX_FIELD_ACCESSES = 50;

function joinReasons(
  ...parts: Array<string | undefined>
): string | undefined {
  const kept = parts.filter(
    (p): p is string => p !== undefined && p.length > 0,
  );
  return kept.length > 0 ? kept.join(" ") : undefined;
}

export class BackendServer {
  private mcpServer: Server;
  private wss: WebSocketServer | null = null;
  private uiConnections = 0;
  private mcpConnected = false;
  private exitTimeout: NodeJS.Timeout | null = null;
  private buildAllTools: (() => ToolDefinition[]) | undefined;

  constructor(
    private projectManager: ProjectManager,
    private port: number = 3030,
  ) {
    this.mcpServer = new Server(
      {
        name: "nexiq-mcp",
        version: "0.2.0",
      },
      {
        capabilities: {
          tools: {},
        },
      },
    );

    this.setupMcpHandlers();
  }

  private toolProfile(): ToolProfile {
    return resolveToolProfile(process.env.NEXIQ_TOOL_PROFILE);
  }

  private setupMcpHandlers() {
    const buildAllTools = (): ToolDefinition[] => {
      const baseTools: ToolDefinition[] = [
        {
          name: "get_symbol_info",
          description: "Get symbol definitions and usages. Usages include tests and identifier references (imports, expression-position), not just JSX renders — get_component_hierarchy is render-only. references lists files exposing the symbol via re-exports (barrels); always present, empty when not re-exported. partial + partialReason when resolved only via a workspace package/barrel; grep only when the reason calls for it. Unknown name: find_entity first. Batch: pass queries[] instead of query to fetch many symbols in one call.",
          outputSchema: {
            type: "object",
            properties: {
              definitions: { type: "array", items: { type: "object" } },
              externalUsages: { type: "array", items: { type: "object" } },
              references: { type: "array", items: { type: "object" } },
              completeness: { type: "string", enum: ["verified", "partial"] },
              partialReason: { type: "string" },
            },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              query: { type: "string", description: "Symbol name (omit when queries is set)" },
              queries: { type: "array", items: { type: "string" }, description: "Batch mode: symbol names to fetch in one call; one result per name, in order" },
              strict: { type: "boolean" },
              props: { type: "boolean" },
              usages: { type: "boolean" },
              contextLines: { type: "number", description: "Context lines around usages" },
              exclude: { type: "array", items: { type: "string" } },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "get_field_accesses",
          description: "Find field accesses on a hook/component. Returns completeness:'partial' with partialReason when the symbol is not defined in the local analysis; partialReason states what is unverified; grep only when the reason calls for it.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } }, completeness: { type: "string", enum: ["verified", "partial"] }, partialReason: { type: "string" } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              query: { type: "string", description: "Hook/component name" },
              fieldPath: { type: "string", description: "Dot-separated field path" },
              contextLines: { type: "number" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "query", "fieldPath"],
          },
        },
        {
          name: "get_prop_definitions",
          description: "Get component prop definitions. Returns completeness:'partial' with partialReason when the component resolves only via a workspace package; partialReason states what is unverified; grep only when the reason calls for it.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } }, completeness: { type: "string", enum: ["verified", "partial"] }, partialReason: { type: "string" } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              componentName: { type: "string" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "componentName"],
          },
        },
        {
          name: "get_relations",
          description: "Query graph relations (edges) for a symbol/entity. Returns incoming and outgoing edges — renders, imports, usages, dependencies. Use after get_symbol_info to traverse the dependency graph.",
          outputSchema: { type: "object", properties: { outgoing: { type: "array" }, incoming: { type: "array" } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              symbolId: { type: "string", description: "Symbol ID from get_symbol_info response" },
              kind: { type: "string", description: "Filter by relation kind: render, import, usage-read, usage-call, dependency, parent-child" },
              direction: { type: "string", enum: ["outgoing", "incoming", "both"] },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "symbolId"],
          },
        },
        {
          name: "trace_data_flow",
          description: "Trace a prop/field from a component up its parent render chain (across root + workspace DBs): each step shows which parent passes what expression as the prop value. partial + partialReason when the trace stops before resolving the field; grep only when the reason calls for it.",
          outputSchema: { type: "object", properties: { chain: { type: "array" }, completeness: { type: "string", enum: ["verified", "partial"] }, partialReason: { type: "string" } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              componentName: { type: "string", description: "Component name (the child receiving the prop)" },
              fieldPath: { type: "string", description: "Prop/field name to trace (e.g., 'postListIds')" },
              maxDepth: { type: "number", description: "Max parent chain steps to traverse (default 3)" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "componentName", "fieldPath"],
          },
        },
        {
          name: "get_change_impact",
          description: "Answer \"what breaks if I change X\": transitive reverse impact over the relation graph (render/import/usage/dependency edges, any hop), each affected symbol with hop distance and via chain. Seed exactly one of symbolId or symbol (exact name). Always partial — dynamic imports/HOCs/string refs are invisible; grep rather than retry if insufficient. includeRoutes/includeTests default off.",
          outputSchema: { type: "object", properties: { seed: { type: "object" }, affected: { type: "array" }, files: { type: "array" }, total: { type: "number" }, truncated: { type: "boolean" }, completeness: { type: "string", enum: ["verified", "partial"] }, partialReason: { type: "string" }, routes: { type: "array" } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              symbolId: { type: "string", description: "Seed symbol ID from get_symbol_info or find_entity (pass exactly one of symbolId/symbol)" },
              symbol: { type: "string", description: "Seed entity name, exact match (pass exactly one of symbolId/symbol)" },
              maxDepth: { type: "number", description: "Max reverse hops to traverse (default 5, 1–10)" },
              kinds: {
                type: "array",
                items: {
                  type: "string",
                  enum: ["render", "import", "dependency", "re-export", "usage-read", "usage-call", "usage-write", "usage-render-call"],
                },
                description: "Relation kinds to traverse (default all except parent-child)",
              },
              includeRoutes: { type: "boolean", description: "Append route hits for the affected components (default false)" },
              includeTests: { type: "boolean", description: "Include test-file consumers (default false)" },
              limit: { type: "number", description: "Max affected symbols returned (default 200)" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "find_files",
          description: "Find files by glob pattern.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "string" } } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              pattern: { type: "string", description: "Glob or filename pattern" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "pattern"],
          },
        },
        {
          name: "get_file_imports",
          description: "Get a file's imports.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              filePath: { type: "string", description: "Relative path from project root" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "filePath"],
          },
        },
        {
          name: "get_workspace_info",
          description: "List workspace packages with analysis status and file counts (monorepo orientation). Reports freshness: lastRunAt (last successful analysis) and stale (changes awaiting re-analysis).",
          outputSchema: {
            type: "object",
            properties: {
              packages: { type: "array" },
              lastRunAt: {
                type: ["string", "null"],
                description: "ISO timestamp of the last successful analysis in this server process; null when the project was not opened here.",
              },
              stale: {
                type: "boolean",
                description: "True when a relevant source change arrived after the last successful analysis (a re-analysis is pending or running). Treat results as potentially outdated until it becomes false.",
              },
            },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "search_workspace_symbol",
          description: "Search for a symbol across all workspace packages. Uses the workspace export index. When get_symbol_info finds nothing locally, use this to locate which package exports the symbol. When the exact name is unknown, call find_entity first.",
          outputSchema: { type: "object", properties: { matches: { type: "array" } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              symbol: { type: "string", description: "Symbol name to search for across all workspace packages" },
              packageName: { type: "string", description: "Optional filter: only search within a specific package" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "symbol"],
          },
        },
        {
          name: "find_entity",
          description: "Find entity identity when the exact name is unknown but the kind is: tiered fuzzy matching (exact → case-insensitive → naming variants → substring → word tokens → typo distance). Returns chainable identity blocks (id, kind, packageName, filePath, line, isExported, exportNames, matchTier). Use before get_symbol_info/get_component_hierarchy/search_workspace_symbol when the name is not known.",
          outputSchema: {
            type: "object",
            properties: {
              found: { type: "boolean" },
              matches: { type: "array", items: { type: "object" } },
              searched: { type: "object" },
            },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              query: { type: "string", description: "Ambiguous entity name; no exact name needed" },
              kinds: { type: "array", items: { type: "string" }, description: "Supported kinds: component, hook, function, class, variable, jsx" },
              exportsOnly: { type: "boolean" },
              packageName: { type: "string", description: "Optional filter: only search within a specific workspace package" },
              fileGlob: { type: "string", description: "Minimatch glob on the entity's file path, e.g. **/Sidebar.tsx" },
              limit: { type: "number", description: "Maximum ranked matches returned (default 25)" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "query"],
          },
        },
        {
          name: "get_task_context",
          description: "One-shot first look for a free-text task or symbol name: ranked likely-involved entities, each bundled with identity block, usage summary, depth-1 relations, component children, and budget-packed definition source (top-ranked first; identities always included), plus filesToChange and neighborhoodComplete. Prefer over chaining find_entity + get_symbol_info + get_symbol_content to start a task.",
          outputSchema: {
            type: "object",
            properties: {
              task: { type: "string" },
              candidates: { type: "array", items: { type: "object" } },
              filesToChange: { type: "array", items: { type: "string" } },
              neighborhoodComplete: { type: "boolean" },
              truncated: { type: "boolean" },
              estimatedTokens: { type: "number" },
              completeness: { type: "string" },
              partialReason: { type: "string" },
              searched: { type: "object" },
            },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              task: { type: "string", description: "Free-text task, e.g. 'fix the Sidebar save handler', or a symbol name" },
              tokenBudget: { type: "number", description: "Approx token budget for packed source slices (default 4000); identity blocks are always included" },
              maxSymbols: { type: "number", description: "Maximum ranked neighborhoods returned (default 8)" },
              includeSource: { type: "boolean", description: "Include definition source slices when the budget allows (default true)" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "task"],
          },
        },
        {
          name: "find_unused_exports",
          description: "Find LIKELY-unused exports as cleanup candidates (never a verdict): listed only with no usage reference, render edge, or incoming relation. Evidence per candidate: declaration site, incoming examined, similar used names. Confidence: barrel members medium, default exports low; entry/test/route defaults skipped. High with zero incoming may be reported directly; verify medium/low with grep_search before deleting. Always partial.",
          outputSchema: {
            type: "object",
            properties: {
              candidates: { type: "array", items: { type: "object" } },
              files: { type: "array", items: { type: "object" } },
              total: { type: "number" },
              truncated: { type: "boolean" },
              completeness: { type: "string", enum: ["verified", "partial"] },
              partialReason: { type: "string" },
            },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              packageName: { type: "string", description: "Optional: restrict to one workspace package" },
              includeFiles: { type: "boolean", description: "Also report files whose exports are all unused (default false)" },
              includeTypes: { type: "boolean", description: "Count type-only exports (default true)" },
              limit: { type: "number", description: "Maximum candidates returned (default 100)" },
              exclude: { type: "array", items: { type: "string" }, description: "Glob patterns for files to skip" },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "get_package_imports",
          description: "Get a file's imports annotated with resolved workspace package information. Shows which imports are local vs cross-package, and which workspace package they resolve to.",
          outputSchema: { type: "object", properties: { imports: { type: "array" } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              filePath: { type: "string", description: "Relative path from project root" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "filePath"],
          },
        },
        {
          name: "list_files",
          description: "List project files.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              fields: { type: "array", items: { type: "string" } },
              exclude: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "get_component_hierarchy",
          description: "Get component render hierarchy (render edges only). Children resolve across root + workspace package DBs, so app-local children of package-local components are included. verified when every locally defined child resolved; partial only when a rendered component is outside all analysed packages. Unknown name: find_entity first.",
          outputSchema: {
            type: "object",
            properties: {
              hierarchies: { type: "array" },
              renderedBy: { type: "array" },
              completeness: { type: "string", enum: ["verified", "partial"] },
              partialReason: { type: "string" },
            },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              componentName: { type: "string" },
              depth: { type: "number" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "componentName"],
          },
        },
        {
          name: "get_symbol_location",
          description: "Get symbol file and position.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              query: { type: "string", description: "Symbol name" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "query"],
          },
        },
        {
          name: "get_symbol_content",
          description: "Get symbol source code.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              query: { type: "string", description: "Symbol name" },
              contextLines: { type: "number" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "query"],
          },
        },
        {
          name: "add_label",
          description: "Tag a file or entity.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              id: { type: "string", description: "File path or graph ID" },
              label: { type: "string" },
            },
            required: ["projectPath", "id", "label"],
          },
        },
        {
          name: "list_labels",
          description: "List all labels.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "search_by_label",
          description: "Find entities by label.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              label: { type: "string" },
            },
            required: ["projectPath", "label"],
          },
        },
        {
          name: "list_directory",
          description: "List files in a folder.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              dirPath: { type: "string", description: "Relative path from project root" },
            },
            required: ["projectPath", "dirPath"],
          },
        },
        {
          name: "get_file_outline",
          description: "Get structured file outline.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              filePath: { type: "string", description: "Relative path from project root" },
              fields: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "filePath"],
          },
        },
        {
          name: "read_file",
          description: "Read file content with optional range.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              filePath: { type: "string", description: "Relative path from project root" },
              startLine: { type: "number" },
              endLine: { type: "number" },
            },
            required: ["projectPath", "filePath"],
          },
        },
        {
          name: "grep_search",
          description: "Search files by regex pattern.",
          outputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object" } } } },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              pattern: { type: "string", description: "Regex pattern" },
              exclude: { type: "array", items: { type: "string" } },
            },
            required: ["projectPath", "pattern"],
          },
        },
        {
          name: "run_shell_command",
          description: "Execute a shell command.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              command: { type: "string" },
            },
            required: ["projectPath", "command"],
          },
        },
        {
          name: "write_file",
          description: "Write content to a file.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              filePath: { type: "string", description: "Relative path from project root" },
              content: { type: "string" },
            },
            required: ["projectPath", "filePath", "content"],
          },
        },
        {
          name: "replace_file_content",
          description: "Replace text in a file.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              filePath: { type: "string", description: "Relative path from project root" },
              oldString: { type: "string" },
              newString: { type: "string" },
            },
            required: ["projectPath", "filePath", "oldString", "newString"],
          },
        },
        {
          name: "multi_replace_file_content",
          description: "Multiple replacements in one file.",
          outputSchema: { type: "object" },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
              filePath: { type: "string", description: "Relative path from project root" },
              replacements: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    oldString: { type: "string" },
                    newString: { type: "string" },
                  },
                  required: ["oldString", "newString"],
                },
              },
            },
            required: ["projectPath", "filePath", "replacements"],
          },
        },
        {
          name: "get_analysis_status",
          description:
            "Report analysis tier state: stored tier (full/index), total/index/full file counts, session deepening stats, deepen-in-progress. On index-tier projects graph tools deepen on demand (progress via notifications when the client supplies _meta.progressToken); counts move indexFiles → deepenedFiles as that happens.",
          outputSchema: {
            type: "object",
            properties: {
              analysisTier: { type: "string", enum: ["full", "index"] },
              totalFiles: { type: "number" },
              indexFiles: { type: "number" },
              deepenedFiles: { type: "number" },
              stats: { type: "object" },
              deepenInProgress: { type: "boolean" },
              activeDeepenFilesTotal: { type: "number" },
            },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
            },
            required: ["projectPath"],
          },
        },
        {
          name: "cancel_analysis",
          description:
            "Cancel the project's in-flight on-demand deepening between chunks. The tool call that triggered the deepening still returns, reporting completeness:'partial' for the unattempted files. Returns {cancelled} — false when no deepen run was active.",
          outputSchema: {
            type: "object",
            properties: { cancelled: { type: "boolean" } },
          },
          inputSchema: {
            type: "object",
            properties: {
              projectPath: { type: "string" },
              subProject: { type: "string" },
            },
            required: ["projectPath"],
          },
        },
      ];

      const extensions = this.projectManager.getAllExtensions();
      const extensionTools: ToolDefinition[] = extensions.flatMap((ext) =>
        (ext.mcpTools || []).map((tool) => ({
          name: `${ext.id}_${tool.name}`,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        })),
      );

      return [...baseTools, ...extensionTools];
    };
    this.buildAllTools = buildAllTools;

    this.mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
      const allTools = buildAllTools();
      return { tools: applyToolProfile(allTools, this.toolProfile()) };
    });

    this.mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      try {
        const progressToken = request.params._meta?.progressToken;
        const run = () =>
          this.handleCallTool({
            name: name as keyof ToolArgsMap,
            args: args as unknown as ToolArgsMap[keyof ToolArgsMap],
          } as ToolCall);
        const result =
          progressToken === undefined
            ? await run()
            : await runWithDeepenProgress(
                {
                  report: (event) => {
                    void this.mcpServer
                      .notification({
                        method: "notifications/progress",
                        params: {
                          progressToken,
                          progress: event.filesDone,
                          total: event.filesTotal,
                          message: event.message,
                        },
                      })
                      .catch(() => undefined);
                  },
                },
                run,
              );
        return result;
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        console.error(`Tool "${name}" failed:`, errorMessage);
        return {
          isError: true,
          content: [{ type: "text", text: errorMessage }],
        };
      }
    });
  }

  /**
   * Tools that read/write the working tree directly, or report on analysis
   * itself — they never wait out a watcher re-analysis. Everything else
   * (graph queries and extension tools) is gated by default.
   */
  private static readonly STALE_GATE_EXCLUSIONS = new Set([
    "read_file",
    "grep_search",
    "write_file",
    "replace_file_content",
    "multi_replace_file_content",
    "run_shell_command",
    "get_analysis_status",
    "cancel_analysis",
    "tools_search",
    "get_workspace_info",
    "list_directory",
    "get_file_outline",
    "add_label",
    "list_labels",
    "search_by_label",
  ]);

  /**
   * Bounded wait for the project's watcher to settle before dispatching a
   * graph query. Returns a stale reason when the wait timed out, so the
   * answer can be downgraded to `partial` instead of silently serving rows
   * that predate the newest edit.
   */
  private async staleGateReason(toolCall: ToolCall): Promise<string | undefined> {
    if (BackendServer.STALE_GATE_EXCLUSIONS.has(toolCall.name)) {
      return undefined;
    }
    const args = toolCall.args as Record<string, unknown>;
    const projectPath = args.projectPath;
    if (typeof projectPath !== "string" || projectPath.length === 0) {
      return undefined;
    }
    const subProject =
      typeof args.subProject === "string" ? args.subProject : undefined;
    let resolvedPath: string;
    try {
      resolvedPath = this.resolveProjectPath(projectPath, subProject);
    } catch {
      return undefined;
    }
    // Scope refinement: when the watcher has reported dirty files and this
    // query provably does not touch any of them, skip the bounded wait.
    // `undefined` (project not open / no dirty tracking) keeps the plain
    // wait behaviour below.
    const dirtyFiles = this.projectManager.getDirtyFiles?.(
      resolvedPath,
      subProject,
    );
    if (dirtyFiles !== undefined) {
      if (dirtyFiles.length === 0) return undefined;
      const dirty = new Set(
        dirtyFiles.map((file) =>
          BackendServer.normalizeScopePath(resolvedPath, file),
        ),
      );
      const intersects = await this.scopeIntersectsDirtyFiles(
        toolCall.name,
        args,
        resolvedPath,
        subProject,
        dirty,
      );
      if (!intersects) return undefined;
    }
    const wait = this.projectManager.waitForWatcherIdle?.(
      resolvedPath,
      subProject,
    );
    if (!wait) return undefined;
    const outcome = await wait;
    if (outcome.idle) return undefined;
    return "graph may be stale: a watcher re-analysis was still running when this query was served";
  }

  /**
   * Symbol names a tool query is scoped to, when the answer is bounded by
   * those symbols' definition and usage files. Tools not listed here
   * (id-based lookups, free-text tasks, transitive traversals, extension
   * tools) return `undefined` and always take the bounded wait.
   */
  /**
   * Normalize a file path for dirty-scope comparison: DB-stored paths are
   * project-relative with a leading slash (`/src/App.tsx`), watcher paths
   * are absolute. A plain `path.resolve(root, "/src/App.tsx")` discards
   * the root, so strip the leading slash unless already under the root.
   */
  private static normalizeScopePath(resolvedPath: string, file: string): string {
    if (
      file === resolvedPath ||
      file.startsWith(resolvedPath + path.sep)
    ) {
      return path.resolve(file);
    }
    return path.resolve(resolvedPath, file.replace(/^\/+/, ""));
  }

  private static symbolNamesForTool(
    toolName: string,
    args: Record<string, unknown>,
  ): string[] | undefined {
    const str = (value: unknown): string | undefined =>
      typeof value === "string" && value.length > 0 ? value : undefined;
    switch (toolName) {
      case "get_symbol_info": {
        const queries = Array.isArray(args.queries)
          ? args.queries.filter(
              (q): q is string => typeof q === "string" && q.length > 0,
            )
          : [];
        const query = str(args.query);
        const names = query ? [...queries, query] : queries;
        return names.length > 0 ? names : undefined;
      }
      case "get_field_accesses":
      case "get_symbol_location":
      case "get_symbol_content": {
        const query = str(args.query);
        return query ? [query] : undefined;
      }
      case "get_prop_definitions":
      case "get_component_hierarchy": {
        const componentName = str(args.componentName);
        return componentName ? [componentName] : undefined;
      }
      default:
        return undefined;
    }
  }

  /**
   * Whether a graph query could be affected by the currently dirty files.
   * Conservative: anything unresolvable (unknown symbol, lookup errors,
   * tools without a bounded scope) counts as intersecting, so the caller
   * falls back to the bounded watcher wait. Only positively disjoint
   * queries skip the wait.
   */
  private async scopeIntersectsDirtyFiles(
    toolName: string,
    args: Record<string, unknown>,
    resolvedPath: string,
    subProject: string | undefined,
    dirtyFiles: Set<string>,
  ): Promise<boolean> {
    const normalize = (file: string): string =>
      BackendServer.normalizeScopePath(resolvedPath, file);
    try {
      if (toolName === "get_file_imports") {
        const filePath = args.filePath;
        return (
          typeof filePath === "string" &&
          dirtyFiles.has(normalize(filePath))
        );
      }
      if (toolName === "find_files") {
        const pattern = args.pattern;
        if (typeof pattern !== "string") return true;
        return [...dirtyFiles].some((abs) =>
          minimatch(path.relative(resolvedPath, abs), pattern, {
            dot: true,
            nocase: true,
          }),
        );
      }
      const names = BackendServer.symbolNamesForTool(toolName, args);
      if (!names) return true;
      for (const name of names) {
        const info = await this.projectManager.findSymbol(
          resolvedPath,
          name,
          subProject,
          false,
          false,
          true,
        );
        if (info.definitions.length === 0) return true;
        const files = [
          ...info.definitions,
          ...(info.externalUsages ?? []),
          ...(info.references ?? []),
        ]
          .map((item) => item.file)
          .filter((f): f is string => typeof f === "string");
        if (files.some((f) => dirtyFiles.has(normalize(f)))) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /** Fold a stale-graph caveat into the completeness contract of a result. */
  private applyStaleDowngrade(
    result: {
      content: { type: string; text: string }[];
      structuredContent: Record<string, unknown>;
    },
    staleReason?: string,
  ): {
    content: { type: string; text: string }[];
    structuredContent: Record<string, unknown>;
  } {
    if (!staleReason) return result;
    const obj = result.structuredContent;
    const current = obj.partialReason;
    const partialReason =
      typeof current === "string" && current.length > 0
        ? `${staleReason}; ${current}`
        : staleReason;
    const next: Record<string, unknown> = {
      ...obj,
      completeness: "partial",
      partialReason,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(next) }],
      structuredContent: next,
    };
  }

  public async handleCallTool(toolCall: ToolCall) {
    const staleReason = await this.staleGateReason(toolCall);

    // Handle extension tools
    const extensions = this.projectManager.getAllExtensions();
    for (const ext of extensions) {
      if (toolCall.name.startsWith(`${ext.id}_`)) {
        const toolName = toolCall.name.replace(`${ext.id}_`, "");
        const tool = (ext.mcpTools || []).find((t) => t.name === toolName);
        if (tool) {
          const result = await tool.handler({
            ...toolCall.args,
            projectManager: this.projectManager,
          });
          return this.applyStaleDowngrade(
            this.toStructuredResult(result),
            staleReason,
          );
        }
      }
    }

    const result = await withToolTrace(toolCall.name, () =>
      this.handleKnownToolCall(toolCall as KnownToolCall),
    );
    return this.applyStaleDowngrade(result, staleReason);
  }

  private async handleKnownToolCall(knownCall: KnownToolCall) {
    switch (knownCall.name) {
      case "get_symbol_info": {
        const {
          projectPath,
          subProject,
          query,
          queries,
          strict,
          props,
          usages,
          contextLines,
          exclude,
          fields,
        } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);

        const names = (queries ?? []).filter(
          (q): q is string => typeof q === "string" && q.length > 0,
        );
        if (names.length === 0 && query) names.push(query);
        if (names.length === 0) {
          throw new Error(
            "get_symbol_info requires `query` or a non-empty `queries` array",
          );
        }

        const includeContext = (contextLines ?? 0) > 0;

        // When contextLines is set, return flat usage results with source context
        if (includeContext) {
          const perQuery = await Promise.all(
            names.map((name) =>
              this.projectManager.getSymbolUsagesWithContext(
                resolvedPath,
                name,
                subProject,
                strict !== false,
                contextLines ?? 2,
                exclude || DEFAULT_EXCLUDES,
              ),
            ),
          );
          return this.toStructuredResult(
            names.length === 1
              ? perQuery[0]
              : { queries: names, results: perQuery },
          );
        }

        const includeUsage = usages === true;

        const processItem = (item: SymbolSearchResult) => {
          const processed = { ...item };
          if (processed.props) {
            processed.props = this.sanitizeProps(processed.props);
          }
          if (processed.usages) {
            processed.usages = processed.usages.map((u) => {
              const { loc: _loc, ...rest } = u;
              return rest as SymbolSearchResult;
            });
          }

          return processed;
        };

        const fetchOne = async (name: string): Promise<SymbolInfo> => {
          const results = await this.projectManager.findSymbol(
            resolvedPath,
            name,
            subProject,
            strict !== false,
            props === true,
            includeUsage,
            exclude || DEFAULT_EXCLUDES,
          );

          let truncated = false;
          const definitions = results.definitions.map((d) => {
            const processed = processItem(d);
            if (
              processed.usages &&
              processed.usages.length > MAX_SYMBOL_LIST
            ) {
              processed.usagesTotal = processed.usages.length;
              processed.usages = processed.usages.slice(0, MAX_SYMBOL_LIST);
              truncated = true;
            }
            return processed;
          });

          const allReferences = (results.references ?? []).map((r) => ({
            ...r,
          }));
          if (allReferences.length > MAX_SYMBOL_LIST) truncated = true;

          const allExternalUsages = includeUsage
            ? (results.externalUsages ?? []).map((u) => {
                const { loc: _loc, ...rest } = u;
                return rest as SymbolSearchResult;
              })
            : undefined;
          if (
            allExternalUsages &&
            allExternalUsages.length > MAX_SYMBOL_LIST
          ) {
            truncated = true;
          }

          const dietReason = truncated
            ? `Usage/reference lists capped at ${MAX_SYMBOL_LIST} entries (true totals in usagesTotal/referencesTotal/externalUsagesTotal); use grep_search for the complete list.`
            : undefined;
          const partialReason = joinReasons(dietReason, results.partialReason);

          const result: SymbolInfo = {
            definitions,
            references: allReferences.slice(0, MAX_SYMBOL_LIST),
            ...(allReferences.length > MAX_SYMBOL_LIST
              ? { referencesTotal: allReferences.length }
              : {}),
            completeness: truncated
              ? "partial"
              : (results.completeness ?? "verified"),
            ...(partialReason ? { partialReason } : {}),
          };

          if (allExternalUsages) {
            result.externalUsages = allExternalUsages.slice(
              0,
              MAX_SYMBOL_LIST,
            );
            if (allExternalUsages.length > MAX_SYMBOL_LIST) {
              result.externalUsagesTotal = allExternalUsages.length;
            }
          }

          return result;
        };

        // Map 'usages' field request to 'definitions' (usages are nested inside definitions)
        const effectiveFields = fields?.map((f) =>
          f === "usages" ? "definitions" : f,
        );

        if (names.length === 1) {
          const result = await fetchOne(names[0]!);
          const structured = this.toStructuredResult(
            this.filterFields(result, effectiveFields),
          );
          if (result.definitions.length === 0) {
            (structured.structuredContent as Record<string, unknown>).hint =
              `Symbol "${names[0]}" not found in local index. It may be in a monorepo sibling package. ` +
              `Use 'search_workspace_symbol' to locate which workspace package exports it, or 'grep_search' as fallback.`;
          }
          return structured;
        }

        const perQuery = await Promise.all(names.map(fetchOne));
        const reasons = perQuery.flatMap((r, i) =>
          r.partialReason ? [`${names[i]}: ${r.partialReason}`] : [],
        );
        const structured = this.toStructuredResult(
          this.filterFields(
            {
              queries: names,
              results: perQuery,
              completeness: reasons.length > 0 ? "partial" : "verified",
              ...(reasons.length > 0
                ? { partialReason: reasons.join("; ") }
                : {}),
            },
            effectiveFields,
          ),
        );
        const missing = names.filter(
          (_, i) => perQuery[i]!.definitions.length === 0,
        );
        if (missing.length > 0) {
          (structured.structuredContent as Record<string, unknown>).hint =
            `Not found in local index: ${missing.join(", ")}. They may be in a monorepo sibling package. ` +
            `Use 'search_workspace_symbol' to locate which workspace package exports them, or 'grep_search' as fallback.`;
        }
        return structured;
      }
      case "get_field_accesses": {
        const {
          projectPath,
          subProject,
          query,
          fieldPath,
          contextLines,
          fields,
        } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const results = await this.projectManager.getFieldAccesses(
          resolvedPath,
          query,
          fieldPath,
          subProject,
          contextLines ?? 2,
        );

        if (results.results.length > MAX_FIELD_ACCESSES) {
          const capped = {
            ...results,
            results: results.results.slice(0, MAX_FIELD_ACCESSES),
            resultsTotal: results.results.length,
            completeness: "partial" as const,
            partialReason: joinReasons(
              `Field accesses capped at ${MAX_FIELD_ACCESSES} entries (true total in resultsTotal); use grep_search for the complete list.`,
              results.partialReason,
            ),
          };
          return this.toStructuredResult(this.filterFields(capped, fields));
        }

        return this.toStructuredResult(this.filterFields(results, fields));
      }
      case "get_prop_definitions": {
        const { projectPath, subProject, componentName, fields } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const results = await this.projectManager.getPropDefinitions(
          resolvedPath,
          componentName,
          subProject,
        );

        const sanitized = results.definitions.map((r) => ({
          ...r,
          props: this.sanitizeProps(r.props || []),
        }));

        return this.toStructuredResult(
          this.filterFields(
            {
              component: results.component,
              items: sanitized,
              completeness: results.completeness ?? "verified",
              ...(results.partialReason
                ? { partialReason: results.partialReason }
                : {}),
            },
            fields,
          ),
        );
      }
      case "find_files": {
        const { projectPath, subProject, pattern, fields } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const results = await this.projectManager.findFiles(
          resolvedPath,
          pattern,
          subProject,
        );

        const structured = this.toStructuredResult(this.filterFields(results, fields));
        if (results.length === 0) {
          (structured.structuredContent as Record<string, unknown>).hint =
            `No files matched pattern "${pattern}" among the indexed files. ` +
            `The file may not exist, be excluded by ignore patterns, or live in an external monorepo package. Try simpler patterns or 'grep_search'.`;
        }
        return structured;
      }

      case "get_file_imports": {
        const { projectPath, subProject, filePath, fields } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const results = await this.projectManager.getFileImports(
          resolvedPath,
          filePath,
          subProject,
        );

        return this.toStructuredResult(this.filterFields(results, fields));
      }

      case "get_workspace_info": {
        const { projectPath, subProject } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getWorkspaceInfo(resolvedPath, subProject);
        return this.toStructuredResult(result);
      }

      case "search_workspace_symbol": {
        const { projectPath, subProject, symbol, packageName, fields } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.searchWorkspaceSymbol(
          resolvedPath, symbol, subProject, packageName,
        );
        return this.toStructuredResult(this.filterFields(result, fields));
      }

      case "find_entity": {
        const {
          projectPath,
          subProject,
          query,
          kinds,
          exportsOnly,
          packageName,
          fileGlob,
          limit,
          fields,
        } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.searchEntities(
          resolvedPath,
          query,
          {
            kinds,
            exportsOnly,
            packageName,
            fileGlob,
            limit,
            fields,
            subProject,
          },
        );
        return this.toStructuredResult(this.filterFields(result, fields));
      }

      case "get_task_context": {
        const {
          projectPath,
          subProject,
          task,
          tokenBudget,
          maxSymbols,
          includeSource,
          fields,
        } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getTaskContext(
          resolvedPath,
          { task, tokenBudget, maxSymbols, includeSource, subProject },
        );
        return this.toStructuredResult(this.filterFields(result, fields));
      }

      case "find_unused_exports": {
        const {
          projectPath,
          packageName,
          includeFiles,
          includeTypes,
          limit,
          exclude,
        } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath);
        const result = await this.projectManager.findUnusedExports(
          resolvedPath,
          { packageName, includeFiles, includeTypes, limit, exclude },
        );
        return this.toStructuredResult(result);
      }

      case "get_package_imports": {
        const { projectPath, subProject, filePath, fields } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getPackageImports(
          resolvedPath, filePath, subProject,
        );
        return this.toStructuredResult(this.filterFields(result, fields));
      }

      case "list_files": {
        const { projectPath, subProject, exclude, fields } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const project = await this.projectManager.openProject(
          resolvedPath,
          subProject,
        );

        const excludePatterns = exclude || DEFAULT_EXCLUDES;
        const isExcluded = (filePath: string) => {
          return excludePatterns.some(
            (pattern) =>
              minimatch(filePath, pattern, { dot: true, nocase: true }) ||
              minimatch(path.basename(filePath), pattern, {
                dot: true,
                nocase: true,
              }),
          );
        };

        const rows = project.db
          ? (project
              .db!.db.prepare("SELECT path FROM files ORDER BY path")
              .all() as { path: string }[])
          : [];
        const allPaths =
          rows.length > 0
            ? rows.map((r) => r.path)
            : Object.keys(project.graph?.files || {});
        const filteredPaths = allPaths.filter((p) => !isExcluded(p));
        const totalFiles = filteredPaths.length;
        const MAX_FILES = 50;
        const displayedPaths = filteredPaths.slice(0, MAX_FILES);

        let fileSummary: {
          path: string;
          exports?: { name: string; kind: string }[];
        }[];

        if (totalFiles > MAX_FILES) {
          fileSummary = displayedPaths.map((path) => ({ path }));
        } else {
          fileSummary = displayedPaths.map((path) => {
            const exportRows = project.db
              ? (project
                  .db!.db.prepare(
                    `SELECT e.name, e.kind
                     FROM entities e
                     JOIN scopes s ON e.scope_id = s.id
                     JOIN files f ON s.file_id = f.id
                     WHERE f.path = ? AND e.kind IN ('component', 'function', 'hook', 'class') AND e.name IS NOT NULL
                     ORDER BY e.line ASC`,
                  )
                  .all(path) as { name: string; kind: string }[])
              : [];
            if (exportRows.length > 0) {
              return {
                path,
                exports: exportRows
                  .filter(
                    (r) => !getDisplayName(r.name).startsWith("jsx@"),
                  )
                  .map((r) => ({
                    name: getDisplayName(r.name),
                    kind: r.kind,
                  })),
              };
            }
            // Fallback: read from graph
            const file = project.graph?.files?.[path];
            const graphExports = file
              ? Object.values(file.var || {})
                  .filter((v) => !getDisplayName(v.name).startsWith("jsx@"))
                  .map((v) => ({
                    name: getDisplayName(v.name),
                    kind: v.kind,
                  }))
              : undefined;
            return { path, exports: graphExports };
          });
        }

        const listResult = {
          totalFiles,
          displayedCount: fileSummary.length,
          files: this.filterFields(fileSummary, fields),
          hint:
            totalFiles > MAX_FILES
              ? `Project has ${totalFiles} files. Showing first ${MAX_FILES}. Use 'list_directory' to explore folders or 'find_files' to search for specific files.`
              : undefined,
        };
        return this.toStructuredResult(listResult);
      }

      case "get_component_hierarchy": {
        const { projectPath, subProject, componentName, depth, fields } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getComponentHierarchy(
          resolvedPath,
          componentName,
          subProject,
          depth,
        );
        return this.toStructuredResult(this.stripIds(this.filterFields(result, fields)));
      }

      case "get_relations": {
        const { projectPath, subProject, symbolId, kind, direction, fields } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getRelations(
          resolvedPath,
          symbolId,
          subProject,
          kind,
          direction,
        );
        const rel = result as unknown as {
          outgoing?: unknown[];
          incoming?: unknown[];
          completeness?: string;
          partialReason?: string;
          [key: string]: unknown;
        };
        const cappedRel: Record<string, unknown> = { ...rel };
        let relTruncated = false;
        if (rel.outgoing && rel.outgoing.length > MAX_RELATION_EDGES) {
          cappedRel.outgoing = rel.outgoing.slice(0, MAX_RELATION_EDGES);
          relTruncated = true;
        }
        if (rel.incoming && rel.incoming.length > MAX_RELATION_EDGES) {
          cappedRel.incoming = rel.incoming.slice(0, MAX_RELATION_EDGES);
          relTruncated = true;
        }
        if (relTruncated) {
          cappedRel.truncated = true;
          cappedRel.completeness = "partial";
          cappedRel.partialReason = joinReasons(
            `Edges capped at ${MAX_RELATION_EDGES} per direction (true totals in totalOutgoing/totalIncoming).`,
            rel.partialReason,
          );
        }
        return this.toStructuredResult(this.stripIds(this.filterFields(cappedRel, fields)));
      }

      case "trace_data_flow": {
        const { projectPath, subProject, componentName, fieldPath, maxDepth, fields } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.traceDataFlow(
          resolvedPath,
          componentName,
          fieldPath,
          subProject,
          maxDepth,
        );
        return this.toStructuredResult(this.stripIds(this.filterFields(result, fields)));
      }

      case "get_change_impact": {
        const {
          projectPath,
          subProject,
          symbolId,
          symbol,
          maxDepth,
          kinds,
          includeRoutes,
          includeTests,
          limit,
          fields,
        } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getChangeImpact(
          resolvedPath,
          { symbolId, symbol },
          { maxDepth, kinds, includeRoutes, includeTests, limit },
          subProject,
        );
        return this.toStructuredResult(this.stripIds(this.filterFields(result, fields)));
      }

      case "get_analysis_status": {
        const { projectPath, subProject } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getAnalysisStatus(
          resolvedPath,
          subProject,
        );
        return this.toStructuredResult(result);
      }

      case "cancel_analysis": {
        const { projectPath, subProject } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.cancelAnalysis(
          resolvedPath,
          subProject,
        );
        return this.toStructuredResult(result);
      }

      case "get_symbol_location": {
        const { projectPath, subProject, query, fields } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getSymbolLocation(
          resolvedPath,
          query,
          subProject,
        );
        return this.toStructuredResult(this.stripIds(this.filterFields(result, fields)));
      }

      case "get_symbol_content": {
        const { projectPath, subProject, query, contextLines, fields } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getSymbolContent(
          resolvedPath,
          query,
          subProject,
          contextLines ?? 20,
        );
        return this.toStructuredResult(this.stripIds(this.filterFields(result, fields)));
      }

      case "add_label": {
        const { projectPath, subProject, id, label } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.addLabel(
          resolvedPath,
          id,
          label,
          subProject,
        );
        return this.toStructuredResult(result);
      }

      case "list_labels": {
        const { projectPath, subProject } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getLabels(
          resolvedPath,
          subProject,
        );
        return this.toStructuredResult(result);
      }

      case "search_by_label": {
        const { projectPath, subProject, label } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.findEntitiesByLabel(
          resolvedPath,
          label,
          subProject,
        );
        return this.toStructuredResult(result);
      }

      case "list_directory": {
        const { projectPath, subProject, dirPath } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.listDirectory(
          resolvedPath,
          dirPath,
          subProject,
        );

        const structured = this.toStructuredResult(result);
        if (result.directories.length === 0 && result.files.length === 0) {
          (structured.structuredContent as Record<string, unknown>).hint =
            `Directory "${dirPath}" has no indexed files. Try '/' to see the root, or check if the path exists in a monorepo sub-package.`;
        }
        return structured;
      }

      case "get_file_outline": {
        const { projectPath, subProject, filePath, fields } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.getFileOutline(
          resolvedPath,
          filePath,
          subProject,
        );
        return this.toStructuredResult(this.stripIds(this.filterFields(result, fields)));
      }

      case "read_file": {
        const { projectPath, subProject, filePath, startLine, endLine } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.readFile(
          resolvedPath,
          filePath,
          subProject,
          startLine,
          endLine,
        );
        return {
          content: [{ type: "text", text: result }],
          structuredContent: { content: result },
        };
      }

      case "grep_search": {
        const { projectPath, subProject, pattern, exclude } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.grepSearch(
          resolvedPath,
          pattern,
          subProject,
          exclude || DEFAULT_EXCLUDES,
        );
        return this.toStructuredResult(result);
      }

      case "run_shell_command": {
        const { projectPath, subProject, command } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const result = await this.projectManager.runShellCommand(
          resolvedPath,
          command,
          subProject,
        );
        return this.toStructuredResult(result);
      }

      case "write_file": {
        const { projectPath, subProject, filePath, content } = knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const success = await this.projectManager.writeFile(
          resolvedPath,
          filePath,
          content,
        );
        return this.toStructuredResult({ success });
      }

      case "replace_file_content": {
        const { projectPath, subProject, filePath, oldString, newString } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const success = await this.projectManager.replaceFileContent(
          resolvedPath,
          filePath,
          oldString,
          newString,
        );
        return this.toStructuredResult({ success });
      }

      case "multi_replace_file_content": {
        const { projectPath, subProject, filePath, replacements } =
          knownCall.args;
        const resolvedPath = this.resolveProjectPath(projectPath, subProject);
        const success = await this.projectManager.multiReplaceFileContent(
          resolvedPath,
          filePath,
          replacements,
        );
        return this.toStructuredResult({ success });
      }

      case "tools_search": {
        const { query, names } = knownCall.args;
        const result = searchDeferredTools(
          this.buildAllTools?.() ?? [],
          query,
          names,
          this.toolProfile(),
        );
        const browsing =
          result.tools.length === 0 && result.available.length > 0;
        return this.toStructuredResult({
          tools: result.tools,
          totalDeferred: result.totalDeferred,
          truncated: result.truncated,
          ...(browsing ? { available: result.available } : {}),
          ...(result.tools.length === 0
            ? {
                hint: browsing
                  ? `Deferred tools: ${result.available.join(", ")}. Re-call with names[], select:a,b, or a keyword query for full schemas.`
                  : "No deferred tool matched; try names[] with an exact tool name or a broader query.",
              }
            : {}),
        });
      }

      default:
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-expect-error
        throw new Error(`Unknown tool: ${knownCall.name}`);
    }
  }

  private toStructuredResult(data: unknown): {
    content: { type: "text"; text: string }[];
    structuredContent: Record<string, unknown>;
  } {
    const obj = Array.isArray(data) ? { items: data } : (data as Record<string, unknown>);
    return {
      content: [{ type: "text", text: JSON.stringify(data) }],
      structuredContent: obj,
    };
  }

  private sanitizeProps(props: unknown[]): unknown[] {
    if (!props) return props;
    return props.map((prop) => {
      const p = prop as Record<string, unknown>;
      const cleaned: Record<string, unknown> = {};
      if (p.name !== undefined) cleaned.name = p.name;
      if (p.kind !== undefined) cleaned.kind = p.kind;
      if (p.type !== undefined && p.type !== "any") cleaned.type = p.type;
      if (p.defaultValue !== undefined) cleaned.defaultValue = p.defaultValue;
      if (p.props !== undefined) {
        cleaned.props = this.sanitizeProps(p.props as unknown[]);
      }
      return cleaned;
    });
  }

  private stripIds<T>(data: T): T {
    if (!data) return data;
    if (Array.isArray(data)) {
      return data.map((item) => this.stripIds(item)) as unknown as T;
    }
    if (typeof data !== "object") return data;
    const obj = data as Record<string, unknown>;
    const { id: _, ...rest } = obj;
    for (const key of Object.keys(rest)) {
      rest[key] = this.stripIds(rest[key]);
    }
    return rest as unknown as T;
  }

  private filterFields<T>(data: T, fields?: string[]): T {
    if (!fields || !data) return data;

    if (Array.isArray(data)) {
      return data.map((item) =>
        this.filterFields(item, fields),
      ) as unknown as T;
    }

    if (typeof data !== "object") return data;

    const filtered: Record<string, unknown> = {};
    const obj = data as Record<string, unknown>;
    for (const field of fields) {
      if (field in obj) {
        filtered[field] = obj[field];
      }
    }

    if (Object.keys(filtered).length === 0) return data;

    // The completeness contract must survive field projection.
    for (const field of ["completeness", "partialReason"] as const) {
      if (field in obj && !(field in filtered)) {
        filtered[field] = obj[field];
      }
    }

    return filtered as unknown as T;
  }

  private resolveProjectPath(
    projectPath: string,
    _subProject?: string,
  ): string {
    if (projectPath === "." || projectPath === "/" || !projectPath) {
      const projects = this.projectManager.getOpenProjectPaths();
      if (projects.length > 0) {
        // Fallback to the first project in the map if a generic path is given
        return projects[0];
      }
    }
    return projectPath;
  }

  /**
   * Mirror the completeness contract onto the WebSocket envelope. Tool results
   * keep the fields in `structuredContent`; clients that only read the envelope
   * can use these top-level copies without losing the original payload.
   */
  private withCompleteness<T extends Record<string, unknown>>(
    result: T,
  ): T & { completeness?: "verified" | "partial"; partialReason?: string } {
    const structured = result.structuredContent;
    const source =
      structured && typeof structured === "object"
        ? (structured as Record<string, unknown>)
        : result;
    const completeness = source.completeness;
    const partialReason = source.partialReason;
    const hasCompleteness =
      completeness === "verified" || completeness === "partial";
    if (!hasCompleteness && typeof partialReason !== "string") return result;
    return {
      ...result,
      ...(hasCompleteness ? { completeness } : {}),
      ...(typeof partialReason === "string" ? { partialReason } : {}),
    };
  }

  private sendResponse<K extends BackendMessageType>(
    ws: WebSocket,
    type: string,
    payload: BackendRequestMap[K]["response"],
    requestId?: string,
  ) {
    ws.send(JSON.stringify({ type, payload, requestId }));
  }

  private sendChunkedResponse<K extends BackendMessageType>(
    ws: WebSocket,
    type: string,
    payload: BackendRequestMap[K]["response"],
    requestId?: string,
  ) {
    const data = JSON.stringify(payload);
    const CHUNK_SIZE = 1024 * 1024; // 1MB chunks

    if (data.length <= CHUNK_SIZE) {
      this.sendResponse(ws, type, payload, requestId);
      return;
    }

    const totalChunks = Math.ceil(data.length / CHUNK_SIZE);
    for (let i = 0; i < totalChunks; i++) {
      const chunk = data.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      ws.send(
        JSON.stringify({
          type: "chunked_response",
          payload: {
            chunk,
            index: i,
            total: totalChunks,
            originalType: type,
          },
          requestId,
        }),
      );
    }
  }

  private sendError(ws: WebSocket, message: string, requestId?: string) {
    ws.send(JSON.stringify({ type: "error", payload: { message }, requestId }));
  }

  public startWebSocketServer() {
    try {
      this.wss = new WebSocketServer({
        port: this.port,
        maxPayload: 100 * 1024 * 1024, // 100MB
        perMessageDeflate: true,
      });

      this.wss.on("error", (error) => {
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        console.error(`WebSocket server error: ${errorMessage}`);
        const err = error as { code?: string };
        if (err.code === "EADDRINUSE") {
          console.error(
            `Port ${this.port} is already in use. This instance will proceed without a WebSocket server.`,
          );
          this.wss = null;
        }
      });

      console.error(`React Map backend started on ws://127.0.0.1:${this.port}`);

      this.wss.on("connection", (ws) => {
        this.uiConnections++;
        console.error(
          `UI connected via WebSocket (Active: ${this.uiConnections})`,
        );
        this.checkExitCondition();

        ws.on("close", () => {
          this.uiConnections--;
          console.error(`UI disconnected (Active: ${this.uiConnections})`);
          this.checkExitCondition();
        });

        ws.on("message", async (message) => {
          let currentRequestId: string | undefined;
          try {
            const data = JSON.parse(message.toString()) as WsMessage;
            currentRequestId = data.requestId;

            console.error(
              `Received WebSocket message: ${data.type} (Request: ${data.requestId || "none"})`,
            );

            switch (data.type) {
              case "open_project": {
                const { projectPath, subProject, subProjects } = data.payload;
                const project = await this.projectManager.openProject(
                  projectPath,
                  subProject,
                  subProjects,
                );
                this.sendResponse(
                  ws,
                  "project_opened",
                  { sqlitePath: project.sqlitePath },
                  data.requestId,
                );
                break;
              }
              case "check_project_status": {
                const { projectPath } = data.payload;
                const status =
                  await this.projectManager.checkProjectStatus(projectPath);
                this.sendResponse(ws, "project_status", status, data.requestId);
                break;
              }
              case "deepen_all": {
                const { projectPath, subProject } = data.payload;
                const result = await runWithDeepenProgress(
                  {
                    report: (event) =>
                      this.sendResponse(
                        ws,
                        "deepen_progress",
                        {
                          filesDone: event.filesDone,
                          filesTotal: event.filesTotal,
                          message: event.message,
                        } as BackendToolResult,
                        data.requestId,
                      ),
                  },
                  () => this.projectManager.deepenAll(projectPath, subProject),
                );
                this.sendResponse(
                  ws,
                  "deepen_all_result",
                  result,
                  data.requestId,
                );
                break;
              }
              case "save_project_config": {
                const { projectPath, config } = data.payload;
                const success = await this.projectManager.saveProjectConfig(
                  projectPath,
                  config,
                );
                this.sendResponse(
                  ws,
                  "config_saved",
                  { success },
                  data.requestId,
                );
                break;
              }
              case "get_project_icon": {
                const { projectPath } = data.payload;
                const icon =
                  await this.projectManager.getProjectIcon(projectPath);
                this.sendResponse(ws, "project_icon", { icon }, data.requestId);
                break;
              }
              case "git_status": {
                const { projectPath } = data.payload;
                const status = await this.projectManager.gitStatus(projectPath);
                this.sendResponse(
                  ws,
                  "git_status_data",
                  status,
                  data.requestId,
                );
                break;
              }
              case "git_log": {
                const { projectPath, options } = data.payload;
                const log = await this.projectManager.gitLog(
                  projectPath,
                  options,
                );
                this.sendResponse(ws, "git_log_data", log, data.requestId);
                break;
              }
              case "git_diff": {
                const { projectPath, options } = data.payload;
                const diff = await this.projectManager.gitDiff(
                  projectPath,
                  options,
                );
                this.sendResponse(ws, "git_diff_data", diff, data.requestId);
                break;
              }
              case "git_analyze_commit": {
                const { projectPath, commitHash, subProject } = data.payload;
                const snapshot = await this.projectManager.gitAnalyzeCommit(
                  projectPath,
                  commitHash,
                  subProject,
                );
                this.sendResponse(
                  ws,
                  "git_analyze_commit",
                  snapshot,
                  data.requestId,
                );
                break;
              }
              case "get_node_detail": {
                const { projectPath, nodeId } = data.payload;
                const detail = await this.projectManager.getNodeDetail(
                  projectPath,
                  nodeId,
                );
                this.sendResponse(
                  ws,
                  "node_detail",
                  detail ? this.withCompleteness(detail) : detail,
                  data.requestId,
                );
                break;
              }
              case "call_tool": {
                const { name, arguments: args } = data.payload;
                const result = await this.handleCallTool({
                  name: name as keyof ToolArgsMap,
                  args: args as unknown as ToolArgsMap[keyof ToolArgsMap],
                } as ToolCall);
                const payload = this.withCompleteness(
                  result as Record<string, unknown>,
                );
                this.sendChunkedResponse<"call_tool">(
                  ws,
                  "tool_result",
                  payload,
                  data.requestId,
                );
                break;
              }
              case "chunked_response": {
                // Server receiving a chunked response from client is not supported
                break;
              }
              default: {
                const unknownData = data as unknown as {
                  type: string;
                  requestId?: string;
                };
                this.sendError(
                  ws,
                  `Unknown message type: ${unknownData.type}`,
                  unknownData.requestId,
                );
                break;
              }
            }
          } catch (e: unknown) {
            const errorMessage =
              e instanceof Error ? e.message : "Unknown error";
            console.error("Error handling WebSocket message", e);
            this.sendError(ws, errorMessage, currentRequestId);
          }
        });
      });
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      console.error(`Failed to start WebSocket server: ${errorMessage}`);
    }
  }

  public async startMcpServer(transport: StdioServerTransport) {
    this.mcpConnected = true;

    transport.onclose = () => {
      console.error("MCP stdio connection closed.");
      this.mcpConnected = false;
      this.checkExitCondition();
    };

    await this.mcpServer.connect(transport);
    console.error(
      `React Map MCP server running on stdio and ws://127.0.0.1:${this.port}`,
    );

    // Initial check after 10s to see if anyone connected
    setTimeout(() => this.checkExitCondition(), 10000);
  }

  private checkExitCondition() {
    if (process.env.NODE_ENV === "development") {
      return;
    }

    if (this.uiConnections === 0 && !this.mcpConnected) {
      if (!this.exitTimeout) {
        console.error(
          "No active connections (UI or MCP). Starting 10s exit countdown...",
        );
        this.exitTimeout = setTimeout(async () => {
          if (this.uiConnections === 0 && !this.mcpConnected) {
            console.error("No active connections for 10s. Self-terminating...");
            await this.projectManager.closeAll();
            process.exit(0);
          } else {
            this.exitTimeout = null;
          }
        }, 10000);
      }
    } else if (this.exitTimeout) {
      console.error("Connection restored. Cancelling exit countdown.");
      clearTimeout(this.exitTimeout);
      this.exitTimeout = null;
    }
  }

  public async stop() {
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
    }
    await this.mcpServer.close();
  }
}
