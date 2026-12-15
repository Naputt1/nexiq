import * as t from "@babel/types";
import type {
  RouteData,
  RouteKind,
  RouteLinkType,
  RouteType,
} from "@nexiq/shared";
import {
  analyzePath,
  componentNameFromValue,
  computePriority,
  enclosingEntityName,
  findJsxAttribute,
  importedName,
  isPrefix,
  joinRoutePath,
  jsxTagName,
  literalString,
  nodePosition,
  objectProperty,
  parseSource,
  unwrapExpression,
  walkAst,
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

/**
 * Path string from a JSX attribute value. Template literals join their
 * quasis with `:param` placeholders for interpolations, so
 * `` `${url}/pl/:postid` `` becomes `/:param/pl/:postid` (after joining)
 * instead of being dropped as non-literal.
 */
function jsxPathString(value: t.Node | null): string | null {
  const node = unwrapExpression(value);
  if (!node) {
    return null;
  }
  if (t.isTemplateLiteral(node)) {
    return node.quasis
      .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
      .join(":param");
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
    visitJsxRouteNode(child, parent, routes);
  }
}

/**
 * Visit one node inside a `<Routes>` element. Descends through fragments,
 * expression containers (`{cond ? <Route/> : null}`, `{cond && <Route/>}`),
 * arrays, and wrapper elements (providers, divs, custom components), which
 * are pathless: nested routes keep the nearest `<Route>` ancestor as parent.
 */
function visitJsxRouteNode(
  node: t.Node,
  parent: RouteParent,
  routes: ExtractedRoute[],
): void {
  if (t.isJSXFragment(node)) {
    extractJsxRoutes(node.children, parent, routes);
    return;
  }
  if (t.isJSXExpressionContainer(node)) {
    visitJsxRouteNode(node.expression, parent, routes);
    return;
  }
  if (t.isJSXElement(node)) {
    const tag = jsxTagName(node.openingElement.name);
    if (tag === "Route") {
      const pathAttribute = findJsxAttribute(node.openingElement, "path");
      const indexAttribute = findJsxAttribute(node.openingElement, "index");
      const rawPath = pathAttribute
        ? jsxPathString(pathAttribute.value ?? null)
        : null;
      if (pathAttribute && rawPath === null) {
        // Dynamic path expression: not statically resolvable — descend
        // into children without inventing a route for this element.
        extractJsxRoutes(node.children, parent, routes);
        return;
      }
      const isIndex = indexAttribute !== null && isTruthyIndex(indexAttribute);
      const elementAttribute = findJsxAttribute(
        node.openingElement,
        "element",
      );
      const componentName = elementAttribute
        ? componentNameFromValue(elementAttribute.value ?? null)
        : null;
      const index = addRoute(routes, parent, rawPath, isIndex, componentName);
      extractJsxRoutes(
        node.children,
        { index, path: routes[index]?.pathPattern ?? parent.path },
        routes,
      );
      return;
    }
    extractJsxRoutes(node.children, parent, routes);
    return;
  }
  if (t.isConditionalExpression(node)) {
    visitJsxRouteNode(node.consequent, parent, routes);
    visitJsxRouteNode(node.alternate, parent, routes);
    return;
  }
  if (t.isLogicalExpression(node)) {
    visitJsxRouteNode(node.right, parent, routes);
    return;
  }
  if (t.isArrayExpression(node)) {
    for (const element of node.elements) {
      if (element) {
        visitJsxRouteNode(element, parent, routes);
      }
    }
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
    visitJsxRouteNodeV5(child, routes);
  }
}

function addRouteFromElementV5(
  element: t.JSXElement,
  routes: ExtractedRoute[],
): void {
  const pathAttribute = findJsxAttribute(element.openingElement, "path");
  if (
    !pathAttribute &&
    element.openingElement.attributes.some((attribute) =>
      t.isJSXSpreadAttribute(attribute),
    )
  ) {
    // `<Route {...props}>`: the path arrives via spread props (wrapper
    // components like LoggedInRoute), so it is not statically knowable here.
    // Emitting a catch-all would invent a route.
    return;
  }
  const resolvedPath = pathAttribute
    ? jsxPathString(pathAttribute.value ?? null)
    : null;
  if (pathAttribute && resolvedPath === null) {
    // Dynamic path expression (`path={url}`, `path={'/' + x}`): not
    // statically resolvable — skip instead of inventing a catch-all.
    // Only a truly absent path attribute is a v5 catch-all.
    return;
  }
  const rawPath = resolvedPath ?? "*";
  const componentAttribute =
    findJsxAttribute(element.openingElement, "component") ??
    findJsxAttribute(element.openingElement, "element");
  const componentName = componentAttribute
    ? componentNameFromValue(componentAttribute.value ?? null)
    : null;
  addRouteV5(routes, rawPath, componentName);
}

/**
 * Visit one node inside a v5 `<Switch>`. Descends through fragments,
 * expression containers (ternary/&&-guarded `<Route>`s are common in v5
 * codebases), arrays, and wrapper elements.
 */
function visitJsxRouteNodeV5(node: t.Node, routes: ExtractedRoute[]): void {
  if (t.isJSXFragment(node)) {
    extractJsxRoutesV5(node.children, routes);
    return;
  }
  if (t.isJSXExpressionContainer(node)) {
    visitJsxRouteNodeV5(node.expression, routes);
    return;
  }
  if (t.isJSXElement(node)) {
    const tag = jsxTagName(node.openingElement.name);
    if (tag === "Route") {
      addRouteFromElementV5(node, routes);
      return;
    }
    extractJsxRoutesV5(node.children, routes);
    return;
  }
  if (t.isConditionalExpression(node)) {
    visitJsxRouteNodeV5(node.consequent, routes);
    visitJsxRouteNodeV5(node.alternate, routes);
    return;
  }
  if (t.isLogicalExpression(node)) {
    visitJsxRouteNodeV5(node.right, routes);
    return;
  }
  if (t.isArrayExpression(node)) {
    for (const element of node.elements) {
      if (element) {
        visitJsxRouteNodeV5(element, routes);
      }
    }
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
    if (!isIndex && rawPath === null) {
      // Non-literal path on a non-index route object: emitting a row
      // would duplicate the parent path. Descend with parent unchanged.
      const dynamicChildren = arrayElements(
        objectProperty(node, "children"),
        variables,
      );
      if (dynamicChildren) {
        extractRouteObjects(dynamicChildren, parent, routes, variables);
      }
      continue;
    }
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
    ...nodePosition(node),
    entityName: enclosingEntityName(ancestors, { walkPastAnonymous: false }),
  });
}

interface NavigateBinding {
  name: string;
  /** Ancestor chain where the binding is declared (scope chain). */
  scope: t.Node[];
}

function isTruthyIndex(attribute: t.JSXAttribute): boolean {
  if (attribute.value == null) {
    return true;
  }
  const node = unwrapExpression(attribute.value);
  return t.isBooleanLiteral(node) && node.value;
}

/**
 * Parse one source file and extract every route declaration and navigation
 * link it contains. Returns null when the source cannot be parsed at all.
 */
export function extractSource(code: string): ExtractedSource | null {
  const ast = parseSource(code);
  if (!ast) {
    return null;
  }

  const routes: ExtractedRoute[] = [];
  const links: ExtractedLink[] = [];
  const variables = new Map<string, t.ArrayExpression>();
  const navigateHookNames = new Set<string>(["useNavigate"]);
  const navigateBindings: NavigateBinding[] = [];

  walkAst(ast, [], (node, ancestors) => {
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

  walkAst(ast, [], (node, ancestors) => {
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
      if (tag === "Route") {
        // Standalone v5 `<Route>` outside any `<Switch>`/`<Routes>` (e.g.
        // `<Router><Route path='/' component={Root}/></Router>`). Routes
        // inside a container are emitted by the container handlers above;
        // the ancestor check prevents double-counting since walkAst still
        // descends into them.
        const insideContainer = ancestors.some(
          (ancestor) =>
            t.isJSXElement(ancestor) &&
            (jsxTagName(ancestor.openingElement.name) === "Routes" ||
              jsxTagName(ancestor.openingElement.name) === "Switch"),
        );
        if (!insideContainer) {
          addRouteFromElementV5(node, routes);
        }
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
