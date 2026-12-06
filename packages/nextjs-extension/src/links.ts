import * as parser from "@babel/parser";
import * as t from "@babel/types";
import type { RouteLinkType } from "@nexiq/shared";

/**
 * A navigation link detected in one source file, before entity and route
 * resolution. `entityName` is the name of the component/function the link
 * appears in (used later to resolve `from_entity_id`); `pathPattern` is the
 * literal href target or null when the href is dynamic.
 */
export interface ExtractedLink {
  pathPattern: string | null;
  linkType: RouteLinkType;
  line: number;
  column: number;
  entityName: string | null;
}

/** Link extraction result for one source file. */
export interface ExtractedLinks {
  links: ExtractedLink[];
}

const LINK_MODULE = "next/link";
const NAVIGATION_MODULE = "next/navigation";

/** Local names bound to the `Link` component, keyed by their import source. */
interface Bindings {
  linkTags: string[];
  routerHooks: string[];
  redirects: string[];
}

type Visit = (node: t.Node, ancestors: t.Node[]) => void;

function isNode(value: unknown): value is t.Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

/** Depth-first walk over the full Babel AST, reporting every node with its ancestor chain. */
function walk(node: t.Node, ancestors: t.Node[], visit: Visit): void {
  visit(node, ancestors);
  const keys = t.VISITOR_KEYS[node.type];
  if (!keys) {
    return;
  }
  for (const key of keys) {
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child)) {
          walk(child, [...ancestors, node], visit);
        }
      }
    } else if (isNode(value)) {
      walk(value, [...ancestors, node], visit);
    }
  }
}

function unwrapExpression(node: t.Node): t.Node {
  let current = node;
  while (
    t.isJSXExpressionContainer(current) ||
    t.isParenthesizedExpression(current) ||
    t.isTSAsExpression(current) ||
    t.isTSSatisfiesExpression(current) ||
    t.isTSNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * String value of a literal href expression: string literals and template
 * literals without interpolation. Template literals with expressions resolve
 * to null (the target is dynamic), matching the sibling scanners.
 */
function literalString(node: t.Node | null | undefined): string | null {
  if (node === null || node === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(node);
  if (t.isStringLiteral(unwrapped)) {
    return unwrapped.value;
  }
  if (t.isTemplateLiteral(unwrapped) && unwrapped.expressions.length === 0) {
    return unwrapped.quasis[0]?.value.cooked ?? null;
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
    if (
      t.isObjectProperty(property) &&
      (t.isIdentifier(property.key) || t.isStringLiteral(property.key)) &&
      propertyName(property.key) === name
    ) {
      return property.value;
    }
  }
  return null;
}

function findJsxAttribute(
  openingElement: t.JSXOpeningElement,
  name: string,
): t.Node | null {
  for (const attribute of openingElement.attributes) {
    if (
      t.isJSXAttribute(attribute) &&
      t.isJSXIdentifier(attribute.name) &&
      attribute.name.name === name
    ) {
      return attribute.value ?? null;
    }
  }
  return null;
}

/** Tag name of a JSX element: `Link`, `Link.Button`, `ns:Link`. */
function jsxTagName(openingElement: t.JSXOpeningElement): string | null {
  const name = openingElement.name;
  if (t.isJSXIdentifier(name)) {
    return name.name;
  }
  if (t.isJSXMemberExpression(name)) {
    const object = t.isJSXIdentifier(name.object) ? name.object.name : null;
    return object === null ? null : `${object}.${name.property.name}`;
  }
  if (t.isJSXNamespacedName(name)) {
    return `${name.namespace.name}:${name.name.name}`;
  }
  return null;
}

/**
 * Name of the nearest enclosing named function/property the node sits in, so
 * links inside anonymous callbacks still attribute to their component.
 * Returns null when no named ancestor exists.
 */
function enclosingEntityName(ancestors: readonly t.Node[]): string | null {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i];
    if (t.isFunctionDeclaration(node) && node.id) {
      return node.id.name;
    }
    if (t.isFunctionExpression(node) && node.id) {
      return node.id.name;
    }
    if (t.isClassMethod(node) || t.isObjectMethod(node)) {
      const name = propertyName(node.key);
      if (name !== null) {
        return name;
      }
    }
    if (t.isVariableDeclarator(node) && t.isIdentifier(node.id)) {
      return node.id.name;
    }
    if (t.isObjectProperty(node)) {
      const name = propertyName(node.key);
      if (name !== null) {
        return name;
      }
    }
  }
  return null;
}

function isPrefix(prefix: readonly t.Node[], chain: readonly t.Node[]): boolean {
  if (chain.length < prefix.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== chain[i]) {
      return false;
    }
  }
  return true;
}

function importBindings(ast: t.File): Bindings {
  const bindings: Bindings = { linkTags: [], routerHooks: [], redirects: [] };
  walk(ast, [], (node) => {
    if (!t.isImportDeclaration(node) || node.importKind === "type") {
      return;
    }
    const source = node.source.value;
    if (source !== LINK_MODULE && source !== NAVIGATION_MODULE) {
      return;
    }
    for (const specifier of node.specifiers) {
      if (t.isImportDefaultSpecifier(specifier)) {
        if (source === LINK_MODULE) {
          bindings.linkTags.push(specifier.local.name);
        }
        continue;
      }
      if (!t.isImportSpecifier(specifier)) {
        continue;
      }
      const imported = t.isIdentifier(specifier.imported)
        ? specifier.imported.name
        : specifier.imported.value;
      if (source === LINK_MODULE && imported === "Link") {
        bindings.linkTags.push(specifier.local.name);
      } else if (source === NAVIGATION_MODULE && imported === "useRouter") {
        bindings.routerHooks.push(specifier.local.name);
      } else if (source === NAVIGATION_MODULE && imported === "redirect") {
        bindings.redirects.push(specifier.local.name);
      }
    }
  });
  return bindings;
}

/** A `useRouter()` binding: local variable name plus its scope chain. */
interface RouterBinding {
  name: string;
  scope: t.Node[];
}

/**
 * True when `callee` is a `push`/`replace` member call on a `useRouter()`
 * binding used inside its declaring scope. Bindings with the same local name
 * in sibling scopes are disambiguated by the scope chain.
 */
function matchesRouterBinding(
  callee: t.Node,
  bindings: readonly RouterBinding[],
  ancestors: readonly t.Node[],
): boolean {
  if (!t.isMemberExpression(callee) || !t.isIdentifier(callee.object)) {
    return false;
  }
  if (!t.isIdentifier(callee.property)) {
    return false;
  }
  if (callee.property.name !== "push" && callee.property.name !== "replace") {
    return false;
  }
  const objectName = callee.object.name;
  return bindings.some(
    (binding) =>
      binding.name === objectName && isPrefix(binding.scope, ancestors),
  );
}

function isRouterHookCall(node: t.Node, hooks: readonly string[]): boolean {
  return t.isCallExpression(node) && t.isIdentifier(node.callee)
    ? hooks.includes(node.callee.name)
    : false;
}

function pushLink(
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

/** href value of a next/link element: string, `{ pathname }` object or template. */
function hrefPattern(openingElement: t.JSXOpeningElement): string | null {
  const href = findJsxAttribute(openingElement, "href");
  if (href === null) {
    return null;
  }
  const unwrapped = unwrapExpression(href);
  if (t.isObjectExpression(unwrapped)) {
    return literalString(objectProperty(unwrapped, "pathname"));
  }
  return literalString(unwrapped);
}

/**
 * Extract navigation links from one source file: `<Link href="...">` JSX
 * from next/link, `router.push`/`router.replace` calls on a `useRouter()`
 * binding (or a direct `useRouter().push(...)` chain) and `redirect()` calls,
 * both from next/navigation. Returns null when the file does not parse.
 */
export function extractLinks(code: string): ExtractedLinks | null {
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

  const imported = importBindings(ast);
  const routerBindings: RouterBinding[] = [];
  const links: ExtractedLink[] = [];

  walk(ast, [], (node, ancestors) => {
    if (
      t.isVariableDeclarator(node) &&
      node.init !== null &&
      node.init !== undefined &&
      isRouterHookCall(node.init, imported.routerHooks)
    ) {
      // Scope chain of the binding site without the declaration itself, so a
      // later call site's ancestors keep the declared scope as a prefix.
      routerBindings.push({
        name: t.isIdentifier(node.id) ? node.id.name : "",
        scope: ancestors.filter((entry) => !t.isVariableDeclaration(entry)),
      });
      return;
    }
    if (t.isJSXOpeningElement(node) && imported.linkTags.length > 0) {
      const tag = jsxTagName(node);
      if (tag !== null && imported.linkTags.includes(tag)) {
        pushLink(links, hrefPattern(node), "Link", node, ancestors);
      }
      return;
    }
    if (!t.isCallExpression(node)) {
      return;
    }
    if (matchesRouterBinding(node.callee, routerBindings, ancestors)) {
      pushLink(links, literalString(node.arguments[0]), "useRouter", node, ancestors);
      return;
    }
    if (
      t.isMemberExpression(node.callee) &&
      isRouterHookCall(node.callee.object, imported.routerHooks) &&
      t.isIdentifier(node.callee.property) &&
      (node.callee.property.name === "push" ||
        node.callee.property.name === "replace")
    ) {
      pushLink(links, literalString(node.arguments[0]), "useRouter", node, ancestors);
      return;
    }
    if (
      t.isIdentifier(node.callee) &&
      imported.redirects.includes(node.callee.name)
    ) {
      pushLink(links, literalString(node.arguments[0]), "redirect", node, ancestors);
    }
  });

  return { links };
}
