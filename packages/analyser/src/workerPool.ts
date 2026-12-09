import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { readWorkerHeapMB } from "./memory.ts";
import type {
  AnalyzerWorkerMessage,
  AnalyzerWorkerRequest,
  AnalyzerWorkerResponse,
  ConfigureWorkerRequest,
  FileTaskMessage,
  WorkerSessionConfig,
} from "./types.ts";

/**
 * The worker entry point next to the running module (`src` in tests, `dist`
 * in a build). Shared by per-package pools and the workspace-level pool.
 */
export function resolveWorkerScript(): string {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const script = fileURLToPath(new URL(`./worker${ext}`, import.meta.url));
  const distWorker = script.replace("/src/", "/dist/").replace(".ts", ".js");
  return fs.existsSync(distWorker) ? distWorker : script;
}

/**
 * A fixed-size pool of persistent worker threads.
 *
 * Workers are spawned once at construction and reused for the lifetime of the
 * pool. A worker that dies from something other than an out-of-memory error is
 * retired for good. An OOM is treated as retryable: the worker is respawned
 * (bounded per task) and its batch is requeued with half the files, down to a
 * single file. A single file that still OOMs is reported through the normal
 * file-error classification so the rest of the package keeps going.
 *
 * If a worker crashes while handling a task, that task is rejected and the
 * worker slot is removed from the pool. Any tasks still queued when the pool
 * drains below one worker are handed to the serial fallback (or rejected).
 *
 * Tasks that hang past their timeout are rejected; the hung worker is retired
 * and, if any surviving workers remain, the task is retried once. The timeout
 * scales with the batch (see `taskTimeoutMs`). Retiring the last worker hands
 * the remaining batches to the serial fallback (or rejects them), exactly
 * like worker death.
 */
const DEFAULT_TASK_TIMEOUT_S = 60;
/** A task may trigger at most this many worker respawns before it gives up. */
const MAX_OOM_RESPAWNS_PER_TASK = 2;
/**
 * Extra wall time allowed for every file in a batch. Cold parse+traverse runs
 * at roughly 7ms/file in aggregate (4,905 files in 35.4s, issue #156), but a
 * single generated or very large source file can take tens of seconds, so 2s
 * per file leaves >250x headroom over the average.
 */
const TASK_TIMEOUT_PER_FILE_MS = 2_000;
const isDev = process.env.MODE === "development";

/**
 * Watchdog bound for a batch, in milliseconds; 0 means no watchdog.
 *
 * A fixed 60s bound assumed a normal file mix. On a cold cache a batch holding
 * a generated or very large file can exceed it, and every timeout retires a
 * worker whose retry usually times out again (#172). The bound therefore
 * grows with the batch: 60s base + 2s per file. The largest per-package batch
 * is 32 files (see `PackageMaster.getBatchSize`), giving 124s — enough for a
 * 60s+ file plus its neighbours — while a hypothetical 500-file batch gets
 * 1,060s instead of tripping at 60s. Small batches stay close to today's 60s.
 *
 * `NEXIQ_TASK_TIMEOUT_S` overrides the base in whole seconds per call
 * (`0` disables the watchdog). Invalid, negative or fractional values keep the
 * 60s default, matching `readAnalysisTimeoutMs()` in the server.
 */
export function taskTimeoutMs(batchFileCount: number): number {
  const raw = process.env["NEXIQ_TASK_TIMEOUT_S"];
  let baseSeconds = DEFAULT_TASK_TIMEOUT_S;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0) {
      baseSeconds = parsed;
    }
  }
  if (baseSeconds === 0) {
    return 0;
  }
  return (
    baseSeconds * 1000 +
    Math.max(0, batchFileCount) * TASK_TIMEOUT_PER_FILE_MS
  );
}

/**
 * Analyzes files in the parent process when no worker could run them. Must be
 * synchronous: it runs while the pool drains, and the batch's promise settles
 * only after every file has been handled.
 */
export type SerialFallback = (filePaths: string[]) => void;

function log(...args: unknown[]) {
  if (isDev) {
    console.log(...args);
  }
}

/** Error code for worker failures such as `ERR_WORKER_OUT_OF_MEMORY`. */
export function workerFailureCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

interface TaskMetrics {
  workerCpuMs: number;
  serializeMs: number;
  workerReadMs: number;
  workerParseMs: number;
  workerExtractMs: number;
  workerTraverseMainMs: number;
  workerUsageMs: number;
}

/**
 * Promise state for one logical `runTask` call. Splitting a batch on OOM turns
 * one queued entry into several; they share this aggregate, so the caller's
 * promise settles only once every part has produced a result.
 */
interface TaskAggregate {
  remaining: number;
  results: FileTaskMessage[];
  metrics: TaskMetrics;
  serialFallback: boolean;
  settled: boolean;
  oomRespawnsLeft: number;
  resolve: (val: AnalyzerWorkerResponse) => void;
  reject: (err: Error) => void;
}

interface TaskEntry {
  task: AnalyzerWorkerRequest;
  aggregate: TaskAggregate;
  retriesLeft: number;
  timer?: NodeJS.Timeout;
}

export class WorkerPool {
  private workers: {
    worker: Worker;
    idle: boolean;
    spawnedAt: number;
    startupMs: number;
  }[] = [];
  private taskQueue: TaskEntry[] = [];
  private currentTasks = new Map<Worker, { entry: TaskEntry }>();
  private isTerminating = false;
  private readonly workerHeapMB: number;
  private sessionConfig: WorkerSessionConfig | undefined;
  private configureWaiters = new Map<
    Worker,
    { resolve: () => void; reject: (err: Error) => void }
  >();

  constructor(
    private size: number,
    private workerScript: string,
    workerData?: WorkerSessionConfig,
    private serialFallback?: SerialFallback | undefined,
  ) {
    this.workerHeapMB = readWorkerHeapMB(size);
    this.sessionConfig = workerData;
    for (let i = 0; i < size; i++) {
      this.spawnWorker();
    }
    log(
      `[WorkerPool] Initialized with ${size} persistent workers for ${workerScript}`,
    );
  }

  private static INVALID_WORKER_FLAGS = [
    "--max-old-space-size",
    "--max-semi-space-size",
    "--max-heap-size",
    "--expose-gc",
    "--expose-internals",
    "--harmony",
    "--harmony-shipping",
    "--harmony-import-assertions",
  ];

  private buildExecArgv(): string[] {
    // Filter out V8 flags that are invalid for Worker threads
    // (throw ERR_WORKER_INVALID_EXEC_ARGV)
    const execArgv = process.execArgv.filter(
      (arg) =>
        !WorkerPool.INVALID_WORKER_FLAGS.some((flag) =>
          arg.startsWith(flag),
        ) || arg.startsWith("--inspect"),
    );
    if (!execArgv.includes("--no-warnings")) {
      execArgv.push("--no-warnings");
    }
    const hasTsx = execArgv.some(
      (arg) => arg.includes("tsx") || arg.includes("ts-node"),
    );
    if (this.workerScript.endsWith(".ts") && !hasTsx) {
      execArgv.push("--import=tsx");
    }
    return execArgv;
  }

  private spawnWorker() {
    const scriptUrl = this.workerScript.startsWith("file:")
      ? new URL(this.workerScript)
      : pathToFileURL(this.workerScript);

    const worker = new Worker(scriptUrl, {
      stdout: true,
      stderr: true,
      execArgv: this.buildExecArgv(),
      env: { ...process.env },
      workerData: this.sessionConfig,
      resourceLimits: { maxOldGenerationSizeMb: this.workerHeapMB },
    });

    worker.stdout.on("data", (data) => {
      process.stdout.write(`[Worker ${worker.threadId}] ${data}`);
    });
    worker.stderr.on("data", (data) => {
      process.stderr.write(`[Worker ${worker.threadId}] ${data}`);
    });

    worker.on("message", (msg: AnalyzerWorkerResponse) =>
      this.onWorkerMessage(worker, msg),
    );
    worker.on("error", (err: Error) => this.onWorkerDied(worker, err));
    worker.on("exit", (code) => {
      if (code !== 0) {
        this.onWorkerDied(
          worker,
          new Error(`Worker ${worker.threadId} exited with code ${code}`),
        );
      }
    });

    this.workers.push({ worker, idle: true, spawnedAt: performance.now(), startupMs: 0 });
  }

  /** Accumulate one part's response; settle the caller once every part is in. */
  private settleEntry(entry: TaskEntry, response: AnalyzerWorkerResponse) {
    const aggregate = entry.aggregate;
    if (aggregate.settled) return;

    aggregate.results.push(...response.results);
    if (response.serialFallback) {
      aggregate.serialFallback = true;
    }
    aggregate.metrics.workerCpuMs += response.workerCpuMs ?? 0;
    aggregate.metrics.serializeMs += response.serializeMs ?? 0;
    aggregate.metrics.workerReadMs += response.workerReadMs ?? 0;
    aggregate.metrics.workerParseMs += response.workerParseMs ?? 0;
    aggregate.metrics.workerExtractMs += response.workerExtractMs ?? 0;
    aggregate.metrics.workerTraverseMainMs +=
      response.workerTraverseMainMs ?? 0;
    aggregate.metrics.workerUsageMs += response.workerUsageMs ?? 0;

    aggregate.remaining = Math.max(0, aggregate.remaining - 1);
    if (aggregate.remaining > 0) return;

    aggregate.settled = true;
    aggregate.resolve({
      type: "batch_result",
      results: aggregate.results,
      ...aggregate.metrics,
      ...(aggregate.serialFallback ? { serialFallback: true } : {}),
    });
  }

  /** Reject a logical task once, no matter how many split parts remain. */
  private rejectEntry(entry: TaskEntry, err: Error) {
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    const aggregate = entry.aggregate;
    if (aggregate.settled) return;
    aggregate.settled = true;
    aggregate.reject(err);
  }

  /** Replace an in-flight part with two halves sharing its aggregate. */
  private splitEntry(entry: TaskEntry) {
    const filePaths = entry.task.filePaths;
    const mid = Math.ceil(filePaths.length / 2);
    entry.aggregate.remaining += 1;
    for (const half of [filePaths.slice(0, mid), filePaths.slice(mid)]) {
      this.taskQueue.push({
        task: { type: "analyze_files", filePaths: half },
        aggregate: entry.aggregate,
        retriesLeft: 1,
      });
    }
  }

  /**
   * OOM is retryable: respawn the slot (bounded per task) and halve the batch.
   * A single file that still OOMs becomes an ordinary extract failure, so the
   * rest of the package is never blocked by one pathological file.
   */
  private handleOutOfMemory(
    entry: TaskEntry | undefined,
    err: Error,
  ): void {
    const canRespawn = entry === undefined || entry.aggregate.oomRespawnsLeft > 0;

    if (canRespawn) {
      if (entry) {
        entry.aggregate.oomRespawnsLeft -= 1;
      }
      this.spawnWorker();
    }

    if (!entry) {
      this.nextTask();
      return;
    }

    if (entry.timer) {
      clearTimeout(entry.timer);
    }

    if (entry.task.filePaths.length > 1) {
      if (canRespawn) {
        this.splitEntry(entry);
        this.nextTask();
        return;
      }
      // Exhausted: the caller falls back to serial analysis for this batch.
      this.rejectEntry(entry, err);
    } else {
      this.settleEntry(entry, {
        type: "batch_result",
        results: [
          {
            type: "file_extract_error",
            filePath: entry.task.filePaths[0]!,
            error: "Worker ran out of memory while analyzing this file",
            parser: "babel",
          },
        ],
      });
    }

    if (this.workers.length === 0) {
      this.drainEmptyPool(err, undefined);
    } else {
      this.nextTask();
    }
  }

  private onWorkerMessage(worker: Worker, msg: AnalyzerWorkerMessage) {
    const workerInfo = this.workers.find((w) => w.worker === worker);
    if (!workerInfo) return;

    // Worker finished loading its module graph; record startup latency.
    // Do NOT touch idle/currentTasks: the worker may already be processing a
    // dispatched task (ready arrives asynchronously after module load), and
    // flipping it idle here would let the pool double-assign it and orphan the
    // in-flight task's promise.
    if (msg.type === "worker_ready") {
      workerInfo.startupMs = performance.now() - workerInfo.spawnedAt;
      return;
    }

    if (msg.type === "worker_configured") {
      const waiter = this.configureWaiters.get(worker);
      this.configureWaiters.delete(worker);
      waiter?.resolve();
      return;
    }

    const task = this.currentTasks.get(worker);
    log(
      `[WorkerPool] Message received from Worker ${worker.threadId} (task: ${!!task})`,
    );

    workerInfo.idle = true;
    this.currentTasks.delete(worker);

    if (task) {
      if (task.entry.timer) {
        clearTimeout(task.entry.timer);
      }
      this.settleEntry(task.entry, msg);
    }
    this.nextTask();
  }

  /**
   * Called when a worker crashes or exits with a non-zero code.
   *
   * An OOM respawns the slot and retries the batch with half the files. Any
   * other failure retires the worker permanently and rejects its in-flight
   * task; surviving workers keep serving the queue.
   */
  private onWorkerDied(worker: Worker, err: Error) {
    const workerIndex = this.workers.findIndex((w) => w.worker === worker);
    if (workerIndex === -1) return; // already removed (duplicate event)

    const task = this.currentTasks.get(worker);

    if (!this.isTerminating) {
      console.error(
        `[WorkerPool] Worker ${worker.threadId} died (had task: ${!!task}):`,
        err,
      );
    }

    this.workers.splice(workerIndex, 1);
    this.currentTasks.delete(worker);

    const configureWaiter = this.configureWaiters.get(worker);
    this.configureWaiters.delete(worker);
    configureWaiter?.reject(err);

    if (this.isTerminating) {
      if (task) {
        this.rejectEntry(task.entry, err);
      }
      return;
    }

    if (workerFailureCode(err) === "ERR_WORKER_OUT_OF_MEMORY") {
      this.handleOutOfMemory(task?.entry, err);
      return;
    }

    // The in-flight batch and every queued batch must still be analyzed. When
    // the pool is empty there is nobody left to run them, so hand them to the
    // serial fallback instead of rejecting (and silently dropping) the files.
    if (this.workers.length === 0) {
      this.drainEmptyPool(err, task?.entry);
      return;
    }

    // Surviving workers take over the queue. The dead worker's in-flight
    // batch is rejected so its caller can fall back to serial analysis.
    if (task) {
      this.rejectEntry(task.entry, err);
    }
    this.nextTask();
  }

  /**
   * Run every batch the dead pool could not run in-process, then settle their
   * promises. The caller sees a normal empty batch response marked
   * `serialFallback`, so the files are never merged twice or counted failed.
   */
  private fallbackToSerial(err: Error, entries: TaskEntry[]) {
    const filePaths = entries.flatMap((entry) => entry.task.filePaths);
    for (const entry of entries) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
    }

    const code = (err as { code?: unknown }).code;
    const reason =
      typeof code === "string" && code.length > 0 ? code : err.message;
    console.error(
      `[WorkerPool] worker pool died (${reason}); falling back to serial analysis for ${filePaths.length} remaining files`,
    );

    try {
      this.serialFallback!(filePaths);
    } catch (fallbackError) {
      const fallbackFailure =
        fallbackError instanceof Error
          ? fallbackError
          : new Error(String(fallbackError));
      for (const entry of entries) {
        this.rejectEntry(entry, fallbackFailure);
      }
      return;
    }

    const response: AnalyzerWorkerResponse = {
      type: "batch_result",
      results: [],
      serialFallback: true,
    };
    for (const entry of entries) {
      this.settleEntry(entry, response);
    }
  }

  /**
   * Settle everything the pool can no longer run because no worker remains:
   * hand the in-flight batch and the queue to the serial fallback, or reject
   * them when no fallback is registered. Never leaves a promise pending.
   */
  private drainEmptyPool(
    err: Error,
    inFlight: TaskEntry | undefined,
    exhaustedMessage = "WorkerPool exhausted: all workers have crashed",
  ) {
    const drained = this.taskQueue.splice(0);
    const entries = inFlight ? [inFlight, ...drained] : drained;
    if (this.serialFallback && entries.length > 0) {
      this.fallbackToSerial(err, entries);
      return;
    }

    // No fallback: reject the in-flight task and queue rather than hanging.
    if (inFlight) {
      this.rejectEntry(inFlight, err);
    }
    if (drained.length > 0) {
      console.error(
        `[WorkerPool] No workers remain. Rejecting ${drained.length} queued task(s).`,
      );
      for (const queued of drained) {
        this.rejectEntry(queued, new Error(exhaustedMessage));
      }
    }
  }

  private onTaskTimeout(entry: TaskEntry, worker: Worker) {
    const workerIndex = this.workers.findIndex((w) => w.worker === worker);
    if (workerIndex === -1) return;

    console.error(
      `[WorkerPool] Task timed out on Worker ${worker.threadId} (retries left: ${entry.retriesLeft}). Retiring worker.`,
    );

    // Retire the hung worker permanently (no re-spawn).
    this.workers.splice(workerIndex, 1);
    this.currentTasks.delete(worker);
    if (entry.timer) {
      clearTimeout(entry.timer);
      delete entry.timer;
    }

    // Retiring the last worker is the same end-state as total worker loss:
    // nothing can dispatch the queue (or a retry), so drain it instead of
    // leaving its promises pending with no dispatcher and no timer.
    if (this.workers.length === 0) {
      this.drainEmptyPool(
        new Error("Task timed out"),
        entry,
        "WorkerPool exhausted: all workers have been retired",
      );
      return;
    }

    if (entry.retriesLeft > 0) {
      // Requeue for a surviving worker to retry.
      entry.retriesLeft -= 1;
      this.taskQueue.unshift(entry);
      this.nextTask();
    } else {
      this.rejectEntry(entry, new Error("Task timed out"));
    }
  }

  /**
   * Worker startup latency, from spawn to "module graph loaded" signal.
   * `wall` is the max (loads happen concurrently), `total` is the summed CPU.
   */
  /** True while at least one worker thread can still accept tasks. */
  public get isAlive(): boolean {
    return this.workers.length > 0;
  }

  /**
   * Replace the in-process fallback for the package about to run. A workspace
   * pool is reused across packages, so the callback must follow the session.
   */
  public setSerialFallback(fallback: SerialFallback | undefined): void {
    this.serialFallback = fallback;
  }

  public getStartupMs(): { wall: number; total: number } {
    const latencies = this.workers
      .map((w) => w.startupMs)
      .filter((ms) => ms > 0);
    return {
      wall: latencies.length > 0 ? Math.max(...latencies) : 0,
      total: latencies.reduce((sum, ms) => sum + ms, 0),
    };
  }

  public runTask(task: AnalyzerWorkerRequest): Promise<AnalyzerWorkerResponse> {
    return new Promise((resolve, reject) => {
      const aggregate: TaskAggregate = {
        remaining: 1,
        results: [],
        metrics: {
          workerCpuMs: 0,
          serializeMs: 0,
          workerReadMs: 0,
          workerParseMs: 0,
          workerExtractMs: 0,
          workerTraverseMainMs: 0,
          workerUsageMs: 0,
        },
        serialFallback: false,
        settled: false,
        oomRespawnsLeft: MAX_OOM_RESPAWNS_PER_TASK,
        resolve,
        reject,
      };
      const entry: TaskEntry = {
        task,
        aggregate,
        retriesLeft: 1,
      };
      this.taskQueue.push(entry);
      this.nextTask();
    });
  }

  private nextTask() {
    const idleWorker = this.workers.find((w) => w.idle);
    if (idleWorker && this.taskQueue.length > 0) {
      const entry = this.taskQueue.shift()!;
      idleWorker.idle = false;
      const timeoutMs = taskTimeoutMs(entry.task.filePaths.length);
      // 0 means the watchdog is disabled: the worker's own exit decides.
      if (timeoutMs > 0) {
        entry.timer = setTimeout(
          () => this.onTaskTimeout(entry, idleWorker.worker),
          timeoutMs,
        );
      }
      this.currentTasks.set(idleWorker.worker, { entry });
      log(
        `[WorkerPool] Task assigned to Worker ${idleWorker.worker.threadId}: ${entry.task.filePaths.length} files`,
      );
      idleWorker.worker.postMessage(entry.task);
    }
  }

  /**
   * Point the pool's workers at another package's inputs.
   *
   * Only valid between packages: callers must have drained every task first.
   * Each worker swaps its session config synchronously between batches and
   * acknowledges, so a task posted afterwards can never see mixed config.
   */
  public async configure(sessionConfig: WorkerSessionConfig): Promise<void> {
    if (this.workers.length === 0) {
      throw new Error("WorkerPool exhausted: all workers have crashed");
    }
    this.sessionConfig = sessionConfig;
    await Promise.all(
      this.workers.map(
        (workerInfo) =>
          new Promise<void>((resolve, reject) => {
            this.configureWaiters.set(workerInfo.worker, { resolve, reject });
            workerInfo.worker.postMessage({
              type: "configure",
              sessionConfig,
            } satisfies ConfigureWorkerRequest);
          }),
      ),
    );
  }

  public async terminate() {
    this.isTerminating = true;
    for (const queued of this.taskQueue.splice(0)) {
      this.rejectEntry(queued, new Error("WorkerPool terminated"));
    }
    for (const [, task] of this.currentTasks) {
      this.rejectEntry(task.entry, new Error("WorkerPool terminated"));
    }
    this.currentTasks.clear();
    for (const waiter of this.configureWaiters.values()) {
      waiter.reject(new Error("WorkerPool terminated"));
    }
    this.configureWaiters.clear();
    await Promise.all(this.workers.map((w) => w.worker.terminate()));
    this.workers = [];
  }
}

/**
 * One worker pool for a whole sequential workspace run.
 *
 * Packages analyzed one at a time can share the same threads: the first
 * package's config is passed as workerData at spawn, and every later package
 * reconfigures the existing workers instead of paying another module load
 * (~0.25s wall, ~1s CPU on the large fixture). Concurrent packages cannot
 * share a pool — a configure message would swap config under a running batch —
 * so they keep one pool each.
 */
export class WorkspaceWorkerPool {
  private pool: WorkerPool | undefined;

  constructor(
    private size: number,
    private workerScript: string,
  ) {}

  /**
   * Get the workspace pool, configured for this package. `reused` is false for
   * the package that paid the spawn/startup cost.
   */
  public async acquire(
    sessionConfig: WorkerSessionConfig,
    serialFallback?: SerialFallback | undefined,
  ): Promise<{ pool: WorkerPool; reused: boolean }> {
    // A pool that lost every worker cannot be reconfigured. Replace it so the
    // next package still gets threads instead of failing outright.
    if (this.pool && !this.pool.isAlive) {
      this.pool = undefined;
    }
    if (!this.pool) {
      this.pool = new WorkerPool(
        this.size,
        this.workerScript,
        sessionConfig,
        serialFallback,
      );
      return { pool: this.pool, reused: false };
    }
    this.pool.setSerialFallback(serialFallback);
    await this.pool.configure(sessionConfig);
    return { pool: this.pool, reused: true };
  }

  public async terminate(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    await pool?.terminate();
  }
}
