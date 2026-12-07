# plan/pool-strand-promises.md — worker pool timeout retirement must not strand promises

Status: implemented on `fix/pool-strand-promises` for issue #173 (root cause of
#171).

## Problem

`WorkerPool.onTaskTimeout` retired a hung worker by splicing it out of
`this.workers`, then either requeued its entry for retry (`retriesLeft > 0`) or
rejected just that entry. Nothing checked whether any worker remained to
dispatch the queue.

Queued entries have no timeout timer until they are dispatched (`nextTask`
arms it together with `postMessage`). So once the last worker was retired:

- a requeued retry entry had no dispatcher and no timer → its promise never
  settled;
- other queued entries had the same fate, because `nextTask` finds no idle
  worker.

`onWorkerDied` already handled this end-state: when `workers.length === 0` it
drained the in-flight entry plus the queue to `serialFallback` (issue #157), or
rejected them when no fallback was registered. `onTaskTimeout` did not.

## Evidence chain (#171 → #173)

- #171: cold `openProject` on the 9,192-file OpenChamber corpus hung only in the
  forked path (parent timeout at 600/900/1800s) while the same corpus completed
  in-process (serial and worker runs).
- Live `sample` of the hung fork child at t+8 min: event loop alive, all JS idle,
  only 2 of 10 worker threads left, both parked. No task, GC or babel work.
- Per-package `analysis_runs` rows were written before the wedge, so the worker
  pool — not parsing or merging — was the last thing running.
- The only state that matches "promises pending, no work scheduled" is the
  timeout-retirement path above; #173 was filed from unit inspection of it.
- In the fork child the hang is fatal: `analyzeProject` never resolves, nothing
  calls `process.exit`, and the parent's analysis timeout fires.

## Invariant

Every pending `runTask` promise must always be in exactly one of these states:

1. dispatched to a live worker that will either answer or fire
   `onTaskTimeout`;
2. queued behind a live worker whose own task will answer or time out and
   therefore call `nextTask` / retire;
3. handed to the serial fallback, which settles it after analyzing its files;
4. rejected.

No promise may wait with neither a dispatcher nor a timer.

Why the remaining paths preserve it: a dispatched task always has a timer.
`onWorkerMessage` and both retirement paths call `nextTask` (or drain), and
`runTask` calls `nextTask` immediately, so an idle worker and a non-empty queue
cannot coexist while nothing is scheduled. Retries decrement `retriesLeft`, so
each entry can time out at most once more; with workers remaining an exhausted
retry rejects, and each retirement either leaves a dispatching worker or drains
everything. The state space is finite and every terminal transition settles the
promise.

## Fix

- Extracted `drainEmptyPool(err, inFlight, exhaustedMessage)`: splices the
  queue, prepends the in-flight entry, calls `fallbackToSerial` when a fallback
  is registered, otherwise clears timers and rejects the in-flight entry (with
  `err`) and every queued entry (with the exhaustion message).
- `onWorkerDied`'s `workers.length === 0` branch now calls the helper, keeping
  its existing behavior and messages ("WorkerPool exhausted: all workers have
  crashed").
- `onTaskTimeout` now checks `workers.length === 0` after retiring and, if so,
  calls the helper with `Error("Task timed out")` and the message "WorkerPool
  exhausted: all workers have been retired". With workers remaining it keeps
  today's retry-requeue + `nextTask()` behavior; an exhausted retry still
  rejects directly.
- Retry counts, `TASK_TIMEOUT_MS`, retirement (splice, no re-spawn) and
  `onWorkerDied`'s live-worker behavior are unchanged.

## Tests

In `workerPool.test.ts`, a new `WorkerPool task timeout retirement` block uses
fake `setTimeout`/`clearTimeout` and a worker script that never answers a batch:

1. one worker, retries left, three batches → the timeout retires the last
   worker; fallback receives every file in order and all promises resolve with
   `serialFallback: true` (red-first: failed on pre-fix code in 5 ms);
2. same without a fallback → in-flight rejects `Task timed out`, queued batches
   reject "WorkerPool exhausted: all workers have been retired" (pre-fix:
   nothing settled; asserted without awaiting the hung promises);
3. three workers, retry exhausted while one worker remains → rejects
   `Task timed out`, no fallback, pool still alive;
4. two workers, retry re-dispatched to the last worker, a new batch queued
   behind it → last retirement drains both to the fallback;
5. two workers without a fallback, both time out; the requeued entry still
   carries its expired timer in the queue → drain clears it and rejects both.

Red-first evidence: tests 1, 2 and 4 failed on pre-fix code in 3–5 ms each with
`expected [] to deeply equal …` (fallback never called / nothing rejected) —
they fail fast rather than hanging because none of them awaits the stranded
promise.

## Verification

- `pnpm vitest run src/workerPool.test.ts src/packageMaster.test.ts` — 18
  passed (14 in `workerPool.test.ts`, including the 5 new ones).
- Coverage of `workerPool.ts`: every statement/branch added by this change is
  covered. Remaining uncovered lines are pre-existing (`spawnWorker` dev/tsx
  branches, stdout/stderr piping, `worker_ready`, `getStartupMs`, `configure`
  exhaustion, `terminate` internals) plus the pre-existing duplicate-timeout
  guard in `onTaskTimeout`.
- `pnpm typecheck` (root) and ESLint on the touched files.

## Out of scope / nearby observations

- Retired workers are spliced out of the pool but their thread is never
  terminated. A hung worker therefore keeps its thread alive (and the process
  busy) after retirement. Not changed here to keep retire semantics untouched;
  worth a separate issue.
- `onTaskTimeout` does not reject a `configureWaiter` for the retired worker,
  unlike `onWorkerDied`. `configure` is only called between packages, so a
  task timeout during configure should not happen; left unchanged.
- `WorkspaceWorkerPool.acquire` replaces a dead pool, so a drained pool does
  not poison later packages.
