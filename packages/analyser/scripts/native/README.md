# Native analyser facts (M2/M3a/M3b)

An optional, oxc-backed Rust addon that extracts per-file analyser facts
(`imports`, `exports`, `starExports`, `declarations`, `flags`, `diagnostics`)
top-level variable records (`vars`, M3a), and the block-scope model
(`blockScopes` + `blockedVars`, M3b), plus CLIs that dump and gate them. It is **not wired into the analysis pipeline yet** (that is M6) and it is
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
| `blockScopes` | `{ start, end, parent: { kind: "block" \| "variable" \| "root", start?, end?, owner? } }` (M3b) |
| `blockedVars` | `{ blockStart, blockEnd, kind, nameType, name, type, line, column, childCount }[]` (direct entries, M3b) |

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
**report-only**; state, memo, callback, ref, context, call-hook, effect and
render children arrive with M4.

## Block scopes (M3b)

`blockScopes` mirrors `fileData.blockScopes`: every scope that
`analyzer/blockScope.ts` registers (non-function `BlockStatement`, `switch`,
loops, `catch`, static blocks), with its span. `parent` describes where the
scope attaches in the analyser's `Scope` tree: `block` carries the enclosing
block span, `variable` carries the owning variable's identity
(`kind`/`type`/`name`/`line`/`column`), and `root` means it attaches to the
file scope.

`blockedVars` mirrors `fileData.blockedVars`: the variables placed **directly**
in a block scope, keyed here by the block span. Two analyser details are easy
to miss:

- **Catch parameters are variables.** `registerCatchParam` adds a
  `normal`/`data` `let` entry per identifier, per supported object/array
  element, and per rest argument. A nested pattern becomes one entry; a
  default (`{ a = 1 }`) creates nothing.
- **A block shadows the enclosing function for declarator classification.**
  An arrow initializer inside a block creates no function variable at all
  (Babel's `scope.block` is the block, and that branch has no data fallback);
  a plain initializer in the same place is still `data`.

Ids are deterministic but not computed in Rust. The id is
`getDeterministicId(analyserFilePath, "block-scope",
"<startLine>:<startColumn>:<endLine>:<endColumn>")`; the gate derives it from
the dump's `sourcePath` (the package-local analyser path, not the canonical
manifest key). Dump format v2 records `sourcePath` for that reason.

Not produced in M3b: nested children of blocked variables (state/memo/ref/
call-hook variables, JSX message/loop/attribute entries) and ids. `childCount`
on blocked entries is report-only.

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

## Blocks gate (M3b)

```sh
pnpm --filter @nexiq/analyser native:blocks-gate -- \
  --dump /tmp/golden/large --root benchmarks/projects/large
```

Per file the gate compares the native block model against the dump:

- `blockScopes` — exact set of `(id, parentId, scope.start/end)`, including
  ids, with `parentId` resolved through the expected variable trees
  (`scope:block:<varId>`) and compared by variable identity;
- present block keys — exact set of block ids with a `blockedVars` entry
  (empty entries included);
- blocked entries — per block multiset equality of
  `(kind, nameType, name, line, column)`;
- `childCount` of direct entries and nested children — reported only.

On the large fixture (3,931 files, 14,445 blocks, 8,165 direct entries) the
gate is exact: 0 missing, 0 extra, 0 parent mismatches. Categories:
`normal/identifier` 7,864, `normal/object` 184, `hook/identifier` 92,
`normal/array` 21, `component/identifier` 4. Parent kinds: variable 9,756,
block 4,677, root 12. Direct `childCount` is exact on 100% of entries in every
category. 360 blocked variables have nested children (648 entries), which are
deferred to M4.

`native:blocks` dumps `{ path, blockScopes, blockedVars }` NDJSON for probes.

## Tests and CI

`scripts/native/native.test.ts` (facts, vars and block-scope suites) skips itself when the
addon is absent (`isNativeAvailable()`), so `pnpm test:analyze`,
`pnpm typecheck` and `pnpm lint` pass on a machine without Rust. CI must not
install cargo and must not run `native:build`.

## Measured on the large fixture (3,931 files, 23.6 MiB)

Single-threaded extraction: 0.33 s at M3a (facts + top-level vars); 0.36-0.45 s
at M3b (plus block model), 5,310-8,636 files/s, 30.4-49.4 MiB/s depending on
page cache.
Addon size: 1,346,848 bytes (1.28 MiB) at M3b vs 1,313,776 bytes (1.25 MiB) at
M3a (+33,072) and 1,280,624 bytes (1.22 MiB) at M2. See the M2 PR body for the Babel parse baseline (472.8 ms for
the whole fixture).
