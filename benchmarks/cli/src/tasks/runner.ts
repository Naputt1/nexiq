import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { get_encoding } from "tiktoken";
import { McpRunner } from "../runner.js";
import type { BenchmarkStep, LlmClient } from "../runner.js";
import {
  resolveDeclaredSubProjects,
  sanitizeToolArgs,
} from "../correctness/steering.js";
import { buildTaskSystemPrompt } from "./steering.js";
import { resolveOverlayContent } from "./tasks.js";
import type { TaskArm, TaskDef, TaskRunRecord } from "./types.js";

const encoding = get_encoding("cl100k_base");
const MAX_TOOL_CHARS = 120_000;

const GREP_TOOLS = new Set([
  "list_directory",
  "read_file",
  "grep_search",
  "run_shell_command",
]);
const EDIT_TOOLS = new Set([
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

function countTokens(text: string | undefined): number {
  return text ? encoding.encode(text).length : 0;
}

function git(sourceDir: string, args: string[]): string {
  return execFileSync("git", ["-C", sourceDir, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** This checkout first, then sibling worktrees of the same repo. */
function worktreeRoots(sourceDir: string): string[] {
  const roots = [sourceDir];
  try {
    const out = git(sourceDir, ["worktree", "list", "--porcelain"]);
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) roots.push(line.slice(9).trim());
    }
  } catch {
    // Not a git checkout or git unavailable; sourceDir alone is tried.
  }
  return roots;
}

/**
 * First resolvable <name> package dir across roots. Existence follows
 * symlinks, so broken bun-store chains are skipped.
 */
function findPackageDir(name: string, roots: string[]): string | undefined {
  for (const root of roots) {
    const direct = path.join(root, "node_modules", name);
    if (fs.existsSync(path.join(direct, "package.json"))) return direct;
    const bunStore = path.join(root, "node_modules", ".bun");
    if (fs.existsSync(bunStore)) {
      for (const entry of fs.readdirSync(bunStore)) {
        if (!entry.startsWith(`${name}@`)) continue;
        const hit = path.join(bunStore, entry, "node_modules", name);
        if (fs.existsSync(path.join(hit, "package.json"))) return hit;
      }
    }
    const packagesDir = path.join(root, "packages");
    if (fs.existsSync(packagesDir)) {
      for (const entry of fs.readdirSync(packagesDir, {
        withFileTypes: true,
      })) {
        if (!entry.isDirectory()) continue;
        const hit = path.join(
          packagesDir,
          entry.name,
          "node_modules",
          name,
        );
        if (fs.existsSync(path.join(hit, "package.json"))) return hit;
      }
    }
  }
  return undefined;
}

function linkDir(src: string, dst: string): void {
  if (!fs.existsSync(src) || fs.existsSync(dst)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.symlinkSync(src, dst, "dir");
}

function ensureRootPackage(
  name: string,
  roots: string[],
  copyNm: string,
): void {
  const dest = path.join(copyNm, name);
  if (fs.existsSync(path.join(dest, "package.json"))) return;
  const found = findPackageDir(name, roots);
  if (!found) return;
  fs.rmSync(dest, { recursive: true, force: true });
  fs.symlinkSync(found, dest, "dir");
}

function symlinkNodeModules(sourceDir: string, copyDir: string): void {
  const roots = worktreeRoots(sourceDir);
  // Root node_modules as a real dir of per-entry symlinks: some source
  // worktrees have no root install at all, and bun's isolated layout keeps
  // packages like vite/react only under a package's node_modules — but
  // scripts/perf fixtures resolve bare imports from the copy root walk.
  const copyNm = path.join(copyDir, "node_modules");
  const rootNm = roots
    .map((r) => path.join(r, "node_modules"))
    .find((p) => fs.existsSync(p));
  if (rootNm) {
    fs.mkdirSync(copyNm, { recursive: true });
    for (const entry of fs.readdirSync(rootNm)) {
      try {
        linkDir(path.join(rootNm, entry), path.join(copyNm, entry));
      } catch {
        // Broken symlink in the source install; fixed below if it matters.
      }
    }
  }
  for (const name of ["vite", "react", "react-dom"]) {
    ensureRootPackage(name, roots, copyNm);
  }
  // Per-package installs as real dirs of entry symlinks, taken from the
  // checkout (own first, then siblings) whose entries actually resolve —
  // a worktree with a pruned .bun store has per-package symlinks dangling
  // into nothing, which the fixture build then cannot resolve.
  const packagesDir = path.join(sourceDir, "packages");
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      linkPackageNodeModules(
        path.join("packages", entry.name, "node_modules"),
        roots,
        copyDir,
      );
    }
  }
}

function linkPackageNodeModules(
  rel: string,
  roots: string[],
  copyDir: string,
): void {
  let best: { dir: string; resolvable: number } | undefined;
  for (const root of roots) {
    const dir = path.join(root, rel);
    if (!fs.existsSync(dir)) continue;
    const resolvable = fs
      .readdirSync(dir)
      .filter((e) => fs.existsSync(path.join(dir, e, "package.json"))).length;
    if (!best || resolvable > best.resolvable) best = { dir, resolvable };
    if (resolvable > 0) break;
  }
  if (!best) return;
  const dst = path.join(copyDir, rel);
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(best.dir)) {
    try {
      linkDir(path.join(best.dir, entry), path.join(dst, entry));
    } catch {
      // Broken entry in the chosen install; resolution will surface it.
    }
  }
}

/** Fresh detached worktree of the seed commit, deps symlinked from source. */
export function prepareTaskCopy(task: TaskDef): string {
  const copyDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `nexiq-task-${task.id}-`),
  );
  fs.rmdirSync(copyDir);
  git(task.sourceDir, [
    "worktree",
    "add",
    "--detach",
    copyDir,
    task.seedCommit,
  ]);
  symlinkNodeModules(task.sourceDir, copyDir);
  if (task.extensions && task.extensions.length > 0) {
    const cfgDir = task.analysisEntry ? path.join(copyDir, task.analysisEntry) : copyDir;
    const cfgPath = path.join(cfgDir, "nexiq.config.json");
    let cfg: { extensions?: string[] } = {};
    try {
      cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { extensions?: string[] };
    } catch {
      // No (valid) config yet; start fresh.
    }
    cfg.extensions = [...new Set([...(cfg.extensions ?? []), ...task.extensions])];
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    git(copyDir, ["add", cfgPath]);
    git(copyDir, [
      "-c", "user.email=bench@nexiq.local",
      "-c", "user.name=nexiq-bench",
      "commit", "-m", "bench: extension config",
    ]);
    const seed = git(copyDir, ["rev-parse", "HEAD"]).trim();
    fs.mkdirSync(path.join(copyDir, ".nexiq"), { recursive: true });
    fs.writeFileSync(path.join(copyDir, ".nexiq", "bench-seed"), seed + "\n");
  }
  return copyDir;
}

export function cleanupTaskCopy(task: TaskDef, copyDir: string): void {
  try {
    git(task.sourceDir, ["worktree", "remove", "--force", copyDir]);
  } catch {
    // Fall through to rm; a stale worktree registration is pruned next prep.
    try {
      git(task.sourceDir, ["worktree", "prune"]);
    } catch {
      // best effort
    }
  }
  fs.rmSync(copyDir, { recursive: true, force: true });
}

function isSkippablePath(relPath: string): boolean {
  const segments = relPath.split("/");
  return segments.includes(".nexiq") || segments.includes("node_modules");
}

/** Restore the seed state in place (keeps the built .nexiq cache valid). */
export function resetTaskCopy(task: TaskDef, copyDir: string): void {
  let seed = task.seedCommit;
  try {
    const recorded = fs.readFileSync(path.join(copyDir, ".nexiq", "bench-seed"), "utf8").trim();
    if (recorded) seed = recorded;
  } catch {
    // No effective-seed record; reset to the declared seed.
  }
  git(copyDir, ["reset", "--hard", seed]);
  const status = git(copyDir, ["status", "--porcelain"]);
  for (const line of status.split("\n")) {
    if (!line.startsWith("?? ")) continue;
    const rel = line.slice(3).trim().replace(/^"|"$/g, "");
    if (!rel || isSkippablePath(rel)) continue;
    fs.rmSync(path.join(copyDir, rel), { recursive: true, force: true });
  }
}

function changedFiles(copyDir: string): string[] {
  const status = git(copyDir, ["status", "--porcelain"]);
  const files: string[] = [];
  for (const line of status.split("\n")) {
    if (line.length < 4) continue;
    let rel = line.slice(3).trim().replace(/^"|"$/g, "");
    const arrow = rel.indexOf(" -> ");
    if (arrow !== -1) rel = rel.slice(arrow + 4);
    if (rel && !isSkippablePath(rel)) files.push(rel);
  }
  return files;
}

/** Build the .nexiq analysis cache once; trials reset in place afterwards. */
/** Count analysis DB files (*.sqlite/*.db under any .nexiq dir). */
export function countDbFiles(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  const walk = (current: string, inNexiq: boolean): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(path.join(current, entry.name), inNexiq || entry.name === ".nexiq");
      } else if (
        inNexiq &&
        (entry.name.endsWith(".sqlite") || entry.name.endsWith(".db"))
      ) {
        count++;
      }
    }
  };
  walk(dir, false);
  return count;
}

export async function buildAnalysisCache(
  copyDir: string,
  serverPath: string,
  subProject?: string,
): Promise<void> {
  const runner = new McpRunner();
  await runner.start(serverPath);
  try {
    // find_entity opens the project (awaiting analysis); scoping via
    // subProject keeps analysis to the task subtree.
    await runner.callTool("find_entity", {
      projectPath: copyDir,
      ...(subProject ? { subProject } : {}),
      query: "Component",
      limit: 1,
    });
  } finally {
    await runner.stop();
  }
  const dbs = countDbFiles(copyDir);
  console.log(`analysis cache: ${dbs} db file(s) under .nexiq dirs`);
  if (dbs === 0) {
    throw new Error(
      "analysis cache build produced no db files — analysis likely failed (worker OOM?)",
    );
  }
}

export interface OverlaySet {
  contents: Map<string, string>;
}

export function resolveOverlays(task: TaskDef): OverlaySet {
  const contents = new Map<string, string>();
  for (const overlay of task.overlays) {
    contents.set(
      overlay.path,
      resolveOverlayContent(task.sourceDir, overlay.fromCommit, overlay.path),
    );
  }
  return { contents };
}

export async function runVerify(
  task: TaskDef,
  copyDir: string,
  overlays: OverlaySet,
): Promise<{ exitCode: number | null; outputTail: string }> {
  for (const [rel, content] of overlays.contents) {
    const dest = path.join(copyDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  const cwd = task.verifyCwd ? path.join(copyDir, task.verifyCwd) : copyDir;
  const [cmd, ...args] = task.verifyCommand as [string, ...string[]];
  return await new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(task.verifyEnv ?? {}) },
    });
    let output = "";
    const append = (chunk: Buffer): void => {
      output = (output + chunk.toString("utf8")).slice(-64_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      output += `\n[harness: verify timed out after ${task.verifyTimeoutMs}ms]`;
      child.kill("SIGKILL");
    }, task.verifyTimeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, outputTail: `${output}\n[harness: ${error.message}]` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, outputTail: output });
    });
  });
}

async function runTaskAgent(options: {
  task: TaskDef;
  arm: TaskArm;
  copyDir: string;
  client: LlmClient;
  serverPath: string;
}): Promise<Omit<TaskRunRecord, "taskId" | "arm" | "trial" | "verified" | "changedFiles" | "verifyExitCode" | "verifyOutputTail">> {
  const { task, arm, copyDir, client, serverPath } = options;
  const runner = new McpRunner();
  await runner.start(serverPath);
  const declaredSubProjects = resolveDeclaredSubProjects(copyDir);
  try {
    await runner.callTool("get_workspace_info", { projectPath: copyDir });
    const tools = await runner.listTools();
    const allowedTools =
      arm === "nexiq"
        ? tools
        : tools.filter(
            (tool) => GREP_TOOLS.has(tool.name) || EDIT_TOOLS.has(tool.name),
          );
    const schemaTokensPerTurn = countTokens(JSON.stringify(allowedTools));

    const system: BenchmarkStep = {
      role: "system",
      content: buildTaskSystemPrompt(arm, copyDir),
      tokens: 0,
    };
    system.tokens = countTokens(system.content);
    const user: BenchmarkStep = {
      role: "user",
      content: task.prompt,
      tokens: countTokens(task.prompt),
    };
    const steps: BenchmarkStep[] = [system, user];
    let totalTokens = system.tokens + user.tokens;
    let toolCalls = 0;
    let toolResultTokens = 0;
    let apiPromptTokens = 0;
    let apiCompletionTokens = 0;
    let apiTotalTokens = 0;
    let missingUsageTurns = 0;
    let lastCallKey: string | null = null;
    let callStreak = 0;

    const base = (): Omit<TaskRunRecord, "taskId" | "arm" | "trial" | "verified" | "changedFiles" | "verifyExitCode" | "verifyOutputTail"> => ({
      localTokens: totalTokens,
      ...(missingUsageTurns === 0
        ? { apiPromptTokens, apiCompletionTokens, apiTotalTokens }
        : {}),
      toolCalls,
      turns: 0,
      schemaTokensPerTurn,
      toolResultTokens,
      finishReason: "max-iterations",
      wallMs: 0,
      finalText: "",
    });

    for (let iteration = 1; iteration <= task.maxIterations; iteration++) {
      console.log(`  [${task.id}:${arm}] it=${iteration} chat…`);
      const response = await client.chat(steps, allowedTools);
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
          (response.toolCalls
            ? countTokens(JSON.stringify(response.toolCalls))
            : 0),
      };
      steps.push(assistant);
      totalTokens += assistant.tokens;

      if (!response.toolCalls || response.toolCalls.length === 0) {
        return {
          ...base(),
          turns: iteration,
          finishReason: "done",
          finalText: (response.content ?? "").slice(0, 2000),
        };
      }

      for (const call of response.toolCalls) {
        toolCalls += 1;
        const args = sanitizeToolArgs(
          { ...(call.arguments as Record<string, unknown>) },
          declaredSubProjects,
        );
        args.projectPath = copyDir;
        if (task.analysisEntry) args.subProject = task.analysisEntry;
        const callKey = `${call.name}:${JSON.stringify(args)}`;
        const hash = createHash("sha256")
          .update(callKey)
          .digest("hex")
          .slice(0, 10);
        console.log(
          `  [${task.id}:${arm}] it=${iteration} call ${call.name} sha=${hash} args=${JSON.stringify(call.arguments ?? {}).slice(0, 120)}`,
        );
        if (callKey === lastCallKey) {
          callStreak += 1;
        } else {
          lastCallKey = callKey;
          callStreak = 1;
        }
        if (callStreak >= 4) {
          console.log(
            `  [${task.id}:${arm}] repeated-call breaker fired (${call.name})`,
          );
          return {
            ...base(),
            turns: iteration,
            finishReason: "repeated-call",
            finalText: (response.content ?? "").slice(0, 2000),
          };
        }
        let content: string;
        try {
          content = JSON.stringify(
            await runner.callTool(call.name, args),
          );
        } catch (error) {
          content = JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (content.length > MAX_TOOL_CHARS) {
          content = `${content.slice(0, MAX_TOOL_CHARS)}\n... [truncated]`;
        }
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
      }
    }

    return { ...base(), turns: task.maxIterations };
  } finally {
    await runner.stop();
  }
}

export async function runTaskTrial(options: {
  task: TaskDef;
  arm: TaskArm;
  trial: number;
  copyDir: string;
  overlays: OverlaySet;
  client: LlmClient;
  serverPath: string;
}): Promise<TaskRunRecord> {
  const { task, arm, trial, copyDir, overlays, client, serverPath } = options;
  resetTaskCopy(task, copyDir);
  const started = Date.now();
  let agent: Awaited<ReturnType<typeof runTaskAgent>>;
  try {
    agent = await runTaskAgent({ task, arm, copyDir, client, serverPath });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      taskId: task.id,
      arm,
      trial,
      verified: false,
      finishReason: "error",
      error: message,
      wallMs: Date.now() - started,
      localTokens: 0,
      toolCalls: 0,
      turns: 0,
      schemaTokensPerTurn: 0,
      toolResultTokens: 0,
      changedFiles: changedFiles(copyDir),
      verifyExitCode: null,
      verifyOutputTail: "",
      finalText: "",
    };
  }
  const changed = changedFiles(copyDir);
  const verify = await runVerify(task, copyDir, overlays);
  return {
    taskId: task.id,
    arm,
    trial,
    verified: verify.exitCode === 0,
    ...agent,
    wallMs: Date.now() - started,
    changedFiles: changed,
    verifyExitCode: verify.exitCode,
    verifyOutputTail: verify.outputTail.slice(-4000),
  };
}
