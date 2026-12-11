import fs from "node:fs";
import path from "node:path";
import type { NexiqConfig } from "@nexiq/shared";
import { getWorkspacePatterns } from "./workspace.ts";
import analyzeFiles from "./analyzer/index.ts";
import { discoverFiles, getViteConfig } from "./analyzer/utils.ts";
import { CentralMaster } from "./centralMaster.ts";
import { PackageJson } from "./db/packageJson.ts";
import { SqliteDB } from "./db/sqlite.ts";
import type {
  AnalyzeProjectOptions,
  AnalyzeProjectResult,
} from "./types.ts";

function normalizeOptions(
  cacheFileOrOptions?: string | AnalyzeProjectOptions,
  ignorePatterns?: string[],
  sqlitePath?: string,
): AnalyzeProjectOptions {
  let options: AnalyzeProjectOptions;
  if (cacheFileOrOptions && typeof cacheFileOrOptions === "object") {
    options = { ...cacheFileOrOptions };
  } else {
    options = {
      cacheFile: cacheFileOrOptions,
      ignorePatterns,
      sqlitePath,
    };
  }

  // graphOutput: "file" needs an output document; without one it would drop
  // the files entirely, so fall back to the default "memory" contract.
  if (options.graphOutput === "file" && !options.outFile) {
    options.graphOutput = "memory";
  }
  return options;
}

export async function analyzeProject(
  srcDir: string,
  cacheFileOrOptions?: string | AnalyzeProjectOptions,
  ignorePatterns?: string[],
  sqlitePath?: string,
): Promise<AnalyzeProjectResult> {
  const options = normalizeOptions(
    cacheFileOrOptions,
    ignorePatterns,
    sqlitePath,
  );
  const viteConfigPath = getViteConfig(srcDir);

  const activeIgnorePatterns =
    options.ignorePatterns ||
    (() => {
      const configPath = path.join(srcDir, "nexiq.config.json");
      if (fs.existsSync(configPath)) {
        try {
          const config: NexiqConfig = JSON.parse(
            fs.readFileSync(configPath, "utf-8"),
          );
          return config.ignorePatterns;
        } catch (e) {
          console.warn("Failed to load config", e);
        }
      }
      return undefined;
    })();

  const isMonorepo =
    options.monorepo ?? getWorkspacePatterns(srcDir).length > 0;

  if (isMonorepo) {
    const master = new CentralMaster({
      ...options,
      srcDir,
      ignorePatterns: activeIgnorePatterns || [],
    });
    return master.analyzeWorkspace();
  }

  // Workspace packages use per-package SQLite caching, so the workspace graph
  // cache is only meaningful (and only read) for single-package analysis.
  let cacheData = undefined;
  if (options.cacheFile && fs.existsSync(options.cacheFile)) {
    try {
      cacheData = JSON.parse(fs.readFileSync(options.cacheFile, "utf-8"));
    } catch (e) {
      console.warn("Failed to load cache", e);
    }
  }

  const packageJson = new PackageJson(srcDir);
  const discovery = discoverFiles(srcDir, activeIgnorePatterns || []);
  const files = discovery.files;
  let sqlite: SqliteDB | undefined;

  if (options.sqlitePath && options.persist !== false) {
    sqlite = new SqliteDB(options.sqlitePath);
  }

  try {
    return await analyzeFiles(
      srcDir,
      viteConfigPath,
      files,
      packageJson,
      cacheData,
      sqlite,
      options.fileWorkerThreads,
      options.onPhase,
      {
        graphOutput: options.graphOutput,
        outFile: options.outFile,
        pretty: options.pretty,
        filesSkippedLarge: discovery.skippedLarge,
        tier: options.tier ?? "full",
      },
    );
  } finally {
    sqlite?.close();
  }
}
