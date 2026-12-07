# Scope-resolution performance

Status: implemented on `perf/scope-resolution`.

## Problem

Cold analysis of the 9,192-file OpenChamber monorepo spent most of the ui
worker threads' 128 s in per-usage scope resolution:

| function | self time per thread |
| --- | --- |
| `getHookInfoFromLoc` | 24–30 s |
| `findDeepestScope` | 16–35 s |
| `findDeepestVariable` | 10–12 s |
| `getDeepestScope` | 11 s |
| `getReactFunctionFromLoc` | 5 s |
| `tt` | 14–18 s |

`tt` is `getOwnerVariable` in the worker bundle (ancestry walking per
identifier), not scope resolution; `Bn` is the xxh3 digest used by
`getDeterministicId`. Neither is addressed here.

Both `Scope.findDeepestScope` and `Scope.findDeepestVariable` walked every
child scope and **every variable** of each visited scope on every call, checking
span containment. Instrumenting the previous implementation on the OpenChamber
corpus counted:

- `findDeepestScope`: 11.4 M calls, 15 M child scans, **3.6 B** variable scans
- `findDeepestVariable`: 8.8 M calls, **4.3 B** variable scans

Per-file repeat rates for the same `(line, column)` are low, so a memo is not
enough:

- `getHookInfoFromLoc`: 2.36 M calls, 1.79 M distinct (24% repeats)
- `getDeepestScope`: 2.75 M calls, 2.65 M distinct (3% repeats)
- `getReactFunctionFromLoc`: 1.25 M calls, 1.03 M distinct (17% repeats)

The trees are mutated while analysing each file (586 k `addVariable` and 221 k
`addChildScope` calls in total), and later queries run at `Program.exit`.

## Approach

Each `Scope` lazily builds two span indexes on first resolution:

- `childScopeIndex`: child scopes with a `loc`
- `functionIndex`: function/class variables with a `scope`, carrying both the
  variable and its inner `Scope`

Both are sorted by span start (line, column). Resolution binary-searches for
the rightmost entry whose start is ≤ the query loc; the previous linear scan
returned the first child/function whose span contained the loc, which for
disjoint spans is exactly that entry. Resolution then recurses into the entry
as before.

Spans in a scope can overlap (nested or identical, ~1% of function indexes on
the large fixture). For those, the sorted-start invariant is not enough to
preserve the original "first containing, in insertion order" choice, so the
index records `overlapping` and the methods fall back to the original scan.
The common case is a binary search.

Indexes are invalidated on the mutations that can change them:

- `add()` drops the function index when a function/class variable is added or
  when an existing function/class variable is overwritten by a non-function.
- `addChildScope()` drops the child scope index.
- `merge()` drops the function index when it inserts function/class variables.

Non-function variables are filtered out by the index, so adding them leaves it
valid.

## Verification

- Golden harness: dumps before/after are identical (`golden:diff` reports
  `OK: dumps are identical`, all field diff counts 0) on
  `benchmarks/projects/large` (3,931 files, 163,274,112 bytes).
- Unit tests: `src/db/variable/scope.test.ts` compares both methods against the
  original recursive implementation on randomized nested, overlapping, and
  mutated trees, plus boundary and duplicate-span cases.

## Measurements

Resolution microbenchmark over reconstructed `Scope` trees from persisted
analysis data, with query locs taken from persisted relations and declaration
locs. It verifies old and new answers are identical before timing:

| corpus | files | unique queries | old | new | speedup |
| --- | --- | --- | --- | --- | --- |
| mattermost large (each loc 1×) | 3,931 | 214,879 | 325 ms | 55 ms | 5.9× |
| mattermost large (each loc 4×) | 3,931 | 859,516 | 1,102 ms | 213 ms | 5.2× |
| OpenChamber ui + web (1×) | 6,643 | 1,011,432 | 1,297 ms | 226 ms | 5.7× |
| OpenChamber ui + web (4×) | 6,643 | 4,045,728 | 4,955 ms | 842 ms | 5.9× |

Repeat runs of the OpenChamber 1× case measured 1,297→226 ms and
1,302→238 ms (5.7× and 5.5×), so treat the ratio as ≈5.5–5.9×.

All four runs report zero old/new mismatches (identity of the returned
`Scope`, and variable id for `findDeepestVariable`).

End-to-end cold serial OpenChamber probe (`probe-onphase.mjs`, 2 GB heap,
`.nexiq` deleted before each run, same machine, back-to-back):

| build | wall | user CPU | sys CPU | files | edges |
| --- | --- | --- | --- | --- | --- |
| before | 357.0 s | 431.5 s | 22.0 s | 8,346 | 98,051 |
| after | 301.6 s | 386.8 s | 11.0 s | 8,346 | 98,051 |

That is 15.5% less wall time and 12.3% less total CPU time, with identical
file and edge counts. Wall time on this machine is noisy (the same code varied
286–359 s across runs), which is why the CPU figures and the deterministic
microbenchmark are reported alongside it. A profiled pair of runs measured
419.7 s before and 349.5 s after (17% faster).

The alternative — memoizing `(line, column)` per file — was rejected: the
repeat rate is only 3–24%, and the trees are still mutated between queries.

## Nearby observations

- The golden dumper cannot run on the OpenChamber corpus: it fails with
  `duplicate canonical path /packages/sdk/examples/agent-desk/blocks/chart.js`
  because both the `sdk` package and the nested `sdk/examples/agent-desk`
  workspace claim that file. The OpenChamber measurements above read the
  persisted package databases directly instead. The failure is independent of
  this change.
- `tt` in the worker profile is `getOwnerVariable` (ancestry walking per
  identifier, ~5% self time in the mattermost profile) and `Bn` is the xxh3
  digest behind `getDeterministicId`; both are outside scope resolution and
  were left alone.
- `getHookInfoFromLoc`'s exact `getVariable(loc)` fast path hit 3,461 of
  2.36 M calls (0.15%); nearly every lookup goes through
  `findDeepestVariable`.
- Probe phase callbacks report per-package analyze sums above wall time
  (nested/concurrent phases), so only the total wall/CPU figures are used.


