# Cross-package import relations

Status: implemented on `feat/cross-package-imports`. Fixes the root cause in
#109 and the server symptom in #107.

## Problem

Cross-package import edges existed only in the merged/JSON graph. Per-package
`relations` tables received only `workspaceHandoff.externalImports` metadata
rows, and tsconfig-aliased imports were skipped by `buildWorkspaceHandoff`
because `getImportFileName` had already rewritten them to a project path that
starts with `/`. Consequences:

- `find_unused_exports` collected usage evidence from the queried package's DB
  only, so an export consumed by another package was reported unused (#107).
  The mattermost bench query `large-F4` flagged `packages/client/src/index.ts`
  because `WebSocketMessage` is imported at
  `components/msg_typing/msg_typing.tsx:7` from another package.
- `get_change_impact` could not see cross-package consumers through the entity
  graph and had to reconstruct import targets from `data_json.source` in
  `changeImpact.ts` (`createAliasResolver` / `findAliasesForFrontier`).

## Storage decision

Reuse the existing per-package `relations` table. No DDL change and no schema
version bump: the composite primary key
`(from_id, to_id, kind, line, column)` already admits these rows.

A cross-package import row is written into the **importing** package's DB with:

- `kind = 'import'` (the same label the merged graph edge uses),
- `from_id` = the target export's entity id (`ResolvedCrossPackageRelation.targetExportId`,
  resolved through `resolveExports` re-export chains). This is exactly the id
  the merged graph uses as the edge source and the id `find_unused_exports`
  treats as `exports.entity_id` evidence.
- `to_id` = `symbol:import:<importing file project path>:<local name>`, i.e. the
  same synthetic id local usage relations target and the merged edge uses as
  its destination. No entity row is required for it.
- `file_id` = the importing file's `files.id`. This ties the row to the file so
  `change_impact` can name the consumer file, and so the existing
  `deleteRelationsByFileStmt` purge removes it when the file is re-analysed.
- `line = 0`, `column = -1` (normalised to `NULL` on read), `data_json = NULL`.

`replaceCrossPackageImportRelations` clears every `kind = 'import'` row in the
package DB and inserts the current set. Per-package DBs only ever contain
`import` rows produced by this pipeline (local imports write usage relations;
the merged graph edges are saved with `file_id NULL` in the central DB), so the
clear is scoped and idempotent. It runs for every package freshly analysed in a
run, including packages whose import set became empty; skipped packages keep
their persisted rows.

`loadUsageRelationsStmt` deliberately excludes `kind = 'import'`: these rows are
graph edges, not file usage. Rehydrating them into `File.relations` would make a
warm run differ from a cold one (caught by `graph-output.test.ts`).

## Analyser changes

- `packageMaster.buildWorkspaceHandoff` now emits non-bare imports that resolve
  to an existing file outside the package (tsconfig alias or `../`) with
  `resolvedFilePath`. Bare specifiers keep the package/subpath fields; files
  inside the same package are still local imports.
- `centralMaster` resolves a `resolvedFilePath` to its owning workspace package
  (longest package directory wins) and uses that package's relative file path.
  `resolveImportAgainstExports` accepts an explicit target path, and
  `matchesSubpath` now matches a subpath that equals the whole relative file
  path (previously only descendant/`index` forms matched).
- After the cross-package loop, each fresh package DB gets its `import`
  relations replaced. Paths not owned by a workspace package, and same-package
  paths, are ignored.
- `sqlite.ts` exposes `CrossPackageImportRelation` and
  `replaceCrossPackageImportRelations`.

## Server changes

`find_unused_exports` keeps candidates scoped to the requested package, but
`readUsedNames` and the evidence reader now run across **all** root and
workspace package DBs. An `import` relation whose `from_id` is the candidate's
entity id counts as incoming usage, so a cross-package consumer suppresses the
candidate.

## `changeImpact` alias resolver

Kept. A temporary removal experiment (bench, mattermost, tool layer) gave:

| query | with resolver | resolver disabled |
| ----- | ------------- | ---------------- |
| D1    | 0.97          | 0.00             |
| D2    | 1.00          | 0.00             |
| D3    | 1.00          | 1.00             |
| D4    | 1.00          | 0.67             |

The persisted cross-package rows are sufficient for D3's cross-package case,
but the resolver is still required for same-package imports and barrels: local
imports have no `import` relation, and usage relations address
`symbol:import:<file>:<name>` rather than the declaring export. It also covers
workspace aliases/namespace imports that do not produce a resolved file edge.
Removing it would regress D1, D2 and D4, so it stays.

## Bench (mattermost `large`, tool layer, 1 trial)

Cold re-analysis after removing the fixture `.nexiq` cache:

| query | before | after |
| ----- | ------ | ----- |
| D1    | 0.97   | 0.97  |
| D2    | 1.00   | 1.00  |
| D3    | 1.00   | 1.00  |
| D4    | 1.00   | 1.00  |
| F1    | 1.00   | 1.00  |
| F4    | 0.00   | 1.00  |

Macro F1 over this slice: 0.99 -> 1.00. Warm rerun produced the same numbers.

## Verification

- `pnpm --filter=@nexiq/analyser vitest run` — 38 files / 319 tests.
- `pnpm --filter=@nexiq/server vitest run` — 12 files / 321 tests.
- Root `pnpm test`, `pnpm typecheck`, `pnpm lint` — green (lint warnings
  pre-existing).
- New tests: `packages/analyser/src/crossPackageImports.test.ts` (alias,
  relative escape, absolute missing path, alias outside the workspace,
  idempotent replacement and removal), `db/sqlite-relations.test.ts` unit tests
  for replacement/clear/null `file_id`/non-rehydration, and a server
  cross-package evidence test in `unusedExports.test.ts`.

## Known limits (not fixed here)

- Dynamic `import()` of another package is not persisted as a cross-package
  edge; only static imports are. `find_unused_exports` therefore still misses a
  cross-package dynamic-only consumer.
- `readUsedNames` was already name-based and package-wide; it is now
  workspace-wide, so a same-named export used in another package can suppress a
  candidate. The precise cross-package signal is the `import` relation by entity
  id; the name heuristic remains coarse by design.
- Relative imports that climb above a package root are clamped by
  `componentDB.resolveImportFileName` before `resolvedFilePath` is computed, so
  a `../../other-package/src` import from a sub-package cannot be discovered.
  Root-package relative escapes and tsconfig aliases work.
