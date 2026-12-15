import * as t from "@babel/types";
import type { RouteData, RouteKind, RouteType } from "@nexiq/shared";
import {
  analyzePath,
  computePriority,
  joinRoutePath,
  literalString,
  parseSource,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";

/**
 * A route declared in a React Router framework-mode `routes.ts` (the
 * `route()` / `index()` / `layout()` / `prefix()` helpers from
 * `@react-router/dev/routes`), before ids and db ids resolve. `fileRef` is
 * the literal file argument, relative to the app directory.
 */
export interface FrameworkRoute {
  pathPattern: string;
  routeType: RouteType;
  routeKind: RouteKind;
  fileRef: string;
  /** Index into the same file's routes array, null for a top-level route. */
  parentIndex: number | null;
  data: RouteData;
  priority: number;
}

type HelperKind = "route" | "index" | "layout" | "prefix";

const HELPER_IMPORT_SOURCES = new Set([
  "@react-router/dev/routes",
  "react-router",
]);

const DEFAULT_HELPER_NAMES: Record<HelperKind, string> = {
  route: "route",
  index: "index",
  layout: "layout",
  prefix: "prefix",
};

function helperKindsByLocalName(
  file: t.File,
): Map<string, HelperKind> {
  const kinds = new Map<string, HelperKind>();
  for (const [kind, name] of Object.entries(DEFAULT_HELPER_NAMES) as Array<
    [HelperKind, string]
  >) {
    kinds.set(name, kind);
  }
  walkAst(file, [], (node) => {
    if (
      !t.isImportDeclaration(node) ||
      !HELPER_IMPORT_SOURCES.has(node.source.value)
    ) {
      return;
    }
    for (const specifier of node.specifiers) {
      if (!t.isImportSpecifier(specifier)) {
        continue;
      }
      const imported =
        specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.type === "StringLiteral"
            ? specifier.imported.value
            : null;
      if (
        imported === "route" ||
        imported === "index" ||
        imported === "layout" ||
        imported === "prefix"
      ) {
        kinds.set(specifier.local.name, imported);
      }
    }
  });
  return kinds;
}

function stringArg(node: t.Node | undefined): string | null {
  if (!node) {
    return null;
  }
  return literalString(node);
}

function arrayArg(
  node: t.Node | undefined,
  variables: ReadonlyMap<string, t.ArrayExpression>,
): t.Expression[] {
  const unwrapped =
    node !== undefined ? unwrapExpression(node) : null;
  if (!unwrapped) {
    return [];
  }
  const target = t.isIdentifier(unwrapped)
    ? variables.get(unwrapped.name)
    : t.isArrayExpression(unwrapped)
      ? unwrapped
      : null;
  if (!target) {
    return [];
  }
  return target.elements.filter(
    (element): element is t.Expression => element !== null && !t.isSpreadElement(element),
  );
}

function addFrameworkRoute(
  routes: FrameworkRoute[],
  parentIndex: number | null,
  parentPath: string,
  rawPath: string | null,
  kind: HelperKind,
  fileRef: string,
): number {
  const isIndex = kind === "index";
  const fullPath = joinRoutePath(parentPath, isIndex ? null : rawPath);
  const analyzed = analyzePath(fullPath);
  const isRoot = parentIndex === null && fullPath === "/";
  const routeType: RouteType = isRoot
    ? "root"
    : kind === "layout"
      ? "layout"
      : "route";
  const depth = analyzed.segmentNames.length + analyzed.dynamicParams.length;
  const data: RouteData = {
    fullPath,
    segmentNames: analyzed.segmentNames,
    dynamicParams: analyzed.dynamicParams,
    hasParams: analyzed.dynamicParams.length > 0,
  };
  routes.push({
    pathPattern: fullPath,
    routeType,
    routeKind: analyzed.routeKind,
    fileRef,
    parentIndex,
    data,
    priority: computePriority(analyzed.routeKind, depth, isIndex, isRoot),
  });
  return routes.length - 1;
}

function walkCalls(
  elements: readonly t.Expression[],
  helpers: ReadonlyMap<string, HelperKind>,
  variables: ReadonlyMap<string, t.ArrayExpression>,
  routes: FrameworkRoute[],
  parentIndex: number | null,
  parentPath: string,
): void {
  for (const element of elements) {
    const node = unwrapExpression(element);
    if (!node) {
      continue;
    }
    // A bare identifier referencing an array variable of route calls.
    if (t.isIdentifier(node)) {
      const target = variables.get(node.name);
      if (target) {
        walkCalls(
          target.elements.filter(
            (entry): entry is t.Expression =>
              entry !== null && !t.isSpreadElement(entry),
          ),
          helpers,
          variables,
          routes,
          parentIndex,
          parentPath,
        );
      }
      continue;
    }
    if (!t.isCallExpression(node) || !t.isIdentifier(node.callee)) {
      continue;
    }
    const kind = helpers.get(node.callee.name);
    if (!kind) {
      continue;
    }
    if (kind === "prefix") {
      const prefixPath = stringArg(node.arguments[0]);
      const childPath =
        prefixPath === null
          ? parentPath
          : joinRoutePath(parentPath, prefixPath);
      walkCalls(
        arrayArg(node.arguments[1], variables),
        helpers,
        variables,
        routes,
        parentIndex,
        childPath,
      );
      continue;
    }
    if (kind === "route") {
      const rawPath = stringArg(node.arguments[0]);
      const fileRef = stringArg(node.arguments[1]);
      // A non-literal path cannot be resolved statically; emitting the
      // parent path would shadow the parent row with a duplicate.
      if (fileRef === null || rawPath === null) {
        continue;
      }
      const ownIndex = addFrameworkRoute(
        routes,
        parentIndex,
        parentPath,
        rawPath,
        "route",
        fileRef,
      );
      // Children sit in arg 3 when an options object occupies arg 2
      // (`route(path, file, { id }, children)`); fall back to arg 2.
      const childArgs = arrayArg(node.arguments[3], variables);
      walkCalls(
        childArgs.length > 0
          ? childArgs
          : arrayArg(node.arguments[2], variables),
        helpers,
        variables,
        routes,
        ownIndex,
        routes[ownIndex]?.pathPattern ?? parentPath,
      );
      continue;
    }
    // `index(file, children?)` and `layout(file, children?)` keep the
    // parent path; layout children parent onto the layout row itself.
    const fileRef = stringArg(node.arguments[0]);
    if (fileRef === null) {
      continue;
    }
    const ownIndex = addFrameworkRoute(
      routes,
      parentIndex,
      parentPath,
      null,
      kind,
      fileRef,
    );
    // Children sit in arg 2 when an options object occupies arg 1
    // (`index(file, options, children)`); fall back to arg 1.
    const childArgs = arrayArg(node.arguments[2], variables);
    walkCalls(
      childArgs.length > 0
        ? childArgs
        : arrayArg(node.arguments[1], variables),
      helpers,
      variables,
      routes,
      ownIndex,
      routes[ownIndex]?.pathPattern ?? parentPath,
    );
  }
}

/**
 * Extract framework-mode routes from a `routes.ts` source: the default
 * export array of `route()` / `index()` / `layout()` / `prefix()` calls.
 * Returns an empty array when the source declares none.
 */
export function extractFrameworkRoutes(
  source: string,
): FrameworkRoute[] {
  const ast = parseSource(source);
  if (!ast) {
    return [];
  }
  const variables = new Map<string, t.ArrayExpression>();
  walkAst(ast, [], (node) => {
    if (
      t.isVariableDeclarator(node) &&
      t.isIdentifier(node.id) &&
      node.init
    ) {
      const init = unwrapExpression(node.init);
      if (init && t.isArrayExpression(init)) {
        variables.set(node.id.name, init);
      }
    }
  });

  let declaration: t.Node | null = null;
  for (const statement of ast.program.body) {
    if (t.isExportDefaultDeclaration(statement)) {
      declaration = statement.declaration;
    }
  }
  if (declaration === null) {
    return [];
  }
  const helpers = helperKindsByLocalName(ast);
  const routes: FrameworkRoute[] = [];
  walkCalls(
    arrayArg(declaration, variables),
    helpers,
    variables,
    routes,
    null,
    "",
  );
  return routes;
}
