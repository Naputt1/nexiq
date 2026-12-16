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
  importedLocalsBySource,
  memberKey,
} from "./extract.js";
import type { RawStoreDef, RawStoreLink } from "./extract.js";

const RTK_SLICE_NAMES = new Set(["createSlice"]);
const RTK_THUNK_NAMES = new Set(["createAsyncThunk"]);
const RTK_STORE_NAMES = new Set(["configureStore"]);
const REDUX_COMBINE_NAMES = new Set(["combineReducers"]);
const REDUX_CONNECT_NAMES = new Set(["connect"]);
const REACT_REDUX_SOURCES = new Set(["react-redux", "react-redux/*"]);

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

/** State keys returned by a `mapStateToProps` function. */
function mapStateKeys(fn: t.Node | undefined | null): string[] {
  const returned = callbackReturn(fn);
  if (returned) {
    return objectKeysOf(returned);
  }
  return [];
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
  if (dispatchParam) {
    walkAst(unwrapped, [], (node) => {
      if (
        node.type === "CallExpression" &&
        node.callee.type === "MemberExpression" &&
        node.callee.object.type === "Identifier" &&
        node.callee.object.name === dispatchParam
      ) {
        const key = memberKey(node.callee);
        if (key) {
          creators.push(key);
        }
      }
    });
  }
  return creators;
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
  sliceNames: Set<string>,
  thunkNames: Set<string>,
  storeNames: Set<string>,
): { defs: RawStoreDef[]; slices: SliceShape[]; stores: RtkStoreShape[] } {
  const defs: RawStoreDef[] = [];
  const slices: SliceShape[] = [];
  const stores: RtkStoreShape[] = [];
  const varSlice = new Map<string, SliceShape>();

  walkAst(ast, [], (node) => {
    if (node.type !== "VariableDeclarator" || !node.init) {
      return;
    }
    const idNode = node.id;
    if (idNode.type !== "Identifier") {
      return;
    }
    const init = unwrapExpression(node.init);
    if (!init || init.type !== "CallExpression") {
      return;
    }
    const callee = init.callee;
    if (callee.type !== "Identifier") {
      return;
    }
    const pos = nodePosition(node);
    if (sliceNames.has(callee.name)) {
      const config = init.arguments[0];
      const configObj = configObject(config);
      const sliceName =
        (configObj ? literalString(objectProperty(configObj, "name")) : null) ??
        idNode.name;
      const shape: SliceShape = {
        localName: idNode.name,
        name: sliceName,
        reducerNames: [
          ...sliceReducerNames(config),
          ...sliceExtraReducerNames(config),
        ],
      };
      slices.push(shape);
      varSlice.set(idNode.name, shape);
      defs.push({
        framework: "rtk",
        kind: "slice",
        localName: idNode.name,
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
          localName: idNode.name,
          subName: reducer,
          qualifiedName: `${sliceName}/${reducer}`,
          confidence: 0.9,
          line: pos.line,
          column: pos.column,
        });
      }
      return;
    }
    if (thunkNames.has(callee.name)) {
      const prefix = literalString(init.arguments[0]) ?? idNode.name;
      defs.push({
        framework: "rtk",
        kind: "action",
        localName: idNode.name,
        qualifiedName: prefix,
        confidence: 0.95,
        line: pos.line,
        column: pos.column,
        lifecycle: ["pending", "fulfilled", "rejected"],
      });
      return;
    }
    if (storeNames.has(callee.name)) {
      const config = init.arguments[0];
      const configObj = configObject(config);
      const reducerArg = configObj ? objectProperty(configObj, "reducer") : undefined;
      const reducerKeyToLocal = new Map<string, string>();
      if (reducerArg) {
        const unwrapped = unwrapExpression(reducerArg);
        if (unwrapped && unwrapped.type === "ObjectExpression") {
          for (const prop of unwrapped.properties) {
            if (prop.type !== "ObjectProperty" || prop.computed) {
              continue;
            }
            const key = propertyName(prop.key);
            const value = unwrapExpression(prop.value);
            if (
              key &&
              value &&
              (value.type === "Identifier" ||
                value.type === "MemberExpression")
            ) {
              if (value.type === "Identifier") {
                reducerKeyToLocal.set(key, value.name);
              }
            }
          }
        }
      }
      const sliceNamesList = Object.fromEntries(reducerKeyToLocal).length
        ? [...reducerKeyToLocal.keys()]
        : objectKeysOf(reducerArg);
      stores.push({
        localName: idNode.name,
        via: idNode.name,
        reducerKeyToLocal,
        sliceNames: sliceNamesList,
      });
      defs.push({
        framework: "rtk",
        kind: "store",
        localName: idNode.name,
        qualifiedName: idNode.name,
        confidence: 0.95,
        line: pos.line,
        column: pos.column,
        slices: sliceNamesList,
      });
    }
  });

  // Slice action objects (`<slice>.actions`) resolve by local name in
  // this file; the scanner binds slice contracts by localName too.
  void varSlice;
  return { defs, slices, stores };
}

function extractLegacyDefs(
  ast: File,
  combineNames: Set<string>,
): { defs: RawStoreDef[]; stores: RtkStoreShape[] } {
  const defs: RawStoreDef[] = [];
  const stores: RtkStoreShape[] = [];
  walkAst(ast, [], (node) => {
    if (node.type !== "VariableDeclarator" || !node.init) {
      return;
    }
    if (node.id.type !== "Identifier") {
      return;
    }
    const init = unwrapExpression(node.init);
    if (!init || init.type !== "CallExpression") {
      return;
    }
    const callee = init.callee;
    if (callee.type !== "Identifier" || !combineNames.has(callee.name)) {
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
    const pos = nodePosition(node);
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
  return { defs, stores };
}

/** Union of canonicalLocals over a set of canonical names. */
function unionLocals(
  bySource: ReturnType<typeof importedLocalsBySource>,
  source: string,
  names: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  for (const name of names) {
    for (const local of canonicalLocals(bySource, source, name)) {
      out.add(local);
    }
  }
  return out;
}

export function extractRtkAndRedux(ast: File): {
  defs: RawStoreDef[];
  links: RawStoreLink[];
} {
  const bySource = importedLocalsBySource(ast);
  const sliceNames = unionLocals(bySource, "@reduxjs/toolkit", RTK_SLICE_NAMES);
  const thunkNames = unionLocals(bySource, "@reduxjs/toolkit", RTK_THUNK_NAMES);
  const storeNames = unionLocals(bySource, "@reduxjs/toolkit", RTK_STORE_NAMES);
  const combineNames = unionLocals(bySource, "redux", REDUX_COMBINE_NAMES);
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

  const rtk = extractRtkDefs(ast, sliceNames, thunkNames, storeNames);
  const legacy = extractLegacyDefs(ast, combineNames);
  const defs: RawStoreDef[] = [...rtk.defs, ...legacy.defs];
  const links: RawStoreLink[] = [];

  const sliceByLocal = new Map(rtk.slices.map((s) => [s.localName, s] as const));
  // `<slice>.actions.<reducer>(...)` dispatch and `<slice>.reducer`
  // references link writes against the action contract.
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const callee = node.callee;
    const pos = nodePosition(node);
    const from = enclosingEntityName(ancestors);
    // dispatch(<slice>.actions.<reducer>(...)) / store.dispatch(<alias>.<reducer>(...)) / dispatch(<action>(...))
    const isDispatchCall =
      (callee.type === "Identifier" && callee.name === "dispatch") ||
      (callee.type === "MemberExpression" && memberKey(callee) === "dispatch");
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
        links.push({
          framework: "rtk",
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
    // useSelector((s) => s.<root>.<field>)
    if (callee.type === "Identifier" && callee.name === "useSelector") {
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
      for (const key of mapStateKeys(mapState)) {
        links.push({
          framework: "redux",
          viaName: "connect",
          legacyStore: true,
          direction: "read",
          enclosingName: outer,
          line: pos.line,
          column: pos.column,
          key,
          confidence: 0.85,
        });
      }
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

  return { defs, links };
}
