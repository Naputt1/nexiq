import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { McpRunner } from "../runner.js";
import { runAgent, type SteerMode } from "./agent-runner.js";
import {
  OPENCODE_GO_BASE_URL,
  OpenCodeGoClient,
  TEST_MODEL,
} from "./opencode-go-client.js";
import {
  aggregate,
  evaluateAgentAdvantageGate,
  runScorerSelftest,
  tokenSavings,
  toScoredResult,
} from "./scorer.js";
import { runToolLayer } from "./tool-runner.js";
import { TruthFileSchema } from "./types.js";
import type {
  AgentArm,
  AggregateScore,
  GateResult,
  Query,
  ScoredResult,
  TruthFile,
} from "./types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const DEFAULT_TRUTH = path.join(HERE, "truth/queries.json");
const RESULTS_DIR = path.join(HERE, "results");
const SERVER_PATH = path.resolve(REPO_ROOT, "packages/server/dist/index.js");
const RUN_ID = Date.now().toString(36);

function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

type Layer = "tool" | "agent" | "all";

interface CliOptions {
  selftest: boolean;
  layer: Layer;
  truth?: string;
  queries: string[];
  maxIterations: number;
  maxToolCalls?: number;
  trials: number;
  trace: boolean;
  steerMode: SteerMode;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    selftest: false,
    layer: "all",
    queries: [],
    maxIterations: 12,
    trials: 1,
    trace: false,
    steerMode: "nexiq",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const [flag, inline] = arg.split("=", 2);
    const value = (): string => {
      if (inline !== undefined) return inline;
      index += 1;
      return argv[index] ?? "";
    };

    switch (flag) {
      case "--selftest":
        options.selftest = true;
        break;
      case "--layer": {
        const layer = value();
        if (layer !== "tool" && layer !== "agent" && layer !== "all") {
          throw new Error(`Invalid --layer "${layer}". Use tool|agent|all.`);
        }
        options.layer = layer;
        break;
      }
      case "--truth":
        options.truth = value();
        break;
      case "--query":
        options.queries.push(
          ...value()
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean),
        );
        break;
      case "--max-iterations":
        options.maxIterations = Number(value());
        break;
      case "--max-tool-calls":
        options.maxToolCalls = Number(value());
        break;
      case "--trials":
        options.trials = Number(value());
        break;
      case "--trace":
        options.trace = true;
        break;
      case "--steer": {
        const mode = value();
        if (mode !== "nexiq" && mode !== "both" && mode !== "off") {
          throw new Error(
            `Invalid --steer "${mode}". Use nexiq|both|off.`,
          );
        }
        options.steerMode = mode;
        break;
      }
      case "--no-steer":
        options.steerMode = "off";
        break;
      default:
        if (flag.startsWith("--")) {
          throw new Error(`Unknown flag: ${flag}`);
        }
    }
  }

  return options;
}

function loadTruth(truthPath: string): TruthFile {
  if (!fs.existsSync(truthPath)) {
    throw new Error(`Truth file not found: ${truthPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(truthPath, "utf8")) as unknown;
  return TruthFileSchema.parse(raw);
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width);
}

function printResults(label: string, results: ScoredResult[]): void {
  console.log(`\n${label}`);
  console.log(
    `${pad("query", 14)} ${pad("tag", 10)} ${pad("pred", 5)} ${pad("truth", 5)} ${pad("P", 5)} ${pad("R", 5)} ${pad("F1", 5)} silent`,
  );
  for (const result of results) {
    const id = result.trial ? `${result.queryId}#${result.trial}` : result.queryId;
    console.log(
      `${pad(id, 14)} ${pad(result.tag, 10)} ${pad(String(result.predicted.length), 5)} ${pad(String(result.truth.length), 5)} ${pad(result.precision.toFixed(2), 5)} ${pad(result.recall.toFixed(2), 5)} ${pad(result.f1.toFixed(2), 5)} ${result.silentMiss}`,
    );
  }
}

function printAggregate(label: string, score: AggregateScore): void {
  console.log(
    `${label}: n=${score.count} macroF1=${score.macroF1.toFixed(2)} hardF1=${score.hardMacroF1.toFixed(2)} P=${score.macroPrecision.toFixed(2)} R=${score.macroRecall.toFixed(2)} silentMiss=${(score.silentMissRate * 100).toFixed(0)}%`,
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (!Number.isInteger(options.trials) || options.trials < 1) {
    throw new Error(
      `Invalid --trials "${options.trials}". Use a positive integer.`,
    );
  }

  if (
    options.maxToolCalls !== undefined &&
    (!Number.isInteger(options.maxToolCalls) || options.maxToolCalls < 1)
  ) {
    throw new Error(
      `Invalid --max-tool-calls "${options.maxToolCalls}". Use a positive integer.`,
    );
  }

  if (options.selftest) {
    runScorerSelftest();
    return;
  }

  const truthPath = path.resolve(options.truth ?? DEFAULT_TRUTH);
  const truth = loadTruth(truthPath);

  const corpusById = new Map(truth.corpora.map((corpus) => [corpus.id, corpus]));
  const pinned = truth.corpora.filter((corpus) => corpus.commit === "PIN_ME");
  if (pinned.length > 0) {
    console.warn(
      `WARNING: unpinned corpora (${pinned.map((corpus) => corpus.id).join(", ")}). Pin a commit before trusting results.`,
    );
  }

  const corpusRoot = (query: Query): string => {
    const corpus = corpusById.get(query.corpus);
    if (!corpus) {
      throw new Error(`Unknown corpus "${query.corpus}" for query ${query.id}`);
    }
    const root = path.resolve(REPO_ROOT, corpus.root);
    if (!fs.existsSync(root)) {
      throw new Error(
        `Corpus path missing: ${root}\nClone the corpus into ${corpus.root} and pin it to ${corpus.commit}.`,
      );
    }
    return root;
  };

  const selected = options.queries.length
    ? truth.queries.filter((query) => options.queries.includes(query.id))
    : truth.queries;

  if (selected.length === 0) {
    throw new Error("No queries selected.");
  }

  const filled = selected.filter((query) => query.truth !== null);
  console.log(
    `Loaded ${selected.length} queries from ${truthPath}; ${filled.length} have ground truth.`,
  );

  if (filled.length === 0) {
    console.log(
      "\nNo hand-verified answers yet. Fill `truth` arrays in the truth file, then rerun.",
    );
    console.log(
      `Unfilled: ${selected.map((query) => query.id).join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }

  if (!fs.existsSync(SERVER_PATH)) {
    throw new Error(
      `Server build missing: ${SERVER_PATH}\nRun: pnpm --filter=@nexiq/server build`,
    );
  }

  const runTool = options.layer === "tool" || options.layer === "all";
  const runAgentLayer = options.layer === "agent" || options.layer === "all";

  const mcp = new McpRunner();
  await mcp.start(SERVER_PATH);

  const toolResults: ScoredResult[] = runTool
    ? await runToolLayer({ queries: filled, corpusRoot, mcp })
    : [];

  const agentResults: Record<AgentArm, ScoredResult[]> = {
    nexiq: [],
    grep: [],
  };

  if (runAgentLayer) {
    for (const query of filled) {
      if (query.truth === null) continue;
      const root = corpusRoot(query);
      for (let trial = 1; trial <= options.trials; trial += 1) {
        for (const arm of ["nexiq", "grep"] as const) {
          const client = new OpenCodeGoClient(
            `ses_nexiq-correctness-${RUN_ID}-${query.id}-${arm}-t${trial}`,
          );
          try {
            const run = await withDeadline(
              runAgent({
                arm,
                prompt: query.prompt,
                projectRoot: root,
                extractor: query.extractor,
                client,
                mcp,
                maxIterations: options.maxIterations,
                maxToolCalls: options.maxToolCalls,
                trace: options.trace,
                steerMode: options.steerMode,
                onStep: options.trace
                  ? (event) => {
                      console.log(
                        `[trace:${event.arm}] it=${event.iteration} tokens=${event.stepTokens} calls=${event.toolCalls.map((call) => call.name).join(",") || "-"}`,
                      );
                      for (const call of event.toolCalls) {
                        const printable = { ...call.args };
                        delete printable.projectPath;
                        console.log(
                          `    -> ${call.name} ${JSON.stringify(printable).slice(0, 240)}`,
                        );
                      }
                      for (const result of event.results) {
                        console.log(
                          `    <- ${result.name} ${result.chars} chars: ${result.preview.slice(0, 180)}`,
                        );
                      }
                      if (event.content) {
                        console.log(
                          `    say: ${event.content.replace(/\s+/g, " ").slice(0, 240)}`,
                        );
                      }
                    }
                  : undefined,
              }),
              10 * 60 * 1000,
              `agent ${query.id} ${arm} trial ${trial}`,
            );
            const scored: ScoredResult = {
              ...toScoredResult(
                query,
                run.predicted,
                query.truth,
                run.finishReason === "answer"
                  ? {}
                  : { error: run.finishReason },
              ),
              trial,
              localTokens: run.totalTokens,
              ...(run.apiTotalTokens !== undefined
                ? {
                    apiPromptTokens: run.apiPromptTokens,
                    apiCompletionTokens: run.apiCompletionTokens,
                    apiTotalTokens: run.apiTotalTokens,
                  }
                : {}),
              toolCalls: run.toolCalls,
              schemaTokensPerTurn: run.schemaTokensPerTurn,
              toolResultTokens: run.toolResultTokens,
              turns: run.turns,
            };
            agentResults[arm].push(scored);
            console.log(
              `[agent:${arm}] ${query.id} trial=${trial}/${options.trials} f1=${scored.f1.toFixed(2)} tokens=${run.totalTokens} apiTokens=${run.apiTotalTokens ?? "n/a"} calls=${run.toolCalls} turns=${run.turns} schema=${run.schemaTokensPerTurn} resultTokens=${run.toolResultTokens} finish=${run.finishReason}`,
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            const scored: ScoredResult = {
              ...toScoredResult(query, [], query.truth, {
                error: message,
              }),
              trial,
            };
            agentResults[arm].push(scored);
            console.error(
              `[agent:${arm}] ${query.id} trial=${trial}/${options.trials} ERROR ${message}`,
            );
          }
        }
      }
    }
  }

  await mcp.stop();

  const toolAggregate = aggregate(toolResults);
  const nexiqAggregate = aggregate(agentResults.nexiq);
  const grepAggregate = aggregate(agentResults.grep);
  const advantage = nexiqAggregate.macroF1 - grepAggregate.macroF1;
  const savings = runAgentLayer
    ? tokenSavings(nexiqAggregate, grepAggregate)
    : null;

  const gates: GateResult[] = [];
  if (runTool) {
    if (toolAggregate.hardCount > 0) {
      gates.push({
        name: "tool hard macro-F1",
        value: toolAggregate.hardMacroF1,
        threshold: truth.passBar.toolMacroF1,
        pass: toolAggregate.hardMacroF1 >= truth.passBar.toolMacroF1,
      });
    }
    gates.push({
      name: "tool silent-miss rate",
      value: toolAggregate.silentMissRate,
      threshold: truth.passBar.silentMissRate,
      pass: toolAggregate.silentMissRate <= truth.passBar.silentMissRate,
    });
  }
  if (runAgentLayer) {
    const agentGate = evaluateAgentAdvantageGate(
      advantage,
      truth.passBar.agentF1Advantage,
      options.trials,
    );
    gates.push({
      name: `agent F1 advantage (nexiq - grep, ${options.trials} trial(s))`,
      value: advantage,
      threshold: truth.passBar.agentF1Advantage,
      pass: agentGate.pass,
      inconclusive: agentGate.inconclusive,
    });
  }

  const failed = gates.filter((gate) => !gate.pass && !gate.inconclusive);
  const verdict =
    failed.length > 0
      ? "STOP"
      : gates.some((gate) => gate.inconclusive)
        ? "INCONCLUSIVE"
        : "CONTINUE";
  const complete =
    runTool && runAgentLayer
      ? true
      : false;

  if (runTool) {
    printResults("TOOL LAYER (deterministic, no LLM)", toolResults);
    printAggregate("tool aggregate", toolAggregate);
  }
  if (runAgentLayer) {
    printResults(`AGENT LAYER — ${TEST_MODEL} — nexiq tools`, agentResults.nexiq);
    printResults(`AGENT LAYER — ${TEST_MODEL} — grep tools`, agentResults.grep);
    printAggregate("agent nexiq", nexiqAggregate);
    printAggregate("agent grep", grepAggregate);
    if (savings) {
      const fmt = (value: number | null): string =>
        value === null ? "n/a" : `${value.toFixed(1)}%`;
      console.log(
        `token savings vs grep: api=${fmt(savings.apiPct)} local=${fmt(savings.localPct)} calls=${fmt(savings.callsPct)}`,
      );
    }
  }

  console.log("\nGATES");
  for (const gate of gates) {
    console.log(
      `  [${gate.inconclusive ? "INCONCLUSIVE" : gate.pass ? "PASS" : "FAIL"}] ${gate.name}: ${gate.value.toFixed(2)} (threshold ${gate.threshold})`,
    );
  }

  console.log(
    `\nVERDICT: ${verdict}${complete ? "" : " (partial run — evaluate both layers before deciding)"}`,
  );

  const timestamp = new Date().toISOString().replace(/:/g, "-");
  const record = {
    timestamp,
    testModel: TEST_MODEL,
    baseUrl: OPENCODE_GO_BASE_URL,
    truthPath,
    serverPath: SERVER_PATH,
    passBar: truth.passBar,
    queries: selected.length,
    filled: filled.length,
    trials: options.trials,
    maxIterations: options.maxIterations,
    maxToolCalls: options.maxToolCalls ?? null,
    steerMode: options.steerMode,
    toolResults,
    agentResults,
    aggregates: {
      tool: runTool ? toolAggregate : null,
      nexiq: runAgentLayer ? nexiqAggregate : null,
      grep: runAgentLayer ? grepAggregate : null,
      advantage: runAgentLayer ? advantage : null,
    },
    tokenSavings: savings,
    gates,
    verdict,
    complete,
  };

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outPath = path.join(RESULTS_DIR, `correctness_${timestamp}.json`);
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2));
  console.log(`\nResults written to ${outPath}`);

  // The MCP child can keep the event loop alive after tool calls; exit explicitly.
  process.exit(failed.length === 0 && complete ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
