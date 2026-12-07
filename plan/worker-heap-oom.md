# plan/worker-heap-oom.md — worker pool heap budget and serial fallback

Status: implemented on `fix/worker-heap-oom` for issue #157.

## Problem

`WorkerPool` gave every thread `resourceLimits.maxOldGenerationSizeMb` from
`clamp(totalMB / 32, 192, 384)` (or `NEXIQ_WORKER_HEAP_MB`). On a 4,905-file
package at `NEXIQ_ANALYSIS_HEAP_MB=2048` that meant ~192 MB per thread. Workers
died with `ERR_WORKER_OUT_OF_MEMORY`, the pool rejected 29 queued batches
("All workers have died. Rejecting 29 queued task(s)."), and `analyzeProject`
still resolved with 7,356 of 9,192 files. The serial/fork path completed the
same package in 35.4 s, so the budget belonged to the per-thread limit.

## Decisions

- **Derive the per-thread limit from the analysis budget.** `readWorkerHeapMB`
  reads the same `NEXIQ_ANALYSIS_HEAP_MB` parent budget the fork path uses and
  returns `clamp(parentHeap / threadCount, 256, 2048)` MB.
  `NEXIQ_WORKER_HEAP_MB` still overrides explicitly. No new environment
  variables.
- **Keep one source of truth.** `computeWorkerHeapMB` is a pure function used
  by both `readMemoryBudget()` (reported diagnostics) and the live pool, so the
  numbers cannot drift.
- **Never drop a batch for infrastructure failure.** If the last worker dies
  with queued/in-flight batches, `WorkerPool` calls a synchronous
  `SerialFallback` for those files, logs one stderr line with the worker error
  code, and settles the batches with an empty `serialFallback` response.
  `PackageMaster` analyzes those files in-process and skips the empty merge.
- **Cover partial failures too.** A rejected batch while other workers survive
  is analyzed serially by `PackageMaster`; files missing from a batch response
  are collected and analyzed serially instead of being marked
  `worker_runtime`. A `WorkspaceWorkerPool` replaces a pool that lost all its
  workers so later packages still get threads.
- **Per-file errors stay per-file.** Only pool/infrastructure failures fall
  back; a genuine parse error still goes through the existing
  `failed_parse`/`failed_extract` path and is counted in `filesFailed`.

## Progress

- [x] `src/memory.ts`: `computeWorkerHeapMB`, `readWorkerHeapMB`, new 256 MB
      floor / 2048 MB ceiling, shared with `readMemoryBudget`.
- [x] `src/workerPool.ts`: per-pool heap budget, `SerialFallback`, serial drain
      on total worker loss, `serialFallback` responses, `isAlive` /
      `setSerialFallback`, dead-pool replacement in `WorkspaceWorkerPool`.
- [x] `src/packageMaster.ts`: extracted `analyzeSerially`, wired it to the pool,
      serialized rejected/missing batches, one fallback log per package.
- [x] `src/types.ts`: `FileBatchResultMessage.serialFallback`.
- [x] Tests: `memory.test.ts` budget cases, `workerPool.test.ts` fallback and
      OOM/drain/workspace cases, `packageMaster.test.ts` end-to-end fallback.
- [x] Plan and changeset.

## Verification

- Focused: `pnpm vitest run src/memory.test.ts src/workerPool.test.ts
  src/packageMaster.test.ts` — 28 passed.
- Full analyser: `pnpm test:analyze --force` — 43 files passed, 1 skipped;
  364 tests passed, 13 skipped.
- `pnpm typecheck` green; ESLint clean on the touched files.
- New fallback/budget lines covered; remaining uncovered lines are pre-existing
  branches (`onTaskTimeout`, `getStartupMs`, `maybeGc`).

## Next steps

- Re-run the 9,192-file OpenChamber probe (issue #157) at
  `NEXIQ_ANALYSIS_HEAP_MB=2048` and record wall time plus file count.
- Consider whether `TASK_TIMEOUT_MS = 60_000` is too low for very large files
  on cold caches; it was out of scope here.
