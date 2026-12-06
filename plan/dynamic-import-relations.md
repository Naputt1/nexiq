# plan/dynamic-import-relations.md — persist dynamic import() targets

Status: implemented, verification green.

## Decisions

- **Capture at the callee.** Babel parses `import("...")` as a `CallExpression`
  whose callee is an `Import` node. A dedicated always-on `Import` visitor
  (`packages/analyser/src/analyzer/dynamicImport.ts`) runs for every file, so
  `const m = await import("./mod")`, `import("./lazy").then(...)`, and imports
  inside non-React modules are all seen even when `mayReact` is false.
- **Relation shape.** A `dynamic-import` relation points at the resolved target
  file (`to_id`), not at an export or symbol: a dynamic import has no static
  binding and can request the default, a named export, or the module namespace.
  `data_json.source` keeps the original specifier for debugging. The owner is
  the deepest containing function/class variable, or `scope:module:<file>` at
  module scope.
- **Resolution is relative-only.** `ComponentDB.resolveDynamicImportTarget`
  skips any specifier that does not start with `.`, then reuses
  `getImportFileName` (relative join, normalization, exact file, directory
  index, known extensions) and accepts the result only when it is a project
  path that exists. Bare/external specifiers (`import("some-pkg")`), unresolved
  relatives, and non-literal arguments (`import(name)`) produce no relation.
  This avoids mis-resolving package names as project files.
- **Determinism.** Relations are pushed while each file is traversed, in the
  same fixed file order as static imports. No global sorting or cross-file
  lookup is introduced, so serial and worker runs stay stable.
- **Schema v13.** Package DBs are rebuildable caches: bump `targetVersion` to
  13 and drop/re-analyze older caches once. v13 only adds the new relation kind;
  v12's corruption fixes remain in the comment history.
- **Server is additive.** `get_change_impact` adds `dynamic-import` to the
  default kinds and, because the edge targets a file, matches `to_id` against
  the frontier entity's file. `find_unused_exports` reads the `to_id` set per
  source and suppresses candidates declared in (or re-exported from) a
  dynamically imported file. Both tools stay `completeness: "partial"` for the
  remaining invisible cases (HOCs, runtime/string lookups, aliased defaults).

## Progress

- [x] `packages/analyser/src/analyzer/dynamicImport.ts` — visitor, owner
      resolution, file relation, `data_json.source`.
- [x] `packages/analyser/src/db/componentDB.ts` —
      `resolveDynamicImportTarget` relative-only resolver.
- [x] `packages/analyser/src/analyzer/visitors.ts` — always-on `Import`
      visitor.
- [x] `packages/analyser/src/db/sqlite.ts` — schema `targetVersion` 13 with
      drop-and-reanalyze comment.
- [x] `packages/analyser/src/analyzer/dynamicImport.test.ts` — declarator,
      function-owned, non-React file, external/unresolved/non-literal skips.
- [x] `packages/server/src/changeImpact.ts` — file-target traversal for
      `dynamic-import`; module-scope `from_id` handling; partial reason updated.
- [x] `packages/server/src/unusedExports.ts` — per-source dynamic-target set,
      candidate suppression, docs and partial reason updated.
- [x] Server tests: dynamic import chain (`App`/module-scope loader/Layout),
      kind filtering, suppression of a dynamically loaded export.
- [x] Sample fixture `packages/sample-project/dynamic-import/` and snapshot
      registration (`snapshot.ts`, `analyzer.test.ts`, root config analysis
      path).
- [x] Plan docs `change-impact.md` and `find-unused-exports.md` caveats updated.
- [x] Changeset (minor `@nexiq/analyser`, minor `@nexiq/server`).

## Verification

- `pnpm test:analyze --force`: 36 files, 298 tests passed.
- `pnpm test`: 43/43 turbo tasks passed.
- `pnpm typecheck`: 20/20 tasks passed.
- `pnpm lint`: 42/42 tasks passed (3 pre-existing switch-exhaustiveness
  warnings).
- New analyser visitor: 100% statements/lines/functions (90% branches; the only
  uncovered branch is the impossible non-`CallExpression` parent).
- `changeImpact.ts` and `unusedExports.ts`: 100% lines/functions for the new
  code; `unusedExports.ts` 100% statements.

## Snapshot diff

- `gaps.json`: one added relation in `/src/App.tsx` for the existing
  `lazy(() => import("./Other"))`:
  `from_id` = the anonymous lazy callback, `to_id` = `/src/Other.tsx`, kind
  `dynamic-import`, line 11, column 29, `data_json.source` = `"./Other"`.
  No other fields changed.
- New `dynamic-import.json`: five files and four relations — two in `App.tsx`
  (`lazy` callback and `import("./Lazy").then`), one in `loadModule`
  (`await import("./mod")`), and one in the non-React `loader.ts`
  (`await import("./lazy-module")`). The external `import("some-pkg")` is
  absent.
- The fixture initially had both `src/lazy.ts` and `src/Lazy.tsx`. On a
  case-insensitive filesystem the resolver's extension probe matched
  `/src/lazy.tsx` to `Lazy.tsx` and stored a target that does not equal the
  analysed file key. The fixture now uses `src/lazy-module.ts`; the underlying
  case-insensitive path bug is reported as a follow-up, not fixed here.

## Next steps

- Review the snapshot diff and the relative-only resolution rule in the PR.
- After merge, run `find_unused_exports` / `get_change_impact` against a real
  project with lazy routes to sanity-check volume.

## Known follow-ups

- `import()` with a variable or template literal stays unmodelled by design;
  only string literals are resolved.
- Bare/aliased dynamic specifiers are skipped, so a dynamic import through a
  package alias is still invisible.
- `ComponentDB.resolveImportFileName` can return a path whose case differs from
  the analysed file key on case-insensitive filesystems (proof:
  `/src/lazy.tsx` probed against existing `/src/Lazy.tsx`), which also affects
  static imports.
- The new sample package is not in `pnpm-lock.yaml` (the task forbids lockfile
  edits), so turbo prints `Workspace ... not found in lockfile`; a normal
  `pnpm install` would record it.
