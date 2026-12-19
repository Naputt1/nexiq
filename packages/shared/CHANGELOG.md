# @nexiq/shared

## 1.2.0

### Minor Changes

- 33e8e07: feat(server): deepen index-tier files when a symbol query needs them
  
  A project stored with `"analysisTier": "index"` now answers `get_symbol_info`
  from full data for the files that declare the symbol: the server keeps the
  package databases open, deepens those files once, and re-reads. Usage answers
  stay labelled `completeness: "partial"` while render edges live only in
  consumer files that have not been deepened, and a full-tier project behaves as
  before.

### Patch Changes

- ac54000: Link a component loaded through a statically visible `import()` to the
  component that renders it. `useOnDemandComponent` (and any other hook that
  takes a component loader argument) records the imported component, and the
  graph gains a `render` edge from the loaded component to its host, so
  lazy-loaded dialogs and panels appear in the component graph instead of
  vanishing. Loaders that are closures or factory products stay unlinked.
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
- 0eff69a: Graph-wide tools and symbol usages are trustworthy on index-tier projects: hierarchy, relations, change impact, data-flow trace, and unused-exports now deepen all remaining index files before answering instead of silently returning missing edges, and `findSymbol` also deepens the files that import the definition (found via the import entities the index tier stores) so usage lists can be reported `verified`. A failed or capped deepen flips the answer to `partial` with a reason. `get_relations` gains `completeness`/`partialReason` like the other tools, and project status reports the stored tier, index-file counts, and files deepened on demand.
- 9407efc: Add a `deepen_all` backend request for the UI's "Deepen all files" action. `ProjectManager.deepenAll` deepens every remaining index-tier file (chunked, cancellable via the existing analysis controls) and returns post-run tier counts plus cumulative deepen telemetry as a `DeepenAllResponse`. Chunk progress streams to the UI as `deepen_progress` messages during the run.
- 49e1240: fix(analyser): stop relations from losing file_id/data_json and duplicating every run (#75)
  
  Package DB schema bumps to v12; older package caches are dropped and re-analyzed once.
