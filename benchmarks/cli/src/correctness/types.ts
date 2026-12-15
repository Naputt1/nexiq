import { z } from "zod";

/**
 * Deterministic correctness harness for nexiq.
 *
 * Two layers:
 *  - tool:  calls nexiq MCP tools directly (no LLM), scores against hand-verified truth
 *  - agent: one fixed LLM (DeepSeek V4.1 Flash via OpenCode Go), nexiq-tools vs grep-tools
 *
 * Truth is normalized and file-level by design:
 *  - set queries   -> corpus-relative file paths
 *  - prop-origin   -> ordered "Component@corpus-relative/path" chain, child first
 */

export const ExtractorKindSchema = z.enum([
  "definitionFiles",
  "usageFiles",
  "fieldAccessFiles",
  "renderedByFiles",
  "traceChain",
  "impactFiles",
  "unusedExportFiles",
  "unusedExportFileGroups",
]);
export type ExtractorKind = z.infer<typeof ExtractorKindSchema>;

export const QueryClassSchema = z.enum([
  "renderer-discovery",
  "prop-origin",
  "impact",
  "dead-code",
]);
export type QueryClass = z.infer<typeof QueryClassSchema>;

export const QueryTagSchema = z.enum([
  "direct",
  "re-export",
  "hoc",
  "alias",
  "context",
]);
export type QueryTag = z.infer<typeof QueryTagSchema>;

export const ToolSpecSchema = z.object({
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
});
export type ToolSpec = z.infer<typeof ToolSpecSchema>;

export const QuerySchema = z.object({
  id: z.string().min(1),
  corpus: z.string().min(1),
  class: QueryClassSchema,
  tag: QueryTagSchema,
  prompt: z.string().min(1),
  tool: ToolSpecSchema,
  extractor: ExtractorKindSchema,
  /**
   * Optional scope for the answer set (a corpus-relative file or directory).
   * Used when the tool answers project-wide but the question is scoped; the
   * predicted set is intersected with this prefix before scoring.
   */
  pathPrefix: z.string().optional(),
  /** null means "not hand-verified yet"; the run refuses to score it. */
  truth: z.array(z.string()).nullable(),
  notes: z.string().optional(),
});
export type Query = z.infer<typeof QuerySchema>;

export const CorpusSchema = z.object({
  id: z.string().min(1),
  /** Path relative to the repository root. */
  root: z.string().min(1),
  commit: z.string().min(1),
  description: z.string().optional(),
});
export type Corpus = z.infer<typeof CorpusSchema>;

export const PassBarSchema = z.object({
  toolMacroF1: z.number(),
  silentMissRate: z.number(),
  agentF1Advantage: z.number(),
});
export type PassBar = z.infer<typeof PassBarSchema>;

export const TruthFileSchema = z.object({
  version: z.literal(1),
  passBar: PassBarSchema,
  corpora: z.array(CorpusSchema),
  queries: z.array(QuerySchema),
});
export type TruthFile = z.infer<typeof TruthFileSchema>;

export type AgentArm = "nexiq" | "grep";

export interface SetScore {
  precision: number;
  recall: number;
  f1: number;
  tp: number;
  fp: number;
  fn: number;
}

export interface ChainScore extends SetScore {
  exact: boolean;
  prefixRatio: number;
}

export interface ScoredResult {
  queryId: string;
  class: QueryClass;
  tag: QueryTag;
  /** 1-based trial index when the query is repeated. */
  trial?: number;
  predicted: string[];
  truth: string[];
  precision: number;
  recall: number;
  f1: number;
  /** recall < 1 with no incompleteness signal from the tool/agent. */
  silentMiss: boolean;
  flagged: boolean;
  /** Agent runs only: local tiktoken estimate, each message counted once. */
  localTokens?: number;
  /**
   * Agent runs only: provider usage summed across turns (prompt includes
   * re-sent history). Present only when every turn reported usage.
   */
  apiPromptTokens?: number;
  apiCompletionTokens?: number;
  apiTotalTokens?: number;
  /** Agent runs only: MCP tool calls made during the run. */
  toolCalls?: number;
  /** Agent runs only: local tiktoken size of the tool schema sent per turn. */
  schemaTokensPerTurn?: number;
  /** Agent runs only: sum of local tiktoken sizes of tool results. */
  toolResultTokens?: number;
  /** Agent runs only: LLM turns taken. */
  turns?: number;
}

export interface AggregateScore {
  count: number;
  macroF1: number;
  macroPrecision: number;
  macroRecall: number;
  silentMissRate: number;
  /** Macro-F1 over non-direct queries (re-export / hoc / alias / context). */
  hardMacroF1: number;
  /** Number of non-direct queries the hard macro-F1 was computed over; 0 means the hard gate is not meaningful for the selected subset. */
  hardCount: number;
  /** Agent runs only: mean local-token estimate over runs that recorded one; 0 for tool-layer aggregates. */
  meanLocalTokens: number;
  /** Agent runs only: mean summed API total tokens; null when no run recorded complete API usage. */
  meanApiTotalTokens: number | null;
  /** Agent runs only: total MCP tool calls across runs; 0 for tool-layer aggregates. */
  totalToolCalls: number;
  /** Agent runs only: mean per-turn tool-schema tokens; 0 for tool-layer aggregates. */
  meanSchemaTokensPerTurn: number;
  /** Agent runs only: mean summed tool-result tokens per run; 0 for tool-layer aggregates. */
  meanToolResultTokens: number;
  /** Agent runs only: mean LLM turns per run; 0 for tool-layer aggregates. */
  meanTurns: number;
}

/** Percent token/call savings of the nexiq arm vs grep; null when not computable. */
export interface TokenSavings {
  /** From summed provider usage (true consumption incl. re-sent history). */
  apiPct: number | null;
  /** From the local once-per-message tiktoken estimate. */
  localPct: number | null;
  /** From total MCP tool calls. */
  callsPct: number | null;
}

export interface GateResult {
  name: string;
  value: number;
  threshold: number;
  pass: boolean;
  /** Measurement too noisy to judge (e.g. agent layer with <3 trials):
   * neither pass nor fail — verdict becomes INCONCLUSIVE, not STOP. */
  inconclusive?: boolean;
}
