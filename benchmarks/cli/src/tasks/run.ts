import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OpenCodeGoClient, TEST_MODEL_DISPLAY } from "../correctness/opencode-go-client.js";
import {
  buildAnalysisCache,
  cleanupTaskCopy,
  prepareTaskCopy,
  resetTaskCopy,
  resolveOverlays,
  runTaskTrial,
  runVerify,
} from "./runner.js";
import { TASKS } from "./tasks.js";
import type {
  TaskArm,
  TaskArmAggregate,
  TaskRunRecord,
  TaskSavings,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SERVER_PATH = path.resolve(REPO_ROOT, "packages/server/dist/index.js");

export interface TaskCliOptions {
  taskIds: string[];
  trials: number;
  arms: TaskArm[];
  verifyOnly: boolean;
  checkPrep: boolean;
  keep: boolean;
}

export function parseArgs(argv: string[]): TaskCliOptions {
  const options: TaskCliOptions = {
    taskIds: TASKS.map((t) => t.id),
    trials: 3,
    arms: ["nexiq", "grep"],
    verifyOnly: false,
    checkPrep: false,
    keep: false,
  };
  for (const arg of argv) {
    if (arg === "--verify-only") {
      options.verifyOnly = true;
    } else if (arg === "--check-prep") {
      options.checkPrep = true;
    } else if (arg === "--keep") {
      options.keep = true;
    } else if (arg.startsWith("--task=")) {
      const value = arg.slice("--task=".length);
      options.taskIds =
        value === "all" ? TASKS.map((t) => t.id) : [value];
      for (const id of options.taskIds) {
        if (!TASKS.some((t) => t.id === id)) {
          throw new Error(
            `Unknown task "${id}". Known: ${TASKS.map((t) => t.id).join(", ")}, all`,
          );
        }
      }
    } else if (arg.startsWith("--trials=")) {
      const value = Number(arg.slice("--trials=".length));
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--trials must be a positive integer");
      }
      options.trials = value;
    } else if (arg.startsWith("--arm=")) {
      const value = arg.slice("--arm=".length);
      if (value === "both") options.arms = ["nexiq", "grep"];
      else if (value === "nexiq" || value === "grep") options.arms = [value];
      else throw new Error("--arm must be both, nexiq, or grep");
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return options;
}

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function aggregate(records: TaskRunRecord[]): {
  aggregates: TaskArmAggregate[];
  savings: TaskSavings[];
} {
  const aggregates: TaskArmAggregate[] = [];
  const savings: TaskSavings[] = [];
  for (const task of TASKS) {
    const byArm = new Map<TaskArm, TaskArmAggregate>();
    for (const arm of ["nexiq", "grep"] as TaskArm[]) {
      const runs = records.filter(
        (r) => r.taskId === task.id && r.arm === arm,
      );
      if (runs.length === 0) continue;
      const apiValues = runs
        .map((r) => r.apiTotalTokens)
        .filter((v): v is number => v !== undefined);
      const agg: TaskArmAggregate = {
        taskId: task.id,
        arm,
        trials: runs.length,
        verified: runs.filter((r) => r.verified).length,
        meanApiTotalTokens:
          apiValues.length > 0 ? Math.round(mean(apiValues)) : null,
        meanLocalTokens: Math.round(mean(runs.map((r) => r.localTokens))),
        meanToolCalls: Math.round(mean(runs.map((r) => r.toolCalls))),
        meanTurns: Math.round(mean(runs.map((r) => r.turns))),
      };
      byArm.set(arm, agg);
      aggregates.push(agg);
    }
    const pct = (
      nexiq: number | null | undefined,
      grep: number | null | undefined,
    ): number | null =>
      nexiq == null || grep == null || grep === 0
        ? null
        : Math.round(((grep - nexiq) / grep) * 1000) / 10;
    const nexiq = byArm.get("nexiq");
    const grep = byArm.get("grep");
    if (nexiq && grep) {
      savings.push({
        taskId: task.id,
        apiPct: pct(nexiq.meanApiTotalTokens, grep.meanApiTotalTokens),
        localPct: pct(nexiq.meanLocalTokens, grep.meanLocalTokens),
        callsPct: pct(nexiq.meanToolCalls, grep.meanToolCalls),
      });
    }
  }
  return { aggregates, savings };
}

function fmtPct(value: number | null): string {
  return value === null ? "n/a" : `${value}%`;
}

async function main(): Promise<void> {
  if (process.env.NEXIQ_TASKS_PIDFILE) {
    fs.writeFileSync(process.env.NEXIQ_TASKS_PIDFILE, String(process.pid));
  }
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(SERVER_PATH) && !options.verifyOnly) {
    throw new Error(
      `Server dist not found at ${SERVER_PATH}. Build it first (pnpm --filter @nexiq/server build).`,
    );
  }
  const client = options.verifyOnly
    ? null
    : new OpenCodeGoClient("nexiq-tasks");
  const records: TaskRunRecord[] = [];
  const resultsDir = path.join(__dirname, "results");
  fs.mkdirSync(resultsDir, { recursive: true });
  const resultsFile = path.join(
    resultsDir,
    `tasks_${new Date().toISOString().replace(/:/g, "-")}.json`,
  );
  // Flush after every trial so a killed run still leaves its records behind.
  const writeSnapshot = (): void => {
    const { aggregates, savings } = aggregate(records);
    fs.writeFileSync(
      resultsFile,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          testModel: TEST_MODEL_DISPLAY,
          toolProfile: process.env.NEXIQ_TOOL_PROFILE ?? "full",
          trials: options.trials,
          records,
          aggregates,
          savings,
        },
        null,
        2,
      ),
    );
  };

  for (const taskId of options.taskIds) {
    const task = TASKS.find((t) => t.id === taskId)!;
    console.log(`\n=== task ${task.id}: ${task.title} ===`);
    const copyDir = prepareTaskCopy(task);
    console.log(`seed copy: ${copyDir} @ ${task.seedCommit.slice(0, 10)}`);
    try {
      const overlays = resolveOverlays(task);
      if (options.checkPrep) {
        await buildAnalysisCache(copyDir, SERVER_PATH, task.analysisEntry);
        console.log(`--check-prep OK for ${task.id}`);
        continue;
      }
      if (options.verifyOnly) {
        const verify = await runVerify(task, copyDir, overlays);
        console.log(
          `--verify-only on unmodified seed: exit=${verify.exitCode} (expect non-zero)`,
        );
        console.log(verify.outputTail.slice(-2000));
        continue;
      }
      console.log("building analysis cache (open_project)…");
      await buildAnalysisCache(copyDir, SERVER_PATH, task.analysisEntry);
      for (const arm of options.arms) {
        for (let trial = 1; trial <= options.trials; trial++) {
          console.log(`\n-- ${task.id} ${arm}#${trial} --`);
          const record = await runTaskTrial({
            task,
            arm,
            trial,
            copyDir,
            overlays,
            client: client!,
            serverPath: SERVER_PATH,
          });
          records.push(record);
          writeSnapshot();
          console.log(
            `[task] ${record.arm}#${record.trial} verified=${record.verified} ` +
              `api=${record.apiTotalTokens ?? "n/a"} local=${record.localTokens} ` +
              `calls=${record.toolCalls} turns=${record.turns} ` +
              `changed=${record.changedFiles.length} finish=${record.finishReason}`,
          );
        }
      }
    } finally {
      if (options.keep) {
        console.log(`kept copy at ${copyDir}`);
      } else {
        resetTaskCopy(task, copyDir);
        cleanupTaskCopy(task, copyDir);
      }
    }
  }

  if (!options.verifyOnly) {
    const { aggregates, savings } = aggregate(records);
    console.log("\n=== summary ===");
    for (const agg of aggregates) {
      console.log(
        `${agg.taskId} ${agg.arm}: verified ${agg.verified}/${agg.trials} ` +
          `api=${agg.meanApiTotalTokens ?? "n/a"} local=${agg.meanLocalTokens} ` +
          `calls=${agg.meanToolCalls} turns=${agg.meanTurns}`,
      );
    }
    for (const s of savings) {
      console.log(
        `${s.taskId} savings vs grep: api=${fmtPct(s.apiPct)} local=${fmtPct(s.localPct)} calls=${fmtPct(s.callsPct)}`,
      );
    }
    writeSnapshot();
    console.log(`\nResults written to ${resultsFile}`);
    // Explicit exit: lingering MCP child pipes can keep the event loop alive
    // after main() returns, hanging the bench until something kills it.
    process.exit(0);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
