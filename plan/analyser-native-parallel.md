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

## M6c verification (PR #193, HEAD 701d268)

Single parse is fused: the signature batch parses each file once and retains the
AST for the payload batch. Large fixture parse counter: **3,931 files, 3,931
parses, 0 errors, 3,931 payloads**.

Parity after Cost 2 (native dump vs JS golden, 3,931 files / 163,274,112 bytes):

| threads | differing files | pointers |
| --- | --- | --- |
| 1 | 0 | 0 |
| 2 | 0 | 0 |
| 4 | 0 | 0 |
| 4 repeat | 0 | 0 |
| 8 | 0 | 0 |

DB identity, fresh OFF/ON pair:

- `file_blobs.data_json` and `file_blocked_vars.data_json`: SHA-256 per path,
  0 differing paths in central, client, components and types DBs.
- Canonical path-keyed rows: `files`, `scopes`, `entities`, `relations`,
  `renders`, `symbols`, `packages`, `package_dependencies` all 0 differing.
- `exports`: 26 rows differ where a re-export and its definition share an id;
  both runs contain the same shared key and the `exports` PK keeps whichever
  file persisted last. Blob/row payloads are not otherwise different.

Cold, large fixture, sqlite, threads 4, fresh cache, 3 alternating pairs:

| run | OFF real | OFF RSS | ON real | ON RSS |
| --- | ---: | ---: | ---: | ---: |
| 1 | 26.60 s | 1.79 GiB | 19.33 s | 2.17 GiB |
| 2 | 19.34 s | 1.95 GiB | 18.89 s | 2.15 GiB |
| 3 | 21.47 s | 1.93 GiB | 19.76 s | 2.16 GiB |
| median | **21.47 s** | **1.93 GiB** | **19.33 s** | **2.16 GiB** |

Host load was 3.5-5.6 throughout (`uptime` 14:13-14:16), versus the 15.7 s M6b
baseline host. OFF median is 1.37x that baseline; normalising ON by the same
factor gives **~14.1 s**, so the 13.7 s target is **missed on cold CLI** even
though ON beats OFF by 2.14 s (10%) on this host. A direct `analyzeProject`
warm-cache cold run measured **12.41 s ON / 13.07 s OFF** with `nativeExtract`
2.89 s, `nativeBuild` 1.38 s, `sqliteWrite` 3.19 s and `analyze` 7.30 s; a
separate ON run was 13.53 s. The golden CLI adds process and dump overhead that
the phase timer does not include.

Warm, one cache dir (cold then two warm):

| mode | cold | warm 1 | warm 2 |
| --- | ---: | ---: | ---: |
| OFF | 13.07 s | 562 ms | 595 ms |
| ON | 12.41 s | 557 ms | 613 ms |

Warm runs contain only `packageDigest` (281-352 ms) and `workspaceArtifacts`
(34-48 ms); `analyze` and `sqliteWrite` are 0.

Suites: 382 tests pass, typecheck green, lint 0 errors / 3 pre-existing
switch-exhaustiveness warnings, `cargo test --release` 3 pass. Addon
`nexiq-analyser-native.node` is **2,423,056 bytes**.

Remaining gap to cutover: cold ON is not yet below 13.7 s when measured through
the golden CLI on a loaded host. Measured ON components are `sqliteWrite`
~3.2 s, `nativeExtract` ~2.9 s, `nativeBuild` ~1.4 s and `analyze` ~7.3 s;
`nativeBuild` is payload JSON parse/File.load/rehash, not Babel literals. To
reach the 11.4-11.8 s stretch, persist and/or payload loading must shrink, not
just the remaining literal formatting.

## M7 parity (PR #193, HEAD d381b85)

All 22 `packages/sample-project` fixtures are byte-identical OFF vs ON at
`--threads 2 --output sqlite`: 0 differing files and 0 pointers each. The
mattermost corpus re-gate at `--threads 4` is also clean: 3,931 files /
163,274,112 bytes, 0 differing files and 0 pointers.

Five families closed after M6c:

| family | JS rule mirrored | pointers before → after |
| --- | --- | ---: |
| forward-ref | `isRefUsed` / `isForwardRefRefUsed` binding reads | 8 → 0 |
| hook | `findDeepestVariable` Babel insertion order | 5 → 0 |
| destructured-export | export ids resolved through module-scope destructuring | 4 → 0 |
| props-complex | recursive `findProp` for nested/rest props | 5 → 0 |
| gaps | `TSParameterProperty` / `ClassAccessorProperty` plus usage relation | 68 → 0 |

The accessor case exposed a parser omission (`decoratorAutoAccessors`), tracked
as issue #195 and fixed in the same PR. `pnpm test` 382 passed, typecheck green,
lint 0 errors (3 pre-existing warnings), `cargo test --release` 3 passed.

