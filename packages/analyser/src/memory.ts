import os from "node:os";

export interface MemoryBudget {
  totalMB: number;
  totalWorkers: number;
  parentHeapMB: number;
  workerHeapMB: number;
  gcInterval: number;
}

const DEFAULT_GC_INTERVAL = 128;
/** Floor per worker: one large generated file must fit in a worker isolate. */
const MIN_WORKER_HEAP_MB = 256;
/** Ceiling per worker; a package that needs more should use fewer threads. */
const MAX_WORKER_HEAP_MB = 2048;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Old-generation heap for one worker thread.
 *
 * Worker threads do not share the parent's old space, so the same analysis
 * budget the serial/fork path gets (`NEXIQ_ANALYSIS_HEAP_MB`, `parentHeapMB`)
 * has to be split across them. Dividing that budget by the pool size keeps one
 * deterministic number for both paths; the old fixed clamp(totalMB/32, 192,
 * 384) ignored package size and OOMed on multi-thousand-file packages at the
 * 192 MB floor (issue #157). An explicit `NEXIQ_WORKER_HEAP_MB` always wins.
 */
export function computeWorkerHeapMB(
  parentHeapMB: number,
  threadCount: number,
  explicitHeapMB?: number | undefined,
): number {
  if (explicitHeapMB !== undefined) {
    return explicitHeapMB;
  }
  return clamp(
    Math.round(parentHeapMB / Math.max(1, threadCount)),
    MIN_WORKER_HEAP_MB,
    MAX_WORKER_HEAP_MB,
  );
}

/**
 * Per-worker heap for a live pool, honouring the explicit env override. Reads
 * the environment per call so a pool created after a test/runtime override
 * sees it.
 */
export function readWorkerHeapMB(threadCount: number): number {
  const budget = readMemoryBudget();
  return computeWorkerHeapMB(
    budget.parentHeapMB,
    threadCount,
    readPositiveEnvInt("NEXIQ_WORKER_HEAP_MB"),
  );
}

function readPositiveEnvInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    return undefined;
  }
  return parsed;
}

/**
 * Process-wide memory budget for analysis.
 *
 * Defaults keep an 8 GB machine at or under ~1.5 GB peak RSS (measured on a
 * 3,931-file project): 4 worker threads with a 256 MB heap each and a parent
 * old-space limit of 512 MB. Env overrides beat the defaults; explicit
 * options passed by callers beat both.
 */
export function readMemoryBudget(): MemoryBudget {
  const totalMB = Math.round(os.totalmem() / 1048576);
  const cpuCount = os.cpus().length;

  const totalWorkers =
    readPositiveEnvInt("NEXIQ_TOTAL_WORKERS") ??
    Math.min(4, Math.max(1, cpuCount));
  const parentHeapMB =
    readPositiveEnvInt("NEXIQ_ANALYSIS_HEAP_MB") ??
    clamp(Math.round(totalMB / 16), 512, 1536);
  const workerHeapMB = computeWorkerHeapMB(
    parentHeapMB,
    totalWorkers,
    readPositiveEnvInt("NEXIQ_WORKER_HEAP_MB"),
  );
  const gcInterval = readPositiveEnvInt("NEXIQ_GC_INTERVAL") ?? DEFAULT_GC_INTERVAL;

  return {
    totalMB,
    totalWorkers,
    parentHeapMB,
    workerHeapMB,
    gcInterval,
  };
}

/**
 * Per-package share of the worker budget when `packageConcurrency` package
 * pools run at the same time. At least one worker per package.
 */
function packageWorkerShare(
  totalWorkers: number,
  packageConcurrency: number,
): number {
  return Math.max(
    1,
    Math.floor(totalWorkers / Math.max(1, packageConcurrency)),
  );
}

/**
 * Splits the worker budget across package-level and file-level parallelism.
 * The product never exceeds the total worker budget, unless the caller
 * explicitly raises `packageConcurrency` above it.
 *
 * In a multi-package workspace an explicit `fileWorkerThreads` is a PER-PACKAGE
 * CEILING, not a grant: it is clamped to the package's share of the budget so
 * `packages × threads` cannot oversubscribe the machine. A single package keeps
 * the caller's explicit value unchanged (the CLI passes `cpus.length` and
 * expects full parallelism).
 */
export function planWorkers(
  packageCount: number,
  options: {
    packageConcurrency?: number | undefined;
    fileWorkerThreads?: number | undefined;
  } = {},
): { packageConcurrency: number; fileWorkerThreads: number } {
  const { totalWorkers } = readMemoryBudget();
  const packages = Math.max(1, packageCount);

  const packageConcurrency =
    options.packageConcurrency ??
    Math.min(packages, Math.max(1, Math.floor(totalWorkers / 2)));
  const share = packageWorkerShare(totalWorkers, packageConcurrency);
  const fileWorkerThreads =
    options.fileWorkerThreads === undefined || packages === 1
      ? (options.fileWorkerThreads ?? share)
      : Math.max(1, Math.min(options.fileWorkerThreads, share));

  return { packageConcurrency, fileWorkerThreads };
}

/**
 * Periodic forced GC for hot loops. Only effective when the process (and thus
 * its worker isolates) was started with --expose-gc; otherwise a no-op.
 * Reads the budget per call so NEXIQ_GC_INTERVAL applies at runtime.
 */
export function maybeGc(state: { n: number }): void {
  state.n += 1;
  const { gcInterval } = readMemoryBudget();
  if (gcInterval <= 0 || state.n % gcInterval !== 0) {
    return;
  }
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === "function") {
    gc();
  }
}
