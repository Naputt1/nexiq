# Analyser merge: export resolution index

## Problem

Warm workspace merges on a 15k-file, 3-package fixture spent 3.2 s of 4.4 s in `crossPackageResolve`; 94 % of the deferred-import loop was `matchExport`, which filtered a package's whole export array (up to 27k exports) per distinct import. With the existing match memo there were still 1,620 scans / 22.3 M export comparisons per run.

## Change

- `getPackageExportIndex` builds, once per `handoff.exports` array (WeakMap keyed): `byName`, `byDefault`, `bySubpath` (segment-aligned suffixes, plus the parent path for `.../index` files), and a memo for normalised subpaths.
- `matchExport` looks up the import name and normalised subpath, then filters the **smaller** candidate list with the other predicate. Lists keep handoff export order, so `matchesEntryCandidate` tie-breaks and `ambiguous`/`noMatch` results are unchanged.
- No new options or fallbacks; `matchesSubpath` remains the predicate when filtering a name list.

## Measurements (4 threads, synth-15k)

| Run | Before | After |
| --- | --- | --- |
| Cold total (median of 3, alternating) | 32,162 ms | 27,950 ms |
| Cold `crossPackageResolve` (median) | 7,747 ms | 3,792 ms |
| Warm total (median of 2) | 4,392 ms | 1,312 ms |
| Warm `crossPackageResolve` | 3,237 ms | 173 ms |
| Warm `crossPackageDeferredLoop` | 3,134 ms | 25 ms |

Remaining cold cost is outside this change: `analyze` ~12.3 s, `sqliteWrite` ~6.3 s, and ~3.7 s in `crossPackageResolve` for handoff loading/stream replay.

## Gates

- Golden: synth-15k and `sample-project/{simple,complex,destructured-export,next-app}` dumps identical before/after (sqlite mode).
- `pnpm test:analyze`, `pnpm typecheck`, `pnpm lint --filter=@nexiq/analyser`.
