# plan/analyser-native-vars.md — native top-level variables (M3a)

Status: implemented on `feat/analyser-native-vars`; gate exact on the large
fixture. Follow-up milestones: M3b (nested variables) and M4 (React
inference).

## Scope

Extend the M2 oxc addon to expose per-file top-level `fileData.var` records:
`{id?, kind, nameType, name, type, loc, childCount, declarationKind}`. No
pipeline change, no required runtime dependency.

## Decisions

- **Port the visitor branch order, not a cleaned-up model.** The Babel
  analyser's declarator branches are order-sensitive (react-hook specials are
  gated by `getVariableComponentName`, which is null at top level; the `Program`
  check is independent of the JSX branch). The native walk mirrors the same
  conditions so top-level kinds and names match exactly.
- **JSX initializers create two entries.** The declarator JSX variable is
  merged with a `DataVariable` from the fall-through branch, which overwrites
  its runtime `type`. The JSX visitor's declarator-reuse check therefore never
  fires, and every JSX element becomes `jsx@line:column`. Fragment initializers
  have no declarator JSX branch at all.
- **Locations are Babel locations.** 1-based line, 0-based UTF-16 column, from
  byte offsets; object/array display names use Babel generator formatting
  (object patterns multiline, two-space indent; arrays inline).
- **No ids, no nested vars in M3a.** `childCount` is best-effort and
  report-only. Ids depend on merge/resolution and are not gated.
- **Gate contract:** per file, count equality plus multiset equality of
  `(kind, nameType, name, line, column)`; 0 missing / 0 extra.

## Progress

- [x] `packages/analyser/native/src/vars.rs` — semantic-node walk, declarator
      branches, components/hooks/classes, arrow/function expressions, JSX,
      enums/namespaces, pattern generation, child counts.
- [x] `lib.rs` — `vars` on `FileFacts`, `preserve_parens: false`, shared
      helpers.
- [x] `scripts/native/index.ts` — `NativeVar`/`FileFacts.vars` shim.
- [x] `scripts/native/vars.ts` (`native:vars`) and
      `scripts/native/varsGate.ts` (`native:vars-gate`).
- [x] `native.test.ts` — vars suite (JSX double entry, components/hooks/
      classes, updater naming, patterns, TS declarations).
- [x] Fix the documented `--` invocation for `native:gate` (#151).
- [x] README and this plan.

## Verification

- Large fixture: 3,931 files, 11,004 expected / 11,004 actual, 0 missing,
  0 extra; all five categories exact. `childCount` exact on 64.4% normal,
  35.4% component, 24.2% hook, 61.1% class entries (deferred logic).
- Throughput (single-threaded): extract 0.33 s; end-to-end 0.4-0.7 s
  depending on page cache (5,512-9,405 files/s, 31.5-53.8 MiB/s).
- Addon: 1,313,776 bytes vs 1,280,624 bytes at M2 (+33,152 bytes).
- `pnpm test:analyze`, `pnpm typecheck`, `pnpm lint` green with and without
  the addon.

## Next steps

- M3b: nested `var` bodies, ids, state/memo/callback/ref/context/call-hook
  children, method/property entries, class state inference.
- M4: React inference and render/children metadata.
