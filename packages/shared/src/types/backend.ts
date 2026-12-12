import type {
  ProjectStatus,
  GitStatus,
  GitCommit,
  GitFileDiff,
  NexiqConfig,
} from "./index.js";

export type Completeness = "verified" | "partial";

/** Completeness contract carried by graph query results. */
export interface CompletenessFields {
  completeness?: Completeness;
  partialReason?: string;
}

/**
 * Result of an MCP tool call. The completeness contract travels in
 * `structuredContent` (and is mirrored onto the WebSocket envelope so clients
 * can read it without decoding the tool payload).
 */
export interface BackendToolResult extends CompletenessFields {
  content?: unknown;
  structuredContent?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface BackendNodeDetail extends CompletenessFields {
  [key: string]: unknown;
}

/** Outcome of a `deepen_all` backend request (UI "Deepen all" action). */
export interface DeepenAllResponse {
  filesDeepened: number;
  filesFailed: number;
  /** True when the run stopped early (cancelled) instead of finishing. */
  aborted?: boolean;
  analysisTier: "index" | "full";
  indexFiles: number;
  totalFiles: number;
  /** Cumulative on-demand deepen count (persisted telemetry + session). */
  deepenedFiles: number;
}

export interface BackendRequestMap {
  check_project_status: {
    payload: { projectPath: string };
    response: ProjectStatus;
  };
  save_project_config: {
    payload: { projectPath: string; config: NexiqConfig };
    response: { success: boolean };
  };
  get_project_icon: {
    payload: { projectPath: string };
    response: { icon: string } | null;
  };
  git_status: {
    payload: { projectPath: string };
    response: GitStatus;
  };
  git_log: {
    payload: {
      projectPath: string;
      options: number | { limit?: number; path?: string };
    };
    response: GitCommit[];
  };
  git_diff: {
    payload: {
      projectPath: string;
      options: {
        file?: string;
        commit?: string;
        baseCommit?: string;
        staged?: boolean;
      };
    };
    response: GitFileDiff[];
  };
  git_analyze_commit: {
    payload: { projectPath: string; commitHash: string; subProject?: string };
    response: { sqlitePath: string };
  };
  open_project: {
    payload: {
      projectPath: string;
      subProject?: string;
      subProjects?: string[];
    };
    response: { sqlitePath: string };
  };
  deepen_all: {
    payload: { projectPath: string; subProject?: string };
    response: DeepenAllResponse;
  };
  call_tool: {
    payload: { name: string; arguments: Record<string, unknown> };
    response: BackendToolResult;
  };
  chunked_response: {
    payload: {
      chunk: string;
      index: number;
      total: number;
      originalType: string;
    };
    response: void;
  };
  get_node_detail: {
    payload: { projectPath: string; nodeId: string };
    response: BackendNodeDetail | null;
  };
}

export type BackendMessageType = keyof BackendRequestMap;
