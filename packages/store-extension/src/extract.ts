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
  /** Legacy reducer-map export (`export default { views, … }`):
   *  a root-map candidate a wrapper factory may consume. */
  reducersMap?: boolean;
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
/**
 * In-file name -> declarator inits / function declarations. Lists
 * (not last-wins): same-named initializers in different scopes union
 * their keys instead of silently overwriting each other.
 */
export function collectNamedInits(
  ast: t.File,
): Map<string, t.Node[]> {
  const map = new Map<string, t.Node[]>();
  const add = (name: string, node: t.Node): void => {
    const bucket = map.get(name) ?? [];
    bucket.push(node);
    map.set(name, bucket);
  };
  walkAst(ast, [], (node) => {
    if (t.isFunctionDeclaration(node) && node.id) {
      add(node.id.name, node);
    }
    if (
      t.isVariableDeclarator(node) &&
      t.isIdentifier(node.id) &&
      node.init
    ) {
      add(node.id.name, node.init);
    }
  });
  return map;
}

/** Nearest enclosing scope node: function, block, or the file. */
export function scopeNodeOf(ancestors: readonly t.Node[]): t.Node {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i] as t.Node;
    if (t.isFunction(node) || t.isBlockStatement(node) || i === 0) {
      return node;
    }
  }
  return ancestors[0] as t.Node;
}

/**
 * Innermost-scope-first lookup in scoped binding tables. A `null`
 * entry is a shadow sentinel: the name is bound in that scope to
 * something that is not a store binding, so the walk stops instead
 * of falling through to an outer scope's store binding.
 */
export function lookupScoped<V>(
  scopes: ReadonlyMap<t.Node, ReadonlyMap<string, V | null>>,
  ancestors: readonly t.Node[],
  name: string,
): V | undefined {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i] as t.Node;
    if (t.isFunction(node) || t.isBlockStatement(node) || i === 0) {
      const scopeMap = scopes.get(node);
      if (scopeMap && scopeMap.has(name)) {
        return scopeMap.get(name) ?? undefined;
      }
    }
  }
  return undefined;
}

/** The binding map for the scope enclosing a site at `ancestors`. */
export function scopedMapFor<V>(
  scopes: Map<t.Node, Map<string, V | null>>,
  ancestors: readonly t.Node[],
): Map<string, V | null> {
  const scope = scopeNodeOf(ancestors);
  let map = scopes.get(scope);
  if (!map) {
    map = new Map<string, V | null>();
    scopes.set(scope, map);
  }
  return map;
}

/** All binding names a pattern introduces. */
function patternNames(pattern: t.Node): string[] {
  if (t.isIdentifier(pattern)) {
    return [pattern.name];
  }
  if (t.isObjectPattern(pattern)) {
    const names: string[] = [];
    for (const property of pattern.properties) {
      if (t.isRestElement(property)) {
        names.push(...patternNames(property.argument));
      } else if (t.isObjectProperty(property)) {
        names.push(...patternNames(property.value));
      }
    }
    return names;
  }
  if (t.isArrayPattern(pattern)) {
    const names: string[] = [];
    for (const element of pattern.elements) {
      if (element) {
        names.push(...patternNames(element));
      }
    }
    return names;
  }
  if (t.isRestElement(pattern)) {
    return patternNames(pattern.argument);
  }
  if (t.isAssignmentPattern(pattern)) {
    return patternNames(pattern.left);
  }
  return [];
}

/**
 * Register a binding from an assignment-form site: innermost scope
 * plus the owning scope when the name is already bound further out
 * (assignment mutates the outer binding, so post-assignment calls
 * outside the assigning function must see the new value).
 */
export function setScopedBinding<V>(
  scopes: Map<t.Node, Map<string, V | null>>,
  ancestors: readonly t.Node[],
  name: string,
  value: V,
): void {
  const owner = owningScopeNode(scopes, ancestors, name);
  scopedMapFor(scopes, ancestors).set(name, value);
  if (owner) {
    let ownerMap = scopes.get(owner);
    if (!ownerMap) {
      ownerMap = new Map<string, V | null>();
      scopes.set(owner, ownerMap);
    }
    ownerMap.set(name, value);
  }
}

/** True when the innermost scope binding `name` is a shadow sentinel. */
export function hasShadowEntry<V>(
  scopes: ReadonlyMap<t.Node, ReadonlyMap<string, V | null>>,
  ancestors: readonly t.Node[],
  name: string,
): boolean {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i] as t.Node;
    if (t.isFunction(node) || t.isBlockStatement(node) || i === 0) {
      const scopeMap = scopes.get(node);
      if (scopeMap && scopeMap.has(name)) {
        return scopeMap.get(name) === null;
      }
    }
  }
  return false;
}

/** Innermost scope node whose map binds `name`, if any. */
export function owningScopeNode<V>(
  scopes: ReadonlyMap<t.Node, ReadonlyMap<string, V | null>>,
  ancestors: readonly t.Node[],
  name: string,
): t.Node | undefined {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i] as t.Node;
    if (t.isFunction(node) || t.isBlockStatement(node) || i === 0) {
      const scopeMap = scopes.get(node);
      if (scopeMap && scopeMap.has(name)) {
        return node;
      }
    }
  }
  return undefined;
}

type ShadowTable = Map<t.Node, Map<string, unknown>>;

/**
 * Register shadow sentinels (`null`) for every ordinary binding —
 * function params, declarators, function declarations — so a
 * same-named local/parameter stops scoped lookup instead of
 * falling through to an outer store binding. Must run BEFORE the
 * binding pre-pass, which overwrites sentinels with real bindings
 * (legal code binds a name once per scope).
 */
/** Nearest enclosing function node (or file) — the `var` binding scope. */
export function functionScopeOf(ancestors: readonly t.Node[]): t.Node {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i] as t.Node;
    if (t.isFunction(node) || i === 0) {
      return node;
    }
  }
  return ancestors[0] as t.Node;
}

export function registerShadowBindings(
  tables: readonly ShadowTable[],
  ast: t.File,
): void {
  const mark = (scope: t.Node, name: string): void => {
    for (const table of tables) {
      let scopeMap = table.get(scope);
      if (!scopeMap) {
        scopeMap = new Map<string, unknown>();
        table.set(scope, scopeMap);
      }
      if (!scopeMap.has(name)) {
        scopeMap.set(name, null);
      }
    }
  };
  walkAst(ast, [], (node, ancestors) => {
    if (t.isFunction(node)) {
      for (const param of node.params) {
        for (const name of patternNames(param)) {
          mark(node, name);
        }
      }
    }
    if (t.isVariableDeclarator(node)) {
      const scope = scopeNodeOf(ancestors);
      for (const name of patternNames(node.id)) {
        mark(scope, name);
      }
      const parent = ancestors[ancestors.length - 1];
      if (
        parent &&
        parent.type === "VariableDeclaration" &&
        parent.kind === "var"
      ) {
        // `var` binds in the nearest function/file scope, not the
        // block: shadow there too, so a post-block call resolves to
        // the var rather than falling through to an outer binding.
        const fnScope = functionScopeOf(ancestors);
        for (const name of patternNames(node.id)) {
          mark(fnScope, name);
        }
      }
    }
    if (t.isFunctionDeclaration(node) && node.id) {
      mark(scopeNodeOf(ancestors), node.id.name);
    }
    if (t.isCatchClause(node)) {
      // The catch param binds in the catch block's scope.
      if (node.param) {
        for (const name of patternNames(node.param)) {
          mark(node.body, name);
        }
      }
    }
  });
}

/**
 * Sentinel updates for plain reassignments (`inc = () => {}`) of a
 * name bound to a store action: processed AFTER the binding
 * pre-pass so the assignment wins. The sentinel is recorded in
 * every enclosing scope, since an inner function assigning an
 * outer binding mutates that outer binding. Call-result RHS
 * (`inc = useStore(...)`) is left to the binding pre-pass.
 */
export function registerAssignmentShadows(
  tables: readonly ShadowTable[],
  ast: t.File,
  isRecognizedBindingRhs?: (rhs: t.Node) => boolean,
): void {
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "AssignmentExpression" || node.operator !== "=") {
      return;
    }
    const names = patternNames(node.left);
    if (names.length === 0) {
      return;
    }
    const rhs = unwrapExpression(node.right);
    if (rhs && isRecognizedBindingRhs?.(rhs)) {
      // Recognized store-binding RHS: the extractor's binding
      // pre-pass registers the real binding for this assignment.
      return;
    }
    for (const name of names) {
      for (const table of tables) {
        // Write to the binding's owning scope when known (an inner
        // assignment to an outer binding mutates that binding);
        // otherwise the innermost enclosing scope.
        const owner = owningScopeNode(table, ancestors, name);
        const target = owner ?? scopeNodeOf(ancestors);
        let scopeMap = table.get(target);
        if (!scopeMap) {
          scopeMap = new Map<string, unknown>();
          table.set(target, scopeMap);
        }
        scopeMap.set(name, null);
      }
    }
  });
}

/**
 * Object literals a state initializer can produce: direct objects,
 * every returned object of an initializer function (conditional
 * returns union), and objects reached through in-file named
 * initializers / factories (`create(sliceFn)`, `create(makeSlice())`).
 */
export function resolveObjectNodes(
  node: t.Node | null,
  named: ReadonlyMap<string, readonly t.Node[]>,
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
      // Collect returns at any block depth (`if (f) return {...}`),
      // skipping returns belonging to nested functions. Clone
      // `seen` per return so one branch cannot suppress another's
      // named initializers.
      walkAst(unwrapped.body, [], (inner, innerAncestors) => {
        if (!t.isReturnStatement(inner) || !inner.argument) {
          return;
        }
        if (innerAncestors.some((a) => t.isFunction(a))) {
          return;
        }
        out.push(
          ...resolveObjectNodes(
            inner.argument,
            named,
            depth + 1,
            new Set(seen),
          ),
        );
      });
    }
    return out;
  }
  if (t.isIdentifier(unwrapped)) {
    if (seen.has(unwrapped.name)) {
      return [];
    }
    seen.add(unwrapped.name);
    const out: t.Node[] = [];
    for (const target of named.get(unwrapped.name) ?? []) {
      out.push(
        ...resolveObjectNodes(target, named, depth + 1, new Set(seen)),
      );
    }
    return out;
  }
  if (t.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.callee);
    if (t.isIdentifier(callee) && !seen.has(callee.name)) {
      seen.add(callee.name);
      const out: t.Node[] = [];
      for (const target of named.get(callee.name) ?? []) {
        out.push(
          ...resolveObjectNodes(target, named, depth + 1, new Set(seen)),
        );
      }
      if (out.length > 0) {
        return out;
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
  named: ReadonlyMap<string, readonly t.Node[]>,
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
  namespaceNames: ReadonlySet<string> = new Set(),
): boolean {
  if (!node || !t.isCallExpression(node)) {
    return false;
  }
  const callee = unwrapExpression(node.callee);
  if (t.isIdentifier(callee)) {
    return createNames.has(callee.name);
  }
  // Namespace form: `Zustand.create(...)` from `import * as Zustand from "zustand"`.
  if (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object) &&
    namespaceNames.has(callee.object.name) &&
    t.isIdentifier(callee.property)
  ) {
    return (
      callee.property.name === "create" ||
      callee.property.name === "createStore"
    );
  }
  return false;
}

/**
 * The initializer argument of a Zustand `create(...)` call, unwrapping
 * the curried `create<T>()(...)` form and middleware wrappers such as
 * `create(devtools((set) => ({...})))`.
 */
export function zustandInitializer(
  expr: t.Node,
  createNames: ReadonlySet<string>,
  namespaceNames: ReadonlySet<string> = new Set(),
): t.Node | null {
  let cur: t.Node = unwrapExpression(expr) ?? expr;
  // Generic unwraps (middleware like `devtools(...)`) are only taken
  // once a real `create` call has been seen; otherwise any call with a
  // function/object first argument (createSlice, configureStore, a
  // store-hook selector call) would mint a phantom Zustand def.
  let seenCreate = false;
  while (t.isCallExpression(cur)) {
    if (isCreateCall(cur, createNames, namespaceNames)) {
      seenCreate = true;
      const arg = cur.arguments[0];
      if (!arg) return null;
      cur = unwrapExpression(arg) ?? arg;
      if (t.isFunction(cur) || t.isObjectExpression(cur)) return cur;
      continue;
    }
    const callee = unwrapExpression(cur.callee);
    if (t.isCallExpression(callee)) {
      if (isCreateCall(callee, createNames, namespaceNames)) {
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
    if (!seenCreate) return null;
    // Middleware unwrap (`create(devtools(fn))`) or a factory-call
    // initializer (`create(makeSlice())`): a non-initializer first
    // argument means this call itself is the initializer expression
    // the caller resolves through named inits.
    const arg = cur.arguments[0];
    if (!arg) return cur;
    const next = unwrapExpression(arg) ?? arg;
    if (t.isFunction(next) || t.isObjectExpression(next)) return next;
    if (t.isIdentifier(next) || t.isCallExpression(next)) {
      cur = next;
      continue;
    }
    return cur;
  }
  // Reached only when the loop never ran (init is directly a
  // function/object) or unwrap ended elsewhere: without a seen
  // `create` call this is a component/handler const, not a store.
  // An identifier or call expression is allowed: `create(sliceFn)` /
  // `create(makeSlice())` refer to a named initializer resolved by
  // the caller.
  return seenCreate &&
    (t.isFunction(cur) ||
      t.isObjectExpression(cur) ||
      t.isIdentifier(cur) ||
      t.isCallExpression(cur))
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
  namespaceNames: ReadonlySet<string> = new Set(),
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
    const init = zustandInitializer(node.init, createNames, namespaceNames);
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
  // Scoped binding tables keyed by enclosing function scope:
  // same-named bindings for different stores in sibling components
  // must never cross-attribute writes (innermost scope wins).
  const actionScopes = new Map<
    t.Node,
    Map<string, { storeLocal: string; key: string } | null>
  >();
  const calledScopes = new Map<t.Node, Map<string, boolean | null>>();
  const wasCalled = (
    name: string,
    ancestors: readonly t.Node[],
  ): boolean => lookupScoped(calledScopes, ancestors, name) === true;

  // Ordinary bindings first (shadow sentinels); the binding
  // pre-pass below overwrites them with real store bindings.
  registerShadowBindings([actionScopes, calledScopes], ast);

  // Binding pre-pass: action bindings are collected per scope before
  // any link is emitted, so a call site textually before its binding
  // still resolves (previously walk-order dependent). `calledScopes`
  // records every identifier invoked as a function in its scope,
  // letting the emit walk suppress a read for a destructured action
  // that is only ever called (its write is emitted at the call site).
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
      // Assignment-form bindings: `inc = useStore(s => s.inc)`,
      // `({ inc } = useStore())`, `({ inc } = useStore.getState())`.
      if (node.type === "AssignmentExpression" && node.operator === "=") {
        const rhsA = unwrapExpression(node.right);
        if (rhsA && t.isCallExpression(rhsA)) {
          const calleeA = unwrapExpression(rhsA.callee);
          if (rhsA.arguments.length === 0 && t.isObjectPattern(node.left)) {
            let storeLocalA: string | null = null;
            if (t.isIdentifier(calleeA) && stores.has(calleeA.name)) {
              storeLocalA = calleeA.name;
            } else if (
              t.isMemberExpression(calleeA) &&
              t.isIdentifier(calleeA.object) &&
              stores.has(calleeA.object.name) &&
              memberKey(calleeA) === "getState"
            ) {
              storeLocalA = calleeA.object.name;
            }
            if (storeLocalA !== null) {
              const shapeA = stores.get(storeLocalA)!;
              for (const property of node.left.properties) {
                if (!t.isObjectProperty(property)) {
                  continue;
                }
                const keyA = propertyName(property.key);
                if (keyA === null || !t.isIdentifier(property.value)) {
                  continue;
                }
                if (shapeA.actionKeys.includes(keyA) || !shapeA.actionsKnown) {
                  setScopedBinding(actionScopes, ancestors, property.value.name, {
                    storeLocal: storeLocalA,
                    key: keyA,
                  });
                  setScopedBinding(calledScopes, ancestors, property.value.name, false);
                }
              }
            }
          } else if (
            rhsA.arguments.length > 0 &&
            t.isIdentifier(calleeA) &&
            stores.has(calleeA.name) &&
            t.isIdentifier(node.left)
          ) {
            const shapeA = stores.get(calleeA.name)!;
            const fnA = unwrapExpression(rhsA.arguments[0] as t.Node);
            if (
              fnA &&
              t.isFunction(fnA) &&
              t.isIdentifier(fnA.params[0]) &&
              fnA.body.type !== "BlockStatement"
            ) {
              const bodyA = unwrapExpression(fnA.body);
              if (
                bodyA &&
                t.isMemberExpression(bodyA) &&
                t.isIdentifier(bodyA.object) &&
                bodyA.object.name === fnA.params[0].name
              ) {
                const keyA = memberKey(bodyA);
                if (
                  keyA !== null &&
                  (!shapeA.actionsKnown || shapeA.actionKeys.includes(keyA))
                ) {
                  setScopedBinding(actionScopes, ancestors, node.left.name, {
                    storeLocal: calleeA.name,
                    key: keyA,
                  });
                  setScopedBinding(calledScopes, ancestors, node.left.name, false);
                }
              }
            }
          }
        }
      }
      return;
    }
    const calleePre = unwrapExpression(node.callee);
    if (t.isIdentifier(calleePre)) {
      // A shadowed name invoked here must not mark the outer
      // binding as called (that would suppress its destructure read).
      // Record the mark in the binding's owning scope when known,
      // so the destructure site outside this call's scope sees it.
      if (!hasShadowEntry(calledScopes, ancestors, calleePre.name)) {
        const owner = owningScopeNode(calledScopes, ancestors, calleePre.name);
        const ownerMap = owner ? calledScopes.get(owner) : undefined;
        const map = ownerMap ?? scopedMapFor(calledScopes, ancestors);
        map.set(calleePre.name, true);
      }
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
            scopedMapFor(actionScopes, ancestors).set(
              property.value.name,
              { storeLocal, key },
            );
            // Clear the shadow sentinel so call-marking can record
            // this binding as called (suppresses its destructure read).
            scopedMapFor(calledScopes, ancestors).set(
              property.value.name,
              false,
            );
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
            scopedMapFor(actionScopes, ancestors).set(parentPre.id.name, {
              storeLocal: calleePre.name,
              key,
            });
            scopedMapFor(calledScopes, ancestors).set(
              parentPre.id.name,
              false,
            );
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

  registerAssignmentShadows([actionScopes, calledScopes], ast, (rhs) => {
    if (!t.isCallExpression(rhs)) {
      return false;
    }
    const calleeR = unwrapExpression(rhs.callee);
    if (t.isIdentifier(calleeR)) {
      return stores.has(calleeR.name);
    }
    return (
      t.isMemberExpression(calleeR) &&
      t.isIdentifier(calleeR.object) &&
      stores.has(calleeR.object.name) &&
      memberKey(calleeR) === "getState"
    );
  });

  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
      return;
    }
    const parent = ancestors[ancestors.length - 1];
    const enclosingName = enclosingEntityName(ancestors);
    const pos = nodePosition(node);

    // Bound action reference invoked directly (innermost scope wins).
    const boundAction = t.isIdentifier(node.callee)
      ? lookupScoped(actionScopes, ancestors, node.callee.name)
      : undefined;
    if (boundAction) {
      const bound = boundAction;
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
        registerDestructuredReads(node, parent, shape, (name) =>
          wasCalled(name, ancestors), push, enclosingName, pos);
        return;
      }
      const first = node.arguments[0];
      if (!first) return;
      linkFromSelector(first, storeLocal, enclosingName, pos);
      return;
    }

    // useStore.getState().<action>() — invoking through getState is
    // a write (the inner getState() call itself emits nothing).
    if (
      t.isMemberExpression(callee) &&
      t.isCallExpression(callee.object)
    ) {
      const innerCallee = unwrapExpression(
        (callee.object as t.CallExpression).callee,
      );
      // Inner callee is `useStore.getState`: a member expression
      // whose object is the store hook local.
      if (
        t.isMemberExpression(innerCallee) &&
        t.isIdentifier(innerCallee.object) &&
        stores.has(innerCallee.object.name) &&
        memberKey(innerCallee) === "getState"
      ) {
        push({
          viaName: innerCallee.object.name,
          direction: "write",
          key: memberKey(callee) ?? undefined,
          line: pos.line,
          column: pos.column,
          enclosingName,
        });
        return;
      }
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
          // `useStore.getState().inc()` invokes the action: the
          // write is emitted when the outer call is visited, so do
          // not also count a read of the invoked key here.
          const grandparent = ancestors[ancestors.length - 2];
          const invoked =
            grandparent !== undefined &&
            grandparent.type === "CallExpression" &&
            (grandparent as t.CallExpression).callee === parent;
          if (!invoked) {
            push({
              viaName: storeLocal,
              direction: "read",
              key: memberKey(parent) ?? undefined,
              line: pos.line,
              column: pos.column,
              enclosingName,
            });
          }
          return;
        }
        registerDestructuredReads(node, parent, shape, (name) =>
          wasCalled(name, ancestors), push, enclosingName, pos);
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
  callNode: t.CallExpression | t.OptionalCallExpression,
  parent: t.Node | undefined,
  shape: ZustandStoreShape,
  wasCalled: (name: string) => boolean,
  push: (
    link: Omit<RawStoreLink, "framework" | "confidence"> & {
      confidence?: number;
    },
  ) => void,
  enclosingName: string | null,
  pos: { line: number; column: number },
): void {
  const pattern =
    parent && parent.type === "VariableDeclarator"
      ? parent.id
      : parent && parent.type === "AssignmentExpression"
        ? parent.left
        : null;
  if (pattern && t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (!t.isObjectProperty(property)) {
        continue;
      }
      const key = propertyName(property.key);
      if (key === null) {
        continue;
      }
      // A destructured action invoked somewhere in the enclosing
      // scope is a write (emitted at the call site via the scoped
      // binding pre-pass), not also a read here.
      if (
        t.isIdentifier(property.value) &&
        wasCalled(property.value.name) &&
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
  // Namespace imports (`import * as Zustand from "zustand"`) mint
  // defs via member calls (`Zustand.create(...)`).
  const namespaceNames = new Set<string>();
  walkAst(ast, [], (node) => {
    if (
      node.type === "ImportDeclaration" &&
      ZUSTAND_CREATE_SOURCES.some((source) =>
        node.source.value.includes(source),
      )
    ) {
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          namespaceNames.add(specifier.local.name);
        }
      }
    }
  });
  // No local create() means every store here is imported; links still
  // resolve through the scanner's import bindings.
  const { defs, stores } = extractZustandDefs(
    ast,
    createNames,
    namespaceNames,
  );
  // Imported stores defined elsewhere: register their hook locals with
  // unknown shape so call sites emit links the scanner resolves through
  // import bindings to the defining file's contract.
  for (const [source, locals] of bySource) {
    // Only zustand / barrel-relative imports can be stores defined
    // elsewhere; any other import (react-redux hooks, utilities)
    // must not register as a candidate store.
    if (
      !source.includes("zustand") &&
      !source.startsWith(".") &&
      !source.startsWith("@/")
    ) {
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
  // atomFamily is exported from "jotai/utils" (and re-exported by
  // "jotai" in newer versions) — union both sources.
  const familyNames = new Set<string>([
    ...canonicalLocals(bySource, "jotai", "atomFamily"),
    ...canonicalLocals(bySource, "jotai/utils", "atomFamily"),
  ]);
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
  // Scoped setter bindings: name -> atom local, by enclosing scope.
  const setterScopes = new Map<t.Node, Map<string, string | null>>();
  registerShadowBindings([setterScopes], ast);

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

  // Binding pre-pass: setter bindings collected per scope first, so
  // a setter invoked textually before its binding still resolves
  // without cross-attributing same-named setters across components.
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
      return;
    }
    const hook = hookOf(unwrapExpression(node.callee));
    if (hook === null) {
      return;
    }
    const parent = ancestors[ancestors.length - 1];
    if (
      !parent ||
      (parent.type !== "VariableDeclarator" &&
        parent.type !== "AssignmentExpression")
    ) {
      return;
    }
    // Declaration-form (`const set = useSetAtom(a)`) and
    // assignment-form (`set = useSetAtom(a)`) both bind setters.
    const targetId =
      parent.type === "VariableDeclarator" ? parent.id : parent.left;
    const argNode = node.arguments[0]
      ? unwrapExpression(node.arguments[0])
      : null;
    let argName: string | null = null;
    if (argNode && t.isIdentifier(argNode)) {
      argName = argNode.name;
    } else if (argNode && t.isCallExpression(argNode)) {
      // useSetAtom(family(id)): the family local is the inner callee.
      const inner = unwrapExpression(argNode.callee);
      if (t.isIdentifier(inner)) {
        argName = inner.name;
      }
    }
    if (argName === null) {
      return;
    }
    if (hook === "useSetAtom" && t.isIdentifier(targetId)) {
      if (parent.type === "AssignmentExpression") {
        setScopedBinding(setterScopes, ancestors, targetId.name, argName);
      } else {
        scopedMapFor(setterScopes, ancestors).set(targetId.name, argName);
      }
    }
    if (hook === "useAtom" && t.isArrayPattern(targetId)) {
      const second = targetId.elements[1];
      if (second && t.isIdentifier(second)) {
        if (parent.type === "AssignmentExpression") {
          setScopedBinding(setterScopes, ancestors, second.name, argName);
        } else {
          scopedMapFor(setterScopes, ancestors).set(second.name, argName);
        }
      }
    }
  });

  registerAssignmentShadows([setterScopes], ast, (rhs) =>
    t.isCallExpression(rhs) &&
    ["useSetAtom", "useAtom", "useAtomValue"].includes(
      hookOf(unwrapExpression(rhs.callee)) ?? "",
    ),
  );

  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") {
      return;
    }
    const callee = unwrapExpression(node.callee);
    const enclosingName = enclosingEntityName(ancestors);
    const pos = nodePosition(node);
    const firstArgIdent = node.arguments[0]
      ? unwrapExpression(node.arguments[0])
      : null;
    let atomLocal =
      firstArgIdent && t.isIdentifier(firstArgIdent)
        ? firstArgIdent.name
        : null;
    if (atomLocal === null && firstArgIdent && t.isCallExpression(firstArgIdent)) {
      // useAtomValue(family(id)): the atom-family local is the
      // inner call's callee; the scanner resolves it to the family
      // contract.
      const innerCallee = unwrapExpression(firstArgIdent.callee);
      if (t.isIdentifier(innerCallee)) {
        atomLocal = innerCallee.name;
      }
    }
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
      // setter invocation, emitted via the scoped setter map below.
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
    const setterAtom = t.isIdentifier(callee)
      ? lookupScoped(setterScopes, ancestors, callee.name)
      : undefined;
    if (setterAtom !== undefined) {
      links.push({
        framework: "jotai",
        viaName: setterAtom,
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
