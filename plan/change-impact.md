# plan/change-impact.md — transitive reverse impact tool

Status: implemented, tests green, awaiting PR.

## Decisions

- `get_change_impact` answers "what breaks if I change X" in one call instead
  of chaining `get_relations(direction: "incoming")` hops. It is a generic
  Phase 2 tool, not tied to a framework extension.
- Traversal is a BFS toward consumers in JS (`packages/server/src/changeImpact.ts`),
  one batched query per DB, direction, and hop, rather than a recursive CTE. The
  analyzer's edge direction is kind-dependent, so forward kinds (`render`,
  `import`, `dependency`, `usage-read`) query `from_id IN (...)` and yield
  `to_id`, while consumer-oriented kinds (`usage-call`, `usage-render-call`,
  `usage-write`, `re-export`, `dynamic-import`) query `to_id IN (...)` and yield
  `from_id`. The codebase already fans out over the root DB plus cached workspace
  package DBs; a JS BFS reuses that source list, keeps the visited set across DBs
  (a component can appear in more than one package DB), and avoids dynamic CTE
  SQL.
- The seed is exactly one of `symbolId` or `symbol` (exact entity name). Name
  matches are collapsed per entity (aliases), ambiguity returns candidates, and
  no exact match returns substring candidates.
- Default kinds are every relation kind except `parent-child` (scope nesting is
  not a dependency edge). `includeTests` defaults to false and prunes test-file
  consumers, including their dependents.
- `completeness` is always `partial`: dynamic imports are followed through
  their target files, but HOCs and string-based references are invisible to the
  relation graph. The answer says so and points at `grep_search` rather than
  inviting another graph retry. Truncation by `limit` adds its own reason text
  and `truncated: true`.
- `includeRoutes` appends `routes` rows for the seed and affected components
  (`component_symbol_id`, `via: "route"`) when the router extension's tables
  exist; affected routes are grouped into the same `files` list.
- ProjectManager only resolves the project and clamps options; seed resolution
  and traversal stay pure functions in `changeImpact.ts` so they are testable
  against a hand-seeded fixture DB.

## Progress

- [x] `packages/server/src/changeImpact.ts`: seed resolution (symbolId/name,
      alias collapse, ambiguity + close candidates, error hints), reverse BFS
      with visited set, kinds/depth/limit options, test-file pruning, sentinel
      `0`/`-1` → `null`, file grouping, route hits, always-partial reason.
- [x] `ProjectManager.getChangeImpact`: opens the project, reuses
      `buildGraphQuerySources` (root + workspace package DBs), clamps
      `maxDepth` to 1–10 and `limit` to ≥1.
- [x] `server.ts`: `get_change_impact` in `baseTools` (required
      `projectPath`, seed fields, kinds enum) and a `get_change_impact` case
      delegating to the manager with `stripIds`/`filterFields`.
- [x] Unit tests in `packages/server/src/changeImpact.test.ts`: direct,
      transitive, cycle, kind filter, depth, limit/truncation, test exclusion,
      sentinels, files grouping, routes, symbolId seed, ambiguity, close
      candidates, selector validation, unknown id, test-path detection, plus
      ProjectManager end-to-end and clamping.
- [x] Server tests: tool registration schema and success/error/failure paths.
- [x] `DOCS/skills/nexiq-mcp.md` question table row.
- [x] Changeset: minor `@nexiq/server`.
- [x] `pnpm vitest run` (server) and `pnpm typecheck` green; new module at 100%
      statements/lines/functions.

## Next steps

- PR from `feat/get-change-impact`.
- Consider a `fields` default (e.g. `["affected"]`) if payload size becomes a
  concern for large graphs.
- If extension route tables gain `route_links`-based component relations, fold
  those into the traversal instead of only appending route hits.

## Known follow-ups (reported, not fixed here)

- `isTestFile` exists as a private helper in `projectManager.ts`; it is
  duplicated in `changeImpact.ts` to keep this slice additive. Extract to a
  shared module when another caller needs it.
- `getRelations` name resolution is exact-only; `get_change_impact` adds
  ambiguity/candidate hints without changing `get_relations`.
