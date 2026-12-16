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
  return seenCreate && (t.isFunction(cur) || t.isObjectExpression(cur))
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
    const object = initializerObject(init);
    const keys = objectKeySets(object);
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
        registerDestructuredReads(node, parent, shape, actionVars, push, enclosingName, pos);
        return;
      }
      const first = node.arguments[0];
      if (!first) return;
      linkFromSelector(first, storeLocal, enclosingName, pos);
      // `const inc = useStore(s => s.inc)` binds an action reference.
      if (
        parent &&
        parent.type === "VariableDeclarator" &&
        t.isIdentifier(parent.id)
      ) {
        const fn = unwrapExpression(first);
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
              actionVars.set(parent.id.name, { storeLocal, key });
            }
          }
        }
      }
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
        registerDestructuredReads(node, parent, shape, actionVars, push, enclosingName, pos);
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
  actionVars: Map<string, { storeLocal: string; key: string }>,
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
      if (shape.actionKeys.includes(key)) {
        if (t.isIdentifier(property.value)) {
          actionVars.set(property.value.name, {
            storeLocal: shape.localName,
            key,
          });
        }
        continue;
      }
      if (!shape.actionsKnown && t.isIdentifier(property.value)) {
        // Imported store: a later call to this binding is a write;
        // until then the destructure itself still counts as a read.
        actionVars.set(property.value.name, {
          storeLocal: shape.localName,
          key,
        });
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
  for (const locals of bySource.values()) {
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
  const defs: RawStoreDef[] = [];
  const atomLocals = new Set<string>();
  if (atomNames.size > 0) {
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
      if (!t.isIdentifier(callee) || !atomNames.has(callee.name)) {
        return;
      }
      const firstArg = node.init.arguments[0]
        ? unwrapExpression(node.init.arguments[0])
        : null;
      const derived =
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

  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const callee = unwrapExpression(node.callee);
    if (!t.isIdentifier(callee)) {
      return;
    }
    const parent = ancestors[ancestors.length - 1];
    const enclosingName = enclosingEntityName(ancestors);
    const pos = nodePosition(node);
    const firstArgIdent = node.arguments[0]
      ? unwrapExpression(node.arguments[0])
      : null;
    const atomLocal =
      firstArgIdent && t.isIdentifier(firstArgIdent)
        ? firstArgIdent.name
        : null;

    if (useAtomValueNames.has(callee.name) && atomLocal !== null) {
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
    if (useSetAtomNames.has(callee.name)) {
      if (atomLocal !== null) {
        links.push({
          framework: "jotai",
          viaName: atomLocal,
          direction: "write",
          line: pos.line,
          column: pos.column,
          enclosingName,
          confidence: 0.9,
        });
      }
      if (
        parent &&
        parent.type === "VariableDeclarator" &&
        t.isIdentifier(parent.id) &&
        atomLocal !== null
      ) {
        setterVars.set(parent.id.name, atomLocal);
      }
      return;
    }
    if (useAtomNames.has(callee.name)) {
      if (atomLocal !== null) {
        links.push({
          framework: "jotai",
          viaName: atomLocal,
          direction: "read",
          line: pos.line,
          column: pos.column,
          enclosingName,
          confidence: 0.9,
        });
      }
      if (
        parent &&
        parent.type === "VariableDeclarator" &&
        t.isArrayPattern(parent.id) &&
        atomLocal !== null
      ) {
        const second = parent.id.elements[1];
        if (second && t.isIdentifier(second)) {
          setterVars.set(second.name, atomLocal);
        }
      }
      return;
    }
    if (setterVars.has(callee.name)) {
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
