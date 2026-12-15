import type * as t from "@babel/types";
import {
  literalString,
  nodePosition,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";

/** One verb-route registration found in a source file. */
export interface HonoRouteHit {
  method: string;
  rawPath: string;
  /** Receiver local name (`app`, `api`, ...). */
  receiver: string;
  handlerName: string | null;
  handlerKind: "named" | "inline" | "member";
  handlerExpr: string | null;
  line: number;
  column: number;
}

/** One `app.route(prefix, subApp)` mount found in a source file. */
export interface HonoMountHit {
  /** Receiver local name the mount hangs off (`app`). */
  receiver: string;
  prefix: string;
  /** Local name of the mounted sub-app in this file. */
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

function joinPaths(base: string, path: string): string {
  const left = base.replace(/\/+$/, "");
  const right = path.startsWith("/") ? path : `/${path}`;
  return `${left}${right}`;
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
      (memberPropertyName(callee) === "route" ||
        memberPropertyName(callee) === "basePath")
    ) {
      const base = receiverOf(callee.object);
      if (base === null) {
        return null;
      }
      const firstArg = unwrapped.arguments[0];
      const argPath =
        firstArg !== undefined ? literalString(firstArg) : null;
      // Nested route()/basePath() chains accumulate instead of the
      // outer call overwriting the inner prefix.
      const basePath =
        base.basePath !== null && argPath !== null
          ? joinPaths(base.basePath, argPath)
          : (argPath ?? base.basePath);
      return { receiver: base.receiver, basePath };
    }
  }
  return null;
}

function handlerOf(node: t.Node | undefined): {
  name: string | null;
  kind: HonoRouteHit["handlerKind"];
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
 * Variables initialized via `.basePath("/api")`, e.g.
 * `const api = new Hono().basePath("/api")` — routes registered on them
 * already carry the prefix.
 */
function basePathVars(ast: t.File): Map<string, string> {
  const out = new Map<string, string>();
  walkAst(ast, [], (node) => {
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "Identifier" ||
      node.init === null ||
      node.init === undefined
    ) {
      return;
    }
    const init = unwrapExpression(node.init);
    if (init === null || init.type !== "CallExpression") {
      return;
    }
    const callee = unwrapExpression(init.callee);
    if (
      callee !== null &&
      callee.type === "MemberExpression" &&
      memberPropertyName(callee) === "basePath"
    ) {
      const first = init.arguments[0];
      const base = first !== undefined ? literalString(first) : null;
      if (base !== null) {
        out.set(node.id.name, base);
      }
    }
  });
  return out;
}

/**
 * Extract verb-route registrations and sub-app mounts from one parsed
 * file. Recognizes `app.get(path, handler)` (any identifier receiver),
 * `app.on(method, path, handler)` (arrays expand per method),
 * `const api = new Hono().basePath("/api")` prefixes, chained
 * `app.route(path).get(handler)`, and `app.route(prefix, subApp)` mounts.
 */
export function extractHonoRoutes(ast: t.File): {
  routes: HonoRouteHit[];
  mounts: HonoMountHit[];
} {
  const routes: HonoRouteHit[] = [];
  const mounts: HonoMountHit[] = [];
  const varBasePaths = basePathVars(ast);

  const pushRoute = (
    method: string,
    rawPath: string,
    receiver: { receiver: string; basePath: string | null },
    handlerArg: t.Node | undefined,
    pos: { line: number; column: number },
    prejoined = false,
  ): void => {
    const base = prejoined
      ? null
      : (receiver.basePath ?? varBasePaths.get(receiver.receiver));
    const handler = handlerOf(handlerArg);
    routes.push({
      method,
      rawPath: base !== null && base !== undefined ? joinPaths(base, rawPath) : rawPath,
      receiver: receiver.receiver,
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

    if (property === "route") {
      const receiver = receiverOf(callee.object);
      const first = node.arguments[0];
      const second = node.arguments[1];
      if (receiver === null || first === undefined) {
        return;
      }
      const prefix = literalString(first);
      if (prefix === null) {
        return;
      }
      if (second !== undefined) {
        // `app.route(prefix, subApp)` mount.
        const mounted = unwrapExpression(second);
        if (mounted !== null && mounted.type === "Identifier") {
          const base = receiver.basePath ?? varBasePaths.get(receiver.receiver);
          mounts.push({
            receiver: receiver.receiver,
            prefix: base !== undefined && base !== null ? joinPaths(base, prefix) : prefix,
            mountedName: mounted.name,
          });
        }
      }
      return;
    }

    if (property === "on") {
      const receiver = receiverOf(callee.object);
      const methodArg = node.arguments[0];
      const pathArg = node.arguments[1];
      if (
        receiver === null ||
        methodArg === undefined ||
        pathArg === undefined
      ) {
        return;
      }
      const rawPath = literalString(pathArg);
      if (rawPath === null) {
        return;
      }
      const handlerArg = node.arguments[node.arguments.length - 1];
      const methods: string[] = [];
      const single = literalString(methodArg);
      if (single !== null) {
        methods.push(single.toUpperCase());
      } else if (methodArg.type === "ArrayExpression") {
        for (const element of methodArg.elements) {
          if (element === null) {
            continue;
          }
          const value = literalString(element);
          if (value !== null) {
            methods.push(value.toUpperCase());
          }
        }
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
    const receiver = receiverOf(callee.object);
    if (receiver === null) {
      return;
    }
    let rawPath: string | null;
    let handlerArg: t.Node | undefined;
    if (receiver.basePath !== null) {
      // Chained `.route(path).<verb>(...)`. Hono verb calls take an
      // optional literal path (`route("/api").get("/users", h)` joins
      // both); a single handler arg is the express-style chain.
      const varBase = varBasePaths.get(receiver.receiver);
      const chainedBase =
        varBase !== undefined
          ? joinPaths(varBase, receiver.basePath)
          : receiver.basePath;
      const first = node.arguments[0];
      const firstPath =
        first !== undefined ? literalString(first) : null;
      if (node.arguments.length >= 2 && firstPath !== null) {
        rawPath = joinPaths(chainedBase, firstPath);
      } else if (node.arguments.length === 1 && firstPath === null) {
        rawPath = chainedBase;
      } else {
        return; // path-only call: another chain segment, not a route
      }
      handlerArg = node.arguments[node.arguments.length - 1];
      if (
        handlerArg !== undefined &&
        literalString(handlerArg) !== null &&
        node.arguments.length >= 2
      ) {
        return;
      }
      pushRoute(
        method,
        rawPath,
        { receiver: receiver.receiver, basePath: null },
        handlerArg,
        pos,
        true,
      );
      return;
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
    pushRoute(method, rawPath, receiver, handlerArg, pos);
  });

  return { routes, mounts };
}
