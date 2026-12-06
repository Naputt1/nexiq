# plan/worker-entry-guard.md — analysis worker entry guard

Tracking issue: [#96](https://github.com/Naputt1/nexiq/issues/96).

## Problem

`packages/server/src/analysis-worker.ts` gated `main()` on
`import.meta.url === `file://${process.argv[1]}``. `import.meta.url` is
percent-encoded and realpath-resolved; `process.argv[1]` is the raw launch
path. The comparison was false for paths containing a space or reached
through a symlink (macOS `/tmp` -> `/private/tmp`), so a forked worker exited
0 without analysing anything and the parent silently returned an empty graph.

## Fix

- Added `shouldRunAsWorker(url, argvPath)`:
  - compare `pathToFileURL(argvPath).href` with `url` (space/encoding fix),
  - on mismatch, compare `fs.realpathSync` of both sides in a `try`/`catch`
    (symlink fix); any resolution failure means "not the entry point".
  - missing `argv[1]` short-circuits to `false`.
- Entry guard now calls `shouldRunAsWorker(import.meta.url, process.argv[1])`.
- `main` stays exported for the existing tests.

## Tests

`packages/server/src/analysis-worker.test.ts` — `shouldRunAsWorker` suite with
real filesystem fixtures:

- path containing a space (`file://…%20…` vs raw argv),
- launch path through a symlinked directory to the real module file,
- different entry file, missing `argv[1]`, unresolvable paths / non-file URL.

The top-level `if` still only runs in a real fork; no built `dist` artifact in
the unit run, so the guard decision is tested directly instead of via a
subprocess.

## Verification

- `cd packages/server && pnpm vitest run` (with coverage) green; the new
  function is 100% covered.
- root `pnpm test`, `pnpm typecheck`, `pnpm lint` green.
