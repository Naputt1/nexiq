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
