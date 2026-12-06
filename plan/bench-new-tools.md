# plan/bench-new-tools.md — benchmark proof for `get_change_impact` and `find_unused_exports`

Status: queries, truth, prompt steering, and deterministic tool-layer results are
in place; agent-layer cost measurement is blocked on OpenCode Go quota.

Branch `bench/new-tools-correctness`, base `bd2e7b1`.

## Goal

Add correctness proof for the two Phase-5 MCP tools to the harness in
`benchmarks/cli/src/correctness/`, on top of the frozen Phase 1–9 suite:

- `get_change_impact {projectPath, symbol|symbolId, maxDepth?, kinds?,
  includeTests?, includeRoutes?, limit?}` — affected symbols with
  distance/via, `completeness` always `partial`.
- `find_unused_exports {projectPath, includeTypes?, limit?, exclude?}` —
  candidate list with high/medium/low confidence, never a verdict; grep before
  deleting.

## Decisions

- **Tool layer first.** It is deterministic and costs no model quota, so the
  new tools get a reproducible pass/fail before any token claim.
- **Truth is file-level**, consistent with the existing suite. Impact truth is
  the consumer file set; dead-code truth is the file whose exports are unused
  outside it (grep-verified); negatives have `truth: []`.
- **`pathPrefix` scoping.** `find_unused_exports` answers project-wide, so E
  queries declare the asked file/directory and `tool-runner.ts` intersects the
  predicted set with that prefix before scoring. Without it, recall is
  artificially perfect and precision meaningless.
- **`dead-code` query class** added to the schema; truth shape is the same path
  set as `impact`.
- **Agent prompt** now names both tools and their contract, including the
  "verify candidates / partial answer" wording, and tells the agent to answer
  `[]` early when a first pass finds nothing instead of burning iterations.
- **`McpRunner.start` now inherits `process.env`** (plus `PORT=0`) instead of
  replacing the child environment. Without this the server never receives
  `NEXIQ_ANALYSIS_HEAP_MB`, and a cold large-corpus open dies at the 1 GB
  default. This is harness plumbing, not a product change.

## Queries (14, all on `large`)

| id | class | prompt shape | truth |
|---|---|---|---|
| D1 | impact | what breaks if GenericModal changes | 35 renderer files (same truth as large-A3) |
| D2 | impact | NotifyConfirmModal consumers | advanced_create_comment/post |
| D3 | impact | FocusTrap consumers | components/generic_modal/generic_modal.tsx |
| D4 | impact | ConfirmModalRedux consumers | delete_integration_link + notify_confirm_modal |
| E1 | dead-code | actions/gifs.ts | actions/gifs.ts |
| E2 | dead-code | components/tours/constant.ts | that file |
| E3 | dead-code | actions/views/channel_sidebar.ts | that file |
| E4 | dead-code | utils/limits.tsx | that file |
| E5 | dead-code | channel_categories.ts | that file |
| E6 | dead-code | selectors/onboarding.ts | that file |
| F1 | impact | nonexistent symbol | [] (bail) |
| F2 | impact | typo `GenericModall` | [] (bail) |
| F3 | dead-code | @mattermost/components | [] (no dead exports) |
| F4 | dead-code | @mattermost/client | [] (`WebSocketMessage` is used) |

Every E truth was confirmed with whole-word grep against the fixture source,
not inferred from the tool.

## Results

Deterministic tool layer, 14/14 (`results/correctness_2026-12-06T17-18-28.771Z.json`):

- macro-F1 **0.64**, precision 0.64, recall 0.71, silent-miss **0%**.
- `find_unused_exports`: E1–E6 all 1.00; F1–F3 empty and correct; F4 false
  positive on `packages/client/src/index.ts` (`WebSocketMessage` is imported at
  `components/msg_typing/msg_typing.tsx:7`).
- `get_change_impact`: D1–D4 all 0.00. Each non-empty answer is the seed's
  child, not its consumer: GenericModal → FocusTrap, NotifyConfirmModal →
  ConfirmModalRedux, ConfirmModalRedux → ConfirmModal. D3 returns nothing.
- `hardMacroF1` is 0 because this slice contains only `direct` queries; do not
  compare it to the full-suite 0.90 gate.

Agent layer: **blocked**, HTTP 429 weekly OpenCode Go quota at run time. No
token/call numbers exist; nothing is claimed. Exact rerun command:

```bash
pnpm --filter=@nexiq/benchmark-cli correctness --layer=all --trials=3
```

## Known bug exposed (not fixed here)

`get_change_impact` traverses dependencies instead of dependents on real data:

- `packages/server/src/changeImpact.ts:285-312` reads `WHERE r.to_id IN (...)`
  and returns `from_id`; line 403 documents the assumption.
- Real render edges are child → parent (`renderGraph.test.ts:123-124`,
  `fileDB.ts:798,891`), so `to_id` is the consumer's child, not a dependent.
- `changeImpact.test.ts` seeds the inverse synthetic edge, which is why unit
  tests pass while the fixture queries fail.

Per repo policy this needs an issue of its own; this subagent task forbids
creating issues, so it is recorded here and in `VERDICT.md` phase 10.

## Next steps

1. After quota reset, run the agent layer (full suite and the D/E/F slice) and
   replace the "blocked" section in `VERDICT.md` with tokens/calls/accuracy per
   arm. Keep the same 3-trial, clean-run discipline as phase 9.
2. Fix `get_change_impact` direction (separate branch/PR), then re-run D1–D4:
   expected consumer sets are already the truth; no query changes needed.
3. Re-check F4 after the known type-only-usage gap is addressed; if the tool is
   expected to stay conservative, add it as a documented precision limit rather
   than changing truth.
4. Once tool-layer D queries pass, decide whether `dead-code` should count as
   "hard" for the gate instead of `direct`.
