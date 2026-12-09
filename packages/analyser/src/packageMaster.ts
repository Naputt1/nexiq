import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type {
  ComponentFile,
  JsonData,
  PackageRow,
  ComponentDBResolve,
} from "@nexiq/shared";
import { getTsConfigAliases, getTsConfigBaseUrl, getViteAliases } from "./vite.ts";
import { ComponentDB } from "./db/componentDB.ts";
import { TsConfigManager } from "./tsconfig.ts";
import type { PackageJson as PackageJsonStore } from "./db/packageJson.ts";
import { SqliteDB } from "./db/sqlite.ts";
import { WorkerPool, WorkspaceWorkerPool, resolveWorkerScript } from "./workerPool.ts";
import { writeGraphJson } from "./stream-output.ts";
import { maybeGc, readMemoryBudget } from "./memory.ts";
import { parseCode } from "./analyzer/utils.ts";
import { File as AnalyserFile } from "./db/fileDB.ts";
import type { File } from "@babel/types";
import { traverseFn } from "./utils/babel.ts";
import { buildVisitors } from "./analyzer/visitors.ts";
import { classifyFile } from "./analyzer/fileKind.ts";
import { createUsageCollector } from "./analyzer/usageCollector.ts";
import type {
  DeferredResolveTask,
  FileTaskMessage,
  FileRunStatus,
  GraphOutputMode,
  PackageAnalysisSummary,
  PhaseCallback,
  WorkspaceAnalysisHandoff,
  WorkspaceExternalImport,
  WorkspacePackageDependency,
  WorkspacePackageExport,
  WorkerSessionConfig,
} from "./types.ts";
import { resolvePath } from "./utils/path.ts";
import {
  assertNativeReady,
  nativeAnalyserEnabled,
} from "./native/componentFile.ts";
import {
  extractFilePayloadsBatch,
  nativeThreadCount,
} from "../scripts/native/index.ts";
import { buildFromPayload } from "./native/payload.ts";
import {
  buildNativeWorkspace,
  type NativeWorkspace,
} from "./native/workspace.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Worker startup (fresh V8 isolate loading babel + analyser) measures ~150-200ms
// wall, so the pool only pays off for projects large enough to amortize it.
function workerPoolThresholds() {
  return {
    minFiles: Number(process.env["NEXIQ_MIN_FILES_FOR_WORKERS"] ?? 150),
    minPerWorker: Number(process.env["NEXIQ_MIN_FILES_PER_WORKER"] ?? 8),
  };
}

function createRunId(prefix: string, scope: string) {
  const safeScope = scope.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${prefix}:${safeScope}:${Date.now()}`;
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

function getPackageRow(
  packageJson: PackageJsonStore,
  srcDir: string,
): PackageRow | undefined {
  const raw = packageJson.rawData as {
    name?: string;
    version?: string;
  };
  if (!raw.name || !raw.version) {
    return undefined;
  }
  return {
    id: `${raw.name}@${raw.version}`,
    name: raw.name,
    version: raw.version,
    path: srcDir,
  };
}

function getPackageNameFromModule(sourceModule: string) {
  if (sourceModule.startsWith("@")) {
    const parts = sourceModule.split("/");
    return parts.slice(0, 2).join("/");
  }
  return sourceModule.split("/")[0] || sourceModule;
}

function getPackageSubpath(sourceModule: string) {
  const packageName = getPackageNameFromModule(sourceModule);
  const remainder = sourceModule.slice(packageName.length).replace(/^\/+/, "");
  return remainder.length > 0 ? remainder : undefined;
}

function getEntryCandidates(rawData: Record<string, unknown>): string[] {
  const candidates = new Set<string>();
  const valueKeys = ["exports", "module", "main", "source"];
  for (const key of valueKeys) {
    const value = rawData[key];
    if (typeof value === "string") {
      candidates.add(value);
    }
  }

  candidates.add("src/index.tsx");
  candidates.add("src/index.ts");
  candidates.add("src/index.jsx");
  candidates.add("src/index.ts");
  candidates.add("index.tsx");
  candidates.add("index.ts");
  candidates.add("index.jsx");
  candidates.add("index.ts");

  return Array.from(candidates);
}

function toDeferredResolveTask(
  task: ComponentDBResolve,
  packageId?: string,
): DeferredResolveTask {
  switch (task.type) {
    case "comAddRender":
      return {
        filePath: task.fileName,
        packageId,
        type: task.type,
        sourceName: task.tag,
        targetHint: task.parentId,
        entityId: task.kind,
        locLine: task.loc.line,
        locColumn: task.loc.column,
        retryCount: 1000,
        message: `Failed to resolve render target for ${task.tag}`,
        resolverStage: "package_local",
      };
    case "comAddHook":
      return {
        filePath: task.fileName,
        packageId,
        type: task.type,
        sourceName: task.name,
        targetHint: task.hook,
        scopeId: task.parentId,
        locLine: task.loc.line,
        locColumn: task.loc.column,
        retryCount: 1000,
        message: `Failed to resolve hook ${task.hook}`,
        resolverStage: "package_local",
      };
    case "comResolveCallHook":
      return {
        filePath: task.fileName,
        packageId,
        type: task.type,
        sourceName: task.hook,
        entityId: task.id,
        targetHint: task.hook,
        locLine: task.loc.line,
        locColumn: task.loc.column,
        retryCount: 1000,
        message: `Failed to resolve hook call ${task.hook}`,
        resolverStage: "package_local",
      };
    case "tsType":
      return {
        filePath: task.fileName,
        packageId,
        type: task.type,
        sourceName: task.id,
        entityId: task.id,
        targetHint: task.id,
        retryCount: 1000,
        message: `Failed to resolve TypeScript type ${task.id}`,
        resolverStage: "package_local",
      };
    case "comPropsTsType":
      return {
        filePath: task.fileName,
        packageId,
        type: task.type,
        sourceName: task.id,
        entityId: task.id,
        targetHint: task.id,
        retryCount: 1000,
        message: `Failed to resolve component props type ${task.id}`,
        resolverStage: "package_local",
      };
    case "comClassStateTsType":
      return {
        filePath: task.fileName,
        packageId,
        type: task.type,
        sourceName: task.id,
        entityId: task.id,
        targetHint: task.id,
        retryCount: 1000,
        message: `Failed to resolve component class state type ${task.id}`,
        resolverStage: "package_local",
      };
    case "crossPackageImport":
      return {
        filePath: task.fileName,
        packageId,
        type: task.type,
        sourceName: task.localName,
        sourceModule: task.source,
        targetHint: task.importedName || task.localName,
        retryCount: 0,
        message:
          task.message ||
          `Failed to resolve cross-package import ${task.source}`,
        resolverStage: "cross_package",
      };
  }
}

function createStatusId(runId: string, filePath: string) {
  return `${runId}:${filePath}`;
}

export interface PackageMasterOptions {
  srcDir: string;
  viteConfigPath: string | null;
  files: string[];
  packageJson: PackageJsonStore;
  cacheData: JsonData | undefined;
  sqlite: SqliteDB | undefined;
  threads: number | undefined;
  onPhase?: PhaseCallback | undefined;
  /** Output mode for the package graph's files (see AnalyzeProjectOptions). */
  graphOutput?: GraphOutputMode | undefined;
  /** Output document path for graphOutput: "file". */
  outFile?: string | undefined;
  /** Pretty-print the streamed document (graphOutput: "file" only). */
  pretty?: boolean | undefined;
  /**
   * Workspace-level pool shared by sequentially analyzed packages. When set,
   * the master reuses these workers instead of spawning (and terminating) its
   * own per-package pool.
   */
  workerPoolProvider?: WorkspaceWorkerPool | undefined;
}

export class PackageMaster {
  private readonly srcDir: string;
  private readonly viteConfigPath: string | null;
  private readonly files: string[];
  private readonly packageJson: PackageJsonStore;
  private readonly cacheData: JsonData | undefined;
  private readonly sqlite: SqliteDB | undefined;
  private readonly threads: number;
  private readonly gcState = { n: 0 };
  private readonly onPhase: PhaseCallback | undefined;
  private readonly graphOutput: GraphOutputMode | undefined;
  private readonly outFile: string | undefined;
  private readonly pretty: boolean;
  private readonly workerPoolProvider: WorkspaceWorkerPool | undefined;
  private mainReconstructMs = 0;
  private sqliteWriteMs = 0;
  // Buffer per-file resolve tasks so they can be flushed in package file order,
  // matching the order the serial path queues them during traversal.
  private resolveTasksByFile = new Map<string, ComponentDBResolve[]>();
  private readonly viteAliases: Record<string, string>;
  private readonly tsConfigManager: TsConfigManager;
  private readonly tsConfigBaseUrl: string | undefined;
  private readonly knownFilePaths: ReadonlySet<string>;
  private readonly componentDB: ComponentDB;
  private nativeWorkspace: NativeWorkspace | undefined;
  private readonly packageRow: PackageRow | undefined;
  private readonly runId: string;
  private readonly startedAt: string;
  private readonly packageName: string;

  constructor(options: PackageMasterOptions) {
    this.srcDir = options.srcDir;
    this.viteConfigPath = options.viteConfigPath;
    this.files = options.files;
    this.packageJson = options.packageJson;
    this.cacheData = options.cacheData;
    this.sqlite = options.sqlite;
    this.onPhase = options.onPhase;
    this.graphOutput = options.graphOutput;
    this.outFile = options.outFile;
    this.pretty = options.pretty === true;
    this.workerPoolProvider = options.workerPoolProvider;
    this.threads =
      options.threads ??
      (process.env.VITEST || process.env.SNAPSHOT
        ? 1
        : readMemoryBudget().totalWorkers);
    this.viteAliases = {
      ...getViteAliases(this.viteConfigPath),
      ...getTsConfigAliases(this.srcDir),
    };
    this.tsConfigManager = new TsConfigManager(this.srcDir);
    this.tsConfigBaseUrl = getTsConfigBaseUrl(this.srcDir);
    this.knownFilePaths = new Set(this.files.map((file) => `/${file}`));
    this.componentDB = new ComponentDB({
      packageJson: this.packageJson,
      viteAliases: this.viteAliases,
      dir: this.srcDir,
      sqlite: this.sqlite,
      tsConfigManager: this.tsConfigManager,
      tsConfigBaseUrl: this.tsConfigBaseUrl,
      knownFilePaths: this.knownFilePaths,
    });
    this.packageRow = getPackageRow(this.packageJson, this.srcDir);
    this.packageName =
      this.packageRow?.name ||
      ((this.packageJson.rawData as { name?: string }).name ?? this.srcDir);
    this.runId = createRunId("run", this.packageRow?.id || this.srcDir);
    this.startedAt = new Date().toISOString();
  }

  private upsertPackageMetadata() {
    if (!this.sqlite) {
      return;
    }

    const row: PackageRow | undefined =
      this.packageRow ??
      this.buildFallbackPackageRow(this.packageJson, this.srcDir);

    if (row) {
      this.sqlite.insertPackage(row);
      this.sqlite.clearPackageDependencies(row.id);
      const raw = this.packageJson.rawData as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const [dependency_name, dependency_version] of Object.entries(
        raw.dependencies || {},
      )) {
        this.sqlite.insertPackageDependency({
          package_id: row.id,
          dependency_name,
          dependency_version,
          is_dev: false,
        });
      }
      for (const [dependency_name, dependency_version] of Object.entries(
        raw.devDependencies || {},
      )) {
        this.sqlite.insertPackageDependency({
          package_id: row.id,
          dependency_name,
          dependency_version,
          is_dev: true,
        });
      }
    }
  }

  private buildFallbackPackageRow(
    packageJson: PackageJsonStore,
    srcDir: string,
  ): PackageRow | undefined {
    const raw = packageJson.rawData as { name?: string };
    if (!raw.name) return undefined;
    const packageIdForFile = packageJson.getPackageIdForFile(srcDir);
    return {
      id: packageIdForFile ?? srcDir,
      name: raw.name,
      version: "",
      path: srcDir,
    };
  }

  private startRun() {
    if (!this.sqlite) {
      return;
    }

    this.sqlite.beginRun({
      id: this.runId,
      package_id: this.packageRow?.id || null,
      src_dir: this.srcDir,
      status: "running",
      started_at: this.startedAt,
    });
  }

  private markFileStatus(
    filePath: string,
    status: FileRunStatus,
    overrides: {
      finishedAt?: string;
      fileHash?: string;
      fingerprint?: string;
      startedAt?: string;
    } = {},
  ) {
    if (!this.sqlite) {
      return;
    }

    this.sqlite.markFileStatus({
      id: createStatusId(this.runId, filePath),
      run_id: this.runId,
      package_id: this.packageRow?.id || null,
      file_path: filePath.replaceAll(path.sep, "/"),
      status,
      started_at: overrides.startedAt || this.startedAt,
      finished_at:
        overrides.finishedAt ??
        (status === "running" || status === "pending"
          ? null
          : new Date().toISOString()),
      file_hash: overrides.fileHash ?? null,
      fingerprint: overrides.fingerprint ?? null,
    });
  }

  private recordFileError(
    filePath: string,
    stage: "parse" | "extract" | "worker_runtime",
    error: string,
    options: {
      line?: number | undefined;
      column?: number | undefined;
      stack?: string | undefined;
      parser?: string | undefined;
      fileHash?: string | undefined;
      fingerprint?: string | undefined;
    } = {},
  ) {
    if (!this.sqlite) {
      return;
    }

    this.sqlite.recordFileAnalysisError({
      id: createRunId("file_error", `${this.runId}:${filePath}:${stage}`),
      run_id: this.runId,
      package_id: this.packageRow?.id || null,
      file_path: filePath.replaceAll(path.sep, "/"),
      stage,
      error_code: null,
      message: error,
      line: options.line ?? null,
      column: options.column ?? null,
      stack: options.stack ?? null,
      parser: options.parser ?? null,
      file_hash: options.fileHash ?? null,
      fingerprint: options.fingerprint ?? null,
    });
  }

  private recordResolveErrors(unresolvedTasks: ComponentDBResolve[]) {
    if (!this.sqlite) {
      return;
    }

    for (const task of unresolvedTasks) {
      const deferred = toDeferredResolveTask(task, this.packageRow?.id);
      // Build a stable, unique ID from the task's intrinsic fields so that
      // multiple tasks of the same type/file don't collide via Date.now().
      const discriminator = [
        deferred.filePath,
        deferred.type,
        deferred.sourceName ?? "",
        deferred.locLine ?? "",
        deferred.locColumn ?? "",
      ]
        .join(":")
        .replace(/[^a-zA-Z0-9_-]/g, "_");
      this.sqlite.recordResolveError({
        id: `resolve_error:${this.runId}:${discriminator}`,
        run_id: this.runId,
        package_id: this.packageRow?.id || null,
        file_path: deferred.filePath,
        scope_id: deferred.scopeId ?? null,
        entity_id: deferred.entityId ?? null,
        relation_kind: deferred.type,
        source_name: deferred.sourceName ?? null,
        source_module: deferred.sourceModule ?? null,
        target_hint: deferred.targetHint ?? null,
        resolver_stage: deferred.resolverStage,
        message: deferred.message,
        loc_line: deferred.locLine ?? null,
        loc_column: deferred.locColumn ?? null,
        retry_count: deferred.retryCount,
      });
      this.markFileStatus(
        deferred.filePath.replace(/^\//, ""),
        "failed_resolve",
      );
    }
  }

  /**
   * Export/import signatures for every file in this package. Native extraction
   * resolves imported component tags, hooks and prop types during traversal,
   * where the JS analyser resolves them after all files are loaded; the maps
   * hand the crate the same ids up front.
   *
   * The signature batch runs inside the addon's thread pool, so this pass no
   * longer serializes the package behind a single-threaded prepass.
   */
  private getNativeWorkspace(): NativeWorkspace {
    if (!this.nativeWorkspace) {
      const paths = this.files.map((file) => `/${file}`);
      this.nativeWorkspace = buildNativeWorkspace(
        paths,
        (filePath) =>
          fs.readFileSync(resolvePath(this.srcDir, filePath), "utf-8"),
        (filePath, source) =>
          this.componentDB.getImportFileName(source, filePath),
        (filePath, source) =>
          this.componentDB.isDependency(source, filePath),
        nativeThreadCount(this.threads),
        (filePath, source) =>
          this.componentDB.resolveDynamicImportTarget(source, filePath),
      );
    }
    return this.nativeWorkspace;
  }

  private nativeThreads(): number | undefined {
    return nativeThreadCount(this.threads);
  }

  /**
   * Native extraction never uses the worker pool: the addon parses every file
   * of the package in one parallel batch entry, and the main thread keeps the
   * resolve/persist/workspace-merge stages. `filesToAnalyze` order is the
   * accumulation order, so results are independent of thread count.
   */
  private runNativeBatchAnalysis(
    filesToAnalyze: string[],
    succeededFiles: string[],
  ): number {
    if (filesToAnalyze.length === 0) {
      return 0;
    }
    assertNativeReady();
    const workspace = this.getNativeWorkspace();
    let failed = 0;
    const inputs = filesToAnalyze.map((filePath) => {
      const existing = this.componentDB.getFile(filePath);
      const packageIdForFile =
        this.packageJson.getPackageIdForFile(
          resolvePath(this.srcDir, filePath),
        ) || undefined;
      const finalPackageId =
        this.sqlite && this.packageRow?.id ? this.packageRow.id : packageIdForFile;
      return {
        path: filePath,
        source: fs.readFileSync(resolvePath(this.srcDir, filePath), "utf-8"),
        workspaceImports: workspace.importsByFile.get(filePath),
        workspaceExportsJson: workspace.exportsByFile.get(filePath)
          ? JSON.stringify(workspace.exportsByFile.get(filePath))
          : undefined,
        importResolutionsJson: workspace.importResolutionsByFile.get(filePath)
          ? JSON.stringify(workspace.importResolutionsByFile.get(filePath))
          : undefined,
        dynamicResolutionsJson: workspace.dynamicResolutionsByFile.get(filePath)
          ? JSON.stringify(workspace.dynamicResolutionsByFile.get(filePath))
          : undefined,
        hash: existing?.hash ?? "",
        fingerPrint: existing?.fingerPrint ?? "",
        packageId: finalPackageId,
      };
    });

    const extractStart = performance.now();
    const entries = extractFilePayloadsBatch(inputs, this.nativeThreads());
    this.onPhase?.("nativeExtract", performance.now() - extractStart);

    const buildStart = performance.now();
    for (let index = 0; index < filesToAnalyze.length; index++) {
      const filePath = filesToAnalyze[index]!;
      this.componentDB.clearStack();
      this.markFileStatus(filePath, "running");
      const entry = entries[index];
      if (!entry || entry.index !== index) {
        failed++;
        this.recordFileError(
          filePath,
          "extract",
          "native batch returned results out of order",
        );
        this.markFileStatus(filePath, "failed_extract");
        continue;
      }
      if (entry.error !== null || !entry.payload) {
        failed++;
        this.recordFileError(
          filePath,
          "extract",
          entry.error ?? "native extraction returned no payload",
          { parser: "oxc" },
        );
        this.markFileStatus(filePath, "failed_extract");
        continue;
      }
      try {
        const built = buildFromPayload(entry.payload, { filePath });
        this.componentDB.replaceFile(filePath, built.file);
        this.componentDB.resolveLoadedTsTypes(filePath);
        const file = this.componentDB.getFile(filePath);
        if (file) {
          this.markFileStatus(filePath, "parsed", {
            fileHash: file.hash,
            fingerprint: file.fingerPrint,
          });
          if (this.sqlite && this.packageRow?.id) {
            file.package_id = this.packageRow.id;
          }
        }
        succeededFiles.push(filePath);
      } catch (error) {
        failed++;
        const err = error instanceof Error ? error : new Error(String(error));
        this.recordFileError(filePath, "extract", err.message, {
          stack: err.stack,
          parser: "oxc",
        });
        this.markFileStatus(filePath, "failed_extract");
      }
      maybeGc(this.gcState);
    }
    this.onPhase?.("nativeBuild", performance.now() - buildStart);
    return failed;
  }

  private runSingleThreadedAnalysis(fileName: string): AnalyserFile {
    this.componentDB.clearStack();
    const code = fs.readFileSync(resolvePath(this.srcDir, fileName), "utf-8");
    const ast: File = parseCode(code);
    const kind = classifyFile(code);

    const usage = createUsageCollector(this.componentDB, fileName);

    traverseFn(ast, buildVisitors(this.componentDB, fileName, kind, usage));

    this.componentDB.clearStack();

    const file = this.componentDB.getFile(fileName);
    file.package_id =
      this.packageJson.getPackageIdForFile(
        resolvePath(this.srcDir, fileName),
      ) || undefined;

    return file;
  }

  private buildDependencies(): WorkspacePackageDependency[] {
    const raw = this.packageJson.rawData as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const dependencies: WorkspacePackageDependency[] = [];

    for (const [name, version] of Object.entries(raw.dependencies || {})) {
      dependencies.push({
        name,
        version,
        isDev: false,
      });
    }

    for (const [name, version] of Object.entries(raw.devDependencies || {})) {
      dependencies.push({
        name,
        version,
        isDev: true,
      });
    }

    return dependencies;
  }

  private buildWorkspaceHandoff(
    unresolvedTasks: ComponentDBResolve[],
  ): WorkspaceAnalysisHandoff {
    const exports: WorkspacePackageExport[] = [];
    const externalImports: WorkspaceExternalImport[] = [];
    // Import specifiers that resolve through a tsconfig/vite alias to an
    // absolute project path (e.g. `@mattermost/client` -> `/packages/client/
    // src/index.ts`) or escape the package root (`../types/src/foo`). They are
    // only local when the resolved file belongs to this package; otherwise the
    // cross-package pass maps the path to the owning workspace package.
    const files = Array.from(this.componentDB.getFiles());
    const ownFiles = new Set(
      files.map((file) => resolvePath(this.srcDir, file.path)),
    );

    for (const file of files) {
      for (const fileExport of Object.values(file.export)) {
        exports.push({
          packageId: this.packageRow?.id || this.srcDir,
          packageName: this.packageName,
          filePath: file.path,
          exportName: fileExport.name,
          exportType: fileExport.type,
          exportKind: fileExport.exportKind,
          exportId: fileExport.id,
          isDefault: fileExport.type === "default",
        });
      }

      for (const fileImport of file.import.values()) {
        const source = fileImport.source;
        if (source.startsWith("node:")) {
          continue;
        }

        const isBare = !source.startsWith(".") && !source.startsWith("/");
        let resolvedFilePath: string | undefined;
        if (!isBare) {
          const candidate = resolvePath(this.srcDir, source);
          if (ownFiles.has(candidate)) {
            continue;
          }
          // A path that does not exist cannot belong to another package; keep
          // the old "skip local/absolute" behaviour instead of reporting a
          // spurious unresolved workspace import.
          if (!fs.existsSync(candidate)) {
            continue;
          }
          resolvedFilePath = candidate;
        }

        externalImports.push({
          packageId: this.packageRow?.id || this.srcDir,
          packageName: this.packageName,
          filePath: file.path,
          sourceModule: source,
          sourcePackageName: isBare
            ? getPackageNameFromModule(source)
            : "",
          sourceSubpath: isBare ? getPackageSubpath(source) : undefined,
          resolvedFilePath,
          localName: fileImport.localName,
          importedName: fileImport.importedName,
          importType: fileImport.type,
          importKind: fileImport.importKind,
        });
      }
    }

    return {
      packageId: this.packageRow?.id || this.srcDir,
      packageName: this.packageName,
      exports,
      externalImports,
      dependencies: this.buildDependencies(),
      deferredResolveTasks: unresolvedTasks.map((task) =>
        toDeferredResolveTask(task, this.packageRow?.id),
      ),
      entryCandidates: getEntryCandidates(this.packageJson.rawData),
    };
  }

  private shouldUseWorkerPool(fileCount: number) {
    const { minFiles, minPerWorker } = workerPoolThresholds();
    return (
      this.threads > 1 &&
      fileCount >= minFiles &&
      this.threads * minPerWorker <= fileCount * 2
    );
  }

  private getWorkerCount(fileCount: number) {
    // Don't spawn `threads` workers for a project that only has a handful of
    // files — scale the pool down to roughly one worker per MIN_FILES_PER_WORKER.
    // `threads` is also the hard ceiling: in monorepo mode centralMaster hands
    // down each package's share of the budget (see planWorkers), so a nested
    // pool can never exceed it however the per-file scaling works out.
    const { minPerWorker } = workerPoolThresholds();
    const scaled = Math.ceil(fileCount / minPerWorker);
    return Math.max(1, Math.min(this.threads, scaled));
  }

  private getBatchSize(fileCount: number, workerCount: number) {
    const target = Math.ceil(fileCount / Math.max(workerCount * 2, 1));
    return Math.max(4, Math.min(32, target));
  }

  private processAnalyzedFileResult(
    filePath: string,
    message: FileTaskMessage,
    succeededFiles: string[],
  ) {
    if (message.type === "file_success") {
      const result = message.result;
      const reconstructStart = performance.now();
      this.componentDB.replaceFile(filePath, result);
      if (message.blockedVars) {
        this.componentDB.loadBlockedVars(filePath, message.blockedVars);
      }
      this.mainReconstructMs += performance.now() - reconstructStart;
      this.resolveTasksByFile.set(filePath, message.resolveTasks);
      this.markFileStatus(filePath, "parsed", {
        fileHash: result.hash,
        fingerprint: result.fingerPrint,
      });
      const file = this.componentDB.getFile(filePath);
      if (this.sqlite && file) {
        file.package_id = this.packageRow?.id;
      }
      succeededFiles.push(filePath);
      return false;
    }

    const stage =
      message.type === "file_parse_error"
        ? "parse"
        : message.type === "worker_runtime_error"
          ? "worker_runtime"
          : "extract";
    this.recordFileError(filePath, stage, message.error, {
      line: message.line,
      column: message.column,
      stack: message.stack,
      parser: message.parser,
    });
    this.markFileStatus(
      filePath,
      message.type === "worker_runtime_error"
        ? "worker_crashed"
        : stage === "parse"
          ? "failed_parse"
          : "failed_extract",
    );
    return true;
  }

  public async analyzePackage(): Promise<PackageAnalysisSummary> {
    this.upsertPackageMetadata();
    this.startRun();
    this.mainReconstructMs = 0;
    this.sqliteWriteMs = 0;

    const filesToAnalyze: string[] = [];
    const succeededFiles: string[] = [];
    let filesFailed = 0;

    withPhase(this.onPhase, "discover", () => {
      // One query beats a blob parse per file: changed files are queued for
      // re-analysis below, so parsing their stale blob only to discard it is
      // pure waste. Unchanged files still take the blob fast path.
      const cachedStamps = this.sqlite?.getFileCacheStamps();
      for (const fullfileName of this.files) {
        const fileNameWithSlash = `/${fullfileName}`;
        let fileCache: ComponentFile | undefined =
          this.cacheData?.files?.[fileNameWithSlash];
        if (!fileCache && this.sqlite) {
          // file_blobs/files rows are keyed by the slash-prefixed path that
          // File.path carries; looking up the bare relative name never matched
          // and forced a full re-analysis on every run.
          const stamp = cachedStamps?.get(fileNameWithSlash);
          let unchanged = true;
          if (stamp) {
            const stat = fs.statSync(resolvePath(this.srcDir, fullfileName));
            const fingerprint = `${stat.size}:${stat.mtimeMs}`;
            // A moved fingerprint alone does not prove new content (touch,
            // identical rebuild); keep the cached blob when the hash still
            // matches, exactly as FileDB.isFileChanged would.
            unchanged =
              fingerprint === stamp.fingerprint ||
              this.componentDB.hasMatchingContent(
                fileNameWithSlash,
                stamp.hash,
              );
          }
          if (unchanged) {
            fileCache = this.sqlite.getLatestSuccessfulFileResult(
              fileNameWithSlash,
              // The workspace merge re-reads every cached blob; keep this
              // parse for that follow-up read. Fresh (cold) blobs are read
              // once, so they are never remembered.
              true,
            );
          }
        }

        const cached = !this.componentDB.addFile(fileNameWithSlash, fileCache);
        if (cached && this.sqlite) {
          // Block-scoped variables are not part of the serialized var tree;
          // restore them so a warm run's live tree matches a cold traversal.
          const blockedVars = this.sqlite.loadBlockedVarsForFile(
            fileNameWithSlash,
          );
          if (blockedVars) {
            this.componentDB.loadBlockedVars(fileNameWithSlash, blockedVars);
          }
        }
        if (cached) {
          continue;
        }

        filesToAnalyze.push(fileNameWithSlash);
        this.markFileStatus(fullfileName, "pending");
      }

      if (this.sqlite) {
        // Purge cached rows for files that are no longer on disk.
        const activePaths = new Set(this.files.map((f) => `/${f}`));
        this.sqlite.deleteStaleFiles(activePaths);
      }
    });

    let workerPool: WorkerPool | undefined;
    let workerStartupWall = 0;
    let workerStartupTotal = 0;
    let ipcWaitMs = 0;
    let workerCpuTotalMs = 0;
    let workerSerializeTotalMs = 0;
    let workerReadTotalMs = 0;
    let workerParseTotalMs = 0;
    let workerExtractTotalMs = 0;
    let workerTraverseMainTotalMs = 0;
    let workerUsageTotalMs = 0;
    let mainMergeMs = 0;

    await withPhaseAsync(this.onPhase, "analyze", async () => {
      if (nativeAnalyserEnabled()) {
        filesFailed += this.runNativeBatchAnalysis(
          filesToAnalyze,
          succeededFiles,
        );
      } else if (this.shouldUseWorkerPool(filesToAnalyze.length)) {
        const workerScript = resolveWorkerScript();
        const workerCount = this.getWorkerCount(filesToAnalyze.length);
        const sessionConfig: WorkerSessionConfig = {
          srcDir: this.srcDir,
          viteAliases: this.viteAliases,
          packageJsonData: this.packageJson.rawData,
          runId: this.runId,
          tsConfigMap: this.tsConfigManager.toJSON(),
          tsConfigBaseUrl: this.tsConfigBaseUrl,
          knownFilePaths: [...this.knownFilePaths],
        };
        let reusedPool = false;
        if (this.workerPoolProvider) {
          const acquired = await this.workerPoolProvider.acquire(sessionConfig);
          workerPool = acquired.pool;
          reusedPool = acquired.reused;
        } else {
          workerPool = new WorkerPool(workerCount, workerScript, sessionConfig);
        }
        const batchSize = this.getBatchSize(
          filesToAnalyze.length,
          workerCount,
        );
        const batches: string[][] = [];
        for (
          let index = 0;
          index < filesToAnalyze.length;
          index += batchSize
        ) {
          batches.push(filesToAnalyze.slice(index, index + batchSize));
        }

        const pending = batches.map(async (batch) => {
          for (const filePath of batch) {
            this.markFileStatus(filePath, "running");
          }
          try {
            const ipcStart = performance.now();
            const response = await workerPool!.runTask({
              type: "analyze_files",
              filePaths: batch,
            });
            ipcWaitMs += performance.now() - ipcStart;
            workerCpuTotalMs += response.workerCpuMs || 0;
            workerSerializeTotalMs += response.serializeMs || 0;
            workerReadTotalMs += response.workerReadMs || 0;
            workerParseTotalMs += response.workerParseMs || 0;
            workerExtractTotalMs += response.workerExtractMs || 0;
            workerTraverseMainTotalMs += response.workerTraverseMainMs || 0;
            workerUsageTotalMs += response.workerUsageMs || 0;
            const resultByFile = new Map(
              response.results.map((item) => [item.filePath, item]),
            );

            const mergeStart = performance.now();
            const processBatch = this.sqlite?.db.transaction(() => {
              for (const filePath of batch) {
                const message = resultByFile.get(filePath);
                if (!message) {
                  filesFailed++;
                  this.recordFileError(
                    filePath,
                    "worker_runtime",
                    "Worker batch did not return a result for file",
                  );
                  this.markFileStatus(filePath, "worker_crashed");
                  continue;
                }
                if (
                  this.processAnalyzedFileResult(
                    filePath,
                    message,
                    succeededFiles,
                  )
                ) {
                  filesFailed++;
                }
              }
            });

            if (processBatch) {
              processBatch();
            } else {
              // Fallback if no sqlite (though unlikely in this path)
              for (const filePath of batch) {
                const message = resultByFile.get(filePath);
                if (message) {
                  this.processAnalyzedFileResult(
                    filePath,
                    message,
                    succeededFiles,
                  );
                }
              }
            }
            mainMergeMs += performance.now() - mergeStart;
          } catch (error) {
            const err =
              error instanceof Error ? error : new Error(String(error));
            for (const filePath of batch) {
              filesFailed++;
              this.recordFileError(filePath, "worker_runtime", err.message, {
                stack: err.stack,
              });
              this.markFileStatus(filePath, "worker_crashed");
            }
          }
        });
      await Promise.all(pending);

      const startupMs = workerPool.getStartupMs();
      workerStartupWall = startupMs.wall;
      workerStartupTotal = startupMs.total;
      if (reusedPool) {
        // Startup latency belongs to the package that spawned the pool.
        workerStartupWall = 0;
        workerStartupTotal = 0;
      }
      if (!this.workerPoolProvider) {
        await workerPool.terminate();
      }
    } else {
      for (const filePath of filesToAnalyze) {
        this.markFileStatus(filePath, "running");
        try {
          const result = this.runSingleThreadedAnalysis(filePath);

          // Round-trip the in-process result through the same serialize ->
          // reconstruct pipeline the worker path uses. The live traversal tree
          // can carry state that serialization normalizes (e.g. a JSX variable
          // whose `type` was mutated to "data" by merging a same-loc data
          // alias); building edges from the reconstructed tree makes serial
          // output identical to the worker path, which already round-trips.
          const fileData = result.getData();
          const blockedVars = result.getBlockedVars();
          this.componentDB.replaceFile(filePath, fileData);
          this.componentDB.loadBlockedVars(filePath, blockedVars);

          const file = this.componentDB.getFile(filePath);
          if (file) {
            this.markFileStatus(filePath, "parsed", {
              fileHash: file.hash,
              fingerprint: file.fingerPrint,
            });
            if (this.sqlite) {
              if (this.packageRow?.id) {
                file.package_id = this.packageRow.id;
              }
            }
          }
          succeededFiles.push(filePath);
        } catch (error) {
          filesFailed++;
          const err = error as Error & {
            loc?: { line?: number; column?: number };
          };
          const stage = err.name === "SyntaxError" ? "parse" : "extract";
          this.recordFileError(filePath, stage, err.message, {
            line: err.loc?.line,
            column: err.loc?.column,
            stack: err.stack,
            parser: "babel",
          });
          this.markFileStatus(
            filePath,
            stage === "parse" ? "failed_parse" : "failed_extract",
          );
        }
        maybeGc(this.gcState);
      }
    }
    });

    // Split the "analyze" phase into its overhead components (worker path only).
    if (workerPool) {
      this.onPhase?.("workerStartupWall", workerStartupWall);
      this.onPhase?.("workerStartupTotal", workerStartupTotal);
      this.onPhase?.("workerCpu", workerCpuTotalMs);
      this.onPhase?.("workerRead", workerReadTotalMs);
      this.onPhase?.("workerParse", workerParseTotalMs);
      this.onPhase?.("workerExtract", workerExtractTotalMs);
      this.onPhase?.("workerTraverseMain", workerTraverseMainTotalMs);
      this.onPhase?.("workerUsage", workerUsageTotalMs);
      this.onPhase?.("workerSerialize", workerSerializeTotalMs);
      this.onPhase?.("ipcWait", ipcWaitMs);
      this.onPhase?.("mainMerge", mainMergeMs);
      this.onPhase?.("mainReconstruct", this.mainReconstructMs);
    }

    for (const filePath of succeededFiles) {
      this.markFileStatus(filePath, "resolve_pending");
    }

    // Flush worker resolve tasks in package file order. With cross-file
    // resolution gated to resolve() (see _getExportId), serial queues tasks
    // during traversal in file order, so replaying the same order here makes
    // resolve() attach renders/hooks in an identical sequence in both modes.
    for (const filePath of filesToAnalyze) {
      const tasks = this.resolveTasksByFile.get(filePath);
      if (tasks && tasks.length > 0) {
        this.componentDB.addResolveTasks(tasks);
      }
    }
    this.resolveTasksByFile.clear();

    const unresolvedTasks = withPhase(this.onPhase, "resolve", () =>
      this.componentDB.resolve(),
    );
    withPhase(this.onPhase, "resolveDependency", () => {
      this.componentDB.resolveDependency();
    });

    const edges = withPhase(this.onPhase, "edges", () =>
      this.componentDB.getEdges(),
    );

    if (this.sqlite) {
      // Persist after resolution so renders rows come from the final tree,
      // including JSX children that were only linked by resolve().
      const sqliteWriteStart = performance.now();
      const persistFiles: AnalyserFile[] = [];
      for (const filePath of succeededFiles) {
        const file = this.componentDB.getFile(filePath);
        if (file) {
          persistFiles.push(file);
        }
      }
      this.sqlite.saveFileResultsBatch(
        persistFiles,
        this.runId,
        this.packageRow?.id,
      );
      this.sqliteWriteMs = performance.now() - sqliteWriteStart;
      this.onPhase?.("sqliteWrite", this.sqliteWriteMs);
      this.sqlite.saveEdges(edges);

      const packages = this.packageJson.getAllLoadedPackages();
      for (const [dir, rawPkgJson] of packages) {
        if (!rawPkgJson.name || !rawPkgJson.version) {
          continue;
        }
        const pkgId = `${rawPkgJson.name}@${rawPkgJson.version}`;
        this.sqlite.insertPackage({
          id: pkgId,
          name: rawPkgJson.name,
          version: rawPkgJson.version,
          path: dir,
        });
      }

      for (const fullfileName of succeededFiles) {
        const file = this.componentDB.getFile(fullfileName);
        if (file) {
          this.markFileStatus(fullfileName, "resolved", {
            fileHash: file.hash,
            fingerprint: file.fingerPrint,
          });
        }
      }

      this.recordResolveErrors(unresolvedTasks);
      this.sqlite.finishRun(
        this.runId,
        unresolvedTasks.length > 0 ? "completed_with_errors" : "completed",
      );
    }

    // Output mode. "memory" builds the full graph (pre-graphOutput contract).
    // "file" streams the JSON document straight to disk from the live FileDB
    // (never materializing the files Record). "sqlite" skips the files Record
    // when the package's sqlite is the truth (workspace merge streams from
    // its blobs); without sqlite there is no truth source, so it falls back
    // to memory.
    let filesOnDisk: number | undefined;
    let outFileWritten: string | undefined;
    const streamFileOutput =
      this.graphOutput === "file" && this.outFile !== undefined;
    const skipFilesRecord =
      this.graphOutput === "file" ||
      (this.graphOutput === "sqlite" && this.sqlite !== undefined);

    if (streamFileOutput) {
      const streamStart = performance.now();
      filesOnDisk = writeGraphJson(
        this.outFile!,
        {
          src: resolvePath(this.srcDir),
          files: this.componentDB.getFileDB(),
          edges,
          resolve: unresolvedTasks,
        },
        { pretty: this.pretty },
      );
      this.onPhase?.("outputStream", performance.now() - streamStart);
      outFileWritten = this.outFile;
    } else if (skipFilesRecord) {
      filesOnDisk = succeededFiles.length;
    }

    const graph: JsonData = skipFilesRecord
      ? {
          src: resolvePath(this.srcDir),
          files: {},
          edges,
          resolve: unresolvedTasks,
        }
      : withPhase(this.onPhase, "getData", () => this.componentDB.getData());
    if (filesOnDisk !== undefined) {
      (graph as JsonData & { filesOnDisk?: number }).filesOnDisk = filesOnDisk;
      if (outFileWritten !== undefined) {
        (graph as JsonData & { outFile?: string }).outFile = outFileWritten;
      }
    }
    const workspaceHandoff = withPhase(this.onPhase, "buildHandoff", () =>
      this.buildWorkspaceHandoff(unresolvedTasks),
    );

    return {
      packageId: this.packageRow?.id || this.srcDir,
      packageName: this.packageName,
      runId: this.runId,
      srcDir: this.srcDir,
      filesTotal: filesToAnalyze.length,
      filesSucceeded: succeededFiles.length,
      filesFailed,
      resolveErrors: unresolvedTasks.length,
      graph: { ...graph, resolve: unresolvedTasks },
      workspaceHandoff,
    };
  }
}
