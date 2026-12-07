# plan/unused-exports-evidence.md — evidence-based unused-export candidates

Status: implemented, verification in progress.

## Problem

The agent-loop benchmark (`benchmarks/cli/src/correctness/VERDICT.md`, phase 10
and its rerun) showed `find_unused_exports` is accurate at the tool layer
(1.00 on dead-code queries) but expensive for the consuming agent: candidates
carried no inline evidence, so the steering prompt told the agent to verify
*every* candidate with `grep_search`. On dead-code queries the nexiq arm burned
+54–138% more tokens than the grep arm because each candidate triggered a
verification loop.

## Decisions

- **Extend, do not reshape.** `candidates[]` keeps every existing field. A new
  required `evidence` object is additive:
  - `declarationSite: { file, line, column, kind, name }` — the same
    entity-declaration resolution that already picks the representative row
    (`entity_file ?? file`, entity line/column/kind). Barrel-only rows still
    fall back to the export row.
  - `usagesSearched: { scope, relationsChecked, filesSearched }` — `scope` is
    `"workspace"` when more than one package DB was searched, otherwise the
    single package's name. `relationsChecked` is the number of incoming
    relation rows the evidence query examined across all source DBs (all kinds,
    structural included) — a coverage signal, not a usage count.
    `filesSearched` is the summed `files` row count of the searched DBs.
  - `similarNames?: string[]` — used names that are near-misses for the export:
    Levenshtein distance ≤ 2, or a prefix relation in either direction
    (`Foo` ↔ `FooBar`), lengths ≥ 3, deterministic, capped at 5. This stops the
    agent from searching for the variant itself after a negative.
  - `lastModifiedNote?: never` — deliberately never populated; the graph has no
    mtimes and the type makes that explicit.
- **Confidence drives verification cost.** `high` + evidence (declaration site,
  zero incoming usages by construction, no `similarNames`) may be answered
  directly. `medium` (barrel re-export) and `low` (default export) still need
  `grep_search`. The contract stays "candidates, never verdicts": high means
  every analysed package was searched, not that deletion is safe.
- **`partialReason` carries the rule.** It now says the agent may answer
  directly from evidence for high-confidence candidates and only verify
  medium/low ones, while keeping the dynamic-import caveat and truncation note.
- **Steering prompt** (`benchmarks/cli/src/correctness/agent-runner.ts`) is
  rewritten to match: high + evidence → answer; medium/low → grep. Accuracy
  scoring is unchanged because extraction reads only candidate file paths.

## Progress

- [x] `packages/server/src/unusedExports.ts` — evidence object, relation-row
      count, similar-name index, updated `partialReason`.
- [x] `packages/server/src/server.ts` — tool description explains when to trust
      high-confidence evidence (still calls candidates out and keeps
      `grep_search` for medium/low).
- [x] `packages/server/src/unusedExports.test.ts` — evidence populated,
      `relationsChecked`, `similarNames` hit and miss, workspace scope.
- [x] `unusedExports.server.test.ts` mock candidate carries `evidence`.
- [x] `benchmarks/cli/src/correctness/agent-runner.ts` steering prompt.
- [x] Changeset (patch `@nexiq/server`).
- [x] `pnpm vitest run` in `packages/server`, root `pnpm test`,
      `pnpm typecheck`, `pnpm lint`.
- [x] Tool-layer spot check on `benchmarks/projects/large`.

## Verification

- `packages/server`: 12 files / 341 tests pass; `unusedExports.ts` coverage
  100% statements, 100% lines, 100% functions (remaining uncovered branches are
  the pre-existing `??`/ternary fallbacks at lines 443, 486–487, 531, 534, 611).
- Root `pnpm test`: 45/45 tasks, `pnpm typecheck` 22/22, `pnpm lint` 44/44.
- Benchmark selftest: OK.
- Tool layer on `large-E1..E6` (`--trials=1`): all six F1 1.00, silent-miss
  0%. The hard-F1 gate reports 0.00 only because the filtered query set contains
  no `hard` queries (partial run by design); the run exits 1 on that gate.
- Results JSON (`benchmarks/cli/src/correctness/results/`) is gitignored.

## Next steps

- Optional agent-layer rerun on `large-E*` to confirm the token saving; blocked
  only if the model quota is exhausted.

## Known follow-ups (not in this slice)

- `similarNames` is computed from usage `displayLabel`s only; names that are
  used solely via aliased default imports remain invisible (same gap as
  default-export confidence).
