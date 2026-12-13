# Stale-graph gate + get_task_context

Status: implemented on branch `feat/server-stale-gate-task-context` (worktree
`stale-gate`), verified e2e. Not yet pushed / no PR.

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

## Next steps

- Push branch, open PR (Closes/Fixes refs above).
- Tune `NEXIQ_STALE_WAIT_MS` default against MCP client timeouts on the large
  fixture; consider the `dirtyFiles` scope-intersection refinement only if
  measurements show the bounded wait hurting.
- Phase 3 (optional, not done): batch `get_symbol_info`, tool-description
  byte diet + byte-ceiling regression test.
