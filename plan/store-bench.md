# Store bench vs baseline

Status: Layer 1 + Layer 2 done (2026-12-17). Results in
`benchmarks/cli/src/store-bench/RESULTS.md`.

- Layer 1 (deterministic): synthetic exact; nexiq-ui defs 1.00, links
  R0.98 (raw P0.78 = direction semantics); mattermost defs 0.75 — wrapper
  factory store not modeled (#322). Alias `@/` import resolution fixed
  in SDK (#321) during adjudication.
- Layer 2 (agent A/B vs grep baseline): nexiq verified 5/6 vs grep 3/6
  across two harvested OpenChamber fix tasks; nexiq cost ≈ +25% API
  tokens, +20% calls (both arms exhaust 30 iterations).
- Protocol deviations: model switched `muse-ember-1.1-free` →
  `muse-ember-1.1` after upstream deprecation (410); zone task rerun on
  alt-1 Go key after alt-2 quota exhausted (429).

Next: #322 fixed (wrapper factories + reducer maps; mattermost defs
R1.00/P0.80, direct-read coverage 72% on the honest denominator — the
rest are selector-factory reads, static drops). Creator-collection maps
no longer mint as stores (#324). Finish discipline (#325): steering
strengthened in tasks harness + skill; Layer-2 rerun showed no
measurable effect at n=3 (see RESULTS.md).
