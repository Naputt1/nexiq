import { analyzeProject } from "@nexiq/analyser";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

export interface CaseResult {
  project: string;
  mode: "serial" | "parallel";
  fileWorkerThreads: number;
  packageConcurrency?: number;
  persist: boolean;
  /** True when reps of this case share one temp DB dir (incremental runs). */
  warm: boolean;
  rep: number;
  durationMs: number;
  peakRssBytes: number;
  peakHeapBytes: number;
  filesTotal: number;
  resolveErrors: number;
  phases: Record<string, number>;
  error?: string;
}

const POLL_INTERVAL_MS = 25;

// The timer is starved by the synchronous analysis, so this sampler is only
// reliable for heapUsed (updated by GC activity, not by a timer callback
// catching every peak). Peak RSS comes from process.resourceUsage().maxRSS,
// which the kernel tracks for the whole process lifetime and cannot be
// missed by a starved timer.
function peakHeapSampler(onSample: (heap: number) => void) {
  let timer: NodeJS.Timeout | undefined;
  const sample = () => {
    const usage = process.memoryUsage();
    onSample(usage.heapUsed);
  };
  return {
    start() {
      sample();
      timer = setInterval(sample, POLL_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
      }
    },
  };
}

async function runCase(): Promise<CaseResult> {
  const args = JSON.parse(process.argv[2] ?? "{}") as {
    project: string;
    mode: "serial" | "parallel";
    fileWorkerThreads: number;
    packageConcurrency?: number;
    persist?: boolean;
    /** Reuse one temp DB dir across reps (warm/incremental mode). */
    warm?: boolean;
    /** Shared temp dir created once by run.ts for warm runs; owned by run.ts. */
    cacheDir?: string;
    rep: number;
    root: string;
  };
  const persist = args.persist !== false;
  const warm = Boolean(args.warm) && persist;

  let peakHeap = 0;
  const sampler = peakHeapSampler((heap) => {
    peakHeap = Math.max(peakHeap, heap);
  });

  const result: CaseResult = {
    project: args.project,
    mode: args.mode,
    fileWorkerThreads: args.fileWorkerThreads,
    packageConcurrency: args.packageConcurrency,
    persist,
    warm,
    rep: args.rep,
    durationMs: 0,
    peakRssBytes: 0,
    peakHeapBytes: 0,
    filesTotal: 0,
    resolveErrors: 0,
    phases: {},
  };

  // Monorepo analysis writes SQLite state into the project by default
  // (CentralMaster uses "<root>/.nexiq/..."). Redirect to a temp dir so the
  // benchmark projects are not polluted. Cold runs get a fresh mkdtemp per rep
  // (owned and removed here), keeping reps independent. Warm runs use the
  // single dir run.ts created for the whole case, so later reps reuse the
  // SQLite cache; run.ts removes that dir after the last rep. With
  // persist=false no DBs are written and no temp dir is needed.
  let tmpDir = "";
  let ownsTmpDir = false;
  if (persist) {
    if (args.cacheDir) {
      tmpDir = args.cacheDir;
      fs.mkdirSync(tmpDir, { recursive: true });
    } else {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-bench-"));
      ownsTmpDir = true;
    }
  }
  const phases = result.phases;

  sampler.start();
  const start = performance.now();
  try {
    const graph = await analyzeProject(args.root, {
      fileWorkerThreads: args.fileWorkerThreads,
      packageConcurrency: args.packageConcurrency,
      packageDbDir: tmpDir ? path.join(tmpDir, "packages") : undefined,
      centralSqlitePath: tmpDir ? path.join(tmpDir, "workspace.sqlite") : undefined,
      persist,
      onPhase: (phase, ms) => {
        phases[phase] = (phases[phase] || 0) + ms;
      },
    });
    result.durationMs = performance.now() - start;
    result.filesTotal = graph.files ? Object.keys(graph.files).length : 0;
    result.resolveErrors = Array.isArray(graph.resolve)
      ? graph.resolve.length
      : 0;
  } catch (error) {
    result.durationMs = performance.now() - start;
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    sampler.stop();
    // process.resourceUsage().maxRSS is the kernel-tracked peak RSS for this
    // process lifetime, in KILOBYTES. Unlike the starved setInterval sampler
    // it cannot miss a peak reached during synchronous analysis.
    result.peakRssBytes = process.resourceUsage().maxRSS * 1024;
    result.peakHeapBytes = peakHeap;
    // A shared warm-run dir belongs to run.ts and is removed after the last
    // rep; only a per-rep dir is cleaned up here.
    if (ownsTmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCase()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
