import fs from "node:fs";
import path from "node:path";
import type * as t from "@babel/types";
import type { EndpointContract } from "@nexiq/shared";
import {
  buildTrpcContractId,
  collectSourceFiles,
  createGetEndpointsTool,
  findFileRow,
  hasManifestDependency,
  initEndpointTables,
  listTables,
  parseSource,
  refreshEndpointTables,
  resolveEnclosingEntity,
  resolveEndpointSymbol,
  toProjectPath,
  type RouteScanContext,
  type RouteScanner,
} from "@nexiq/extension-sdk";
import {
  extractTrpcConsumers,
  extractTrpcProviders,
  importBindings,
  importedNames,
  type TrpcConsumerHit,
  type TrpcProviderHit,
  type TrpcUnresolvedRef,
} from "./extract.js";

export const FRAMEWORK = "trpc";

const TRPC_DEPENDENCIES = ["@trpc/server", "@trpc/client", "@trpc/react-query"];

const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"];

/** Maximum cross-file router composition hops. */
const MAX_COMPOSE_DEPTH = 3;

/** Cached parse of a file on disk. */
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

interface ProviderRecord {
  hit: TrpcProviderHit;
  absolutePath: string;
  depth: number;
}

interface PendingRef {
  ref: TrpcUnresolvedRef;
  fromFile: string;
  fromAst: t.File;
  depth: number;
}

function isTrpcManifest(root: string): boolean {
  return hasManifestDependency(root, TRPC_DEPENDENCIES) ?? true;
}

function splitPath(segments: string[]): { router: string; procedure: string } {
  const procedure = segments[segments.length - 1] ?? "";
  return { router: segments.slice(0, -1).join("."), procedure };
}

/** tRPC scanner: procedure providers plus proxy-chain consumers. */
export class TrpcScanner implements RouteScanner {
  readonly id = "trpc";
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    return isTrpcManifest(context.projectRoot);
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initEndpointTables(db);
    const tables = listTables(db);
    const contracts: EndpointContract[] = [];
    const records: ProviderRecord[] = [];
    const pending: PendingRef[] = [];

    for (const absolutePath of collectSourceFiles(projectRoot)) {
      const ast = parseFile(absolutePath);
      if (ast === null) {
        continue;
      }
      const extraction = extractTrpcProviders(ast);
      for (const hit of extraction.providers) {
        records.push({ hit, absolutePath, depth: 0 });
      }
      for (const ref of extraction.unresolved) {
        pending.push({ ref, fromFile: absolutePath, fromAst: ast, depth: 0 });
      }
      const consumers = extractTrpcConsumers(ast);
      if (consumers.length === 0) {
        continue;
      }
      const projectPath = toProjectPath(projectRoot, absolutePath);
      const fileRow = findFileRow(db, tables, [projectPath, absolutePath]);
      for (const hit of consumers) {
        contracts.push(
          this.consumerContract(
            hit,
            projectPath,
            db,
            tables,
            fileRow?.id ?? null,
          ),
        );
      }
    }

    const composedRoots = this.composePendingRefs(pending, records);

    const seen = new Set<string>();
    for (const record of records) {
      // Standalone emission of a router that was composed into a
      // parent router would mint orphan ids at the wrong mount path.
      if (
        record.depth === 0 &&
        record.hit.rootVar !== null &&
        composedRoots.has(`${record.absolutePath}:${record.hit.rootVar}`)
      ) {
        continue;
      }
      const key = `${record.absolutePath}:${record.hit.line}:${record.hit.path.join(".")}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (record.hit.path.length === 0) {
        continue;
      }
      const projectPath = toProjectPath(projectRoot, record.absolutePath);
      const fileRow = findFileRow(db, tables, [projectPath, record.absolutePath]);
      contracts.push(
        this.providerContract(record, projectPath, db, tables, fileRow?.id ?? null),
      );
    }

    refreshEndpointTables(db, contracts, { framework: FRAMEWORK });
  }

  /**
   * Resolve cross-file router references (`{ post: postRouter }` where
   * `postRouter` is imported) by composing the target file's provider
   * paths under the mount prefix, up to {@link MAX_COMPOSE_DEPTH} hops.
   */
  private composePendingRefs(
    pending: PendingRef[],
    records: ProviderRecord[],
  ): Set<string> {
    const composedRoots = new Set<string>();
    for (let index = 0; index < pending.length; index += 1) {
      const item = pending[index];
      if (item === undefined || item.depth >= MAX_COMPOSE_DEPTH) {
        continue;
      }
      const source = importBindings(item.fromAst).get(item.ref.name);
      if (source === undefined) {
        continue;
      }
      const target = resolveRelativeImport(item.fromFile, source);
      if (target === null) {
        continue;
      }
      const targetAst = parseFile(target);
      if (targetAst === null) {
        continue;
      }
      const original = importedNames(item.fromAst).get(item.ref.name) ?? item.ref.name;
      const extraction = extractTrpcProviders(targetAst);
      const matching = extraction.providers.filter(
        (hit) => hit.rootVar === original,
      );
      const chosen = matching.length > 0 ? matching : extraction.providers;
      for (const hit of chosen) {
        if (hit.rootVar !== null) {
          composedRoots.add(`${target}:${hit.rootVar}`);
        }
        records.push({
          hit: { ...hit, path: [...item.ref.prefix, ...hit.path] },
          absolutePath: target,
          depth: item.depth + 1,
        });
      }
      for (const ref of extraction.unresolved) {
        pending.push({
          ref: { ...ref, prefix: [...item.ref.prefix, ...ref.prefix] },
          fromFile: target,
          fromAst: targetAst,
          depth: item.depth + 1,
        });
      }
    }
    return composedRoots;
  }

  private providerContract(
    record: ProviderRecord,
    projectPath: string,
    db: RouteScanContext["db"],
    tables: Set<string>,
    fileId: number | null,
  ): EndpointContract {
    const { hit } = record;
    const { router, procedure } = splitPath(hit.path);
    const symbolId =
      hit.rootVar !== null
        ? resolveEndpointSymbol(db, tables, fileId, hit.rootVar)
        : null;
    const confidence = Math.max(0.5, Math.round((0.9 - 0.05 * record.depth) * 100) / 100);
    return {
      id: buildTrpcContractId(router, procedure),
      kind: "trpc",
      role: "provider",
      framework: FRAMEWORK,
      source: "code",
      confidence,
      router: router === "" ? undefined : router,
      procedure,
      symbolId,
      filePath: projectPath,
      line: hit.line,
      column: hit.column,
      data: {
        procedureType: hit.procedureType,
        rootVar: hit.rootVar ?? undefined,
        composedDepth: record.depth,
        originalPath: hit.path.join("."),
      },
    };
  }

  private consumerContract(
    hit: TrpcConsumerHit,
    projectPath: string,
    db: RouteScanContext["db"],
    tables: Set<string>,
    fileId: number | null,
  ): EndpointContract {
    const { router, procedure } = splitPath(hit.path);
    const symbolId =
      fileId !== null && hit.enclosingName !== null
        ? resolveEnclosingEntity(db, tables, fileId, hit.enclosingName, hit.line)
        : null;
    return {
      id: buildTrpcContractId(router, procedure),
      kind: "trpc",
      role: "consumer",
      framework: FRAMEWORK,
      source: "code",
      confidence: 0.85,
      router: router === "" ? undefined : router,
      procedure,
      symbolId,
      filePath: projectPath,
      line: hit.line,
      column: hit.column,
      data: {
        hook: hit.terminal,
        procedurePath: hit.path.join("."),
        originalPath: hit.path.join("."),
      },
    };
  }
}

export const getEndpointsTool = createGetEndpointsTool(FRAMEWORK);
