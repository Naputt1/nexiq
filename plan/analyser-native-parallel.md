# Native analyser: parallel extraction (M6b, #188)

Stacked on M6a (#187). The native analyser is still gated on
`NEXIQ_NATIVE_ANALYSER`; flag-off stays on Babel and is untouched.

## Design

- `extractFileFactsBatch(files, threads)` and
  `extractFileSignaturesBatch(files, threads)` run one Rayon job per file and
  return results in input order. Each file gets its own parser/allocator and
  no state is shared between files; a panic is contained per file and reported
  on that entry.
- Thread count: `NEXIQ_NATIVE_THREADS`, else the package's worker budget,
  else all cores. `0`/absent means available parallelism.
- Workspace signatures (export local/fallback ids, default name, imports,
  star exports) are produced by the same parallel entry that replaces the old
  serial prepass. The signature pass is a full extraction internally because
  variable ids come from the same candidate walk.
- With the flag on, `analyzePackage` extracts the whole changed-file set in one
  batch on the main thread, then rebuilds each `ComponentFile` in
  `filesToAnalyze` order. No analyser Workers are spawned and no per-file
  message crosses a thread boundary. Resolve, SQLite persistence, workspace
  handoff and cross-package merge stay in JS, unchanged.
- The `facts`/`nativeFacts` plumbing added by 7908e6d was dead (the bridge
  re-extracted every file and ignored it); it is removed rather than kept.
  See the linked issue.

## Parity gates

Fixture: Mattermost webapp (`benchmarks/projects/large`, 3,931 files,
23.6 MB source), sqlite dump via `golden:dump`.

| check | result |
| --- | --- |
| native (threads 1/2/4/8) vs flag-off JS dump | `golden:diff`: identical, 0 differing files/pointers |
| native dump across threads 1/2/4/8 | byte-identical |
| repeated native run (threads 4) | byte-identical |
| flag-off dump vs M6a golden | byte-identical except `manifest.json` (`gitRev`) |
| dump bytes | 163,274,112 both modes (matches M6a) |

## Measurements

Host: macOS, 8 CPUs, Node 24.14.1, load 2.6–6.0 (recorded before/after each
run; below the ~6 guidance except a brief 5.97 peak). Benchmark harness:
`benchmarks/analysis/dist/case.js`, cold = fresh temp SQLite per run, threads 4.

Cold, 3 alternating pairs:

| pair | OFF ms | ON ms | OFF peak RSS | ON peak RSS |
| --- | --- | --- | --- | --- |
| 1 | 15,669 | 17,089 | 1,978 MB | 1,736 MB |
| 2 | 15,796 | 16,825 | 1,966 MB | 2,007 MB |
| 3 | 14,891 | 16,369 | 1,797 MB | 2,116 MB |
| median | **15,669** | **16,825** | ~1,970 MB | ~2,010 MB |

ON is ~7.4% slower than OFF in-process. Target (ON ≤ OFF) was not met.

Warm (SQLite cache reused, 4 reps once caches were filled):

| mode | runs ms | median |
| --- | --- | --- |
| OFF | 3,485 / 3,408 / 4,723 | **3,485** |
| ON | 3,466 / 3,471 / 4,563 | **3,471** |

Extraction only, same 3,931 files (load 2.5–3.7), `extractFileFactsBatch`
including napi→JS conversion and `toFileFacts`:

| threads | ms | files/s |
| --- | --- | --- |
| 1 | 5,025 | 782 |
| 2 | 3,880 | 1,013 |
| 4 | 3,090 | 1,272 |
| 8 | 2,977 | 1,321 |

Serial single-file entry: 4,753 ms (827 files/s). Rust-side extraction without
the napi object boundary: 3,862 / 2,475 / 1,638 / 1,791 ms at 1/2/4/8, i.e.
napi conversion + `toFileFacts` is ~1.0–1.5 s of the batch wall time and is
serial. M6a serial extraction was ~3.96 s under comparable conditions.

Addon: 2,307,264 bytes (2.20 MiB).

## Why ON is still slower in-process

- Source files are parsed twice: once for the signature prepass and once for
  facts with the workspace maps applied (the maps do not exist until the
  signatures do).
- `buildFromFacts` + `file.getData()` (~3.0 s serial) and the napi/JSON bridge
  (~1.5 s) run on the main thread, while Babel mode spreads all of its shaping
  across four Workers. Extraction itself is only ~3 s wall at 4 threads
  (1.6 s Rust-only).
- A batch-shaping Worker pool (facts or final `ComponentFile` JSON passed as
  one message per chunk) is the plausible next step if the flag-on target is
  mandatory before cutover. It keeps resolve/persist/workspace merge in JS but
  reintroduces a Worker pool, so it needs a scope decision.

## Remaining before cutover

- M7 parity on other corpora (mid/small fixtures, other package layouts).
- Decide whether the ~7% in-process gap is acceptable or move shaping into
  chunked Workers.
- M8 flag flip, then delete the Babel-enabled native branches.
