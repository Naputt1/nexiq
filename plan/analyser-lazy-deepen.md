# Analyser two-tier: index + deepen on read

Status: in progress. Branch `perf/analyser-lazy-deepen` (based on `282dd97`, the
merged index tier #227).

## Why

Cold analysis of a large workspace (OpenChamber, 8,586 files) takes ~60–86 s
while a warm open is ~1 s. Measurement showed a session touches ~2.6 % of files
(226/8,586 over 34 scripted calls), so building only an index tier first and
refilling files on demand can cut the first answer to ~28 s.

The index tier alone is merged (#227, off by default). It is not user-facing:
nothing wires it yet.

## Steps

- [x] Index-only tier (imports/exports/top-level declarations/TS types).
- [x] Deepen path that refills one file's full analysis into an index DB,
      proven byte-identical to a full run (8,586 files, 0 diffs).
- [x] Resident reuse across deepen calls (package loaded once).
- [x] Reviewable deepen PR: rebased onto main, resident-reuse corrections.
- [x] Per-file tier marker in the schema (`files.analysis_tier`, schema v18) so
      tools can report completeness instead of silently answering from a
      partial graph. A full run re-analyses index rows instead of skipping them.
- [x] Replace `saveEdges` ghost-edge behaviour: delete the deepened files' old
      edges before upserting the new ones (`SqliteDB.deleteEdgesForFiles`).
      The same delete now runs on every full re-analysis (#233), so a warm run
      no longer keeps a render edge the new tree dropped.
- [x] Explicit `tier` option through `analyzeProject` (no env-var selection).
- [x] Tests: reuse, refresh, mismatch errors, busy refusal, failed file, imports
      context incl. ghost edges, stale context rows, empty targets, and a warm
      re-analysis (full path) matching a cold one after a render is removed.
- [ ] Server integration (follow-up PR): per-package resident in
      `projectManager`, tier-0 fast path on cold cache + large project,
      deepen-on-read for tools that need deep data, completeness in responses.
      This PR is analyser-only: the index graph must not reach MCP answers
      before on-demand deepening and graph patching exist.
- [x] Evidence: `gate` rerun on OpenChamber after the rebase (numbers below).
- [ ] Multi-session coverage data (not one scripted session).

Scripts `bench.ts`, `gate.ts`, `resident.ts` used for these numbers ship under
`packages/analyser/scripts/lazy/`. They default to `benchmarks/projects/large`
and take `--root` for a bigger corpus.

## Measurements so far

| | value |
|---|---|
| index cold (OpenChamber, load 3.6) | 28.1 s, 471 MB |
| full cold (same run) | 80.6 s |
| deepen everything (same run) | 78.9 s (9.2 ms/file, 5.2 ms traverse-only) |
| index + deepen everything | 107 s — worse than one full run, as designed |
| exactness (last run, after the ghost-edge fix) | 8,598 files, 0 diffs, 0 pointers |
| resident narrow query | 77–237 ms (1–12 files) |
| per-call package load | +0.72–1.1 s per call |
| break-even coverage | ~48 % of files |
| scripted session coverage | 2.63 % (226/8,586, 34 calls) |
| gate re-run after rebasing onto #231 (load 7.4) | index 28.9 s / 471 MB, full 82.7 s, deepen-all 80.0 s, 0 diffs |

The 59.7 s full run measured before the rebase is not comparable; the numbers
above come from one gate run each and are internally comparable (index is
2.9× faster than full). Deepen-all being slower
than one full run is the reason deepen is per-query, not per-project.

## Correction that matters

A deepen call re-loads the package into `ComponentDB` today. Without a resident
package that is 0.8–1.2 s per call — more than the query. Deepening is therefore
only viable with a resident package cache in the server, which is why the
resident work is part of the substrate and not an optimisation.

## Server wiring (this branch)

`"analysisTier": "index"` in `nexiq.config.json` now reaches the analysis
worker, so a cold open stores index rows and answers queries by deepening the
files they are about.

- `ProjectDeepener` (`packages/server/src/deepen.ts`) holds every package
  database open, resolves a file path to its package, and deepens with
  `deepenFiles` in resident mode. Its outcome reports packages touched, files
  deepened and files that failed.
- `ProjectInfo` carries the resolved package list, the tier read from the rows
  (once, on first query, so opening costs no extra connection) and the lazily
  created deepener. A watcher re-analysis disposes the deepener and clears the
  cached tier, because it rewrote the databases under them.
- `findSymbol` deepens the files that declare the queried symbol (capped at 20
  per query) and re-reads, so props and declaration data come from full rows.
  Usage answers stay labelled `completeness: "partial"` with a reason, because
  render edges are stored by the *consumer* files.
- A full-tier project is untouched: no deepener, `completeness: "verified"`.

Measured on the deepened OpenChamber cache: a warm `analyzeProject` over it
returns in 1.12 s (0.80 s on the second run), so re-running analysis after
deepening is cheap; the resident deepener is still what keeps single queries at
query cost.

### What the index tier cannot answer yet

`relations` is empty at the index tier — render, hook and re-export edges are
all derived during the full traversal. Graph-wide tools therefore deepen every
remaining index file before answering (see the follow-ups below) rather than
serving missing edges from index rows.

## Follow-ups landed after the server wiring

- **`findSymbol` deepens importers.** The index tier stores import entities
  with the resolved `source` path, so the files that import a definition file
  are found from the root DB and deepened too (depth 1, capped at 200 per
  query). Usage answers are `verified` only when every importer was deepened
  in a single-package project; the 20-file definition cap, importer caps, and
  failed deepens all flip the answer to `partial` with a reason naming the gap.
  A per-package import index (built from every package DB's import entities,
  resolved against the known-file universe) later extended discovery to
  monorepos: consumers are found across packages, and usages are `verified`
  when discovery scanned every package DB completely.
- **Graph-wide tools deepen the reachable closure first.**
  `getComponentHierarchy`, `getRelations` (carrying
  `completeness`/`partialReason` like the other tools), `traceDataFlow`, and
  `getChangeImpact` deepen only the index-tier files reachable from their
  seeds — relation edges plus import hops in both directions, budgeted per
  query — instead of the whole project, so they never silently return missing
  edges from index rows and never pay a full deepening for a local question.
  Budget exhaustion, failed files, or unreadable package DBs flip the answer
  to `partial` with a reason naming the gap; unlocatable seeds fall back to
  deepening everything. `findUnusedExports` keeps deepen-everything because
  its candidates are global by construction.
- **Tier state is surfaced.** `check_project_status` reports `analysisTier`,
  `indexFiles`/`totalFiles`, and `deepenedFiles` for an open project, and the
  UI shows an "Index analysis" badge with the deepened counts. The deepener
  also keeps cumulative counters (`getStats()`: files deepened, deepen calls)
  so the default-on decision below has data to consume.
- **Deepening is chunked, observable, and cancellable.** `ProjectDeepener`
  works through planned files in chunks of 50, emitting a progress ping per
  chunk; the MCP layer forwards those as `notifications/progress` when the
  client supplies `_meta.progressToken` (absent token = no-op, via an
  AsyncLocalStorage context). `get_analysis_status` reports tier counts,
  session stats, and in-flight state; `cancel_analysis` stops a run between
  chunks — the triggering call answers `partial` for the unattempted files,
  which are counted as failed in the run outcome.

Still **opt-in** (`"analysisTier": "index"` in `nexiq.config.json`); flipping
the default waits on multi-session coverage data — how many files real
sessions touch versus the one scripted session's ~2.6%.

## Next

1. Run the OpenChamber scripted session at the index tier and record first-query
   latency and total server work; repeat across sessions for the default-on
   decision.
2. ~~Persisted deepen telemetry and the `fileTrace` coverage probe~~ — done:
   deepen counters persist to `<cache-db>.deepen-stats.json` beside the project
   cache DB (`getStats()` merges sidecar + session), and the probe landed in
   `packages/server/src/fileTrace.ts` behind `NEXIQ_TRACE_FILES=1` (output to
   `NEXIQ_TRACE_FILES_OUT` or `./.nexiq-file-trace.json` on exit). Decision gate
   for default-on: multi-session traces across real repos showing p95 touched
   files < 20% of the project, with sidecar totals confirming typical sessions
   deepen only a small fraction.
3. ~~UI: "Deepen all" button with progress~~ — done: `deepen_all` backend
   request (`DeepenAllResponse` in `@nexiq/shared`) with chunk progress streamed
   as `deepen_progress` → electron `deepen-progress` → Sidebar button state;
   tier/deepened counts also shown in Project Settings.
4. ~~Default-on decision~~ — evaluated, stays **opt-in**: the gate needs
   multi-session `NEXIQ_TRACE_FILES` data across real repos, and only one
   scripted session exists (2.6% of files touched). The probe and the
   persisted sidecars now landed (#246, #251, #248, #249, #252; nexiq-ui#84)
   are the instruments to collect the missing data; revisit flipping the
   default (index tier above a file-count threshold, config override
   unchanged) once several real sessions confirm p95 touched < 20%.

## Fast-path bake-off (2026-12-12)

Can the index tier skip @babel/traverse (or replace Babel)? Measured with
`packages/analyser/scripts/lazy/parseBench.ts` on the OpenChamber corpus
(8,598 files; `benchmarks/projects/large` is absent from this checkout, so
the corpus the earlier gate numbers came from was used directly). Two full
runs; stage ms below are run 2 (run 1 in parens where load variance matters):

| stage | ms |
| --- | --- |
| parse only (current options) | 1,984 |
| parse, per-extension plugin diet | 4,253 (2,433) — slower, rejected |
| parse + empty traverse | 13,696 (9,904) |
| parse + index traverse (today) | 19,531 (16,227) |
| parse + index traverse, `noScope` | 6,852 but 8,284/8,598 files crash on `path.scope` — rejected |
| parse + manual walk, no handlers | 3,146 |
| parse + manual walk, real index handlers (shim path) | 8,911 — **invalid, see conclusion** |
| oxc-parser `parseSync` only | 4,457, 0 errors — slower than Babel parse, rejected |

Findings:

- Traverse machinery, not parsing, is the floor at stage level: parse +
  empty traverse costs ~7.7–11.7 s over parse alone.
- `noScope` traverse is fast but every function-declaration file crashes on
  `parentPath.scope.block` (8,284/8,598 files) — rejected.
- Oxc rejected (parse slower than Babel here, 0 errors notwithstanding);
  tree-sitter not measured (needs a .wasm grammar build; known slower in
  Node). Plugin diet rejected (slower than current options both runs).

Conclusion (corrected 2026-12-13): the manual-walk stage above is
**invalid**. Merged visitors from `visitors.merge` explode into
`{ enter: fn[], exit: fn[] }` per node type, and the prototype only invoked
bare functions or a single `enter` function — so the real index handlers
never dispatched. The 8,911 ms measured shim construction, not handler
execution, and the "54% below traverse" claim built on it is withdrawn. The
bench dispatch is fixed in this PR so the stage measures honestly.

The walker was then implemented properly in the analyser (prototype
`ShimPath` with generated `isXxx` delegates, per-block binding collection
with shadowing, `scope.block`/`scope.path` synthesis, enter/exit dispatch)
behind the index tier only, and equivalence was proven end-to-end: the
corpus gate (`scripts/lazy/gate.ts`, OpenChamber corpus) produced a
byte-identical dump to the full-run reference (8,322 files, 0 differing,
0 missing, 0 extra, 0 differing pointers), a unit A/B test matched
traverse-vs-walker file data, and the analyser suite stayed green
(451 passed). But a paired end-to-end A/B on one dist, back-to-back with
fresh caches, measured the walker **slower**: index tier 30,569 ms with
the walker vs 28,168 ms with `@babel/traverse` (~8% slower, near-identical
cache sizes). Handler work plus shim overhead eats the traverse-machinery
saving, so the ≥30% adoption bar fails decisively.

**Not adopted.** Production keeps `@babel/traverse` at every tier; the
bench script (with fixed dispatch) and this record are the durable output.

Follow-up spike (2026-12-13): `traverse` with `noScope: true` at the index
tier was implemented behind `NEXIQ_DISABLE_NOSCOPE=1` as an escape hatch —
index handlers were made scope-null-safe (`enclosingScopeBlock` ancestry
fallback preferring the real scope when present, binding lookups guarded,
`resolveType` climbing parents from the anchor path instead of
`scope.path`). Equivalence held: corpus gate zero-diff over 8,322 files
(deepen-from-noScope-index == full run). But the saving is small because
scope crawling is only ~0.9 s of the stage once handlers actually run:
full-corpus stage 15,314 ms (noScope) vs 16,191 ms (scoped index traverse),
and a paired end-to-end A/B measured 33,098 ms vs 35,078 ms (~5%, inside
load noise; earlier index builds on this corpus ranged 28–45 s). Below the
~10% bar for permanent handler complexity plus index-tier fidelity drift
(bare-block scope approximation; spread-state/dynamic-loader bindings
degrade until deepened). **Not adopted** either; implementation reverted,
numbers recorded here. Remaining levers if cold-index latency matters
again: profile e2e phases first (stage sum ~19.5 s serial vs ~28 s e2e
parallel leaves SQLite/resolve/IPC overhead unaccounted), then handler
diet (`propExtractor`) or worker task batching, whichever the profile
indicts.
