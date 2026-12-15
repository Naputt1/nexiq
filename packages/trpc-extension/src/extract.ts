import type * as t from "@babel/types";
import {
  enclosingEntityName,
  importedName,
  nodePosition,
  propertyName,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";

export type TrpcProcedureType = "query" | "mutation" | "subscription";

export interface TrpcProviderHit {
  /** Procedure path segments relative to the file's router root. */
  path: string[];
  procedureType: TrpcProcedureType | "unknown";
  line: number;
  column: number;
  /** Variable the router factory call is assigned to, if any. */
  rootVar: string | null;
}

export interface TrpcUnresolvedRef {
  /** Local name that could not be resolved in this file. */
  name: string;
  /** Path prefix the referenced router is mounted under. */
  prefix: string[];
  line: number;
  column: number;
}

export interface TrpcProviderExtraction {
  providers: TrpcProviderHit[];
  unresolved: TrpcUnresolvedRef[];
}

export interface TrpcConsumerHit {
  /** Procedure path segments (client root and terminal hook excluded). */
  path: string[];
  /** Terminal call name, e.g. `useQuery` or `query`. */
  terminal: string;
  line: number;
  column: number;
  enclosingName: string | null;
}

const FACTORY_NAMES = new Set([
  "createTRPCRouter",
  "createRouter",
  "mergeRouters",
]);

const PROCEDURE_TYPES = new Set<string>(["query", "mutation", "subscription"]);

const CONSUMER_TERMINALS = new Set([
  "useQuery",
  "useMutation",
  "useInfiniteQuery",
  "useSuspenseQuery",
  "useSuspenseInfiniteQuery",
  "useSubscription",
  "query",
  "mutate",
  "subscribe",
  // @trpc/tanstack-react-query option factories, e.g.
  // useQuery(trpc.greeting.queryOptions({ name: "x" })).
  "queryOptions",
  "infiniteQueryOptions",
  "mutationOptions",
  "queryKey",
  "pathKey",
]);

/** Imperative terminals need a deeper chain than hook/options terminals. */
const IMPERATIVE_TERMINALS = new Set(["query", "mutate", "subscribe"]);

/** Local import binding -> module specifier, for every import in the file. */
export function importBindings(ast: t.File): Map<string, string> {
  const bindings = new Map<string, string>();
  walkAst(ast, [], (node) => {
    if (node.type !== "ImportDeclaration") {
      return;
    }
    for (const specifier of node.specifiers) {
      bindings.set(specifier.local.name, node.source.value);
    }
  });
  return bindings;
}

/** Local import binding -> originally exported name (specifiers only). */
export function importedNames(ast: t.File): Map<string, string> {
  const names = new Map<string, string>();
  walkAst(ast, [], (node) => {
    if (node.type !== "ImportDeclaration") {
      return;
    }
    for (const specifier of node.specifiers) {
      if (specifier.type === "ImportSpecifier") {
        const original = importedName(specifier.imported);
        if (original !== null) {
          names.set(specifier.local.name, original);
        }
      }
    }
  });
  return names;
}

function isFactoryCall(
  node: t.Node,
  factoryAliases: ReadonlySet<string>,
): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(node.callee) ?? node.callee;
  if (callee.type === "Identifier") {
    return FACTORY_NAMES.has(callee.name) || factoryAliases.has(callee.name);
  }
  // t.router({...}) builder style.
  return (
    callee.type === "MemberExpression" &&
    propertyName(callee.property) === "router" &&
    callee.object.type === "Identifier"
  );
}

/**
 * Local names bound to a router factory: `const router = t.router`
 * aliases (including transitive `const r2 = router`), and imports
 * whose original name is `router` or a known factory helper (the
 * `export const router = t.router` shared-module pattern).
 */
function collectFactoryAliases(ast: t.File): Set<string> {
  const aliases = new Set<string>();
  walkAst(ast, [], (node) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") {
      return;
    }
    if (node.init === null || node.init === undefined) {
      return;
    }
    const init = unwrapExpression(node.init) ?? node.init;
    if (
      init.type === "MemberExpression" &&
      propertyName(init.property) === "router" &&
      init.object.type === "Identifier"
    ) {
      aliases.add(node.id.name);
    }
  });
  for (const [local, original] of importedNames(ast)) {
    if (original === "router" || FACTORY_NAMES.has(original)) {
      aliases.add(local);
    }
  }
  // Transitive aliases: `const r2 = router` where router is an alias.
  let grew = true;
  while (grew) {
    grew = false;
    walkAst(ast, [], (node) => {
      if (
        node.type === "VariableDeclarator" &&
        node.id.type === "Identifier" &&
        node.init !== null &&
        node.init !== undefined
      ) {
        const init = unwrapExpression(node.init) ?? node.init;
        if (
          init.type === "Identifier" &&
          aliases.has(init.name) &&
          !aliases.has(node.id.name)
        ) {
          aliases.add(node.id.name);
          grew = true;
        }
      }
    });
  }
  return aliases;
}

function isMergeCall(node: t.Node): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(node.callee) ?? node.callee;
  return callee.type === "Identifier" && callee.name === "mergeRouters";
}

/** Terminal procedure type of a `.query()`/`.mutation()`/`.subscription()` call. */
function procedureTypeOf(node: t.Node): TrpcProcedureType | null {
  if (node.type !== "CallExpression") {
    return null;
  }
  const callee = unwrapExpression(node.callee) ?? node.callee;
  if (callee.type !== "MemberExpression") {
    return null;
  }
  const prop = propertyName(callee.property);
  if (prop !== null && PROCEDURE_TYPES.has(prop)) {
    return prop as TrpcProcedureType;
  }
  return null;
}

interface WalkContext {
  vars: Map<string, t.Node>;
  providers: TrpcProviderHit[];
  unresolved: TrpcUnresolvedRef[];
  rootVar: string | null;
  factoryAliases: ReadonlySet<string>;
  /** Router variables expanded while walking another router object. */
  referencedVars: Set<string>;
}

function walkTree(
  rawNode: t.Node,
  prefix: string[],
  ctx: WalkContext,
  seen: ReadonlySet<string>,
): void {
  const node = unwrapExpression(rawNode) ?? rawNode;

  if (node.type === "ObjectExpression") {
    for (const property of node.properties) {
      if (property.type !== "ObjectProperty") {
        continue;
      }
      const key = propertyName(property.key);
      if (key === null) {
        continue;
      }
      walkTree(property.value, [...prefix, key], ctx, seen);
    }
    return;
  }

  if (isMergeCall(node) && node.type === "CallExpression") {
    for (const arg of node.arguments) {
      walkTree(arg, prefix, ctx, seen);
    }
    return;
  }

  if (isFactoryCall(node, ctx.factoryAliases) && node.type === "CallExpression") {
    const arg = node.arguments[0];
    if (arg !== undefined) {
      walkTree(arg, prefix, ctx, seen);
    }
    return;
  }

  const procedureType = procedureTypeOf(node);
  if (procedureType !== null) {
    const pos = nodePosition(node);
    ctx.providers.push({
      path: prefix,
      procedureType,
      line: pos.line,
      column: pos.column,
      rootVar: ctx.rootVar,
    });
    return;
  }

  if (node.type === "Identifier") {
    if (seen.has(node.name)) {
      return;
    }
    const init = ctx.vars.get(node.name);
    if (init === undefined) {
      const pos = nodePosition(node);
      ctx.unresolved.push({
        name: node.name,
        prefix,
        line: pos.line,
        column: pos.column,
      });
      return;
    }
    ctx.referencedVars.add(node.name);
    walkTree(init, prefix, ctx, new Set([...seen, node.name]));
  }
}

/**
 * Extract tRPC procedure providers from one parsed file: leaf
 * `.query()`/`.mutation()`/`.subscription()` calls inside router
 * factory objects, expanding same-file nested routers. References to
 * routers defined elsewhere are reported unresolved for the scanner
 * to compose across files.
 */
export function extractTrpcProviders(ast: t.File): TrpcProviderExtraction {
  const vars = new Map<string, t.Node>();
  walkAst(ast, [], (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null &&
      node.init !== undefined
    ) {
      vars.set(node.id.name, node.init);
    }
  });

  const factoryAliases = collectFactoryAliases(ast);
  const referencedVars = new Set<string>();
  const providers: TrpcProviderHit[] = [];
  const unresolved: TrpcUnresolvedRef[] = [];

  walkAst(ast, [], (node) => {
    let init: t.Node | null = null;
    let rootVar: string | null = null;
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null &&
      node.init !== undefined
    ) {
      init = node.init;
      rootVar = node.id.name;
    } else if (
      node.type === "ExportDefaultDeclaration" &&
      node.declaration.type === "CallExpression"
    ) {
      init = node.declaration;
    }
    if (init === null) {
      return;
    }
    const unwrapped = unwrapExpression(init) ?? init;
    if (!isFactoryCall(unwrapped, factoryAliases) && !isMergeCall(unwrapped)) {
      return;
    }
    walkTree(
      unwrapped,
      [],
      { vars, providers, unresolved, rootVar, factoryAliases, referencedVars },
      new Set<string>(),
    );
  });

  // A sub-router composed into another router in this file already
  // emits providers at the composed path; its standalone root
  // emission would mint duplicate ids at the wrong path.
  const filtered = providers.filter(
    (hit) => hit.rootVar === null || !referencedVars.has(hit.rootVar),
  );

  return { providers: filtered, unresolved };
}

/** Flatten a member chain `a.b.c` to `["a", "b", "c"]`, or null. */
function chainSegments(callee: t.Node): string[] | null {
  const segments: string[] = [];
  let current: t.Node = callee;
  while (current.type === "MemberExpression") {
    const prop = propertyName(current.property);
    if (prop === null) {
      return null;
    }
    segments.unshift(prop);
    current = unwrapExpression(current.object) ?? current.object;
  }
  if (current.type !== "Identifier") {
    return null;
  }
  segments.unshift(current.name);
  return segments;
}

/**
 * Root identifiers that are tRPC clients in this file: locals imported
 * from `@trpc/*`, variables initialized through a `createTRPC*` factory
 * chain (`createTRPCReact<Model>().create()`), plus the conventional
 * `trpc` and `client` names (the documented vanilla-proxy variable).
 * Ungated chains (`foo.bar.baz.useQuery()`) are not consumers.
 */
function trpcClientRoots(ast: t.File): Set<string> {
  const roots = new Set<string>(["trpc", "client"]);
  for (const [local, source] of importBindings(ast)) {
    if (source === "@trpc/server" || source.startsWith("@trpc/")) {
      roots.add(local);
    }
  }
  walkAst(ast, [], (node) => {
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "Identifier" ||
      node.init === null ||
      node.init === undefined
    ) {
      return;
    }
    let current: t.Node | null = node.init;
    while (current !== null) {
      const unwrapped = unwrapExpression(current);
      if (unwrapped === null || unwrapped.type !== "CallExpression") {
        break;
      }
      const callee = unwrapExpression(unwrapped.callee);
      if (callee === null) {
        break;
      }
      const calleeName =
        callee.type === "Identifier"
          ? callee.name
          : callee.type === "MemberExpression" &&
              callee.property.type === "Identifier"
            ? callee.property.name
            : null;
      if (calleeName !== null && /createtrpc/i.test(calleeName)) {
        roots.add(node.id.name);
        break;
      }
      current =
        callee.type === "MemberExpression" ? callee.object : null;
    }
  });
  return roots;
}

/**
 * Extract tRPC proxy-chain consumers such as
 * `trpc.post.byId.useQuery(input)` or `client.user.get.query(input)`.
 * Plain TanStack hooks are bare identifiers and never match here.
 */
export function extractTrpcConsumers(ast: t.File): TrpcConsumerHit[] {
  const hits: TrpcConsumerHit[] = [];
  const clientRoots = trpcClientRoots(ast);
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const callee = unwrapExpression(node.callee) ?? node.callee;
    if (callee.type !== "MemberExpression") {
      return;
    }
    const segments = chainSegments(callee);
    if (segments === null || segments.length < 3) {
      return;
    }
    const root = segments[0];
    if (root === undefined || !clientRoots.has(root)) {
      return;
    }
    const terminal = segments[segments.length - 1];
    if (terminal === undefined || !CONSUMER_TERMINALS.has(terminal)) {
      return;
    }
    const pathSegments = segments.slice(1, -1);
    // `t.procedure.query(...)` builds a provider; it is not a consumer
    // chain even though it ends in `.query()`.
    if (pathSegments.includes("procedure")) {
      return;
    }
    // Imperative terminals (`.query()`/`.mutate()`) need a deeper
    // chain than hook/options terminals to avoid builder-shaped matches.
    if (IMPERATIVE_TERMINALS.has(terminal) && segments.length < 4) {
      return;
    }
    const pos = nodePosition(node);
    hits.push({
      path: segments.slice(1, -1),
      terminal,
      line: pos.line,
      column: pos.column,
      enclosingName: enclosingEntityName(ancestors),
    });
  });
  return hits;
}
