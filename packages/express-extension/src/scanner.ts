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
  exportedLocalNames,
  findFileRow,
  initEndpointTables,
  listTables,
  normalizeHttpPath,
  parseSource,
  refreshEndpointTables,
  resolveEndpointSymbol,
  resolveRelativeImport,
  toProjectPath,
  walkAst,
} from "@nexiq/extension-sdk";
import type * as t from "@babel/types";
import { extractExpressRoutes } from "./extract.js";

const FRAMEWORK = "express";
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Manifest lookup backing {@link ExpressScanner.supported}. */
function manifestListsExpress(dir: string): boolean | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, "package.json"), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = record[field];
      if (
        typeof deps === "object" &&
        deps !== null &&
        "express" in (deps as Record<string, unknown>)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return null;
  }
}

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

export class ExpressScanner implements RouteScanner {
  readonly id = "express";
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [context.projectRoot];
    let sawManifest = false;
    for (const root of roots) {
      const listed = manifestListsExpress(root);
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

    const contracts: EndpointContract[] = [];
    const facts: MountFact[] = [];
    // Receiver name a mount fact must carry: the *target file's* local
    // name for the exported binding (default imports / aliased named
    // imports make the importer's alias useless for matching).
    const exportedLocalsCache = new Map<string, Map<string, string>>();
    const targetReceiver = (
      binding: ImportBinding,
      mountedName: string,
    ): string => {
      let locals = exportedLocalsCache.get(binding.file);
      if (locals === undefined) {
        locals = new Map<string, string>();
        try {
          if (fs.statSync(binding.file).size <= MAX_FILE_BYTES) {
            const targetAst = parseSource(
              fs.readFileSync(binding.file, "utf8"),
            );
            if (targetAst !== null) {
              locals = exportedLocalNames(targetAst);
            }
          }
        } catch {
          // fall through to the import-name fallback
        }
        exportedLocalsCache.set(binding.file, locals);
      }
      return (
        locals.get(binding.importedName) ??
        (binding.importedName === "default"
          ? mountedName
          : binding.importedName)
      );
    };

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
        const { routes, mounts } = extractExpressRoutes(ast);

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
            data.syntheticHandler = `express-handler@${route.line}`;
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
              facts.push({
                targetFile: filePath,
                receiver: mount.mountedName,
                prefix: mount.prefix,
              });
            } else {
              const targetRow = findFileRow(db, tables, [
                projectPathFor(binding.file),
              ]);
              facts.push({
                targetFile: targetRow?.path ?? projectPathFor(binding.file),
                receiver: targetReceiver(binding, mount.mountedName),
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
