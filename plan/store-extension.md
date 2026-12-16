# Store extension (step 1 of the extensions roadmap)

External-store contracts and read/write links, exposed as
`store-extension_get_store_flow`. Component-local React state
(`useState`/`useReducer`) is out of scope by design.

## Status: done (this branch, PR pending merge)

- `packages/shared/src/types/stores.ts` — `StoreContract`/`StoreLink`/
  `StoreRow`/`StoreLinkRow`; `DatabaseData.store_contracts/store_links`.
- `packages/extension-sdk/src/stores.ts` — `store_contracts`/`store_links`
  tables (endpoint-pattern: canonical ids `store::<framework>::<name>`,
  deterministic `st:` occurrence ids, scoped `refreshStoreTables`),
  `createGetStoreFlowTool` (limit applied before grouping — the M9 lesson).
- `packages/extension-sdk/src/index.ts` (`getTaskData`) — workspace +
  single-project aggregation, table-exists guarded.
- `packages/store-extension` — scanner + extractors:
  - Zustand: `create`/`createStore` incl. curried + middleware unwrap;
    hook/selector/`getState` reads, destructured/selector action writes.
  - RTK: `createSlice` slice+action contracts, `createAsyncThunk`
    lifecycle, `configureStore` slices, `store.dispatch(...)` writes
    (incl. `<slice>.actions.x` and imported `.actions` aliases),
    `useSelector` reads.
  - Jotai: atoms (incl. derived), `useAtomValue`/`useAtom`/`useSetAtom`.
  - Legacy Redux: `combineReducers` stores, `connect` reads/writes with
    named `mapStateToProps`/`mapDispatchToProps` resolution.
  - Test files excluded from link attribution; unresolved links dropped
    by the scanner (no invented contracts).
- Activation: opt-in via `nexiq.config.json` `extensions: ["store-extension"]`;
  manifest-gated (`hasManifestDependency`), scan-anyway without manifest.

## Verification

- Unit: 7 tests in `packages/store-extension/tests/store.test.ts`
  (middleware unwrap, phantom-def guard, actions-alias dispatch,
  named-function connect).
- Router bench unchanged: all 7 corpora R/P 1.00.
- MCP stdio e2e (real CLI, deleted after use):
  - Synthetic fixture: 5 contracts, zustand read+write, RTK dispatch write.
  - nexiq-ui (Zustand): 8 contracts / 279 links — exactly the 8 files
    importing `zustand`.
  - mattermost (legacy Redux): 3 stores / 1072 links.
- typecheck + lint clean; server tests 430, sdk 76, shared 18 pass.

## Follow-ups

- UI view task (`store` graph view + detail sections) — phase 2.
- RTK Query endpoints stay in the endpoint extensions, not here.
- Legacy `connect` write links via imported mapDispatch stay unresolved
  when the creator lives in another file (honest drop, no guessing).
