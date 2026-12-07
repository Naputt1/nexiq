# plan/bench-steering.md — agent-loop steering fixes after the 2026-12-07 rerun

Status: fixed on `fix/bench-steering`, base `1641749`. Both defects are
harness-side; the scorer and truth are unchanged.

## Evidence

`benchmarks/cli/src/correctness/VERDICT.md`, section
"2026-12-07 — agent-loop rerun on the current toolset" (run
`correctness --layer=all --trials=3`, 27 scored queries):

- agent macro-F1: nexiq 0.92 vs grep 0.88; tokens +19.6%; calls −17%.
- negative queries (large-F3/F4) exhausted `maxIterations` in both arms
  (15–23 calls) while guessing `packages/components/src/index.ts`,
  `/packages/client/src/index.ts`, etc.
- server log `benchmarks/results/server-ea8b7fc5.log` lines 7–10:
  `Ignoring unknown subProject "webapp"/"mattermost-webapp"` for the `large`
  corpus.

## Defect 1 — unknown `subProject`

No harness code sets `subProject`; the model supplies it because every
nexiq tool schema exposes it as an optional argument. The large corpus declares
three workspace packages (`benchmarks/projects/large/package.json`:
`packages/client`, `packages/types`, `packages/components`), but the model
guessed `webapp`/`mattermost-webapp`. The server then normalizes the unknown
value away and re-resolves the workspace root
(`packages/server/src/projectManager.ts:4798`), costing redundant work mid-run.

Fix, data-driven from the corpus manifest:

- `steering.ts#resolveDeclaredSubProjects` reads `pnpm-workspace.yaml`
  (top-level `packages:` list), then root `package.json` `workspaces`, and walks
  the corpus (depth ≤ 4, skipping dot dirs and `node_modules`) to expand globs
  to actual package roots.
- `steering.ts#sanitizeToolArgs` drops any `subProject` outside that set and
  canonicalizes accepted values (leading slash, absolute-in-root, backslashes).
- `agent-runner.ts` computes the set once per run and sanitizes every tool call.
- The system prompt lists the declared roots and says to omit `subProject`
  (the normal case) to query the whole workspace.

## Defect 2 — negative-query flail

The prompt now carries a shared (both arms) `NEGATIVE ANSWERS — SEARCHED AND
FOUND NOTHING` rule:

- answer `{"answer": []}` as soon as the evidence is empty (complete empty graph
  result such as `find_unused_exports` with `total: 0`, not-found symbol, or a
  bounded grep with no hits);
- no counter-example hunting; at most 5 further verification calls, then `[]`;
- the rule explicitly covers "searched and found nothing", **not** tools that
  failed (error/timeout/unavailable): those get one fallback and then `[]`.

The graph-first fallback sentence was reworded: a complete empty result is
evidence, not a reason to fall back. A `PATH STYLE` paragraph tells the agent
that `filePath`/`path` are project-root-relative as returned by
`grep_search`/`list_directory`, and not to guess barrel paths.

## Verification

- `pnpm --filter=@nexiq/benchmark-cli test` — 3 files, 33 tests pass
  (`steering.test.ts` adds 9: prompt rule for every query class and arm,
  subProject resolution from both manifest styles, sanitization).
- `pnpm --filter=@nexiq/benchmark-cli typecheck` / `lint` / `build` — clean.
- `pnpm --filter=@nexiq/benchmark-cli correctness:selftest` — scorer OK.
- `pnpm typecheck` / `pnpm lint` (root) — 22/22 and 44/44 tasks successful.
- Real-corpus probe: `large` resolves exactly
  `["packages/client","packages/components","packages/types"]`; `webapp` and
  `mattermost-webapp` are dropped; `/packages/client/` is canonicalized.

Tool layer not re-run: corpora are symlinked only in the main checkout and this
change does not touch `tool-runner.ts` or the MCP tools.

## Nearby bugs (not fixed here)

- `get_file_outline` looks up the root project's DB only
  (`packages/server/src/projectManager.ts:4156-4195`); a path inside a package
  DB (`/packages/client/src/index.ts`) fails even though `read_file` resolves it
  from disk. Explains part of the negative-query flail.
- `read_file` treats an OS-absolute path as corpus-relative
  (`projectManager.ts:4217-4220` strips only a leading `/`).
- `agent-runner.ts` forces `projectPath` for `get_*`/`list_*`/`read_file`/
  `grep_search` but not `run_shell_command`, whose schema also takes
  `projectPath`.

## Next steps

1. Re-run the agent layer (`--trials=3`) and compare F3/F4 calls and any
   `Ignoring unknown subProject` lines against the 2026-12-07 run.
2. Decide whether declared-but-unneeded `subProject` values should be dropped
   too (currently accepted when they match the manifest).
3. Address the cross-package `get_file_outline` lookup separately.
