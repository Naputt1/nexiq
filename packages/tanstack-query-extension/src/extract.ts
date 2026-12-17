import * as t from "@babel/types";
import {
  enclosingEntityName,
  importedName,
  nodePosition,
  objectProperty,
  propertyName,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";

/** How a `queryFn`/`mutationFn` reference is shaped in source. */
export type QueryFnRef =
  | { kind: "inline"; node: t.Node }
  | { kind: "named"; name: string }
  | { kind: "member"; objectName: string; propertyName: string }
  | { kind: "other" };

/** One TanStack Query callsite with a resolved options object. */
export interface TanStackCall {
  hook: string;
  tanstackKind: string;
  /** Normalized JSON query key (`['user', {}]`), or null when dynamic. */
  queryKey: string | null;
  queryFn: QueryFnRef | null;
  /**
   * First argument node when options come from a factory call such as
   * `useQuery(postsQueries.list())`; the scanner resolves the factory
   * body to find the underlying `queryOptions({...})` object.
   */
  factoryCallNode?: t.Node | null;
  /** Name of the enclosing function/component, for symbol attribution. */
  enclosingName: string | null;
  line: number;
  column: number;
}

const QUERY_SOURCES = new Set([
  "@tanstack/react-query",
  "react-query",
  "@tanstack/vue-query",
  "@tanstack/solid-query",
]);

function isQuerySource(source: string): boolean {
  return (
    QUERY_SOURCES.has(source) ||
    (source.startsWith("@tanstack/") && source.includes("query"))
  );
}

const HOOK_KINDS: Record<string, string> = {
  useQuery: "query",
  useInfiniteQuery: "infinite",
  useSuspenseQuery: "suspense",
  useSuspenseInfiniteQuery: "suspense-infinite",
  useMutation: "mutation",
  useQueries: "queries",
};

const FACTORY_NAMES = new Set([
  "queryOptions",
  "infiniteQueryOptions",
  "mutationOptions",
]);

const QUERY_CLIENT_METHODS: Record<string, string> = {
  fetchQuery: "query",
  fetchInfiniteQuery: "infinite",
  ensureQueryData: "query",
  prefetchQuery: "prefetch",
  prefetchInfiniteQuery: "prefetch-infinite",
};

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

export function classifyQueryFn(node: t.Node | null): QueryFnRef | null {
  if (node === null) {
    return null;
  }
  const unwrapped = unwrapExpression(node) ?? node;
  if (
    unwrapped.type === "ArrowFunctionExpression" ||
    unwrapped.type === "FunctionExpression"
  ) {
    return { kind: "inline", node: unwrapped };
  }
  if (unwrapped.type === "Identifier") {
    return { kind: "named", name: unwrapped.name };
  }
  if (
    unwrapped.type === "MemberExpression" &&
    unwrapped.object.type === "Identifier"
  ) {
    const prop = propertyName(unwrapped.property);
    if (prop !== null) {
      return { kind: "member", objectName: unwrapped.object.name, propertyName: prop };
    }
  }
  return { kind: "other" };
}

/**
 * Normalize a queryKey expression to JSON: literal elements keep their
 * values, dynamic elements collapse to `{}` (type-erased identity).
 * Returns null for non-literal keys the extractor cannot describe.
 */
export function normalizeQueryKey(node: t.Node | null): string | null {
  if (node === null) {
    return null;
  }
  const unwrapped = unwrapExpression(node) ?? node;
  if (unwrapped.type === "StringLiteral") {
    return JSON.stringify([unwrapped.value]);
  }
  if (unwrapped.type !== "ArrayExpression") {
    return null;
  }
  const parts: unknown[] = [];
  for (const element of unwrapped.elements) {
    if (element === null) {
      parts.push(null);
      continue;
    }
    const value = unwrapExpression(element) ?? element;
    if (
      value.type === "StringLiteral" ||
      value.type === "NumericLiteral" ||
      value.type === "BooleanLiteral"
    ) {
      parts.push(value.value);
    } else if (value.type === "NullLiteral") {
      parts.push(null);
    } else if (value.type === "ArrayExpression") {
      const nested = normalizeQueryKey(value);
      parts.push(nested === null ? {} : (JSON.parse(nested) as unknown));
    } else {
      parts.push({});
    }
  }
  return JSON.stringify(parts);
}

function objectFromArg(
  arg: t.Node | undefined,
  factoryLocals: Set<string>,
): t.ObjectExpression | null {
  if (arg === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(arg) ?? arg;
  if (unwrapped.type === "ObjectExpression") {
    return unwrapped;
  }
  if (
    unwrapped.type === "CallExpression" &&
    unwrapped.callee.type === "Identifier" &&
    factoryLocals.has(unwrapped.callee.name)
  ) {
    const inner = unwrapExpression(unwrapped.arguments[0] ?? null);
    return inner?.type === "ObjectExpression" ? inner : null;
  }
  return null;
}

function callFromObject(
  hook: string,
  kind: string,
  options: t.ObjectExpression,
  fallbackPos: { line: number; column: number },
  enclosingName: string | null,
): TanStackCall {
  const isMutation = kind === "mutation";
  const fnNode =
    objectProperty(options, isMutation ? "mutationFn" : "queryFn") ??
    (isMutation ? objectProperty(options, "queryFn") : null);
  const keyNode =
    objectProperty(options, isMutation ? "mutationKey" : "queryKey") ??
    objectProperty(options, "queryKey");
  return {
    hook,
    tanstackKind: kind,
    queryKey: normalizeQueryKey(keyNode),
    queryFn: classifyQueryFn(fnNode),
    enclosingName,
    line: fallbackPos.line,
    column: fallbackPos.column,
  };
}

function callFromFactoryCall(
  hook: string,
  kind: string,
  argNode: t.Node,
  fallbackPos: { line: number; column: number },
  enclosingName: string | null,
): TanStackCall {
  return {
    hook,
    tanstackKind: kind,
    queryKey: null,
    queryFn: null,
    factoryCallNode: argNode,
    enclosingName,
    line: fallbackPos.line,
    column: fallbackPos.column,
  };
}

/** Unwrapped first argument when it is a call expression, else null. */
function factoryArgNode(arg: t.Node | undefined): t.Node | null {
  if (arg === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(arg) ?? arg;
  return unwrapped.type === "CallExpression" ? unwrapped : null;
}

/**
 * Extract TanStack Query callsites (hooks, options factories, and
 * `queryClient.*` fetches) from one parsed file. tRPC-style member calls
 * such as `trpc.x.useQuery(...)` are deliberately not matched here.
 */
export function extractTanStackCalls(ast: t.File): TanStackCall[] {
  const bindings = importBindings(ast);
  const queryLocals = new Set<string>();
  const factoryLocals = new Set<string>();
  // Local alias -> canonical imported name (`uq` -> `useQuery`), so
  // aliased imports still resolve hook kinds and factories.
  const canonicalByLocal = new Map<string, string>();
  walkAst(ast, [], (node) => {
    if (
      node.type !== "ImportDeclaration" ||
      !isQuerySource(node.source.value)
    ) {
      return;
    }
    for (const specifier of node.specifiers) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.imported.type === "Identifier"
      ) {
        canonicalByLocal.set(specifier.local.name, specifier.imported.name);
      }
    }
  });
  for (const [local, source] of bindings) {
    if (isQuerySource(source)) {
      queryLocals.add(local);
      const canonical = canonicalByLocal.get(local) ?? local;
      if (FACTORY_NAMES.has(canonical)) {
        factoryLocals.add(local);
      }
    }
  }

  const calls: TanStackCall[] = [];
  walkAst(ast, [], (node, ancestors) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const enclosingName = enclosingEntityName(ancestors);
    const callee = unwrapExpression(node.callee) ?? node.callee;

    if (callee.type === "Identifier" && queryLocals.has(callee.name)) {
      const canonical = canonicalByLocal.get(callee.name) ?? callee.name;
      const kind = HOOK_KINDS[canonical];
      if (kind === undefined) {
        return;
      }
      const options = objectFromArg(node.arguments[0], factoryLocals);
      if (options === null) {
        // `useQuery(postsQueries.list())`: options come from a factory
        // call in another (or this) file; record it for the scanner.
        const factoryNode = factoryArgNode(node.arguments[0]);
        if (factoryNode !== null && kind !== "queries") {
          calls.push(
            callFromFactoryCall(
              canonical,
              kind,
              factoryNode,
              nodePosition(node),
              enclosingName,
            ),
          );
        }
        return;
      }
      if (kind === "queries") {
        const list = unwrapExpression(objectProperty(options, "queries") ?? null);
        if (list?.type === "ArrayExpression") {
          for (const element of list.elements) {
            const item = element === null ? null : unwrapExpression(element);
            if (item?.type === "ObjectExpression") {
              calls.push(
                callFromObject(
                  canonical,
                  "query",
                  item,
                  nodePosition(item),
                  enclosingName,
                ),
              );
            } else if (item?.type === "CallExpression") {
              calls.push(
                callFromFactoryCall(
                  canonical,
                  "query",
                  item,
                  nodePosition(item),
                  enclosingName,
                ),
              );
            }
          }
        }
        return;
      }
      calls.push(
        callFromObject(canonical, kind, options, nodePosition(node), enclosingName),
      );
      return;
    }

    if (
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      /queryclient/i.test(callee.object.name)
    ) {
      const prop = propertyName(callee.property);
      const kind = prop === null ? undefined : QUERY_CLIENT_METHODS[prop];
      if (kind === undefined || prop === null) {
        return;
      }
      const options = objectFromArg(node.arguments[0], factoryLocals);
      if (options === null) {
        return;
      }
      calls.push(
        callFromObject(prop, kind, options, nodePosition(node), enclosingName),
      );
    }
  });
  return calls;
}
