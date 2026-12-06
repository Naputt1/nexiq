# Worker no-op output detection (issue #111)

## Problem

`ProjectManager.runAnalysisWorker` treated a worker exit `code === 0` as
success and then, if the requested graph cache was missing/stale, silently
returned `{} as JsonData`. A worker that never ran the analysis (the #96 class
of bug: entry-guard mismatch) therefore looked like a successful analysis with
an empty graph. Worse, the worker-failure path (`catch` around the exit pivot)
also logged and returned an empty graph, so every worker failure degraded
silently.

## Decision

A successful worker exit must be backed by fresh output:

- Mirror the worker's own output-mode precedence
  (`resolveWorkerGraphOutput` in `analysis-worker.ts`):
  `sqlitePath` → `"sqlite"`, else `cacheFile` → `"file"`, else `"memory"`.
  Checking `cacheFile` first would be wrong when both are supplied, because in
  "sqlite" mode the worker deliberately does not write the cache file.
- In sqlite mode require `sqlitePath` to exist with
  `mtimeMs >= workerStartMs` (the freshness convention the cache-file read
  already used). The analyser writes an `analysis_runs`/`workspace_runs` row on
  every run, including a warm no-change run, so a successful analysis always
  advances the DB mtime.
- In file mode require `cacheFile` with the same freshness rule, then parse it.
  A fresh but unreadable/unparsable file is also a failure.
- Missing/stale output throws an `Error` naming the analysed path, the expected
  output file, and the worker start time (ISO 8601), after logging the same
  message. `openProject` already propagates rejections, so the MCP error path
  sees the failure instead of a usable-looking empty graph.
- Worker failure (non-zero exit, fork error, 600s timeout) now rethrows after
  logging instead of returning `{}`. The old behaviour was the same silent
  failure this issue is about, and mixing "throw on no output" with "return
  empty on crash" would be inconsistent. Timeout value/mechanism unchanged.
- Memory mode (neither output path) is not reachable through
  `forkAndAnalyze`: `_openProjectInternal` always passes `sqlitePath`. No
  warning/special case is added; the final `return {}` remains as the
  pre-existing contract for a direct call only.

## Tests

In `projectManager.test.ts`, using the existing `fork` mock and calling the
private `runAnalysisWorker` directly (so the VITEST in-process path stays
untouched):

- exit 0 + fresh cache file → parses and returns the graph;
- exit 0 + missing cache file → rejects, message names project path/output;
- exit 0 + stale cache mtime → rejects;
- exit 0 + fresh sqlite → resolves `{}`;
- exit 0 + missing/stale sqlite → rejects;
- exit 0 + unparsable fresh cache file → rejects;
- non-zero exit → rejects;
- memory mode → resolves `{}` (unchanged).

## Status

- [x] Regression tests written (red on pre-fix code for missing/stale output)
- [x] Implementation
- [x] `pnpm vitest run` (packages/server), root `pnpm test`, `pnpm typecheck`,
      `pnpm lint`
- [x] Changeset for `@nexiq/server` (patch)

## Out of scope

`analysis-worker.ts`'s entry guard was fixed in #112; not touched here.
