# Stale-graph gate + get_task_context

Status: implemented on branch `feat/server-stale-gate-task-context` (worktree
`stale-gate`), verified e2e. Pushed; PR #265 open.

## Phase 1 — stale-graph gate (done)

- `ProjectManager.waitForWatcherIdle(projectPath, subProject?, timeoutMs?)`
  (`packages/server/src/projectManager.ts`): event-based (resolver list on
  `ProjectInfo.watchIdleResolvers`, flushed by `notifyWatcherIdle` from
  `runWatcherAnalysis`'s finally and `teardownWatcher`); no polling. Default
  timeout 3000 ms, env override `NEXIQ_STALE_WAIT_MS`.
- Gate in `BackendServer.handleCallTool` (`packages/server/src/server.ts`):
  default-gate-all graph tools, explicit exclusion set
  (`STALE_GATE_EXCLUSIONS`: file reads/writes, grep, shell, labels, workspace
  info, analysis status). On timeout the result is served with
  `completeness: "partial"` + stale reason folded into `partialReason`
  (existing contract, no new fields).
- Tool descriptions reworded: "partialReason states what is unverified; grep
  only when the reason calls for it" (was "treat partial answers as a cue to
  verify with grep").

## Phase 2 — get_task_context (done)

- `ProjectManager.getTaskContext(...)`: tokenizes the task (drops stopwords),
  runs existing `searchEntities` per token/phrase, merges + re-ranks by
  name/file token hits, then bundles per candidate: identity block, usage
  summary (`findSymbol`), depth-1 relations (`getRelations`), component
  children (`getComponentHierarchy`), and budget-packed source slices
  (`getSymbolContent`, top-ranked first, `tokenBudget` default 4000).
  Returns aggregated `completeness`/`partialReason`, `filesToChange`,
  `neighborhoodComplete`, `truncated`, `estimatedTokens`.
- MCP tool `get_task_context` registered in `server.ts` (+ `ToolArgsMap`).

## Verification

- `pnpm typecheck`, `pnpm lint`, `pnpm test` (46 tasks) green; server suite
  409 tests incl. new watcher-idle, gate, and task-context tests.
- E2E over real MCP stdio (built CLI, copied sample project): tool listed;
  `get_task_context` returned bundled candidates; after editing a file on
  disk, an immediate `find_entity` waited out the watcher rerun and found the
  new symbol; the old serve-stale behavior reproduced when the gate wait was
  bypassed (1 ms query, `verified`, symbol missing).

## Incidental fix

- `fix(cli): resolveServerDist sibling path was one segment too far` —
  `--foreground` startup from a monorepo build could not resolve
  `packages/server/dist/index.js`. GitHub issue filed with repro.

## Phase 3 — batch + description diet (done)

- `get_symbol_info` accepts `queries: string[]` (batch) in addition to
  `query`: one result per name in order under
  `{queries, results, completeness, partialReason?, hint?}`; any partial
  per-symbol reason downgrades the aggregate and is prefixed with the symbol
  name. Single-query shape unchanged; missing both args is an error.
  `contextLines` mode batches the same way.
- Tool descriptions trimmed ~24% (6506 → 4915 bytes by source measurement,
  runtime ≤5000) preserving contract semantics (completeness, partialReason,
  chaining hints); byte-ceiling regression test in `server.test.ts` fails if
  total description bytes exceed 5000 — raise only with a reason.

## Next steps

- Done: tuned `NEXIQ_STALE_WAIT_MS` on the large fixture — warm re-analysis
  measured 4.75–5.18 s (5 samples), so the default rose 3000 → 8000 ms.
  Tuning also exposed issue #267 (dirty-scope path normalization missed
  DB leading-slash paths; gate never waited) — fixed with a shared
  `normalizeScopePath` + regression test.
- Done: `dirtyFiles` scope-intersection refinement — the watcher tracks dirty
  source paths (`ProjectInfo.dirtyFiles`, cleared on a clean re-analysis);
  the stale gate skips the bounded wait for symbol/file queries whose
  definition+usage files are disjoint from the dirty set, and still waits
  for intersecting, unknown, or unresolvable scopes. E2E (sample project):
  disjoint query 5 ms vs intersecting 224 ms.
- Rerun the correctness A/B harness with current skills + batch
  `get_symbol_info` to refresh the stale token-saving numbers.
