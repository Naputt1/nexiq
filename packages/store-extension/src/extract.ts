import * as t from "@babel/types";
import {
  enclosingEntityName,
  nodePosition,
  propertyName,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";

/**
 * Raw extraction results before cross-file resolution. The scanner
 * resolves `viaName` (a local or imported name in the link's file) to
 * the defining file's contract; `targetQualifiedName` links skip name
 * resolution and match a contract by qualified name directly.
 */
export interface RawStoreDef {
  framework: string;
  kind: string;
  /** Local name in the defining file that links reference. */
  localName: string;
  /** Reducer/action name under `localName` (RTK slice actions). */
  subName?: string;
  /** Canonical name after `store::<framework>::`. */
  qualifiedName: string;
  confidence: number;
  line: number;
  column: number;
  stateKeys?: string[];
  slices?: string[];
  reducers?: string[];
  lifecycle?: string[];
  derived?: boolean;
  /** Function-valued keys (Zustand actions) usable as write targets. */
  actionKeys?: string[];
}

export interface RawStoreLink {
  framework: string;
  /** Local/imported name the call site references (empty for store-level links). */
  viaName: string;
  /** Action name under `viaName` (RTK `slice.actions.<subName>`). */
  subName?: string;
  /** Match a contract by qualified name instead of by local name. */
  targetQualifiedName?: string;
  /** Legacy-Redux whole-store link (resolved to the project's store). */
  legacyStore?: boolean;
  direction: "read" | "write";
  key?: string;
  line: number;
  column: number;
  enclosingName: string | null;
  confidence: number;
}

export interface RawStoreExtraction {
  defs: RawStoreDef[];
  links: RawStoreLink[];
}

/** Imported-name -> local-name map for one module source. */
export type ImportedLocals = Map<string, string>;

export function importedLocalsBySource(
  ast: t.File,
): Map<string, ImportedLocals> {
  const bySource = new Map<string, Map<string, string>>();
  walkAst(ast, [], (node) => {
    if (node.type !== "ImportDeclaration") {
      return;
    }
    let locals = bySource.get(node.source.value);
    if (!locals) {
      locals = new Map<string, string>();
      bySource.set(node.source.value, locals);
    }
    for (const specifier of node.specifiers) {
      if (specifier.type === "ImportSpecifier") {
        const imported =
          specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : specifier.imported.type === "StringLiteral"
              ? specifier.imported.value
              : null;
        if (imported !== null) {
          locals.set(specifier.local.name, imported);
        }
      } else if (specifier.type === "ImportDefaultSpecifier") {
        locals.set(specifier.local.name, "default");
      }
    }
  });
  return bySource;
}

/** Local names imported from `source` under the canonical `name`. */
export function canonicalLocals(
  bySource: Map<string, ImportedLocals>,
  source: string,
  name: string,
): Set<string> {
  const out = new Set<string>();
  const locals = bySource.get(source);
  if (!locals) {
    return out;
  }
  for (const [local, imported] of locals) {
    if (imported === name) {
      out.add(local);
    }
  }
  return out;
}

/** Property key of a member expression (`obj.key`, `obj["key"]`), else null. */
export function memberKey(node: t.Node): string | null {
  if (!t.isMemberExpression(node)) {
    return null;
  }
  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }
  if (t.isStringLiteral(node.property)) {
    return node.property.value;
  }
  return null;
}

export interface ObjectKeySets {
  all: string[];
  functions: string[];
}

/** Keys of an object literal, split into function-valued and other keys. */
export function objectKeySets(node: t.Node | null): ObjectKeySets {
  const out: ObjectKeySets = { all: [], functions: [] };
  if (!node || !t.isObjectExpression(node)) {
    return out;
  }
  for (const property of node.properties) {
    if (!t.isObjectProperty(property) || property.computed) {
      continue;
    }
    const key = propertyName(property.key);
    if (key === null) {
      continue;
    }
    out.all.push(key);
    if (
      t.isArrowFunctionExpression(property.value) ||
      t.isFunctionExpression(property.value)
    ) {
      out.functions.push(key);
    }
  }
  return out;
}

/**
 * Distinct `param.key` member keys accessed inside an expression or
 * function body (used for selector/setState attribution).
 */
export function memberKeysOfParam(
  root: t.Node,
  paramName: string,
): string[] {
  const keys = new Set<string>();
  walkAst(root, [], (node) => {
    if (
      t.isMemberExpression(node) &&
      t.isIdentifier(node.object) &&
      node.object.name === paramName
    ) {
      const key = memberKey(node);
      if (key !== null) {
        keys.add(key);
      }
    }
  });
  return [...keys];
}

/** Object literal a state-initializer function returns, if any. */
export function initializerObject(node: t.Node | null): t.Node | null {
  if (!node) {
    return null;
  }
  if (t.isObjectExpression(node)) {
    return node;
  }
  if (!t.isFunction(node)) {
    return null;
  }
  if (!t.isBlockStatement(node.body)) {
    return t.isObjectExpression(node.body) ? node.body : null;
  }
  for (const statement of node.body.body) {
    if (t.isReturnStatement(statement) && statement.argument) {
      const arg = unwrapExpression(statement.argument);
      return t.isObjectExpression(arg) ? arg : null;
    }
  }
  return null;
}

/** In-file name -> function declaration / variable initializer node. */
export function collectNamedInits(
  ast: t.File,
): Map<string, t.Node> {
  const map = new Map<string, t.Node>();
  walkAst(ast, [], (node) => {
    if (t.isFunctionDeclaration(node) && node.id) {
      map.set(node.id.name, node);
    }
    if (
      t.isVariableDeclarator(node) &&
      t.isIdentifier(node.id) &&
      node.init
    ) {
      map.set(node.id.name, node.init);
    }
  });
  return map;
}

/**
 * Object literals a state initializer can produce: direct objects,
 * every returned object of an initializer function (conditional
 * returns union), and objects reached through in-file named
 * initializers / factories (`create(sliceFn)`, `create(makeSlice())`).
 */
export function resolveObjectNodes(
  node: t.Node | null,
  named: ReadonlyMap<string, t.Node>,
  depth: number,
  seen: Set<string>,
): t.Node[] {
  if (!node || depth > 5) {
    return [];
  }
  const unwrapped = unwrapExpression(node) ?? node;
  if (t.isObjectExpression(unwrapped)) {
    return [unwrapped];
  }
  if (t.isFunction(unwrapped)) {
    const out: t.Node[] = [];
    if (!t.isBlockStatement(unwrapped.body)) {
      out.push(
        ...resolveObjectNodes(unwrapped.body, named, depth + 1, seen),
      );
    } else {
      for (const statement of unwrapped.body.body) {
        if (t.isReturnStatement(statement) && statement.argument) {
          out.push(
            ...resolveObjectNodes(
              statement.argument,
              named,
              depth + 1,
              seen,
            ),
          );
        }
      }
    }
    return out;
  }
  if (t.isIdentifier(unwrapped)) {
    if (seen.has(unwrapped.name)) {
      return [];
    }
    seen.add(unwrapped.name);
    const target = named.get(unwrapped.name);
    return target ? resolveObjectNodes(target, named, depth + 1, seen) : [];
  }
  if (t.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.callee);
    if (t.isIdentifier(callee) && !seen.has(callee.name)) {
      seen.add(callee.name);
      const target = named.get(callee.name);
      if (target) {
        return resolveObjectNodes(target, named, depth + 1, seen);
      }
    }
    const arg = unwrapped.arguments[0];
    return arg ? resolveObjectNodes(arg, named, depth + 1, seen) : [];
  }
  return [];
}

/** Key sets across object nodes, expanding spreads through named inits. */
export function expandedObjectKeySets(
  nodes: readonly t.Node[],
  named: ReadonlyMap<string, t.Node>,
): ObjectKeySets {
  const all = new Set<string>();
  const functions = new Set<string>();
  const visit = (
    obj: t.Node,
    seen: Set<string>,
    depth: number,
  ): void => {
    if (depth > 5 || !t.isObjectExpression(obj)) {
      return;
    }
    for (const property of obj.properties) {
      if (t.isSpreadElement(property)) {
        for (const target of resolveObjectNodes(
          property.argument,
          named,
          0,
          new Set(seen),
        )) {
          visit(target, seen, depth + 1);
        }
        continue;
      }
      if (!t.isObjectProperty(property) || property.computed) {
        continue;
      }
      const key = propertyName(property.key);
      if (key === null) {
        continue;
      }
      all.add(key);
      if (
        t.isArrowFunctionExpression(property.value) ||
        t.isFunctionExpression(property.value)
      ) {
        functions.add(key);
      }
    }
  };
  for (const node of nodes) {
    visit(node, new Set(), 0);
  }
  return { all: [...all], functions: [...functions] };
}

function isCreateCall(
  node: t.Node | null,
  createNames: ReadonlySet<string>,
): boolean {
  if (!node || !t.isCallExpression(node)) {
    return false;
  }
  const callee = unwrapExpression(node.callee);
  return t.isIdentifier(callee) && createNames.has(callee.name);
}

/**
 * The initializer argument of a Zustand `create(...)` call, unwrapping
 * the curried `create<T>()(...)` form and middleware wrappers such as
 * `create(devtools((set) => ({...})))`.
 */
export function zustandInitializer(
  expr: t.Node,
  createNames: ReadonlySet<string>,
): t.Node | null {
  let cur: t.Node = unwrapExpression(expr) ?? expr;
  // Generic unwraps (middleware like `devtools(...)`) are only taken
  // once a real `create` call has been seen; otherwise any call with a
  // function/object first argument (createSlice, configureStore, a
  // store-hook selector call) would mint a phantom Zustand def.
  let seenCreate = false;
  while (t.isCallExpression(cur)) {
    const callee = unwrapExpression(cur.callee);
    if (t.isCallExpression(callee)) {
      if (isCreateCall(callee, createNames)) {
        seenCreate = true;
        const arg = cur.arguments[0];
        if (!arg) return null;
        cur = unwrapExpression(arg) ?? arg;
        if (t.isFunction(cur) || t.isObjectExpression(cur)) return cur;
        continue;
      }
      if (!seenCreate) return null;
      cur = callee;
      continue;
    }
    if (t.isIdentifier(callee) && createNames.has(callee.name)) {
      seenCreate = true;
      const arg = cur.arguments[0];
      if (!arg) return null;
      cur = unwrapExpression(arg) ?? arg;
      if (t.isFunction(cur) || t.isObjectExpression(cur)) return cur;
      continue;
    }
    if (!seenCreate) return null;
    const arg = cur.arguments[0];
    if (!arg) return null;
    cur = unwrapExpression(arg) ?? arg;
    if (t.isFunction(cur) || t.isObjectExpression(cur)) return cur;
  }
  // Reached only when the loop never ran (init is directly a
  // function/object) or unwrap ended elsewhere: without a seen
  // `create` call this is a component/handler const, not a store.
  // An identifier is allowed: `create(sliceInitializer)` refers to a
  // named initializer resolved by the caller.
  return seenCreate &&
    (t.isFunction(cur) || t.isObjectExpression(cur) || t.isIdentifier(cur))
    ? cur
    : null;
}

// ---------------------------------------------------------------------------
// Zustand
// ---------------------------------------------------------------------------

const ZUSTAND_CREATE_SOURCES = ["zustand", "zustand/vanilla"] as const;

interface ZustandStoreShape {
  localName: string;
  stateKeys: string[];
  actionKeys: string[];
  /** False for imported stores whose action keys live in another file. */
  actionsKnown: boolean;
}

function extractZustandDefs(
  ast: t.File,
  createNames: ReadonlySet<string>,
): { defs: RawStoreDef[]; stores: Map<string, ZustandStoreShape> } {
  const defs: RawStoreDef[] = [];
  const stores = new Map<string, ZustandStoreShape>();
  const namedInits = collectNamedInits(ast);
  walkAst(ast, [], (node) => {
    if (
      node.type !== "VariableDeclarator" ||
      !t.isIdentifier(node.id) ||
      !node.init
    ) {
      return;
    }
    const init = zustandInitializer(node.init, createNames);
    if (init === null) {
      return;
    }
    const objects = resolveObjectNodes(init, namedInits, 0, new Set());
    const keys = expandedObjectKeySets(objects, namedInits);
    const localName = node.id.name;
    const pos = nodePosition(node.id);
    defs.push({
      framework: "zustand",
      kind: "store",
      localName,
      qualifiedName: localName,
      confidence: 0.9,
      line: pos.line,
      column: pos.column,
      stateKeys: keys.all,
      actionKeys: keys.functions,
    });
    stores.set(localName, {
      localName,
      stateKeys: keys.all,
      actionKeys: keys.functions,
      actionsKnown: true,
    });
  });
  return { defs, stores };
}

function extractZustandLinks(
  ast: t.File,
  stores: Map<string, ZustandStoreShape>,
): RawStoreLink[] {
  const links: RawStoreLink[] = [];
  if (stores.size === 0) {
    return links;
  }
  // Local variable -> { storeLocal, key } for action references bound
  // by destructuring or selector-member assignment.
  const actionVars = new Map<string, { storeLocal: string; key: string }>();

  // Binding pre-pass: action bindings are collected file-wide before
  // any link is emitted, so a call site textually before its binding
  // still resolves (previously walk-order dependent). `calledBindings`
  // records every identifier invoked as a function, letting the emit
  // walk suppress a read for a destructured action that is only ever
  // called (its write is emitted at the call site).
  const calledBindings = new Set<string>();
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const calleePre = unwrapExpression(node.callee);
    if (t.isIdentifier(calleePre)) {
      calledBindings.add(calleePre.name);
    }
    const parentPre = ancestors[ancestors.length - 1];
    let storeLocal: string | null = null;
    if (
      node.arguments.length === 0 &&
      t.isIdentifier(calleePre) &&
      stores.has(calleePre.name)
    ) {
      storeLocal = calleePre.name;
    } else if (
      node.arguments.length === 0 &&
      t.isMemberExpression(calleePre) &&
      t.isIdentifier(calleePre.object) &&
      stores.has(calleePre.object.name) &&
      memberKey(calleePre) === "getState"
    ) {
      storeLocal = calleePre.object.name;
    }
    if (storeLocal !== null) {
      const shape = stores.get(storeLocal)!;
      if (
        parentPre &&
        parentPre.type === "VariableDeclarator" &&
        t.isObjectPattern(parentPre.id)
      ) {
        for (const property of parentPre.id.properties) {
          if (!t.isObjectProperty(property)) {
            continue;
          }
          const key = propertyName(property.key);
          if (key === null || !t.isIdentifier(property.value)) {
            continue;
          }
          if (shape.actionKeys.includes(key) || !shape.actionsKnown) {
            actionVars.set(property.value.name, { storeLocal, key });
          }
        }
      }
      return;
    }
    // const inc = useStore(s => s.inc)
    if (
      node.arguments.length > 0 &&
      t.isIdentifier(calleePre) &&
      stores.has(calleePre.name) &&
      parentPre &&
      parentPre.type === "VariableDeclarator" &&
      t.isIdentifier(parentPre.id)
    ) {
      const shape = stores.get(calleePre.name)!;
      const fn = unwrapExpression(node.arguments[0] as t.Node);
      if (
        fn &&
        t.isFunction(fn) &&
        t.isIdentifier(fn.params[0]) &&
        fn.body.type !== "BlockStatement"
      ) {
        const body = unwrapExpression(fn.body);
        if (
          body &&
          t.isMemberExpression(body) &&
          t.isIdentifier(body.object) &&
          body.object.name === fn.params[0].name
        ) {
          const key = memberKey(body);
          if (
            key !== null &&
            (!shape.actionsKnown || shape.actionKeys.includes(key))
          ) {
            actionVars.set(parentPre.id.name, {
              storeLocal: calleePre.name,
              key,
            });
          }
        }
      }
    }
  });

  const push = (
    link: Omit<RawStoreLink, "framework" | "confidence"> & {
      confidence?: number;
    },
  ): void => {
    links.push({ framework: "zustand", confidence: 0.85, ...link });
  };

  const linkFromSelector = (
    selector: t.Node,
    storeLocal: string,
    enclosingName: string | null,
    pos: { line: number; column: number },
  ): void => {
    const fn = unwrapExpression(selector);
    if (!t.isFunction(fn)) {
      push({
        viaName: storeLocal,
        direction: "read",
        line: pos.line,
        column: pos.column,
        enclosingName,
        confidence: 0.7,
      });
      return;
    }
    const param = fn.params[0];
    if (!t.isIdentifier(param)) {
      push({
        viaName: storeLocal,
        direction: "read",
        line: pos.line,
        column: pos.column,
        enclosingName,
        confidence: 0.7,
      });
      return;
    }
    const body = unwrapExpression(fn.body);
    if (body && t.isMemberExpression(body) && t.isIdentifier(body.object) && body.object.name === param.name) {
      const key = memberKey(body);
      if (key !== null) {
        push({
          viaName: storeLocal,
          direction: "read",
          key,
          line: pos.line,
          column: pos.column,
          enclosingName,
        });
      }
      return;
    }
    if (body && t.isObjectExpression(body)) {
      for (const key of objectKeySets(body).all) {
        push({
          viaName: storeLocal,
          direction: "read",
          key,
          line: pos.line,
          column: pos.column,
          enclosingName,
          confidence: 0.8,
        });
      }
      return;
    }
    for (const key of memberKeysOfParam(fn, param.name)) {
      push({
        viaName: storeLocal,
        direction: "read",
        key,
        line: pos.line,
        column: pos.column,
        enclosingName,
        confidence: 0.8,
      });
    }
  };

  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const parent = ancestors[ancestors.length - 1];
    const enclosingName = enclosingEntityName(ancestors);
    const pos = nodePosition(node);

    // Bound action reference invoked directly.
    if (t.isIdentifier(node.callee) && actionVars.has(node.callee.name)) {
      const bound = actionVars.get(node.callee.name)!;
      push({
        viaName: bound.storeLocal,
        direction: "write",
        key: bound.key,
        line: pos.line,
        column: pos.column,
        enclosingName,
        confidence: 0.9,
      });
      return;
    }

    const callee = unwrapExpression(node.callee);

    // useStore(...) / useStore.getState() / useStore.setState(...)
    if (t.isIdentifier(callee) && stores.has(callee.name)) {
      const storeLocal = callee.name;
      const shape = stores.get(storeLocal)!;
      if (node.arguments.length === 0) {
        registerDestructuredReads(node, parent, shape, calledBindings, push, enclosingName, pos);
        return;
      }
      const first = node.arguments[0];
      if (!first) return;
      linkFromSelector(first, storeLocal, enclosingName, pos);
      return;
    }

    if (
      t.isMemberExpression(callee) &&
      t.isIdentifier(callee.object) &&
      stores.has(callee.object.name)
    ) {
      const storeLocal = callee.object.name;
      const shape = stores.get(storeLocal)!;
      const method = memberKey(callee);
      if (method === "getState") {
        if (
          parent &&
          parent.type === "MemberExpression" &&
          memberKey(parent) !== null
        ) {
          push({
            viaName: storeLocal,
            direction: "read",
            key: memberKey(parent) ?? undefined,
            line: pos.line,
            column: pos.column,
            enclosingName,
          });
          return;
        }
        registerDestructuredReads(node, parent, shape, calledBindings, push, enclosingName, pos);
        return;
      }
      if (method === "setState") {
        const arg = node.arguments[0];
        const unwrapped = arg ? unwrapExpression(arg) : null;
        if (unwrapped && t.isObjectExpression(unwrapped)) {
          for (const key of objectKeySets(unwrapped).all) {
            push({
              viaName: storeLocal,
              direction: "write",
              key,
              line: pos.line,
              column: pos.column,
              enclosingName,
            });
          }
          return;
        }
        if (unwrapped && t.isFunction(unwrapped) && t.isIdentifier(unwrapped.params[0])) {
          for (const key of memberKeysOfParam(unwrapped, unwrapped.params[0].name)) {
            push({
              viaName: storeLocal,
              direction: "write",
              key,
              line: pos.line,
              column: pos.column,
              enclosingName,
              confidence: 0.8,
            });
          }
          return;
        }
        push({
          viaName: storeLocal,
          direction: "write",
          line: pos.line,
          column: pos.column,
          enclosingName,
          confidence: 0.7,
        });
      }
    }
  });
  return links;
}

function registerDestructuredReads(
  callNode: t.CallExpression,
  parent: t.Node | undefined,
  shape: ZustandStoreShape,
  calledBindings: ReadonlySet<string>,
  push: (
    link: Omit<RawStoreLink, "framework" | "confidence"> & {
      confidence?: number;
    },
  ) => void,
  enclosingName: string | null,
  pos: { line: number; column: number },
): void {
  if (
    parent &&
    parent.type === "VariableDeclarator" &&
    t.isObjectPattern(parent.id)
  ) {
    for (const property of parent.id.properties) {
      if (!t.isObjectProperty(property)) {
        continue;
      }
      const key = propertyName(property.key);
      if (key === null) {
        continue;
      }
      // A destructured action invoked somewhere in the file is a
      // write (emitted at the call site via the binding pre-pass),
      // not also a read here.
      if (
        t.isIdentifier(property.value) &&
        calledBindings.has(property.value.name) &&
        (shape.actionKeys.includes(key) || !shape.actionsKnown)
      ) {
        continue;
      }
      push({
        viaName: shape.localName,
        direction: "read",
        key,
        line: pos.line,
        column: pos.column,
        enclosingName,
      });
    }
    return;
  }
  void callNode;
  push({
    viaName: shape.localName,
    direction: "read",
    line: pos.line,
    column: pos.column,
    enclosingName,
  });
}

export function extractZustand(ast: t.File): RawStoreExtraction {
  const bySource = importedLocalsBySource(ast);
  const createNames = new Set<string>();
  for (const source of ZUSTAND_CREATE_SOURCES) {
    for (const name of canonicalLocals(bySource, source, "create")) {
      createNames.add(name);
    }
    for (const name of canonicalLocals(bySource, source, "createStore")) {
      createNames.add(name);
    }
  }
  // No local create() means every store here is imported; links still
  // resolve through the scanner's import bindings.
  const { defs, stores } = extractZustandDefs(ast, createNames);
  // Imported stores defined elsewhere: register their hook locals with
  // unknown shape so call sites emit links the scanner resolves through
  // import bindings to the defining file's contract.
  for (const [source, locals] of bySource) {
    // Only zustand / barrel-relative imports can be stores defined
    // elsewhere; any other import (react-redux hooks, utilities)
    // must not register as a candidate store.
    if (!source.includes("zustand") && !source.startsWith(".")) {
      continue;
    }
    for (const local of locals.keys()) {
      if (!createNames.has(local) && !stores.has(local)) {
        stores.set(local, {
          localName: local,
          stateKeys: [],
          actionKeys: [],
          actionsKnown: false,
        });
      }
    }
  }
  const links = extractZustandLinks(ast, stores);
  return { defs, links };
}

// ---------------------------------------------------------------------------
// Jotai
// ---------------------------------------------------------------------------

export function extractJotai(ast: t.File): RawStoreExtraction {
  const bySource = importedLocalsBySource(ast);
  const atomNames = canonicalLocals(bySource, "jotai", "atom");
  const familyNames = canonicalLocals(bySource, "jotai", "atomFamily");
  const namespaceLocals = new Set<string>();
  walkAst(ast, [], (node) => {
    if (
      node.type === "ImportDeclaration" &&
      node.source.value.includes("jotai")
    ) {
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          namespaceLocals.add(specifier.local.name);
        }
      }
    }
  });
  const defs: RawStoreDef[] = [];
  const atomLocals = new Set<string>();
  if (
    atomNames.size > 0 ||
    familyNames.size > 0 ||
    namespaceLocals.size > 0
  ) {
    walkAst(ast, [], (node) => {
      if (
        node.type !== "VariableDeclarator" ||
        !t.isIdentifier(node.id) ||
        !node.init ||
        node.init.type !== "CallExpression"
      ) {
        return;
      }
      const callee = unwrapExpression(node.init.callee);
      let canonical: string | null = null;
      if (t.isIdentifier(callee)) {
        if (atomNames.has(callee.name)) {
          canonical = "atom";
        } else if (familyNames.has(callee.name)) {
          canonical = "atomFamily";
        }
      } else if (
        t.isMemberExpression(callee) &&
        t.isIdentifier(callee.object) &&
        namespaceLocals.has(callee.object.name) &&
        t.isIdentifier(callee.property) &&
        (callee.property.name === "atom" ||
          callee.property.name === "atomFamily")
      ) {
        canonical = callee.property.name;
      }
      if (canonical === null) {
        return;
      }
      const firstArg = node.init.arguments[0]
        ? unwrapExpression(node.init.arguments[0])
        : null;
      const derived =
        canonical === "atom" &&
        firstArg !== null &&
        t.isFunction(firstArg) &&
        node.init.arguments.length === 1;
      const pos = nodePosition(node.id);
      defs.push({
        framework: "jotai",
        kind: "atom",
        localName: node.id.name,
        qualifiedName: node.id.name,
        confidence: 0.9,
        line: pos.line,
        column: pos.column,
        derived,
      });
      atomLocals.add(node.id.name);
    });
  }

  const useAtomValueNames = canonicalLocals(bySource, "jotai", "useAtomValue");
  const useAtomNames = canonicalLocals(bySource, "jotai", "useAtom");
  const useSetAtomNames = canonicalLocals(bySource, "jotai", "useSetAtom");
  const links: RawStoreLink[] = [];
  if (
    useAtomValueNames.size === 0 &&
    useAtomNames.size === 0 &&
    useSetAtomNames.size === 0
  ) {
    return { defs, links };
  }
  const setterVars = new Map<string, string>();

  // Canonical hook name for a call: local alias binding, or a
  // `jotai.useAtom(...)` namespace member call.
  const hookOf = (callee: t.Node | null | undefined): string | null => {
    if (!callee) {
      return null;
    }
    if (t.isIdentifier(callee)) {
      if (useAtomValueNames.has(callee.name)) {
        return "useAtomValue";
      }
      if (useAtomNames.has(callee.name)) {
        return "useAtom";
      }
      if (useSetAtomNames.has(callee.name)) {
        return "useSetAtom";
      }
      return null;
    }
    if (
      t.isMemberExpression(callee) &&
      t.isIdentifier(callee.object) &&
      namespaceLocals.has(callee.object.name) &&
      t.isIdentifier(callee.property)
    ) {
      const name = callee.property.name;
      return name === "useAtomValue" ||
        name === "useAtom" ||
        name === "useSetAtom"
        ? name
        : null;
    }
    return null;
  };

  // Binding pre-pass: setter bindings collected file-wide first, so
  // a setter invoked textually before its binding still resolves.
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const hook = hookOf(unwrapExpression(node.callee));
    if (hook === null) {
      return;
    }
    const parent = ancestors[ancestors.length - 1];
    if (!parent || parent.type !== "VariableDeclarator") {
      return;
    }
    const arg = node.arguments[0]
      ? unwrapExpression(node.arguments[0])
      : null;
    if (!arg || !t.isIdentifier(arg)) {
      return;
    }
    if (hook === "useSetAtom" && t.isIdentifier(parent.id)) {
      setterVars.set(parent.id.name, arg.name);
    }
    if (hook === "useAtom" && t.isArrayPattern(parent.id)) {
      const second = parent.id.elements[1];
      if (second && t.isIdentifier(second)) {
        setterVars.set(second.name, arg.name);
      }
    }
  });

  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const callee = unwrapExpression(node.callee);
    const enclosingName = enclosingEntityName(ancestors);
    const pos = nodePosition(node);
    const firstArgIdent = node.arguments[0]
      ? unwrapExpression(node.arguments[0])
      : null;
    const atomLocal =
      firstArgIdent && t.isIdentifier(firstArgIdent)
        ? firstArgIdent.name
        : null;
    const hook = hookOf(callee);

    if (hook === "useAtomValue" && atomLocal !== null) {
      links.push({
        framework: "jotai",
        viaName: atomLocal,
        direction: "read",
        line: pos.line,
        column: pos.column,
        enclosingName,
        confidence: 0.9,
      });
      return;
    }
    if (hook === "useSetAtom") {
      // Obtaining the setter is not itself a write; the write is the
      // setter invocation, emitted via setterVars below.
      return;
    }
    if (hook === "useAtom" && atomLocal !== null) {
      links.push({
        framework: "jotai",
        viaName: atomLocal,
        direction: "read",
        line: pos.line,
        column: pos.column,
        enclosingName,
        confidence: 0.9,
      });
      return;
    }
    if (t.isIdentifier(callee) && setterVars.has(callee.name)) {
      links.push({
        framework: "jotai",
        viaName: setterVars.get(callee.name)!,
        direction: "write",
        line: pos.line,
        column: pos.column,
        enclosingName,
        confidence: 0.9,
      });
    }
  });
  void atomLocals;
  return { defs, links };
}

/** Combined Zustand + Jotai extraction for one parsed file. */
export function extractZustandAndJotai(ast: t.File): RawStoreExtraction {
  const zustand = extractZustand(ast);
  const jotai = extractJotai(ast);
  return {
    defs: [...zustand.defs, ...jotai.defs],
    links: [...zustand.links, ...jotai.links],
  };
}
