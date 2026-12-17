# Store-flow bench — results

Deterministic extraction bench for `@nexiq/store-extension` against real
corpora, scored against an independent AST truth extractor (`run.mjs`,
separate implementation from the product extractor — simpler semantics,
no shared code paths). Run with `node benchmarks/cli/src/store-bench/run.mjs`.
Exit 1 while any corpus misses its bar.

## Results (2026-12-17, post-#311 main + alias fixes in this branch)

| Corpus | Shape | Defs R/P | Links R/P | Bar |
|---|---|---|---|---|
| nexiq-ui | zustand (8 stores, 229 links) | 1.00 / 1.00 | 0.98 / 0.78 raw | defs ≥0.90 ✓ |
| mattermost-webapp (`large`) | legacy redux | 1.00 / 0.80 | 98 links, direct-read coverage 86/119 (72%) | defs ≥0.90 ✗ (one extra, see below) |
| synthetic fixture | mixed zustand/rtk/jotai | 1.00 / 1.00 | 1.00 / 1.00 | exact ✓ |

### Adjudication

- **nexiq-ui links**: raw precision 0.78 is a direction-semantics
  disagreement, not false links: the product emits `write` where the truth
  says `read` for invoked action bindings (the product's behavior is the
  correct one — called destructured/selector-bound actions are writes and
  their reads are suppressed). Direction-corrected precision ≈ 0.98. The
  residual misses trace to spread/middleware-based initializers whose
  action keys the simple truth extractor cannot classify; the product
  classifies them from the resolved initializer.
- **mattermost**: the legacy store is built by a wrapper factory
  (`configureServiceStore({...})` over a plain-object reducer map).
  Modeled since #322: `WrapperInfo` records for store-building
  functions, reducer-map export contracts, factory-store minting at
  wrapper call sites with keys enriched from the consumed map. Defs
  recall is now 1.00 (`store` found); precision 0.80 has one extra —
  an unconsumed sub-reducer `default` map contract (legitimate map
  shape the simple truth doesn't count). Read coverage, measured honestly
  (#324): of 546 `useSelector` calls in the corpus only ~46 are direct
  `state => state.<root>` chains — the rest route through selector
  functions/factories (`makeGetPost()`, named selectors), which no static
  root-key attribution can honestly resolve. The bench now reports
  coverage on the direct-chain denominator: 86/119 files (72%). The earlier inert `O` phantom (Team.type `"O"` corroborating
  as a creator candidate) is fixed by ignoring sub-2-char candidate
  type strings. (An earlier 1072-link figure for this corpus was
  first-store-fallback misattribution from before the review loop;
  unique-only resolution correctly drops those.)
- **Creator-collection maps** (`actions/*.ts` default exports whose values
  are local functions) no longer mint as reducer-map store contracts
  (#324): they previously absorbed 134 dispatch links via mounted-key
  uniqueness (link total 232 → 98, contracts 10 → 6). Honest drops now.
- **Alias imports** (`@/...` specifiers) resolved via the new SDK
  `resolveImportToFile` (#321) — without it, consumer links in aliased
  codebases dropped silently (nexiq-ui link total 86 → 229).

## Agent A/B (Layer 2, tasks harness)

Finish-discipline rerun (steering strengthened, #325; `muse-ember-1.1`,
alt-1 quota after alt-2 exhausted; 3 trials/arm/task):

| Task | nexiq | grep | API (nexiq vs grep) |
|---|---|---|---|
| settings-persist-fields | 0/3 | 1/3 | −6.1% |
| zone-placement-persistence | 2/3 | 2/3 | −29.7% |

No measurable finish-discipline win at n=3 (first `done` finishes appear
on zone, settings regressed to 0/3 for the nexiq arm); ratios are
control-dominated. Guidance kept (principled, harmless), no claim made.

Original Layer-2 run (pre-#325 steering, 2026-12-16):

Two store-shaped fix tasks harvested from real OpenChamber sessions
(`settings-persist-fields` #1700, `zone-placement-persistence` #8411),
3 trials/arm, Muse Ember 1.1 (`muse-ember-1.1-free` was deprecated
mid-bench → `muse-ember-1.1`; settings ran on the alt-2 Go key, zone on
alt-1 after alt-2 exhausted its monthly quota), full tool profile.

| Task | nexiq verified | grep verified | nexiq mean API | grep mean API | API Δ | calls Δ |
|---|---|---|---|---|---|---|
| settings-persist-fields | 2/3 | 1/3 | 3,113,135 | 2,170,124 | +43.5% | +21.2% |
| zone-placement-persistence | 3/3 | 2/3 | 2,542,896 | 2,337,942 | +8.8% | +18.7% |

Combined: nexiq 5/6 vs grep 3/6 verified; nexiq ≈ +25% mean API tokens,
+20% calls, local tokens ≈ parity (−4% zone, +10% settings). Both arms
burn all 30 iterations on nearly every trial (finish discipline dominates
cost); the store arm's edge is landing correct edits more often, not
spending less. Wall time: settings 730s, zone 1412s (both arms, 3 trials).

## Baseline comparison

Pre-#311 (`92bec37`) has no store tooling at all — the baseline for this
bench is the independent truth itself: every contract/link the product
finds beyond the truth is either a truth-extractor limitation (adjudicated
above) or a real false positive; every truth item missing is a product gap
(#322). Agent-level comparison (tokens/calls/time, grep arm vs
nexiq+store arm) is in the tasks harness — see `benchmarks/cli/src/tasks/`.
