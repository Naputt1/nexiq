import * as parser from "@babel/parser";
import * as t from "@babel/types";
import type { RouteLinkType } from "@nexiq/shared";

/** A navigation reference found in a single source file. */
export interface ExtractedLink {
  pathPattern: string | null;
  linkType: RouteLinkType;
  line: number;
  column: number;
  entityName: string | null;
}

/** Route-definition metadata of a single source file. */
export interface ExtractedFileMeta {
  /** Default export's declaration name, for component symbol resolution. */
  defaultExportName: string | null;
  /** Component named in `createFileRoute(...)({ component: X })`, if any. */
  routeComponentName: string | null;
  /** True when a `createFileRoute` options object declares a `loader`. */
  hasLoader: boolean;
}

/** A code-based route definition (`createRootRoute`/`createRoute`) in a file. */
export interface ExtractedCodeRoute {
  /** Local variable the call is assigned to (null for anonymous routes). */
  name: string | null;
  /** The factory called: `createRootRoute` or `createRoute`. */
  factory: "createRootRoute" | "createRoute";
  /** Raw `path` prop string; null when the prop is absent. */
  path: string | null;
  /** Identifier passed as `component`, if any. */
  componentName: string | null;
  /** Identifier returned by `getParentRoute: () => X`, if any. */
  parentName: string | null;
  /** True when the options object declares a `loader`. */
  hasLoader: boolean;
  /** 0-based definition order within the file. */
  index: number;
}

export interface ExtractedSource {
  links: ExtractedLink[];
  meta: ExtractedFileMeta;
  /** Code-based route definitions, in definition order. */
  codeRoutes: ExtractedCodeRoute[];
}

interface NavigateBinding {
  name: string;
  /** Ancestor chain where the binding is declared (scope chain). */
  scope: t.Node[];
}

const ROUTER_MODULE_PREFIX = "@tanstack/react-router";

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

/** Identifier returned by a `getParentRoute: () => X` arrow, if any. */
function parentRouteName(value: t.Node | null): string | null {
  const node = unwrapExpression(value);
  if (!node || !t.isArrowFunctionExpression(node)) {
    return null;
  }
  const body = unwrapExpression(node.body);
  if (t.isIdentifier(body)) {
    return body.name;
  }
  if (t.isBlockStatement(body)) {
    for (const statement of body.body) {
      if (t.isReturnStatement(statement)) {
        const returned = unwrapExpression(statement.argument);
        if (returned && t.isIdentifier(returned)) {
          return returned.name;
        }
        return null;
      }
    }
  }
  return null;
}

/** Read one code-based factory call into a route definition record. */
function codeRouteFromCall(
  name: string,
  factory: ExtractedCodeRoute["factory"],
  call: t.CallExpression,
  index: number,
): ExtractedCodeRoute {
  const options = unwrapExpression(call.arguments[0] ?? null);
  const object = options && t.isObjectExpression(options) ? options : null;
  return {
    name,
    factory,
    path: object ? literalString(objectProperty(object, "path")) : null,
    componentName: object
      ? componentNameFromValue(objectProperty(object, "component"))
      : null,
    parentName: object
      ? parentRouteName(objectProperty(object, "getParentRoute"))
      : null,
    hasLoader: object ? objectProperty(object, "loader") !== null : false,
    index,
  };
}

/** Extract a link target: a literal, or `{ to: "..." }` / `{ pathname: "..." }`. */
function pathPatternFromValue(value: t.Node | null): string | null {
  const node = unwrapExpression(value);
  if (!node) {
    return null;
  }
  if (t.isObjectExpression(node)) {
    const to = literalString(objectProperty(node, "to"));
    if (to !== null) {
      return to;
    }
    return literalString(objectProperty(node, "pathname"));
  }
  return literalString(node);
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
    if (t.isFunctionExpression(node)) {
      return node.id?.name ?? null;
    }
    // Anonymous arrow/callback: keep walking to the enclosing named entity
    // so links inside `onClick={() => navigate(...)}` still attribute to the
    // component that renders them.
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

function importedName(node: t.ImportSpecifier["imported"]): string | null {
  if (t.isIdentifier(node)) {
    return node.name;
  }
  if (t.isStringLiteral(node)) {
    return node.value;
  }
  return null;
}

interface RouterBindings {
  linkTags: Set<string>;
  navigateHooks: Set<string>;
  routeFactories: Set<string>;
  /** Local names bound to the code-based `createRoute` factory. */
  routeCreators: Set<string>;
  /** Local names bound to the code-based `createRootRoute` factory. */
  rootRouteCreators: Set<string>;
}

function collectBindings(ast: t.File): RouterBindings {
  const bindings: RouterBindings = {
    linkTags: new Set(["Link"]),
    navigateHooks: new Set(["useNavigate"]),
    routeFactories: new Set(["createFileRoute"]),
    routeCreators: new Set(["createRoute"]),
    rootRouteCreators: new Set(["createRootRoute"]),
  };
  walk(ast, [], (node) => {
    if (!t.isImportDeclaration(node)) {
      return;
    }
    if (!node.source.value.startsWith(ROUTER_MODULE_PREFIX)) {
      return;
    }
    for (const specifier of node.specifiers) {
      if (!t.isImportSpecifier(specifier)) {
        continue;
      }
      const imported = importedName(specifier.imported);
      if (imported === "Link") {
        bindings.linkTags.add(specifier.local.name);
      } else if (imported === "useNavigate") {
        bindings.navigateHooks.add(specifier.local.name);
      } else if (imported === "createFileRoute") {
        bindings.routeFactories.add(specifier.local.name);
      } else if (imported === "createRoute") {
        bindings.routeCreators.add(specifier.local.name);
      } else if (imported === "createRootRoute") {
        bindings.rootRouteCreators.add(specifier.local.name);
      }
    }
  });
  return bindings;
}

function defaultExportName(ast: t.File): string | null {
  let name: string | null = null;
  walk(ast, [], (node) => {
    if (name !== null || !t.isExportDefaultDeclaration(node)) {
      return;
    }
    const declaration = node.declaration;
    if (
      (t.isFunctionDeclaration(declaration) || t.isClassDeclaration(declaration)) &&
      declaration.id
    ) {
      name = declaration.id.name;
      return;
    }
    const expression = unwrapExpression(declaration);
    if (expression && t.isIdentifier(expression)) {
      name = expression.name;
    }
  });
  return name;
}

/**
 * Parse one source file and extract its route-definition metadata, every
 * navigation link (`<Link to>` and `useNavigate`-driven calls from
 * @tanstack/react-router) it contains and its code-based route definitions
 * (`createRootRoute`/`createRoute` calls assigned to local variables).
 * Returns null when the source cannot be parsed at all.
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

  const bindings = collectBindings(ast);
  const meta: ExtractedFileMeta = {
    defaultExportName: defaultExportName(ast),
    routeComponentName: null,
    hasLoader: false,
  };
  const links: ExtractedLink[] = [];
  const codeRoutes: ExtractedCodeRoute[] = [];
  const navigateBindings: NavigateBinding[] = [];

  walk(ast, [], (node, ancestors) => {
    if (t.isVariableDeclarator(node)) {
      const init = unwrapExpression(node.init);
      if (
        t.isIdentifier(node.id) &&
        init &&
        t.isCallExpression(init) &&
        t.isIdentifier(init.callee)
      ) {
        if (bindings.navigateHooks.has(init.callee.name)) {
          navigateBindings.push({
            name: node.id.name,
            scope: ancestors.filter(
              (ancestor) => !t.isVariableDeclaration(ancestor),
            ),
          });
        } else if (bindings.rootRouteCreators.has(init.callee.name)) {
          codeRoutes.push(
            codeRouteFromCall(
              node.id.name,
              "createRootRoute",
              init,
              codeRoutes.length,
            ),
          );
        } else if (bindings.routeCreators.has(init.callee.name)) {
          codeRoutes.push(
            codeRouteFromCall(
              node.id.name,
              "createRoute",
              init,
              codeRoutes.length,
            ),
          );
        }
      }
      return;
    }
    if (t.isJSXElement(node)) {
      const tag = jsxTagName(node.openingElement.name);
      if (tag === null || !bindings.linkTags.has(tag)) {
        return;
      }
      const toAttribute = findJsxAttribute(node.openingElement, "to");
      addLink(
        links,
        toAttribute ? pathPatternFromValue(toAttribute.value ?? null) : null,
        "Link",
        node,
        ancestors,
      );
      return;
    }
    if (!t.isCallExpression(node)) {
      return;
    }
    // Route factories chain: `createFileRoute("/x")({ component, loader })` —
    // the options object hangs on the outer call whose callee is itself the
    // factory call. Resolve the innermost factory and read the outermost
    // call's last argument.
    let factoryCall = node;
    while (t.isCallExpression(factoryCall.callee)) {
      factoryCall = factoryCall.callee;
    }
    const isRouteFactory =
      t.isIdentifier(factoryCall.callee) &&
      bindings.routeFactories.has(factoryCall.callee.name);
    if (isRouteFactory) {
      const options = unwrapExpression(
        node.arguments[node.arguments.length - 1] ?? null,
      );
      if (options && t.isObjectExpression(options)) {
        if (objectProperty(options, "loader") !== null) {
          meta.hasLoader = true;
        }
        if (meta.routeComponentName === null) {
          meta.routeComponentName = componentNameFromValue(
            objectProperty(options, "component"),
          );
        }
      }
      return;
    }
    if (!t.isIdentifier(node.callee)) {
      return;
    }
    const name = node.callee.name;
    const isNavigateFn = navigateBindings.some(
      (binding) =>
        binding.name === name && isPrefix(binding.scope, ancestors),
    );
    if (!isNavigateFn) {
      return;
    }
    addLink(
      links,
      pathPatternFromValue(node.arguments[0] ?? null),
      "useNavigate",
      node,
      ancestors,
    );
  });

  return { links, meta, codeRoutes };
}
