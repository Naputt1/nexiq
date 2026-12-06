# Case-sensitive import target resolution (#98)

## Problem

Import resolution probes candidate extensions with `fs.existsSync`. On a
case-insensitive volume (macOS APFS) `import("./lazy")` matches `Lazy.tsx`
while probing `lazy.tsx`, so the persisted import/relation target
`/src/lazy.tsx` is not an analysed file key (`/src/Lazy.tsx`). On a
case-sensitive volume with both `lazy.ts` and `Lazy.tsx` present, the probe
can pick the wrong file.

## Approach

The analysed file keys are the source of truth, not the filesystem:

- `ComponentDB` accepts `knownFilePaths` (the package's analysed keys).
- Probes ask the key set first, exact key for every extension in normal order,
  then an unambiguous case-insensitive match (needed on case-insensitive
  volumes where the importer's casing differs). If no key matches, the old
  on-disk probe still handles files outside the analysed set.
- Ambiguous case-insensitive matches (two keys differing only by case) are
  never guessed: the raw specifier is kept.
- `PackageMaster` passes the key set to its serial `ComponentDB` and to worker
  sessions (`WorkerSessionConfig.knownFilePaths`); workers build one shared
  `Set` for their per-file `ComponentDB` instances.

Both static imports (`getImportFileName`) and dynamic imports
(`resolveDynamicImportTarget`, #99) go through the same resolver. Keys are
project paths (`/src/App.tsx`), so the #110 realpath normalization of the scan
root does not change them.

## Tests

- `src/db/componentDB-imports.test.ts`: tmp-dir resolver matrix — differently
  cased probes, coexisting case variants, extension order, directory index,
  ambiguous keys, files outside the analysed set, bare packages, and
  `allowImportingTsExtensions`.
- `src/analyzer/dynamicImport.test.ts`: end-to-end static and dynamic imports
  with `lazy.ts` + `Lazy.tsx`, and the same assertion through a forced worker
  pool.

## Status

Implemented; snapshots should be unchanged because correct-case imports
resolve exactly as before.
