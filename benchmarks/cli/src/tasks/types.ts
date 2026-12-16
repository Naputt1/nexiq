export type TaskArm = "nexiq" | "grep";

/** A file taken verbatim from a later commit, overlaid after the agent ran. */
export interface VerifyOverlay {
  /** Path relative to the corpus root. */
  path: string;
  /** Commit in the source repo whose version of the file is overlaid. */
  fromCommit: string;
}

export interface TaskDef {
  id: string;
  title: string;
  /** Checkout (usually a git worktree) the seed copy is created from. */
  sourceDir: string;
  /** Commit the agent starts from (the fix's parent, i.e. bug present). */
  seedCommit: string;
  /** Symptom-only user prompt, as a developer would report it. */
  prompt: string;
  /** Hidden verification files, overlaid only after the agent finishes. */
  overlays: VerifyOverlay[];
  /** argv run from the copy root (or verifyCwd) to judge the outcome. */
  verifyCommand: string[];
  verifyCwd?: string;
  verifyEnv?: Record<string, string>;
  verifyTimeoutMs: number;
  maxIterations: number;
  /**
   * When set, analysis is scoped to this subtree via the subProject arg
   * (warm-up + forced agent args), instead of scanning the whole monorepo
   * (which can OOM the analyser workers). Cache lands in <entry>/.nexiq.
   */
  analysisEntry?: string;
  /**
   * Extension package names (e.g. "@nexiq/store-extension") to enable in
   * the copy: written to <analysisEntry>/nexiq.config.json and committed
   * as the copy's effective seed so trial resets preserve it.
   */
  extensions?: string[];
}

export interface TaskRunRecord {
  taskId: string;
  arm: TaskArm;
  trial: number;
  verified: boolean;
  finishReason: "done" | "max-iterations" | "repeated-call" | "error";
  error?: string;
  wallMs: number;
  /** Local tiktoken estimate; each message counted once. */
  localTokens: number;
  /** Summed provider usage; absent when any turn reported none. */
  apiPromptTokens?: number;
  apiCompletionTokens?: number;
  apiTotalTokens?: number;
  toolCalls: number;
  /** LLM turns taken. */
  turns: number;
  /** Local tiktoken size of the tool schema sent on EVERY turn. */
  schemaTokensPerTurn: number;
  /** Sum of local tiktoken sizes of tool results (each counted once). */
  toolResultTokens: number;
  /** Files the agent left changed vs the seed (before verify overlay). */
  changedFiles: string[];
  verifyExitCode: number | null;
  verifyOutputTail: string;
  finalText: string;
}

export interface TaskArmAggregate {
  taskId: string;
  arm: TaskArm;
  trials: number;
  verified: number;
  meanApiTotalTokens: number | null;
  meanLocalTokens: number;
  meanToolCalls: number;
  meanTurns: number;
}

export interface TaskSavings {
  taskId: string;
  /** Percent vs grep; negative means nexiq used MORE. Null when unmeasured. */
  apiPct: number | null;
  localPct: number | null;
  callsPct: number | null;
}
