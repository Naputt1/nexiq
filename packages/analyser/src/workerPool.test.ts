import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WorkerPool,
  WorkspaceWorkerPool,
  taskTimeoutMs,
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

describe("taskTimeoutMs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to a 60s base plus 2s per file", () => {
    expect(taskTimeoutMs(0)).toBe(60_000);
    expect(taskTimeoutMs(1)).toBe(62_000);
    expect(taskTimeoutMs(32)).toBe(124_000);
    // A 500-file batch a 60s constant would kill.
    expect(taskTimeoutMs(500)).toBe(1_060_000);
  });

  it("uses NEXIQ_TASK_TIMEOUT_S as the base", () => {
    vi.stubEnv("NEXIQ_TASK_TIMEOUT_S", "120");
    expect(taskTimeoutMs(0)).toBe(120_000);
    expect(taskTimeoutMs(10)).toBe(140_000);
  });

  it("disables the watchdog when NEXIQ_TASK_TIMEOUT_S is 0", () => {
    vi.stubEnv("NEXIQ_TASK_TIMEOUT_S", "0");
    expect(taskTimeoutMs(0)).toBe(0);
    expect(taskTimeoutMs(500)).toBe(0);
  });

  it.each(["", "abc", "-1", "1.5", "Infinity", "NaN"])(
    "falls back to the default for %j",
    (raw) => {
      vi.stubEnv("NEXIQ_TASK_TIMEOUT_S", raw);
      expect(taskTimeoutMs(10)).toBe(80_000);
    },
  );
});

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

  it("respawns after an OOM and retries the batch in halves", async () => {
    const dir = createTempDir("nexiq-worker-oom-split-");
    tempDirs.push(dir);
    const oomWorker = writeCrashWorker(
      dir,
      `function oom() {
  const err = new Error("Worker ran out of memory");
  err.code = "ERR_WORKER_OUT_OF_MEMORY";
  return err;
}
parentPort.on("message", (msg) => {
  if (msg.type === "configure") {
    parentPort.postMessage({ type: "worker_configured" });
    return;
  }
  if (msg.filePaths.length > 1) {
    throw oom();
  }
  parentPort.postMessage({
    type: "batch_result",
    results: msg.filePaths.map((filePath) => ({
      type: "file_parse_error",
      filePath,
      error: "synthetic parse failure",
      parser: "babel",
    })),
  });
});`,
    );
    const fallback = vi.fn();

    const pool = new WorkerPool(1, oomWorker, undefined, fallback);
    try {
      const response = await pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/A.tsx", "/src/B.tsx"],
      });

      // The 2-file batch was halved down to single files, so the aggregate
      // carries both results and the pool is still alive.
      expect(response.serialFallback).toBeUndefined();
      expect(response.results.map((result) => result.filePath)).toEqual([
        "/src/A.tsx",
        "/src/B.tsx",
      ]);
      expect(fallback).not.toHaveBeenCalled();
      expect(pool.isAlive).toBe(true);
      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[1] ?? "").includes("Worker ran out of memory"),
        ),
      ).toBe(true);
    } finally {
      await pool.terminate();
    }
  });

  it("marks a single file failed when it OOMs and keeps the pool", async () => {
    const dir = createTempDir("nexiq-worker-oom-single-");
    tempDirs.push(dir);
    const oomWorker = writeCrashWorker(
      dir,
      `parentPort.on("message", () => {
  const err = new Error("Worker crashed");
  err.code = "ERR_WORKER_OUT_OF_MEMORY";
  throw err;
});`,
    );
    const fallback = vi.fn();

    const pool = new WorkerPool(1, oomWorker, undefined, fallback);
    try {
      const response = await pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/Huge.tsx"],
      });

      expect(response.serialFallback).toBeUndefined();
      expect(response.results).toEqual([
        expect.objectContaining({
          type: "file_extract_error",
          filePath: "/src/Huge.tsx",
        }),
      ]);
      expect(fallback).not.toHaveBeenCalled();
      // The respawned slot must keep serving the rest of the package.
      expect(pool.isAlive).toBe(true);
    } finally {
      await pool.terminate();
    }
  });

  it("falls back to serial analysis when a multi-file batch keeps OOMing", async () => {
    const dir = createTempDir("nexiq-worker-oom-exhausted-");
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
      const pending = pool.runTask({
        type: "analyze_files",
        filePaths: [
          "/src/A.tsx",
          "/src/B.tsx",
          "/src/C.tsx",
          "/src/D.tsx",
          "/src/E.tsx",
          "/src/F.tsx",
          "/src/G.tsx",
          "/src/H.tsx",
        ],
      });
      // A further batch waits behind it and must be drained, not dropped.
      const queued = pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/Queued.tsx"],
      });

      await expect(pending).rejects.toThrow("Worker crashed");
      const drained = await queued;
      // The queued file either drains to serial or is marked failed on its own
      // respawned worker; either way it must be accounted for, not dropped.
      expect(
        drained.serialFallback === true ||
          drained.results.some(
            (result) => result.filePath === "/src/Queued.tsx",
          ),
      ).toBe(true);
      expect(fallbackCalls.flat().length).toBeGreaterThan(0);
      expect(fallbackCalls.flat()).not.toContain("/src/Queued.tsx");
      expect(pool.isAlive).toBe(false);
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
      // The worker exits 10ms after ready; poll instead of a fixed sleep so a
      // slow CI runner cannot beat the death event.
      await vi.waitFor(() => {
        expect(pool.isAlive).toBe(false);
      }, { timeout: 5_000, interval: 20 });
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

describe("WorkerPool task timeout retirement", () => {
  const tempDirs: string[] = [];
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  afterEach(() => {
    vi.useRealTimers();
    errorSpy.mockClear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * A worker that accepts a batch and never answers it, so only the pool's
   * timeout timer can settle the promise. It exits on its own shortly after
   * loading (code 0, so `onWorkerDied` is not involved) because retired
   * workers are removed from the pool without being terminated.
   */
  function writeHungWorker(dir: string): string {
    const script = path.join(dir, "hung-worker.mjs");
    fs.writeFileSync(
      script,
      `import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {});
setTimeout(() => process.exit(0), 300);`,
    );
    return script;
  }

  function setupPool(
    size: number,
    fallback?: SerialFallback,
  ): { pool: WorkerPool; dir: string } {
    const dir = createTempDir("nexiq-worker-timeout-");
    tempDirs.push(dir);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    return {
      pool: new WorkerPool(size, writeHungWorker(dir), undefined, fallback),
      dir,
    };
  }

  /** Promise state after the timer advance, without waiting on a hung promise. */
  function observe(promises: Promise<unknown>[]): string[] {
    const outcomes: string[] = [];
    promises.forEach((promise, index) => {
      promise.then(
        () => outcomes.push(`fulfilled:${index}`),
        (err: Error) => outcomes.push(`rejected:${index}:${err.message}`),
      );
    });
    return outcomes;
  }

  it("drains the timed-out batch and the queue to the serial fallback when the last worker retires", async () => {
    const fallbackCalls: string[][] = [];
    const { pool } = setupPool(1, (filePaths) => fallbackCalls.push(filePaths));
    try {
      const promises = tasks(["/src/A.tsx", "/src/B.tsx", "/src/C.tsx"]).map(
        (task) => pool.runTask(task),
      );

      await vi.advanceTimersByTimeAsync(62_000);

      // Red-first: pre-fix the retried entry is requeued with no dispatcher.
      expect(fallbackCalls).toEqual([
        ["/src/A.tsx", "/src/B.tsx", "/src/C.tsx"],
      ]);
      const responses = await Promise.all(promises);
      for (const response of responses) {
        expect(response.serialFallback).toBe(true);
        expect(response.results).toEqual([]);
      }
      expect(pool.isAlive).toBe(false);
    } finally {
      await pool.terminate();
    }
  });

  it("rejects every pending batch when the last worker retires with no fallback", async () => {
    const { pool } = setupPool(1);
    try {
      const promises = tasks(["/src/A.tsx", "/src/B.tsx", "/src/C.tsx"]).map(
        (task) => pool.runTask(task),
      );
      const outcomes = observe(promises);

      await vi.advanceTimersByTimeAsync(62_000);

      // Bounded check: pre-fix nothing settles and this length is 0.
      expect(outcomes).toEqual([
        "rejected:0:Task timed out",
        "rejected:1:WorkerPool exhausted: all workers have been retired",
        "rejected:2:WorkerPool exhausted: all workers have been retired",
      ]);
      expect(pool.isAlive).toBe(false);
    } finally {
      await pool.terminate();
    }
  });

  it("rejects the retried batch when its retry is exhausted while a worker remains", async () => {
    const fallback = vi.fn();
    const { pool } = setupPool(3, fallback);
    try {
      const promises = [
        pool.runTask({ type: "analyze_files", filePaths: ["/src/A.tsx"] }),
      ];
      const outcomes = observe(promises);

      // First timeout retires worker 0 and retries on worker 1; the second
      // retires worker 1 with retriesLeft 0 while worker 2 is still alive.
      await vi.advanceTimersByTimeAsync(62_000);
      expect(outcomes).toEqual([]);
      await vi.advanceTimersByTimeAsync(62_000);

      expect(outcomes).toEqual(["rejected:0:Task timed out"]);
      expect(fallback).not.toHaveBeenCalled();
      expect(pool.isAlive).toBe(true);
    } finally {
      await pool.terminate();
    }
  });

  it("drains to the serial fallback when a retry re-dispatched to the last worker times out", async () => {
    const fallbackCalls: string[][] = [];
    const { pool } = setupPool(2, (filePaths) => fallbackCalls.push(filePaths));
    try {
      const first = pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/A.tsx"],
      });
      await vi.advanceTimersByTimeAsync(62_000);
      expect(fallbackCalls).toEqual([]);

      // The exhausted retry now runs on the surviving worker; a new batch
      // waits behind it. Its timeout retires the last worker.
      const second = pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/B.tsx"],
      });
      await vi.advanceTimersByTimeAsync(62_000);

      expect(fallbackCalls).toEqual([["/src/A.tsx", "/src/B.tsx"]]);
      const responses = await Promise.all([first, second]);
      for (const response of responses) {
        expect(response.serialFallback).toBe(true);
      }
      expect(pool.isAlive).toBe(false);
    } finally {
      await pool.terminate();
    }
  });

  it("rejects a queued retry that still carries its expired timer when the last worker retires", async () => {
    const { pool } = setupPool(2);
    try {
      // Both workers take one batch. The first timeout requeues A, but worker
      // 1 is still busy so A waits in the queue while holding its old timer.
      const first = pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/A.tsx"],
      });
      const second = pool.runTask({
        type: "analyze_files",
        filePaths: ["/src/B.tsx"],
      });
      const outcomes = observe([first, second]);

      await vi.advanceTimersByTimeAsync(62_000);

      expect(outcomes).toEqual([
        "rejected:1:Task timed out",
        "rejected:0:WorkerPool exhausted: all workers have been retired",
      ]);
      expect(pool.isAlive).toBe(false);
    } finally {
      await pool.terminate();
    }
  });
});

describe("WorkerPool task timeout", () => {
  const tempDirs: string[] = [];
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    errorSpy.mockClear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scales the watchdog with batch size instead of the fixed 60s", async () => {
    const dir = createTempDir("nexiq-worker-timeout-scaled-");
    tempDirs.push(dir);
    const hangWorker = writeCrashWorker(
      dir,
      `parentPort.on("message", () => {});`,
    );
    vi.useFakeTimers();
    const pool = new WorkerPool(2, hangWorker);
    const pending = pool.runTask({
      type: "analyze_files",
      filePaths: Array.from(
        { length: 10 },
        (_, index) => `/src/Large${index}.tsx`,
      ),
    });
    const settled = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      // 10 files => 60s base + 20s per-file allowance. The old 60s constant
      // would already have retired this worker.
      await vi.advanceTimersByTimeAsync(79_999);
      expect(errorSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Task timed out on Worker"),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("retries left: 1"),
      );

      // The retry on the surviving worker gets the same scaled bound.
      await vi.advanceTimersByTimeAsync(79_999);
      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes("retries left: 0"),
        ),
      ).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(
        errorSpy.mock.calls.some((call) =>
          String(call[0]).includes("retries left: 0"),
        ),
      ).toBe(true);
      expect(pool.isAlive).toBe(false);
    } finally {
      vi.useRealTimers();
      await pool.terminate();
    }

    const error = await settled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Task timed out");
  });

  it("leaves a task unattended when the watchdog is disabled", async () => {
    vi.stubEnv("NEXIQ_TASK_TIMEOUT_S", "0");
    const dir = createTempDir("nexiq-worker-timeout-disabled-");
    tempDirs.push(dir);
    const hangWorker = writeCrashWorker(
      dir,
      `parentPort.on("message", () => {});`,
    );
    vi.useFakeTimers();
    const pool = new WorkerPool(1, hangWorker);
    const pending = pool.runTask({
      type: "analyze_files",
      filePaths: ["/src/Huge.tsx"],
    });
    const settled = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await pool.terminate();
    }

    const error = await settled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("WorkerPool terminated");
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
