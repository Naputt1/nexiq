/**
 * Redux Toolkit + legacy Redux extraction.
 *
 * RTK:
 * - `createSlice({ name, initialState, reducers, extraReducers })`
 *   yields one slice contract plus one action contract per declared
 *   reducer (`<slice>/<reducer>`) and one per non-builder extraReducer
 *   key (action creator name when statically resolvable).
 * - `createAsyncThunk(prefix)` yields an action contract named
 *   `<prefix>` with `lifecycle: ["pending","fulfilled","rejected"]`.
 * - `configureStore({ reducer: { counter: counterReducer } })`
 *   yields the store contract with `slices: ["counter"]`; the
 *   `counterReducer` import binds the key to its slice contract.
 * - `dispatch(counterActions.increment())` links `write` against the
 *   action contract; `useSelector((s) => s.counter.value)` links
 *   `read` against the slice/store with key `value`.
 *
 * Legacy Redux:
 * - `combineReducers({ counter: counterReducer })` (imported from
 *   `redux`) yields the store contract with `stateKeys` = reducer map
 *   keys; unknown reducer functions stay unbound keys.
 * - `connect(mapStateToProps, mapDispatchToProps)` HOCs yield `read`
 *   links (state keys from mapState's return object) and `write`
 *   links (creator names from mapDispatch) attributed to the wrapped
 *   component.
 */
import {
  enclosingEntityName,
  literalString,
  nodePosition,
  objectProperty,
  propertyName,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";
import type { File } from "@babel/types";
import type * as t from "@babel/types";
import {
  canonicalLocals,
  collectNamedInits,
  importedLocalsBySource,
  lookupScoped,
  memberKey,
  registerAssignmentShadows,
  registerShadowBindings,
  scopedMapFor,
} from "./extract.js";
import type { RawStoreDef, RawStoreLink } from "./extract.js";

const RTK_CANONICALS = new Set([
  "createSlice",
  "createAsyncThunk",
  "configureStore",
  "createAction",
]);
const REDUX_CANONICALS = new Set(["combineReducers", "createAction", "createStore"]);
const REDUX_CONNECT_NAMES = new Set(["connect"]);
const REACT_REDUX_SOURCES = new Set(["react-redux", "react-redux/*"]);

/**
 * A local function that builds a Redux store: its body calls
 * `createStore`/`configureStore` (or any factory) with a reducer
 * argument — an object with a reducer-ish key (`{appReducers}`), a
 * reducer-map identifier, or an inline `combineReducers({...})`.
 * The scanner mints a store contract at call sites of wrappers,
 * enriching keys from `mapLocal`'s contract when resolvable.
 */
export interface WrapperInfo {
  /** Exported name ("default" for default exports), or null if local. */
  exportedName: string | null;
  /** Identifier naming the reducer map passed to the inner creator. */
  mapLocal: string | null;
  /** Mounted keys when the inner creator got an inline reducer map. */
  stateKeys: string[];
}

const REDUCERISH_KEY = /reducers?/i;

function reducerMapValueLocal(
  arg: t.Node | null | undefined,
): string | null {
  const unwrapped = arg ? unwrapExpression(arg) : null;
  if (!unwrapped || unwrapped.type !== "ObjectExpression") {
    return null;
  }
  for (const prop of unwrapped.properties) {
    if (prop.type !== "ObjectProperty" || prop.computed) {
      continue;
    }
    const key = propertyName(prop.key);
    if (!key || !REDUCERISH_KEY.test(key)) {
      continue;
    }
    const value = unwrapExpression(prop.value);
    return value && value.type === "Identifier" ? value.name : null;
  }
  return null;
}

function collectWrapperFactories(
  ast: File,
  reduxCall: (callee: t.Node) => string | null,
): ReadonlyMap<string, WrapperInfo> {
  const wrappers = new Map<string, WrapperInfo>();
  const aliasByLocal = new Map<string, string>();
  walkAst(ast, [], (node) => {
    if (node.type === "ExportNamedDeclaration") {
      for (const specifier of node.specifiers) {
        if (
          specifier.type === "ExportSpecifier" &&
          specifier.local.type === "Identifier"
        ) {
          aliasByLocal.set(
            specifier.local.name,
            specifier.exported.type === "Identifier"
              ? specifier.exported.name
              : specifier.exported.value,
          );
        }
      }
    }
  });
  const consider = (
    localName: string,
    fn: t.Node,
    exportedName: string | null,
  ): void => {
    let info: WrapperInfo | null = null;
    walkAst(fn, [], (inner) => {
      if (info !== null || inner.type !== "CallExpression") {
        return;
      }
      const canonical = reduxCall(inner.callee);
      if (canonical === "createStore" || canonical === "configureStore") {
        const arg0 = inner.arguments[0];
        const unwrapped = arg0 ? unwrapExpression(arg0) : null;
        let mapLocal: string | null = null;
        let stateKeys: string[] = [];
        if (unwrapped && unwrapped.type === "Identifier") {
          mapLocal = unwrapped.name;
        } else if (
          unwrapped &&
          unwrapped.type === "CallExpression" &&
          reduxCall(unwrapped.callee) === "combineReducers"
        ) {
          stateKeys = objectKeysOf(unwrapped.arguments[0]);
        } else {
          mapLocal = reducerMapValueLocal(arg0);
        }
        info = { exportedName, mapLocal, stateKeys };
        return;
      }
      const mapLocal = reducerMapValueLocal(inner.arguments[0]);
      if (mapLocal !== null) {
        info = { exportedName, mapLocal, stateKeys: [] };
      }
    });
    if (info !== null && !wrappers.has(localName)) {
      wrappers.set(localName, info);
    }
  };
  walkAst(ast, [], (node, ancestors) => {
    const exportedOf = (localName: string): string | null => {
      if (
        ancestors.some((a) => a.type === "ExportDefaultDeclaration")
      ) {
        return "default";
      }
      if (ancestors.some((a) => a.type === "ExportNamedDeclaration")) {
        return localName;
      }
      return aliasByLocal.get(localName) ?? null;
    };
    if (node.type === "FunctionDeclaration" && node.id) {
      consider(node.id.name, node, exportedOf(node.id.name));
      return;
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init &&
      (node.init.type === "ArrowFunctionExpression" ||
        node.init.type === "FunctionExpression")
    ) {
      consider(node.id.name, node.init, exportedOf(node.id.name));
    }
  });
  return wrappers;
}

export interface RtkStoreShape {
  localName: string;
  via: string;
  /** RTK: slice name -> imported/exported reducer local. */
  reducerKeyToLocal: Map<string, string>;
  /** RTK: slice names. */
  sliceNames: string[];
}

interface SliceShape {
  localName: string;
  name: string;
  reducerNames: string[];
}

/** Top-level keys of an object/array literal node, in order. */
function objectKeysOf(node: t.Node | undefined | null): string[] {
  const unwrapped = node ? unwrapExpression(node) : null;
  if (!unwrapped || unwrapped.type !== "ObjectExpression") {
    return [];
  }
  const keys: string[] = [];
  for (const prop of unwrapped.properties) {
    if (prop.type === "ObjectProperty" && !prop.computed) {
      const name = propertyName(prop.key);
      if (name) {
        keys.push(name);
      }
    }
  }
  return keys;
}

/** Arrow/function param names of a callback expression. */
function callbackParams(node: t.Node | undefined | null): string[] {
  if (!node) {
    return [];
  }
  const unwrapped = unwrapExpression(node);
  if (
    unwrapped &&
    (unwrapped.type === "ArrowFunctionExpression" ||
      unwrapped.type === "FunctionExpression" ||
      unwrapped.type === "FunctionDeclaration")
  ) {
    return unwrapped.params.map((param) =>
      param.type === "Identifier" ? param.name : "",
    );
  }
  return [];
}

/** Same-file function bindings by local name (declarations + const arrows). */
function localFunctions(ast: File): Map<string, t.Node> {
  const fns = new Map<string, t.Node>();
  walkAst(ast, [], (node) => {
    if (node.type === "FunctionDeclaration" && node.id) {
      fns.set(node.id.name, node);
      return;
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init
    ) {
      const init = unwrapExpression(node.init);
      if (
        init &&
        (init.type === "ArrowFunctionExpression" ||
          init.type === "FunctionExpression")
      ) {
        fns.set(node.id.name, init);
      }
    }
  });
  return fns;
}

/** First return expression of a callback, or the expression body. */
function callbackReturn(node: t.Node | undefined | null): t.Node | null {
  if (!node) {
    return null;
  }
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) {
    return null;
  }
  if (
    unwrapped.type === "ArrowFunctionExpression" &&
    unwrapped.body.type !== "BlockStatement"
  ) {
    return unwrapped.body;
  }
  if (
    unwrapped.type === "ArrowFunctionExpression" ||
    unwrapped.type === "FunctionExpression" ||
    unwrapped.type === "FunctionDeclaration"
  ) {
    if (unwrapped.body.type === "BlockStatement") {
      for (const stmt of unwrapped.body.body) {
        if (stmt.type === "ReturnStatement" && stmt.argument) {
          return stmt.argument;
        }
      }
    }
  }
  return null;
}

/** Map of `rootKey.field` -> first accessed field literal in callback. */
function selectorAccesses(
  callback: t.Node | undefined | null,
): { param: string; rootKey: string; field: string }[] {
  const params = callbackParams(callback);
  const param = params[0];
  if (!param || !callback) {
    return [];
  }
  const accesses: { param: string; rootKey: string; field: string }[] = [];
  const body = callbackReturn(callback);
  const roots: t.Node[] = body
    ? [body]
    : [unwrapExpression(callback) ?? callback];
  for (const root of roots) {
    walkAst(root, [], (node, ancestors) => {
      if (node.type !== "MemberExpression" || node.computed) {
        return;
      }
      const parent = ancestors[ancestors.length - 1];
      if (
        parent &&
        parent.type === "MemberExpression" &&
        parent.object === node
      ) {
        return;
      }
      let current: t.Node = node;
      const fields: string[] = [];
      while (current.type === "MemberExpression" && !current.computed) {
        const key = memberKey(current);
        if (!key) {
          break;
        }
        fields.unshift(key);
        current = current.object;
      }
      if (current.type === "Identifier" && current.name === param) {
        if (fields.length >= 2) {
          accesses.push({ param, rootKey: fields[0] as string, field: fields[1] as string });
        } else if (fields.length === 1) {
          accesses.push({ param, rootKey: fields[0] as string, field: "" });
        }
      }
    });
  }
  return accesses;
}

/** Creator names bound by a `mapDispatchToProps` function/object. */
function mapDispatchCreators(fn: t.Node | undefined | null): string[] {
  if (!fn) {
    return [];
  }
  const unwrapped = unwrapExpression(fn);
  if (!unwrapped) {
    return [];
  }
  if (unwrapped.type === "ObjectExpression") {
    return objectKeysOf(unwrapped);
  }
  const params = callbackParams(unwrapped);
  const dispatchParam = params[0];
  const creators: string[] = [];
  walkAst(unwrapped, [], (node) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
      return;
    }
    const callee = node.callee;
    // bindActionCreators({ fetchUser, ... }, dispatch)
    if (callee.type === "Identifier" && callee.name === "bindActionCreators") {
      creators.push(...objectKeysOf(node.arguments[0] as t.Node | undefined));
      return;
    }
    if (!dispatchParam) {
      return;
    }
    // dispatch(fetchUser())
    if (callee.type === "Identifier" && callee.name === dispatchParam) {
      const arg = node.arguments[0]
        ? unwrapExpression(node.arguments[0])
        : null;
      if (
        arg &&
        arg.type === "CallExpression" &&
        arg.callee.type === "Identifier"
      ) {
        creators.push(arg.callee.name);
      }
      return;
    }
    // dispatch.<creator>(...)
    if (
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      callee.object.name === dispatchParam
    ) {
      const key = memberKey(callee);
      if (key) {
        creators.push(key);
      }
    }
  });
  return [...new Set(creators)];
}

/** ObjectExpression view of a config node, else null. */
function configObject(node: t.Node | undefined | null): t.ObjectExpression | null {
  if (!node) {
    return null;
  }
  const unwrapped = unwrapExpression(node);
  return unwrapped && unwrapped.type === "ObjectExpression" ? unwrapped : null;
}

/** `reducers` object keys of a createSlice config object. */
function sliceReducerNames(config: t.Node | undefined | null): string[] {
  const obj = configObject(config);
  const reducers = obj ? objectProperty(obj, "reducers") : undefined;
  return objectKeysOf(reducers);
}

/**
 * extraReducers keys that name action creators. Builder-callback form
 * is skipped (the builder's `.addCase` names are usually imported
 * constants whose keys are not statically the action names).
 */
function sliceExtraReducerNames(config: t.Node | undefined | null): string[] {
  const obj = configObject(config);
  const extra = obj ? objectProperty(obj, "extraReducers") : undefined;
  if (!extra) {
    return [];
  }
  const unwrapped = unwrapExpression(extra);
  if (!unwrapped || unwrapped.type !== "ObjectExpression") {
    return [];
  }
  return objectKeysOf(unwrapped).filter((key) => !key.includes("/"));
}

function extractRtkDefs(
  ast: File,
  rtkCall: (callee: t.Node) => string | null,
): { defs: RawStoreDef[]; slices: SliceShape[]; stores: RtkStoreShape[] } {
  const defs: RawStoreDef[] = [];
  const slices: SliceShape[] = [];
  const stores: RtkStoreShape[] = [];
  const varSlice = new Map<string, SliceShape>();
  const namedInits = collectNamedInits(ast);

  // Config may be an inline object or a same-file named const
  // (`createSlice(counterConfig)`).
  const resolveConfig = (
    arg: t.Node | undefined,
  ): t.ObjectExpression | null => {
    const direct = configObject(arg);
    if (direct) {
      return direct;
    }
    const unwrapped = arg ? unwrapExpression(arg) : null;
    if (unwrapped && unwrapped.type === "Identifier") {
      return configObject((namedInits.get(unwrapped.name) ?? [])[0]);
    }
    return null;
  };

  const handleSlice = (call: t.CallExpression, localName: string): void => {
    const config = call.arguments[0];
    const configObj = resolveConfig(config);
    const sliceName =
      (configObj ? literalString(objectProperty(configObj, "name")) : null) ??
      localName;
    const shape: SliceShape = {
      localName,
      name: sliceName,
      reducerNames: [
        ...sliceReducerNames(configObj),
        ...sliceExtraReducerNames(configObj),
      ],
    };
    slices.push(shape);
    varSlice.set(localName, shape);
    const pos = nodePosition(call);
    defs.push({
      framework: "rtk",
      kind: "slice",
      localName,
      qualifiedName: sliceName,
      confidence: 0.95,
      line: pos.line,
      column: pos.column,
      reducers: shape.reducerNames,
    });
    for (const reducer of shape.reducerNames) {
      defs.push({
        framework: "rtk",
        kind: "action",
        localName,
        subName: reducer,
        qualifiedName: `${sliceName}/${reducer}`,
        confidence: 0.9,
        line: pos.line,
        column: pos.column,
      });
    }
  };

  const handleThunk = (call: t.CallExpression, localName: string): void => {
    const pos = nodePosition(call);
    const prefix = literalString(call.arguments[0]) ?? localName;
    defs.push({
      framework: "rtk",
      kind: "action",
      localName,
      qualifiedName: prefix,
      confidence: 0.95,
      line: pos.line,
      column: pos.column,
      lifecycle: ["pending", "fulfilled", "rejected"],
    });
  };

  const handleCreateAction = (
    call: t.CallExpression,
    localName: string,
  ): void => {
    const pos = nodePosition(call);
    defs.push({
      framework: "rtk",
      kind: "action",
      localName,
      qualifiedName: literalString(call.arguments[0]) ?? localName,
      confidence: 0.9,
      line: pos.line,
      column: pos.column,
    });
  };

  const handleStore = (call: t.CallExpression, localName: string): void => {
    const config = call.arguments[0];
    const configObj = resolveConfig(config);
    const pos = nodePosition(call);
    const reducerArg = configObj
      ? objectProperty(configObj, "reducer")
      : undefined;
    const reducerKeyToLocal = new Map<string, string>();
    let sliceNamesList: string[] = [];
    if (reducerArg) {
      const unwrapped = unwrapExpression(reducerArg);
      if (unwrapped && unwrapped.type === "ObjectExpression") {
        for (const prop of unwrapped.properties) {
          if (prop.type !== "ObjectProperty" || prop.computed) {
            continue;
          }
          const key = propertyName(prop.key);
          const value = unwrapExpression(prop.value);
          if (key && value && value.type === "Identifier") {
            reducerKeyToLocal.set(key, value.name);
          }
        }
        sliceNamesList = [...reducerKeyToLocal.keys()];
        if (sliceNamesList.length === 0) {
          sliceNamesList = objectKeysOf(reducerArg);
        }
      } else if (
        unwrapped &&
        unwrapped.type === "MemberExpression" &&
        unwrapped.property.type === "Identifier" &&
        unwrapped.property.name === "reducer" &&
        unwrapped.object.type === "Identifier"
      ) {
        // Single-reducer store:
        // `configureStore({ reducer: counterSlice.reducer })`.
        const slice = varSlice.get(unwrapped.object.name);
        if (slice) {
          sliceNamesList = [slice.name];
          reducerKeyToLocal.set(slice.name, slice.localName);
        }
      }
    }
    stores.push({
      localName,
      via: localName,
      reducerKeyToLocal,
      sliceNames: sliceNamesList,
    });
    defs.push({
      framework: "rtk",
      kind: "store",
      localName,
      qualifiedName: localName,
      confidence: 0.95,
      line: pos.line,
      column: pos.column,
      slices: sliceNamesList,
    });
  };

  const dispatchCall = (call: t.CallExpression, localName: string): void => {
    const canonical = rtkCall(call.callee);
    if (canonical === "createSlice") {
      handleSlice(call, localName);
    } else if (canonical === "createAsyncThunk") {
      handleThunk(call, localName);
    } else if (canonical === "configureStore") {
      handleStore(call, localName);
    } else if (canonical === "createAction") {
      handleCreateAction(call, localName);
    }
  };

  walkAst(ast, [], (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init
    ) {
      const init = unwrapExpression(node.init);
      if (init && init.type === "CallExpression") {
        dispatchCall(init, node.id.name);
      }
      return;
    }
    if (node.type === "ExportDefaultDeclaration") {
      const decl = unwrapExpression(node.declaration);
      if (decl && decl.type === "CallExpression") {
        dispatchCall(decl, "default");
      }
      return;
    }
    if (node.type === "ReturnStatement" && node.argument) {
      const arg = unwrapExpression(node.argument);
      if (
        arg &&
        arg.type === "CallExpression" &&
        rtkCall(arg.callee) === "configureStore"
      ) {
        handleStore(arg, "default");
      }
    }
  });

  return { defs, slices, stores };
}

/** Hand-written creator candidate; the scanner corroborates
 * project-wide (type-string counts and dispatch sites span files
 * in the canonical split-file legacy layout). */
export interface LegacyCreatorCandidate {
  localName: string;
  type: string;
  exported: boolean;
  line: number;
  column: number;
}

function extractLegacyDefs(
  ast: File,
  reduxCall: (callee: t.Node) => string | null,
): {
  defs: RawStoreDef[];
  stores: RtkStoreShape[];
  creatorCandidates: LegacyCreatorCandidate[];
  literalCounts: ReadonlyMap<string, number>;
  hasSignal: boolean;
  wrappers: ReadonlyMap<string, WrapperInfo>;
} {
  const defs: RawStoreDef[] = [];
  const stores: RtkStoreShape[] = [];
  // Hand-written creators (`const inc = () => ({ type: "INC" })`)
  // are collected as candidates here; the scanner mints contracts
  // only when corroborated project-wide (a redux signal somewhere,
  // and the type string referenced at least twice across files or
  // the creator dispatched somewhere) — the canonical legacy layout
  // splits creator/reducer/dispatch across files. Otherwise every
  // object-returning helper would mint a phantom contract.
  let hasSignal = false;
  const exportedNames = new Set<string>();
  const candidates: LegacyCreatorCandidate[] = [];
  const stringLiteralCounts = new Map<string, number>();
  const localObjects = new Map<string, t.ObjectExpression>();
  // Locally-defined functions: a default-exported object whose values
  // are these is a creator collection (actions/*.ts style), not a
  // reducer map — minting it as a store contract absorbs links via
  // the mounted-key index (its keys are function names).
  const localFunctions = new Set<string>();
  walkAst(ast, [], (node) => {
    if (node.type === "ImportDeclaration") {
      if (
        node.source.value === "redux" ||
        node.source.value === "@reduxjs/toolkit"
      ) {
        hasSignal = true;
      }
    }
    if (node.type === "CallExpression" && reduxCall(node.callee) !== null) {
      hasSignal = true;
    }
    if (node.type === "ExportNamedDeclaration") {
      if (
        node.declaration &&
        node.declaration.type === "VariableDeclaration"
      ) {
        for (const declarator of node.declaration.declarations) {
          if (declarator.id.type === "Identifier") {
            exportedNames.add(declarator.id.name);
          }
        }
      }
      if (
        node.declaration &&
        node.declaration.type === "FunctionDeclaration" &&
        node.declaration.id
      ) {
        exportedNames.add(node.declaration.id.name);
      }
      for (const specifier of node.specifiers) {
        exportedNames.add(
          specifier.exported.type === "Identifier"
            ? specifier.exported.name
            : specifier.exported.value,
        );
      }
    }
    if (node.type === "StringLiteral") {
      stringLiteralCounts.set(
        node.value,
        (stringLiteralCounts.get(node.value) ?? 0) + 1,
      );
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init
    ) {
      const init = unwrapExpression(node.init);
      if (init && init.type === "ObjectExpression") {
        localObjects.set(node.id.name, init);
      }
      if (
        init &&
        (init.type === "ArrowFunctionExpression" ||
          init.type === "FunctionExpression")
      ) {
        localFunctions.add(node.id.name);
      }
    }
    if (node.type === "FunctionDeclaration" && node.id) {
      localFunctions.add(node.id.name);
    }
  });
  const creatorTypeOf = (fn: t.Node): string | null => {
    if (
      fn.type !== "ArrowFunctionExpression" &&
      fn.type !== "FunctionExpression" &&
      fn.type !== "FunctionDeclaration"
    ) {
      return null;
    }
    let expr: t.Node | null = fn.body as t.Node;
    if (expr.type === "BlockStatement") {
      expr = null;
      for (const statement of (fn.body as t.BlockStatement).body) {
        if (
          statement.type === "ReturnStatement" &&
          statement.argument
        ) {
          expr = statement.argument;
          break;
        }
      }
    }
    const unwrapped = expr ? unwrapExpression(expr) : null;
    if (!unwrapped || unwrapped.type !== "ObjectExpression") {
      return null;
    }
    for (const prop of unwrapped.properties) {
      if (prop.type !== "ObjectProperty" || prop.computed) {
        continue;
      }
      if (propertyName(prop.key) !== "type") {
        continue;
      }
      return literalString(prop.value);
    }
    return null;
  };
  const collectCandidate = (localName: string, type: string, pos: { line: number; column: number }): void => {
    // Single-character "types" are object fields (Team.type "O"),
    // not action types; never corroborate them into contracts.
    if (type.length < 2) {
      return;
    }
    candidates.push({
      localName,
      type,
      exported: exportedNames.has(localName),
      line: pos.line,
      column: pos.column,
    });
  };
  walkAst(ast, [], (node) => {
    if (node.type === "ExportDefaultDeclaration") {
      // Reducer-map export (`export default { views, plugins, … }`):
      // every value an identifier (imported reducer module) — a root
      // map candidate a wrapper factory can consume for its keys.
      const decl = unwrapExpression(node.declaration);
      const obj =
        decl && decl.type === "ObjectExpression"
          ? decl
          : decl && decl.type === "Identifier"
            ? (localObjects.get(decl.name) ?? null)
            : null;
      if (obj) {
        const keys: string[] = [];
        const valueNames: string[] = [];
        let allIdentifiers = true;
        for (const prop of obj.properties) {
          if (prop.type !== "ObjectProperty" || prop.computed) {
            allIdentifiers = false;
            break;
          }
          const key = propertyName(prop.key);
          const value = unwrapExpression(prop.value);
          if (!key || !value || value.type !== "Identifier") {
            allIdentifiers = false;
            break;
          }
          keys.push(key);
          valueNames.push(value.name);
        }
        const isCreatorCollection = valueNames.some((name) =>
          localFunctions.has(name),
        );
        if (allIdentifiers && keys.length > 0 && !isCreatorCollection) {
          const pos = nodePosition(node.declaration);
          defs.push({
            framework: "redux",
            kind: "store",
            localName: "default",
            qualifiedName: "default",
            confidence: 0.85,
            line: pos.line,
            column: pos.column,
            stateKeys: keys,
            reducersMap: true,
          });
        }
      }
    }
    if (node.type === "FunctionDeclaration" && node.id) {
      const type = creatorTypeOf(node);
      if (type !== null) {
        collectCandidate(node.id.name, type, nodePosition(node.id));
      }
      return;
    }
    if (node.type !== "VariableDeclarator" || !node.init) {
      return;
    }
    if (node.id.type !== "Identifier") {
      return;
    }
    const init = unwrapExpression(node.init);
    if (!init) {
      return;
    }
    if (init.type !== "CallExpression") {
      const type = creatorTypeOf(init);
      if (type !== null) {
        collectCandidate(node.id.name, type, nodePosition(node));
      }
      return;
    }
    const canonical = reduxCall(init.callee);
    const pos = nodePosition(node);
    if (canonical === "createAction") {
      defs.push({
        framework: "redux",
        kind: "action",
        localName: node.id.name,
        qualifiedName: literalString(init.arguments[0]) ?? node.id.name,
        confidence: 0.9,
        line: pos.line,
        column: pos.column,
      });
      return;
    }
    if (canonical === "createStore") {
      // Legacy `const store = createStore(rootReducer)`: a store
      // whose mounted keys come from the combineReducers shape.
      const reducerArgNode = init.arguments[0]
        ? unwrapExpression(init.arguments[0])
        : null;
      let slices: string[] = [];
      let reducerKeyToLocal = new Map<string, string>();
      let wrapsMintedRoot = false;
      if (reducerArgNode && reducerArgNode.type === "Identifier") {
        const prev = stores.find((s) => s.localName === reducerArgNode.name);
        if (prev) {
          wrapsMintedRoot = true;
          slices = prev.sliceNames;
          reducerKeyToLocal = prev.reducerKeyToLocal;
        }
      } else if (
        reducerArgNode &&
        reducerArgNode.type === "CallExpression" &&
        reduxCall(reducerArgNode.callee) === "combineReducers"
      ) {
        // Inline `createStore(combineReducers({ main: … }))`.
        const innerArg = reducerArgNode.arguments[0];
        slices = objectKeysOf(innerArg);
        const inner = innerArg ? unwrapExpression(innerArg) : null;
        if (inner && inner.type === "ObjectExpression") {
          for (const prop of inner.properties) {
            if (prop.type !== "ObjectProperty" || prop.computed) {
              continue;
            }
            const key = propertyName(prop.key);
            const value = unwrapExpression(prop.value);
            if (key && value && value.type === "Identifier") {
              reducerKeyToLocal.set(key, value.name);
            }
          }
        }
      }
      stores.push({
        localName: node.id.name,
        via: node.id.name,
        reducerKeyToLocal,
        sliceNames: slices,
      });
      // Wrapping an already-minted combineReducers store: the
      // wrapped contract stays the mounted-key owner. Minting a
      // second store with the same keys would make every root-key
      // read ambiguous (unique-owner resolution) and drop it.
      if (!wrapsMintedRoot) {
        defs.push({
          framework: "redux",
          kind: "store",
          localName: node.id.name,
          qualifiedName: node.id.name,
          confidence: 0.9,
          line: pos.line,
          column: pos.column,
          stateKeys: slices,
        });
      }
      return;
    }
    if (canonical !== "combineReducers") {
      return;
    }
    const reducerArg = init.arguments[0];
    const keys = objectKeysOf(reducerArg);
    const reducerKeyToLocal = new Map<string, string>();
    const unwrapped = reducerArg ? unwrapExpression(reducerArg) : null;
    if (unwrapped && unwrapped.type === "ObjectExpression") {
      for (const prop of unwrapped.properties) {
        if (prop.type !== "ObjectProperty" || prop.computed) {
          continue;
        }
        const key = propertyName(prop.key);
        const value = unwrapExpression(prop.value);
        if (key && value && value.type === "Identifier") {
          reducerKeyToLocal.set(key, value.name);
        }
      }
    }
    stores.push({
      localName: node.id.name,
      via: node.id.name,
      reducerKeyToLocal,
      sliceNames: keys,
    });
    defs.push({
      framework: "redux",
      kind: "store",
      localName: node.id.name,
      qualifiedName: node.id.name,
      confidence: 0.9,
      line: pos.line,
      column: pos.column,
      stateKeys: keys,
    });
  });
  return {
    defs,
    stores,
    creatorCandidates: candidates,
    literalCounts: stringLiteralCounts,
    hasSignal,
    wrappers: collectWrapperFactories(ast, reduxCall),
  };
}

/** Canonical factory name for a call: local alias binding, or a
 * namespace member call (`rtk.createSlice(...)`). */
function callCanonical(
  callee: t.Node | null | undefined,
  localToCanonical: ReadonlyMap<string, string>,
  namespaceLocals: ReadonlySet<string>,
  canonicals: ReadonlySet<string>,
): string | null {
  const unwrapped = callee ? unwrapExpression(callee) : null;
  if (!unwrapped) {
    return null;
  }
  if (unwrapped.type === "Identifier") {
    return localToCanonical.get(unwrapped.name) ?? null;
  }
  if (
    unwrapped.type === "MemberExpression" &&
    unwrapped.object.type === "Identifier" &&
    namespaceLocals.has(unwrapped.object.name) &&
    unwrapped.property.type === "Identifier" &&
    canonicals.has(unwrapped.property.name)
  ) {
    return unwrapped.property.name;
  }
  return null;
}

/** Namespace-import locals for sources containing `needle`. */
function namespaceLocalsFor(ast: File, needle: string): Set<string> {
  const out = new Set<string>();
  walkAst(ast, [], (node) => {
    if (
      node.type === "ImportDeclaration" &&
      node.source.value.includes(needle)
    ) {
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          out.add(specifier.local.name);
        }
      }
    }
  });
  return out;
}

export function extractRtkAndRedux(ast: File): {
  defs: RawStoreDef[];
  links: RawStoreLink[];
  creatorCandidates: LegacyCreatorCandidate[];
  literalCounts: ReadonlyMap<string, number>;
  hasSignal: boolean;
  wrappers: ReadonlyMap<string, WrapperInfo>;
} {
  const bySource = importedLocalsBySource(ast);
  const rtkCanon = new Map<string, string>();
  for (const canonical of RTK_CANONICALS) {
    for (const local of canonicalLocals(
      bySource,
      "@reduxjs/toolkit",
      canonical,
    )) {
      rtkCanon.set(local, canonical);
    }
  }
  const reduxCanon = new Map<string, string>();
  for (const canonical of REDUX_CANONICALS) {
    for (const local of canonicalLocals(bySource, "redux", canonical)) {
      reduxCanon.set(local, canonical);
    }
  }
  const nsToolkit = namespaceLocalsFor(ast, "@reduxjs/toolkit");
  const nsRedux = namespaceLocalsFor(ast, "redux");
  const rtkCall = (callee: t.Node): string | null =>
    callCanonical(callee, rtkCanon, nsToolkit, RTK_CANONICALS);
  const reduxCall = (callee: t.Node): string | null =>
    callCanonical(callee, reduxCanon, nsRedux, REDUX_CANONICALS);
  const connectNames = new Set<string>();
  for (const [source, locals] of bySource) {
    if (![...REACT_REDUX_SOURCES].some((prefix) => source.startsWith(prefix.split("/*")[0] as string))) {
      continue;
    }
    for (const [local, imported] of locals) {
      if (REDUX_CONNECT_NAMES.has(imported)) {
        connectNames.add(local);
      }
    }
  }

  // react-redux hooks, gated by import (bare `useSelector` /
  // `dispatch` names in files that never import them are not ours).
  const useSelectorNames = new Set<string>();
  const useDispatchNames = new Set<string>();
  for (const [source, locals] of bySource) {
    if (!source.startsWith("react-redux")) {
      continue;
    }
    for (const [local, imported] of locals) {
      if (imported === "useSelector") {
        useSelectorNames.add(local);
      }
      if (imported === "useDispatch") {
        useDispatchNames.add(local);
      }
    }
  }

  const rtk = extractRtkDefs(ast, rtkCall);
  const legacy = extractLegacyDefs(ast, reduxCall);
  const defs: RawStoreDef[] = [...rtk.defs, ...legacy.defs];
  const links: RawStoreLink[] = [];

  const sliceByLocal = new Map(rtk.slices.map((s) => [s.localName, s] as const));
  const thunkLocals = new Set(
    rtk.defs
      .filter((d) => d.lifecycle && d.lifecycle.length > 0)
      .map((d) => d.localName),
  );

  // Binding pre-passes: `const dispatch = useDispatch()` variables and
  // same-file `<slice>.actions` aliases, collected file-wide so call
  // sites resolve regardless of textual order.
  const storeLocals = new Set([
    ...rtk.stores.map((s) => s.localName),
    ...legacy.stores.map((s) => s.localName),
  ]);
  const importedNames = new Set<string>();
  for (const locals of bySource.values()) {
    for (const local of locals.keys()) {
      importedNames.add(local);
    }
  }
  // Scoped binding tables (innermost enclosing scope wins): the
  // same conventional names (`dispatch`, `acts`) bound to different
  // stores in sibling components must not cross-attribute.
  const dispatchScopes = new Map<t.Node, Map<string, boolean | null>>();
  const actionsAliasScopes = new Map<t.Node, Map<string, string | null>>();
  const destructuredActionsScopes = new Map<
    t.Node,
    Map<string, { sliceVar: string; reducer: string } | null>
  >();
  registerShadowBindings(
    [dispatchScopes, actionsAliasScopes, destructuredActionsScopes],
    ast,
  );
  const markDispatchVar = (
    name: string,
    ancestors: readonly t.Node[],
  ): void => {
    scopedMapFor(dispatchScopes, ancestors).set(name, true);
  };
  walkAst(ast, [], (node, ancestors) => {
    if (node.type === "AssignmentExpression") {
      const right = unwrapExpression(node.right);
      if (right && right.type === "CallExpression") {
        const callee = unwrapExpression(right.callee);
        if (
          callee &&
          callee.type === "Identifier" &&
          useDispatchNames.has(callee.name) &&
          node.left.type === "Identifier"
        ) {
          markDispatchVar(node.left.name, ancestors);
        }
      }
      return;
    }
    if (node.type !== "VariableDeclarator" || !node.init) {
      return;
    }
    const init = unwrapExpression(node.init);
    if (!init) {
      return;
    }
    if (init.type === "CallExpression") {
      const callee = unwrapExpression(init.callee);
      if (
        callee &&
        callee.type === "Identifier" &&
        useDispatchNames.has(callee.name)
      ) {
        if (node.id.type === "Identifier") {
          markDispatchVar(node.id.name, ancestors);
        } else if (node.id.type === "ObjectPattern") {
          // const { dispatch } = useDispatch()
          for (const prop of node.id.properties) {
            if (prop.type !== "ObjectProperty" || prop.computed) {
              continue;
            }
            if (
              propertyName(prop.key) === "dispatch" &&
              prop.value.type === "Identifier"
            ) {
              markDispatchVar(prop.value.name, ancestors);
            }
          }
        }
      }
    }
    if (node.id.type === "Identifier") {
      if (
        init.type === "MemberExpression" &&
        init.property.type === "Identifier" &&
        init.property.name === "actions" &&
        init.object.type === "Identifier"
      ) {
        scopedMapFor(actionsAliasScopes, ancestors).set(
          node.id.name,
          init.object.name,
        );
      }
      return;
    }
    if (node.id.type === "ObjectPattern") {
      // const { increment } = counterSlice.actions
      if (
        init.type === "MemberExpression" &&
        init.property.type === "Identifier" &&
        init.property.name === "actions" &&
        init.object.type === "Identifier"
      ) {
        const sliceVar = init.object.name;
        const slice = sliceByLocal.get(sliceVar);
        for (const prop of node.id.properties) {
          if (prop.type !== "ObjectProperty" || prop.computed) {
            continue;
          }
          const key = propertyName(prop.key);
          if (key === null || prop.value.type !== "Identifier") {
            continue;
          }
          // Known slice: the key is the reducer name. Imported
          // slice: fall back to the local name (renames then
          // resolve by name in the defining file's defs).
          const reducer = slice ? key : prop.value.name;
          scopedMapFor(destructuredActionsScopes, ancestors).set(
            prop.value.name,
            { sliceVar, reducer },
          );
        }
      }
    }
  });
  registerAssignmentShadows(
    [dispatchScopes, actionsAliasScopes, destructuredActionsScopes],
    ast,
    (rhs) => {
      if (rhs.type !== "CallExpression") {
        return false;
      }
      const c = unwrapExpression(rhs.callee);
      return !!c && c.type === "Identifier" && useDispatchNames.has(c.name);
    },
  );
  // `<slice>.actions.<reducer>(...)` dispatch and `<slice>.reducer`
  // references link writes against the action contract.
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
      return;
    }
    const callee = node.callee;
    const pos = nodePosition(node);
    const from = enclosingEntityName(ancestors);
    // dispatch(<slice>.actions.<reducer>(...)) / store.dispatch(<alias>.<reducer>(...)) / dispatch(<action>(...))
    // Bare `dispatch(...)` only counts when bound from useDispatch();
    // member `x.dispatch(...)` requires a known/imported store receiver.
    const dispatchBound =
      callee.type === "Identifier" &&
      lookupScoped(dispatchScopes, ancestors, callee.name) === true;
    // props.dispatch(...) / this.props.dispatch(...)
    const propsDispatch =
      callee.type === "MemberExpression" &&
      memberKey(callee) === "dispatch" &&
      ((callee.object.type === "Identifier" &&
        callee.object.name === "props") ||
        (callee.object.type === "MemberExpression" &&
          memberKey(callee.object) === "props"));
    const isDispatchCall =
      dispatchBound ||
      propsDispatch ||
      (callee.type === "MemberExpression" &&
        memberKey(callee) === "dispatch" &&
        callee.object.type === "Identifier" &&
        (storeLocals.has(callee.object.name) ||
          importedNames.has(callee.object.name)));
    if (isDispatchCall && node.arguments.length > 0) {
      const arg = unwrapExpression(node.arguments[0] as t.Node);
      if (arg && arg.type === "CallExpression" && arg.callee.type === "MemberExpression") {
        const member = arg.callee;
        const reducerKey = memberKey(member);
        const actionsObj = member.object;
        if (
          reducerKey &&
          actionsObj.type === "MemberExpression" &&
          memberKey(actionsObj) === "actions" &&
          actionsObj.object.type === "Identifier"
        ) {
          const slice = sliceByLocal.get(actionsObj.object.name);
          if (slice) {
            links.push({
              framework: "rtk",
              viaName: actionsObj.object.name,
              subName: reducerKey,
              targetQualifiedName: `${slice.name}/${reducerKey}`,
              direction: "write",
              enclosingName: from,
              line: pos.line,
              column: pos.column,
              key: reducerKey,
              confidence: 0.9,
            });
            return;
          }
          // Slice imported from another file: the scanner resolves
          // viaName/subName against the defining file's defs.
          links.push({
            framework: "rtk",
            viaName: actionsObj.object.name,
            subName: reducerKey,
            direction: "write",
            enclosingName: from,
            line: pos.line,
            column: pos.column,
            key: reducerKey,
            confidence: 0.85,
          });
          return;
        }
        // Same-file actions alias (`const acts = counterSlice.actions`
        // in this file): resolve straight to the slice contract.
        const aliasSliceVar =
          actionsObj.type === "Identifier"
            ? lookupScoped(actionsAliasScopes, ancestors, actionsObj.name)
            : undefined;
        if (reducerKey && aliasSliceVar !== undefined) {
          const slice = sliceByLocal.get(aliasSliceVar);
          links.push({
            framework: "rtk",
            viaName: aliasSliceVar,
            subName: reducerKey,
            ...(slice
              ? { targetQualifiedName: `${slice.name}/${reducerKey}` }
              : {}),
            direction: "write",
            enclosingName: from,
            line: pos.line,
            column: pos.column,
            key: reducerKey,
            confidence: slice ? 0.9 : 0.8,
          });
          return;
        }
        // `<alias>.<reducer>(...)` where alias is an imported slice
        // actions object (`const counterActions = counterSlice.actions`
        // in the defining file). The scanner follows the alias.
        if (
          reducerKey &&
          actionsObj.type === "Identifier"
        ) {
          const slice = sliceByLocal.get(actionsObj.name);
          links.push({
            framework: "rtk",
              viaName: actionsObj.name,
              subName: reducerKey,
              ...(slice
                ? { targetQualifiedName: `${slice.name}/${reducerKey}` }
                : {}),
              direction: "write",
              enclosingName: from,
              line: pos.line,
              column: pos.column,
              key: reducerKey,
              confidence: slice ? 0.9 : 0.8,
          });
          return;
        }
      }
      if (arg && arg.type === "CallExpression" && arg.callee.type === "Identifier") {
        // const { increment } = counterSlice.actions; dispatch(increment())
        const destructured = lookupScoped(
          destructuredActionsScopes,
          ancestors,
          arg.callee.name,
        );
        if (destructured) {
          const slice = sliceByLocal.get(destructured.sliceVar);
          links.push({
            framework: "rtk",
            viaName: destructured.sliceVar,
            subName: destructured.reducer,
            ...(slice
              ? {
                  targetQualifiedName: `${slice.name}/${destructured.reducer}`,
                }
              : {}),
            direction: "write",
            enclosingName: from,
            line: pos.line,
            column: pos.column,
            key: destructured.reducer,
            confidence: slice ? 0.9 : 0.8,
          });
          return;
        }
        // Bare action-creator call: a legacy hand-written creator
        // (redux framework, so it resolves to creator contracts;
        // slice actions arrive via `.actions.`/alias shapes above).
        links.push({
          framework: thunkLocals.has(arg.callee.name) ? "rtk" : "redux",
          viaName: arg.callee.name,
          direction: "write",
          enclosingName: from,
          line: pos.line,
          column: pos.column,
          confidence: 0.85,
        });
        return;
      }
    }
    // useSelector((s) => s.<root>.<field>) — import-gated.
    if (callee.type === "Identifier" && useSelectorNames.has(callee.name)) {
      const callback = node.arguments[0];
      const accesses = selectorAccesses(callback as t.Node | undefined);
      for (const access of accesses) {
        links.push({
          framework: "rtk",
          viaName: "",
          targetQualifiedName: access.rootKey,
          direction: "read",
          enclosingName: from,
          line: pos.line,
          column: pos.column,
          key: access.field || undefined,
          confidence: 0.8,
        });
      }
      return;
    }
    // connect(mapState, mapDispatch)(Component)
    if (callee.type === "Identifier" && connectNames.has(callee.name)) {
      const wrapped = node.arguments.length > 0;
      void wrapped;
      const rawMapState = node.arguments[0] as t.Node | undefined;
      const rawMapDispatch = node.arguments[1] as t.Node | undefined;
      // Legacy containers pass named same-file functions
      // (`connect(mapStateToProps, mapDispatchToProps)`); resolve
      // identifiers to their declarations before reading keys.
      const fns = localFunctions(ast);
      const resolveArg = (arg: t.Node | undefined): t.Node | undefined =>
        arg && arg.type === "Identifier"
          ? (fns.get(arg.name) ?? arg)
          : arg;
      const mapState = resolveArg(rawMapState);
      const mapDispatch = resolveArg(rawMapDispatch);
      const outer = enclosingEntityName(ancestors);
      // The wrapped component is the argument/callee of the outer call;
      // enclosingEntityName gives the defining scope, good enough for
      // attribution when the HOC wraps a declaration in the same file.
      const seenRoots = new Set<string>();
      for (const access of selectorAccesses(mapState)) {
        if (seenRoots.has(access.rootKey)) {
          continue;
        }
        seenRoots.add(access.rootKey);
        links.push({
          framework: "redux",
          viaName: "connect",
          legacyStore: true,
          targetQualifiedName: access.rootKey,
          direction: "read",
          enclosingName: outer,
          line: pos.line,
          column: pos.column,
          confidence: 0.85,
        });
      }
      // Root-key reads only. Per-prop links from mapStateKeys would
      // duplicate every root link (one per returned prop) and attach
      // by prop name, which resolves to the wrong store in
      // multi-store apps; the root key is the resolvable unit.
      for (const creator of mapDispatchCreators(mapDispatch as t.Node | undefined)) {
        links.push({
          framework: "redux",
          viaName: "connect",
          targetQualifiedName: creator,
          direction: "write",
          enclosingName: outer,
          line: pos.line,
          column: pos.column,
          key: creator,
          confidence: 0.8,
        });
      }
    }
  });

  return {
    defs,
    links,
    creatorCandidates: legacy.creatorCandidates,
    literalCounts: legacy.literalCounts,
    hasSignal: legacy.hasSignal,
    wrappers: legacy.wrappers,
  };
}
