import { get_encoding } from "tiktoken";
import type { BenchmarkStep, LlmClient, McpRunner } from "../runner.js";
import { normalizePath } from "./extract.js";
import {
  buildSystemPrompt,
  resolveDeclaredSubProjects,
  sanitizeToolArgs,
} from "./steering.js";
import type { AgentArm, ExtractorKind } from "./types.js";

const encoding = get_encoding("cl100k_base");
const MAX_TOOL_CHARS = 120_000;

const GREP_TOOLS = new Set([
  "list_directory",
  "read_file",
  "grep_search",
  "run_shell_command",
]);

function countTokens(text: string | undefined): number {
  return text ? encoding.encode(text).length : 0;
}

export interface AgentRunResult {
  arm: AgentArm;
  predicted: string[];
  /** Local tiktoken estimate; each message counted once (trajectory-unique). */
  totalTokens: number;
  /**
   * Summed provider usage across turns (prompt includes re-sent history,
   * so this is true consumption), present only when every turn reported
   * usage. Absent when any turn's response carried no usage block.
   */
  apiPromptTokens?: number;
  apiCompletionTokens?: number;
  apiTotalTokens?: number;
  toolCalls: number;
  iterations: number;
  /** LLM turns actually taken (== iterations on every return path today). */
  turns: number;
  /** Local tiktoken size of the tool schema sent on EVERY turn. */
  schemaTokensPerTurn: number;
  /** Sum of local tiktoken sizes of tool results (each counted once). */
  toolResultTokens: number;
  finishReason:
    | "answer"
    | "empty-answer"
    | "max-iterations"
    | "tool-budget"
    | "error";
  error?: string;
}

/** Which arms receive strategy steering. Default "nexiq" (legacy asymmetric). */
export type SteerMode = "nexiq" | "both" | "off";

export interface AgentTraceEvent {
  arm: AgentArm;
  iteration: number;
  content: string;
  toolCalls: { name: string; args: Record<string, unknown> }[];
  results: { name: string; chars: number; preview: string }[];
  stepTokens: number;
}

function normalizeEntry(
  value: string,
  extractor: ExtractorKind,
  rootAbs: string,
): string {
  const trimmed = value.trim();
  if (extractor === "traceChain") {
    const at = trimmed.indexOf("@");
    if (at === -1) return trimmed;
    const component = trimmed.slice(0, at).trim();
    const rest = trimmed.slice(at + 1);
    const file = rest.split(":")[0] ?? rest;
    return `${component}@${normalizePath(file, rootAbs)}`;
  }
  const withoutSymbol = trimmed.includes("#")
    ? trimmed.slice(0, trimmed.indexOf("#"))
    : trimmed;
  return normalizePath(withoutSymbol, rootAbs);
}

export function parseAnswer(
  content: string | undefined,
  extractor: ExtractorKind,
  rootAbs: string,
): string[] {
  if (!content) return [];

  const patterns = [
    /"answer"\s*:\s*(\[[\s\S]*?\])/,
    /```(?:json)?\s*(\[[\s\S]*?\])\s*```/,
  ];

  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (!match?.[1]) continue;
    try {
      const parsed = JSON.parse(match[1]) as unknown;
      if (!Array.isArray(parsed)) continue;
      return parsed
        .map((value) =>
          normalizeEntry(String(value), extractor, rootAbs),
        )
        .filter((value) => value.length > 0);
    } catch {
      // try the next pattern
    }
  }

  // Last resort: allow a bare JSON array as the whole reply.
  const trimmed = content.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .map((value) => normalizeEntry(String(value), extractor, rootAbs))
          .filter((value) => value.length > 0);
      }
    } catch {
      // ignore
    }
  }

  return [];
}

export async function runAgent(options: {
  arm: AgentArm;
  prompt: string;
  projectRoot: string;
  extractor: ExtractorKind;
  client: LlmClient;
  mcp: McpRunner;
  maxIterations?: number;
  /** Hard cap on executed tool calls; run ends as "tool-budget" when hit. */
  maxToolCalls?: number;
  trace?: boolean;
  /** @deprecated legacy boolean: false -> "off", true -> "nexiq". */
  steer?: boolean;
  steerMode?: SteerMode;
  onStep?: (event: AgentTraceEvent) => void;
}): Promise<AgentRunResult> {
  const steerMode: SteerMode =
    options.steerMode ?? (options.steer === false ? "off" : "nexiq");
  const tools = await options.mcp.listTools();
  const allowedTools =
    options.arm === "nexiq"
      ? tools
      : tools.filter((tool) => GREP_TOOLS.has(tool.name));
  const schemaTokensPerTurn = countTokens(JSON.stringify(allowedTools));

  const declaredSubProjects = resolveDeclaredSubProjects(options.projectRoot);
  const system: BenchmarkStep = {
    role: "system",
    content: buildSystemPrompt({
      projectRoot: options.projectRoot,
      extractor: options.extractor,
      steer:
        steerMode === "both" ||
        (steerMode === "nexiq" && options.arm === "nexiq"),
      grepSteer: steerMode === "both" && options.arm === "grep",
      declaredSubProjects,
    }),
    tokens: 0,
  };
  system.tokens = countTokens(system.content);

  const user: BenchmarkStep = {
    role: "user",
    content: options.prompt,
    tokens: countTokens(options.prompt),
  };

  const steps: BenchmarkStep[] = [system, user];
  let totalTokens = system.tokens + user.tokens;
  let toolCalls = 0;
  let toolResultTokens = 0;
  const maxToolCalls = options.maxToolCalls;
  let apiPromptTokens = 0;
  let apiCompletionTokens = 0;
  let apiTotalTokens = 0;
  let missingUsageTurns = 0;
  const apiUsageFields = (): Pick<
    AgentRunResult,
    "apiPromptTokens" | "apiCompletionTokens" | "apiTotalTokens"
  > =>
    missingUsageTurns === 0
      ? { apiPromptTokens, apiCompletionTokens, apiTotalTokens }
      : {};
  const maxIterations = options.maxIterations ?? 12;

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (options.trace) {
      console.log(`[phase:${options.arm}] it=${iteration} chat start`);
    }
    const response = await options.client.chat(steps, allowedTools);
    if (options.trace) {
      console.log(
        `[phase:${options.arm}] it=${iteration} chat done content=${(response.content ?? "").length} calls=${response.toolCalls?.length ?? 0}`,
      );
    }
    if (response.usage) {
      apiPromptTokens += response.usage.promptTokens;
      apiCompletionTokens += response.usage.completionTokens;
      apiTotalTokens += response.usage.totalTokens;
    } else {
      missingUsageTurns += 1;
    }
    const assistant: BenchmarkStep = {
      role: "assistant",
      content: response.content,
      toolCalls: response.toolCalls,
      tokens:
        countTokens(response.content) +
        (response.toolCalls ? countTokens(JSON.stringify(response.toolCalls)) : 0),
    };
    steps.push(assistant);
    totalTokens += assistant.tokens;

    const traceCalls: AgentTraceEvent["toolCalls"] = [];
    const traceResults: AgentTraceEvent["results"] = [];
    let stepTokens = assistant.tokens;

    if (!response.toolCalls || response.toolCalls.length === 0) {
      options.onStep?.({
        arm: options.arm,
        iteration,
        content: response.content ?? "",
        toolCalls: traceCalls,
        results: traceResults,
        stepTokens,
      });
      const predicted = parseAnswer(
        response.content,
        options.extractor,
        options.projectRoot,
      );
      return {
        arm: options.arm,
        predicted,
        totalTokens,
        ...apiUsageFields(),
        toolCalls,
        iterations: iteration,
        turns: iteration,
        schemaTokensPerTurn,
        toolResultTokens,
        finishReason: predicted.length > 0 ? "answer" : "empty-answer",
      };
    }

    for (const call of response.toolCalls) {
      if (maxToolCalls !== undefined && toolCalls >= maxToolCalls) {
        options.onStep?.({
          arm: options.arm,
          iteration,
          content: response.content ?? "",
          toolCalls: traceCalls,
          results: traceResults,
          stepTokens,
        });
        const predicted = parseAnswer(
          response.content,
          options.extractor,
          options.projectRoot,
        );
        return {
          arm: options.arm,
          predicted,
          totalTokens,
          ...apiUsageFields(),
          toolCalls,
          iterations: iteration,
          turns: iteration,
          schemaTokensPerTurn,
          toolResultTokens,
          finishReason: "tool-budget",
        };
      }
      toolCalls += 1;
      const args = sanitizeToolArgs(
        { ...(call.arguments as Record<string, unknown>) },
        declaredSubProjects,
      );
      // Every nexiq MCP tool is project-scoped; force the canonical root so a
      // hallucinated projectPath can never trigger an analysis of a wrong
      // directory (observed: the model sent "/Users" on the large corpus).
      args.projectPath = options.projectRoot;
      traceCalls.push({ name: call.name, args });

      let content: string;
      if (options.trace) {
        console.log(`[phase:${options.arm}] it=${iteration} call ${call.name}`);
      }
      try {
        const result = await options.mcp.callTool(call.name, args);
        content = JSON.stringify(result);
      } catch (error) {
        content = JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (content.length > MAX_TOOL_CHARS) {
        content = `${content.slice(0, MAX_TOOL_CHARS)}\n... [truncated]`;
      }
      traceResults.push({
        name: call.name,
        chars: content.length,
        preview: content.slice(0, 240).replace(/\s+/g, " "),
      });

      const toolMessage: BenchmarkStep = {
        role: "tool",
        content,
        toolCallId: call.id,
        toolName: call.name,
        tokens: countTokens(content),
      };
      steps.push(toolMessage);
      totalTokens += toolMessage.tokens;
      toolResultTokens += toolMessage.tokens;
      stepTokens += toolMessage.tokens;
    }

    options.onStep?.({
      arm: options.arm,
      iteration,
      content: response.content ?? "",
      toolCalls: traceCalls,
      results: traceResults,
      stepTokens,
    });
  }

  return {
    arm: options.arm,
    predicted: [],
    totalTokens,
    ...apiUsageFields(),
    toolCalls,
    iterations: maxIterations,
    turns: maxIterations,
    schemaTokensPerTurn,
    toolResultTokens,
    finishReason: "max-iterations",
  };
}
