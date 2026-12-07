import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WorkerPool,
  WorkspaceWorkerPool,
  type SerialFallback,
} from "./workerPool.ts";
import type { WorkerSessionConfig } from "./types.ts";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SESSION_CONFIG: WorkerSessionConfig = {
  srcDir: "/tmp/project",
  viteAliases: {},
  packageJsonData: { name: "fallback-test" },
};

function writeCrashWorker(dir: string, body: string): string {
  const script = path.join(dir, "crash-worker.mjs");
  fs.writeFileSync(
    script,
    `import { parentPort } from "node:worker_threads";\n${body}`,
  );
  return script;
}

const tasks = (filePaths: string[]) =>
  filePaths.map((filePath) => ({
    type: "analyze_files" as const,
    filePaths: [filePath],
  }));

describe("WorkerPool serial fallback", () => {
  const tempDirs: string[] = [];
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  afterEach(() => {
    errorSpy.mockClear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("analyzes every queued file serially when the last worker dies", async () => {
    const dir = createTempDir("nexiq-worker-fallback-");
    tempDirs.push(dir);
    const crashWorker = writeCrashWorker(
      dir,
      `parentPort.on("message", () => process.exit(1));`,
    );
    const fallbackCalls: string[][] = [];
    const fallback: SerialFallback = (filePaths) => {
      fallbackCalls.push(filePaths);
    };

    const pool = new WorkerPool(1, crashWorker, undefined, fallback);
    try {
      const batchTasks = tasks([
        "/src/A.tsx",
        "/src/B.tsx",
        "/src/C.tsx",
      ]);
      const responses = await Promise.all(
        batchTasks.map((task) => pool.runTask(task)),
      );

      // The dead worker still owned A; B and C were queued. All three are
      // analyzed in-process, in order, and none is rejected or dropped.
      expect(fallbackCalls).toEqual([
        ["/src/A.tsx", "/src/B.tsx", "/src/C.tsx"],
      ]);
      expect(responses).toHaveLength(3);
      for (const response of responses) {
        expect(response.serialFallback).toBe(true);
        expect(response.results).toEqual([]);
      }
      expect(pool.isAlive).toBe(false);
      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes(
            "worker pool died (Worker -1 exited with code 1); falling back to serial analysis for 3 remaining files",
          ),
        ),
      ).toBe(true);
    } finally {
      await pool.terminate();
    }
  });

  it("reports the out-of-memory code when the worker throws", async () => {
    const dir = createTempDir("nexiq-worker-oom-");
    tempDirs.push(dir);
    const oomWorker = writeCrashWorker(
      dir,
      `parentPort.on("message", () => {
  const err = new Error("Worker crashed");
  err.code = "ERR_WORKER_OUT_OF_MEMORY";
  throw err;
});`,
    );
    const fallbackCalls: string[][] = [];

    const pool = new WorkerPool(1, oomWorker, undefined, (filePaths) => {
      fallbackCalls.push(filePaths);
    });
    try {
      await Promise.all(
        tasks(["/src/A.tsx", "/src/B.tsx"]).map((task) =>
          pool.runTask(task),
        ),
      );

      expect(fallbackCalls).toEqual([["/src/A.tsx", "/src/B.tsx"]]);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "worker pool died (ERR_WORKER_OUT_OF_MEMORY); falling back to serial analysis for 2 remaining files",
        ),
      );
    } finally {
      await pool.terminate();
    }
  });

  it.each([
    ["an Error", new Error("serial analysis failed")],
    ["a thrown string", "serial analysis failed"],
  ])(
    "rejects the drained batches when the serial fallback throws %s",
    async (_label, failure) => {
      const dir = createTempDir("nexiq-worker-fallback-throw-");
      tempDirs.push(dir);
      const crashWorker = writeCrashWorker(
        dir,
        `parentPort.on("message", () => process.exit(1));`,
      );

      const pool = new WorkerPool(1, crashWorker, undefined, () => {
        throw failure;
      });
      try {
        const first = pool.runTask({
          type: "analyze_files",
          filePaths: ["/src/A.tsx"],
        });
        const second = pool.runTask({
          type: "analyze_files",
          filePaths: ["/src/B.tsx"],
        });

        const results = await Promise.allSettled([first, second]);
        expect(results.map((result) => result.status)).toEqual([
          "rejected",
          "rejected",
        ]);
        for (const result of results) {
          expect(result.status === "rejected" && result.reason).toBeInstanceOf(
            Error,
          );
          if (result.status === "rejected") {
            expect((result.reason as Error).message).toBe(
              "serial analysis failed",
            );
          }
        }
      } finally {
        await pool.terminate();
      }
    },
  );

  it("rejects only the dead worker's batch while survivors keep working", async () => {
    const dir = createTempDir("nexiq-worker-survivor-");
    tempDirs.push(dir);
    const halfCrashWorker = path.join(dir, "half-crash-worker.mjs");
    fs.writeFileSync(
      halfCrashWorker,
      `import { parentPort } from "node:worker_threads";
parentPort.on("message", (msg) => {
  if (msg.filePaths?.includes("/src/A.tsx")) {
    process.exit(1);
  }
  parentPort.postMessage({ type: "batch_result", results: [] });
});`,
    );
    const fallback = vi.fn();

    const pool = new WorkerPool(2, halfCrashWorker, undefined, fallback);
    try {
      const results = await Promise.allSettled(
        tasks(["/src/A.tsx", "/src/B.tsx"]).map((task) =>
          pool.runTask(task),
        ),
      );
      expect(results[0]?.status).toBe("rejected");
      expect(results[1]?.status).toBe("fulfilled");
      if (results[1]?.status === "fulfilled") {
        expect(results[1].value.serialFallback).toBeUndefined();
      }
      expect(fallback).not.toHaveBeenCalled();
      expect(pool.isAlive).toBe(true);
    } finally {
      await pool.terminate();
    }
  });

  it("does not invoke the fallback when an idle worker dies with no tasks", async () => {
    const dir = createTempDir("nexiq-worker-idle-death-");
    tempDirs.push(dir);
    const idleCrashWorker = writeCrashWorker(
      dir,
      `parentPort.postMessage({ type: "worker_ready" });
setTimeout(() => process.exit(1), 10);`,
    );
    const fallback = vi.fn();

    const pool = new WorkerPool(1, idleCrashWorker, undefined, fallback);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(pool.isAlive).toBe(false);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      await pool.terminate();
    }
  });

  it("rejects instead of hanging when no fallback is registered", async () => {
    const dir = createTempDir("nexiq-worker-no-fallback-");
    tempDirs.push(dir);
    const crashWorker = writeCrashWorker(
      dir,
      `parentPort.on("message", () => process.exit(1));`,
    );

    const pool = new WorkerPool(1, crashWorker);
    try {
      const first = pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/A.tsx"],
      });
      const second = pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/B.tsx"],
      });
      await expect(first).rejects.toThrow();
      await expect(second).rejects.toThrow(/crashed/);
    } finally {
      await pool.terminate();
    }
  });
});

describe("WorkspaceWorkerPool", () => {
  const tempDirs: string[] = [];
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  afterEach(() => {
    errorSpy.mockClear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces a dead pool on the next acquire", async () => {
    const dir = createTempDir("nexiq-workspace-pool-");
    tempDirs.push(dir);
    const crashWorker = writeCrashWorker(
      dir,
      `parentPort.on("message", () => process.exit(1));`,
    );
    const provider = new WorkspaceWorkerPool(1, crashWorker);
    try {
      const first = await provider.acquire(SESSION_CONFIG, () => {});
      expect(first.reused).toBe(false);
      await expect(
        first.pool.runTask({
          type: "analyze_files",
          filePaths: ["/src/A.tsx"],
        }),
      ).resolves.toMatchObject({ serialFallback: true });
      expect(first.pool.isAlive).toBe(false);

      const second = await provider.acquire(SESSION_CONFIG, () => {});
      expect(second.reused).toBe(false);
      expect(second.pool.isAlive).toBe(true);
    } finally {
      await provider.terminate();
    }
  });

  it("reuses a live pool and swaps its fallback per package", async () => {
    const dir = createTempDir("nexiq-workspace-reuse-");
    tempDirs.push(dir);
    const friendlyWorker = path.join(dir, "friendly-worker.mjs");
    fs.writeFileSync(
      friendlyWorker,
      `import { parentPort } from "node:worker_threads";
parentPort.on("message", (msg) => {
  if (msg.type === "configure") {
    parentPort.postMessage({ type: "worker_configured" });
    return;
  }
  parentPort.postMessage({ type: "batch_result", results: [] });
});`,
    );
    const provider = new WorkspaceWorkerPool(1, friendlyWorker);
    try {
      const first = await provider.acquire(SESSION_CONFIG, () => {});
      expect(first.reused).toBe(false);

      const swapped: string[][] = [];
      const second = await provider.acquire(SESSION_CONFIG, (filePaths) => {
        swapped.push(filePaths);
      });
      expect(second.reused).toBe(true);
      expect(second.pool.isAlive).toBe(true);
      const response = await second.pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/A.tsx"],
      });
      expect(response.serialFallback).toBeUndefined();
      expect(swapped).toEqual([]);
    } finally {
      await provider.terminate();
    }
  });
});
