import type * as t from "@babel/types";
import {
  literalString,
  nodePosition,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";

/** One verb-route registration found in a source file. */
export interface FastifyRouteHit {
  method: string;
  rawPath: string;
  /** Receiver local name (`app`, `fastify`, ...). */
  receiver: string;
  handlerName: string | null;
  handlerKind: "named" | "inline" | "member";
  handlerExpr: string | null;
  line: number;
  column: number;
}

/** One `instance.register(plugin, { prefix })` mount found in a source file. */
export interface FastifyMountHit {
  /** Receiver local name the mount hangs off (`app`). */
  receiver: string;
  prefix: string;
  /** Local name of the mounted plugin in this file. */
  mountedName: string;
}

const VERB_METHODS = new Map<string, string>([
  ["get", "GET"],
  ["post", "POST"],
  ["put", "PUT"],
  ["patch", "PATCH"],
  ["delete", "DELETE"],
  ["head", "HEAD"],
  ["options", "OPTIONS"],
]);

function memberPropertyName(node: t.MemberExpression): string | null {
  return node.property.type === "Identifier" ? node.property.name : null;
}

function objectProp(
  node: t.Node | undefined,
  name: string,
): t.Node | undefined {
  if (node === undefined) {
    return undefined;
  }
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null || unwrapped.type !== "ObjectExpression") {
    return undefined;
  }
  for (const prop of unwrapped.properties) {
    if (prop.type !== "ObjectProperty" || prop.computed) {
      continue;
    }
    const key =
      prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "StringLiteral"
          ? prop.key.value
          : null;
    if (key === name) {
      return prop.value;
    }
  }
  return undefined;
}

/** Local receiver name, following chained verb/register calls back to the instance. */
function receiverOf(node: t.Node): string | null {
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return null;
  }
  if (unwrapped.type === "Identifier") {
    return unwrapped.name;
  }
  if (unwrapped.type === "CallExpression") {
    const callee = unwrapExpression(unwrapped.callee);
    if (callee !== null && callee.type === "MemberExpression") {
      const prop = memberPropertyName(callee);
      if (
        prop !== null &&
        (VERB_METHODS.has(prop) || prop === "route" || prop === "register")
      ) {
        return receiverOf(callee.object);
      }
    }
  }
  return null;
}

/** Plugin name behind `plugin`, `fp(plugin)`, `fp(async (instance) => ...)`. */
function pluginNameOf(node: t.Node | undefined): string | null {
  if (node === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return null;
  }
  if (unwrapped.type === "Identifier") {
    return unwrapped.name;
  }
  if (unwrapped.type === "CallExpression") {
    return pluginNameOf(unwrapped.arguments[0]);
  }
  return null;
}

function handlerOf(node: t.Node | undefined): {
  name: string | null;
  kind: FastifyRouteHit["handlerKind"];
  expr: string | null;
} {
  if (node === undefined) {
    return { name: null, kind: "inline", expr: null };
  }
  let unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return { name: null, kind: "inline", expr: null };
  }
  if (unwrapped.type === "ArrayExpression") {
    // Handler arrays (`handler: [auth, handler]`): the last entry serves.
    const last = unwrapped.elements[unwrapped.elements.length - 1];
    if (last !== null && last !== undefined) {
      unwrapped = unwrapExpression(last);
      if (unwrapped === null) {
        return { name: null, kind: "inline", expr: null };
      }
    }
  }
  if (unwrapped.type === "Identifier") {
    return { name: unwrapped.name, kind: "named", expr: unwrapped.name };
  }
  if (unwrapped.type === "MemberExpression") {
    const prop = memberPropertyName(unwrapped);
    const obj =
      unwrapped.object.type === "Identifier" ? unwrapped.object.name : null;
    return {
      name: prop,
      kind: "member",
      expr: obj !== null && prop !== null ? `${obj}.${prop}` : prop,
    };
  }
  return { name: null, kind: "inline", expr: null };
}

/**
 * Extract Fastify route registrations and encapsulated-plugin mounts from
 * one parsed file. Recognizes `app.get(path, handler)` (any identifier
 * receiver, including a plugin's instance parameter), the object form
 * `app.route({ method, url, handler })`, and
 * `app.register(plugin, { prefix })` mounts (`fp()`-wrapped plugins too).
 */
export function extractFastifyRoutes(ast: t.File): {
  routes: FastifyRouteHit[];
  mounts: FastifyMountHit[];
} {
  const routes: FastifyRouteHit[] = [];
  const mounts: FastifyMountHit[] = [];

  const pushRoute = (
    method: string,
    rawPath: string,
    receiver: string,
    handlerArg: t.Node | undefined,
    pos: { line: number; column: number },
  ): void => {
    const handler = handlerOf(handlerArg);
    routes.push({
      method,
      rawPath,
      receiver,
      handlerName: handler.name,
      handlerKind: handler.kind,
      handlerExpr: handler.expr,
      line: pos.line,
      column: pos.column,
    });
  };

  walkAst(ast, [], (node) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const callee = unwrapExpression(node.callee);
    if (callee === null || callee.type !== "MemberExpression") {
      return;
    }
    const property = memberPropertyName(callee);
    if (property === null) {
      return;
    }
    const pos = nodePosition(node);
    const receiver = receiverOf(callee.object);
    if (receiver === null) {
      return;
    }

    if (property === "register") {
      const mountedName = pluginNameOf(node.arguments[0]);
      if (mountedName === null) {
        return;
      }
      const prefixNode = objectProp(node.arguments[1], "prefix");
      const prefix =
        prefixNode !== undefined ? literalString(prefixNode) : null;
      mounts.push({
        receiver,
        prefix: prefix ?? "",
        mountedName,
      });
      return;
    }

    if (property === "route") {
      const options = node.arguments[0];
      const urlNode = objectProp(options, "url") ?? objectProp(options, "path");
      const rawPath = urlNode !== undefined ? literalString(urlNode) : null;
      if (rawPath === null) {
        return;
      }
      const handlerArg = objectProp(options, "handler");
      const methodNode = objectProp(options, "method");
      const methods: string[] = [];
      if (methodNode !== undefined) {
        const single = literalString(methodNode);
        if (single !== null) {
          methods.push(single.toUpperCase());
        } else {
          const unwrapped = unwrapExpression(methodNode);
          if (
            unwrapped !== null &&
            unwrapped.type === "ArrayExpression"
          ) {
            for (const element of unwrapped.elements) {
              if (element === null) {
                continue;
              }
              const value = literalString(element);
              if (value !== null) {
                methods.push(value.toUpperCase());
              }
            }
          }
        }
      }
      if (methodNode === undefined) {
        // Fastify's route() defaults to GET when `method` is absent;
        // a present-but-unresolvable method must not invent one.
        methods.push("GET");
      } else if (methods.length === 0) {
        return;
      }
      for (const method of methods) {
        pushRoute(method, rawPath, receiver, handlerArg, pos);
      }
      return;
    }

    const method = VERB_METHODS.get(property);
    if (method === undefined) {
      return;
    }
    const first = node.arguments[0];
    const rawPath = first !== undefined ? literalString(first) : null;
    if (rawPath === null) {
      return;
    }
    let handlerArg: t.Node | undefined =
      node.arguments[node.arguments.length - 1];
    if (handlerArg !== undefined && handlerArg === first) {
      handlerArg = undefined;
    }
    pushRoute(method, rawPath, receiver, handlerArg, pos);
  });

  return { routes, mounts };
}
