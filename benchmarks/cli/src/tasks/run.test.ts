import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { aggregate, parseArgs } from "./run.js";
import { buildTaskSystemPrompt } from "./steering.js";
import { resolveOverlayContent, TASKS } from "./tasks.js";
import type { TaskRunRecord } from "./types.js";

function record(partial: Partial<TaskRunRecord>): TaskRunRecord {
  return {
    taskId: "chat-table-edge-fade",
    arm: "nexiq",
    trial: 1,
    verified: false,
    finishReason: "done",
    wallMs: 1000,
    localTokens: 10_000,
    apiTotalTokens: 50_000,
    toolCalls: 10,
    turns: 5,
    schemaTokensPerTurn: 3000,
    toolResultTokens: 8000,
    changedFiles: [],
    verifyExitCode: 1,
    verifyOutputTail: "",
    finalText: "",
    ...partial,
  };
}

describe("parseArgs", () => {
  it("defaults to all tasks, 3 trials, both arms", () => {
    const options = parseArgs([]);
    expect(options.taskIds).toEqual(TASKS.map((t) => t.id));
    expect(options.trials).toBe(3);
    expect(options.arms).toEqual(["nexiq", "grep"]);
    expect(options.verifyOnly).toBe(false);
    expect(options.checkPrep).toBe(false);
  });

  it("parses task, trials, and arm flags", () => {
    const options = parseArgs([
      "--task=btw-mobile-keyboard",
      "--trials=1",
      "--arm=grep",
      "--verify-only",
    ]);
    expect(options.taskIds).toEqual(["btw-mobile-keyboard"]);
    expect(options.trials).toBe(1);
    expect(options.arms).toEqual(["grep"]);
    expect(options.verifyOnly).toBe(true);
  });

  it("rejects unknown flags, tasks, and trial counts", () => {
    expect(() => parseArgs(["--nope"])).toThrow("Unknown flag");
    expect(() => parseArgs(["--task=nope"])).toThrow("Unknown task");
    expect(() => parseArgs(["--trials=0"])).toThrow("positive integer");
    expect(() => parseArgs(["--arm=bothh"])).toThrow("--arm must be");
  });
});

describe("aggregate", () => {
  it("computes verified counts, means, and savings sign", () => {
    const records = [
      record({ arm: "nexiq", verified: true, apiTotalTokens: 40_000 }),
      record({ arm: "nexiq", trial: 2, apiTotalTokens: 60_000 }),
      record({ arm: "grep", apiTotalTokens: 100_000, localTokens: 20_000 }),
      record({
        arm: "grep",
        trial: 2,
        apiTotalTokens: 100_000,
        localTokens: 20_000,
      }),
    ];
    const { aggregates, savings } = aggregate(records);
    const nexiq = aggregates.find((a) => a.arm === "nexiq")!;
    expect(nexiq.verified).toBe(1);
    expect(nexiq.meanApiTotalTokens).toBe(50_000);
    expect(savings).toHaveLength(1);
    expect(savings[0]!.apiPct).toBe(50);
    expect(savings[0]!.localPct).toBe(50);
  });

  it("reports negative savings when nexiq uses more, null without usage", () => {
    const records = [
      record({ arm: "nexiq", apiTotalTokens: undefined }),
      record({ arm: "grep", apiTotalTokens: 80_000 }),
    ];
    const { aggregates, savings } = aggregate(records);
    const nexiq = aggregates.find((a) => a.arm === "nexiq")!;
    expect(nexiq.meanApiTotalTokens).toBeNull();
    expect(savings[0]!.apiPct).toBeNull();
  });
});

describe("buildTaskSystemPrompt", () => {
  it("gives the graph arm graph-first guidance and the grep arm search guidance", () => {
    const graph = buildTaskSystemPrompt("nexiq", "/proj");
    const grep = buildTaskSystemPrompt("grep", "/proj");
    expect(graph).toContain("get_task_context");
    expect(graph).toContain("get_change_impact");
    expect(grep).not.toContain("get_task_context");
    expect(grep).toContain("grep_search");
    // Symmetric budget/verify core in both.
    for (const prompt of [graph, grep]) {
      expect(prompt).toContain("Secure a candidate fix early");
      expect(prompt).toContain("narrowest relevant test");
      expect(prompt).toContain("uncertainty is not emptiness");
    }
  });
});

describe("resolveOverlayContent", () => {
  it("returns the file content at a specific commit", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-overlay-"));
    try {
      const git = (...args: string[]): void => {
        execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      };
      git("init", "-q");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      fs.writeFileSync(path.join(dir, "f.txt"), "v1\n");
      git("add", ".");
      git("commit", "-qm", "v1");
      const v1 = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      fs.writeFileSync(path.join(dir, "f.txt"), "v2\n");
      git("add", ".");
      git("commit", "-qm", "v2");
      expect(resolveOverlayContent(dir, v1, "f.txt")).toBe("v1\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
