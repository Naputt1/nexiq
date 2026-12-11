# Analyser two-tier: index + deepen on read

Status: in progress. Branch `perf/analyser-lazy-deepen` (based on `282dd97`, the
merged index tier #227).

## Why

Cold analysis of a large workspace (OpenChamber, 8,586 files) takes ~60–86 s
while a warm open is ~1 s. Measurement showed a session touches ~2.6 % of files
(226/8,586 over 34 scripted calls), so building only an index tier first and
refilling files on demand can cut the first answer to ~28 s.

The index tier alone is merged (#227, off by default). It is not user-facing:
nothing wires it yet.

## Steps

- [x] Index-only tier (imports/exports/top-level declarations/TS types).
- [x] Deepen path that refills one file's full analysis into an index DB,
      proven byte-identical to a full run (8,586 files, 0 diffs).
- [x] Resident reuse across deepen calls (package loaded once).
- [x] Reviewable deepen PR: rebased onto main, resident-reuse corrections.
- [x] Per-file tier marker in the schema (`files.analysis_tier`, schema v18) so
      tools can report completeness instead of silently answering from a
      partial graph. A full run re-analyses index rows instead of skipping them.
- [x] Replace `saveEdges` ghost-edge behaviour: delete the deepened files' old
      edges before upserting the new ones (`SqliteDB.deleteEdgesForFiles`).
- [x] Explicit `tier` option through `analyzeProject` (no env-var selection).
- [x] Tests: reuse, refresh, mismatch errors, busy refusal, failed file, imports
      context incl. ghost edges, stale context rows, empty targets.
- [ ] Server integration (follow-up PR): per-package resident in
      `projectManager`, tier-0 fast path on cold cache + large project,
      deepen-on-read for tools that need deep data, completeness in responses.
      This PR is analyser-only: the index graph must not reach MCP answers
      before on-demand deepening and graph patching exist.
- [x] Evidence: `gate` rerun on OpenChamber after the rebase (numbers below).
- [ ] Multi-session coverage data (not one scripted session).

Scripts `bench.ts`, `gate.ts`, `resident.ts` used for these numbers live in the
working tree under `scripts/lazy/` and are not committed: they hard-code a
fixture path and exist to reproduce the numbers, not to ship.

## Measurements so far

| | value |
|---|---|
| index cold (OpenChamber, load 3.5) | 29.5 s, 471 MB |
| full cold (same run) | 83.9 s |
| deepen everything (same run) | 80.7 s (9.4 ms/file, 5.5 ms traverse-only) |
| index + deepen everything | 110.2 s — worse than one full run, as designed |
| exactness after rebase | 8,598 files, 0 diffs, 0 pointers |
| resident narrow query | 77–237 ms (1–12 files) |
| per-call package load | +0.72–1.1 s per call |
| break-even coverage | ~48 % of files |
| scripted session coverage | 2.63 % (226/8,586, 34 calls) |

The earlier 59.7 s full run and 73.5 s deepen-all were measured on a quieter
machine; the 83.9 / 29.5 / 80.7 numbers above come from one gate run and are
directly comparable (index is 2.8× faster than full). Deepen-all being slower
than one full run is the reason deepen is per-query, not per-project.

## Correction that matters

A deepen call re-loads the package into `ComponentDB` today. Without a resident
package that is 0.8–1.2 s per call — more than the query. Deepening is therefore
only viable with a resident package cache in the server, which is why the
resident work is part of the substrate and not an optimisation.

## Next

Land the hardened deepen PR (steps above through tests), then server wiring, then
the OpenChamber numbers.
