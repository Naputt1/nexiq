import type * as t from "@babel/types";
import {
  literalString,
  nodePosition,
  unwrapExpression,
  walkAst,
} from "./scannerUtils.js";

/**
 * One HTTP client callsite found in a source file. `url` is the literal
 * (or template-with-`${param}`-placeholders) target, or null when the
 * URL is computed dynamically. `baseURL` carries the `axios.create()`
 * base for instance clients; the caller joins it with `url`.
 */
export interface HttpConsumerHit {
  method: string;
  url: string | null;
  clientKind: "fetch" | "axios" | "axios-instance" | "openapi-fetch" | "custom";
  clientName: string | null;
  baseURL: string | null;
  line: number;
  column: number;
}

const LOWER_VERBS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
]);
const UPPER_VERBS = new Map<string, string>(
  [...LOWER_VERBS].map((verb) => [verb.toUpperCase(), verb.toUpperCase()]),
);

interface FileContext {
  imports: Map<string, string>;
  axiosNames: Set<string>;
  openapiFetchClients: Set<string>;
  instances: Map<string, string | null>;
  fetchAliases: Set<string>;
  stringVars: Map<string, string>;
}

function objectProps(
  node: t.Node | null | undefined,
): Map<string, t.Node> | null {
  if (node === null || node === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null || unwrapped.type !== "ObjectExpression") {
    return null;
  }
  const props = new Map<string, t.Node>();
  for (const prop of unwrapped.properties) {
    if (prop.type !== "ObjectProperty") {
      continue;
    }
    const key =
      prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "StringLiteral"
          ? prop.key.value
          : null;
    if (key !== null) {
      props.set(key, prop.value);
    }
  }
  return props;
}

function methodFromConfig(props: Map<string, t.Node> | null): string {
  const methodNode = props?.get("method");
  const literal = methodNode !== undefined ? literalString(methodNode) : null;
  return literal !== null ? literal.toUpperCase() : "GET";
}

/**
 * One operand of a `+` URL concatenation: literals and known strings pass
 * through, binary operands recurse, any other expression becomes a `${param}`
 * placeholder (its value is unknowable statically, but the path shape is).
 */
function urlPart(node: t.Node, ctx: FileContext): string | null {
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return null;
  }
  if (unwrapped.type === "BinaryExpression" && unwrapped.operator === "+") {
    const left = urlPart(unwrapped.left, ctx);
    const right = urlPart(unwrapped.right, ctx);
    return left !== null && right !== null ? left + right : null;
  }
  const direct = urlOf(unwrapped, ctx);
  if (direct !== null) {
    return direct;
  }
  if (unwrapped.type === "Identifier") {
    return `\${${unwrapped.name}}`;
  }
  return "${param}";
}

/** Stringify a URL argument: literals, const-bound identifiers, templates, `+` concats. */
function urlOf(
  node: t.Node | undefined,
  ctx: FileContext,
): string | null {
  if (node === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return null;
  }
  if (unwrapped.type === "BinaryExpression" && unwrapped.operator === "+") {
    return urlPart(unwrapped, ctx);
  }
  if (unwrapped.type === "Identifier") {
    // Known string vars resolve verbatim. A bare unknown identifier has
    // no path shape (a `${name}` placeholder would normalize to "/"
    // and false-pair), so it stays null here; placeholders apply to
    // identifier *parts* of concatenated/template urls (urlPart).
    return ctx.stringVars.get(unwrapped.name) ?? null;
  }
  if (unwrapped.type === "TemplateLiteral") {
    let out = unwrapped.quasis[0]?.value.cooked ?? "";
    for (let i = 0; i < unwrapped.expressions.length; i++) {
      const expr = unwrapped.expressions[i];
      const quasi = unwrapped.quasis[i + 1]?.value.cooked ?? "";
      const known =
        expr !== undefined && expr.type === "Identifier"
          ? ctx.stringVars.get(expr.name)
          : undefined;
      if (known !== undefined) {
        // Splice the known literal directly — wrapping it as `${literal}`
        // would make normalizeHttpPath strip it as a base slot.
        out += known + quasi;
        continue;
      }
      const name =
        expr !== undefined && expr.type === "Identifier" ? expr.name : "param";
      out += `\${${name}}` + quasi;
    }
    return out;
  }
  return literalString(unwrapped);
}

function buildContext(ast: t.File): FileContext {
  const ctx: FileContext = {
    imports: new Map(),
    axiosNames: new Set(),
    openapiFetchClients: new Set(),
    instances: new Map(),
    fetchAliases: new Set(["fetch"]),
    stringVars: new Map(),
  };
  // Pass 1: `const myFetch = fetch` aliases, order-independent.
  walkAst(ast, [], (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null &&
      node.init !== undefined &&
      node.init.type === "Identifier" &&
      node.init.name === "fetch"
    ) {
      ctx.fetchAliases.add(node.id.name);
    }
  });
  // Pass 2: imports, axios instances, openapi-fetch clients, string vars.
  walkAst(ast, [], (node) => {
    if (node.type === "ImportDeclaration") {
      for (const specifier of node.specifiers) {
        ctx.imports.set(specifier.local.name, node.source.value);
        if (node.source.value === "axios") {
          ctx.axiosNames.add(specifier.local.name);
        }
      }
      return;
    }
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
      const name = node.id.name;
      const init = node.init !== null ? unwrapExpression(node.init) : null;
      if (init === null) {
        return;
      }
      const literal = literalString(init);
      if (literal !== null) {
        ctx.stringVars.set(name, literal);
        return;
      }
      if (init.type === "Identifier" && ctx.fetchAliases.has(init.name)) {
        ctx.fetchAliases.add(name);
        return;
      }
      if (init.type === "CallExpression") {
        const callee = unwrapExpression(init.callee);
        if (callee !== null && callee.type === "MemberExpression") {
          const obj = unwrapExpression(callee.object);
          const prop =
            callee.property.type === "Identifier" ? callee.property.name : null;
          if (
            prop === "create" &&
            obj !== null &&
            obj.type === "Identifier" &&
            ctx.axiosNames.has(obj.name)
          ) {
            const cfg = objectProps(init.arguments[0]);
            const baseNode = cfg?.get("baseURL");
            ctx.instances.set(
              name,
              baseNode !== undefined ? urlOf(baseNode, ctx) : null,
            );
            return;
          }
        }
        if (callee !== null && callee.type === "Identifier") {
          if (ctx.imports.get(callee.name) === "openapi-fetch") {
            ctx.openapiFetchClients.add(name);
          }
        }
      }
    }
  });
  return ctx;
}

function collectFromNode(root: t.Node, ctx: FileContext): HttpConsumerHit[] {
  const hits: HttpConsumerHit[] = [];
  walkAst(root, [], (node) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const pos = nodePosition(node);
    const callee = unwrapExpression(node.callee);
    if (callee === null) {
      return;
    }
    const firstArg = node.arguments[0];
    const push = (
      hit: Omit<HttpConsumerHit, "line" | "column">,
    ): void => {
      hits.push({ ...hit, line: pos.line, column: pos.column });
    };

    if (callee.type === "Identifier") {
      if (callee.name === "fetch" || ctx.fetchAliases.has(callee.name)) {
        push({
          method: methodFromConfig(objectProps(node.arguments[1])),
          url: urlOf(firstArg, ctx),
          clientKind: "fetch",
          clientName: callee.name,
          baseURL: null,
        });
        return;
      }
      if (ctx.axiosNames.has(callee.name)) {
        const props = objectProps(firstArg);
        if (props !== null) {
          push({
            method: methodFromConfig(props),
            url: urlOf(props.get("url"), ctx),
            clientKind: "axios",
            clientName: callee.name,
            baseURL: null,
          });
        } else {
          push({
            method: "GET",
            url: urlOf(firstArg, ctx),
            clientKind: "axios",
            clientName: callee.name,
            baseURL: null,
          });
        }
      }
      return;
    }

    if (callee.type !== "MemberExpression") {
      return;
    }
    const prop =
      callee.property.type === "Identifier" ? callee.property.name : null;
    if (prop === null) {
      return;
    }
    const objNode = unwrapExpression(callee.object);
    const objName =
      objNode !== null && objNode.type === "Identifier" ? objNode.name : null;
    if (objName === null) {
      return;
    }

    // openapi-fetch style: client.GET("/path", ...)
    const upper = UPPER_VERBS.get(prop);
    if (upper !== undefined) {
      if (
        ctx.openapiFetchClients.has(objName) ||
        ctx.imports.get(objName) === "openapi-fetch"
      ) {
        push({
          method: upper,
          url: urlOf(firstArg, ctx),
          clientKind: "openapi-fetch",
          clientName: objName,
          baseURL: null,
        });
      }
      return;
    }

    if (!LOWER_VERBS.has(prop) && prop !== "request") {
      return;
    }
    const isInstance = ctx.instances.has(objName);
    const isAxios = ctx.axiosNames.has(objName);
    const isImported = ctx.imports.has(objName);
    if (!isInstance && !isAxios && !isImported) {
      return;
    }
    const clientKind: HttpConsumerHit["clientKind"] = isInstance
      ? "axios-instance"
      : isAxios
        ? "axios"
        : "custom";
    if (prop === "request") {
      const props = objectProps(firstArg);
      push({
        method: methodFromConfig(props),
        url: urlOf(props?.get("url") ?? firstArg, ctx),
        clientKind,
        clientName: objName,
        baseURL: isInstance ? (ctx.instances.get(objName) ?? null) : null,
      });
      return;
    }
    push({
      method: prop.toUpperCase(),
      url: urlOf(firstArg, ctx),
      clientKind,
      clientName: objName,
      baseURL: isInstance ? (ctx.instances.get(objName) ?? null) : null,
    });
  });
  return hits;
}

/** Extract direct HTTP client callsites from one parsed file. */
export function extractHttpConsumers(ast: t.File): HttpConsumerHit[] {
  return collectFromNode(ast, buildContext(ast));
}

/** HTTP callsites under one subtree (e.g. an inline `queryFn` body). */
export function extractHttpConsumersFromNode(
  root: t.Node,
  ast: t.File,
): HttpConsumerHit[] {
  return collectFromNode(root, buildContext(ast));
}

/** Function bodies addressable by local name within one parsed file. */
function functionBodies(ast: t.File): Map<string, t.Node> {
  const bodies = new Map<string, t.Node>();
  walkAst(ast, [], (node) => {
    if (
      node.type === "FunctionDeclaration" &&
      node.id !== null &&
      node.id !== undefined
    ) {
      bodies.set(node.id.name, node.body);
      return;
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null
    ) {
      const init = unwrapExpression(node.init);
      if (
        init !== null &&
        (init.type === "ArrowFunctionExpression" ||
          init.type === "FunctionExpression")
      ) {
        bodies.set(node.id.name, init.body);
      }
      return;
    }
    if (node.type === "ObjectProperty") {
      const key =
        node.key.type === "Identifier"
          ? node.key.name
          : node.key.type === "StringLiteral"
            ? node.key.value
            : null;
      const value = unwrapExpression(node.value);
      if (
        key !== null &&
        value !== null &&
        (value.type === "ArrowFunctionExpression" ||
          value.type === "FunctionExpression")
      ) {
        bodies.set(key, value.body);
      }
    }
  });
  return bodies;
}

/**
 * Follow a wrapper: find the HTTP call inside the named local function's
 * body, inlining nested local wrapper calls up to `maxDepth` hops.
 * Returns the innermost hit and the hop depth (0 = direct).
 */
export function findWrappedHttpCall(
  ast: t.File,
  functionName: string,
  maxDepth = 2,
): { hit: HttpConsumerHit; depth: number } | null {
  const ctx = buildContext(ast);
  const bodies = functionBodies(ast);

  const search = (
    name: string,
    depth: number,
    seen: Set<string>,
  ): { hit: HttpConsumerHit; depth: number } | null => {
    const body = bodies.get(name);
    if (body === undefined || seen.has(name)) {
      return null;
    }
    seen.add(name);
    const hits = collectFromNode(body, ctx);
    const first = hits[0];
    if (first !== undefined) {
      return { hit: first, depth };
    }
    if (depth >= maxDepth) {
      return null;
    }
    let found: { hit: HttpConsumerHit; depth: number } | null = null;
    walkAst(body, [], (node) => {
      if (found !== null || node.type !== "CallExpression") {
        return;
      }
      const callee = unwrapExpression(node.callee);
      if (callee === null) {
        return;
      }
      let calleeName: string | null = null;
      if (callee.type === "Identifier") {
        calleeName = callee.name;
      } else if (
        callee.type === "MemberExpression" &&
        callee.property.type === "Identifier"
      ) {
        calleeName = callee.property.name;
      }
      if (calleeName !== null && bodies.has(calleeName)) {
        found = search(calleeName, depth + 1, seen);
      }
    });
    return found;
  };

  return search(functionName, 0, new Set());
}
