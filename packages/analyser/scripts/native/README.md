# Native analyser facts (M2/M3a)

An optional, oxc-backed Rust addon that extracts per-file analyser facts
(`imports`, `exports`, `starExports`, `declarations`, `flags`, `diagnostics`)
and top-level variable records (`vars`, M3a), plus CLIs that dump and gate
them. It is **not wired into the analysis pipeline yet** (that is M6) and it is
**not needed to build, test, lint, typecheck or run the analyser**.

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
| `vars` | `{ kind, nameType, name, type, loc, childCount, declarationKind }` (top-level only, M3a) |

Field names are the persisted analyser names: `type` is
`ComponentFileImport.type` / `ComponentFileExport.type`, `exportKind` is
`ComponentFileExport.exportKind`. `source` is the **raw** specifier; ids are
not computed in Rust (the JS wrapper derives them), and module resolution is
not done in Rust.

`export ... from` statements appear in `imports` with `reExport: true`, because
the Babel analyser records them as imports too (keyed by the exported name).

## Variables (M3a)

`vars` mirrors the **top-level** entries of the persisted `fileData.var`
record: one entry per module-scope variable that the Babel analyser creates,
with the same `kind` (`normal`, `component`, `hook`, `class`), display name
(`nameType` `identifier` / `object` / `array`), `type` (`data`, `function`,
`jsx`, `class`), `loc`, and `declarationKind`. Names include the analyser's
synthetic forms (`anonymous@line:column`, `jsx@line:column`,
`<setter>Updater`) and Babel-generated pattern text for destructuring,
including the multiline object formatting.

Two behaviours are easy to get wrong:

- **A JSX initializer yields two entries.** `const x = (<div />)` produces the
  declarator entry (`x`, type `jsx`, at the id) *and* `jsx@line:column` at the
  element. The Babel declarator branch falls through to the independent data
  branch, which merges a `DataVariable` into the JSX variable at the same loc
  and overwrites its runtime `type`; the JSX visitor therefore never takes its
  declarator-reuse path. A fragment initializer has no declarator JSX entry
  (that branch only matches `JSXElement`), so `const x = <>…</>` is `data` plus
  the fragment entry.
- **Top-level only changes branch selection.** `Program` vs any other scope
  changes how declarators classify (for example a top-level arrow initializer
  becomes a named function variable, while the same initializer inside a
  function body stays `data`). The native walk mirrors the Babel scope checks
  and the analyser's block-scope registration.

Not produced in M3a: ids (they depend on resolution/merging), nested
variables (`var` bodies), and render/children metadata. `childCount` is the
best-effort count of directly nested entries the native walk can see and is
**report-only**; state, memo, callback, ref, context, call-hook, effect,
method, property and render children arrive with M3b/M4.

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

## Variables gate (M3a)

```sh
pnpm --filter @nexiq/analyser native:vars-gate -- \
  --dump /tmp/golden/large --root benchmarks/projects/large
```

Per file, the gate compares **top-level** `fileData.var` entries against the
native records:

- count equality per file;
- multiset equality of `(kind, nameType, name, loc.line, loc.column)` — every
  expected entry matched exactly once, no missing or extra entries;
- `childCount` and ids are reported only (ids are not derived before M3b, so
  the gate must not fake or require them).

On the large fixture (3,931 files, 11,004 top-level vars) the gate is exact:
0 missing, 0 extra. Categories: `normal/identifier` 9,427,
`component/identifier` 1,348, `hook/identifier` 95, `class/identifier` 90,
`normal/object` 44.

`native:vars` dumps the same records as NDJSON (`{ path, vars }`) for probes,
with single-threaded read/extract throughput.

## Tests and CI

`scripts/native/native.test.ts` (facts and vars suites) skips itself when the
addon is absent (`isNativeAvailable()`), so `pnpm test:analyze`,
`pnpm typecheck` and `pnpm lint` pass on a machine without Rust. CI must not
install cargo and must not run `native:build`.

## Measured on the large fixture (3,931 files, 23.6 MiB)

Single-threaded facts extraction on the M3a gate: 0.33 s for parse + semantic
+ facts + vars; end-to-end 0.4-0.7 s depending on page cache (5,512-9,405
files/s, 31.5-53.8 MiB/s).
Addon size: 1,313,776 bytes (1.25 MiB) vs 1,280,624 bytes (1.22 MiB) at M2,
+33,152 bytes. See the M2 PR body for the Babel parse baseline (472.8 ms for
the whole fixture).
