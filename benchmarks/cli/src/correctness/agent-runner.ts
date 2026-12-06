import { get_encoding } from "tiktoken";
import type { BenchmarkStep, LlmClient, McpRunner } from "../runner.js";
import { normalizePath } from "./extract.js";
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

function answerShape(extractor: ExtractorKind): string {
  return extractor === "traceChain"
    ? 'an ordered JSON array of "Component@relative/path" strings, starting at the queried component and walking up the render tree'
    : "a JSON array of corpus-relative file paths";
}

// Graph-first steering (nexiq arm only): measured -46% tokens at equal accuracy
// on renderer queries when the agent queries the pre-built semantic graph before
// falling back to grep. Gate it behind --no-steer so the effect can be A/B tested.
const GRAPH_STEERING = `

TOOL STRATEGY — GRAPH FIRST:
You have structured query tools over a pre-built React semantic graph. For questions about where a component is rendered, what renders it, where a prop comes from, what uses a symbol, or change impact: FIRST call the graph tools — get_component_hierarchy {componentName, depth} for renderer questions; trace_data_flow {componentName, fieldPath, maxDepth:5} for prop-origin questions; get_symbol_info {query, usages:true} for usage/impact questions; get_field_accesses {query, fieldPath} for prop access sites. For change-impact questions, call get_change_impact {projectPath, symbol or symbolId, maxDepth?} and read affected symbols with their distance/via; its completeness is always "partial", so treat the result as a starting set and grep for consumers it may have missed. For dead-export questions, call find_unused_exports {projectPath, includeTypes?, limit?, exclude?}: it returns candidate exports with confidence high/medium/low and is never a verdict, so confirm candidates with grep_search before reporting or deleting them. These return compact, precise answers; prefer them over grep_search/read_file.

Fall back to grep_search/read_file/run_shell_command when a graph tool returns empty, an error, or an answer that looks incomplete for the question — then combine both. Do not re-verify a graph answer that already fully answers the question.`;

function systemPrompt(
  projectRoot: string,
  extractor: ExtractorKind,
  steer: boolean,
): string {
  return `You are a codebase-comprehension agent answering a structural question about a React project.

The project is open at: ${projectRoot}
Pass this exact path as the 'projectPath' argument to every tool call.${steer ? GRAPH_STEERING : ""}

When you have the answer, reply with ONLY a JSON object of the form {"answer": [...]} where "answer" is ${answerShape(extractor)}.
Return paths relative to the project root, without a leading "./". Do not add prose after the JSON. If nothing matches, return {"answer": []} as soon as the first tool or grep pass shows there is nothing to find — do not keep searching to fill a quota.`;
}

export interface AgentRunResult {
  arm: AgentArm;
  predicted: string[];
  totalTokens: number;
  toolCalls: number;
  iterations: number;
  finishReason: "answer" | "empty-answer" | "max-iterations" | "error";
  error?: string;
}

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
  trace?: boolean;
  steer?: boolean;
  onStep?: (event: AgentTraceEvent) => void;
}): Promise<AgentRunResult> {
  const steer = options.steer ?? true;
  const tools = await options.mcp.listTools();
  const allowedTools =
    options.arm === "nexiq"
      ? tools
      : tools.filter((tool) => GREP_TOOLS.has(tool.name));

  const system: BenchmarkStep = {
    role: "system",
    content: systemPrompt(
      options.projectRoot,
      options.extractor,
      steer && options.arm === "nexiq",
    ),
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
        toolCalls,
        iterations: iteration,
        finishReason: predicted.length > 0 ? "answer" : "empty-answer",
      };
    }

    for (const call of response.toolCalls) {
      toolCalls += 1;
      const args = { ...(call.arguments as Record<string, unknown>) };
      if (
        call.name.startsWith("get_") ||
        call.name.startsWith("list_") ||
        call.name === "read_file" ||
        call.name === "grep_search"
      ) {
        args.projectPath = options.projectRoot;
      }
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
    toolCalls,
    iterations: maxIterations,
    finishReason: "max-iterations",
  };
}
