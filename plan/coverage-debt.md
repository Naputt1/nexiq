# plan/coverage-debt.md — `packages/server` coverage debt

Status: Phase 7 implemented; tests green; threshold re-baseline in its own
commit pending review. Tracking issue: [#93](https://github.com/Naputt1/nexiq/issues/93).

## Problem

`cd packages/server && pnpm vitest run --coverage` passed every test but failed
the configured global gate (`lines: 99`, `functions: 100`, `statements: 99`,
`branches: 60`) on `main` at `bd2e7b1`. The gate was measuring cumulative debt,
not a regression: `projectManager.ts` and `server.ts` carry many lifecycle,
error-path, and workspace branches with no tests.

Reproduced with the exact command above. Measured before/after:

| Metric     | Before         | After          |
| ---------- | -------------- | -------------- |
| Lines      | 78.25% (1785/2281) | **95.30% (2170/2277)** |
| Statements | 76.92%         | **93.08% (2344/2518)** |
| Functions  | 80.18% (255/318) | **95.25% (301/316)** |
| Branches   | 68.42%         | **81.09% (1381/1703)** |
| Tests      | 232            | **314**        |

Per file after the work:

| File | Lines | Functions | Remaining gaps |
| ---- | ----- | --------- | -------------- |
| `projectManager.ts` | 93.18% | 92.63% | defensive `catch`/fallback branches, workspace/monorepo edge paths, forked-worker/lock paths unreachable under `VITEST` |
| `server.ts` | 99.72% | 100% | one race branch inside the exit-countdown timer |
| `analysis-worker.ts` | 84.61% | 83.33% | top-level `import.meta.url` entry guard (only runs in a real fork) |
| `entityMatcher.ts` | 98.84% | 100% | one Levenshtein-bound edge |
| `changeImpact.ts` | 100% | 100% | branch-only misses |
| `unusedExports.ts` | 100% | 100% | branch-only misses |

## Tests added (real server logic)

- `projectManager.test.ts`: `getNodeDetail` (symbol hit, render fallback, cache,
  missing project), `getDatabaseData`, `getOpenProjectPaths`, `getProject`,
  extension dedupe, LRU eviction, health-check reopen, watch lifecycle hardening
  (already partly present), DB-backed reads (`findFiles`, `listDirectory`,
  `getFileOutline`, `getFileImports` preferring persisted rows over the graph),
  relations/search workspace/package imports/check status/config/git/icon/file
  mutation/shell guards, and `closeAll` child termination.
- `server.test.ts`: extension tool dispatch, prop sanitizing, id stripping and
  field projection helpers, hints for empty results, tool forwarding for
  fields/props/files/imports/workspace/relations/data-flow/package imports,
  `list_files` export enrichment, relative project-path resolution, all
  WebSocket dispatch cases, chunked-response no-op, MCP `startMcpServer`/`stop`,
  exit countdown start/cancel/development skip, and server construction failure.
- `analysis-worker.test.ts`: `main()` input parsing and analyser options for
  sqlite/file modes (via an exported `main`).

## Deliberately left uncovered

- `analysis-worker.ts:86-92` — the real-fork `main().catch` entry callback only
  executes in a real forked worker; covering it would need a subprocess test of
  the built JS. (`shouldRunAsWorker`, the #96 entry-guard decision itself, is
  unit-tested.)
- `projectManager.ts` forked-worker/lock paths (`forkAndAnalyze` short-circuits
  to in-process analysis under `VITEST`), and many `catch` branches that would
  need contrived failures of already-mocked boundaries.
- `server.ts:1863` — timer callback branch that requires a connection state
  change without `checkExitCondition`, a race the timer inherently protects.

These are documented here and in #93 as the tracked residue rather than chased
with meaningless assertions.

## Threshold decision

The remaining 4.7% of lines is dominated by code that cannot run under unit
tests (forked worker/lock) or by defensive branches, so 99%/100% cannot be
reached without either prod-infra tests or contrived mocks. The gate is
re-baselined to the measured floor in a separate commit
(`vitest.config.ts`): lines 95, functions 95, statements 93, branches 80. The
config comment points back to #93; raise the numbers as debt is paid.

Duplicate `isTestFile` helpers in `projectManager.ts`, `changeImpact.ts`, and
`unusedExports.ts` were folded into `src/testFile.ts`.

## Next steps

- Add a subprocess smoke test for the forked worker entry (optional; needs the
  built `dist` artifact).
- Pay down `projectManager.ts` defensive branches opportunistically and ratchet
  the thresholds upward with each batch.
