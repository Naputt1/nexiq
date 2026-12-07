# Env-tunable analysis timeout + workspace-merge progress (issue #156)

## Problem

A first cold open of a 9,192-file, 27-package workspace through
`ProjectManager.openProject` failed with `Analysis timed out after 600s`, the
hard-coded bound in `forkAndAnalyze`'s fork race
(`packages/server/src/projectManager.ts`). The per-package analyses inside the
worker had all finished by t+65s (`analysis_runs`: ui 4,905 files in 35.4s,
web 1,739 in 19.3s, sdk 175 in 3.2s), so the worker spent >535s in the
post-package workspace phase (central-master merge, cross-package resolve, run
finish) with no output the parent could see. A retry with warm package DBs
succeeded in 145.3s; warm opens take 2.0-2.6s.

## Decision

- **Timeout is env-tunable.** `readAnalysisTimeoutMs()` reads
  `NEXIQ_ANALYSIS_TIMEOUT_S` per call, matching the existing
  `NEXIQ_WATCHER_DEBOUNCE_MS` / `NEXIQ_MAX_OPEN_PROJECTS` pattern in the same
  file. Default 600s; positive whole seconds are accepted; `0` disables the
  watchdog (a very large monorepo can legitimately outlive any fixed bound in
  the merge, and killing it discards completed package work); negative or
  non-integer values fall back to 600s rather than silently disabling it.
- **Timeout errors are attributable.** The rejection names the elapsed
  seconds, the configured limit, the analysed root, and the last 500 chars of
  the child's stderr buffer (already collected in `stderrBuf`), with an
  explicit `(no stderr output)` when the child printed nothing.
- **The child reports workspace progress on stderr.** `centralMaster.ts`
  writes three lines in the workspace path only: packages analysed (elapsed),
  cross-package resolution done (elapsed), and finishing run (elapsed). The
  parent captures that stderr, so the tail now appears in a timeout error.
  These are not per-package lines.
- A helper (`secondsSince`) formats elapsed wall time to one decimal.

## Tests

`packages/server/src/projectManager.test.ts`:

- `readAnalysisTimeoutMs`: unset/empty → 600s, positive whole seconds,
  `0` → disabled, and invalid values (`abc`, `-1`, `1.5`, `Infinity`, `NaN`)
  → 600s.
- Fork timeout with fake timers: a hanging fake worker rejects with elapsed,
  limit, root path and the stderr tail; a silent worker reports
  `(no stderr output)`; `0` leaves the worker running until it exits.

`packages/analyser/src/monorepo_collision.test.ts` (closest existing test that
runs `CentralMaster.analyzeWorkspace`) exercises the new stderr lines.

## Verification

- `packages/server`: `pnpm vitest run` — 12 files, 354 tests passed.
- `packages/analyser`: `pnpm vitest run src/monorepo_collision.test.ts` — 1
  file, 1 test passed.
- Root `pnpm typecheck`, eslint on the touched files.

## Status

- [x] Env parsing helper + timeout diagnostics
- [x] Workspace-phase stderr progress
- [x] Tests
- [ ] Out of scope: profiling/optimising the cold workspace merge itself
