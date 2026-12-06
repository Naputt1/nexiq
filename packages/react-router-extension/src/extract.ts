import * as parser from "@babel/parser";
import * as t from "@babel/types";
import type {
  RouteData,
  RouteKind,
  RouteLinkType,
  RouteType,
} from "@nexiq/shared";
import {
  analyzePath,
  computePriority,
  joinRoutePath,
} from "@nexiq/extension-sdk";

/** A route found in a single source file, before ids and db ids resolve. */
export interface ExtractedRoute {
  pathPattern: string;
  routeType: RouteType;
  routeKind: RouteKind;
  componentName: string | null;
  /** Index into the same file's routes array, null for a top-level route. */
  parentIndex: number | null;
  data: RouteData;
  priority: number;
}

/** A navigation reference found in a single source file. */
export interface ExtractedLink {
  pathPattern: string | null;
  linkType: RouteLinkType;
  line: number;
  column: number;
  entityName: string | null;
}

export interface ExtractedSource {
  routes: ExtractedRoute[];
  links: ExtractedLink[];
}

interface RouteParent {
  index: number | null;
  path: string;
}

const DATA_ROUTER_FUNCTIONS = new Set([
  "createBrowserRouter",
  "createHashRouter",
  "useRoutes",
]);

function isNode(value: unknown): value is t.Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/** Depth-first walk over every AST child, tracking the ancestor chain. */
function walk(
  node: t.Node,
  ancestors: t.Node[],
  visit: (node: t.Node, ancestors: t.Node[]) => void,
): void {
  visit(node, ancestors);
  ancestors.push(node);
  const record = node as unknown as Record<string, unknown>;
  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          walk(item, ancestors, visit);
        }
      }
    } else if (isNode(value)) {
      walk(value, ancestors, visit);
    }
  }
  ancestors.pop();
}

/** Unwrap containers/type-only expressions to reach the meaningful node. */
function unwrapExpression(value: t.Node | null | undefined): t.Node | null {
  if (!value) {
    return null;
  }
  if (t.isJSXExpressionContainer(value)) {
    return unwrapExpression(value.expression);
  }
  if (
    t.isParenthesizedExpression(value) ||
    t.isTSAsExpression(value) ||
    t.isTSSatisfiesExpression(value)
  ) {
    return unwrapExpression(value.expression);
  }
  return value;
}

function literalString(value: t.Node | null): string | null {
  const node = unwrapExpression(value);
  if (!node) {
    return null;
  }
  if (t.isStringLiteral(node)) {
    return node.value;
  }
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function propertyName(key: t.Node): string | null {
  if (t.isIdentifier(key)) {
    return key.name;
  }
  if (t.isStringLiteral(key)) {
    return key.value;
  }
  return null;
}

function objectProperty(node: t.ObjectExpression, name: string): t.Node | null {
  for (const property of node.properties) {
    if (t.isObjectProperty(property) && propertyName(property.key) === name) {
      return property.value;
    }
  }
  return null;
}

function findJsxAttribute(
  node: t.JSXOpeningElement,
  name: string,
): t.JSXAttribute | null {
  for (const attribute of node.attributes) {
    if (t.isJSXAttribute(attribute) && attribute.name.name === name) {
      return attribute;
    }
  }
  return null;
}

function jsxTagName(node: t.JSXOpeningElement["name"]): string | null {
  if (t.isJSXIdentifier(node)) {
    return node.name;
  }
  if (t.isJSXMemberExpression(node)) {
    return `${jsxTagName(node.object) ?? ""}.${node.property.name}`;
  }
  return null;
}

function componentNameFromValue(value: t.Node | null): string | null {
  const node = unwrapExpression(value);
  if (!node) {
    return null;
  }
  if (t.isJSXElement(node)) {
    return jsxTagName(node.openingElement.name);
  }
  if (t.isIdentifier(node)) {
    return node.name;
  }
  return null;
}

function pathPatternFromValue(value: t.Node | null): string | null {
  const node = unwrapExpression(value);
  if (!node) {
    return null;
  }
  if (t.isObjectExpression(node)) {
    return literalString(objectProperty(node, "pathname"));
  }
  return literalString(node);
}

function arrayElements(
  value: t.Node | null,
  variables: Map<string, t.ArrayExpression>,
): t.Node[] | null {
  const node = unwrapExpression(value);
  if (!node) {
    return null;
  }
  const target = t.isIdentifier(node) ? variables.get(node.name) : node;
  if (!target || !t.isArrayExpression(target)) {
    return null;
  }
  return target.elements.filter(
    (element): element is t.Expression | t.SpreadElement => element !== null,
  );
}

function addRoute(
  routes: ExtractedRoute[],
  parent: RouteParent,
  rawPath: string | null,
  isIndex: boolean,
  componentName: string | null,
): number {
  const fullPath = joinRoutePath(parent.path, isIndex ? null : rawPath);
  const analyzed = analyzePath(fullPath);
  const isRoot = parent.index === null && fullPath === "/";
  const routeType: RouteType = isRoot ? "root" : "route";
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
    componentName,
    parentIndex: parent.index,
    data,
    priority: computePriority(analyzed.routeKind, depth, isIndex, isRoot),
  });
  return routes.length - 1;
}

function extractJsxRoutes(
  children: readonly t.Node[],
  parent: RouteParent,
  routes: ExtractedRoute[],
): void {
  for (const child of children) {
    if (t.isJSXFragment(child)) {
      extractJsxRoutes(child.children, parent, routes);
      continue;
    }
    if (!t.isJSXElement(child)) {
      continue;
    }
    const tag = jsxTagName(child.openingElement.name);
    if (tag === "Fragment" || tag === "React.Fragment") {
      extractJsxRoutes(child.children, parent, routes);
      continue;
    }
    if (tag !== "Route") {
      continue;
    }
    const pathAttribute = findJsxAttribute(child.openingElement, "path");
    const indexAttribute = findJsxAttribute(child.openingElement, "index");
    const rawPath = pathAttribute
      ? literalString(pathAttribute.value ?? null)
      : null;
    const isIndex = indexAttribute !== null && isTruthyIndex(indexAttribute);
    const elementAttribute = findJsxAttribute(child.openingElement, "element");
    const componentName = elementAttribute
      ? componentNameFromValue(elementAttribute.value ?? null)
      : null;
    const index = addRoute(routes, parent, rawPath, isIndex, componentName);
    extractJsxRoutes(
      child.children,
      { index, path: routes[index]?.pathPattern ?? parent.path },
      routes,
    );
  }
}

/**
 * Add one React Router v5 route. v5 `<Route>` paths are full paths (no
 * nesting), so every route is top-level with type "page" — including "/" and
 * pathless catch-alls, which v5 normalizes to "/*".
 */
function addRouteV5(
  routes: ExtractedRoute[],
  rawPath: string,
  componentName: string | null,
): void {
  const fullPath = joinRoutePath("/", rawPath);
  const analyzed = analyzePath(fullPath);
  const depth = analyzed.segmentNames.length + analyzed.dynamicParams.length;
  const data: RouteData = {
    fullPath,
    segmentNames: analyzed.segmentNames,
    dynamicParams: analyzed.dynamicParams,
    hasParams: analyzed.dynamicParams.length > 0,
  };
  routes.push({
    pathPattern: fullPath,
    routeType: "page",
    routeKind: analyzed.routeKind,
    componentName,
    parentIndex: null,
    data,
    priority: computePriority(analyzed.routeKind, depth, false, false),
  });
}

/**
 * Walk the children of a v5 `<Switch>`, emitting one flat route per v5
 * `<Route>`. v5 routes use `component`/`render`/`children` instead of
 * `element`, never nest, and a missing `path` is a catch-all. `exact` and
 * `strict` only affect matching, not the pattern, so they are ignored.
 */
function extractJsxRoutesV5(
  children: readonly t.Node[],
  routes: ExtractedRoute[],
): void {
  for (const child of children) {
    if (t.isJSXFragment(child)) {
      extractJsxRoutesV5(child.children, routes);
      continue;
    }
    if (!t.isJSXElement(child)) {
      continue;
    }
    const tag = jsxTagName(child.openingElement.name);
    if (tag === "Fragment" || tag === "React.Fragment") {
      extractJsxRoutesV5(child.children, routes);
      continue;
    }
    if (tag !== "Route") {
      continue;
    }
    const pathAttribute = findJsxAttribute(child.openingElement, "path");
    const rawPath = pathAttribute
      ? (literalString(pathAttribute.value ?? null) ?? "*")
      : "*";
    const componentAttribute = findJsxAttribute(
      child.openingElement,
      "component",
    );
    const componentName = componentAttribute
      ? componentNameFromValue(componentAttribute.value ?? null)
      : null;
    addRouteV5(routes, rawPath, componentName);
  }
}

function extractRouteObjects(
  nodes: readonly t.Node[],
  parent: RouteParent,
  routes: ExtractedRoute[],
  variables: Map<string, t.ArrayExpression>,
): void {
  for (const node of nodes) {
    if (!t.isObjectExpression(node)) {
      continue;
    }
    const rawPath = literalString(objectProperty(node, "path"));
    const indexValue = unwrapExpression(objectProperty(node, "index"));
    const isIndex = t.isBooleanLiteral(indexValue) && indexValue.value;
    const componentName = componentNameFromValue(
      objectProperty(node, "element"),
    );
    const index = addRoute(routes, parent, rawPath, isIndex, componentName);
    const children = arrayElements(objectProperty(node, "children"), variables);
    if (children) {
      extractRouteObjects(
        children,
        { index, path: routes[index]?.pathPattern ?? parent.path },
        routes,
        variables,
      );
    }
  }
}

function enclosingEntityName(ancestors: readonly t.Node[]): string | null {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const node = ancestors[index];
    if (!node || !t.isFunction(node)) {
      continue;
    }
    if (t.isFunctionDeclaration(node)) {
      return node.id?.name ?? null;
    }
    if (t.isClassMethod(node) || t.isObjectMethod(node)) {
      return propertyName(node.key);
    }
    const parent = ancestors[index - 1];
    if (parent && t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) {
      return parent.id.name;
    }
    if (parent && t.isObjectProperty(parent)) {
      return propertyName(parent.key);
    }
    return t.isFunctionExpression(node) ? (node.id?.name ?? null) : null;
  }
  return null;
}

function addLink(
  links: ExtractedLink[],
  pathPattern: string | null,
  linkType: RouteLinkType,
  node: t.Node,
  ancestors: readonly t.Node[],
): void {
  links.push({
    pathPattern,
    linkType,
    line: node.loc?.start.line ?? 0,
    column: node.loc?.start.column ?? 0,
    entityName: enclosingEntityName(ancestors),
  });
}

interface NavigateBinding {
  name: string;
  /** Ancestor chain where the binding is declared (scope chain). */
  scope: t.Node[];
}

function isPrefix(prefix: readonly t.Node[], chain: readonly t.Node[]): boolean {
  if (prefix.length > chain.length) {
    return false;
  }
  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== chain[index]) {
      return false;
    }
  }
  return true;
}

function isTruthyIndex(attribute: t.JSXAttribute): boolean {
  if (attribute.value == null) {
    return true;
  }
  const node = unwrapExpression(attribute.value);
  return t.isBooleanLiteral(node) && node.value;
}

function importedName(
  node: t.ImportSpecifier["imported"],
): string | null {
  if (t.isIdentifier(node)) {
    return node.name;
  }
  if (t.isStringLiteral(node)) {
    return node.value;
  }
  return null;
}

/**
 * Parse one source file and extract every route declaration and navigation
 * link it contains. Returns null when the source cannot be parsed at all.
 */
export function extractSource(code: string): ExtractedSource | null {
  let ast: t.File;
  try {
    ast = parser.parse(code, {
      sourceType: "module",
      plugins: ["typescript", "jsx"],
      errorRecovery: true,
    });
  } catch {
    return null;
  }

  const routes: ExtractedRoute[] = [];
  const links: ExtractedLink[] = [];
  const variables = new Map<string, t.ArrayExpression>();
  const navigateHookNames = new Set<string>(["useNavigate"]);
  const navigateBindings: NavigateBinding[] = [];

  walk(ast, [], (node, ancestors) => {
    if (t.isImportDeclaration(node)) {
      if (!node.source.value.startsWith("react-router")) {
        return;
      }
      for (const specifier of node.specifiers) {
        if (
          t.isImportSpecifier(specifier) &&
          importedName(specifier.imported) === "useNavigate"
        ) {
          navigateHookNames.add(specifier.local.name);
        }
      }
      return;
    }
    if (!t.isVariableDeclarator(node)) {
      return;
    }
    const init = unwrapExpression(node.init);
    if (!t.isIdentifier(node.id) || !init) {
      return;
    }
    if (t.isArrayExpression(init)) {
      variables.set(node.id.name, init);
    }
    if (
      t.isCallExpression(init) &&
      t.isIdentifier(init.callee) &&
      navigateHookNames.has(init.callee.name)
    ) {
      navigateBindings.push({
        name: node.id.name,
        scope: ancestors.filter(
          (ancestor) => !t.isVariableDeclaration(ancestor),
        ),
      });
    }
  });

  walk(ast, [], (node, ancestors) => {
    if (t.isJSXElement(node)) {
      const tag = jsxTagName(node.openingElement.name);
      if (tag === "Routes") {
        extractJsxRoutes(node.children, { index: null, path: "/" }, routes);
        return;
      }
      if (tag === "Switch") {
        extractJsxRoutesV5(node.children, routes);
        return;
      }
      if (tag !== "Link" && tag !== "Navigate") {
        return;
      }
      const toAttribute = findJsxAttribute(node.openingElement, "to");
      addLink(
        links,
        toAttribute ? pathPatternFromValue(toAttribute.value ?? null) : null,
        tag === "Link" ? "Link" : "redirect",
        node,
        ancestors,
      );
      return;
    }
    if (!t.isCallExpression(node) || !t.isIdentifier(node.callee)) {
      return;
    }
    const name = node.callee.name;
    if (DATA_ROUTER_FUNCTIONS.has(name)) {
      const elements = arrayElements(node.arguments[0] ?? null, variables);
      if (elements) {
        extractRouteObjects(
          elements,
          { index: null, path: "/" },
          routes,
          variables,
        );
      }
      return;
    }
    const isNavigateFn = navigateBindings.some(
      (binding) =>
        binding.name === name && isPrefix(binding.scope, ancestors),
    );
    if (!isNavigateFn && name !== "navigate") {
      return;
    }
    addLink(
      links,
      pathPatternFromValue(node.arguments[0] ?? null),
      isNavigateFn ? "useNavigate" : "navigate",
      node,
      ancestors,
    );
  });

  return { routes, links };
}
