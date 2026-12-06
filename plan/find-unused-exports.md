# plan/find-unused-exports.md — conservative unused-export candidates

Status: implemented, verification pending.

## Decisions

- **Candidate-based, never a verdict.** Every result is `completeness: "partial"`
  and the description tells the agent to cross-check with `grep_search` before
  deleting. The DB does not model dynamic `import()` targets or aliased default
  imports, so absence of evidence is not proof of no consumer.
- **Usage means any graph evidence.** An export is treated as used when:
  1. a `usage-read` / `usage-call` / `usage-render-call` / `usage-write`
     relation carries the export name in `data_json.displayLabel` (the analyser
     does not target exported entities for plain calls/reads), or
  2. the exported entity has an outgoing `render` edge (component rendered by a
     parent; render edges point child → parent), or
  3. the entity has an incoming relation other than the structural kinds
     (`parent-child`, `render` outgoing, `re-export`).
- **Group by entity, not export row.** Barrels write an export row whose
  `entity_id` is the declaration; a single entity can own several rows. One
  group → one candidate. The reported file/line comes from the entity's
  declaration scope (falling back to the export row), so barrel-only rows still
  point at the file a cleanup would edit.
- **Exclusions.** Config `entry` and `analysisPaths` files (file entries or
  `index.*` under directory roots), `files.entry_point` markers, framework
  conventions (Next pages/`app` files, `*.stories.*`, `*.config.*`), test files,
  and user `exclude` globs. Only default exports are skipped for entry and
  framework files; named exports there are still candidates.
- **Confidence.** `high` = no evidence and no barrel row; `medium` = a barrel
  re-exports it (never called unused outright); `low` = default export, where an
  aliased default import can hide usage.
- **Scope fan-out.** Root package DB plus every analysed workspace package DB,
  mapped with `mapPackageFile`, matching `searchEntities`. Usage names are
  collected from every DB, so a cross-package consumer suppresses candidates in
  the package that declares them.
- `includeTypes` defaults to `true`; `includeFiles` groups fully-unused files
  separately. Truncation keeps `total` and sets `truncated`.

## Progress

- [x] `packages/server/src/unusedExports.ts` — pure candidate engine (SQL reads,
      grouping, exclusions, confidence, truncation, file grouping).
- [x] `ProjectManager.findUnusedExports` — opens the project, fans out over root
      + workspace package DBs, reads `nexiq.config.json` entry/analysisPaths.
- [x] MCP registration + handler in `packages/server/src/server.ts`.
- [x] Unit tests (engine, ProjectManager fan-out/config, registration + handler
      success/error) with 100% lines/functions/statements on the new engine.
- [x] Probe against a real analyser DB: used render, barrel re-export, entry
      default, test file and type export behave as designed.
- [x] `pnpm test` / `pnpm typecheck` green.
- [x] Changeset (minor `@nexiq/server`), commit `feat(server): add find_unused_exports MCP tool`.

## Next steps

- Run full server suite and root typecheck.
- Verify output on `benchmarks/projects/mid` (sanity: volume and obvious false
  positives).
- PR: `feat/find-unused-exports`.

## Known follow-ups (not in this slice)

- Dynamic `import()` targets are not persisted, so candidates cannot be
  suppressed from them; `low` confidence only covers defaults. Persisting
  dynamic-import edges in the analyser would remove this caveat.
- Aliased default imports (`import { default as X }`) are not tied back to the
  declaration name; default exports therefore never reach `high`.
