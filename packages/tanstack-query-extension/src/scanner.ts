import fs from "node:fs";
import path from "node:path";
import type * as t from "@babel/types";
import type { EndpointContract } from "@nexiq/shared";
import {
  buildHttpContractId,
  collectSourceFiles,
  createGetEndpointsTool,
  extractHttpConsumersFromNode,
  findFileRow,
  findWrappedHttpCall,
  hasManifestDependency,
  initEndpointTables,
  listTables,
  objectProperty,
  parseSource,
  propertyName,
  refreshEndpointTables,
  resolveEnclosingEntity,
  toProjectPath,
  unwrapExpression,
  walkAst,
  type HttpConsumerHit,
  type RouteScanContext,
  type RouteScanner,
} from "@nexiq/extension-sdk";
import {
  classifyQueryFn,
  extractTanStackCalls,
  importBindings,
  importedNames,
  normalizeQueryKey,
  type QueryFnRef,
  type TanStackCall,
} from "./extract.js";

export const FRAMEWORK = "tanstack-query";

const QUERY_DEPENDENCIES = ["@tanstack/react-query", "react-query"];

const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"];

/** Cached parse of a file on disk, relative paths resolved by the caller. */
function parseFile(absolutePath: string): t.File | null {
  try {
    return parseSource(fs.readFileSync(absolutePath, "utf8"));
  } catch {
    return null;
  }
}

/** Resolve a relative import specifier to a file on disk, or null. */
function resolveRelativeImport(
  fromFile: string,
  source: string,
): string | null {
  if (!source.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), source);
  const candidates = [
    ...RESOLVE_EXTENSIONS.map((ext) => base + ext),
    ...RESOLVE_EXTENSIONS.map((ext) => path.join(base, "index" + ext)),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

interface ResolvedHit {
  hit: HttpConsumerHit;
  depth: number;
  crossFile: boolean;
}

/**
 * Follow a `queryFn` reference to the HTTP callsite it performs: inline
 * bodies today, otherwise same-file wrapper functions, otherwise
 * import-resolved wrappers in a sibling module. Depth follows the SDK's
 * wrapper-inlining cap so confidence can decay with each hop.
 */
function resolveQueryFnHit(
  ref: QueryFnRef,
  ast: t.File,
  filePath: string,
): ResolvedHit | null {
  if (ref.kind === "inline") {
    const hits = extractHttpConsumersFromNode(ref.node, ast);
    const direct = hits[0];
    if (direct !== undefined) {
      return { hit: direct, depth: 0, crossFile: false };
    }
    let wrapped: ResolvedHit | null = null;
    const bindings = importBindings(ast);
    const originals = importedNames(ast);
    walkAst(ref.node, [], (node) => {
      if (wrapped !== null || node.type !== "CallExpression") {
        return;
      }
      const callee = node.callee;
      if (callee.type === "Identifier") {
        const inner = findWrappedHttpCall(ast, callee.name);
        if (inner !== null) {
          wrapped = { hit: inner.hit, depth: inner.depth + 1, crossFile: false };
          return;
        }
        wrapped = resolveImportedWrapper(
          callee.name,
          callee.name,
          ast,
          filePath,
          bindings,
          originals,
        );
      } else if (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.property.type === "Identifier"
      ) {
        wrapped = resolveImportedWrapper(
          callee.object.name,
          callee.property.name,
          ast,
          filePath,
          bindings,
          originals,
        );
      }
    });
    return wrapped;
  }

  if (ref.kind === "named") {
    const local = findWrappedHttpCall(ast, ref.name);
    if (local !== null) {
      return { hit: local.hit, depth: local.depth, crossFile: false };
    }
    return resolveImportedWrapper(
      ref.name,
      ref.name,
      ast,
      filePath,
      importBindings(ast),
      importedNames(ast),
    );
  }

  if (ref.kind === "member") {
    const local = findWrappedHttpCall(ast, ref.propertyName);
    if (local !== null) {
      return { hit: local.hit, depth: local.depth, crossFile: false };
    }
    return resolveImportedWrapper(
      ref.objectName,
      ref.propertyName,
      ast,
      filePath,
      importBindings(ast),
      importedNames(ast),
    );
  }

  return null;
}

function resolveImportedWrapper(
  localName: string,
  exportedName: string,
  _ast: t.File,
  filePath: string,
  bindings: Map<string, string>,
  originals: Map<string, string>,
): ResolvedHit | null {
  const source = bindings.get(localName);
  if (source === undefined) {
    return null;
  }
  const target = resolveRelativeImport(filePath, source);
  if (target === null) {
    return null;
  }
  const targetAst = parseFile(target);
  if (targetAst === null) {
    return null;
  }
  const original = originals.get(localName) ?? exportedName;
  if (exportedName !== original) {
    // Member call on an imported object: `apiClient.getHealth()`. The HTTP
    // call lives in an object-literal property of the exported const, which
    // findWrappedHttpCall (named-function search) cannot see. Also covers
    // namespace-style access to an exported function of the same name.
    const propertyHit = findObjectPropertyHit(
      targetAst,
      original,
      exportedName,
    );
    if (propertyHit !== null) {
      return { hit: propertyHit, depth: 1, crossFile: true };
    }
    const byProperty = findWrappedHttpCall(targetAst, exportedName);
    if (byProperty !== null) {
      return { hit: byProperty.hit, depth: byProperty.depth + 1, crossFile: true };
    }
  }
  const found = findWrappedHttpCall(targetAst, original);
  if (found === null) {
    return null;
  }
  return { hit: found.hit, depth: found.depth + 1, crossFile: true };
}

/**
 * Direct HTTP hit inside one property of an exported object literal, e.g.
 * `export const apiClient = { getHealth: () => fetch("/health") }`.
 */
function findObjectPropertyHit(
  ast: t.File,
  objectName: string,
  wantedProperty: string,
): HttpConsumerHit | null {
  let hit: HttpConsumerHit | null = null;
  walkAst(ast, [], (node) => {
    if (hit !== null || node.type !== "VariableDeclarator") {
      return;
    }
    if (node.id.type !== "Identifier" || node.id.name !== objectName) {
      return;
    }
    const init = node.init;
    if (init === null || init === undefined || init.type !== "ObjectExpression") {
      return;
    }
    for (const prop of init.properties) {
      if (prop.type !== "ObjectProperty" && prop.type !== "ObjectMethod") {
        continue;
      }
      const key = prop.key;
      const keyName =
        key.type === "Identifier"
          ? key.name
          : key.type === "StringLiteral"
            ? key.value
            : null;
      if (keyName !== wantedProperty) {
        continue;
      }
      const fnNode = prop.type === "ObjectMethod" ? prop : prop.value;
      const hits = extractHttpConsumersFromNode(fnNode, ast);
      if (hits[0] !== undefined) {
        hit = hits[0];
        return;
      }
    }
  });
  return hit;
}

/** First called identifier inside an inline queryFn body, if any. */
function firstInlineCalleeName(node: t.Node): string | null {
  let identifierName: string | null = null;
  let memberName: string | null = null;
  walkAst(node, [], (child) => {
    if (identifierName !== null || child.type !== "CallExpression") {
      return;
    }
    const callee = child.callee;
    if (callee.type === "Identifier") {
      identifierName = callee.name;
    } else if (
      memberName === null &&
      callee.type === "MemberExpression" &&
      callee.property.type === "Identifier" &&
      callee.property.name !== "then" &&
      callee.property.name !== "catch" &&
      callee.property.name !== "finally"
    ) {
      memberName = callee.property.name;
    }
  });
  return identifierName ?? memberName;
}

const FACTORY_OPTION_NAMES = new Set([
  "queryOptions",
  "infiniteQueryOptions",
  "mutationOptions",
]);

interface FactoryResolution {
  queryKey: string | null;
  queryFnSymbol: string | null;
  resolved: ResolvedHit | null;
}

/**
 * Find the function node for `name` (a plain function/const in this file)
 * or for `objectName.name` (a method of an object-literal const).
 */
function findFunctionNode(
  ast: t.File,
  objectName: string | null,
  name: string,
): t.Node | null {
  let found: t.Node | null = null;
  walkAst(ast, [], (node) => {
    if (found !== null) {
      return;
    }
    if (
      objectName === null &&
      node.type === "FunctionDeclaration" &&
      node.id?.name === name
    ) {
      found = node;
      return;
    }
    if (node.type !== "VariableDeclarator") {
      return;
    }
    if (node.id.type !== "Identifier") {
      return;
    }
    const init = node.init;
    if (init === null || init === undefined) {
      return;
    }
    if (objectName !== null) {
      if (node.id.name !== objectName || init.type !== "ObjectExpression") {
        return;
      }
      for (const prop of init.properties) {
        if (prop.type !== "ObjectProperty" && prop.type !== "ObjectMethod") {
          continue;
        }
        const keyName =
          prop.key.type === "Identifier"
            ? prop.key.name
            : prop.key.type === "StringLiteral"
              ? prop.key.value
              : null;
        if (keyName === name) {
          found = prop.type === "ObjectMethod" ? prop : prop.value;
          return;
        }
      }
      return;
    }
    if (
      node.id.name === name &&
      (init.type === "ArrowFunctionExpression" ||
        init.type === "FunctionExpression")
    ) {
      found = init;
    }
  });
  return found;
}

/** Locate the body of the factory a callsite delegated its options to. */
function locateFactoryBody(
  call: t.CallExpression,
  ast: t.File,
  filePath: string,
): { body: t.Node; bodyAst: t.File; bodyFile: string } | null {
  const callee = call.callee;
  const bindings = importBindings(ast);
  const originals = importedNames(ast);

  const fromFile = (
    targetAst: t.File,
    targetFile: string,
    objectName: string | null,
    name: string,
  ): { body: t.Node; bodyAst: t.File; bodyFile: string } | null => {
    const body = findFunctionNode(targetAst, objectName, name);
    return body === null ? null : { body, bodyAst: targetAst, bodyFile: targetFile };
  };

  const fromImport = (
    localName: string,
    objectName: string | null,
    name: string,
  ): { body: t.Node; bodyAst: t.File; bodyFile: string } | null => {
    const source = bindings.get(localName);
    if (source === undefined) {
      return null;
    }
    const target = resolveRelativeImport(filePath, source);
    if (target === null) {
      return null;
    }
    const targetAst = parseFile(target);
    if (targetAst === null) {
      return null;
    }
    const original = originals.get(localName) ?? localName;
    return (
      fromFile(targetAst, target, objectName === null ? null : original, name) ??
      (objectName !== null ? fromFile(targetAst, target, null, name) : null)
    );
  };

  if (callee.type === "Identifier") {
    return (
      fromFile(ast, filePath, null, callee.name) ??
      fromImport(callee.name, null, callee.name)
    );
  }
  if (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier"
  ) {
    const prop = propertyName(callee.property);
    if (prop === null) {
      return null;
    }
    return (
      fromFile(ast, filePath, callee.object.name, prop) ??
      fromImport(callee.object.name, callee.object.name, prop)
    );
  }
  return null;
}

/**
 * The options object a factory body produces: the argument of its
 * `queryOptions({...})` call, or a directly returned object literal
 * carrying `queryFn`/`mutationFn`.
 */
function findFactoryOptions(
  body: t.Node,
  bodyAst: t.File,
): t.ObjectExpression | null {
  const originals = importedNames(bodyAst);
  const isFactoryName = (name: string): boolean =>
    FACTORY_OPTION_NAMES.has(name) ||
    FACTORY_OPTION_NAMES.has(originals.get(name) ?? "");

  let options: t.ObjectExpression | null = null;
  walkAst(body, [], (node) => {
    if (options !== null || node.type !== "CallExpression") {
      return;
    }
    if (node.callee.type !== "Identifier" || !isFactoryName(node.callee.name)) {
      return;
    }
    const arg = node.arguments[0] ?? null;
    const unwrapped = arg === null ? null : (unwrapExpression(arg) ?? arg);
    if (unwrapped?.type === "ObjectExpression") {
      options = unwrapped;
    }
  });
  if (options !== null) {
    return options;
  }

  const hasFnProp = (node: t.ObjectExpression): boolean =>
    objectProperty(node, "queryFn") !== null ||
    objectProperty(node, "mutationFn") !== null;

  if (
    (body.type === "ArrowFunctionExpression" ||
      body.type === "FunctionExpression" ||
      body.type === "FunctionDeclaration" ||
      body.type === "ObjectMethod") &&
    body.body.type === "ObjectExpression" &&
    hasFnProp(body.body)
  ) {
    return body.body;
  }
  walkAst(body, [], (node) => {
    if (options !== null || node.type !== "ReturnStatement") {
      return;
    }
    const arg = node.argument;
    if (arg === null || arg === undefined) {
      return;
    }
    const unwrapped = unwrapExpression(arg) ?? arg;
    if (unwrapped.type === "ObjectExpression" && hasFnProp(unwrapped)) {
      options = unwrapped;
    }
  });
  return options;
}

/**
 * Resolve `useQuery(postsQueries.list())`-style factory calls: follow the
 * factory to its `queryOptions({...})` object, then resolve that object's
 * `queryFn` in the factory file's context.
 */
function resolveFactoryCall(
  node: t.Node,
  ast: t.File,
  filePath: string,
): FactoryResolution | null {
  const call = unwrapExpression(node) ?? node;
  if (call.type !== "CallExpression") {
    return null;
  }
  const located = locateFactoryBody(call, ast, filePath);
  if (located === null) {
    return null;
  }
  const options = findFactoryOptions(located.body, located.bodyAst);
  if (options === null) {
    return null;
  }
  const fnNode =
    objectProperty(options, "queryFn") ??
    objectProperty(options, "mutationFn");
  const ref = classifyQueryFn(fnNode);
  if (ref === null) {
    return null;
  }
  const keyNode =
    objectProperty(options, "queryKey") ??
    objectProperty(options, "mutationKey");
  const resolved = resolveQueryFnHit(ref, located.bodyAst, located.bodyFile);
  let queryFnSymbol: string | null = null;
  if (ref.kind === "named") {
    queryFnSymbol = ref.name;
  } else if (ref.kind === "member") {
    queryFnSymbol = ref.propertyName;
  } else if (ref.kind === "other") {
    queryFnSymbol = "other";
  } else if (resolved !== null && resolved.depth > 0) {
    queryFnSymbol = firstInlineCalleeName(ref.node);
  }
  return { queryKey: normalizeQueryKey(keyNode), queryFnSymbol, resolved };
}

function confidenceFor(resolved: ResolvedHit): number {
  let confidence = 0.85 - 0.08 * resolved.depth;
  if (resolved.crossFile) {
    confidence -= 0.05;
  }
  return Math.max(0.3, Math.round(confidence * 100) / 100);
}

function isQueryManifest(root: string): boolean {
  return hasManifestDependency(root, QUERY_DEPENDENCIES) ?? true;
}

/** TanStack Query consumer scanner: hooks resolved through their queryFn. */
export class TanStackQueryScanner implements RouteScanner {
  readonly id = "tanstack-query";
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    return isQueryManifest(context.projectRoot);
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initEndpointTables(db);
    const tables = listTables(db);
    const contracts: EndpointContract[] = [];

    for (const absolutePath of collectSourceFiles(projectRoot)) {
      const ast = parseFile(absolutePath);
      if (ast === null) {
        continue;
      }
      const calls = extractTanStackCalls(ast);
      if (calls.length === 0) {
        continue;
      }
      const projectPath = toProjectPath(projectRoot, absolutePath);
      const fileRow = findFileRow(db, tables, [projectPath, absolutePath]);

      for (const call of calls) {
        const contract = toContract(
          call,
          ast,
          absolutePath,
          projectPath,
          db,
          tables,
          fileRow?.id ?? null,
        );
        if (contract !== null) {
          contracts.push(contract);
        }
      }
    }

    refreshEndpointTables(db, contracts, { framework: FRAMEWORK });
  }
}

function toContract(
  call: TanStackCall,
  ast: t.File,
  absolutePath: string,
  projectPath: string,
  db: RouteScanContext["db"],
  tables: Set<string>,
  fileId: number | null,
): EndpointContract | null {
  let resolved: ResolvedHit | null;
  let queryKey = call.queryKey;
  let queryFnSymbol: string | null;

  if (call.queryFn !== null) {
    resolved = resolveQueryFnHit(call.queryFn, ast, absolutePath);
    if (resolved === null) {
      return null;
    }
    queryFnSymbol =
      call.queryFn.kind === "named"
        ? call.queryFn.name
        : call.queryFn.kind === "member"
          ? call.queryFn.propertyName
          : call.queryFn.kind === "other"
            ? "other"
            : call.queryFn.kind === "inline"
              ? resolved.depth > 0
                ? firstInlineCalleeName(call.queryFn.node)
                : null
              : null;
  } else if (call.factoryCallNode) {
    const factory = resolveFactoryCall(call.factoryCallNode, ast, absolutePath);
    if (factory === null || factory.resolved === null) {
      return null;
    }
    // One extra resolution hop (callsite -> factory -> queryFn).
    resolved = { ...factory.resolved, depth: factory.resolved.depth + 1 };
    queryKey = factory.queryKey ?? queryKey;
    queryFnSymbol = factory.queryFnSymbol;
  } else {
    return null;
  }

  if (resolved.hit.url === null) {
    return null;
  }

  // Join an axios instance `baseURL` (from `axios.create({ baseURL })`)
  // so instance consumers pair with mounted providers.
  const rawUrl =
    resolved.hit.baseURL !== null && resolved.hit.baseURL !== ""
      ? resolved.hit.baseURL.replace(/\/+$/, "") +
        (resolved.hit.url.startsWith("/")
          ? resolved.hit.url
          : `/${resolved.hit.url}`)
      : resolved.hit.url;

  const symbolId =
    fileId !== null && call.enclosingName !== null
      ? resolveEnclosingEntity(db, tables, fileId, call.enclosingName, call.line)
      : null;

  return {
    id: buildHttpContractId(resolved.hit.method, rawUrl),
    kind: "http",
    role: "consumer",
    framework: FRAMEWORK,
    source: "code",
    confidence: confidenceFor(resolved),
    method: resolved.hit.method,
    path: rawUrl,
    symbolId,
    filePath: projectPath,
    line: call.line,
    column: call.column,
    data: {
      tanstackKind: call.tanstackKind,
      hook: call.hook,
      queryKey: queryKey ?? undefined,
      queryFnSymbol,
      wrapperDepth: resolved.depth,
      crossFileWrapper: resolved.crossFile,
      httpClient: resolved.hit.clientKind,
      clientName: resolved.hit.clientName,
      originalPath: rawUrl,
    },
  };
}

export const getEndpointsTool = createGetEndpointsTool(FRAMEWORK);
