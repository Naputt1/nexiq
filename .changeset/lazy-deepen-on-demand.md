---
"@nexiq/analyser": patch
"@nexiq/shared": patch
---

feat(analyser): re-traverse index-tier files on demand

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
