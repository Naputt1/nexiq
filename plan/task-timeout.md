# Batch-scaled worker task timeout (issue #172)

## Problem

`packages/analyser/src/workerPool.ts` used a hard-coded
`TASK_TIMEOUT_MS = 60_000` watchdog per worker batch. During a cold analysis of
a 9,192-file workspace (ui = 4,905 files) that bound fired repeatedly:

```
[WorkerPool] Task timed out on Worker 2 (retries left: 1). Retiring worker.
[WorkerPool] Task timed out on Worker 1 (retries left: 0). Retiring worker.
[WorkerPool] worker pool died (Task timed out); falling back to serial analysis for 32 remaining files
```

A batch containing a generated or very large source file can exceed 60s on a
cold cache. Each timeout permanently retires a worker, its retry usually times
out too, and the package drains serially — correct (#157) but needlessly slow.
The bound was neither size-aware nor tunable.

## Decision

- **Bound scales with the batch.** `taskTimeoutMs(batchFileCount)` returns
  `baseSeconds * 1000 + batchFileCount * 2_000`. The default base is 60s, so
  small batches stay at ~60s and the largest per-package batch (32 files, from
  `PackageMaster.getBatchSize`) gets 124s. A hypothetical 500-file batch gets
  1,060s, so it cannot trip. The 2s per-file allowance is >250x the measured
  aggregate cold parse+traverse cost (~7ms/file: 4,905 files in 35.4s, #156)
  while still covering one very large file in a normal batch.
- **Env-tunable per call.** `NEXIQ_TASK_TIMEOUT_S` overrides the base in whole
  seconds, following the `NEXIQ_ANALYSIS_TIMEOUT_S` parsing in
  `packages/server/src/projectManager.ts`: `0` disables the watchdog, invalid,
  negative or fractional values keep the 60s default.
- **Retry/retire/fallback unchanged.** Only the delay passed to `setTimeout` in
  `nextTask` changes; `onTaskTimeout`, retries and the serial fallback are
  untouched. When the watchdog is disabled no timer is set at all.
- `taskTimeoutMs` is exported so tests can assert the formula directly.

## Tests

- `packages/analyser/src/workerPool.test.ts`
  - `taskTimeoutMs`: default 60s + 2s/file (0/1/32/500 files), custom base,
    `0` disables, and invalid values (`""`, `abc`, `-1`, `1.5`, `Infinity`,
    `NaN`) fall back.
  - Fake-timer integration: a 10-file batch is not retired at 60s (the old
    constant), retires at 80s, and the retry gets the same scaled bound before
    the task rejects.
  - `NEXIQ_TASK_TIMEOUT_S=0`: a hanging task survives a simulated day; only
    pool termination rejects it.

## Verification

- `cd packages/analyser && pnpm vitest run src/workerPool.test.ts
  src/memory.test.ts src/packageMaster.test.ts` — 3 files, 39 tests passed.
- Root `pnpm typecheck`, eslint on the touched files.

## Status

- [x] Scaled, env-tunable `taskTimeoutMs`
- [x] Unit + fake-timer timeout tests
- [x] Plan and changeset
- [ ] Out of scope: profiling cold parse of generated files; batch size policy
