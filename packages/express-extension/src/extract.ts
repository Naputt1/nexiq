import type * as t from "@babel/types";
import {
  literalString,
  nodePosition,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";

/** One verb-route registration found in a source file. */
export interface ExpressRouteHit {
  method: string;
  rawPath: string;
  /** Receiver local name (`app`, `router`, ...). */
  receiver: string;
  handlerName: string | null;
  handlerKind: "named" | "inline" | "member";
  handlerExpr: string | null;
  line: number;
  column: number;
}

/** One `receiver.use(prefix, mounted)` mount found in a source file. */
export interface ExpressMountHit {
  /** Receiver local name the mount hangs off (`app`). */
  receiver: string;
  prefix: string;
  /** Local name of the mounted router in this file. */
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
  ["all", "ALL"],
]);

function memberPropertyName(node: t.MemberExpression): string | null {
  return node.property.type === "Identifier" ? node.property.name : null;
}

/** Local receiver name for `identifier`, `identifier.route(...)` chains. */
function receiverOf(
  node: t.Node,
): { receiver: string; basePath: string | null } | null {
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return null;
  }
  if (unwrapped.type === "Identifier") {
    return { receiver: unwrapped.name, basePath: null };
  }
  if (unwrapped.type === "CallExpression") {
    const callee = unwrapExpression(unwrapped.callee);
    if (
      callee !== null &&
      callee.type === "MemberExpression" &&
      memberPropertyName(callee) === "route"
    ) {
      const base = receiverOf(callee.object);
      if (base === null) {
        return null;
      }
      const firstArg = unwrapped.arguments[0];
      const argPath =
        firstArg !== undefined ? literalString(firstArg) : null;
      // Nested route() chains accumulate by concatenation:
      // `app.route("/a").route("/b")` is "/a/b" — joinRoutePath would
      // treat "/b" as absolute and drop "/a".
      const basePath =
        base.basePath !== null && argPath !== null
          ? `${base.basePath.replace(/\/+$/, "")}/${argPath.replace(/^\/+/, "")}`
          : (argPath ?? base.basePath);
      return { receiver: base.receiver, basePath };
    }
  }
  return null;
}

function handlerOf(node: t.Node | undefined): {
  name: string | null;
  kind: ExpressRouteHit["handlerKind"];
  expr: string | null;
} {
  if (node === undefined) {
    return { name: null, kind: "inline", expr: null };
  }
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return { name: null, kind: "inline", expr: null };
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
 * Extract verb-route registrations and router mounts from one parsed
 * file. Recognizes `app.get(path, handler)` (any identifier receiver),
 * chained `router.route(path).get(handler)`, `app.all(...)`, and
 * `app.use(prefix, router)` two-argument mounts.
 */
export function extractExpressRoutes(ast: t.File): {
  routes: ExpressRouteHit[];
  mounts: ExpressMountHit[];
} {
  const routes: ExpressRouteHit[] = [];
  const mounts: ExpressMountHit[] = [];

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

    if (property === "use") {
      const first = node.arguments[0];
      const second = node.arguments[1];
      const receiver = receiverOf(callee.object);
      if (
        first !== undefined &&
        second !== undefined &&
        receiver !== null &&
        receiver.basePath === null
      ) {
        const prefix = literalString(first);
        const mounted = unwrapExpression(second);
        if (prefix !== null && mounted !== null && mounted.type === "Identifier") {
          mounts.push({
            receiver: receiver.receiver,
            prefix,
            mountedName: mounted.name,
          });
        }
      }
      return;
    }

    const method = VERB_METHODS.get(property);
    if (method === undefined) {
      return;
    }
    const receiver = receiverOf(callee.object);
    if (receiver === null) {
      return;
    }
    let rawPath: string | null;
    let handlerArg: t.Node | undefined;
    if (receiver.basePath !== null) {
      // Chained `.route(path).<verb>(...)`: the handler is the last arg.
      rawPath = receiver.basePath;
      handlerArg = node.arguments[node.arguments.length - 1];
      if (handlerArg !== undefined && literalString(handlerArg) !== null) {
        return; // verb called with only a path: another chain segment
      }
    } else {
      const first = node.arguments[0];
      rawPath = first !== undefined ? literalString(first) : null;
      handlerArg = node.arguments[node.arguments.length - 1];
      if (handlerArg !== undefined && handlerArg === first) {
        handlerArg = undefined;
      }
    }
    if (rawPath === null) {
      return;
    }
    const handler = handlerOf(handlerArg);
    routes.push({
      method,
      rawPath,
      receiver: receiver.receiver,
      handlerName: handler.name,
      handlerKind: handler.kind,
      handlerExpr: handler.expr,
      line: pos.line,
      column: pos.column,
    });
  });

  return { routes, mounts };
}
