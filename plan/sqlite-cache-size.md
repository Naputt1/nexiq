# SQLite cache size reduction

Issues: #257 (orphan rows + freelist bloat), #258 (CLI cache scan wrong dir).
Branch: `fix/sqlite-cache-bloat`.

## Measured baseline (2026-12-13)

- Cold analysis of this repo (473 files): 52.8 MB across 40 DB files (~112 KB/file).
  Code-cited fixture figure: ~356 MB / 3,931 files (~90 KB/file).
- Biggest package DB (analyser pkg, 150 files, 20 MB): relations table+indexes
  ≈44%, entities ≈23%, file_blobs ≈14%.
- JSON payload gzip ratios (per value): file_blobs 5.6x, file_blocked_vars 5.1x,
  entities.data_json 1.5x, relations.data_json 1.1x (per-row values; small rows
  compress poorly).
- Orphan probe (synthetic 30-file fixture; delete 2/5 + rename 1/5 components,
  warm re-analyse): warm DB +65% vs fresh cold DB of same source
  (entities +750, symbols +930, renders +470, scopes +210, relations +323 rows).
  VACUUM alone recovers only part (3.887 -> 3.027 MB vs 2.355 MB cold).

## Tiers

- [x] A1: per-file cleanup in `writeSingleFileResult` (wire up prepared deletes;
      extend relation delete to symbol ids).
- [x] A2: `auto_vacuum=INCREMENTAL` (base class + drop/recreate paths),
      `vacuumIfNeeded()` incremental vacuum after purges.
- [x] A3: commit-cache cap in `gitAnalyzeCommit` (keep newest N, env override).
- [x] A4: CLI `getCacheEntries` also scans in-project `.nexiq` (#258).
- [x] B: gzip `file_blobs`/`file_blocked_vars` (schema v19) and workspace
      `payload_json` (workspace schema v7); string passthrough on read.
- [x] C: drop `idx_entities_scope` (prefix-redundant with
      `idx_entities_scope_kind`). Audited and kept: `idx_relations_to`
      (server incoming-edge/change-impact/unused-export queries),
      `idx_relations_file` (per-file load/delete), renders indexes
      (server parent_entity queries). WITHOUT ROWID for relations rejected:
      `loadUsageRelations` orders by rowid; reordering risks golden diff.

## Results (2026-12-13, branch `fix/sqlite-cache-bloat`)

- Cold DBs on this repo (golden caches, 40 files): 53.8 MB -> 45.3 MB (-16%).
- Orphan probe: cold 3.852 -> 2.945 MB (-24%); warm-after-edit +65% over cold
  -> +9.4% (2.000 vs 1.828 MB), freelist 249 pages -> 0. Row counts match cold
  except relations +3 (0.15%): dangling `unresolved:*` render edges whose
  target entity was renamed; `deleteEdgesForFiles` keys on current entity
  ids, so pre-rename ghost edges survive. Known residual, needs a
  cross-package-aware dangling-edge sweep — follow-up.
- Golden: same-source self-diff identical (two dumps, byte-equal). Cross-code
  before/after diff is not meaningful here because the edited source files'
  own locs shift. Storage fidelity is covered by the byte-identical
  rehydration tests (var-rows, warm-reuse, render-dedup) plus the new
  orphan/vacuum tests.
- `turbo run test typecheck lint` for analyser/shared/server/cli: all green.

## Verification

- [x] Golden dump after vs before on this repo: zero diff.
- [x] `pnpm test:analyze`, server + cli tests for touched areas, typecheck.
- [x] Re-run orphan probe: warm ≈ cold2 (size + row counts).
- [x] Re-run cold measurement: total DB size before/after.

## Follow-up tranche (2026-12-13, same branch)

- [x] WAL checkpoint at housekeeping points; stale package-DB sweep vs
      `workspace_packages` registry; dropped `idx_renders_hierarchy` +
      `idx_file_run_status_file` (grep-proof: nothing filters by
      `parent_render_id` / `file_path`). Schema stays v20 for those drops.
- [x] Tried `page_size=16384`: **reverted** — fresh-insert DBs grew +10.6%
      (analyser pkg) to +130% (small DBs); the −5.1% seen earlier was a
      VACUUM-rebuilt copy, not a fresh build. Default 4 KiB stays.
- [x] Tried relations WITHOUT ROWID: **reverted** — fresh golden caches
      47.8 MB vs 45.3 MB rowid at 4 KiB. Secondary indexes carry the full
      PK (`idx_relations_file` 272 KB -> 1936 KB), eating the autoindex
      saving; clustered inserts land in analysis order.
- [ ] Dictionary compression of `entities`/`relations` `data_json`
      (measured −17% of package DBs): **deferred** — needs coordinated
      decode in Rust component-extension (SQL staging copy + parse),
      desktop `graph-snapshot-db.ts`, and rewrites of the server's 13
      `json_extract(data_json, ...)` sites (or a `label` column first).
      Filed as follow-up issue with the full reader inventory.

## Big-project verification (openchamber, 8,322 files / 25 packages)

Cold analysis, before (`368f4bf`) vs after (this branch), same CLI env
(raised worker heap — stock budgets OOM in a worker on this repo):

- Total cache: 1189.4 MB -> 975.8 MB (−17.9%, 214 MB saved); largest
  package 702.8 -> 569.6 MB. Runtime ~95 s -> ~82-92 s (no regression).
- This repo (golden caches): 53.8 -> 45.0 MB (−16%). Probe warm-vs-cold
  bloat +65% -> +9.3% (residual: +3 `unresolved:*` ghost edges).

## Id-interning study (2026-12-13)

Question: replace TEXT ids with per-DB integer surrogates + a dictionary
table (`id_map(n INTEGER PRIMARY KEY, txt TEXT)`, text stored once).

Measurements on the current-code analyser package DB (17 MB class, 150 files):

- Id-attributable bytes ≈ 2.31 MB in table columns + ~2.9 MB duplicated
  across PK/secondary indexes ≈ 31% of the DB. 18,042 unique ids,
  0.37 MB as dictionary text. 33.2% of relations have an endpoint that is
  not an own entity/symbol (cross-package, unresolved, dynamic-import
  paths) — dictionary must include those too (costed in).
- **Prototype** (scratch transform of the whole DB to int keys + id_map):
  16.60 MB -> 11.86 MB (**−28.5%**).
- Hot-query medians (50 reps): outgoing/incoming edge lookups, per-file
  usage load, entities-by-scope join, symbols-by-entity all ≤1.10×;
  int->text reconstruction join (the MCP output path) +10% on a
  0.002 ms query — noise. Smaller b-trees should help, not hurt, at
  700 MB scale where the 256 MB page cache is pressured.

Gates from the study plan: ≥20% saving ✓, queries within ~10% ✓.
Recommendation: **go**, phased — relations first (biggest stack), then
entities/scopes/symbols/renders/exports. Design constraints:

- Int assignment append-only per DB (in-memory map in the analyser
  writer; persisted in `id_map`), pruned on existing purge points or
  the dictionary becomes the new leak.
- Cross-package identity: ints are per-DB, so merge/staging translate
  via `(package, int)`; Rust staging's `'{}' || id` text prefixing
  becomes integer offsetting. External string ids (MCP output,
  FlatBuffers) reconstructed from the dictionary — golden zero-diff
  expected if reconstruction is faithful.
- Caveat: prototype DB has 0 render rows (non-React package); React-heavy
  packages assumed similar. Extrapolated openchamber: ~976 MB -> ~700 MB
  alone; combined with #260 dictionary compression, ~580 MB.
- Still large in absolute terms: the floor with TEXT-id-free storage is
  occurrence-level rows themselves. Id-interning is the last
  fidelity-preserving lever of this size; beyond it lies dropping
  occurrence storage or rehydration payloads (product trades).

## Phase 2 + #260 (2026-12-13, stacked on relations interning)

- All graph-table ids interned (schema v22: entities/scopes/symbols/
  renders/exports INTEGER keys into the same `id_map`; relations gain a
  `label` column). Writer pre-interns entity ids in batch order so
  rowid-ordered rebuilds stay byte-identical; cross-connection adoption
  in `internId`/demap keeps resident deepen connections safe.
- `#260` implemented: `entities`/`relations` `data_json` stored
  dictionary-deflated with a marker byte (`encodeRowPayload` in shared;
  identical dictionary duplicated in Rust (stored-block priming —
  flate2 has no decompress-dictionary API) and desktop). Server
  `json_extract` sites migrated to the `label` column; all JS/Rust/
  desktop readers decode on read (plain-text passthrough otherwise).
- Measured: repo caches 35.9 -> 28.8 MB; openchamber 713.5 -> **546.2 MB**
  (−54% vs the 1189.4 MB pre-#259 baseline, runtime unchanged). Golden
  self-diffs identical throughout; snapshots unchanged.

## Id-interning phase 1 — relations (2026-12-13, stacked on #259)

- Schema v21: `relations.from_id/to_id` are INTEGER keys into a new
  `id_map(n, txt)` dictionary (unique index on txt); writer interns on
  write (append-only, pruned in `deleteStaleFiles`); all readers
  reconstruct TEXT ids via joins/subqueries (analyser loaders, shared
  `getAllData`, server queries, extension-sdk, Rust staging copy).
  Logical contract unchanged — golden self-diff identical, snapshots
  untouched.
- Measured: this repo caches 45.0 -> 40.7 MB; openchamber (8,322 files)
  975.8 -> **843.6 MB** (−29.1% vs pre-#259 1189.4 MB). Relations-only
  is about half the prototype's whole-DB saving; entities/scopes/
  symbols/renders/exports interning is the remaining phase.
