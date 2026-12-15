# Next phase: make the nexiq agent arm cheaper than grep (post phase 11)

Status: Phase A + harness cap done 2026-12-13 (VERDICT phase 12): symmetric
steering does NOT explain the gap; a 10-call budget halves the API deficit
(−101% → −50%) at ~zero F1 cost; schema tax measured 4,504 tok/turn vs 318.
Phase 13 (VERDICT): the harness never loaded the skill file, so the budget
rule was absent from agent context; mirrored into steering prompts
(`4fc38c3`) — evergreen API deficit −101% → −61% (steer=both) at better F1,
grep control unchanged. Still STOP. Phase B done (VERDICT phase 14):
opt-in `NEXIQ_TOOL_PROFILE=core` cuts the schema tax 4,504 → 3,375
tok/turn and the API deficit −64% → −48% (about half control drift);
still ~13× grep's per-turn schema. Result-size diet done (VERDICT phase 15, 2026-12-14): handler-side caps
(get_symbol_info lists ≤50 with totals, get_relations ≤100/direction,
get_field_accesses ≤50; truncation ⇒ partial). Nexiq result tokens
−11.5% at no F1 cost, but absolute API flat (169,808 → 168,121) — the
deficit is schema tax + history re-sends, not result size. Minimal preset
done (VERDICT phase 16, 2026-12-14): opt-in `minimal` (10 tools) cuts the
schema tax to 1,822 tok/turn and nexiq absolute API −20%, but F1 advantage
+0.14 → −0.16 — losses concentrated in the deferred-tool shapes
(B1/C1/C2/C4), turns +28%. Too aggressive as a default candidate.
Phase D done (VERDICT phase 17, 2026-12-14): core+diet 3-trial —
advantage +0.05 (parity; p15/p16 single-trial swings were grep-arm
variance), API −38.8% vs full −41.5% (not material), nexiq absolute
API −10%. NO default flip: full stays default, core/minimal opt-in.
Done (VERDICT phase 18, 2026-12-14): tools_search select:/+required/
browse grammar + totals; impact-shape budget hints in skill+steering;
agent gate = parity-or-better at ≥3 trials, INCONCLUSIVE below 3
(passBar 0.20→0.00). Phase 19 (VERDICT, 2026-12-14): first ≥3-trial
run under the new criterion — VERDICT CONTINUE (evergreen): advantage
+0.007 at n=30/arm (parity, not a win), tool gates PASS; tokens still
negative (api −69.6% on control drift, nexiq absolute flat vs p17).
Remaining: tuned-suite tool hard-F1 0.85 (separate fidelity
workstream); nexiq agent silent-miss watch (16.7% p19 vs 6.7% p17);
token deficit structural — no default flip. Phase 20 (VERDICT, 2026-12-14): impact exclude hints + never-empty rule — nexiq C1 pred 23–27→13–14, F1 ~0.31→0.62 (all trials); advantage +0.15 (about half grep drift), api −22.1%, local +1.1%. C2 trial2 still empty despite the rule. Phase 21 (VERDICT, 2026-12-14): commit-early guidance — no measurable effect (empties 2→1/30, C2 still empties once per run); third consecutive evergreen CONTINUE. Tuned scoping: #277 renderedBy test files, #276 mid-B2 trace divergence.
Realistic-task pilot done (2026-12-14, `benchmarks/cli/src/tasks/`): two
harvested real-fix tasks (chat-table-edge-fade, btw-mobile-keyboard),
symptom-only prompts, hidden-test verify. Nexiq verified 5/6 vs grep 2/6;
tokens: fade api +19.3%/local +34.6%, btw api −4.3%/local +10.7% — verification
rate is the nexiq win on ambiguous tasks; absolutes dominated by agent
iteration thrash (history replay), not tool payloads. Next candidates:
retail-dashboard tasks, agent finish-discipline. Third task added
2026-12-15 (lead-digest-popup-opaque, React, upstream #7713): nexiq 2/3
vs grep 0/3 (api −4.9%, local +23.2%); suite now nexiq 7/9 vs grep 2/9.
Retail harvest shelved — app is Angular, where the nexiq graph is TS-only
(no template bindings); revisit only as an explicit stress test.
Evidence base: phase-11 reruns (VERDICT.md) + Muse Ember
reruns, evergreen (`correctness_2026-12-13T17-38-32.759Z.json`, advantage
+0.15, API −93.3%) and tuned (`correctness_2026-12-13T18-08-44.989Z.json`,
advantage +0.02, API −39.9%, calls +35.4%), per-query attribution over all
four artifacts.

## What the attribution shows (2026-12-13)

1. **Per-turn tax ≈ 2×.** API tokens per tool call: nexiq arm 17.3–21.6k vs
   grep arm 9.8–10.6k across all three runs. Local tokens/call also higher
   (1.97–3.14k vs 1.81–1.86k). Causes: 31 tool schemas re-sent every turn
   (grep arm has 4 tools) + verbose JSON results. This is structural and
   model-independent — Muse shows the same ratio as DeepSeek.
2. **Tail queries dominate the gap.** The two worst queries per suite are
   60–77% of the total API diff. They are change-impact / dead-code
   negatives (evergreen C1/C2, large E2/C1) where both arms fail (F1 = 0)
   but the nexiq arm burns 21–39 calls and 650–940k API tokens failing.
   Runaway iteration, not per-call size, sets the ceiling.
3. **Where nexiq wins, it wins decisively.** large-A2: 124k vs 196k API,
   F1 1.0 vs 0. evergreen-B1 (Muse): −152k, F1 1 vs 0. Discovery, alias,
   and re-export queries benefit; impact/negative queries blow up.
4. **Accuracy is model-dependent, cost is not.** Muse evergreen agent
   advantage +0.15 (nexiq 0.66 vs grep 0.51) vs DeepSeek −0.07 — but API
   tokens +93% vs +152%. Fixing cost is a product/harness problem, not a
   model problem.

## Phase A — measurement hygiene (before claiming anything again)

- ≥3 trials per arm (current reruns: 1). Report mean ± spread; gates on
  the mean.
- Symmetric-steering ablation: run steer on/off × arm. Today only the
  nexiq arm gets extra guidance, an uncontrolled variable in every number
  since phase 4.
- Per-turn token decomposition in the harness: schema bytes, history,
  tool-result bytes per turn, so the per-turn tax is measured, not inferred.

## Phase B — cut the per-turn tax

- Lazy tool loading / presets (the Gortex lesson): default MCP surface =
  core discovery set (~12 tools: get_task_context, find_entity,
  get_symbol_info, get_relations, get_component_hierarchy, trace_data_flow,
  get_change_impact, list_files/find_files, read/grep exclusions…);
  remaining tools behind a `tools_search`-style meta-tool or a
  `tool_profile` switch. Byte-ceiling test already guards description
  size; extend it to total schema JSON per turn.
- Summary-first results: default caps on usages/relations returned
  (counts + top-N, expand via existing `fields`/pagination on demand).
  Audit the largest default payloads (get_symbol_info usages,
  trace_data_flow chains) against the attribution.

## Phase C — stop runaway iterations

- Skills guidance with an explicit budget: after ~3 graph calls without a
  converging answer, fall back to grep and answer partial with the
  completeness contract stating what was checked. Route by query class:
  impact/dead-code negatives try ≤2 graph calls first; discovery queries
  prefer the one-shot `get_task_context` path.
- Harness experiment: cap total tool calls (12 vs current behavior) as an
  ablation arm to price the tail before codifying the cap in skills.

## Phase D — re-claim criteria

A cost advantage may be claimed again only when, at ≥3 trials on both
corpora: `tokenSavings.apiPct < 0`, agent macro-F1 advantage ≥ 0, and
agent silent-miss ≤ tool-layer silent-miss. Until then README keeps the
phase-11 numbers.

## Out of scope

- GCX1-style wire compression, semantic search, 100+-tool long tail
  (decided earlier; the tax fix is fewer tools by default, not denser
  encoding).
