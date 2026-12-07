import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import minimist from "minimist";
import type { ComponentFile } from "@nexiq/shared";
import { analyzeProject } from "../../src/lib.ts";
import { SqliteDB } from "../../src/db/sqlite.ts";
import {
  canonicalSourcePath,
  compareManifestPaths,
  DUMP_FORMAT_VERSION,
  type GoldenDumpFile,
  type GoldenManifest,
  type GoldenOutputMode,
  type ManifestFile,
  matchesOnly,
  prepareDumpDirectory,
  STRIPPED_FIELDS,
  stripVolatileFields,
  writeDumpFile,
  writeManifest,
} from "./format.ts";

export interface DumpOptions {
  root: string;
  out: string;
  threads?: number | undefined;
  persistDir?: string | undefined;
  output?: GoldenOutputMode | undefined;
  only?: string[] | undefined;
  limit?: number | undefined;
  /** Reuse an existing persist directory instead of starting cold. */
  reuseCache?: boolean | undefined;
}

export interface DumpResult {
  out: string;
  persistDir: string;
  manifest: GoldenManifest;
  durationMs: number;
}

type FileRef = {
  canonical: string;
  dbPath: string;
  filePath: string;
};

type PackageSource = {
  dbPath: string;
  prefix: string;
};

type WorkspacePackageRow = {
  path: string;
  db_path: string;
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");

function getGitRev(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

function readWorkspacePackages(sqlitePath: string): WorkspacePackageRow[] | null {
  if (!fs.existsSync(sqlitePath)) {
    return null;
  }
  const db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_packages'",
      )
      .get() as { name: string } | undefined;
    if (!table) {
      return null;
    }
    return db
      .prepare("SELECT path, db_path FROM workspace_packages ORDER BY path")
      .all() as WorkspacePackageRow[];
  } finally {
    db.close();
  }
}

function listPackageSources(
  root: string,
  persistDir: string,
  sqlitePath: string,
): PackageSource[] {
  const workspacePackages = readWorkspacePackages(sqlitePath);
  if (workspacePackages && workspacePackages.length > 0) {
    return workspacePackages.map((pkg) => ({
      dbPath: pkg.db_path,
      prefix: path
        .relative(root, pkg.path)
        .replaceAll(path.sep, "/")
        .replace(/^\.$/, ""),
    }));
  }

  // Single-package analysis: the sqlite path is the package database.
  const dbPath = sqlitePath;
  if (!fs.existsSync(dbPath)) {
    // A memory run always persists package rows, but an empty project has no
    // rows and may not create the file.
    const candidates = fs.existsSync(persistDir)
      ? fs
          .readdirSync(persistDir)
          .filter((name) => name.endsWith(".sqlite"))
          .map((name) => path.join(persistDir, name))
      : [];
    if (candidates.length === 0) {
      return [];
    }
    return candidates.map((candidate) => ({ dbPath: candidate, prefix: "" }));
  }
  return [{ dbPath, prefix: "" }];
}

function collectFileRefs(sources: PackageSource[]): FileRef[] {
  const refs: FileRef[] = [];
  const seen = new Map<string, FileRef>();
  for (const source of sources) {
    if (!fs.existsSync(source.dbPath)) {
      throw new Error(`package database not found: ${source.dbPath}`);
    }
    const db = new SqliteDB(source.dbPath, { readonly: true });
    try {
      const filePaths = db.getPackageFilePaths();
      for (const filePath of filePaths) {
        const canonical = canonicalSourcePath(source.prefix, filePath);
        const existing = seen.get(canonical);
        if (existing) {
          throw new Error(
            `duplicate canonical path ${canonical} in ${existing.dbPath} and ${source.dbPath}`,
          );
        }
        const ref: FileRef = {
          canonical,
          dbPath: source.dbPath,
          filePath,
        };
        seen.set(canonical, ref);
        refs.push(ref);
      }
    } finally {
      db.close();
    }
  }
  return refs;
}

function loadDumpFromDatabase(
  ref: FileRef,
  memoryFiles: Record<string, ComponentFile> | undefined,
): GoldenDumpFile {
  const db = new SqliteDB(ref.dbPath, { readonly: true });
  try {
    const fileData = db.loadFileResults(ref.filePath);
    if (!fileData) {
      throw new Error(`no persisted file data for ${ref.canonical}`);
    }
    const blockedVars = db.loadBlockedVarsForFile(ref.filePath) ?? {};
    if (memoryFiles) {
      const fromMemory = memoryFiles[ref.canonical] ?? memoryFiles[ref.filePath];
      if (!fromMemory) {
        throw new Error(
          `memory result has no entry for ${ref.canonical} (${ref.filePath})`,
        );
      }
      return {
        fileData: stripVolatileFields(fromMemory),
        blockedVars,
      };
    }
    return {
      fileData: stripVolatileFields(fileData),
      blockedVars,
    };
  } finally {
    db.close();
  }
}

function normalizeList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function parsePositiveInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got ${String(value)}`);
  }
  return parsed;
}

/**
 * Run the analyser over `root` and write a canonical per-file dump.
 *
 * Both output modes persist the package databases (memory mode needs them for
 * block-scoped variables, which are not part of the merged graph). `memory`
 * dumps the merged in-memory files; `sqlite` rehydrates the persisted blobs.
 */
export async function runDump(options: DumpOptions): Promise<DumpResult> {
  const started = performance.now();
  const root = path.resolve(options.root);
  if (!fs.existsSync(root)) {
    throw new Error(`project root not found: ${root}`);
  }
  const out = path.resolve(options.out);
  const output = options.output ?? "sqlite";
  if (output !== "sqlite" && output !== "memory") {
    throw new Error(`unsupported output mode: ${String(output)}`);
  }
  const threads = options.threads ?? 4;
  const persistDir = path.resolve(options.persistDir ?? `${out}.cache`);
  const relativePersist = path.relative(out, persistDir);
  if (
    relativePersist === "" ||
    (!relativePersist.startsWith("..") && !path.isAbsolute(relativePersist))
  ) {
    throw new Error(
      `persist directory must live outside the dump directory (got ${persistDir})`,
    );
  }

  prepareDumpDirectory(out);
  if (!options.reuseCache) {
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
  fs.mkdirSync(persistDir, { recursive: true });

  const sqlitePath = path.join(persistDir, "workspace.sqlite");
  const packageDbDir = path.join(persistDir, "packages");

  const result = await analyzeProject(root, {
    graphOutput: output,
    sqlitePath,
    centralSqlitePath: sqlitePath,
    packageDbDir,
    fileWorkerThreads: threads,
    persist: true,
  });

  const sources = listPackageSources(root, persistDir, sqlitePath);
  const refs = collectFileRefs(sources);
  const only = options.only ?? [];
  const limit = options.limit;
  const selected = refs
    .filter((ref) => matchesOnly(ref.canonical, only))
    .sort((a, b) =>
      a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0,
    )
    .slice(0, limit ?? refs.length);

  const memoryFiles =
    output === "memory"
      ? (result.files as Record<string, ComponentFile>)
      : undefined;
  if (memoryFiles && Object.keys(memoryFiles).length !== refs.length) {
    throw new Error(
      `memory result has ${Object.keys(memoryFiles).length} files but the package databases have ${refs.length}`,
    );
  }

  const manifestFiles: ManifestFile[] = [];
  let totalBytes = 0;
  for (const ref of selected) {
    const dump = loadDumpFromDatabase(ref, memoryFiles);
    const entry = writeDumpFile(out, ref.canonical, dump, ref.filePath);
    totalBytes += fs.statSync(path.join(out, entry.dump)).size;
    manifestFiles.push(entry);
  }
  manifestFiles.sort(compareManifestPaths);

  const manifest: GoldenManifest = {
    run: {
      formatVersion: DUMP_FORMAT_VERSION,
      gitRev: getGitRev(),
      node: process.version,
      threads,
      output,
      filesAnalysed: refs.length,
      filesWritten: manifestFiles.length,
      totalBytes,
      stripped: [...STRIPPED_FIELDS],
    },
    files: manifestFiles,
  };
  writeManifest(out, manifest);

  return {
    out,
    persistDir,
    manifest,
    durationMs: performance.now() - started,
  };
}

export async function runDumpCli(argv: string[]): Promise<number> {
  const args = minimist(argv[0] === "--" ? argv.slice(1) : argv);
  try {
    const root = typeof args.root === "string" ? args.root : args._[0];
    const out = typeof args.out === "string" ? args.out : args._[1];
    if (typeof root !== "string" || typeof out !== "string") {
      throw new Error(
        "usage: golden-dump --root <project> --out <dir> [--threads N] [--persist-dir <dir>] [--output sqlite|memory] [--only <substr>]... [--limit N]",
      );
    }
    const result = await runDump({
      root,
      out,
      threads: parsePositiveInt(args.threads, "--threads"),
      persistDir:
        typeof args["persist-dir"] === "string"
          ? args["persist-dir"]
          : undefined,
      output:
        typeof args.output === "string"
          ? (args.output as GoldenOutputMode)
          : undefined,
      only: normalizeList(args.only),
      limit: parsePositiveInt(args.limit, "--limit"),
      reuseCache: args["reuse-cache"] === true,
    });
    const seconds = (result.durationMs / 1000).toFixed(1);
    console.log(
      `golden-dump: ${result.manifest.run.filesWritten}/${result.manifest.run.filesAnalysed} files, ` +
        `${result.manifest.run.totalBytes} bytes, ${seconds}s -> ${result.out}`,
    );
    console.log(`golden-dump: persist dir ${result.persistDir}`);
    return 0;
  } catch (error) {
    console.error(
      `golden-dump: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runDumpCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
