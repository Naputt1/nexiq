import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { ComponentFile } from "@nexiq/shared";
import { ComponentDB } from "./db/componentDB.ts";
import { PackageJson } from "./db/packageJson.ts";
import { SqliteDB } from "./db/sqlite.ts";
import { TsConfigManager } from "./tsconfig.ts";
import { getTsConfigAliases, getTsConfigBaseUrl, getViteAliases } from "./vite.ts";
import { getViteConfig, parseCode } from "./analyzer/utils.ts";
import { traverseFn } from "./utils/babel.ts";
import { buildVisitors } from "./analyzer/visitors.ts";
import { classifyFile } from "./analyzer/fileKind.ts";
import { createUsageCollector } from "./analyzer/usageCollector.ts";
import { resolvePath } from "./utils/path.ts";
import type { File as AnalyserFile } from "./db/fileDB.ts";
import type { PhaseCallback } from "./types.ts";

/**
 * Prototype second tier of the lazy analyser: refill the full per-file
 * analysis for a set of files into a database that was produced with
 * NEXIQ_LAZY_INDEX=1 (imports/exports/top-level declarations/TS types only).
 *
 * The whole package is loaded into a live ComponentDB so cross-file
 * resolution sees the same context a full run would, then every target file
 * is re-traversed with the full visitor set, the package is resolved once,
 * and the target files' rows are replaced through the existing per-file
 * write path. Running it again on the same files produces the same rows, so
 * the operation is idempotent.
 */
export interface DeepenFilesOptions {
  /** Package source directory (the analyser `srcDir`). */
  srcDir: string;
  /** Existing package database; rows are read and rewritten in place. */
  packageDbPath: string;
  /**
   * Files to deepen, relative to `srcDir` (a leading `/` is accepted, as are
   * the slash-prefixed keys the database stores). Omit to deepen every file
   * in the database.
   */
  filePaths?: readonly string[] | undefined;
  /** Analysis run id used for the per-file run-status rows. */
  runId?: string | undefined;
  /**
   * Cross-file context to load before resolving. "package" (default) loads
   * every file in the database, which is what a full run holds. "imports"
   * loads only the transitive import closure of the deepened files: enough to
   * resolve their exports and imports, without paying for the whole package.
   * Only valid because every other file's rows are already in the database.
   */
  context?: "package" | "imports" | undefined;
  onPhase?: PhaseCallback | undefined;
}

export interface DeepenFilesResult {
  runId: string;
  filesTotal: number;
  /** Files whose persisted rows were loaded as cross-file resolve context. */
  contextFiles: number;
  filesDeepened: number;
  filesFailed: number;
  durationMs: number;
  /** Wall time of the target-file traversals, excluding load/resolve/write. */
  analyzeMs: number;
  /** Sum of the per-file traversal times (excludes the per-package overhead). */
  perFileAnalyzeMs: number[];
}

function toFileKey(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.?\//, "");
  return `/${normalized}`;
}

export async function deepenFiles(
  options: DeepenFilesOptions,
): Promise<DeepenFilesResult> {
  const started = performance.now();
  const srcDir = path.resolve(options.srcDir);
  const onPhase = options.onPhase;

  const phase = <T>(name: string, fn: () => T): T => {
    const start = performance.now();
    const result = fn();
    onPhase?.(name, performance.now() - start);
    return result;
  };

  const sqlite = new SqliteDB(options.packageDbPath);
  try {
    const allPaths = sqlite.getPackageFilePaths();
    const known = new Set(allPaths);
    const targets =
      options.filePaths === undefined
        ? allPaths
        : options.filePaths.map(toFileKey);
    for (const target of targets) {
      if (!known.has(target)) {
        throw new Error(`file not present in ${options.packageDbPath}: ${target}`);
      }
    }

    const packageJson = new PackageJson(srcDir);
    const viteAliases = {
      ...getViteAliases(getViteConfig(srcDir)),
      ...getTsConfigAliases(srcDir),
    };
    const componentDB = new ComponentDB({
      packageJson,
      viteAliases,
      dir: srcDir,
      sqlite: undefined,
      tsConfigManager: new TsConfigManager(srcDir),
      tsConfigBaseUrl: getTsConfigBaseUrl(srcDir),
      knownFilePaths: known,
    });

    const runId =
      options.runId ??
      `deepen:${path.basename(srcDir) || srcDir}:${Date.now().toString()}`;
    const packageId = packageJson.getPackageIdForFile(srcDir);
    sqlite.beginRun({
      id: runId,
      package_id: packageId ?? null,
      src_dir: srcDir,
      status: "running",
      started_at: new Date().toISOString(),
    });

    const targetSet = new Set(targets);
    const perFileAnalyzeMs: number[] = [];
    const deepenedKeys: string[] = [];
    let filesFailed = 0;

    // Files whose persisted rows supply resolve() context. The default is the
    // whole package (the same set a full run has in memory); "imports" starts
    // at the targets and follows their imports transitively.
    const contextPaths = new Set(targets);
    if ((options.context ?? "package") === "imports") {
      phase("deepenClosure", () => {
        const expanded = new Set<string>();
        let frontier = [...targets];
        while (frontier.length > 0) {
          const next: string[] = [];
          for (const fileKey of frontier) {
            if (expanded.has(fileKey)) continue;
            expanded.add(fileKey);
            const persisted: ComponentFile | undefined =
              sqlite.getLatestSuccessfulFileResult(fileKey);
            if (!persisted) continue;
            for (const item of Object.values(persisted.import)) {
              const resolved = componentDB.getImportFileName(
                item.source,
                fileKey,
              );
              if (!resolved) continue;
              const key = resolved.startsWith("/") ? resolved : `/${resolved}`;
              if (!known.has(key) || contextPaths.has(key)) continue;
              contextPaths.add(key);
              next.push(key);
            }
          }
          frontier = next;
        }
      });
    }

    phase("deepenTraverse", () => {
      for (const fileKey of targets) {
        const fileStart = performance.now();
        try {
          componentDB.clearStack();
          // A fresh File (no cached payload) so the full traversal starts from
          // an empty tree instead of layering on the index-tier rows. addFile
          // also stamps the fingerprint/hash from disk.
          componentDB.addFile(fileKey);
          const fullPath = resolvePath(srcDir, fileKey);
          const code = fs.readFileSync(fullPath, "utf-8");
          const ast = parseCode(code);
          const kind = classifyFile(code);
          const usage = createUsageCollector(componentDB, fileKey);
          traverseFn(
            ast,
            buildVisitors(componentDB, fileKey, kind, usage, "full"),
          );
          componentDB.clearStack();

          const file = componentDB.getFile(fileKey);
          if (!file) {
            throw new Error("file missing after traversal");
          }
          file.package_id =
            packageJson.getPackageIdForFile(fullPath) || undefined;

          // Same serialize -> reconstruct round trip the serial/worker paths
          // use, so resolution runs on the normalized tree.
          const fileData = file.getData();
          const blockedVars = file.getBlockedVars();
          componentDB.replaceFile(fileKey, fileData);
          componentDB.loadBlockedVars(fileKey, blockedVars);
          deepenedKeys.push(fileKey);
        } catch (error) {
          filesFailed++;
          const message =
            error instanceof Error ? error.message : String(error);
          console.error(`[deepen] ${fileKey}: ${message}`);
        }
        perFileAnalyzeMs.push(performance.now() - fileStart);
      }
    });

    if (targets.length === 0) {
      sqlite.finishRun(runId, "completed");
      return {
        runId,
        filesTotal: allPaths.length,
        contextFiles: contextPaths.size,
        filesDeepened: 0,
        filesFailed: 0,
        durationMs: performance.now() - started,
        analyzeMs: 0,
        perFileAnalyzeMs,
      };
    }

    phase("deepenContextLoad", () => {
      // The context files supply what resolve() needs. Cached payloads are
      // installed wholesale; change detection is not the point of this pass.
      for (const fileKey of contextPaths) {
        if (targetSet.has(fileKey)) continue;
        const cached: ComponentFile | undefined =
          sqlite.getLatestSuccessfulFileResult(fileKey);
        if (!cached) continue;
        componentDB.replaceFile(fileKey, cached);
        const blockedVars = sqlite.loadBlockedVarsForFile(fileKey);
        if (blockedVars) {
          componentDB.loadBlockedVars(fileKey, blockedVars);
        }
      }
    });

    phase("deepenResolve", () => {
      componentDB.resolve();
      componentDB.resolveDependency();
    });

    const persisted = phase("deepenPersist", () => {
      // Only files whose full traversal succeeded are written; a failed target
      // would otherwise persist the empty File that addFile installed.
      const files: AnalyserFile[] = [];
      for (const fileKey of deepenedKeys) {
        const file = componentDB.getFile(fileKey);
        if (file) files.push(file);
      }
      sqlite.saveFileResultsBatch(files, runId, packageId ?? undefined);
      sqlite.saveEdges(componentDB.getEdges());
      sqlite.finishRun(
        runId,
        filesFailed > 0 ? "completed_with_errors" : "completed",
      );
      return files.length;
    });

    return {
      runId,
      filesTotal: allPaths.length,
      contextFiles: contextPaths.size,
      filesDeepened: persisted,
      filesFailed,
      durationMs: performance.now() - started,
      analyzeMs: perFileAnalyzeMs.reduce((sum, ms) => sum + ms, 0),
      perFileAnalyzeMs,
    };
  } finally {
    sqlite.close();
  }
}
