# Native analyser facts (M2)

An optional, oxc-backed Rust addon that extracts per-file analyser facts
(`imports`, `exports`, `starExports`, `declarations`, `flags`, `diagnostics`)
and a CLI that dumps them. It is **not wired into the analysis pipeline yet**
(that is M6) and it is **not needed to build, test, lint, typecheck or run the
analyser**.

- Crate: [`native/`](../../native) (standalone Cargo crate, not a pnpm
  workspace package).
- Shim + CLIs: this directory (`scripts/native/`).
- Oracle: the M1 golden harness (`scripts/golden/`) produces the expected
  facts from the Babel analyser.

## Build

Needs Rust (tested with 1.97.1) and cargo. Nothing else.

```sh
pnpm --filter @nexiq/analyser native:build
```

This runs `cargo build --release --manifest-path native/Cargo.toml` and copies
the platform dylib to `native/nexiq-analyser-native.node` (git-ignored). Build
output reports the addon size and wall time. `--debug` builds the debug
profile. Cross-platform: the copy step picks `.dylib` / `.so` / `.dll`; the
crate has no platform-specific code, so a build on each target produces that
target's `.node` (component-extension already ships four targets).

The shim looks for `native/nexiq-analyser-native.node`; override the path with
`NEXIQ_NATIVE_ADDON=/path/to/file.node`.

## API (v0)

```ts
import { extractFileFacts, isNativeAvailable } from "./scripts/native/index.ts";

const facts = extractFileFacts(source, "/abs/path/App.tsx");
```

| field | shape |
| --- | --- |
| `imports` | `{ source, importKind, reExport, specifiers: [{ localName, importedName, type, importKind, loc }], loc }` |
| `exports` | `{ name, type, exportKind, loc }` |
| `starExports` | `{ source, loc }` |
| `declarations` | `{ name, kind, loc }` (skeleton only — M3) |
| `flags` | `{ hasJSX, hasJSXLike, hasUseLike, hasClass, isEntryLike, mayReact }` |
| `diagnostics` | `{ message, loc }` |

Field names are the persisted analyser names: `type` is
`ComponentFileImport.type` / `ComponentFileExport.type`, `exportKind` is
`ComponentFileExport.exportKind`. `source` is the **raw** specifier; ids are
not computed in Rust (the JS wrapper derives them), and module resolution is
not done in Rust.

`export ... from` statements appear in `imports` with `reExport: true`, because
the Babel analyser records them as imports too (keyed by the exported name).

## Facts CLI

```sh
pnpm --filter @nexiq/analyser native:facts -- \
  --root benchmarks/projects/large --out /tmp/facts.ndjson
```

`--only <substr>` (repeatable) and `--limit <n>` filter files. Each line is
`{ path, facts }`. The run prints single-threaded read and
extract (parse + semantic + fact extraction) timings, files/s and MiB/s.

## Fidelity gate

```sh
pnpm --filter @nexiq/analyser golden:dump -- \
  --root benchmarks/projects/large --out /tmp/golden/large --output sqlite
pnpm --filter @nexiq/analyser native:gate -- \
  --dump /tmp/golden/large --root benchmarks/projects/large
```

The gate reads the dump manifest, rebuilds one `ComponentDB` resolver per
workspace package exactly as `PackageMaster` does, extracts facts for every
source and diffs:

- `imports` — `localName, importedName, source, type, importKind` (must be 0)
- `exports` — `name, type, exportKind` (must be 0)
- `starExports`, `defaultExport` (must be 0)
- `flags` — all six `classifyFile()` booleans (must be 0)
- `diagnostics` — parse errors (must be 0 on the fixture)
- `declarations` — reported only; expected to differ until M3.

`source` is the one field the native extractor cannot produce alone: the
persisted value is the **resolved** project path (vite aliases, tsconfig paths,
extension probing), and the gate feeds the native raw specifier through the
analyser's own `ComponentDB.getImportFileName`. That exactly mirrors how the
Babel analyser produced the dump; specifier resolution is a later milestone.

Exit codes: `0` exact, `1` contract diff, `2` usage/setup error. Options:
`--persist <dir>` (default `<dump>.cache` when present), `--only` (repeatable),
`--limit`, `--max-details` (default 5).

## Tests and CI

`scripts/native/native.test.ts` skips itself when the addon is absent
(`isNativeAvailable()`), so `pnpm test:analyze`, `pnpm typecheck` and
`pnpm lint` pass on a machine without Rust. CI must not install cargo and must
not run `native:build`.

## Measured on the large fixture (3,931 files, 23.6 MiB)

See the M2 PR body for the measured table: single-threaded facts throughput vs
the M0 Babel parse baseline (472.8 ms for the whole fixture), addon size and
build time.
