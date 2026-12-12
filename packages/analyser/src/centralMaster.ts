import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type {
  ComponentDBResolve,
  ComponentFile,
  ComponentFileVar,
  ComponentInfoRender,
  DataEdge,
  JsonData,
  TypeData,
  TypeDataDeclare,
  WorkspacePackageRow,
} from "@nexiq/shared";
import { discoverWorkspacePackages } from "./workspace.ts";
import {
  discoverFiles,
  discoverTsconfigFiles,
  getViteConfig,
} from "./analyzer/utils.ts";
import { PackageJson } from "./db/packageJson.ts";
import { SqliteDB } from "./db/sqlite.ts";
import type { CrossPackageImportRelation } from "./db/sqlite.ts";
import { planWorkers } from "./memory.ts";
import { PackageMaster } from "./packageMaster.ts";
import { WorkspaceWorkerPool, resolveWorkerScript } from "./workerPool.ts";
import { writeGraphJson } from "./stream-output.ts";
import type {
  AnalyzeProjectOptions,
  AnalyzeProjectResult,
  GraphOutputMode,
  PackageAnalysisSummary,
  PhaseCallback,
  ResolvedCrossPackageRelation,
  WorkspaceAnalysisHandoff,
  WorkspaceExternalImport,
  WorkspacePackageExport,
  WorkspaceStarExport,
} from "./types.ts";
import { WorkspaceSqliteDB } from "./workspaceSqlite.ts";
import { resolvePath } from "./utils/path.ts";
import { getDeterministicId } from "./utils/hash.ts";

/**
 * A package summary retained between the analysis phase and the streaming
 * merge. `graph.files` is dropped after the workspace DB consumed the summary
 * (persist mode): the per-package sqlite is then the source of truth, so
 * files are optional here while the rest of the graph shape is unchanged.
 */
type WorkspaceSummaryGraph = {
  src: string;
  edges: DataEdge[];
  files?: Record<string, ComponentFile> | undefined;
  resolve: ComponentDBResolve[];
};

type WorkspaceSummary = Omit<PackageAnalysisSummary, "dbPath" | "graph"> & {
  dbPath: string;
  graph: WorkspaceSummaryGraph;
};

function getWorkspaceRunId(rootDir: string) {
  return `workspace:${rootDir.replace(/[^a-zA-Z0-9_-]/g, "_")}:${Date.now()}`;
}

/**
 * Bumped whenever the digest input format changes so old artifacts cannot be
 * mistaken for current ones.
 */
const PACKAGE_DIGEST_VERSION = "package-digest-v1";

/** Merge-phase contribution of one package, replayed verbatim on a skip. */
type PackageStreamArtifact = {
  /** Canonical usage edges before the merge-level dedupe, so replay keeps the
   * same "first package wins" behaviour when other packages changed. */
  usageEdges: DataEdge[];
  /** `crossPackageImport` resolve tasks produced by type rewriting. */
  typeResolve: ComponentDBResolve[];
  /** Workspace error rows produced by the same type rewriting. */
  typeErrors: {
    file_path: string;
    source_name: string;
    source_module: string;
    message: string;
  }[];
  fileCount: number;
};

/**
 * Everything the next run needs to replay a package without touching its
 * files: the handoff (the only package data the cross-package pass reads),
 * the package-local graph arrays, and the stream contribution above.
 * Persisted in `package_run_artifacts` and valid exactly while the package
 * digest and every dependency digest are unchanged.
 */
type PackageArtifactPayload = {
  packageId: string;
  packageName: string;
  analysisRunId: string;
  filesTotal: number;
  filesSucceeded: number;
  filesFailed: number;
  resolveErrors: number;
  handoff: WorkspaceAnalysisHandoff;
  localEdges: DataEdge[];
  localResolve: ComponentDBResolve[];
  stream: PackageStreamArtifact;
};

type PackageInput = {
  files: string[];
  /** Files excluded by the >2 MB discovery guard. */
  filesSkippedLarge: number;
  packageId: string;
  digest: string;
};

function readPackageStamps(
  dbPath: string,
): Map<string, { fingerprint: string; hash: string }> | null {
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  try {
    const db = new SqliteDB(dbPath, { readonly: true });
    try {
      return db.getFileCacheStamps();
    } finally {
      db.close();
    }
  } catch {
    // An older schema opened read-only cannot run its migration; treat the
    // package as changed and let the writable open migrate it.
    return null;
  }
}

/**
 * Content digest of everything that can change a package's contribution to a
 * workspace run: file content hashes (read from the package DB when the
 * stat fingerprint still matches, so warm runs only hash touched files),
 * deletions, package/config files, and the package's relative location.
 */
function computePackageDigest(
  rootDir: string,
  pkgPath: string,
  files: string[],
  dbPath: string,
  viteConfigPath: string | null | undefined,
): string {
  const parts: string[] = [
    PACKAGE_DIGEST_VERSION,
    path.relative(rootDir, pkgPath) || ".",
  ];
  const stamps = readPackageStamps(dbPath);
  const current = new Set<string>();
  for (const fileName of files) {
    const key = `/${fileName}`;
    current.add(key);
    const absolute = resolvePath(pkgPath, fileName);
    const stamp = stamps?.get(key);
    let hash = stamp?.hash;
    if (!stamp || !hash) {
      try {
        hash = getDeterministicId(fs.readFileSync(absolute));
      } catch {
        hash = "unreadable";
      }
    } else {
      try {
        const stat = fs.statSync(absolute);
        if (`${stat.size}:${stat.mtimeMs}` !== stamp.fingerprint) {
          hash = getDeterministicId(fs.readFileSync(absolute));
        }
      } catch {
        hash = "unreadable";
      }
    }
    parts.push(`file\u0000${fileName}\u0000${hash}`);
  }
  if (stamps) {
    for (const key of stamps.keys()) {
      if (!current.has(key)) {
        parts.push(`deleted\u0000${key}`);
      }
    }
  }

  const configPaths = new Set<string>([
    path.join(pkgPath, "package.json"),
    path.join(pkgPath, "tsconfig.json"),
    path.join(pkgPath, "jsconfig.json"),
    path.join(rootDir, "tsconfig.json"),
    path.join(rootDir, "nexiq.config.json"),
  ]);
  if (viteConfigPath) {
    configPaths.add(viteConfigPath);
  }
  for (const config of discoverTsconfigFiles(pkgPath)) {
    configPaths.add(path.join(pkgPath, config));
  }
  for (const configPath of Array.from(configPaths).sort()) {
    let hash = "-";
    try {
      hash = getDeterministicId(fs.readFileSync(configPath));
    } catch {
      // Missing optional config is part of the digest as "-".
    }
    parts.push(`config\u0000${configPath}\u0000${hash}`);
  }
  return getDeterministicId(parts.join("\n"));
}

function isPackageArtifactPayload(
  value: unknown,
): value is PackageArtifactPayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const payload = value as Partial<PackageArtifactPayload>;
  const handoff = payload.handoff;
  const stream = payload.stream;
  return (
    typeof payload.packageId === "string" &&
    typeof payload.packageName === "string" &&
    typeof payload.analysisRunId === "string" &&
    typeof payload.filesTotal === "number" &&
    typeof payload.filesSucceeded === "number" &&
    typeof payload.filesFailed === "number" &&
    typeof payload.resolveErrors === "number" &&
    handoff != null &&
    typeof handoff === "object" &&
    Array.isArray(handoff.exports) &&
    Array.isArray(handoff.externalImports) &&
    Array.isArray(handoff.dependencies) &&
    Array.isArray(payload.localEdges) &&
    Array.isArray(payload.localResolve) &&
    stream != null &&
    typeof stream === "object" &&
    Array.isArray(stream.usageEdges) &&
    Array.isArray(stream.typeResolve) &&
    Array.isArray(stream.typeErrors) &&
    typeof stream.fileCount === "number"
  );
}

/** Workspace package names a handoff imports; skip validity needs their digests. */
function getWorkspaceImportNames(
  handoff: WorkspaceAnalysisHandoff,
  isWorkspaceName: (name: string) => boolean,
): string[] {
  const names = new Set<string>();
  for (const externalImport of handoff.externalImports) {
    const targetName = getPackageNameFromModule(externalImport.sourceModule);
    if (isWorkspaceName(targetName)) {
      names.add(targetName);
    }
  }
  return Array.from(names).sort();
}

function withPhase<T>(
  onPhase: PhaseCallback | undefined,
  phase: string,
  fn: () => T,
): T {
  if (!onPhase) return fn();
  const start = performance.now();
  const result = fn();
  onPhase(phase, performance.now() - start);
  return result;
}

async function withPhaseAsync<T>(
  onPhase: PhaseCallback | undefined,
  phase: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!onPhase) return fn();
  const start = performance.now();
  const result = await fn();
  onPhase(phase, performance.now() - start);
  return result;
}

/**
 * Post-package workspace progress. The server forks the analysis and captures
 * this worker's stderr, so these lines make a slow merge attributable (and
 * appear in the tail of a timeout error) instead of silent (issue #156).
 */
function logWorkspaceProgress(message: string): void {
  process.stderr.write(`workspace merge: ${message}\n`);
}

/** Elapsed wall time since `startMs`, in seconds with one decimal. */
function secondsSince(startMs: number): string {
  return ((performance.now() - startMs) / 1000).toFixed(1);
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
) {
  const queue = [...items];
  const runners = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (!item) {
        return;
      }
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function getPackageDbPath(packageDbDir: string, packagePath: string) {
  const safe = packagePath.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(packageDbDir, `${safe}.sqlite`);
}

function getWorkspaceScopes(packageNames: string[]) {
  const scopes = new Set<string>();
  for (const packageName of packageNames) {
    if (packageName.startsWith("@")) {
      const [scope] = packageName.split("/");
      if (scope) {
        scopes.add(scope);
      }
    }
  }
  return scopes;
}

function getPackageNameFromModule(sourceModule: string) {
  if (sourceModule.startsWith("@")) {
    const parts = sourceModule.split("/");
    return parts.slice(0, 2).join("/");
  }
  return sourceModule.split("/")[0] || sourceModule;
}

function stripExtension(filePath: string) {
  return filePath.replace(/\.(tsx?|jsx?|mjs|cjs)$/, "");
}

function toRootRelativePath(
  workspaceRoot: string,
  packageDir: string,
  filePath: string,
) {
  const withoutLeadingSlash = filePath.replace(/^\//, "");
  const relative = path
    .relative(workspaceRoot, path.join(packageDir, withoutLeadingSlash))
    .replaceAll(path.sep, "/");
  return relative.startsWith("/") ? relative : `/${relative}`;
}

function createCrossPackageResolveTask(
  externalImport: WorkspaceExternalImport,
  message: string,
): ComponentDBResolve {
  return {
    type: "crossPackageImport",
    fileName: externalImport.filePath,
    source: externalImport.sourceModule,
    localName: externalImport.localName,
    importedName: externalImport.importedName,
    importType: externalImport.importType,
    importKind: externalImport.importKind,
    message,
  };
}

function getImportSymbolId(filePath: string, localName: string) {
  return `symbol:import:${filePath}:${localName}`;
}

function getCrossPackageErrorId(
  runId: string,
  externalImport: WorkspaceExternalImport,
) {
  return `${runId}:${externalImport.packageId}:${externalImport.filePath}:${externalImport.localName}:${externalImport.sourceModule}`;
}

function matchesEntryCandidate(filePath: string, entryCandidates: string[]) {
  const normalized = stripExtension(filePath.replace(/^\//, ""));
  return entryCandidates.some((candidate) => {
    const candidateNoExt = stripExtension(
      candidate.replace(/^\.\//, "").replace(/^\//, ""),
    );
    return (
      normalized === candidateNoExt || normalized.endsWith(`/${candidateNoExt}`)
    );
  });
}

function matchesSubpath(filePath: string, subpath?: string) {
  if (!subpath) {
    return true;
  }

  const normalizedFile = stripExtension(filePath.replace(/^\//, ""));
  const normalizedSubpath = stripExtension(subpath.replace(/^\//, ""));
  return (
    normalizedFile === normalizedSubpath ||
    normalizedFile === `${normalizedSubpath}/index` ||
    normalizedFile.endsWith(`/${normalizedSubpath}`) ||
    normalizedFile.endsWith(`/${normalizedSubpath}/index`) ||
    normalizedFile.endsWith(`/src/${normalizedSubpath}`) ||
    normalizedFile.endsWith(`/src/${normalizedSubpath}/index`)
  );
}

interface WorkspaceFileOwner {
  packageId: string;
  packageName: string;
  relativePath: string;
}

/**
 * Map an absolute import target back to the workspace package that owns it.
 * The longest matching package directory wins, so a root package that contains
 * every other package never shadows the real owner.
 */
function findWorkspaceFileOwner(
  packagesByDir: ReadonlyArray<{
    packageId: string;
    packageName: string;
    dir: string;
  }>,
  filePath: string,
): WorkspaceFileOwner | undefined {
  const normalized = path.resolve(filePath);
  let best:
    | { pkg: (typeof packagesByDir)[number]; dir: string }
    | undefined;
  for (const pkg of packagesByDir) {
    const dir = path.resolve(pkg.dir);
    if (normalized !== dir && !normalized.startsWith(`${dir}${path.sep}`)) {
      continue;
    }
    if (!best || dir.length > best.dir.length) {
      best = { pkg, dir };
    }
  }
  if (!best) return undefined;
  return {
    packageId: best.pkg.packageId,
    packageName: best.pkg.packageName,
    relativePath: path
      .relative(best.dir, normalized)
      .split(path.sep)
      .join("/"),
  };
}

type ExportMatchResult =
  | { match: WorkspacePackageExport }
  | { failure: "unsupportedType" | "noMatch" | "ambiguous" };

/**
 * Per-package lookup tables for export resolution, built once from the
 * package's handoff exports. Every list keeps the handoff's export order, so
 * the winner of an ambiguous match is the same export the previous
 * `filter(matchesSubpath)` scan picked.
 */
interface PackageExportIndex {
  all: WorkspacePackageExport[];
  byName: Map<string, WorkspacePackageExport[]>;
  byDefault: WorkspacePackageExport[];
  bySubpath: Map<string, WorkspacePackageExport[]>;
  /** Raw subpath -> normalised form (extension and leading slash removed). */
  normalizedSubpath: Map<string, string>;
}

const packageExportIndexes = new WeakMap<
  WorkspacePackageExport[],
  PackageExportIndex
>();

/**
 * Register every normalised subpath `matchesSubpath` would accept for this
 * file: each segment-aligned suffix of the file path, plus the parent path
 * when the file is a directory `index`.
 */
/**
 * Every normalised subpath `matchesSubpath` would accept for a file: each
 * segment-aligned suffix of the file path, plus the parent path when the file
 * is a directory `index`.
 */
function subpathKeysFor(normalizedFile: string): Set<string> {
  const keys = new Set<string>();
  const addSuffixes = (value: string) => {
    let start = 0;
    while (start < value.length) {
      keys.add(value.slice(start));
      const next = value.indexOf("/", start);
      if (next === -1) {
        break;
      }
      start = next + 1;
    }
  };

  addSuffixes(normalizedFile);
  if (normalizedFile.endsWith("/index")) {
    addSuffixes(normalizedFile.slice(0, -"/index".length));
  }
  return keys;
}

function addSubpathKeys(
  bySubpath: Map<string, WorkspacePackageExport[]>,
  target: WorkspacePackageExport,
  normalizedFile: string,
): void {
  for (const key of subpathKeysFor(normalizedFile)) {
    const list = bySubpath.get(key);
    if (list) {
      list.push(target);
    } else {
      bySubpath.set(key, [target]);
    }
  }
}

function getPackageExportIndex(
  targetExports: WorkspacePackageExport[],
): PackageExportIndex {
  const cached = packageExportIndexes.get(targetExports);
  if (cached) {
    return cached;
  }

  const index: PackageExportIndex = {
    all: targetExports,
    byName: new Map(),
    byDefault: [],
    bySubpath: new Map(),
    normalizedSubpath: new Map(),
  };
  for (const target of targetExports) {
    if (target.isDefault) {
      index.byDefault.push(target);
    }
    const named = index.byName.get(target.exportName);
    if (named) {
      named.push(target);
    } else {
      index.byName.set(target.exportName, [target]);
    }
    addSubpathKeys(
      index.bySubpath,
      target,
      stripExtension(target.filePath.replace(/^\//, "")),
    );
  }

  packageExportIndexes.set(targetExports, index);
  return index;
}

/**
 * Pure export lookup for one target package. Both the name and subpath
 * filters are served from the package index; the smaller candidate list is
 * filtered by the other predicate, so a bare package import costs one map
 * lookup instead of a scan of every export. The relation itself stays
 * per-import because it carries the importing file's ids.
 */
const workspaceStarClosures = new WeakMap<
  WorkspacePackageExport[],
  Map<string, Set<string>>
>();

function normalizeExportPath(value: string) {
  return stripExtension(value.replace(/\\/g, "/").replace(/^\/+/, ""));
}

/**
 * Resolve every `export *` / `export type *` chain in a package to the files
 * each barrel re-exports, transitively. Public entry points are usually
 * assembled from a star barrel, so a name imported through that barrel is
 * declared in one of these files rather than in the barrel itself.
 */
function buildStarClosure(
  entries: WorkspaceStarExport[],
): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>();
  for (const entry of entries) {
    const from = normalizeExportPath(entry.filePath);
    const targets = edges.get(from) ?? new Set<string>();
    for (const source of entry.sources) {
      // The analyser stores a star target already resolved against the barrel
      // (getImportFileName), so only an unresolved relative specifier is
      // joined here.
      const resolved = normalizeExportPath(
        source.startsWith(".")
          ? path.posix.join(path.posix.dirname(`/${from}`), source)
          : source,
      );
      targets.add(resolved);
      targets.add(`${resolved}/index`);
    }
    if (targets.size > 0) {
      edges.set(from, targets);
    }
  }

  const closure = new Map<string, Set<string>>();
  for (const start of edges.keys()) {
    const reached = new Set<string>();
    const stack = [...(edges.get(start) ?? [])];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (next === start || reached.has(next)) {
        continue;
      }
      reached.add(next);
      for (const hop of edges.get(next) ?? []) {
        stack.push(hop);
      }
    }
    closure.set(start, reached);
  }
  // The subpath handed to the merge can be package-relative or a bare
  // subpath such as `lib/api/types`, so index the closure under every key
  // `matchesSubpath` accepts for the barrel file.
  for (const [start, reached] of [...closure]) {
    for (const key of subpathKeysFor(start)) {
      closure.set(key, reached);
    }
  }
  return closure;
}

function registerStarClosure(handoff: WorkspaceAnalysisHandoff) {
  workspaceStarClosures.set(
    handoff.exports,
    buildStarClosure(handoff.starExports ?? []),
  );
}

function matchesStarReexport(
  targetExports: WorkspacePackageExport[],
  subpath: string | undefined,
  candidateFilePath: string,
) {
  if (!subpath) {
    return false;
  }
  const reached = workspaceStarClosures
    .get(targetExports)
    ?.get(normalizeExportPath(subpath));
  if (!reached) {
    return false;
  }
  const candidate = normalizeExportPath(candidateFilePath);
  return reached.has(candidate) || reached.has(`${candidate}/index`);
}

function matchExport(
  targetExports: WorkspacePackageExport[],
  entryCandidates: string[],
  subpath: string | undefined,
  importType: string,
  importedName: string,
): ExportMatchResult {
  if (
    importType !== "default" &&
    importType !== "named" &&
    importType !== "type"
  ) {
    return { failure: "unsupportedType" };
  }

  const index = getPackageExportIndex(targetExports);
  const namedCandidates =
    importType === "default"
      ? index.byDefault
      : index.byName.get(importedName);
  if (!namedCandidates) {
    return { failure: "noMatch" };
  }

  let normalizedSubpath: string | undefined;
  if (subpath) {
    normalizedSubpath = index.normalizedSubpath.get(subpath);
    if (normalizedSubpath === undefined) {
      normalizedSubpath = stripExtension(subpath.replace(/^\//, ""));
      index.normalizedSubpath.set(subpath, normalizedSubpath);
    }
  }
  const scopedCandidates =
    normalizedSubpath === undefined
      ? index.all
      : (index.bySubpath.get(normalizedSubpath) ?? []);

  let candidates: WorkspacePackageExport[];
  if (normalizedSubpath === undefined) {
    candidates = namedCandidates;
  } else if (
    scopedCandidates.length === 0 ||
    namedCandidates.length <= scopedCandidates.length
  ) {
    // A barrel that re-exports through `export *` has no export rows of its
    // own, so an empty scoped list is not a miss: the name lives one star hop
    // away in another file of the same package.
    candidates = namedCandidates.filter(
      (candidate) =>
        matchesSubpath(candidate.filePath, subpath) ||
        matchesStarReexport(targetExports, subpath, candidate.filePath),
    );
  } else {
    candidates = scopedCandidates.filter((candidate) =>
      importType === "default"
        ? candidate.isDefault
        : candidate.exportName === importedName,
    );
  }

  if (candidates.length === 0) {
    return { failure: "noMatch" };
  }

  if (candidates.length > 1) {
    const preferred = candidates.filter((candidate) =>
      matchesEntryCandidate(candidate.filePath, entryCandidates),
    );
    if (preferred.length === 1) {
      candidates = preferred;
    }
  }

  if (candidates.length > 1) {
    return { failure: "ambiguous" };
  }

  return { match: candidates[0]! };
}

function exportMatchError(
  failure: "unsupportedType" | "noMatch" | "ambiguous",
  sourceModule: string,
  importType: string,
): string {
  switch (failure) {
    case "unsupportedType":
      return `Unsupported workspace import type ${importType}`;
    case "noMatch":
      return `No matching export found for ${sourceModule}`;
    case "ambiguous":
      return `Ambiguous export match for ${sourceModule}`;
  }
}

function resolveImportAgainstExports(
  externalImport: WorkspaceExternalImport,
  targetExports: WorkspacePackageExport[],
  entryCandidates: string[],
  resolvedTargetPath?: string,
): {
  relation?: ResolvedCrossPackageRelation;
  error?: string;
} {
  // A resolved on-disk target (`@mattermost/client` -> packages/client/src)
  // supersedes the bare-module subpath, which is empty for the package root.
  const subpath = resolvedTargetPath ?? externalImport.sourceSubpath;
  const result = matchExport(
    targetExports,
    entryCandidates,
    subpath,
    externalImport.importType,
    externalImport.importedName || externalImport.localName,
  );
  if ("failure" in result) {
    return {
      error: exportMatchError(
        result.failure,
        externalImport.sourceModule,
        externalImport.importType,
      ),
    };
  }

  const match = result.match;
  return { relation: buildCrossPackageRelation(externalImport, match) };
}

function buildCrossPackageRelation(
  externalImport: WorkspaceExternalImport,
  match: WorkspacePackageExport,
): ResolvedCrossPackageRelation {
  return {
    fromPackageId: externalImport.packageId,
    fromPackageName: externalImport.packageName,
    toPackageId: match.packageId,
    toPackageName: match.packageName,
    sourceFilePath: externalImport.filePath,
    targetFilePath: match.filePath,
    sourceLocalName: externalImport.localName,
    targetExportName: match.exportName,
    targetExportId: match.exportId,
    sourceImportId: getImportSymbolId(
      externalImport.filePath,
      externalImport.localName,
    ),
    relationKind: "import",
  };
}

type StringReplacement = {
  from: string;
  to: string;
};

type CanonicalImportResolution = {
  canonicalFilePath: string;
  localName: string;
  sourceImportId: string;
  targetExportId: string;
};

type NamespaceBinding = {
  externalImport: WorkspaceExternalImport;
  targetPackageName: string;
};

type WorkspacePackageBinding = {
  packageId: string;
  handoff: WorkspaceAnalysisHandoff;
  srcDir: string;
  remapContext?: PackageGraphRemapContext;
};

type TypeRewriteContext = {
  resolvedImportTargets: Map<string, string>;
  namespaceBindings: Map<string, NamespaceBinding>;
  packageByName: Map<string, WorkspacePackageBinding>;
  workspaceScopes: Set<string>;
  sourceFilePath: string;
  sourcePackageId: string;
  sourcePackageName: string;
  onUnresolved: (
    sourceModule: string,
    exportName: string,
    message: string,
  ) => void;
};

function qualifyGraphId(packageId: string, id: string) {
  return `workspace:${packageId}:${id}`;
}

function sortReplacements(replacements: Iterable<StringReplacement>) {
  return Array.from(replacements).sort((a, b) => b.from.length - a.from.length);
}

function applyStringReplacements(
  value: string,
  replacements: StringReplacement[],
) {
  // This is only for tests and is very slow, so we should only include it in test
  if (process.env.MODE !== "test") {
    return value;
  }
  if (replacements.length === 0) {
    return value;
  }
  const map = new Map<string, string>();
  for (const r of replacements) {
    map.set(r.from, r.to);
  }

  // Create a regex that matches any of the 'from' strings, escaped for regex
  // Sort by length descending to match longest possible string first (standard for ID remapping)
  const sortedKeys = replacements
    .map((r) => r.from)
    .sort((a, b) => b.length - a.length);
  const pattern = sortedKeys
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const regex = new RegExp(`"(${pattern})"`, "g");

  return value.replace(regex, (match, p1) => {
    const to = map.get(p1);
    return to ? JSON.stringify(to) : match;
  });
}

function remapJsonValue<T>(value: T, replacements: StringReplacement[]): T {
  if (process.env.MODE !== "test" || replacements.length === 0) {
    return value;
  }
  return JSON.parse(
    applyStringReplacements(JSON.stringify(value), replacements),
  ) as T;
}

function collectFileLocalGraphIds(file: ComponentFile) {
  const ids = new Set<string>();

  ids.add(`scope:module:${file.path}`);
  for (const fileImport of Object.values(file.import)) {
    ids.add(`entity:import:${file.path}:${fileImport.localName}`);
    ids.add(`symbol:import:${file.path}:${fileImport.localName}`);
  }

  const walk = (value: unknown, parentKey?: string) => {
    if (!value) {
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, parentKey);
      }
      return;
    }

    if (typeof value !== "object") {
      return;
    }

    const record = value as Record<string, unknown>;
    if (typeof record.id === "string") {
      ids.add(record.id);
    }
    if (typeof record.instanceId === "string") {
      ids.add(record.instanceId);
    }
    if (typeof record.parentId === "string") {
      ids.add(record.parentId);
    }

    for (const [key, child] of Object.entries(record)) {
      if (
        child &&
        typeof child === "object" &&
        !Array.isArray(child) &&
        ["var", "children", "dependencies", "effects", "tsTypes"].includes(key)
      ) {
        for (const nestedKey of Object.keys(child as Record<string, unknown>)) {
          ids.add(nestedKey);
        }
      }
      walk(child, key);
    }
  };

  walk(file);
  return ids;
}

type PackageGraphRemapContext = {
  canonicalPathByFile: Map<string, string>;
  globalIdMap: Map<string, string>;
  fileReplacementsByPath: Map<string, StringReplacement[]>;
  ambiguousGlobalIds: Set<string>;
};

function createPackageGraphRemapContext(): PackageGraphRemapContext {
  return {
    canonicalPathByFile: new Map(),
    globalIdMap: new Map(),
    fileReplacementsByPath: new Map(),
    ambiguousGlobalIds: new Set(),
  };
}

/**
 * Folds one file into a package's remap context. Incremental so the workspace
 * merge can build the context while streaming files from sqlite one at a
 * time (each file read from sqlite exactly once per run).
 */
function addFileToPackageGraphRemapContext(
  workspaceRoot: string,
  packageDir: string,
  packageId: string,
  remapContext: PackageGraphRemapContext,
  file: ComponentFile,
) {
  const {
    canonicalPathByFile,
    globalIdMap,
    fileReplacementsByPath,
    ambiguousGlobalIds,
  } = remapContext;

  const addGlobalId = (oldId: string, newId: string) => {
    if (ambiguousGlobalIds.has(oldId)) {
      return;
    }
    const existing = globalIdMap.get(oldId);
    if (!existing) {
      globalIdMap.set(oldId, newId);
      return;
    }
    if (existing !== newId) {
      globalIdMap.delete(oldId);
      ambiguousGlobalIds.add(oldId);
    }
  };

  const isTest = process.env.MODE === "test";

  const canonicalPath = toRootRelativePath(
    workspaceRoot,
    packageDir,
    file.path,
  );
  canonicalPathByFile.set(file.path, canonicalPath);

  if (isTest) {
    const fileLocalIds = collectFileLocalGraphIds(file);
    const replacements = new Map<string, string>();
    replacements.set(file.path, canonicalPath);
    addGlobalId(file.path, canonicalPath);

    for (const oldId of fileLocalIds) {
      const qualifiedId = qualifyGraphId(packageId, oldId);
      replacements.set(oldId, qualifiedId);
      addGlobalId(oldId, qualifiedId);
    }

    fileReplacementsByPath.set(
      file.path,
      sortReplacements(
        Array.from(replacements.entries()).map(([from, to]) => ({
          from,
          to,
        })),
      ),
    );
  }
}

function buildPackageGraphRemapContext(
  workspaceRoot: string,
  packageDir: string,
  packageId: string,
  files: Iterable<ComponentFile>,
): PackageGraphRemapContext {
  const remapContext = createPackageGraphRemapContext();
  for (const file of files) {
    addFileToPackageGraphRemapContext(
      workspaceRoot,
      packageDir,
      packageId,
      remapContext,
      file,
    );
  }
  return remapContext;
}

function remapResolveTask(
  task: ComponentDBResolve,
  context: PackageGraphRemapContext,
): ComponentDBResolve {
  const fileReplacements =
    context.fileReplacementsByPath.get(task.fileName) || [];
  const globalReplacements = sortReplacements(
    Array.from(context.globalIdMap.entries()).map(([from, to]) => ({
      from,
      to,
    })),
  );
  return remapJsonValue(
    task,
    sortReplacements([...fileReplacements, ...globalReplacements]),
  );
}

function edgeKey(edge: DataEdge) {
  return `${edge.label}:${edge.from}:${edge.to}`;
}

function collectCrossPackageUsageEdges(
  file: ComponentFile,
  canonicalFilePath: string,
  resolvedImportTargets: Map<string, string>,
): DataEdge[] {
  const edges: DataEdge[] = [];
  const seen = new Set<string>();

  const pushEdge = (edge: DataEdge) => {
    const key = edgeKey(edge);
    if (!seen.has(key)) {
      seen.add(key);
      edges.push(edge);
    }
  };

  const getResolvedImportId = (name?: string) => {
    if (!name) {
      return undefined;
    }
    return resolvedImportTargets.get(`${canonicalFilePath}:${name}`);
  };

  const walkRenderChildren = (
    child: ComponentInfoRender | null,
    ownerId: string,
  ) => {
    if (!child) {
      return;
    }

    const targetExportId = child.isDependency
      ? getResolvedImportId(child.tag)
      : undefined;

    if (targetExportId) {
      pushEdge({
        from: targetExportId,
        to: ownerId,
        label: "render",
      });
    }

    for (const grandChild of Object.values(child.children)) {
      walkRenderChildren(grandChild, ownerId);
    }
  };

  const walkVariable = (variable: ComponentFileVar, ownerId?: string) => {
    const currentOwnerId =
      variable.kind === "component" || variable.kind === "hook"
        ? variable.id
        : ownerId;

    if ("hooks" in variable && Array.isArray(variable.hooks)) {
      for (const hookId of variable.hooks) {
        const targetExportId = getResolvedImportId(hookId);
        if (targetExportId) {
          pushEdge({
            from: variable.id,
            to: targetExportId,
            label: "hook",
          });
        }
      }
    }

    if (
      "return" in variable &&
      variable.return &&
      typeof variable.return !== "string"
    ) {
      const returnValue = variable.return;
      if (returnValue.type === "jsx" && currentOwnerId) {
        const targetExportId = getResolvedImportId(returnValue.srcId);

        if (targetExportId) {
          pushEdge({
            from: targetExportId,
            to: currentOwnerId,
            label: "render",
          });
        }
        walkRenderChildren(returnValue.render, currentOwnerId);
      }
    }

    if ("call" in variable && variable.call) {
      const targetExportId =
        getResolvedImportId(variable.call.resolvedId || variable.call.id) ||
        getResolvedImportId(variable.call.name);
      if (targetExportId) {
        pushEdge({
          from: variable.id,
          to: targetExportId,
          label: "hook",
        });
      }
    }

    for (const dependency of Object.values(variable.dependencies || {})) {
      const targetExportId = getResolvedImportId(dependency.id);
      if (targetExportId) {
        pushEdge({
          from: variable.id,
          to: targetExportId,
          label: "hook",
        });
      }
    }

    if (currentOwnerId) {
      if ("render" in variable && variable.render) {
        walkRenderChildren(variable.render, currentOwnerId);
      } else if ("children" in variable && variable.children) {
        for (const child of Object.values(variable.children)) {
          walkRenderChildren(child, currentOwnerId);
        }
      }
    }

    if ("var" in variable && variable.var) {
      for (const nested of Object.values(variable.var)) {
        walkVariable(nested, currentOwnerId);
      }
    }
  };

  for (const variable of Object.values(file.var)) {
    walkVariable(variable);
  }

  return edges;
}

function getSourceSubpath(sourceModule: string) {
  const packageName = getPackageNameFromModule(sourceModule);
  if (!sourceModule.startsWith(packageName)) {
    return undefined;
  }
  const subpath = sourceModule.slice(packageName.length).replace(/^\//, "");
  return subpath || undefined;
}

function resolveCanonicalWorkspaceExport(
  sourceModule: string,
  exportName: string,
  context: TypeRewriteContext,
): { exportId?: string; message?: string } {
  const targetPackageName = getPackageNameFromModule(sourceModule);
  const targetPackage = context.packageByName.get(targetPackageName);
  const isWorkspaceCandidate =
    targetPackage != null ||
    (targetPackageName.startsWith("@") &&
      context.workspaceScopes.has(targetPackageName.split("/")[0] || ""));

  if (!isWorkspaceCandidate) {
    return {};
  }

  if (!targetPackage) {
    return {
      message: `Failed to resolve workspace package import ${sourceModule}`,
    };
  }

  const resolution = resolveImportAgainstExports(
    {
      packageId: context.sourcePackageId,
      packageName: context.sourcePackageName,
      filePath: context.sourceFilePath,
      sourceModule,
      sourcePackageName: targetPackageName,
      sourceSubpath: getSourceSubpath(sourceModule),
      localName: exportName,
      importedName: exportName,
      importType: "type",
      importKind: "type",
    },
    targetPackage.handoff.exports,
    targetPackage.handoff.entryCandidates,
  );

  if (!resolution.relation) {
    return {
      message: resolution.error || `Failed to resolve import ${sourceModule}`,
    };
  }

  const canonicalTargetExportId =
    targetPackage.remapContext?.globalIdMap.get(
      resolution.relation.targetExportId,
    ) || resolution.relation.targetExportId;

  return {
    exportId: canonicalTargetExportId,
  };
}

function rewriteTypeDataRefTargets(
  typeData: TypeData | undefined,
  context: TypeRewriteContext,
) {
  if (!typeData) {
    return;
  }

  const rewriteRef = (ref: Extract<TypeData, { type: "ref" }>) => {
    if (
      ref.refType === "qualified" &&
      ref.unresolvedWorkspace &&
      ref.names.length === 2
    ) {
      const [namespaceId, exportName] = ref.names;
      if (!namespaceId || !exportName) {
        return;
      }

      const namespaceBinding = context.namespaceBindings.get(namespaceId);
      if (!namespaceBinding) {
        return;
      }

      const resolution = resolveCanonicalWorkspaceExport(
        namespaceBinding.externalImport.sourceModule,
        exportName,
        context,
      );
      if (!resolution.exportId) {
        if (resolution.message) {
          context.onUnresolved(
            namespaceBinding.externalImport.sourceModule,
            exportName,
            resolution.message,
          );
        }
        return;
      }

      const namedRef = ref as unknown as Record<string, unknown>;
      namedRef.refType = "named";
      namedRef.name = resolution.exportId;
      delete namedRef.names;
      namedRef.resolvedId = resolution.exportId;
      delete namedRef.unresolvedWorkspace;
      return;
    }

    const currentRef =
      ref.resolvedId || (ref.refType === "named" ? ref.name : ref.names[0]);
    if (!currentRef) {
      return;
    }

    const targetExportId = context.resolvedImportTargets.get(currentRef);
    if (!targetExportId) {
      return;
    }

    if (ref.refType === "named") {
      ref.name = targetExportId;
    } else if (ref.names.length > 0) {
      ref.names[0] = targetExportId;
    }
    ref.resolvedId = targetExportId;
    delete ref.unresolvedWorkspace;
  };

  const rewriteImport = (importType: Extract<TypeData, { type: "import" }>) => {
    if (!importType.qualifier) {
      return;
    }

    if (importType.unresolvedWorkspace || importType.name.startsWith("@")) {
      const resolution = resolveCanonicalWorkspaceExport(
        importType.name,
        importType.qualifier,
        context,
      );
      if (!resolution.exportId) {
        if (resolution.message) {
          context.onUnresolved(
            importType.name,
            importType.qualifier,
            resolution.message,
          );
        }
        return;
      }

      importType.name = resolution.exportId;
      importType.resolvedId = resolution.exportId;
      delete importType.unresolvedWorkspace;
    }
  };

  const rewriteLiteralType = (
    literal: Extract<TypeData, { type: "literal-type" }>["literal"],
  ) => {
    if (literal.type === "template") {
      for (const expression of literal.expression) {
        rewriteTypeDataRefTargets(expression, context);
      }
      return;
    }

    if (literal.type === "unary") {
      rewriteLiteralType(literal.argument);
    }
  };

  switch (typeData.type) {
    case "ref":
      rewriteRef(typeData);
      for (const param of typeData.params || []) {
        rewriteTypeDataRefTargets(param, context);
      }
      return;
    case "import":
      rewriteImport(typeData);
      return;
    case "union":
    case "intersection":
      for (const member of typeData.members) {
        rewriteTypeDataRefTargets(member, context);
      }
      return;
    case "array":
      rewriteTypeDataRefTargets(typeData.element, context);
      return;
    case "parenthesis":
      rewriteTypeDataRefTargets(typeData.members, context);
      return;
    case "type-literal":
      for (const member of typeData.members) {
        if (member.signatureType === "method") {
          for (const parameter of member.parameters) {
            rewriteTypeDataRefTargets(parameter.typeData, context);
          }
          for (const param of member.params) {
            rewriteTypeDataRefTargets(param.constraint, context);
            rewriteTypeDataRefTargets(param.default, context);
          }
          rewriteTypeDataRefTargets(member.return, context);
        } else if (member.signatureType === "index") {
          rewriteTypeDataRefTargets(member.parameter.type, context);
          rewriteTypeDataRefTargets(member.type, context);
        } else {
          rewriteTypeDataRefTargets(member.type, context);
        }
      }
      return;
    case "literal-type":
      rewriteLiteralType(typeData.literal);
      return;
    case "function":
      for (const parameter of typeData.parameters) {
        rewriteTypeDataRefTargets(parameter.typeData, context);
      }
      for (const param of typeData.params) {
        rewriteTypeDataRefTargets(param.constraint, context);
        rewriteTypeDataRefTargets(param.default, context);
      }
      rewriteTypeDataRefTargets(typeData.return, context);
      return;
    case "tuple":
      for (const element of typeData.elements) {
        rewriteTypeDataRefTargets(element.typeData, context);
      }
      return;
    case "index-access":
      rewriteTypeDataRefTargets(typeData.indexType, context);
      rewriteTypeDataRefTargets(typeData.objectType, context);
      return;
    case "query":
      if (typeData.expr.type === "ref") {
        rewriteRef(typeData.expr);
      } else if (typeData.expr.type === "import") {
        const originalName = typeData.expr.name;
        rewriteImport(typeData.expr);
        if (typeData.expr.resolvedId) {
          typeData.expr = {
            type: "ref",
            refType: "named",
            name: typeData.expr.resolvedId,
            resolvedId: typeData.expr.resolvedId,
          };
        } else {
          typeData.expr.name = originalName;
        }
      }
      return;
    case "object":
    case "symbol":
    case "this":
    case "intrinsic":
      return;
    case "type-operator":
      rewriteTypeDataRefTargets(typeData.typeAnnotation, context);
      return;
    case "constructor":
      for (const parameter of typeData.parameters) {
        rewriteTypeDataRefTargets(parameter.typeData, context);
      }
      for (const param of typeData.params) {
        rewriteTypeDataRefTargets(param.constraint, context);
        rewriteTypeDataRefTargets(param.default, context);
      }
      rewriteTypeDataRefTargets(typeData.return, context);
      return;
    case "type-predicate":
      rewriteTypeDataRefTargets(typeData.typeAnnotation, context);
      return;
    case "conditional-type":
      rewriteTypeDataRefTargets(typeData.checkType, context);
      rewriteTypeDataRefTargets(typeData.extendsType, context);
      rewriteTypeDataRefTargets(typeData.trueType, context);
      rewriteTypeDataRefTargets(typeData.falseType, context);
      return;
    case "infer-type":
      rewriteTypeDataRefTargets(typeData.constraint, context);
      return;
    case "mapped-type":
      rewriteTypeDataRefTargets(typeData.typeParameter.constraint, context);
      rewriteTypeDataRefTargets(typeData.typeParameter.default, context);
      rewriteTypeDataRefTargets(typeData.nameType, context);
      rewriteTypeDataRefTargets(typeData.typeAnnotation, context);
      return;
    default:
      return;
  }
}

function rewriteFileEntityData(
  file: ComponentFile,
  context: TypeRewriteContext,
) {
  // 1. Remap imports
  for (const imp of Object.values(file.import || {})) {
    const targetExportId = context.resolvedImportTargets.get(
      `${context.sourceFilePath}:${imp.localName}`,
    );
    if (targetExportId) {
      imp.resolvedId = targetExportId;
    }
  }

  // 2. Recursively remap hook calls in variables
  const walk = (v: ComponentFileVar) => {
    if (v.kind === "hook" && "call" in v && v.call) {
      const targetExportId = context.resolvedImportTargets.get(
        `${context.sourceFilePath}:${v.call.name}`,
      );
      if (targetExportId) {
        v.call.resolvedId = targetExportId;
      }
    }
    if ("var" in v && v.var) {
      for (const nested of Object.values(v.var)) {
        walk(nested);
      }
    }
  };

  for (const variable of Object.values(file.var || {})) {
    walk(variable);
  }
}

function rewriteFileTypeRefTargets(
  file: ComponentFile,
  context: TypeRewriteContext,
) {
  const rewriteTypeDeclare = (typeDeclare: TypeDataDeclare) => {
    if (typeDeclare.type === "interface") {
      if (typeDeclare.extends) {
        typeDeclare.extends = typeDeclare.extends.map(
          (value) => context.resolvedImportTargets.get(value) || value,
        );
      }
      if (typeDeclare.params) {
        for (const param of Object.values(typeDeclare.params)) {
          rewriteTypeDataRefTargets(param.constraint, context);
          rewriteTypeDataRefTargets(param.default, context);
        }
      }
      rewriteTypeDataRefTargets(
        { type: "type-literal", members: typeDeclare.body },
        context,
      );
      return;
    }

    if (typeDeclare.params) {
      for (const param of typeDeclare.params) {
        rewriteTypeDataRefTargets(param.constraint, context);
        rewriteTypeDataRefTargets(param.default, context);
      }
    }
    rewriteTypeDataRefTargets(typeDeclare.body, context);
  };

  const walkVariable = (variable: ComponentFileVar) => {
    if ("propType" in variable && variable.propType) {
      rewriteTypeDataRefTargets(variable.propType, context);
    }

    if ("var" in variable && variable.var) {
      for (const nested of Object.values(variable.var)) {
        walkVariable(nested);
      }
    }
  };

  for (const typeDeclare of Object.values(file.tsTypes || {})) {
    rewriteTypeDeclare(typeDeclare);
  }

  for (const variable of Object.values(file.var || {})) {
    walkVariable(variable);
  }
}

export interface CentralMasterOptions extends AnalyzeProjectOptions {
  srcDir: string;
  cacheData?: JsonData;
}

export class CentralMaster {
  private readonly srcDir: string;
  private readonly options: CentralMasterOptions;
  private readonly onPhase: PhaseCallback | undefined;

  constructor(options: CentralMasterOptions) {
    this.srcDir = options.srcDir;
    this.options = options;
    this.onPhase = options.onPhase;
  }

  /**
   * Reads the workspace graph cache for the single-package fallback. Mirrors
   * the semantics of the single-package path in lib.ts: missing file is
   * silently skipped, malformed JSON warns and continues without a cache.
   */
  private loadFallbackCacheData(): JsonData | undefined {
    const cacheFile = this.options.cacheFile;
    if (!cacheFile || !fs.existsSync(cacheFile)) {
      return undefined;
    }
    try {
      return JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
    } catch (e) {
      console.warn("Failed to load cache", e);
      return undefined;
    }
  }

  public async analyzeWorkspace(): Promise<AnalyzeProjectResult> {
    const workspaceStartMs = performance.now();
    const rootDir = resolvePath(this.srcDir).replace(/[/\\]$/, "");
    const discoveredPackages = (
      await withPhaseAsync(this.onPhase, "discoverPackages", async () =>
        discoverWorkspacePackages(rootDir),
      )
    ).sort((a, b) => (a.path || "").localeCompare(b.path || ""));

    const normalize = (p: string) => {
      if (!p) {
        console.warn("normalize called with undefined/empty path");
        return "";
      }
      try {
        // Use realpath if possible to resolve symlinks
        return fs.realpathSync(resolvePath(rootDir, p)).replace(/[/\\]$/, "");
      } catch {
        return resolvePath(rootDir, p).replace(/[/\\]$/, "");
      }
    };

    const analysisPaths = this.options.analysisPaths?.map(normalize);
    const normalizedRoot = normalize(rootDir);

    const packages = analysisPaths
      ? discoveredPackages.filter((p) => {
          const normalizedP = normalize(p.path);
          // Always include the root package
          if (normalizedP === normalizedRoot) return true;
          // Case-insensitive check for macOS/Windows
          return analysisPaths!.some(
            (ap) => ap.toLowerCase() === normalizedP.toLowerCase(),
          );
        })
      : discoveredPackages;

    if (packages.length === 0) {
      console.warn(
        `No workspace packages matching [${
          this.options.analysisPaths?.join(", ") || ""
        }] found in ${rootDir}. ` +
          `Discovered: [${discoveredPackages
            .map((p) => p.path)
            .join(", ")}]. ` +
          `Falling back to single package analysis.`,
      );
      const packageJson = new PackageJson(rootDir);
      const sqlite =
        this.options.sqlitePath && this.options.persist !== false
          ? new SqliteDB(this.options.sqlitePath)
          : undefined;
      try {
        const discovery = discoverFiles(
          rootDir,
          this.options.ignorePatterns || [],
        );
        const master = new PackageMaster({
          srcDir: rootDir,
          viteConfigPath: getViteConfig(rootDir),
          files: discovery.files,
          filesSkippedLarge: discovery.skippedLarge,
          packageJson,
          // The fallback runs a real single-package analysis, so it needs the
          // workspace graph cache. lib.ts deliberately skips reading it in
          // monorepo mode (workspace packages use per-package SQLite caching),
          // so load it lazily here, only when this fallback actually runs.
          cacheData: this.loadFallbackCacheData(),
          sqlite,
          threads: this.options.fileWorkerThreads,
          tier: this.options.tier ?? "full",
          onPhase: this.onPhase,
          graphOutput: this.options.graphOutput,
          outFile: this.options.outFile,
          pretty: this.options.pretty,
        });
        const summary = await master.analyzePackage();
        return summary.graph;
      } finally {
        sqlite?.close();
      }
    }

    const packageDbDir =
      this.options.packageDbDir || path.join(rootDir, ".nexiq", "packages");
    const centralDbPath =
      this.options.sqlitePath ||
      this.options.centralSqlitePath ||
      path.join(rootDir, ".nexiq", "workspace.sqlite");

    const persist = this.options.persist !== false;
    const workspaceDb = persist
      ? withPhase(
          this.onPhase,
          "workspaceDbOpen",
          () => new WorkspaceSqliteDB(centralDbPath),
        )
      : null;
    const runId = getWorkspaceRunId(rootDir);
    const summaries: WorkspaceSummary[] = [];
    const packageDirById = new Map<string, string>();
    const packageByName = new Map<
      string,
      {
        packageId: string;
        handoff: WorkspaceAnalysisHandoff;
        srcDir: string;
        remapContext?: PackageGraphRemapContext;
        /** Test mode: the package's files read once from sqlite, held until the merge pass consumes them. */
        parsedFiles?: ComponentFile[] | undefined;
        /** File paths of the package (from its per-package db, or the in-memory graph). */
        filePaths?: string[] | undefined;
        /** True when graph.files were dropped after persist and the merge pass rehydrates from sqlite. */
        rehydrated: boolean;
        /** Present on a skipped package: replay this instead of streaming files. */
        artifactStream?: PackageStreamArtifact | undefined;
      }
    >();
    const workspaceScopes = getWorkspaceScopes(packages.map((pkg) => pkg.name));
    const { packageConcurrency, fileWorkerThreads } = planWorkers(
      packages.length,
      {
        packageConcurrency: this.options.packageConcurrency,
        fileWorkerThreads: this.options.fileWorkerThreads,
      },
    );

    // A workspace package that contains another workspace package must not
    // analyse the nested package's files: the nested package owns its subtree.
    // Otherwise one canonical path lands in two package DBs, which the golden
    // dump rejects as an integrity error, and the parent pays for the same file
    // twice. Discovery is the source of truth here rather than the
    // `analysisPaths` selection: analysing only the parent must not absorb the
    // nested packages' files.
    const nestedPackageDirs = new Map<string, string[]>();
    for (const pkg of discoveredPackages) {
      const dirs: string[] = [];
      for (const other of discoveredPackages) {
        if (other.path === pkg.path) continue;
        const rel = path.relative(pkg.path, other.path);
        if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
          continue;
        }
        dirs.push(`${rel}/**`);
      }
      if (dirs.length > 0) {
        nestedPackageDirs.set(pkg.path, dirs);
      }
    }

    // Output mode. "memory" accumulates the full merged files Record and
    // returns it (the pre-graphOutput contract). "file" streams the merged
    // JSON document straight to disk from the fused pass; "sqlite" runs the
    // same pass but only feeds the workspace DB rows written incrementally
    // during it — the merged files Record is never materialized in either.
    const graphOutput: GraphOutputMode =
      this.options.graphOutput === "file" ||
      this.options.graphOutput === "sqlite"
        ? this.options.graphOutput
        : "memory";
    const isTest = process.env.MODE === "test";

    // Package-level no-change skip. Only sqlite output is skipped: its
    // result lives entirely in the workspace DB, so an unchanged package's
    // previous contribution (handoff rows + stream edges) can be replayed
    // without reading a single file blob. Memory and file output always
    // rehydrate because they must materialize every file. Test mode is
    // excluded so the byte-identity suites always take the full path.
    const skipEligible =
      persist && workspaceDb != null && !isTest && graphOutput === "sqlite";
    // Verification/debug switch: take the full path but keep the previous
    // run's artifacts, so carried-forward data can be compared with a skip.
    const skipEnabled =
      skipEligible && process.env.NEXIQ_DISABLE_PACKAGE_SKIP !== "1";
    const packageInputs = new Map<string, PackageInput>();
    const packageIdByName = new Map<string, string>();
    const packageInputById = new Map<string, PackageInput>();
    const reusablePackages = new Map<string, PackageArtifactPayload>();

    if (skipEligible) {
      withPhase(this.onPhase, "packageDigest", () => {
        for (const pkg of packages) {
          const extraIgnores = nestedPackageDirs.get(pkg.path) ?? [];
          const discovery = discoverFiles(pkg.path, [
            ...(this.options.ignorePatterns || []),
            ...extraIgnores,
          ]);
          const files = discovery.files;
          const packageJson = new PackageJson(pkg.path);
          const raw = packageJson.rawData as {
            name?: string;
            version?: string;
          };
          const packageName = raw.name || pkg.name;
          const packageId =
            raw.name && raw.version
              ? `${raw.name}@${raw.version}`
              : pkg.path;
          const dbPath = getPackageDbPath(packageDbDir, pkg.path);
          const digest = computePackageDigest(
            rootDir,
            pkg.path,
            files,
            dbPath,
            getViteConfig(pkg.path),
          );
          const input: PackageInput = {
            files,
            filesSkippedLarge: discovery.skippedLarge,
            packageId,
            digest,
          };
          packageInputs.set(pkg.path, input);
          packageInputById.set(packageId, input);
          packageIdByName.set(packageName, packageId);
        }

        const previousRunId = workspaceDb!.getLatestCompletedRunId();
        if (!previousRunId) {
          return;
        }
        const previousMetas =
          workspaceDb!.getPackageArtifactMetas(previousRunId);
        // Only names that are actual workspace packages can invalidate a
        // skip. A shared scope is not enough: mattermost's root imports
        // @mattermost/compass-* packages that live outside the workspace.
        const isWorkspaceName = (name: string) => packageIdByName.has(name);

        const evaluated = new Map<string, PackageArtifactPayload | null>();
        const evaluating = new Set<string>();
        // A package's imports resolve against its dependencies' exports, and
        // a dependency can re-export another package's symbols. Reusing a
        // package therefore requires every transitive dependency to be
        // reusable too, not just its direct imports. Cycles are not reused
        // (safe, and no workspace measured here has one).
        const evaluate = (
          packageId: string,
        ): PackageArtifactPayload | undefined => {
          if (evaluated.has(packageId)) {
            return evaluated.get(packageId) ?? undefined;
          }
          const input = packageInputById.get(packageId);
          const meta = previousMetas.get(packageId);
          if (!input || !meta || meta.digest !== input.digest) {
            evaluated.set(packageId, null);
            return undefined;
          }
          if (evaluating.has(packageId)) {
            return undefined;
          }
          evaluating.add(packageId);
          try {
            for (const depName of meta.deps) {
              const depId = packageIdByName.get(depName);
              if (!depId || !evaluate(depId)) {
                evaluated.set(packageId, null);
                return undefined;
              }
            }
            const artifact = workspaceDb!.getPackageArtifact(
              previousRunId,
              packageId,
            );
            if (
              !artifact ||
              artifact.digest !== input.digest ||
              !isPackageArtifactPayload(artifact.payload) ||
              artifact.payload.packageId !== packageId
            ) {
              evaluated.set(packageId, null);
              return undefined;
            }
            const handoffDeps = getWorkspaceImportNames(
              artifact.payload.handoff,
              isWorkspaceName,
            );
            if (
              handoffDeps.length !== meta.deps.length ||
              handoffDeps.some((name, index) => name !== meta.deps[index])
            ) {
              evaluated.set(packageId, null);
              return undefined;
            }
            evaluated.set(packageId, artifact.payload);
            return artifact.payload;
          } finally {
            evaluating.delete(packageId);
          }
        };
        for (const packageId of packageInputById.keys()) {
          const payload = evaluate(packageId);
          if (payload) {
            reusablePackages.set(packageId, payload);
          }
        }
      });
    }

    withPhase(this.onPhase, "workspaceRunBegin", () => {
      workspaceDb?.beginWorkspaceRun({
        id: runId,
        root_dir: rootDir,
        status: "running",
        started_at: new Date().toISOString(),
      });
    });

    // Packages analyzed one at a time can share their worker threads: one
    // module-load for the whole run instead of one per package. Concurrent
    // packages keep a pool each — a reconfigure message would swap config
    // under a running batch.
    const workspaceWorkerPool =
      packageConcurrency === 1
        ? new WorkspaceWorkerPool(fileWorkerThreads, resolveWorkerScript())
        : undefined;

    try {
      // Consume one summary into the workspace DB. Every statement is
      // synchronous, so concurrent package callbacks cannot interleave inside
      // this transaction. One transaction per package keeps the row order
      // identical to a per-insert commit but avoids a WAL commit per row
      // (~0.55s -> ~0.14s on the 3,931-file fixture).
      const persistWorkspaceSummary = (
        summary: WorkspaceSummary,
        pkg: { path: string; version?: string | undefined },
        dbPath: string,
      ) => {
        const workspacePackage: WorkspacePackageRow = {
          package_id: summary.packageId,
          name: summary.packageName,
          path: pkg.path,
          db_path: dbPath,
          version: null,
        };
        if (pkg.version) {
          workspacePackage.version = pkg.version;
        }

        if (workspaceDb) {
          workspaceDb.upsertWorkspacePackage(workspacePackage);
          workspaceDb.clearPackageDependencies(summary.packageId);
          for (const dep of summary.workspaceHandoff.dependencies) {
            workspaceDb.insertPackageDependency({
              package_id: summary.packageId,
              dependency_name: dep.name,
              dependency_version: dep.version,
              is_dev: dep.isDev,
            });
          }
        }

        workspaceDb?.insertPackageRunSummary({
          id: `${runId}:${summary.packageId}`,
          workspace_run_id: runId,
          package_id: summary.packageId,
          // A skipped package keeps the analysis run whose persisted rows the
          // artifact was built from; it is still alive (that package DB was
          // not touched, so no prune ran).
          analysis_run_id: summary.runId,
          status:
            summary.filesFailed > 0 || summary.resolveErrors > 0
              ? "completed_with_errors"
              : "completed",
          files_total: summary.filesTotal,
          files_succeeded: summary.filesSucceeded,
          files_failed: summary.filesFailed,
          resolve_errors: summary.resolveErrors,
        });

        for (const pkgExport of summary.workspaceHandoff.exports) {
          workspaceDb?.insertPackageExport({
            id: `${runId}:${pkgExport.packageId}:${pkgExport.filePath}:${pkgExport.exportName}:${pkgExport.exportType}`,
            run_id: runId,
            package_id: pkgExport.packageId,
            package_name: pkgExport.packageName,
            file_path: pkgExport.filePath,
            export_name: pkgExport.exportName,
            export_type: pkgExport.exportType,
            export_kind: pkgExport.exportKind,
            export_id: pkgExport.exportId,
            is_default: pkgExport.isDefault,
          });
        }

        for (const externalImport of summary.workspaceHandoff.externalImports) {
          workspaceDb?.insertDeferredExternalImport({
            id: `${runId}:${externalImport.packageId}:${externalImport.filePath}:${externalImport.localName}:${externalImport.sourceModule}`,
            run_id: runId,
            package_id: externalImport.packageId,
            package_name: externalImport.packageName,
            file_path: externalImport.filePath,
            source_module: externalImport.sourceModule,
            source_package_name: externalImport.sourcePackageName,
            source_subpath: externalImport.sourceSubpath,
            local_name: externalImport.localName,
            imported_name: externalImport.importedName,
            import_type: externalImport.importType,
            import_kind: externalImport.importKind,
          });
        }
      };

      await withPhaseAsync(this.onPhase, "packages", async () => {
        await runWithConcurrency(packages, packageConcurrency, async (pkg) => {
          const dbPath = getPackageDbPath(packageDbDir, pkg.path);
          const input = skipEligible ? packageInputs.get(pkg.path) : undefined;
          const reusable = input
            ? reusablePackages.get(input.packageId)
            : undefined;
          if (skipEnabled && reusable) {
            const summary: WorkspaceSummary = {
              packageId: reusable.packageId,
              packageName: reusable.packageName,
              runId: reusable.analysisRunId,
              srcDir: pkg.path,
              dbPath,
              filesTotal: reusable.filesTotal,
              filesSucceeded: reusable.filesSucceeded,
              filesFailed: reusable.filesFailed,
              filesSkippedLarge: input?.filesSkippedLarge ?? 0,
              workerFallbacks: 0,
              resolveErrors: reusable.resolveErrors,
              graph: {
                src: pkg.path,
                edges: reusable.localEdges,
                resolve: reusable.localResolve,
                files: undefined,
              },
              workspaceHandoff: reusable.handoff,
            };
            summaries.push(summary);
            packageDirById.set(summary.packageId, pkg.path);
            registerStarClosure(summary.workspaceHandoff);
            packageByName.set(summary.packageName, {
              packageId: summary.packageId,
              handoff: summary.workspaceHandoff,
              srcDir: pkg.path,
              rehydrated: false,
              artifactStream: reusable.stream,
            });
            withPhase(this.onPhase, "workspaceDb", () => {
              if (!workspaceDb) {
                return;
              }
              workspaceDb.transaction(() => {
                persistWorkspaceSummary(summary, pkg, dbPath);
              });
            });
            return;
          }

          const packageJson = new PackageJson(pkg.path);
          const sqlite = persist
            ? withPhase(
                this.onPhase,
                "packageDbOpen",
                () => new SqliteDB(dbPath),
              )
            : undefined;
          try {
            // The digest probe already globbed this package; reuse its file
            // list so the warm path does not stat every file twice.
            let files: string[];
            let filesSkippedLarge = 0;
            if (input) {
              files = input.files;
              filesSkippedLarge = input.filesSkippedLarge;
            } else {
              const discovery = withPhase(this.onPhase, "getFiles", () =>
                discoverFiles(pkg.path, [
                  ...(this.options.ignorePatterns || []),
                  ...(nestedPackageDirs.get(pkg.path) ?? []),
                ]),
              );
              files = discovery.files;
              filesSkippedLarge = discovery.skippedLarge;
            }
            const master = new PackageMaster({
              srcDir: pkg.path,
              viteConfigPath: getViteConfig(pkg.path),
              files,
              filesSkippedLarge,
              packageJson,
              cacheData: undefined,
              sqlite,
              threads: fileWorkerThreads,
              tier: this.options.tier ?? "full",
              workerPoolProvider: workspaceWorkerPool,
              onPhase: this.onPhase,
              // Per-package masters only skip the files Record here; the
              // merged document is streamed once, after the workspace fuse
              // pass, so no package may write the output document.
              graphOutput: this.options.graphOutput,
              pretty: this.options.pretty,
            });
            const summary: WorkspaceSummary = {
              ...(await master.analyzePackage()),
              dbPath,
            };
            // A warm rehydration analyzes no files, so the package DB keeps
            // the previous run's local resolve tasks and file counters but
            // this run would report zero. Carry them forward so a skipped
            // package (which replays the artifact) and a full one agree, and
            // so warm summaries keep the error state of the analysis they
            // rehydrated.
            if (
              skipEligible &&
              input &&
              reusable &&
              summary.filesSucceeded === 0
            ) {
              summary.filesTotal = reusable.filesTotal;
              summary.filesSucceeded = reusable.filesSucceeded;
              summary.filesFailed = reusable.filesFailed;
              summary.resolveErrors = reusable.resolveErrors;
              summary.graph.resolve = reusable.localResolve;
            }
            summaries.push(summary);
            packageDirById.set(summary.packageId, pkg.path);
            const binding = {
              packageId: summary.packageId,
              handoff: summary.workspaceHandoff,
              srcDir: pkg.path,
              rehydrated: false,
            };
            registerStarClosure(summary.workspaceHandoff);
            packageByName.set(summary.packageName, binding);

            withPhase(this.onPhase, "workspaceDb", () => {
              if (!workspaceDb) {
                return;
              }
              // A failed statement aborts (and rolls back) the whole batch.
              workspaceDb.transaction(() => {
                persistWorkspaceSummary(summary, pkg, dbPath);
              });
            });

            // Drop-as-consumed: the per-package sqlite (schema v9 file_blobs)
            // is now the source of truth for this package's files, so the
            // serialized copy is fully reconstructible and must not be
            // retained. With persist=false the graph copy IS the truth and
            // stays.
            //
            // Memory output keeps the copy too: the merged files Record must
            // hold every package's files at return anyway, so re-reading and
            // re-parsing them from sqlite only to merge them costs the whole
            // tail (measured 0.8-2.3s on the large fixture) without lowering
            // peak RSS — it was in fact higher (1.27GB vs 1.10GB).
            if (persist && summary.graph.files && graphOutput !== "memory") {
              (summary.graph as WorkspaceSummary["graph"]).files = undefined;
              binding.rehydrated = true;
            }
          } finally {
            sqlite?.close();
          }
        });
      });

      logWorkspaceProgress(
        `${summaries.length} packages analysed in ${secondsSince(
          workspaceStartMs,
        )}s; merging package graphs…`,
      );

      // Package-local edges and resolve tasks: pushed in summaries order so
      // the merged arrays keep the same relative order as the pre-restructure
      // mergePackageGraphs (package-local content first, then cross-package
      // import edges/errors from the deferred-import pass, then per-file
      // type errors and usage edges from the streaming merge).
      const merged: JsonData = {
        src: this.srcDir,
        files: {},
        edges: [],
        resolve: [],
      };
      // Output mode (resolved before the packages phase, see above).
      const outFile = this.options.outFile;
      let mergedFileCount = 0;

      withPhase(this.onPhase, "merge", () => {
        for (const summary of summaries) {
          const pkg = packageByName.get(summary.packageName);
          const remapContext = pkg?.remapContext;
          if (isTest && remapContext) {
            merged.edges.push(
              ...summary.graph.edges.map((edge) => ({
                ...edge,
                from: remapContext.globalIdMap.get(edge.from) || edge.from,
                to: remapContext.globalIdMap.get(edge.to) || edge.to,
              })),
            );
            merged.resolve.push(
              ...summary.graph.resolve.map((task) =>
                remapResolveTask(task, remapContext),
              ),
            );
          } else {
            merged.edges.push(...summary.graph.edges);
            merged.resolve.push(...summary.graph.resolve);
          }
        }
      });

      // Remap contexts + merge stream sources, built from the packages'
      // per-package sqlite (the source of truth after persist) instead of the
      // dropped serialized copies. Production only needs canonical paths, so
      // it reads the cheap path column and streams the lossless file blobs
      // one at a time in the merge pass. Test mode needs each package's full
      // local-id inventory before remapping any of its files, so it parses
      // the package's blobs once here and holds exactly that one package's
      // file set (plan design rule 3) until the merge pass consumes it.
      //
      // Memory output keeps the graph copies, so it only needs the path column
      // here — both for canonical paths and to iterate the retained files in
      // the same order the blob stream would (the merged document's key order
      // is part of the output contract).
      withPhase(this.onPhase, "remap", () => {
        for (const summary of summaries) {
          const pkg = packageByName.get(summary.packageName);
          const packageDir =
            packageDirById.get(summary.packageId) || summary.srcDir;
          if (!pkg) {
            continue;
          }

          const canReadPersisted =
            persist && Boolean(summary.dbPath) && fs.existsSync(summary.dbPath);
          if (canReadPersisted && summary.dbPath) {
            const readDb = withPhase(
              this.onPhase,
              "packageDbReadOpen",
              () => new SqliteDB(summary.dbPath!, { readonly: true }),
            );
            const filePaths = readDb.getPackageFilePaths();
            const remapContext = createPackageGraphRemapContext();
            pkg.remapContext = remapContext;
            if (isTest) {
              const parsedFiles: ComponentFile[] = [];
              for (const filePath of filePaths) {
                const file = readDb.loadFileResults(filePath);
                if (!file) {
                  console.warn(
                    `Missing persisted result for ${filePath} in ${summary.dbPath}; skipping`,
                  );
                  continue;
                }
                parsedFiles.push(file);
                addFileToPackageGraphRemapContext(
                  rootDir,
                  packageDir,
                  summary.packageId,
                  remapContext,
                  file,
                );
              }
              pkg.parsedFiles = parsedFiles;
              readDb.close();
            } else {
              for (const filePath of filePaths) {
                remapContext.canonicalPathByFile.set(
                  filePath,
                  toRootRelativePath(rootDir, packageDir, filePath),
                );
              }
              // Path-only context: the handle is closed here and, when the
              // files were dropped, the blob stream below opens a fresh
              // read-only one, so at most one package read handle (and its
              // page cache) is alive at a time.
              pkg.filePaths = filePaths;
              readDb.close();
            }
          } else {
            // In-memory fallback (persist=false): the graph copy is the only
            // source of truth.
            pkg.remapContext = buildPackageGraphRemapContext(
              rootDir,
              packageDir,
              summary.packageId,
              Object.values(summary.graph.files ?? {}),
            );
          }
        }
      });
      const workspacePackageDirs = summaries.map((summary) => ({
        packageId: summary.packageId,
        packageName: summary.packageName,
        summary,
        dir: packageDirById.get(summary.packageId) || summary.srcDir,
      }));
      // Every file every package owns, keyed by its package-local path (the
      // source path stored on imports) and by its canonical root-relative path
      // (what `canonicalImportResolutions` uses).
      const workspaceFiles = summaries.flatMap((summary) => {
        const remapContext = packageByName.get(summary.packageName)?.remapContext;
        if (!remapContext) return [];
        return [...remapContext.canonicalPathByFile.keys()].map((filePath) => ({
          packageId: summary.packageId,
          filePath,
          canonicalPath:
            remapContext.canonicalPathByFile.get(filePath) ?? filePath,
        }));
      });
      const workspaceFileByCanonicalPath = new Map(
        workspaceFiles.map((file) => [file.canonicalPath, file]),
      );
      const crossPackageRelationsByPackage = new Map<
        string,
        Map<string, CrossPackageImportRelation>
      >();
      const crossPackageResolveStart = performance.now();      const crossPackageErrorsByPackage = new Map<string, number>();
      const canonicalImportResolutions = new Map<string, string>();
      const namespaceBindings = new Map<string, NamespaceBinding>();
      let totalCrossPackageErrors = 0;
      const totalPackageErrors = summaries.reduce(
        (count, summary) => count + summary.filesFailed + summary.resolveErrors,
        0,
      );

      // The deferred pass writes thousands of rows per run; batching them
      // into one transaction keeps each warm run off per-row WAL commits.
      const pendingPackageRelations: Parameters<
        WorkspaceSqliteDB["insertPackageRelation"]
      >[0][] = [];
      const pendingResolveErrors: Parameters<
        WorkspaceSqliteDB["insertCrossPackageResolveError"]
      >[0][] = [];
      // Cross-package imports repeat the same (package, subpath, import type,
      // imported name) lookup thousands of times; the expensive subpath scan
      // is pure, so memoise it. The relation itself stays per-import.
      const exportMatchCache = new Map<string, ExportMatchResult>();

      const deferredLoopStart = performance.now();
      for (const summary of summaries) {
        for (const externalImport of summary.workspaceHandoff.externalImports) {
          let targetPackageName = getPackageNameFromModule(
            externalImport.sourceModule,
          );
          let targetPackage = packageByName.get(targetPackageName);
          let resolvedTargetPath: string | undefined;
          if (externalImport.resolvedFilePath) {
            // An alias or `../` import resolved to a file on disk. Only a file
            // owned by another workspace package is a cross-package import.
            const owner = findWorkspaceFileOwner(
              workspacePackageDirs,
              externalImport.resolvedFilePath,
            );
            if (!owner || owner.packageName === summary.packageName) {
              continue;
            }
            targetPackageName = owner.packageName;
            targetPackage = packageByName.get(owner.packageName);
            resolvedTargetPath = owner.relativePath;
            if (!targetPackage) {
              continue;
            }
          }
          const sourceRemapContext = packageByName.get(
            summary.packageName,
          )?.remapContext;
          const isWorkspaceCandidate =
            targetPackage != null ||
            (targetPackageName.startsWith("@") &&
              workspaceScopes.has(targetPackageName.split("/")[0] || ""));
          if (!isWorkspaceCandidate) {
            continue;
          }
          if (externalImport.importType === "namespace") {
            const canonicalSourceImportId =
              sourceRemapContext?.globalIdMap.get(
                getImportSymbolId(
                  externalImport.filePath,
                  externalImport.localName,
                ),
              ) ||
              getImportSymbolId(
                externalImport.filePath,
                externalImport.localName,
              );
            namespaceBindings.set(canonicalSourceImportId, {
              externalImport,
              targetPackageName,
            });
            continue;
          }
          if (!targetPackage) {
            const message = `Failed to resolve workspace package import ${externalImport.sourceModule}`;
            pendingResolveErrors.push({
              id: getCrossPackageErrorId(runId, externalImport),
              run_id: runId,
              from_package_id: summary.packageId,
              file_path: externalImport.filePath,
              source_name: externalImport.localName,
              source_module: externalImport.sourceModule,
              relation_kind: "import",
              message,
            });
            merged.resolve.push(
              sourceRemapContext
                ? remapResolveTask(
                    createCrossPackageResolveTask(externalImport, message),
                    sourceRemapContext,
                  )
                : createCrossPackageResolveTask(externalImport, message),
            );
            crossPackageErrorsByPackage.set(
              summary.packageId,
              (crossPackageErrorsByPackage.get(summary.packageId) || 0) + 1,
            );
            totalCrossPackageErrors++;
            continue;
          }

          const subpath = resolvedTargetPath ?? externalImport.sourceSubpath;
          const importedName =
            externalImport.importedName || externalImport.localName;
          const matchKey = `${targetPackage.packageId}\u0000${subpath ?? ""}\u0000${externalImport.importType}\u0000${importedName}`;
          let matchResult = exportMatchCache.get(matchKey);
          if (!matchResult) {
            matchResult = matchExport(
              targetPackage.handoff.exports,
              targetPackage.handoff.entryCandidates,
              subpath,
              externalImport.importType,
              importedName,
            );
            exportMatchCache.set(matchKey, matchResult);
          }

          if ("failure" in matchResult) {
            const message = exportMatchError(
              matchResult.failure,
              externalImport.sourceModule,
              externalImport.importType,
            );
            pendingResolveErrors.push({
              id: getCrossPackageErrorId(runId, externalImport),
              run_id: runId,
              from_package_id: summary.packageId,
              file_path: externalImport.filePath,
              source_name: externalImport.localName,
              source_module: externalImport.sourceModule,
              relation_kind: "import",
              message,
            });
            merged.resolve.push(
              sourceRemapContext
                ? remapResolveTask(
                    createCrossPackageResolveTask(externalImport, message),
                    sourceRemapContext,
                  )
                : createCrossPackageResolveTask(externalImport, message),
            );
            crossPackageErrorsByPackage.set(
              summary.packageId,
              (crossPackageErrorsByPackage.get(summary.packageId) || 0) + 1,
            );
            totalCrossPackageErrors++;
            continue;
          }

          const relation = buildCrossPackageRelation(
            externalImport,
            matchResult.match,
          );
          pendingPackageRelations.push({
            from_package_id: relation.fromPackageId,
            to_package_id: relation.toPackageId,
            relation_kind: relation.relationKind,
            source_file_path: relation.sourceFilePath,
            target_file_path: relation.targetFilePath,
            source_symbol: relation.sourceLocalName,
            target_symbol: relation.targetExportName,
            run_id: runId,
          });

          const targetRemapContext =
            packageByName.get(targetPackageName)?.remapContext;
          const canonicalSourceImportId =
            sourceRemapContext?.globalIdMap.get(relation.sourceImportId) ||
            relation.sourceImportId;
          const canonicalTargetExportId =
            targetRemapContext?.globalIdMap.get(relation.targetExportId) ||
            relation.targetExportId;
          const canonicalSourceFilePath =
            sourceRemapContext?.canonicalPathByFile.get(
              relation.sourceFilePath,
            ) || relation.sourceFilePath;
          const importResolution: CanonicalImportResolution = {
            canonicalFilePath: canonicalSourceFilePath,
            localName: relation.sourceLocalName,
            sourceImportId: canonicalSourceImportId,
            targetExportId: canonicalTargetExportId,
          };
          canonicalImportResolutions.set(
            `${importResolution.canonicalFilePath}:${importResolution.localName}`,
            importResolution.targetExportId,
          );
          canonicalImportResolutions.set(
            importResolution.sourceImportId,
            importResolution.targetExportId,
          );
          merged.edges.push({
            from: canonicalTargetExportId,
            to: canonicalSourceImportId,
            label: "import",
          });

          // Persist the same edge in the importing package's own DB. The ids
          // are the package-local ones the per-package entity graph uses:
          // `targetExportId` is the target's export entity id and
          // `sourceImportId` is the analyzer's synthetic import symbol.
          const sourceFile = workspaceFileByCanonicalPath.get(
            canonicalSourceFilePath,
          );
          if (sourceFile) {
            let rows = crossPackageRelationsByPackage.get(sourceFile.packageId);
            if (!rows) {
              rows = new Map<string, CrossPackageImportRelation>();
              crossPackageRelationsByPackage.set(sourceFile.packageId, rows);
            }
            rows.set(relation.sourceImportId, {
              sourceFilePath: sourceFile.filePath,
              fromId: relation.targetExportId,
              toId: relation.sourceImportId,
            });
          }
        }
      }
      this.onPhase?.(
        "crossPackageDeferredLoop",
        performance.now() - deferredLoopStart,
      );

      const workspaceRelationWriteStart = performance.now();
      if (workspaceDb && (pendingPackageRelations.length > 0 || pendingResolveErrors.length > 0)) {
        workspaceDb.transaction(() => {
          for (const row of pendingPackageRelations) {
            workspaceDb.insertPackageRelation(row);
          }
          for (const row of pendingResolveErrors) {
            workspaceDb.insertCrossPackageResolveError(row);
          }
        });
      }
      this.onPhase?.(
        "crossPackageWorkspaceRelationWrite",
        performance.now() - workspaceRelationWriteStart,
      );

      const packageRelationWriteStart = performance.now();
      for (const summary of summaries) {
        const binding = packageByName.get(summary.packageName);
        if (
          !binding ||
          binding.artifactStream ||
          !summary.dbPath ||
          !fs.existsSync(summary.dbPath)
        ) {
          continue;
        }
        const rows = crossPackageRelationsByPackage.get(summary.packageId);
        const db = new SqliteDB(summary.dbPath);
        try {
          // Always call, even with no rows: a fresh package analysis must clear
          // the `import` relations of a previous run whose imports disappeared.
          db.replaceCrossPackageImportRelations(
            rows ? [...rows.values()] : [],
          );
        } finally {
          db.close();
        }
      }
      this.onPhase?.(
        "crossPackagePackageRelationWrite",
        performance.now() - packageRelationWriteStart,
      );

      const edgeDedupeStart = performance.now();
      const existingEdgeKeys = new Set(
        merged.edges.map((edge) => edgeKey(edge)),
      );
      this.onPhase?.(
        "crossPackageEdgeDedupe",
        performance.now() - edgeDedupeStart,
      );
      // Per-package stream contribution of THIS run. Written to
      // package_run_artifacts below so the next run can replay a package
      // whose digest and dependency digests are unchanged.
      const streamArtifactsByPackage = new Map<
        string,
        PackageStreamArtifact
      >();
      let skippedFileCount = 0;

      // Fused streaming merge + cross-package resolve: one pass per package.
      // Each file is read from its per-package sqlite exactly once (plan rule
      // 1), remapped (test mode), rewritten against the complete
      // canonicalImportResolutions built by the deferred-import pass above,
      // harvested for cross-package usage edges, appended to the output, and
      // dropped. After this pass at most one package's file set was ever held
      // (test mode) or, in production, one file at a time.
      const workspaceOnPhase = this.onPhase;
      const streamPackageFiles = function* (
        summary: WorkspaceSummary,
        pkg: NonNullable<ReturnType<typeof packageByName.get>>,
        onPhase: PhaseCallback | undefined,
      ): Generator<{ path: string; file: ComponentFile }> {
        const remapContext = pkg.remapContext;
        if (!remapContext) {
          return;
        }
        const streamArtifact: PackageStreamArtifact = {
          usageEdges: [],
          typeResolve: [],
          typeErrors: [],
          fileCount: 0,
        };
        streamArtifactsByPackage.set(summary.packageId, streamArtifact);
        const owner = {
          packageId: summary.packageId,
          packageName: summary.packageName,
        };

        const processFile = (
          file: ComponentFile,
        ): { path: string; file: ComponentFile } => {
          const mergedKey =
            remapContext.canonicalPathByFile.get(file.path) || file.path;
          let mergedFile = file;
          if (isTest) {
            const globalReplacements = sortReplacements(
              Array.from(remapContext.globalIdMap.entries()).map(
                ([from, to]) => ({
                  from,
                  to,
                }),
              ),
            );
            const fileReplacements =
              remapContext.fileReplacementsByPath.get(file.path) || [];
            mergedFile = remapJsonValue(file, [
              ...fileReplacements,
              ...globalReplacements,
            ]);
          }

          const seenTypeErrors = new Set<string>();
          rewriteFileEntityData(mergedFile, {
            resolvedImportTargets: canonicalImportResolutions,
            namespaceBindings,
            packageByName,
            workspaceScopes,
            sourceFilePath: mergedFile.path,
            sourcePackageId: owner.packageId,
            sourcePackageName: owner.packageName,
            onUnresolved: () => {},
          });

          rewriteFileTypeRefTargets(mergedFile, {
            resolvedImportTargets: canonicalImportResolutions,
            namespaceBindings,
            packageByName,
            workspaceScopes,
            sourceFilePath: mergedFile.path,
            sourcePackageId: owner.packageId,
            sourcePackageName: owner.packageName,
            onUnresolved: (sourceModule, exportName, message) => {
              const errorKey = `${mergedFile.path}:${sourceModule}:${exportName}`;
              if (seenTypeErrors.has(errorKey)) {
                return;
              }
              seenTypeErrors.add(errorKey);

              workspaceDb?.insertCrossPackageResolveError({
                id: `${runId}:${owner.packageId}:${mergedFile.path}:${exportName}:${sourceModule}:type`,
                run_id: runId,
                from_package_id: owner.packageId,
                file_path: mergedFile.path,
                source_name: exportName,
                source_module: sourceModule,
                relation_kind: "import",
                message,
              });
              const typeTask: ComponentDBResolve = {
                type: "crossPackageImport",
                fileName: mergedFile.path,
                source: sourceModule,
                localName: exportName,
                importedName: exportName,
                importType: "type",
                importKind: "type",
                message,
              };
              streamArtifact.typeResolve.push(typeTask);
              streamArtifact.typeErrors.push({
                file_path: mergedFile.path,
                source_name: exportName,
                source_module: sourceModule,
                message,
              });
              merged.resolve.push(typeTask);
              crossPackageErrorsByPackage.set(
                owner.packageId,
                (crossPackageErrorsByPackage.get(owner.packageId) || 0) + 1,
              );
              totalCrossPackageErrors++;
            },
          });

          // Usage edges: collected from the same post-rewrite, post-remap
          // file object. Equivalent to the previous second pass over the
          // pre-rewrite files: the collector resolves names through
          // canonicalImportResolutions, whose keys never collide with the
          // fields the rewrite mutates (import/hook resolvedId targets).
          for (const edge of collectCrossPackageUsageEdges(
            mergedFile,
            mergedKey,
            canonicalImportResolutions,
          )) {
            const canonicalEdge = {
              ...edge,
              from: remapContext.globalIdMap.get(edge.from) || edge.from,
              to: remapContext.globalIdMap.get(edge.to) || edge.to,
            };
            // Store pre-dedupe: replay applies the same first-package-wins
            // dedupe against whatever the other packages emit this run.
            streamArtifact.usageEdges.push(canonicalEdge);

            const key = edgeKey(canonicalEdge);
            if (!existingEdgeKeys.has(key)) {
              existingEdgeKeys.add(key);
              merged.edges.push(canonicalEdge);
            }
          }

          return { path: mergedKey, file: mergedFile };
        };

        if (pkg.parsedFiles) {
          // Test mode: files were parsed from the package's blobs exactly
          // once while building the remap context; consume and release them.
          for (const file of pkg.parsedFiles) {
            streamArtifact.fileCount++;
            yield processFile(file);
          }
          pkg.parsedFiles = undefined;
          return;
        }

        if (pkg.rehydrated && summary.dbPath && pkg.filePaths) {
          // Production: stream the package's lossless blobs one at a time
          // through a short-lived read-only handle.
          const readDb = withPhase(
            onPhase,
            "packageDbReadOpen",
            () => new SqliteDB(summary.dbPath!, { readonly: true }),
          );
          try {
            for (const filePath of pkg.filePaths) {
              let file: ComponentFile | undefined;
              try {
                // Only sqlite output drops the merged documents, and the
                // stream never reads usage relations itself; memory/file
                // output serialises them, so only skip the backfill there.
                file = readDb.loadFileResults(filePath, false, {
                  relations: graphOutput !== "sqlite",
                });
              } catch (err: unknown) {
                console.warn(
                  `Failed to rehydrate ${filePath} from ${summary.dbPath}:`,
                  err,
                );
              }
              if (!file) {
                console.warn(
                  `Missing persisted result for ${filePath} in ${summary.dbPath}; skipping`,
                );
                continue;
              }
              streamArtifact.fileCount++;
              yield processFile(file);
            }
          } finally {
            readDb.close();
          }
          return;
        }

        // In-memory fallback (persist=false, or memory output whose graph
        // copies were retained). When the per-package DB gave us the persisted
        // path order, follow it so the merged document keeps the exact key
        // order the blob stream (file/sqlite modes) produces.
        const retainedFiles = summary.graph.files ?? {};
        if (pkg.filePaths) {
          for (const filePath of pkg.filePaths) {
            const file = retainedFiles[filePath];
            if (file) {
              streamArtifact.fileCount++;
              yield processFile(file);
            }
          }
          return;
        }
        for (const file of Object.values(retainedFiles)) {
          streamArtifact.fileCount++;
          yield processFile(file);
        }
      };

      // Replays a skipped package's recorded contribution: usage edges
      // through the same merge-level dedupe, type errors as workspace rows,
      // and the type resolve tasks in their original order.
      const replayStreamArtifact = (
        summary: WorkspaceSummary,
        artifact: PackageStreamArtifact,
      ) => {
        for (const edge of artifact.usageEdges) {
          const key = edgeKey(edge);
          if (!existingEdgeKeys.has(key)) {
            existingEdgeKeys.add(key);
            merged.edges.push(edge);
          }
        }
        for (const error of artifact.typeErrors) {
          workspaceDb?.insertCrossPackageResolveError({
            id: `${runId}:${summary.packageId}:${error.file_path}:${error.source_name}:${error.source_module}:type`,
            run_id: runId,
            from_package_id: summary.packageId,
            file_path: error.file_path,
            source_name: error.source_name,
            source_module: error.source_module,
            relation_kind: "import",
            message: error.message,
          });
          crossPackageErrorsByPackage.set(
            summary.packageId,
            (crossPackageErrorsByPackage.get(summary.packageId) || 0) + 1,
          );
          totalCrossPackageErrors++;
        }
        merged.resolve.push(...artifact.typeResolve);
        skippedFileCount += artifact.fileCount;
      };

      const mergedFileEntries = function* (): Generator<{
        path: string;
        file: ComponentFile;
      }> {
        for (const summary of summaries) {
          const pkg = packageByName.get(summary.packageName);
          if (!pkg) {
            continue;
          }
          if (pkg.artifactStream) {
            replayStreamArtifact(summary, pkg.artifactStream);
            continue;
          }
          yield* streamPackageFiles(summary, pkg, workspaceOnPhase);
        }
      };

      const streamMergeStart = performance.now();
      if (graphOutput === "memory") {
        for (const entry of mergedFileEntries()) {
          merged.files[entry.path] = entry.file;
        }
      } else if (graphOutput === "file" && outFile !== undefined) {
        // Stream the merged document straight to disk: the generator is
        // pulled one file at a time by the writer, so no files Record is
        // ever built. edges/resolve are serialized after the files pass
        // completes, so cross-package edges pushed mid-iteration are
        // included.
        mergedFileCount = writeGraphJson(
          outFile,
          {
            src: this.srcDir,
            files: mergedFileEntries(),
            edges: merged.edges,
            resolve: merged.resolve,
          },
          { pretty: this.options.pretty === true },
        );
      } else {
        for (const _entry of mergedFileEntries()) {
          mergedFileCount++;
        }
      }
      mergedFileCount += skippedFileCount;
      this.onPhase?.(
        "crossPackageStreamMerge",
        performance.now() - streamMergeStart,
      );
      logWorkspaceProgress(
        `cross-package resolution done in ${secondsSince(workspaceStartMs)}s`,
      );

      // Persist the next run's skip inputs. Only sqlite output can reuse
      // them (memory/file always rehydrate), so this table is written only
      // when skipping is active. Rows cascade with their run, so KEEP_RUNS
      // pruning removes a digest together with the data it describes.
      if (skipEligible) {
        withPhase(this.onPhase, "workspaceArtifacts", () => {
          const isWorkspaceName = (name: string) =>
            packageIdByName.has(name);
          for (const summary of summaries) {
            const pkg = packageByName.get(summary.packageName);
            const input = packageInputById.get(summary.packageId);
            const stream =
              pkg?.artifactStream ??
              streamArtifactsByPackage.get(summary.packageId);
            if (!pkg || !input || !stream) {
              continue;
            }
            const payload: PackageArtifactPayload = {
              packageId: summary.packageId,
              packageName: summary.packageName,
              analysisRunId: summary.runId,
              filesTotal: summary.filesTotal,
              filesSucceeded: summary.filesSucceeded,
              filesFailed: summary.filesFailed,
              resolveErrors: summary.resolveErrors,
              handoff: summary.workspaceHandoff,
              localEdges: summary.graph.edges,
              localResolve: summary.graph.resolve,
              stream,
            };
            workspaceDb!.upsertPackageArtifact({
              id: `${runId}:${summary.packageId}`,
              workspace_run_id: runId,
              package_id: summary.packageId,
              digest: input.digest,
              deps_json: JSON.stringify(
                getWorkspaceImportNames(summary.workspaceHandoff, isWorkspaceName),
              ),
              payload_json: JSON.stringify(payload),
            });
          }
        });
      }

      logWorkspaceProgress(
        `finishing run… (${secondsSince(workspaceStartMs)}s elapsed)`,
      );

      withPhase(this.onPhase, "workspaceSummaryStatus", () => {
        for (const summary of summaries) {
          const summaryId = `${runId}:${summary.packageId}`;
          const hasErrors =
            summary.filesFailed > 0 ||
            summary.resolveErrors > 0 ||
            (crossPackageErrorsByPackage.get(summary.packageId) || 0) > 0;
          workspaceDb?.updatePackageRunSummaryStatus(
            summaryId,
            hasErrors ? "completed_with_errors" : "completed",
          );
        }
      });

      withPhase(this.onPhase, "workspaceRunFinish", () => {
        workspaceDb?.finishWorkspaceRun(
          runId,
          totalCrossPackageErrors > 0 || totalPackageErrors > 0
            ? "completed_with_errors"
            : "completed",
        );
        // Sweep package DB files no longer in the workspace registry.
        workspaceDb?.pruneStalePackageDbs();
      });
      this.onPhase?.(
        "crossPackageResolve",
        performance.now() - crossPackageResolveStart,
      );
      if (graphOutput === "memory") {
        return merged;
      }
      // file/sqlite mode: the merged files were never materialized — they
      // were streamed to the output document (file) or consumed into the
      // workspace DB rows (sqlite). Document the non-materialized shape.
      const result: AnalyzeProjectResult = {
        src: this.srcDir,
        files: {},
        edges: merged.edges,
        resolve: merged.resolve,
        filesOnDisk: mergedFileCount,
      };
      if (graphOutput === "file" && outFile !== undefined) {
        result.outFile = outFile;
      }
      return result;
    } catch (err: unknown) {
      workspaceDb?.finishWorkspaceRun(runId, "failed");
      throw err;
    } finally {
      await workspaceWorkerPool?.terminate();
      workspaceDb?.close();
    }
  }
}
