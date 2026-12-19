# @nexiq/analyser

## 1.2.0

### Minor Changes

- 411313b: feat(analyser): persist dynamic import() targets as `dynamic-import` relations
  
  `get_change_impact` follows the file-level edge into dynamically loaded modules,
  and `find_unused_exports` suppresses exports of dynamically imported files.
  Package DB schema bumps to v13; older caches are dropped and re-analyzed once.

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
- 0b09fe9: fix(analyser): resolve import targets against analysed file keys
  
  Import and dynamic `import()` targets were probed only with `fs.existsSync`.
  On case-insensitive volumes (macOS APFS) that matched `Lazy.tsx` while probing
  `lazy.tsx`, persisting a target that is not an analysed file key; on
  case-sensitive volumes a same-name file with a different case could win.
  Resolution now checks the package's analysed paths first (exact, then an
  unambiguous case-insensitive match) and keeps the on-disk probe only for files
  outside the analysed set. Worker sessions receive the same key list.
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
- d0c8a7c: Resolve cross-package imports through `export *` / `export type *` barrels. A name re-exported by a barrel looked undeclared to the merge, so the import was reported as `No matching export found`; on OpenChamber that was 164 cross-package imports (now 3). The package handoff now carries each file's star targets, and the merge accepts an export reached through the barrel's transitive closure, indexed under every subpath form the resolver accepts.
- ac54000: Link a component loaded through a statically visible `import()` to the
  component that renders it. `useOnDemandComponent` (and any other hook that
  takes a component loader argument) records the imported component, and the
  graph gains a `render` edge from the loaded component to its host, so
  lazy-loaded dialogs and panels appear in the component graph instead of
  vanishing. Loaders that are closures or factory products stay unlinked.
- 2a75b5d: Resolve hook calls read from aliased dynamic imports, keep dotted file names such as
  `./descriptor.fixture` intact during import resolution, and stop retrying hook calls
  bound to a local value (a hook returning a hook, a context value). OpenChamber corpus:
  31 hook and 3 cross-package resolve errors left, down from 36.
- 4c83249: Record destructured dynamic imports (`const { useX } = await import("./mod")`)
  as named imports, so hook calls and other import-based resolution reach the
  loaded module instead of staying unresolved. OpenChamber: unresolved hook calls
  43 → 31 across 8,580 files.
- 0b6ec77: Keep props and state types resolvable when they reference an external type (`React.ReactNode`, library types) instead of failing the whole type and reporting an unresolved `comPropsTsType` task.
- c581103: feat(analyser): re-traverse index-tier files on demand
  
  The index tier added in the previous release records only imports, exports and
  top-level declarations. `deepenFiles` re-traverses a chosen set of files with
  the full visitor set and replaces their stored rows, so a warm session can pay
  for the handful of files a query actually needs (2.6% of a large repo in
  scripted coverage) instead of the whole corpus.
  
  - `AnalyzeProjectOptions.tier` replaces the `NEXIQ_LAZY_INDEX` environment
    flag (`"index"` | `"full"`, default `"full"`). The flag no longer does
    anything; pass the option instead.
  - `files.analysis_tier` records whether a row is `index` or `full`
    (`ANALYSIS_SCHEMA_VERSION` 18). A full run re-analyses rows left at `index`
    instead of skipping them as unchanged, and an index run keeps an existing
    full row rather than downgrading it. Existing caches are dropped and rebuilt
    once on upgrade.
  - `deepenFiles` deletes the edges owned by the files it re-traverses before
    writing new ones, and a full re-analysis does the same for the files it
    re-analysed. Edges are keyed by content and written with an upsert, so before
    this a component that stopped rendering another one kept a stale `render`
    edge in the stored graph forever (#233).
  - A resident (`reuse`) package now refreshes the fingerprint it deepened each
    file at, so a changed file is traversed again on the next call, and refuses
    concurrent use instead of interleaving two traversals on one `ComponentDB`.
- 282dd97: Add an index-only analysis tier behind `NEXIQ_LAZY_INDEX=1`: imports, exports, top-level declarations and TS types only, with no JSX, render, usage or block-scope work. Off by default and unused by the pipeline until the deepen path lands.
- 9ade0e9: Speed up workspace cross-package import resolution by indexing each package's handoff exports by name and normalised subpath instead of scanning the whole export array per distinct import. Warm merge on the 15k-file synth fixture: 4.4 s -> 1.3 s, `crossPackageResolve` 3.2 s -> 0.17 s; golden dumps are unchanged.
- be7ba6d: Resolve hooks and props for components declared inside another function: a
  JSX-returning function declaration is a component at any depth, props lookup
  walks nested scopes, and hook calls in plain helpers no longer queue a resolve
  task that can never succeed.
- 465c884: Exclude nested workspace packages from their parent package's file set. A package that contains another workspace package no longer analyses the nested package's files, so one canonical path cannot land in two package DBs (which made `golden:dump` abort with `duplicate canonical path`) and the parent no longer pays to analyse the same file twice (#209).
- f2bab5e: fix(analyser): do not abort when a resolve target belongs to a nested package
  
  A `comAddHook` resolve task can name a file that a nested workspace package
  owns, so the package-local `ComponentDB` never loads it. `FileDB.getImport`
  asserted on the missing file and killed the whole analysis (OpenChamber:
  `File not found: /ui/src/hooks/useRouter.ts`).
  
  The lookup now returns `undefined` — "no import recorded here" — so the task
  ends as an ordinary resolve miss instead of taking the run down.
- bad4b12: Do not queue resolve tasks for React hooks called as member expressions (`React.useId()`, `React.useSyncExternalStore()`); they are React builtins, not unresolved workspace hooks.
- 49e1240: fix(analyser): stop relations from losing file_id/data_json and duplicating every run (#75)
  
  Package DB schema bumps to v12; older package caches are dropped and re-analyzed once.
- 45ed657: Speed up per-usage scope resolution by indexing child scopes and function spans per scope, replacing the per-query scan of every variable with a binary search.
- e878cff: fix(analyser): scan symlinked project roots
  
  `getFiles` now resolves the scanned directory with `fs.realpathSync` before
  passing it to `fast-glob`, so a project opened through a symlink is analysed
  instead of producing zero files.
- 9c55bb5: fix(analyser): scale the worker task timeout with batch size
  
  A cold batch containing generated or very large files could exceed the fixed
  60s per-task watchdog. Every timeout permanently retired a worker, its retry
  usually timed out too, and the package drained serially on large workspaces.
  The bound is now `60s + 2s per file` (a 32-file batch gets 124s) and
  `NEXIQ_TASK_TIMEOUT_S` overrides the base in whole seconds; `0` disables the
  watchdog. Retry, retirement and serial-fallback behavior is unchanged.
  
  Fixes #172
- d83f1c9: fix(analyser): drain pending work when a task timeout retires the last worker
  
  `WorkerPool.onTaskTimeout` requeued a timed-out batch for retry after retiring
  its worker, but when no worker remained nothing dispatched the queue and queued
  entries carry no timer until dispatch — their promises hung forever. In the
  forked analysis path this left the child alive with an unsettled
  `analyzeProject`, so the parent timed out.
  
  Retiring the last worker now takes the same end-state as total worker loss:
  the timed-out batch and the queue go to the serial fallback when one is
  registered, or are rejected otherwise. With workers remaining, retry behavior
  is unchanged.
- 6c70c6a: Scale the per-thread worker heap from the analysis budget instead of clamping
  to 192 MB, and fall back to serial in-process analysis when a worker pool dies
  so queued files are analyzed instead of silently rejected. Fixes #157.
- c73b427: Resolve props types imported from another workspace package. Import declarations store
  the resolved target path (`../sdk/src/index.ts`), so the same-scope dependency check
  never matched and every such type reference stayed unresolved.
- Updated dependencies [ac54000]
- Updated dependencies [c581103]
- Updated dependencies [33e8e07]
- Updated dependencies [0eff69a]
- Updated dependencies [9407efc]
- Updated dependencies [49e1240]
  - @nexiq/shared@1.2.0
