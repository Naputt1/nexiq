# @nexiq/server

## 1.2.0

### Minor Changes

- 411313b: feat(analyser): persist dynamic import() targets as `dynamic-import` relations
  
  `get_change_impact` follows the file-level edge into dynamically loaded modules,
  and `find_unused_exports` suppresses exports of dynamically imported files.
  Package DB schema bumps to v13; older caches are dropped and re-analyzed once.
- a9d9d81: feat(server): find_unused_exports MCP tool — conservative unused-export candidates
- dd7d7f9: feat(server): get_change_impact MCP tool — transitive reverse impact over the relation graph
- 33e8e07: feat(server): deepen index-tier files when a symbol query needs them
  
  A project stored with `"analysisTier": "index"` now answers `get_symbol_info`
  from full data for the files that declare the symbol: the server keeps the
  package databases open, deepens those files once, and re-reads. Usage answers
  stay labelled `completeness: "partial"` while render edges live only in
  consumer files that have not been deepened, and a full-tier project behaves as
  before.

### Patch Changes

- d672689: fix(server): make the analysis-worker timeout tunable and attributable
  
  A cold open of a large monorepo could exceed the hard-coded 600s fork timeout
  in the post-package workspace merge, failing with no indication of where the
  worker was. `NEXIQ_ANALYSIS_TIMEOUT_S` now sets the limit (seconds, default
  600, `0` disables it), and a timeout error reports the elapsed time, the
  configured limit, the analysed root and the tail of the worker's stderr.
  
  The analyser worker also writes workspace merge progress (packages analysed,
  cross-package resolution done, finishing run) to stderr, so the parent's
  timeout diagnostics show which post-package phase was running.
- e878cff: fix(server): `get_change_impact` walks consumers, not dependencies
  
  The traversal now follows each relation in the direction that ends at the
  consumer, matching the analyzer's per-kind edge direction. Seeding on a symbol
  returns the components that render, import, or use it instead of its children.
- 552b533: feat(analyser): persist cross-package import relations; fix find_unused_exports cross-package blindness
  
  Cross-package imports (including tsconfig aliases and relative imports that
  leave a package) are now written to the importing package's `relations` table as
  `import` rows from the target export entity id to
  `symbol:import:<file>:<localName>`, using the same ids as the merged graph.
  No schema change.
  
  `find_unused_exports` now collects usage evidence across all root and workspace
  package DBs, so an export imported by another package is no longer reported
  unused. `get_change_impact` keeps its alias resolver: it remains necessary for
  same-package imports and barrels.
  
  Refs #109, #107.
- 7eb60f0: Deepening is chunked (~50 files per pass) with MCP `notifications/progress` reporting when the client supplies `_meta.progressToken`, so long on-demand deepens no longer run silent until the client timeout. New `get_analysis_status` tool reports stored tier counts, session deepen stats and in-flight state; new `cancel_analysis` tool stops an in-flight deepen between chunks (the triggering call answers partial for the unattempted files).
- d6816d9: Graph-wide tools (`get_component_hierarchy`, `get_relations`,
  `trace_data_flow`, `get_change_impact`) on index-tier projects now deepen
  only the files reachable from their seeds — following relation edges and
  import hops in both directions, within a per-query budget — instead of
  deepening the whole project first. Answers stay labelled partial when the
  closure cannot complete (budget exhausted, a file fails to deepen, or a
  package database cannot be read); projects whose seeds cannot be located
  at the index tier fall back to deepening everything. `find_unused_exports`
  keeps the deepen-everything behaviour because its candidates are global.
- d6410d9: Discover symbol consumers across all workspace packages on index-tier projects. Importer deepening in `findSymbol` now uses a per-package import index built from every package database (resolving stored import sources against candidate paths, workspace package names, and directory indexes) instead of only the root database, and deepens files through explicit per-package targets. Usage answers are reported verified only when every package database was scanned and no workspace import went unresolved.
- ddbf7a1: Persist deepen telemetry across sessions and land the opt-in file-coverage probe. Deepen counters now survive restarts in a `<cache-db>.deepen-stats.json` sidecar (`getStats()` and `get_analysis_status` report sidecar + session totals; a missing or corrupt sidecar starts at zero and is rewritten). The `fileTrace` instrumentation from the coverage investigation is now in-tree behind `NEXIQ_TRACE_FILES=1`: it records which files' analysis rows each tool call reads and writes a JSON summary on exit (`NEXIQ_TRACE_FILES_OUT` to override the path), providing the multi-session data the index-tier default-on decision needs. Both are inert when unused.
- 0eff69a: Graph-wide tools and symbol usages are trustworthy on index-tier projects: hierarchy, relations, change impact, data-flow trace, and unused-exports now deepen all remaining index files before answering instead of silently returning missing edges, and `findSymbol` also deepens the files that import the definition (found via the import entities the index tier stores) so usage lists can be reported `verified`. A failed or capped deepen flips the answer to `partial` with a reason. `get_relations` gains `completeness`/`partialReason` like the other tools, and project status reports the stored tier, index-file counts, and files deepened on demand.
- 9407efc: Add a `deepen_all` backend request for the UI's "Deepen all files" action. `ProjectManager.deepenAll` deepens every remaining index-tier file (chunked, cancellable via the existing analysis controls) and returns post-run tier counts plus cumulative deepen telemetry as a `DeepenAllResponse`. Chunk progress streams to the UI as `deepen_progress` messages during the run.
- 49e1240: fix(analyser): stop relations from losing file_id/data_json and duplicating every run (#75)
  
  Package DB schema bumps to v12; older package caches are dropped and re-analyzed once.
- 62e7d21: feat(server): unused-export candidates carry verification evidence
  
  `find_unused_exports` candidates now include an `evidence` object: the
  declaration site, how many incoming relation rows were examined, files
  searched, and any used near-miss names. High-confidence candidates with clean
  evidence can be answered directly; medium/low candidates still need a grep.
- 54f152c: fix(server): debounce + single-flight watcher re-analysis; expose lastRunAt/stale on get_workspace_info
- 2bde270: fix(server): worker entry guard handles paths with spaces and symlinks
  
  The forked analysis worker compared `import.meta.url` against
  `` `file://${process.argv[1]}` ``, which is false for percent-encoded paths
  (spaces) and realpath-resolved paths (symlinked directories). In those
  checkouts the worker exited 0 without running `main()`, so analysis silently
  yielded an empty graph. The guard now compares file URLs and falls back to
  `fs.realpathSync` on both sides.
- becadc7: fix(server): fail loudly when the analysis worker exits without fresh output
  
  A worker that exits `0` without running the analysis (the #96 entry-guard
  class of bug) was treated as a successful run: the parent read no fresh cache
  file and returned an empty graph, silently, so every tool answer was wrong.
  A successful exit now requires the output the worker was asked to produce — a
  `cacheFile` or `sqlitePath` with an mtime at or after the worker start — and
  otherwise logs and throws an error naming the analysed path, the expected
  output file, and the worker start time. Worker crashes, fork errors, and the
  600s timeout now propagate to the caller instead of returning an empty graph
  too, so `open_project` fails visibly rather than serving an empty analysis.
- Updated dependencies [d672689]
- Updated dependencies [0b09fe9]
- Updated dependencies [552b533]
- Updated dependencies [d0c8a7c]
- Updated dependencies [ac54000]
- Updated dependencies [2a75b5d]
- Updated dependencies [4c83249]
- Updated dependencies [411313b]
- Updated dependencies [0b6ec77]
- Updated dependencies [c581103]
- Updated dependencies [282dd97]
- Updated dependencies [33e8e07]
- Updated dependencies [0eff69a]
- Updated dependencies [9407efc]
- Updated dependencies [9ade0e9]
- Updated dependencies [be7ba6d]
- Updated dependencies [465c884]
- Updated dependencies [f2bab5e]
- Updated dependencies [bad4b12]
- Updated dependencies [49e1240]
- Updated dependencies [45ed657]
- Updated dependencies [e878cff]
- Updated dependencies [9c55bb5]
- Updated dependencies [d83f1c9]
- Updated dependencies [6c70c6a]
- Updated dependencies [c73b427]
  - @nexiq/analyser@1.2.0
  - @nexiq/shared@1.2.0
  - @nexiq/extension-sdk@1.1.1

## 1.0.4

### Patch Changes

- Updated dependencies [41543d6]
  - @nexiq/extension-sdk@1.0.7
  - @nexiq/analyser@1.0.1

## 1.0.3

### Patch Changes

- Updated dependencies [d9a3b3b]
  - @nexiq/extension-sdk@1.0.6
  - @nexiq/analyser@1.0.1

## 1.0.2

### Patch Changes

- Updated dependencies
  - @nexiq/extension-sdk@1.0.5
  - @nexiq/analyser@1.0.1
