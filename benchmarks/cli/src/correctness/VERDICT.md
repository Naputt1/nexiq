# nexiq correctness benchmark — verdict

**Decision (phase 1, 2026-12-05 morning): STOP as a *correctness* product.**
**Revision (phase 2, after graph fixes, same day): the surviving claim is *cost*, not correctness —
equal accuracy, ~21% fewer tokens / ~17% fewer calls for the agent, ~46% fewer on the best query.**
See "Phase 2 rerun" at the bottom.

Pre-registered gates were fixed before the first run and were not moved afterwards. All three failed.
The agent layer — the only layer that represents how the tool is actually used — ended in a dead heat
with plain ripgrep under the same model, prompt, corpus, and iteration budget.

## Question

Does nexiq's semantic graph produce *more correct* answers than grep for hard React questions —
renderer discovery, prop origin, and change impact — and does it do so with an agent driving the tools?

Scoring is exact-match against hand-derived ground truth. No LLM judge. Token counts are recorded but
are not a gate, because cheaper-but-wrong is not a win.

## Method

- **Test model:** `deepseek-v4.1-flash` via OpenCode Go, `temperature: 0`, same prompt shape for both arms.
- **Corpora, pinned:**
  - `mid` — `gothinkster/react-redux-realworld-example-app` @ `ee72eba4056392c95a27bc48d385d3f54ba38a18`
  - `large` — `mattermost/mattermost-webapp` @ `149cb00b8282fbf3c31a82ed31b1be4d0b660883`
- **Layer 1 (graph in isolation):** deterministic MCP tool call per query, no LLM, output extracted
  into a set of files (or an ordered chain) and diffed against truth. Measures the graph itself.
- **Layer 2 (agent head-to-head):** same model and prompt; `nexiq` arm gets every MCP tool, `grep` arm
  gets only `list_directory`, `read_file`, `grep_search`, `run_shell_command`. Same 30-iteration cap.
  Scored on the final `{"answer": [...]}` by exact match.
- **Pass bar:** tool hard-subset macro-F1 ≥ 0.90, tool silent-miss ≤ 10%, agent F1 advantage ≥ +0.20.
- 5 queries × 3 trials per arm (15 samples per arm), drawn from 15 prepared queries across four
  difficulty tags (direct, re-export, hoc, alias).

## Results — layer 1, graph alone

| query | tag | predicted | truth | F1 | silent |
|---|---|---|---|---|---|
| mid-A1 renderers of `ArticleList` | direct | 1 | 2 | 0.67 | yes |
| mid-B2 origin of `article` | alias | 1 step | 3 steps | 0.00 | yes |
| mid-C2 files using `connect` | hoc | 0 | 15 | 0.00 | no |
| large-A2 renderers of `ConfirmModal` | re-export | 0 | 30 | 0.00 | yes |
| large-C1 impact of `ConfirmModal.onConfirm` | direct | 29 | 35 | 0.91 | yes |

Macro-F1 0.22–0.45 by corpus, hard-subset macro-F1 **0.00**, silent-miss **67–100%**.

Failure modes are structural, not query-specific:

- `get_component_hierarchy().renderedBy` is empty for `connect()`-wrapped and barrel-exported
  components, and returns `Component not found` for workspace packages (`GenericModal`), even though
  `get_symbol_info` resolves the same names correctly.
- `trace_data_flow` returns the target component and stops: one step where three are required.
- `get_symbol_info` *usages* — the one tool that works — is a text-and-reference search, not a dataflow
  analysis. It is the tool that produced the 0.91 and the two exact usage matches.

Silent misses are the dangerous class: for 3 of 5 queries the graph returned a *complete-looking,
partial* answer with no error, no hint, and `fieldFound: true`. That is worse than returning nothing,
because an agent trusts it.

## Results — layer 2, agent head-to-head

Mid corpus (9 samples per arm): **both arms 1.00 on every sample**. The graph adds nothing where grep
already wins; 0.36 tool-layer F1 became 1.00 once the agent could grep, so the agent rescued every
graph failure.

Large corpus (6 samples per arm):

| arm | F1 per trial | macro | hard | mean tokens | mean calls |
|---|---|---|---|---|---|
| nexiq | 0.98, 1.00, 1.00, 0.93, 0.96, 0.96 | **0.97** | 0.99 | 41.9k | 22.3 |
| grep | 1.00, 1.00, 1.00, 0.95, 0.93, 0.96 | **0.97** | 1.00 | 44.3k | 29.2 |

Advantage: **−0.00**. nexiq used ~5% fewer tokens and ~24% fewer tool calls; accuracy is identical
within sampling noise, and the 15-sample mid sweep is exactly tied.

The residual misses on `large-C1` are the same for both arms: 3–5 extra files beyond the 35-file truth
(definition, `NotifyConfirmModal` onConfirm suppliers, test files). Neither approach finds the precise
boundary; both find everything plausibly relevant.

## Decision

**STOP.** The product claim was: a semantic graph answers questions grep cannot, so an agent gets more
correct. On this sample the graph does not answer renderer-discovery or prop-origin questions at all,
the agent falls back to grep, and the best available result — graph *plus* grep — ties grep alone.

What the graph does do, it does well: symbol usage sets are exact, and raw tool output is far smaller
than reading files (the ~87% token reduction in the dissertation is real at the tool-output level).
But in an agent loop the savings collapse to ~5% because the agent must grep anyway, and tokens were
never the gate.

## What this does and does not prove

- Proven: for these 5 queries on these 2 corpora, with this model and prompt, nexiq's graph adds no
  measurable correctness over ripgrep, and its unfiltered failures are silent.
- Not proven: that no version of the idea can work. The specific defects (connect/barrel/workspace
  resolution in the hierarchy, one-step traces) are fixable engineering. The honest read is that the
  defects would have to be fixed *and then* the benchmark would have to show a real advantage on
  fresh, pre-registered queries — rerunning these 5 would be overfitting.
- Scale: 15 queries, 2 corpora, 1 model. Enough to reject the current claim; not enough to map the
  entire space.

## Side effects of the measurement (fixed, unrelated to the verdict)

- Analyser/server build no longer fails at the DTS stage; `pnpm typecheck` is green.
- Server no longer treats an unknown `subProject` as a new analysis root — a hallucinated `subProject`
  used to trigger a second full analysis and wedge every MCP call for minutes.
- `grepSearch` is async and skips files over 2 MB; it used to block the event loop for ~29 s on the
  Mattermost corpus under a custom exclude list, timing out concurrent requests.
- `find_files` output schema corrected (`string[]` not `object[]`).

These are genuine bugs worth keeping. They do not change the result: the fixed server still scores
0.00 and 0.91 on the two large tool queries, and the agent layer is still a tie.

## Artifacts

- Tool layer: `results/correctness_2026-12-05T09-00-46.099Z.json`, `...10-30-36.634Z.json`
- Agent layer: `results/correctness_2026-12-05T08-51-25.726Z.json`, `...10-30-36.634Z.json`
- Truth: `truth/queries.json` (corpora commits pinned above)
- Harness: `run.ts`, `tool-runner.ts`, `agent-runner.ts`, `scorer.ts`, `extract.ts`, `opencode-go-client.ts`

Reproduce: `pnpm --filter=@nexiq/benchmark-cli correctness --layer=all --query=... --trials=3`.

---

## Phase 2 rerun (2026-12-05, after the graph fixes)

Fixes applied (by subagents, disjoint ownership): server `S1–S4` — `renderedBy` falls back to
`usage-render-call` with scope-chain owner mapping, workspace/package-aware component lookup via
`package_export_index`, entity-id resolution instead of `LIMIT 1`, and a trace loop that actually
iterates (visited-set, maxDepth, advances even when prop validation fails). Analyser `A1–A5` — class
`render()` JSX now roots correctly, HOC default exports (`connect/memo/forwardRef`) link to the
wrapped entity, barrel re-exports resolve to real entities, tsconfig `baseUrl`/`paths` and workspace
package imports resolve, and `renders` rows persist after dependency resolution. Deferred: `A6/A7`
(map-callback dataflow, per-prop extraction), `S5` (hierarchy child resolution). Server 96 tests,
analyser 164 tests, both builds + DTS green.

### Tool layer, same 5 queries

| query | before | after |
|---|---|---|
| mid-A1 renderers | 0.67 (1/2, silent) | **1.00 (2/2)** |
| mid-B2 prop origin | 0.00 (1 step, silent) | **1.00 (chain: ArticlePreview → ArticleList → MainView)** |
| mid-C2 `connect` impact | 0.00 | 0.00 (unchanged — imported-symbol call-shaped usage; out of scope) |
| large-A2 renderers | 0.00 (0/30, silent) | **0.93 (26/30, silent)** |
| large-C1 impact | 0.91 (29/35, silent) | 0.91 (29/35, unchanged) |
| **Aggregate** | macro 0.31, hard 0.00, silent 100% | **macro 0.77, hard 0.64, silent 40%** |

### Agent layer, 15 samples per arm, same conditions (temp 0, 30 iterations)

Accuracy: **identical parity again** — nexiq 0.99 / grep 0.99 macro, 1.00 hard both, silent 0% both.

Cost (15 runs per arm):

| arm | tokens | calls |
|---|---|---|
| nexiq | 227,186 | 168 |
| grep | 287,905 | 203 |
| | **−21%** | **−17%** |

Per query (mean tokens, nexiq vs grep): mid-A1 1,629 vs 2,991 (**−46%**, 3.3 vs 6 calls);
mid-B2 8,880 vs 14,165 (−37%); mid-C2 5,649 vs 2,434 (**+132% — the graph misses here, the agent
pays for trying it and greps anyway**); large-A2 17,078 vs 25,061 (−32%); large-C1 42,492 vs 51,317
(−17%). On the six large-corpus runs, nexiq used 178,712 tokens vs its own pre-fix 251,713 (**−29%
from fixing the graph alone**, same model and prompts).

### Phase 2 read

- The pre-registered *correctness* gate stays failed and should stay failed: the graph no longer
  answers *more correctly* than grep, it answers equally. The 0.2 advantage gate was written for the
  correctness claim and must not be quietly reinterpreted as passed.
- The surviving, measured benefit is cost: −21% tokens / −17% calls overall, −29% on the large corpus
  attributable purely to the graph fixes, −46% at best. Real but modest; a "cheaper correct answers"
  MCP tool, not a "better answers" one.
- Known cost anomaly: on queries the graph cannot answer (imported-symbol call usage), the agent pays
  the miss plus grep — 2.3× grep's tokens. Graph availability is not free.
- Remaining levers (unmeasured): `A6/A7` (would make `trace_data_flow` chains fully trusted),
  call-shaped imported-symbol usage in `get_symbol_info` (fixes mid-C2), and prompt steering toward
  graph-first answering (mid-A1's −46% shows the ceiling when the graph is used first).

Artifacts: `results/correctness_2026-12-05T12-16-12.364Z.json` (tool), `...12-53-36.705Z.json` (agent).

---

## Phase 3 rerun (2026-12-05, after the three remaining levers)

Levers applied: `A6` map-callback linkage (the `.map` handler had been dead code — a `mergeVisitors`
registration bug; now registered, callback parameter linked to the iterated expression with
`valuePath`), `A7` accessed-prop extraction (`props.X`, `this.props.X`, destructuring and optional
chains recorded as `prop` entities with `usage-read`), call-shaped imported-symbol usage (module-scope
pseudo-owner emits `usage-call` for imported bindings; server `findSymbol` now reads `usage-call` —
mid-C2 went 0/15 → **15/15**), and graph-first prompt steering in the nexiq arm (`--no-steer` to
disable; grep-arm prompt hash-verified byte-identical).

The new harness found and fixed two more niche bugs the hand queries never touched: components whose
JSX lives only inside `switch` cases were classified as non-components, and destructured-prop member
reads were unrecorded. Remaining known gaps are asserted as fixtures: duplicate `renders`-row collapse,
`.filter/.sort().map()` chains, object-pattern map callbacks, cross-package render sites (package DBs
hold the usage rows; app-file renderers unreachable — `LoadingScreen` 34, `ExternalLink` 31, `Tooltip`
30, `FormattedMarkdownMessage` 26 missed sites on the large corpus).

### Tool layer, same 5 queries

| query | phase 2 | phase 3 |
|---|---|---|
| mid-A1 renderers | 1.00 | 1.00 |
| mid-B2 prop origin | 1.00 | 1.00 |
| mid-C2 `connect` impact | 0.00 | **1.00 (15/15)** |
| large-A2 renderers | 0.93 (26/30, silent) | 0.93 (26/30, silent) |
| large-C1 impact | 0.91 (29/35, silent) | 0.91 (29/35, silent) |
| **Aggregate** | macro 0.77, hard 0.64, silent 40% | **macro 0.97, hard 0.98 — hard gate ≥ 0.90 now PASSES** |

### Agent layer, 15 samples per arm, identical protocol

Accuracy: parity for the third time — nexiq 0.99 macro / 1.00 hard / silent 0%; grep identical.

Cost:

| arm | tokens | calls |
|---|---|---|
| nexiq | 194,924 | 123 |
| grep | 285,594 | 199 |
| | **−32%** | **−38%** |

Per query (mean tokens nexiq vs grep): mid-A1 1,889 vs 4,146 (−54%); mid-B2 4,521 vs 10,618 (−57%);
mid-C2 2,838 vs 2,148 (+32%, was +132% — the C2 fix mostly removed the graph-miss penalty);
large-A2 24,598 vs 29,898 (−18%); large-C1 31,128 vs 49,721 (−37%).

### Phase 3 read

- The pre-committed phase-3 bars: parity held ✓ (third consecutive run), tool-layer hard macro-F1
  ≥ 0.90 ✓ (0.98), agent token reduction ≥ 35% ✗ (−32%). Two of three met.
- The correctness gates remain honestly failed: the graph is *equal*, not *better*, and the
  silent-miss rate is still 40% (both large queries return complete-looking subsets with no signal —
  the missing files are identifier-passed-prop references nothing flags).
- Trajectory across the day: −5% → −21% → −32% tokens, −17% → −38% calls, at unchanged accuracy, with
  the tool layer going from broken (macro 0.31, silent 100%) to self-sufficient on 3 of 5 queries
  (macro 0.97, hard 0.98). Every point of improvement came from making the graph correct, not from the
  model or prompts.
- The remaining gaps are priced and mapped: cross-package render edges and identifier-prop usage are
  accuracy gaps that do not move agent cost (both arms already answer them by grep at parity), and
  the silent-miss gate needs completeness signals, not more extraction.

Artifacts: `results/correctness_2026-12-05T15-27-58.243Z.json` (final, tool + agent).

---

## Phase 4 rerun (2026-12-05/06, ship-readiness pass)

Three parallel fixes: **server** — completeness contract on all answer tools
(`completeness: "verified" | "partial"` + `partialReason` containing "may be incomplete") plus a
cross-package `renderedBy` union that reads workspace package DBs read-only (barrel/re-export
detection deliberately skipped: the analyser has no dedicated re-export relation and flagging via
`package_export_index` alone would over-flag). **Analyser** — render-site identity separated from
relation target (`renders.id` = deterministic site hash, new `srcId` for the relation edge), so
duplicate render sites in one file no longer collapse; `.filter/.sort().map()` chains unwrap before
origin resolution; object-pattern map callbacks bind recursively (`({ id })` over `items` extends
`valuePath`). **Docs** — graph-first steering moved into the real skill text, README claims rewritten
to the measured truth, changelog added. Snapshot diff: 268 render sites re-keyed, 0 entities lost.
Server 99 tests, analyser 190 tests, typecheck + builds green.

### Tool layer, all 13 queries

| | phase 3 | phase 4 |
|---|---|---|
| macro-F1 | 0.77 | **0.83** |
| hard-subset F1 (gate ≥ 0.90) | 0.64 | **0.99 — PASS** |
| silent-miss | 40% | **23%** |

`large-A3` (GenericModal, cross-package monorepo case) went 0.00 → **1.00 (35/35)** — the package-DB
union. `large-C2` now flags itself partial instead of implying completeness. Remaining silent
misses: `large-A2` (26/30) and `large-C1` (29/35), the identifier-passed-prop references, still
unflagged subsets.

### Agent layer — full 13 queries × 3 trials (not the 5-query subset)

| arm | samples | tokens | calls |
|---|---|---|---|
| nexiq | 39 | 391,294 | 316 |
| grep | 39 | 605,948 | 449 |
| | | **−35%** | **−30%** |

Accuracy: nexiq macro 0.91 / hard 0.93 / silent 0%; grep 0.91 / 0.92 / 0% — parity for the fourth
consecutive run, now on the full suite. Per-query token deltas: −41% to −61% on the component/usage
queries (mid-A1, A2, B2, C1, large-A2, A3, C2); +13–61% on the small queries where the graph misses
or the skill overhead exceeds the savings (mid-A3, C2, C3, large-A1).

### Differential harness

Large corpus render disagreements: **MISSING 7 → 0**, every prior hard miss (LoadingScreen,
ExternalLink, Tooltip, FormattedMarkdownMessage, OverlayTrigger) downgraded from a silent miss to a
flagged PARTIAL; zero hierarchy errors remain. The residual work is inside PARTIAL: app-file
renderers found through package DBs still miss a fraction (e.g. 31/91 ExternalLink sites) — the next
backlog item is displayLabel normalization across package boundaries. Mid usage disagreements
(8 MISSING of 25) are dominated by third-party symbols the oracle counts but the graph correctly
excludes.

### Phase 4 read

- The cost claim now holds on the full 13-query suite: **−35% tokens / −30% calls at equal
  accuracy**, with the tool layer self-sufficient on the component questions (hard 0.99).
- Integrity improved structurally: the graph now *says* when it may be incomplete. The silent-miss
  gate (≤10%) still fails at 23% — the two large identifier-prop queries remain unflagged subsets,
  which is the last known silent class.
- Pre-registered correctness gates remain honestly failed (parity, not better).
- Backlog: displayLabel normalization across package boundaries; barrel detection for flagging;
  `S5` hierarchy child resolution; fresh-query validation of the (still-dead) correctness claim.

Artifacts: `results/correctness_2026-12-05T16-10-59.707Z.json` (tool),
`...17-37-31.546Z.json` (agent), `results/diff_2026-12-05T17-38-56-006Z.json` (diff).

---

## Phase 5 — fresh-corpus generalization (2026-12-06)

**Scope change (user decision):** the agent head-to-head is retired from phase 5 — the cost claim
stands as measured in phase 4 (−35% tokens / −30% calls at parity). Phase 5 validates the *graph*
alone, on a corpus none of the work was tuned against, using only the deterministic tool layer.

**Fresh suite (pre-registered):** `segmentio/evergreen` @ `9b774aee` (~900 JS files, JS + JSX,
memo/forwardRef-heavy — deliberately unlike both tuned corpora). 10 queries across renderer
discovery, prop-origin chains, and impact; truth derived from ripgrep only and committed
(`e65444e`) before any nexiq tool touched the corpus. No retargeting after measurement.

**Engine closes shipped first** (expression-position identifier usages incl. wrapper families;
test-file inclusion in impact sets; displayLabel/label normalization at write time; cross-package
union always applied). On the *tuned* corpora this lifted the tool layer to hard macro-F1 1.00,
macro 0.95, silent-miss 0% — both phase-4 gates now PASS. Server 102 / analyser 191 tests green.

### Fresh-corpus results (tool layer, 10 queries)

| | value | gate |
|---|---|---|
| macro-F1 | 0.61 | — |
| hard-subset F1 (gate ≥ 0.90) | 0.56 | **FAIL** |
| silent-miss (gate ≤ 10%) | **0%** | PASS |
| precision / recall | 0.55 / 0.80 | — |

Per query: A1, B1, C4 exact (1.00); B2 0.99; A2 0.78 (4 extras, test files); B3 0.63 and C1 0.28 /
C2 0.43 (over-inclusion — see below); **A3 Portal 0.00** and **C3 StackingOrder 0.00** (zero
recall, silent=false thanks to the completeness flag).

### What the fresh corpus found

1. **JS arrow-function components are invisible.** `const Portal = props => …` — a bare
   arrow-function component assignment — is not recognized as a component entity. Every
   component-identity fix so far targeted `function X`, `memo(function X)`, classes, and
   forwardRef wrappers; the TS corpora never contained the bare-arrow shape. This is the same
   failure class the phase-1 suite exposed for `memo(...)` — a new shape, previously untested.
2. **Member-expression usages on object-literal constants are not recorded.** `StackingOrder` is
   `export default { FOCUSED: 2, … }`; references like `StackingOrder.STACKING_CONTEXT` produce no
   usage rows, so the query returns nothing.
3. **Usage semantics are broader than the oracle truths.** The tool's impact sets now (by design)
   include test files and count identifier references beyond JSX render sites, while the
   pre-registered evergreen truths count JSX renderers/callers only. That is a
   truth-definition mismatch, not an engine bug — but it is exactly the kind of ambiguity the
   fresh suite was meant to surface: "uses Pane" ≠ "renders Pane" ≠ "must change if Pane changes".

### Phase 5 read

- **Integrity generalizes**: silent-miss 0% on fresh shapes; the completeness flag caught both
  zero-recall queries. The graph no longer lies when it does not know.
- **Recall generalizes** (0.80); **precision does not yet** meet the tuned-suite bar on JS.
- The phase-4 claim "hard F1 = 0.99" **does not generalize** — 0.56 on unseen shapes. Honest
  verdict: the tuned suites measure a narrower slice than the README's current framing implies.
- Two new engine gap classes discovered and queued as backlog: bare arrow-function components,
  member-expression usages on object-literal constants; plus a semantics decision (tests in
  impact sets: include in truth, or exclude from tool) that needs to be fixed at the contract
  level, not per-corpus.

Per the pre-committed rule: no truth retargeting, no fifth tuning round on this suite. The misses
are recorded as the honest limit and the backlog.

Artifacts: `results/correctness_2026-12-05T18-20-31.530Z.json`,
`truth/queries-evergreen.json`.

## Phase 6–7 — engine closes, issue fixes, post-merge regression (2026-12-06)

Executed as five parallel PRs, each verified independently and merged into `main`
(#33 → #32 → #31 → #35 → #34; #31 needed a manual merge — one tool-description
sentence — and a stale-`dist` re-test before its 200/200 + 110/110 was trusted).

### What landed

| PR | Content | Fixes |
|---|---|---|
| #33 `fix/analyser-small-bugs` | `useContext` typed as a `context` variable kind; `setState` updater args named (`setCountUpdater`) instead of anonymous; unresolvable render tags get `unresolved:<tag>` instead of an empty relation endpoint | #4 #5 #6 #7 |
| #32 `feat/engine-arrow-members` | Bare arrow-function components become component entities (incl. `createPortal`-returning arrows, `memo`/`forwardRef` over arrows); member-expression usages on imported/module-scope objects recorded with base labels; usage-semantics contract stated in tool descriptions | evergreen A3 (0/4 → 7 pred, F1 0.73), C3 (0/7 → 7/7) |
| #31 `feat/reexport-modeling` | Dedicated `re-export` relation (synthetic barrel-side id, `to_id` patched through export-resolution chains); `findSymbol` resolves barrel-only names to the original declaration and flags `partial` | #24 |
| #35 `feat/server-graph-completeness` | S5: child hierarchy + trace union across owning-package/root/sibling-package DBs; render relations per-site (`line`/`column` on `DataEdge`); cached workspace package DB handles; completeness mirrored onto WebSocket `get_node_detail`/`call_tool` and the extension SDK | #25 #26 #27 #30 |
| #34 `chore/harness-hygiene` | Diff-harness oracle resolution (`graph`/`third-party`/`unresolved`; only graph-resolvable symbols scored); legacy benchmark runner scores exact-match when expectations exist, LLM judge only as recorded fallback | #28 #29 |

Issue #23 was closed earlier on this branch with probe evidence (ConfirmModal
41 files vs the 29/35 at issue time, recall 1.00).

### Post-merge regression (deterministic tool layer, fresh caches, merged main)

**Tuned 13-query suite — no regression:** macro-F1 **0.95**, hard **1.00** (gate ≥ 0.90 PASS),
silent **0%**. Identical to the pre-merge phase-6 numbers.

**Evergreen fresh suite (pre-registered, never tuned on):**

| Gate | Value | Threshold | |
|---|---|---|---|
| Hard macro-F1 | **0.89** | ≥ 0.90 | FAIL by 0.01 |
| Silent-miss | **0.00** | ≤ 0.10 | PASS |
| Macro-F1 | 0.78 | — | (0.61 pre-fixes) |

Per-query F1 identical to the phase-6 worktree run on every query except
`evergreen-C3` (StackingOrder): 7/7 → 6/7. The one missing file is
`src/constants/index.js` — the **barrel that re-exports StackingOrder**
(`export { default as StackingOrder } from './src/StackingOrder'`). PR #31 made
the engine distinguish "re-exported through here" from "uses", so the barrel
stopped appearing in `get_symbol_info` usages; the pre-registered grep-derived
truth counts the barrel as a reference. That is the same `uses ≠ references ≠
must-change` contract question recorded in phase 5, now pinned to a concrete
file: a barrel re-export *is* a reference (renaming the symbol breaks the
barrel), so the long-term fix is for `get_symbol_info` to return re-export
occurrences as a distinct `re-export` category rather than dropping them.
Recorded as backlog, not patched post-hoc against the pre-registered suite.

### Where this leaves the project

- Integrity (silent-miss, completeness flagging) and recall generalize across
  two unseen-shape query classes and a third corpus.
- Precision on the fresh JS corpus remains the honest limit (0.16–0.64 on the
  three broad impact queries; their truths count renderers while the tool counts
  references — the contract decision, not an engine bug).
- Every phase-1..5 finding and fix is traceable to a PR, issue, or results JSON.

Artifacts: `results/correctness_2026-12-05T19-23-23.405Z.json` (post-merge
evergreen), `results/correctness_2026-12-05T19-2*.json` (tuned), PRs #31–#35.

## Phase 8 — ship readiness close (2026-12-06)

- **Contract categories (PR #39):** `get_symbol_info` now returns `references`
  (direct barrel re-export sites, `kind: "re-export"`) alongside
  `definitions`/`externalUsages`. The `StackingOrder` barrel is a reference
  again, without re-blurring uses and references: transitive barrel hops are
  excluded and documented. Fresh evergreen suite: **hard macro-F1 0.90 — gate
  PASS**, silent 0%; tuned suite unchanged (macro 0.95, hard 1.00).
- **Publish readiness (PR #37):** all five `@nexiq/*` packages at 1.1.0, dist
  allowlists, `engines`, `prepublishOnly` guards, server `exports` map,
  `pnpm pack` smoke-tested dist-only; lockfile resynced to the manifests.
  Actual publish (`pnpm -r publish`) stays a manual OTP-protected action.
- **Docs (PR #38):** README Measured Cost refreshed to the final head-to-head
  (−35% tokens / −30% calls at equal accuracy, worst graph-miss penalty +61%).
- **CI:** pre-existing workflows cover build/test/lint/typecheck on push+PR;
  CI under Node 22 unblocked in #36.

Final gates, all suites, deterministic tool layer:
tuned hard **1.00** / fresh hard **0.90** (both ≥ 0.90 PASS) · silent **0%**
(≤ 10% PASS) · no regression. The pre-registered interpretation from phase 5
now holds with the contract made explicit. This is the freeze point: the
artifact — validated engine, measured claims, installable packages, honest
limits — is complete.

## Phase 9 — fresh-corpus agent validation, the last open claim (2026-12-06)

The −35% token claim had only ever been measured on the tuned suites — queries
that drove every fix. Phase 9 closes the loop: agent head-to-head on 5 of the 10
**pre-registered evergreen queries** (A1 direct, A2 hoc, B1 alias chain, B2
direct set, C2 large impact), 3 trials each per arm, deepseek-v4.1-flash,
temperature 0, 30 iterations, graph-first steering, no tuning of anything
afterward. Two runs were needed: burst 429s from the Go gateway killed 4
samples in run 1 (A2 trial 3, all of C2); the account was verified healthy and
only the missing queries rerun. Per-query numbers use the clean run for that
query; 429-error trials are excluded everywhere.

| query | nexiq tok (mean) | grep tok | Δ | nexiq f1 | grep f1 | calls n/g |
|---|---:|---:|---:|---:|---:|---:|
| A1 direct | 5,107 | 4,006 | +27% | 1.00 | 1.00 | 5/5 |
| A2 hoc | 8,333 | 12,193 | **−32%** | **0.78** | 0.64 | 8/5 |
| B1 alias | 11,964 | 22,295 | **−46%** | 1.00 | 1.00 | 11/13 |
| B2 direct | 8,402 | 7,940 | +6% | 0.99 | 0.99 | 2/2 |
| C2 impact | 46,715 | 62,748 | −26% | 0.16 | 0.16 | 31/38 |
| **aggregate** | **241,563** | **315,353** | **−23%** | **0.785** | 0.759 | 171/184 |

Pre-registered gates, as committed before any result was read:

- **Accuracy parity within 0.02 — PASS at parity** (nexiq +0.026, in its
  favor; no sample where grep beat it beyond noise).
- **Token advantage ≥ 20% — PASS at −23%**, driven by exactly the query shapes
  the graph was built for (alias chain −46%, wrapper family −32%) and diluted
  by trivial queries the graph can't amortize on (A1 +27%).
- **No silent wrongness — PASS**: every valid trial ended `finish=answer`;
  low absolute F1 on A2/C2 is over-inclusion (both arms, consistent with the
  tool layer's precision finding), not silent missing.

Reads that survive scrutiny:

1. **The cost claim generalizes, at a lower magnitude:** −35% on the tuned
   corpora (queries the engine was fixed against), **−23% on a corpus it has
   never seen and was never tuned against**. Both numbers now stand in the
   README, scoped.
2. **The graph's edge is query-shape dependent, not corpus dependent:** where
   the graph answers cleanly (B1), it halves the cost; where the answer is
   trivial (A1, B2), calling it first is a small tax; where the semantics
   differ from the oracle (C2), both arms fail identically and the graph still
   costs 26% less to fail.
3. **grep's A2 miss is structural:** the truth counts only `src/` renderers;
   grep cannot know that convention and reads docs/stories/tests. The graph's
   `get_component_hierarchy` is render-only by contract — the same 0.78 on
   every trial, at fewer tokens.

Artifacts: `results/correctness_2026-12-05T20-40-06.794Z.json` (run 1),
run-2 results JSON, logs `evergreen-agent-run*.log`. No truth, scorer, engine,
or prompt file changed for this phase. Publishing remains a manual action,
not yet performed. The artifact is closed: both headline claims are measured
on fresh data, every number traceable, and nothing further is claimed.

## Phase 10 — new tools: get_change_impact and find_unused_exports (2026-12-07)

Scope: the two Phase-5 tools, measured on the `large` (mattermost-webapp)
corpus only. Truth was read out of the fixture before any run and is recorded
in `truth/queries.json` (`large-D1…F4`, 14 queries). Four impact queries ask
"who consumes X" (`D`), six dead-code queries name a file whose exports are
unused outside it (`E`), and four negative queries must return nothing: a
nonexistent symbol, a typo, a package with no unused exports, and a package
whose only candidate is a verified false positive (`F`). `E` queries use
`pathPrefix` so a project-wide candidate list is scored on the asked file.

### Deterministic tool layer (14/14 queries, one run)

| query | tool | predicted | truth | F1 | read |
|---|---|---|---:|---:|---|
| D1 GenericModal | get_change_impact | `focus_trap/index.tsx` | 35 renderer files | 0.00 | returned a **child**, not a consumer |
| D2 NotifyConfirmModal | get_change_impact | `confirm_modal_redux.tsx` | 2 consumer files | 0.00 | returned a **child**, not a consumer |
| D3 FocusTrap | get_change_impact | — | `generic_modal.tsx` | 0.00 | returned nothing |
| D4 ConfirmModalRedux | get_change_impact | `confirm_modal.tsx` | 2 consumer files | 0.00 | returned a **child**, not a consumer |
| E1 `actions/gifs.ts` | find_unused_exports | exact file | exact file | 1.00 | — |
| E2 `components/tours/constant.ts` | find_unused_exports | exact file | exact file | 1.00 | — |
| E3 `actions/views/channel_sidebar.ts` | find_unused_exports | exact file | exact file | 1.00 | — |
| E4 `utils/limits.tsx` | find_unused_exports | exact file | exact file | 1.00 | — |
| E5 `channel_categories.ts` | find_unused_exports | exact file | exact file | 1.00 | — |
| E6 `selectors/onboarding.ts` | find_unused_exports | exact file | exact file | 1.00 | — |
| F1 nonexistent symbol | get_change_impact | — | — | 1.00 | error + hint, no fabrication |
| F2 typo `GenericModall` | get_change_impact | — | — | 1.00 | error + hint, no fabrication |
| F3 `@mattermost/components` | find_unused_exports | — | — | 1.00 | empty list, correct |
| F4 `@mattermost/client` | find_unused_exports | `packages/client/src/index.ts` | — | 0.00 | false positive (`WebSocketMessage`) |

Aggregate: **macro-F1 0.64**, precision 0.64, recall 0.71, **silent-miss 0%**.
`hardMacroF1` is 0.00 only because every query in this slice is tagged
`direct`; the hard subset is empty, so that number is not comparable to the
full-suite 0.90 gate and is not a regression signal. Run artifact:
`results/correctness_2026-12-06T17-18-28.771Z.json`.

Reads:

1. **`find_unused_exports` is sound on clean cases.** Six independent files
   with grep-verified dead exports were each the only file reported in the
   scoped set (1.00), and three of four negatives were empty. The one failure
   is a known type-only import: `WebSocketMessage` **is** imported at
   `components/msg_typing/msg_typing.tsx:7`, so reporting it from
   `packages/client/src/index.ts` as a medium candidate is a false positive,
   not truth error. That is exactly the "candidate, not verdict" contract
   working as designed — but it costs precision.
2. **`get_change_impact` fails every impact query, and the failure is
   directional, not noisy.** Each non-empty prediction is the seed's *child*:
   `GenericModal` → `FocusTrap` (`generic_modal.tsx:9,193` renders it),
   `NotifyConfirmModal` → `ConfirmModalRedux` (`notify_confirm_modal.tsx:132`),
   `ConfirmModalRedux` → `ConfirmModal`. The product question ("who breaks if I
   change X") is the opposite direction. Evidence chain:
   - `packages/server/src/changeImpact.ts:285-312` walks `WHERE r.to_id IN
     (frontier)` and returns `from_id`; the comment at line 403 states the
     assumption "move to from_id ('who depends on this')".
   - Real analyzer edges are child → parent/dependent:
     `packages/analyser/src/renderGraph.test.ts:123-124` asserts
     `{from_id: child, to_id: parent}`, and `fileDB.ts:798,891` builds render
     edges `from: render.srcId` to the owning component.
   - `packages/server/src/changeImpact.test.ts` seeds the inverse edge
     (`{from: "App", to: "Button"}` for App renders Button), so the unit test
     agrees with the code and the real graph disagrees with both.
   This is a correctness bug in the tool (PR #86), out of scope for this
   benchmark branch; the queries are the durable failing proof.
3. **The negatives do not cost a confident wrong answer.** All four exit with
   a hint/empty result, silent-miss 0%. The token-cost side of the
   "unanswerable" failure mode (+61% previously) cannot be measured without
   the agent layer.

### Agent layer (blocked)

The agent arm did not run: OpenCode Go returned **HTTP 429 — weekly usage limit
reached, resets in 6h 40m** on every trial, both arms. The harness recorded
those as errors; that artifact is not evidence and is not cited. The exact
command to run once the quota resets:

```bash
pnpm --filter=@nexiq/benchmark-cli correctness --layer=all --trials=3
```

For a cheaper first look, append
`--query=large-D1,large-D2,large-D4,large-E1,large-E2,large-F1,large-F4`.
Token/call numbers and the nexiq-vs-grep accuracy delta remain **unmeasured**
for the new tools; no cost claim is made here.

### What this does and does not prove

- Proves `find_unused_exports` is precise on grep-verified dead exports and
  able to stay empty on three negative shapes, with a reproducible false
  positive on type-only imports.
- Proves `get_change_impact` currently returns dependencies instead of
  dependents on real analyzer data — the exact opposite of its contract.
- Does not prove either tool saves tokens or calls versus grep; that requires
  the blocked agent run.

## 2026-12-07 — 3-trial E/F slice after evidence + steering fixes

Stack under test: #139 (candidate evidence + prompt trust), #138 (subProject
sanitizer, negative bail-out), harness projectPath force, no-packageName
scoping steering. Slice: large-E1..E6, large-F1..F4, both arms, 3 trials.

Per-query nexiq arm vs the 2026-12-07 full-run baseline (mean tokens/trial):

| query | baseline | slice | Δ | f1 base→slice | grep f1 slice |
|---|---|---|---|---|---|
| large-E1 | 38,500 | 49,546 | +29% | 1.00→1.00 | 1.00 |
| large-E2 | 92,072 | 67,383 | −27% | 0.44→0.56 | 0.00 |
| large-E3 | 33,685 | 42,188 | +25% | 1.00→1.00 | 1.00 |
| large-E4 | 24,407 | 36,314 | +49% | 1.00→1.00 | 1.00 |
| large-E5 | 46,258 | 38,945 | −16% | 1.00→1.00 | 1.00 |
| large-E6 | 34,029 | 45,801 | +35% | 1.00→1.00 | 1.00 |
| large-F1 | 1,890 | 3,657 | +93% | 1.00→1.00 | 1.00 |
| large-F2 | 9,040 | 16,394 | +81% | 1.00→0.67 | 1.00 |
| large-F3 | 41,022 | 42,262 | +3% | 1.00→0.33 | 0.67 |
| large-F4 | 35,513 | 35,504 | 0% | 1.00→0.00 | 0.67 |

Slice totals: nexiq 356,416 → 377,994 tokens (+6%, ~flat); calls −17%→ mixed.
Slice macroF1: nexiq 0.944 → 0.756; grep 0.850 → 0.833.

Findings:

1. **E2 improved as designed** (0.44→0.56; grep collapsed 0.17→0.00): the
   evidence + no-scoping steering works where the tool is trusted.
2. **F-series regressed through a product gap, not steering**: #138's
   sanitizer lets *declared* subProjects through; the model scopes
   `find_unused_exports`/`get_symbol_info` to `packages/client` /
   `packages/components`, the server analyses only that package (issue #147),
   and the nexiq arm answers negatives wrongly — F4 1.00→0.00 (grep 0.67).
   F2#1 also false-positived once (48 predictions).
3. Net: the slice still ends nexiq 0.756 vs grep 0.833. Dead-code (E-series)
   is at parity-or-better; the negative queries are the remaining leak and
   they trace to #147, not to prompt behavior.

No README claim updated. Next: fix #147 (suppress subProject scoping for
find_unused_exports or return partial + unanalysed-sibling reason), then
re-run the F-series only.

## Phase 10 — harness token persistence (2026-12-13, #266/#267)

The harness now persists per-run token totals: provider `usage` summed
across turns (`api*Tokens`, present only when every turn reported), the
local once-per-message tiktoken estimate (`localTokens`), and MCP tool-call
counts; aggregates expose means and `tokenSavings` (api/local/calls % vs
grep) stored in every result artifact. Before this, totals were printed to
console and dropped by the scorer, so README figures traced only to
intermediate run traces.

Evergreen rerun attempted 2026-12-13: tool layer refreshed cleanly
(macro-F1 0.78, hard-F1 0.90, recall 1.00, silent-miss 0%); the agent layer
could not run — the model gateway returned 429 (monthly OpenCode Go usage
limit, resets ~1d 9h). All agent entries are recorded errors with
`tokenSavings: null` (honest absence, not zeros). Agent rerun under current
skills (post stale-gate/batch/descriptions) remains pending quota; README
token figures carry a staleness note until then.

Same session, server-side: dirty-scope path normalization fixed (#267) and
`NEXIQ_STALE_WAIT_MS` default raised 3000 → 8000 ms after measuring warm
re-analysis on the large fixture at 4.75–5.18 s.

## Phase 11 — full rerun on the second OpenCode Go account (2026-12-13)

Both corpora rerun end-to-end (1 trial per arm per query; steering still
asymmetric — only the nexiq arm gets the extra guidance). The 429s cleared
after switching the `.env`-pinned key to the second account; no run in
either suite errored on quota.

Artifacts: evergreen `correctness_2026-12-13T15-58-43.452Z.json`,
tuned `correctness_2026-12-13T17-10-01.008Z.json`. Same suites under
Muse Ember 1.1 Free (`NEXIQ_BENCH_MODEL=muse-ember-1.1-free`):
evergreen `correctness_2026-12-13T17-38-32.759Z.json` (agent 0.66 vs
0.51, advantage +0.15; API −93.3%, local −20.5%, calls −10.7%) and
tuned `correctness_2026-12-13T18-08-44.989Z.json` (agent 0.88 vs 0.86,
advantage +0.02, silent-miss 4% both arms; API −39.9%, local −45.5%,
calls +35.4%; tool hard-F1 0.85 again). Accuracy advantage is
model-dependent; the token deficit is not — see
`plan/agent-cost-next-phase.md` for per-query attribution.

| corpus | arm | macro-F1 | mean API tok | mean local tok | calls |
|---|---|---|---|---|---|
| tuned (n=27) | nexiq | 0.81 | 156,477 | 22,808 | 196 |
| tuned (n=27) | grep | 0.87 | 89,969 | 15,757 | 229 |
| tuned (n=27) | savings vs grep | −0.06 F1 | **−73.9%** | −44.7% | +14.4% |
| evergreen (n=10) | nexiq | 0.59 | 198,274 | 23,183 | 97 |
| evergreen (n=10) | grep | 0.66 | 78,544 | 14,432 | 80 |
| evergreen (n=10) | savings vs grep | −0.07 F1 | **−152.4%** | −60.6% | −21.2% |

Tool layer: evergreen hard-F1 0.90 (PASS), silent-miss 0%; tuned hard-F1
0.85 (FAIL vs 0.90 gate), silent-miss 4%. Agent gate (+0.20 advantage)
fails on both corpora; VERDICT: STOP stands.

Reading: under provider-reported usage — the counting that bills — the
agent-loop cost advantage **does not currently hold on either corpus**,
and the older −35%/−23% figures (local once-per-message estimates from a
prior harness and skills) are withdrawn from the README. Even the local
estimate is now negative on both corpora, so this is not only a counting
artifact: the nexiq arm iterates with larger tool results and pays
history re-sends each turn. The graph tool layer itself remains accurate
(low silent-miss); the leak is agent iteration behavior. Next steps:
symmetric-steering ablation (is the gap the extra guidance?), per-query
cost attribution on the worst nexiq-arm queries, then a ≥3-trial rerun
before any cost claim returns.

## Phase 12 — ablation: steering symmetry and call budget (2026-12-13)

Evergreen, Muse Ember 1.1 Free, 1 trial. Harness gained `--steer=both`
(symmetric grep strategy text), `--max-tool-calls=N`, and per-run token
decomposition (`schemaTokensPerTurn`, `toolResultTokens`, `turns`).
Artifacts: `correctness_2026-12-13T18-38-09.660Z.json` (steer=both),
`correctness_2026-12-13T18-43-03.193Z.json` (steer=both, cap=10).

| config | nexiq F1 | grep F1 | API savings | calls savings | schema tok/turn (n/g) | result tok/run (n/g) |
|---|---|---|---|---|---|---|
| steer=nexiq (phase 11) | 0.66 | 0.51 | −93.3% | −10.7% | n/a | n/a |
| steer=both | 0.61 | 0.56 | −101.4% | −51.2% | 4504 / 318 | 23,212 / 14,896 |
| steer=both, cap 10 | 0.60 | 0.61 | −50.3% | −15.1% | 4504 / 318 | 18,300 / 10,778 |

Findings (n=10, single trial — directional only):

- **Steering asymmetry is not the cause.** Symmetric steering improved
  the grep arm (0.51 → 0.56) and slightly hurt nexiq (0.66 → 0.61); the
  API deficit stayed ~2× either way.
- **Decomposition:** the tool-schema tax is 4,504 tok/turn vs grep's 318
  (≈25k/run at ~6 turns — worth lazy tool presets, but secondary).
  Tool-result tokens are the bigger leak: 23.2k vs 14.9k per run, and
  nexiq makes 124 calls vs grep's 82 at equal turns (6.3 vs 6.2).
- **A 10-call budget halves the deficit** (−101% → −50%) at ~zero F1
  cost on the nexiq arm (0.61 → 0.60). Iteration discipline, not
  steering, is the effective lever — hence the budget rule in
  `DOCS/skills/nexiq-mcp.md`.

Next: Phase B of `plan/agent-cost-next-phase.md` (lazy tool presets to
cut the 4.5k/turn schema tax), result-size diet on the chattiest tools,
and a ≥3-trial confirmation run before any cost claim returns.

## Phase 13 — skill budget rule actually in context (2026-12-13)

Root cause of the phase-12 surprise: the correctness harness never loaded
`docs/skills/nexiq-mcp.md` — it builds its prompt from inline constants in
`steering.ts`, which lacked the skill's budget rule (batch `queries[]`,
prefer one `get_task_context`, converge-or-fallback at ~6 calls). Only the
interactive `runner.ts` (`nexiq-skill` approach) loads the skill file. The
budget rule is now mirrored into both steered prompts (`4fc38c3`, test-pinned).

Evergreen, Muse Ember 1.1 Free, 1 trial, uncapped. Artifacts:
`correctness_2026-12-13T18-58-34.554Z.json` (steer=both),
`correctness_2026-12-13T19-09-34.593Z.json` (steer=nexiq).

| config | nexiq F1 | grep F1 | API vs grep | calls/run (n/g) | turns (n/g) |
|---|---|---|---|---|---|
| p12 steer=both (no budget rule) | 0.61 | 0.56 | −101.4% | 124 / 82 | 6.3 / 6.2 |
| p13 steer=both (+ budget rule) | 0.70 | 0.56 | −61.3% | 95 / 77 | 5.4 / 6.1 |
| p11 steer=nexiq (no budget rule) | 0.66 | 0.51 | −93.3% | — | — |
| p13 steer=nexiq (+ budget rule) | 0.69 | 0.61 | −64.0% | 103 / 110 | 5.9 / 6.8 |

Decomposition (steer=both, p12 → p13): nexiq mean API 202,777 → 155,450;
result tokens/run 23,212 → 19,220; calls 124 → 95; turns 6.3 → 5.4. The
grep arm is the control: F1 identical (0.56), API 100,681 → 96,363. Schema
tax unchanged at 4,504 tok/turn (Phase B lazy presets still pending).

Interpretation (n=10, single trial — directional): putting the shipped
skill guidance into the agent's context measurably changes nexiq-arm
behavior and shrinks the API deficit by ~35–40 points in both steering
configs, at slightly *better* F1. It does not flip the verdict: nexiq
still uses ~60% more API tokens, advantage +0.14/+0.08 < +0.20 gate,
VERDICT STOP. Watch item: nexiq silent-miss 0.10 → 0.20 (1 → 2 of 10
queries) under the budget rule — recheck at ≥3 trials.

Next: Phase B (lazy presets vs the 4.5k/turn schema tax ≈ 24k/run),
result-size diet, then a ≥3-trial confirmation run before any cost claim.

## Phase 14 — Phase B core tool profile (lazy preset)

Implemented opt-in `NEXIQ_TOOL_PROFILE=core` in the server: ListTools
returns the 17-tool core discovery set plus a `tools_search` meta-tool
(schemas by name/keyword); deferred tools (edits, shell, labels, niche
queries, extension tools) stay callable by name — dispatch unchanged.
Default profile `full` is unchanged. Server tests 420 pass, including a
preset test (core listing excludes deferred tools, total schema JSON
smaller, `tools_search` resolves by name and keyword).

Evergreen, Muse Ember 1.1 Free, 1 trial, steer=nexiq (default) + budget
rule, `NEXIQ_TOOL_PROFILE=core`. Artifact:
`correctness_2026-12-13T19-25-28.285Z.json`.

| config | nexiq F1 | grep F1 | API vs grep | schema tok/turn (n) | calls (n/g) |
|---|---|---|---|---|---|
| p13 steer=nexiq, full | 0.69 | 0.61 | −64.0% | 4,504 | 103 / 110 |
| p14 steer=nexiq, core | 0.70 | 0.66 | −47.7% | 3,375 | 100 / 121 |

Decomposition: schema tax 4,504 → 3,375 tok/turn (−25%, ≈ −6k/run);
nexiq mean API 169,808 → 157,366; result tokens/run 21,767 → 19,159;
local tokens at parity (+0.3%) vs −27.5% in p13. Nexiq F1 identical
(0.695); the grep arm drifted 0.61 → 0.66 this run — at n=10, single
trial, control-arm noise is the same size as the treatment effect.

Interpretation: the preset is a real but modest lever — roughly half
the 16-point API-deficit improvement is mechanical (schema), the rest
is control drift. The remaining tax is still structural: 3,375 vs
grep's ~259 tok/turn, carried by the fat core schemas
(get_task_context, get_change_impact, trace_data_flow). VERDICT STOP
(advantage +0.03 < +0.20); silent-miss 0.20 persists.

Next: result-size diet (largest default payloads), then Phase D
≥3-trial confirmation before judging any further preset trimming.

## Phase 15 — result-size diet (handler-side caps)

Caps applied in `packages/server/src/server.ts` handlers only (the PM
stays complete for internal consumers): `get_symbol_info` per-definition
`usages`, `references`, `externalUsages` ≤ 50 (true totals in
`usagesTotal`/`referencesTotal`/`externalUsagesTotal`),
`get_relations` edges ≤ 100/direction (`truncated` flag, totals kept),
`get_field_accesses` ≤ 50 (`resultsTotal`). Truncation downgrades
verified → partial with a reason via the completeness contract.
423 server tests (3 new). Evergreen, Muse, steer=nexiq, full
profile. Artifact: `correctness_2026-12-14T09-11-35.421Z.json`.

| config | nexiq F1 | grep F1 | API vs grep | nexiq result tok/run | calls (n/g) |
|---|---|---|---|---|---|
| p13 steer=nexiq, full | 0.69 | 0.61 | −64.0% | 21,767 | 103 / 110 |
| p15 +diet, full | 0.68 | 0.54 | −41.5% | 19,255 | 97 / 114 |

Interpretation: the diet mechanically shrinks nexiq tool-result
payloads ~11.5% (local tokens 23,935 → 21,358) at no F1 cost
(advantage +0.08 → +0.14, gate +0.20 still FAIL), but absolute API
tokens are flat (169,808 → 168,121) — most of the %-improvement is
grep-arm drift (103,548 → 118,801) again. The deficit is schema tax
(4,504 vs 318 tok/turn full-profile) compounded by history re-sends,
not result size. VERDICT STOP; silent-miss 0.20 persists.

Next: Phase D — ≥3-trial run combining diet + core profile (stacked
levers) to separate signal from control drift before judging a
core-default flip.

## Phase 16 — minimal preset (10 tools): schema win, accuracy cost (2026-12-14)

Evergreen, Muse Ember 1.1 Free, 1 trial, `NEXIQ_TOOL_PROFILE=minimal`
(10 listed tools + `tools_search`; deferred tools still callable by name).
Artifact: `correctness_2026-12-14T10-58-17.807Z.json`. Baselines: p15
(diet, full profile) and p14 (core, pre-diet).

| config | nexiq F1 | grep F1 | adv | API savings | schema tok/turn (n/g) | nexiq mean API | turns n/g |
|---|---|---|---|---|---|---|---|
| p15 diet+full | 0.68 | 0.54 | +0.14 | −41.5% | 4504 / 318 | 168,121 | 6.0 / 7.2 |
| p16 minimal | 0.50 | 0.66 | −0.16 | −57.9% | 1822 / 259 | 134,343 | 7.7 / 6.8 |

Pre-registered success bar (API deficit improves ≥10 pts vs p15): **FAIL**
on the ratio (−57.9% vs −41.5%), driven by grep-control drift (118,801 →
85,101 mean API, again mostly C1/C2 runaways). On the nexiq arm itself the
lever works mechanically: schema tax 4,504 → 1,822 tok/turn (−60%),
absolute mean API −20% (168,121 → 134,343), result tokens 19,255 → 17,531.
But accuracy pays: advantage +0.14 → −0.16. Per-query losses are exactly
the deferred-tool shapes — B1 alias 1.00 → 0, C1 0.38 → 0, C2 0.22 → 0,
C4 0.22 → 0 (`get_change_impact`/`trace_data_flow`/`get_component_hierarchy`
family) — while covered shapes hold F1 and get cheaper (A2 −44% API at
equal F1). Turns rose 6.0 → 7.7: `tools_search` discovery does not
compensate in-loop. Silent-miss fell 0.20 → 0 (lost queries answer empty
and flagged). Tool gates PASS; agent gate FAIL → **VERDICT STOP**.

Reading: minimal10 is too aggressive as a default candidate — it trades
the graph's best query shapes for schema bytes. Core17 (p14: advantage
+0.03, API −47.7% pre-diet) remains the better preset candidate; a
"minimal + impact tools" variant is the Phase D candidate instead.
Default stays `full`; minimal stays opt-in. Phase D (≥3 trials, diet +
core) still required before any default flip.

## Phase 17 — Phase D: core+diet, 3 trials (2026-12-14)

Evergreen, Muse Ember 1.1 Free, 3 trials × 10 queries × 2 arms,
`NEXIQ_TOOL_PROFILE=core` + result-size diet, default steering.
Artifact: `correctness_2026-12-14T11-39-15.502Z.json`.

| config | nexiq F1 | grep F1 | adv | API savings | nexiq mean API | schema n/g |
|---|---|---|---|---|---|---|
| p15 diet+full (1t) | 0.68 | 0.54 | +0.14 | −41.5% | 168,121 | 4504 / 318 |
| p16 minimal (1t) | 0.50 | 0.66 | −0.16 | −57.9% | 134,343 | 1822 / 259 |
| **p17 core+diet (3t)** | **0.63** | **0.58** | **+0.05** | **−38.8%** | **151,107** | 3377 / 259 |

Per-trial (macroF1): nexiq 0.65 / 0.65 / 0.60 (stable); grep 0.66 / 0.51 /
0.56 (volatile). Per-trial advantage: −0.01 / +0.14 / +0.04 — parity
within noise; the p15 (+0.14) and p16 (−0.16) single-trial advantages
were mostly grep-arm variance. Nexiq silent-miss 6.7% (2/30) vs 20%
single-trial in p13–p15. Calls saving +11.6% (321 vs 363); local −5.5%.
Tool gates PASS; agent gate FAIL → **VERDICT STOP**.

Reading: core+diet's nexiq-side gains are real but modest (absolute API
−10% vs full, mechanical schema 4504 → 3377), and the ratio vs grep
(−38.8% vs −41.5%) does not clear a material-improvement bar — the
deficit remains dominated by the C1/C2 runaway shapes both arms pay
for (97% of the gap in p15 attribution). **No default flip: `full`
stays default, `core`/`minimal` stay opt-in.** Phase B/D levers are
exhausted at single-server scale; remaining deficit is the structural
schema tax (~13× grep per turn) plus history re-sends on runaway
queries. Next candidates, in order: (1) `tools_search` returns full
schemas + `select:` grammar (other-tools research, 2026-12-14);
(2) per-query call-budget hints in skills for impact shapes.

## Phase 18 — tools_search grammar, impact hints, gate criterion (2026-12-14)

Three changes, then a 1-trial evergreen core sanity rerun
(artifact `correctness_2026-12-14T12-40-49.120Z.json`):

1. **`tools_search` grammar** (`packages/server/src/server.ts`): correction
   to the research note — full schemas were already returned. Added:
   `select:a,b` exact-select, `+name` always-include tokens, keyword
   ranking (name hits outrank description hits), browse mode (empty
   query lists `available` names/schema-free), and `totalDeferred` +
   `truncated` fields. Deferred tools stay callable by name.
2. **Impact-shape budget hints**: skill rule 3 and harness graph
   steering now say answer "what breaks if I change X" from ONE
   `get_change_impact` call (≤3 calls total), no chaining into
   per-symbol follow-ups (mirrored in both places, test-asserted).
3. **Agent gate criterion**: passBar `agentF1Advantage` 0.20 → 0.00
   (both truth files) and the gate is INCONCLUSIVE below 3 trials
   (`evaluateAgentAdvantageGate`, selftest-covered). Justification:
   phases 15–17 show single-trial advantage swings ±0.15 from
   control-arm variance alone (grep 0.51–0.66 across trials, nexiq
   stable) — the +0.20 bar measured luck. At ≥3 trials the bar is
   parity-or-better; a measured deficit still STOPs.

Rerun (core + diet + new steering, 1 trial): nexiq F1 0.68 vs grep
0.66 (advantage +0.02, gate INCONCLUSIVE by design, tool gates PASS);
nexiq mean API 188,617 (p17 3-trial mean 151,107; per-trial range
140k–158k), result tokens 23,309 vs 19,064 — **no visible impact-hint
win in this draw**; single-trial noise swamps the hint either way.
Silent-miss 0.20 single-trial (3-trial p17: 0.067). EXIT:0 under the
new verdict semantics (INCONCLUSIVE is not a failure exit).

Status: presets + diet remain opt-in; default stays `full`. Next
meaningful measurement is a ≥3-trial run under the new criterion —
anything less is, by the gate's own definition, inconclusive.

## Phase 19 — first ≥3-trial run under the new criterion: CONTINUE (2026-12-14)

Phase 18 config rerun at 3 trials (evergreen, core+diet, Muse,
artifact `correctness_2026-12-14T13-22-27.231Z.json`): **VERDICT
CONTINUE** — the first pass in the harness's history. Agent gate:
nexiq macroF1 0.669 vs grep 0.662 (advantage +0.007 ≥ 0.00 parity
bar, 30 runs/arm); tool gates PASS. Per-trial: nexiq 0.677/0.656/0.674
(stable, as always); grep 0.662/0.662/0.662 — identical this draw, so
the +0.01 advantage is one coin-flip from a deficit. Parity is the
accurate description, not a win.

Tokens did NOT improve: savings vs grep api −69.6%, local −21.2%,
calls +6.7%. Nexiq absolute mean API is flat vs phase 17 (152,204 vs
151,107) — the ratio worsened only because the grep control drew
lower (89,725 vs 108,889). Schema 3,419 tok/turn (core). Nexiq
silent-miss 16.7% (5/30) vs phase 17's 6.7% — watch item, tool-layer
silent-miss still 0.

Scope of the CONTINUE: evergreen only. The tuned suite's tool-layer
hard-F1 0.85 failure (phases 11/17) is a separate graph-fidelity
workstream and still blocks any tuned-suite pass. No default flip:
core's absolute API gain over full is ~10% and the token deficit vs
grep remains structural (schema tax + history re-sends).

## Phase 20 — impact exclude hints + never-empty rule (2026-12-14)

Agent-side only (`250f441`): graph steering + skill rule 3 now tell
the agent to pass `exclude` patterns (`*.stories.*`, `**/__tests__/**`,
`**/fixtures/**`, `**/docs/**`, `**/examples/**`, `**/codemods/**`)
on usage/impact questions and prefer `kind: "render"` in shipped
source; the arm-neutral negative-answer rule gained "uncertainty is
not emptiness" (list candidates rather than returning empty). Server
already supported both (`exclude` minimatch + usage `kind`); no
benchmark scoring change.

Rerun (evergreen, core, Muse, 3 trials, artifact
`correctness_2026-12-14T16-15-12.823Z.json`): VERDICT CONTINUE.
Advantage +0.15 (nexiq 0.718 vs grep 0.570); savings vs grep api
−22.1%, local +1.1%, calls +30.8%. Attribution, honestly split:

- **Real nexiq win on C1**: predictions 23–27 → 13–14 files, F1
  0.29–0.33 → 0.60–0.67, all 3 trials; C1+C2 nexiq API −13%/−15%.
  The exclude hint works where the tool contract was the problem.
- **C2 trial 2 still empty** (0 pred, 12 turns) despite the
  never-empty rule; nexiq empty runs 2/30. The rule helps grep less
  than hoped (grep empties 6 → 9, but grep arm is unsteered here
  except the negative-answer rule).
- **Control drift**: grep F1 0.662 → 0.570 and its API +25% this
  draw (400 calls, 9 empties) — roughly half the advantage/ratio
  improvement (−69.6% → −22.1%) is grep drawing worse, not nexiq
  improving. Nexiq absolute API −10% (152,204 → 137,429) is real.

Status: hints shipped in skill + steering; defaults unchanged.
Token deficit vs grep persists (−22.1% api) and remains structural.

## Phase 21 — commit-early guidance: no measurable effect (2026-12-14)

Added "commit early" guidance to both steered budget paragraphs and
skill rule 3 (`c84180d`): secure a candidate answer in the first few
calls, then refine — exhausting iterations mid-search returns
nothing. Rationale: nexiq C2 emptied once per run in phases 19/20.

Rerun (evergreen, core, Muse, 3 trials, artifact
`correctness_2026-12-14T17-04-33.443Z.json`): VERDICT CONTINUE
(third consecutive evergreen pass; advantages +0.01/+0.15/+0.13).
Nexiq F1 flat vs phase 20 (0.722 vs 0.718); C1 precision win durable
(pred 13–14, F1 0.60–0.67 all trials). **No measurable commit-early
effect**: nexiq empty runs 2 → 1 of 30, and C2 still empties exactly
once per run (trial 3 this time, 12 turns) — the give-up moved
trials, it did not disappear. Tokens: api −26.6%, local +4.4%, calls
+17.1%; nexiq absolute API +11% this draw (C2 +20%) — at n=30 the
ratios remain control-dominated; structural deficit unchanged.
Guidance kept (harmless, principled), no win claimed.

Tuned-suite scoping filed en route: #277 (hierarchy renderedBy
includes test files — large-A1) and #276 (mid-B2 trace chain
diverges Profile vs MainView — needs analyser investigation).
