# plan/analyser-native-blocks.md — native block scopes and blocked vars (M3b)

Status: implemented on `feat/analyser-native-block-scopes`; gate exact on the
large fixture. Follow-up milestones: M3c (props/tsTypes) and M4 (React
inference).

## Scope

Extend the M2/M3a oxc addon with the analysed file's block-scope model:

- `fileData.blockScopes`: every `analyzer/blockScope.ts` scope, with the
  analyser's deterministic id, `parentId` and span;
- `fileData.blockedVars`: the variables that live directly in each block, with
  the same `(kind, nameType, name, type, loc, childCount)` shape as `vars`.

No pipeline change, no new required runtime dependency, no ids computed in
Rust (the JS gate derives them with `getDeterministicId`).

## Decisions

- **Reuse the M3a candidate walk.** Block scopes are the Babel visitor's scope
  set: every `BlockStatement` whose parent is not a function/method/Program,
  plus switch/loops/catch/static-block nodes. Function bodies are not
  `BlockStatement` in oxc, so no exclusion check is needed.
- **A variable's scope tree mirrors `Scope`.** Each candidate with a function
  or class scope owns a child scope; blocks attach to the deepest containing
  scope. `findDeepestScope` checks child blocks (sorted by start) before
  function/class variables, so a sibling block shadows an ancestor variable.
- **Catch parameters are analyser variables.** `registerCatchParam` creates a
  `normal`/`data` `let` variable per supported parameter element (identifier,
  object/array element, or rest argument); a nested pattern is one variable,
  and defaults are skipped.
- **`useMemo`/`useCallback` belong to a React owner.** Their candidate is
  created for a React `useMemo`/`useCallback` declarator and attaches to the
  nearest React function variable (component, hook, memo, callback). The
  callback body becomes that owner's scope, which can parent blocks.
- **Non-Program arrow declarators inside a block create nothing.** Babel's
  scope block for such a declarator is the block, not the enclosing function,
  so the function-expression chain does not run and no data fallback exists.
  The M3a walk now returns no candidate there; a plain `data` initializer in
  the same place still becomes data.
- **Golden dumps carry `sourcePath`.** Nested workspace packages are analysed
  under their package-local path (for example `/src/client4.ts`), while the
  manifest key is canonical (`/packages/client/src/client4.ts`). Block ids and
  owner ids hash the analyser path, so dump format v2 records it as
  `sourcePath` beside the canonical `path`; the gate hashes that.
- **Gate what this slice owns.** Block ids/spans/parents, the present-block key
  set, and direct-entry multisets are gated. Nested children inside blocked
  variables (including JSX message children) are reported only: they need M4
  semantics.

## Progress

- [x] `native/src/vars.rs` — block spans, catch params, memo/callback
      candidates, scope arena, placement, blocked-entry emission; computed keys
      use the analyser's `unknown` fallback and pattern defaults print in
      display names.
- [x] `native/src/lib.rs` — `blockScopes`/`blockedVars` on `FileFacts`.
- [x] `scripts/golden/{format,dump}.ts` — format v2 `sourcePath`.
- [x] `scripts/native/index.ts` — shim types and normalization.
- [x] `scripts/native/blocks.ts` (`native:blocks`) and
      `scripts/native/blocksGate.ts` (`native:blocks-gate`).
- [x] `native.test.ts` — block-scope suite (parents, catch params, memo owner,
      arrow-in-block).
- [x] README and this plan.

## Verification

- Large fixture, fresh sqlite dump (3,931 files): 14,445 block scopes and
  14,445 block keys exact; 0 parent mismatches; 8,165 direct entries exact.
- Categories: `normal/identifier` 7,864, `normal/object` 184,
  `hook/identifier` 92, `normal/array` 21, `component/identifier` 4.
- Direct `childCount` exact on 100% of entries in every category (the gate's
  `childCount` only sees direct `var` entries).
- 360 blocked variables have nested children (648 entries: 248 `normal/data`,
  208 `normal/function`, 177 `normal/jsx`, 7 `hook/function`, 6 `jsx`, 1
  `loop`, 1 `attribute`); deferred to M4.
- Throughput (single-threaded): extract 0.36-0.45 s, 5,310-8,636 files/s,
  30.4-49.4 MiB/s depending on page cache.
- Addon: 1,346,848 bytes (1.28 MiB) vs 1,313,776 bytes at M3a
  (+33,072 bytes).
- `pnpm test:analyze`, `pnpm typecheck`, `pnpm lint` green with and without
  the addon.

## Next steps

- M3c: props/tsTypes on the same candidate model.
- M4: React children, state/memo/ref/call-hook nested variables, JSX message,
  loop and attribute children inside blocked variables.
