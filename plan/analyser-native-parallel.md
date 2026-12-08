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

Warm, two protocols. The real cache-hit path (`graphOutput: "sqlite"`, one
cache dir, cold then consecutive warm runs, load 2.9–3.3):

| mode | cold ms | warm 1 ms | warm 2 ms | warm median ms |
| --- | --- | --- | --- | --- |
| OFF | 15,538 | 814 | 636 | **725** |
| ON | 17,469 | 952 | 629 | **790** |

Warm phases both modes: `packageDigest` 268–277 ms, `workspaceArtifacts`
38–247 ms, `analyze` 0, `sqliteWrite` 0.

The benchmark harness (`case.js`, memory output) reports OFF 3,485 / 3,408 /
4,723 ms and ON 3,466 / 3,471 / 4,563 ms. That is not the skip path: `case.ts`
omits `graphOutput`, so warm reps rehydrate every cached file (`discover`
~2.5 s) and rebuild the memory graph (`getData` ~0.84 s). It reproduces on
main 2b8ea09 (warm 4,985/3,297 ms, `discover` 2,837/1,370 ms), so it is the
harness, not the native stack — see #191.

Extraction only, same 3,931 files (load 2.5–3.7), `extractFileFactsBatch`
including napi→JS conversion and `toFileFacts`:

| threads | ms | files/s |
| --- | --- | --- |
| 1 | 5,025 | 782 |
| 2 | 3,880 | 1,013 |
| 4 | 3,090 | 1,272 |
| 8 | 2,977 | 1,321 |

Raw facts batch (Rust + napi object conversion, no JS mapping), load 2.8:
4,707 / 3,434 / 2,387 / 2,640 ms at 1/2/4/8. Serial single-file entry:
4,753 ms (827 files/s). Rust-side extraction without the napi object boundary:
3,862 / 2,475 / 1,638 / 1,791 ms at 1/2/4/8. M6a serial extraction was
~3.96 s under comparable conditions.

Addon: 2,307,264 bytes (2.20 MiB).

## Shaping cost breakdown

Per-package emulation of the native path, 3,931 files over 4 packages, threads
4, load 2.3–2.8 (see #190):

| stage | ms | note |
| --- | --- | --- |
| workspace signature pass | 2,102 | parses every file again |
| facts batch (mapped) | 3,063 | Rust ~1,638 + napi objects ~750 + `toFileFacts` ~676 |
| `buildFromFacts` | 1,847 | JS assembly |
| replace/blocked/tsTypes bookkeeping | 291 | |
| `componentDB.getData()` | 836 | memory output |
| JSON.stringify all files | 259 | |
| persist | 5,772 | ~1.7 s JS prep + ~4.0 s SQLite inserts/blob writes |
| discovery/resolve/edges/cross-package/read | ~2.4 s | remainder of the 16.8 s cold total |

M6c (Rust returns final `data_json` + blockedVars JSON per file, JS persists):

- Removes: `toFileFacts` 0.68 s, JS assembly 2.14 s, napi object conversion
  0.75 s (strings instead, ~0.2 s), and persist's second `getData` + blob
  stringify ~1.1 s.
- Adds: Rust assembly + serde in parallel ~0.5–0.9 s, JSON.parse of the payload
  for the relational rows ~0.4 s.
- Net saving ≈ 3.2–3.6 s → cold ON ≈ **13.3–13.7 s** vs OFF 15.7 s, i.e. beats
  flag-off by ~13–15%. If the same call also computes signatures and reuses the
  parse (single-parse variant), another ~1.9 s comes off → ≈ **11.4–11.8 s**
  (~25–28% faster than OFF). A sqlite-output dump also drops the 0.84 s
  `getData`.
- Persist stays ~5 s and is SQLite-bound; M6c should not be expected to fix it.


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
