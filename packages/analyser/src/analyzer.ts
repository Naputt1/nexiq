import fs from "node:fs";
import os from "node:os";
import { PackageJson } from "./db/packageJson.ts";
import analyzeFiles from "./analyzer/index.ts";
import { getFiles, getViteConfig } from "./analyzer/utils.ts";
import minimist from "minimist";
import { SqliteDB } from "./db/sqlite.ts";
import { ensureAnalysisRuntime } from "./runtime.ts";

const args = minimist(process.argv.slice(2));

const SRC_DIR = args._[0] || "./sample-src";
const OUT_FILE = args._[1] || "./out/graph.json";
const SQLITE_FILE = args.sqlite;

const CACHE_FILE = args.cache || OUT_FILE;
const CACHE = args.cache ?? true;

export async function main() {
  ensureAnalysisRuntime();

  const packageJson = new PackageJson(SRC_DIR);

  const viteConfigPath = getViteConfig(SRC_DIR);
  console.log("viteConfigPath", viteConfigPath);
  const files = getFiles(SRC_DIR);
  console.log(`Analyzing ${files.length} files...`);

  let cacheData = undefined;
  if (CACHE && fs.existsSync(CACHE_FILE)) {
    try {
      cacheData = JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
    } catch (e) {
      console.warn("Failed to load cache", e);
    }
  }

  let sqlite: SqliteDB | undefined;
  if (SQLITE_FILE) {
    sqlite = new SqliteDB(SQLITE_FILE);
  }

  const threads =
    args.threads !== undefined ? parseInt(args.threads) : os.cpus().length;
  const useThreads = args["no-threads"] ? 1 : threads;

  const graph = await analyzeFiles(
    SRC_DIR,
    viteConfigPath,
    files,
    packageJson,
    cacheData,
    sqlite,
    useThreads,
    undefined,
    // Streamed straight to OUT_FILE by the analyser (files never materialize);
    // keeps the pretty default of this CLI.
    { graphOutput: "file", outFile: OUT_FILE, pretty: true },
  );

  if (sqlite) {
    sqlite.close();
    console.log(`SQLite written to ${SQLITE_FILE}`);
  }

  console.log(
    `Graph written to ${OUT_FILE} (${
      (graph as { filesOnDisk?: number }).filesOnDisk ?? "?"
    } files)`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
