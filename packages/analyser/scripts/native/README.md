# Native analyser facts (M2/M3a/M3b/M3c/M4a/M4b/M4c)

An optional, oxc-backed Rust addon that extracts per-file analyser facts
(`imports`, `exports`, `starExports`, `declarations`, `flags`, `diagnostics`)
the recursive variable tree (`vars`, M3a/M3b plus the M4a render tree, M4b
hook/state/ref/memo/callback/effect metadata and M4c class/prop/method/
property/state metadata), the
block-scope model (`blockScopes` + `blockedVars`, M3b), and TypeScript type
declarations (`tsTypes`) plus `entryPoint` (M3c), plus CLIs that dump and gate
them. It is
**not wired into the analysis pipeline yet** (that is M6) and it is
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
// Optional resolution inputs for render targets (M4a):
const factsWithImports = extractFileFacts(
  source,
  "/abs/path/App.tsx",
  ["LocalComponent"],
  { LocalComponent: "exported-entity-id" },
);
```

| field | shape |
| --- | --- |
| `imports` | `{ source, importKind, reExport, specifiers: [{ localName, importedName, type, importKind, loc }], loc }` |
| `exports` | `{ name, type, exportKind, loc }` |
| `starExports` | `{ source, loc }` |
| `declarations` | `{ name, kind, loc }` (skeleton only — M3) |
| `flags` | `{ hasJSX, hasJSXLike, hasUseLike, hasClass, isEntryLike, mayReact }` |
| `diagnostics` | `{ message, loc }` |
| `vars` | recursive `{ id, kind, nameType, name, type, loc, childCount, declarationKind, render, children, var, dependencies, states, refs, hooks, effects, reactDeps, call, defaultData, context, async, return, scope, propName, props, propType, stateType, superClass, componentType, contexts, isStatic, memberKind, srcId }` (all kinds gated, M4c) |
| `blockScopes` | `{ start, end, parent: { kind: "block" \| "variable" \| "root", start?, end?, owner? } }` (M3b) |
| `blockedVars` | `{ blockStart, blockEnd, kind, nameType, name, type, line, column, childCount }[]` (direct entries, M3b) |
| `tsTypes` | `TypeDataDeclare[]` without analyser ids: `{ type, name: { type, name, loc }, body?, extends?, params? }` (M3c) |
| `entryPoint` | `{ kind: "createRoot" \| "hydrateRoot", loc, component? }` or `null` (M3c) |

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

`vars` now carries the full recursive tree, deterministic ids and render
metadata. M4b gated hook/data, hook/function, state, ref, memo, callback and
context variables with their `call`/`defaultData`/`context`/`reactDeps`/effect
metadata. M4c closes the rest: `component/class`, `class/data`,
`method/function`, `property/data`, class `state` variables, `superClass`,
`propType`/`stateType`, `propName`, `props` (destructured parameters,
`props.x`/`this.props.x` reads with their access order and defaults, TS prop
types and type-derived members) and the `isStatic`/`memberKind` metadata of
class members. Every `fileData.var` kind is now gated; `childCount` stays
report-only even where the tree is present.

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

## Types and entry points (M3c)

`tsTypes` mirrors `fileData.tsTypes` in source order: one declaration per
`TSTypeAliasDeclaration` / `TSInterfaceDeclaration`, shaped exactly like
`TypeDataDeclare` **before** `fileAddTsTypes` adds ids and resolves
references. `body` is the full `TypeData` tree from
`analyzer/type/helper.ts` — unions, intersections, literals, type literals
(property/index/method/call/construct signatures), function and constructor
types, tuples, mapped/conditional/infer types, import/query types, and
function parameter patterns.

Three parser details matter:

- **JSX in `.ts` files.** Babel enables the `jsx` plugin for every extension,
  so a `.ts` file may contain JSX; oxc ties JSX to the source variant. A plain
  TypeScript parse is tried first (so `<T>value` assertions still work) and the
  file is retried as TSX only when that parse reports diagnostics, keeping the
  parse with fewer errors. Without the retry a `.ts` file with JSX loses every
  fact (#158).
- **Type parentheses are preserved.** Oxc's `preserve_parens: true` also keeps
  `TSParenthesizedType`, which Babel emits; setting it false drops
  `{ type: "parenthesis" }` nodes (42 files differed on the large fixture).
  `ParenthesizedExpression` is stripped separately in the JS fact extractor.
- **`this` and rest parameters.** Oxc stores `(this: T)` in
  `TSFunctionType.this_param` and rest parameters in `FormalParameters.rest`;
  Babel exposes both as ordinary entries. The port prepends
  `{ param: { type: "named", name: "this" }, typeData }` and emits
  `{ param: { type: "rest-element", name } }`.

`entryPoint` mirrors `callExpression.ts`: the last matching
`createRoot(...).render(...)` or `hydrateRoot(...)` call wins, requires the
callee to be imported from `react-dom/client` (identifier or namespace
member), and records the call's start `loc` plus the JSX component name when
the root child is a JSX element or fragment.

Ids are not computed in Rust. The gate derives them like the analyser:
`file.getNewVarID(name, file.var)` returns the **export id** when a same-named
export exists, else `getDeterministicId(sourcePath, name)`; `name.id` is
always `getDeterministicId(name)`. Injection of local reference ids
(`resolveTsTypeID`) is undone by the gate, which maps expected ids back to
local variable/type/import names before deep comparison.

Not produced in M3c: class member/prop/method children and React component
props (M4).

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

## Types gate (M3c)

```sh
pnpm --filter @nexiq/analyser native:types-gate -- \
  --dump /tmp/golden/large --root benchmarks/projects/large
```

Per file the gate rebuilds the expected declarations from `fileData.tsTypes`
(undoing id injection and deriving the same ids as `addTsTypes`), then:

- compares the id key sets exactly (missing/extra);
- deep-compares each declaration: `type`, `name`, `loc`, `body`, `extends`,
  `params`, including nested refs and literal members;
- compares `entryPoint` presence/absence and, when present, its exact value.

On the large fixture (3,931 files, 2,573 declarations in 1,432 files, 0 entry
points) the gate is exact: 0 differing files, 0 missing, 0 extra, 0 entry
point mismatches. Declaration kinds: 2,217 `type`, 356 `interface`.
`native:types` dumps `{ path, tsTypes, entryPoint }` NDJSON for probes.

## Render gate (M4a–M4c)

```sh
pnpm --filter @nexiq/analyser native:render-gate -- \
  --dump /tmp/golden/large --root benchmarks/projects/large
```

The gate walks the **full recursive** `fileData.var` tree. Since M4c nothing is
deferred: `normal`, `component` (function and class), `hook`, `class`,
`method`, `property`, `state`, `ref`, `memo`, `callback` and `context` entries
are all owned. `DEFERRED_KINDS` is empty; the mechanism stays so a later slice
could defer a kind again.

Every entry must match exactly on `(kind, nameType, name, type, loc)`, with
zero missing and zero extra. Its `render` subtree is deep-compared: `id`,
`srcId`, `instanceId`, `tag`, `dependencies`, `isDependency`, `loc`,
`parentId`, `renderIndex`, `kind` and recursive `children`. Component
`children` maps are compared by render id.

Every field is compared exactly: `dependencies`, `states`, `refs`, `hooks`,
`effects`, `reactDeps`, `call`, `defaultData`, `context`, `async`, `return`,
`scope`, `propName`, `props`, `propType`, `stateType`, `superClass`,
`componentType`, `contexts`, `isStatic` and `memberKind`.
Dependencies are compared structurally; generated code payloads compare with
whitespace collapsed because both sides print the same AST with different
formatting. A missing `valueId` is tolerated only for JS-owned usage relations
(from the usage collector's `usage-*` edges), imports, props, or deferred
targets. The gate reports those populations by kind with counts instead of
guessing new ids.

Workspace resolution is supplied the same way as the M2 gate: the golden
import map (already resolved by `PackageJson`) names the local imports and the
target export ids, so render `srcId` and `isDependency` match the analyser
without re-implementing module resolution in Rust. `exportKind: "type"`
exports are included when the import is `import kind="type"`, because
`File.getExport` resolves type imports to the type declaration id used by
`propType`/`stateType`.

On the large fixture the gate is exact: 3,931 files, 88,916 variables on both
sides, 0 missing, 0 extra, 0 render diffs, 0 field diffs. Render statistics
(full owned tree): 1,898 files with renders, 39,409 render nodes, max depth 11,
120 loops, 2,580 ternary/short-circuit/logical nodes, 767 attribute renders,
425 fragments, 1,190 hook renders and 79,300 dependencies. The gate also
recomputes the M4a census over the M4a-owned population and fails on drift:
1,410 files, 27,304 nodes, 54,945 dependencies, depth 11, 94 loops, 1,594
conditionals, 435 attributes and 310 fragments.

Residual JS-owned `valueId`s are still reported, never fabricated: usage
relations targeting a component (530 in 82 files), an import symbol (518 in
143), a state (50 in 12), a normal variable (48 in 14), an unresolved variable
(37 in 7) or a prop (18 in 7), plus 3 cross-file `reactDeps` prop ids in 1
file. These come from the M5 usage collector (`File.getDependenciesIds` reads
the `usage-*` relation graph).

## Tests and CI

`scripts/native/native.test.ts` (facts, vars, block-scope, type,
entry-point and render suites) skips itself when the
addon is absent (`isNativeAvailable()`), so `pnpm test:analyze`,
`pnpm typecheck` and `pnpm lint` pass on a machine without Rust. CI must not
install cargo and must not run `native:build`.

## Measured on the large fixture (3,931 files, 23.6 MiB)

Single-threaded extraction: 0.33 s at M3a (facts + top-level vars); 0.36-0.45 s
at M3b (plus block model); 0.47 s at M3c (plus types and entry points); 2.4-2.8 s
at M4a (plus the recursive tree and render replay), 1,174-1,464 files/s and
6.7-8.4 MiB/s (read 0.36-0.57 s depending on page cache); 3.0-3.3 s at M4c
(plus class/prop/type resolution), 1,180-1,360 files/s and 7.1-7.9 MiB/s.
Addon size: 1.92 MiB (2,008,288 bytes) at M4c vs 1.88 MiB at M4b, 1.65 MiB at
M4a, 1,462,544 bytes (1.39 MiB) at M3c, 1,346,848 bytes (1.28 MiB) at M3b,
1,313,776 bytes (1.25 MiB) at M3a and 1,280,624 bytes (1.22 MiB) at M2. See the M2 PR body for the Babel parse baseline (472.8 ms for
the whole fixture).
