import type {
  AnalysisRunRow,
  ComponentDBResolve,
  ComponentFile,
  ComponentFileExport,
  ComponentFileImport,
  ComponentFileVar,
  CrossPackageResolveErrorRow,
  FileAnalysisErrorRow,
  FileRunStatusRow,
  JsonData,
  PackageRunSummaryRow,
  ResolveErrorRow,
  WorkspacePackageRow,
  WorkspaceRunRow,
} from "@nexiq/shared";
import type { WorkspacePackageInfo } from "./workspace.ts";

export type PackageJson = {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

export type FileRunStatus =
  | "pending"
  | "running"
  | "parsed"
  | "persisted"
  | "resolve_pending"
  | "resolved"
  | "failed_parse"
  | "failed_extract"
  | "failed_resolve"
  | "worker_crashed";

export interface DeferredResolveTask {
  filePath: string;
  packageId?: string | undefined;
  type: string;
  sourceName?: string | undefined;
  sourceModule?: string | undefined;
  targetHint?: string | undefined;
  scopeId?: string | undefined;
  entityId?: string | undefined;
  locLine?: number | undefined;
  locColumn?: number | undefined;
  retryCount: number;
  message: string;
  resolverStage: "package_local" | "cross_package" | "final_merge";
}

export interface PackageAnalysisSummary {
  packageId: string;
  packageName: string;
  runId: string;
  srcDir: string;
  dbPath?: string | undefined;
  filesTotal: number;
  filesSucceeded: number;
  filesFailed: number;
  /** Source files skipped by the >2 MB size guard during discovery. */
  filesSkippedLarge: number;
  /** Batches handed to the serial fallback after the worker pool was lost. */
  workerFallbacks: number;
  resolveErrors: number;
  graph: JsonData;
  workspaceHandoff: WorkspaceAnalysisHandoff;
}

export interface WorkspacePackageDependency {
  name: string;
  version: string;
  isDev: boolean;
}

export interface WorkspacePackageExport {
  packageId: string;
  packageName: string;
  filePath: string;
  exportName: string;
  exportType: ComponentFileExport["type"];
  exportKind: ComponentFileExport["exportKind"];
  exportId: string;
  isDefault: boolean;
}

export interface WorkspaceStarExport {
  /** File whose `export *` / `export type *` statements are listed. */
  filePath: string;
  /** Module specifiers of those star exports, as written in the file. */
  sources: string[];
}

export interface WorkspaceExternalImport {
  packageId: string;
  packageName: string;
  filePath: string;
  sourceModule: string;
  sourcePackageName: string;
  sourceSubpath?: string | undefined;
  /**
   * Absolute path of an import that resolved to a file outside this package
   * (a tsconfig/vite alias or a `../` path escaping the package root). The
   * cross-package pass maps the path back to the owning workspace package;
   * bare module specifiers leave this undefined.
   */
  resolvedFilePath?: string | undefined;
  localName: string;
  importedName: string | null;
  importType: ComponentFileImport["type"];
  importKind: ComponentFileImport["importKind"];
}

export interface WorkspaceAnalysisHandoff {
  packageId: string;
  packageName: string;
  exports: WorkspacePackageExport[];
  /** Per-file `export *` edges, so a barrel's re-exports stay resolvable. */
  starExports?: WorkspaceStarExport[];
  externalImports: WorkspaceExternalImport[];
  dependencies: WorkspacePackageDependency[];
  deferredResolveTasks: DeferredResolveTask[];
  entryCandidates: string[];
}

export interface ResolvedCrossPackageRelation {
  fromPackageId: string;
  fromPackageName: string;
  toPackageId: string;
  toPackageName: string;
  sourceFilePath: string;
  targetFilePath: string;
  sourceLocalName: string;
  targetExportName: string;
  targetExportId: string;
  sourceImportId: string;
  relationKind: "import";
}

export type PhaseCallback = (phase: string, ms: number) => void;

/** Where the merged graph's `files` end up after analysis. */
export type GraphOutputMode = "file" | "sqlite" | "memory";

/**
 * How much per-file analysis a run performs. "index" keeps imports, exports,
 * top-level declarations and TS types only (no JSX, render, usage or
 * block-scope work); "full" is the complete graph. The caller picks this
 * explicitly so the server and the watcher can choose per run instead of
 * reading a process-wide environment variable.
 */
export type AnalyserTier = "index" | "full";

/**
 * Result of analyzeProject. In `graphOutput: "memory"` mode (the default) this
 * is the full merged graph, identical to the pre-graphOutput contract. In
 * `"file"`/`"sqlite"` mode the merged `files` Record is never materialized —
 * it is streamed to disk (`file`) or left in the workspace's SQLite databases
 * (`sqlite`) — so `files` is an empty Record here and the extra fields carry
 * what the caller needs instead.
 */
export type AnalyzeProjectResult = JsonData & {
  /**
   * Only in "file"/"sqlite" mode: how many merged files were streamed to the
   * output document (file) or processed into the workspace databases (sqlite).
   */
  filesOnDisk?: number;
  /** Only in "file" mode: path of the streamed JSON document. */
  outFile?: string;
};

export interface AnalyzeProjectOptions {
  cacheFile?: string | undefined;
  ignorePatterns?: string[] | undefined;
  sqlitePath?: string | undefined;
  monorepo?: boolean | undefined;
  centralSqlitePath?: string | undefined;
  packageDbDir?: string | undefined;
  packageConcurrency?: number | undefined;
  fileWorkerThreads?: number | undefined;
  analysisPaths?: string[] | undefined;
  /** When false, skip all SQLite persistence (pure in-memory analysis). Defaults to true. */
  persist?: boolean | undefined;
  /**
   * Where the merged graph's files go. "memory" (default) returns the full
   * graph object. "file" streams the merged JSON document to `outFile` without
   * ever materializing the files Record. "sqlite" behaves like "file" except
   * no JSON document is written — the workspace SQLite databases are the
   * source of truth.
   */
  graphOutput?: GraphOutputMode | undefined;
  /**
   * Per-file analysis tier for this run. Defaults to "full". An "index" run
   * only writes imports/exports/declarations/TS types and marks the files so
   * consumers can report an incomplete graph (see `files.analysis_tier`).
   */
  tier?: AnalyserTier | undefined;
  /** Output document path for graphOutput: "file" (required in that mode). */
  outFile?: string | undefined;
  /** Pretty-print the streamed document (graphOutput: "file" only). */
  pretty?: boolean | undefined;
  onPhase?: PhaseCallback | undefined;
}

export interface FileTaskSuccessMessage {
  type: "file_success";
  filePath: string;
  result: ComponentFile;
  resolveTasks: ComponentDBResolve[];
  blockedVars?: Record<string, Record<string, ComponentFileVar>> | undefined;
}

export interface FileTaskErrorMessage {
  type: "file_parse_error" | "file_extract_error" | "worker_runtime_error";
  filePath: string;
  error: string;
  stack?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  parser?: string | undefined;
}

export type FileTaskMessage = FileTaskSuccessMessage | FileTaskErrorMessage;

export interface WorkerSessionConfig {
  srcDir: string;
  viteAliases: Record<string, string>;
  packageJsonData: Record<string, unknown>;
  runId?: string | undefined;
  /** Per-file analysis tier this batch should traverse with. */
  tier?: AnalyserTier | undefined;
  tsConfigMap?: Record<string, boolean>;
  tsConfigBaseUrl?: string | undefined;
  /** Analysed file keys (`/src/App.tsx`) for case-exact import probing. */
  knownFilePaths?: string[] | undefined;
}

export interface FileBatchTask {
  type: "analyze_files";
  filePaths: string[];
}

/**
 * Points a persistent worker at a package's inputs. The workspace-level pool
 * sends this between packages instead of spawning new workers, so the worker
 * module graph (babel parser, visitors) is loaded once per run.
 */
export interface ConfigureWorkerRequest {
  type: "configure";
  sessionConfig: WorkerSessionConfig;
}

export interface WorkerConfiguredMessage {
  type: "worker_configured";
}

export type WorkerPoolRequest = FileBatchTask | ConfigureWorkerRequest;

export interface FileBatchResultMessage {
  type: "batch_result";
  results: FileTaskMessage[];
  workerCpuMs?: number;
  serializeMs?: number;
  workerReadMs?: number;
  workerParseMs?: number;
  workerExtractMs?: number;
  workerTraverseMainMs?: number;
  workerUsageMs?: number;
  /**
   * Set when the pool died and analyzed these files serially in the parent
   * instead. The batch results are empty; the parent already merged the files.
   */
  serialFallback?: boolean | undefined;
}

export interface WorkerReadyMessage {
  type: "worker_ready";
}

export type AnalyzerWorkerRequest = FileBatchTask;
export type AnalyzerWorkerResponse = FileBatchResultMessage;
export type AnalyzerWorkerMessage =
  | FileBatchResultMessage
  | WorkerReadyMessage
  | WorkerConfiguredMessage;

export type AnalysisRunRecord = AnalysisRunRow;
export type FileRunStatusRecord = FileRunStatusRow;
export type FileAnalysisErrorRecord = FileAnalysisErrorRow;
export type ResolveErrorRecord = ResolveErrorRow;
export type CrossPackageResolveErrorRecord = CrossPackageResolveErrorRow;
export type WorkspacePackageRecord = WorkspacePackageRow;
export type WorkspaceRunRecord = WorkspaceRunRow;
export type PackageRunSummaryRecord = PackageRunSummaryRow;
export type DiscoveredWorkspacePackage = WorkspacePackageInfo;
