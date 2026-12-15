import * as fs from "node:fs";
import * as path from "node:path";
import type { EndpointContract } from "@nexiq/shared";
import type {
  MountFact,
  RouteScanner,
  RouteScanContext,
} from "@nexiq/extension-sdk";
import {
  applyMountFacts,
  buildHttpContractId,
  collectSourceFiles,
  findFileRow,
  hasManifestDependency,
  initEndpointTables,
  listTables,
  normalizeHttpPath,
  parseSource,
  refreshEndpointTables,
  resolveEndpointSymbol,
  resolveRelativeImport,
  toProjectPath,
  unwrapExpression,
  walkAst,
} from "@nexiq/extension-sdk";
import type * as t from "@babel/types";
import { extractFastifyRoutes } from "./extract.js";

const FRAMEWORK = "fastify";
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Local import name -> { importedName, resolved absolute file }. */
interface ImportBinding {
  importedName: string;
  file: string;
}

function importBindings(
  ast: t.File,
  fromFile: string,
): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  walkAst(ast, [], (node) => {
    if (node.type !== "ImportDeclaration" || !node.source.value.startsWith(".")) {
      return;
    }
    const resolved = resolveRelativeImport(fromFile, node.source.value);
    if (resolved === null) {
      return;
    }
    for (const specifier of node.specifiers) {
      const importedName =
        specifier.type === "ImportSpecifier"
          ? specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : null
          : "default";
      if (importedName !== null) {
        bindings.set(specifier.local.name, { importedName, file: resolved });
      }
    }
  });
  return bindings;
}

type FunctionNode = t.FunctionDeclaration | t.ArrowFunctionExpression | t.FunctionExpression;

/** The plugin function behind a declaration init, unwrapping `fp(...)`. */
function pluginFunctionOf(node: t.Node | null | undefined): FunctionNode | null {
  if (node === null || node === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(node);
  if (unwrapped === null) {
    return null;
  }
  if (
    unwrapped.type === "FunctionDeclaration" ||
    unwrapped.type === "ArrowFunctionExpression" ||
    unwrapped.type === "FunctionExpression"
  ) {
    return unwrapped;
  }
  if (unwrapped.type === "CallExpression") {
    return pluginFunctionOf(unwrapped.arguments[0]);
  }
  return null;
}

function firstParamName(fn: FunctionNode): string | null {
  const param = fn.params[0];
  return param !== undefined && param.type === "Identifier"
    ? param.name
    : null;
}

/**
 * The instance-parameter name of the plugin declared (or default-exported)
 * under `exportedName` in `ast` — routes inside the plugin are registered
 * on that parameter, so it is the receiver mount facts must match.
 */
function pluginParamName(ast: t.File, exportedName: string): string | null {
  let found: string | null = null;
  walkAst(ast, [], (node) => {
    if (found !== null) {
      return;
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.id.name === exportedName
    ) {
      const fn = pluginFunctionOf(node.init);
      if (fn !== null) {
        found = firstParamName(fn);
      }
      return;
    }
    if (
      node.type === "FunctionDeclaration" &&
      node.id != null &&
      node.id.name === exportedName
    ) {
      found = firstParamName(node);
      return;
    }
    if (node.type === "ExportDefaultDeclaration" && exportedName === "default") {
      const fn = pluginFunctionOf(node.declaration);
      if (fn !== null) {
        found = firstParamName(fn);
      }
    }
  });
  return found;
}

export class FastifyScanner implements RouteScanner {
  readonly id = "fastify";
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [context.projectRoot];
    let sawManifest = false;
    for (const root of roots) {
      const listed = hasManifestDependency(root, ["fastify"]);
      if (listed === true) {
        return true;
      }
      if (listed === false) {
        sawManifest = true;
      }
    }
    // No manifest anywhere: scan anyway (the react-router fallback).
    return !sawManifest;
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initEndpointTables(db);
    const tables = listTables(db);
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [projectRoot];

    const projectPathFor = (absolute: string): string => {
      let bestRoot: string | null = null;
      for (const root of roots) {
        const rel = path.relative(root, absolute);
        if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
          if (bestRoot === null || root.length > bestRoot.length) {
            bestRoot = root;
          }
        }
      }
      return toProjectPath(bestRoot ?? projectRoot, absolute);
    };

    const parseFileCached = (file: string): t.File | null => {
      const cached = astCache.get(file);
      if (cached !== undefined) {
        return cached;
      }
      let parsed: t.File | null = null;
      try {
        parsed = parseSource(fs.readFileSync(file, "utf8"));
      } catch {
        // keep null: unreadable file
      }
      astCache.set(file, parsed);
      return parsed;
    };
    const astCache = new Map<string, t.File | null>();

    const contracts: EndpointContract[] = [];
    const facts: MountFact[] = [];

    for (const root of roots) {
      for (const file of collectSourceFiles(root)) {
        let source: string;
        try {
          if (fs.statSync(file).size > MAX_FILE_BYTES) {
            continue;
          }
          source = fs.readFileSync(file, "utf8");
        } catch {
          continue;
        }
        const ast = parseSource(source);
        if (ast === null) {
          continue;
        }
        const fileRow = findFileRow(db, tables, [projectPathFor(file)]);
        const filePath = fileRow?.path ?? projectPathFor(file);
        const fileId = fileRow?.id ?? null;
        const { routes, mounts } = extractFastifyRoutes(ast);

        for (const route of routes) {
          const normalized = normalizeHttpPath(route.rawPath);
          const data: NonNullable<EndpointContract["data"]> = {
            router: route.receiver,
            originalPath: route.rawPath,
            pathParamNames: normalized.paramNames,
            handlerKind: route.handlerKind,
          };
          if (route.handlerExpr !== null) {
            data.handlerExpr = route.handlerExpr;
          }
          if (route.handlerKind === "inline") {
            data.syntheticHandler = `fastify-handler@${route.line}`;
          }
          contracts.push({
            id: buildHttpContractId(route.method, normalized.path),
            kind: "http",
            role: "provider",
            framework: FRAMEWORK,
            source: "code",
            confidence:
              route.handlerKind === "named"
                ? 0.9
                : route.handlerKind === "member"
                  ? 0.85
                  : 0.8,
            method: route.method,
            path: normalized.path,
            symbolId:
              route.handlerName !== null
                ? resolveEndpointSymbol(db, tables, fileId, route.handlerName)
                : null,
            filePath,
            line: route.line,
            column: route.column,
            data,
          });
        }

        if (mounts.length > 0) {
          const bindings = importBindings(ast, file);
          for (const mount of mounts) {
            const binding = bindings.get(mount.mountedName);
            if (binding === undefined) {
              const param = pluginParamName(ast, mount.mountedName);
              facts.push({
                targetFile: filePath,
                receiver: param ?? mount.mountedName,
                prefix: mount.prefix,
              });
            } else {
              const targetAst = parseFileCached(binding.file);
              const param =
                targetAst !== null
                  ? pluginParamName(targetAst, binding.importedName)
                  : null;
              const targetRow = findFileRow(db, tables, [
                projectPathFor(binding.file),
              ]);
              facts.push({
                targetFile: targetRow?.path ?? projectPathFor(binding.file),
                receiver:
                  param ??
                  (binding.importedName === "default"
                    ? mount.mountedName
                    : binding.importedName),
                prefix: mount.prefix,
              });
            }
          }
        }
      }
    }

    refreshEndpointTables(db, applyMountFacts(contracts, facts), {
      framework: FRAMEWORK,
    });
  }
}
