/**
 * External-store contracts and read/write links ("store contracts" in
 * cross-component matching terms). One contract describes a global
 * store, slice, action, or atom; one link describes a component or
 * hook reading from or writing to it.
 *
 * This is deliberately NOT component-local React state: `useState` /
 * `useReducer` values never appear here. The contracts cover the
 * shared stores where prop and field chains terminate — Zustand,
 * Redux Toolkit, Jotai, and legacy Redux.
 *
 * Ids follow the endpoint pattern:
 * - Contract: `store::<framework>::<qualified name>` (e.g.
 *   `store::zustand::useThemeStore`, `store::rtk::counter/increment`).
 * - Link row id: deterministic occurrence id (`st:...`), like
 *   endpoint rows, so refreshes are idempotent.
 *
 * Scanners persist contracts/links as rows (see `StoreRow` /
 * `StoreLinkRow`) via the SDK store helpers; consumers read them back
 * through `DatabaseData.store_contracts` / `store_links`.
 */

/** Framework family supplying the store. Open-ended for adapters. */
export type StoreFramework =
  | "zustand"
  | "rtk"
  | "jotai"
  | "redux"
  | (string & {});

/** What the contract represents. */
export type StoreKind =
  | "store" // a whole store (Zustand hook store, RTK configureStore, redux combineReducers)
  | "slice" // an RTK createSlice
  | "action" // an RTK reducer/thunk action or a legacy action creator
  | "atom" // a Jotai atom
  | (string & {});

/** Whether a link reads from or writes to the store contract. */
export type StoreLinkDirection = "read" | "write";

/** Free-form per-contract metadata persisted in `data_json`. */
export interface StoreData {
  /** Top-level state keys of the store (Zustand) or reducer keys (legacy Redux). */
  stateKeys?: string[];
  /** Slice names mounted into the store (RTK `configureStore`). */
  slices?: string[];
  /** Reducer names for a slice contract (RTK). */
  reducers?: string[];
  /** Async lifecycle action names emitted by a thunk (`pending`/`fulfilled`/`rejected`). */
  lifecycle?: string[];
  /** Derived (read-only function) Jotai atom. */
  derived?: boolean;
  [key: string]: unknown;
}

/** One store slice/action/atom occurrence, as adapters produce it. */
export interface StoreContract {
  /** Canonical contract id shared by every link to this store. */
  id: string;
  kind: StoreKind;
  framework: StoreFramework;
  /** Owning framework/adapter name, e.g. `zustand`, `rtk`. */
  source: string;
  /** Extraction confidence in [0, 1]. */
  confidence: number;
  /** Human-readable name (store hook name, slice name, atom name). */
  name?: string | undefined;
  /** Graph symbol the contract attaches to (store definition). */
  symbolId?: string | null | undefined;
  filePath?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  data?: StoreData | undefined;
}

/** Free-form per-link metadata persisted in `data_json`. */
export interface StoreLinkData {
  /** State key accessed, when statically known (e.g. `theme`). */
  key?: string | undefined;
  /** Local variable name the call site was attributed through. */
  via?: string | undefined;
  [key: string]: unknown;
}

/** One read/write occurrence against a store contract. */
export interface StoreLink {
  /** Deterministic occurrence id (assigned by the SDK on persist). */
  id?: string | undefined;
  /** Canonical id of the store contract this link targets. */
  contractId: string;
  /** Enclosing component/hook entity id, when resolved. */
  fromEntityId?: string | null | undefined;
  direction: StoreLinkDirection;
  /** Extraction confidence in [0, 1]. */
  confidence: number;
  filePath?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  data?: StoreLinkData | undefined;
}

/** Persisted row in the `store_contracts` table. */
export interface StoreRow {
  /** Canonical contract id (unique per contract). */
  id: string;
  kind: string;
  framework: string;
  source: string;
  name: string | null;
  symbol_id: string | null;
  file_path: string | null;
  line: number | null;
  column: number | null;
  confidence: number;
  data_json: string | null;
}

/** Persisted row in the `store_links` table. */
export interface StoreLinkRow {
  /** Occurrence id, unique per row. */
  id: string;
  /** Canonical id of the targeted store contract. */
  contract_id: string;
  from_entity_id: string | null;
  direction: string;
  file_path: string | null;
  line: number | null;
  column: number | null;
  confidence: number;
  data_json: string | null;
}
