import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { analyzeProject } from "./lib.ts";
import { getViteConfig } from "./analyzer/utils.ts";
import minimist from "minimist";
import { ensureAnalysisRuntime } from "./runtime.ts";

const args = minimist(process.argv.slice(2));

const SRC_DIR = args._[0] || "./sample-src";
const OUT_FILE = args._[1] || "./out/graph.json";
const SQLITE_FILE = args.sqlite;

const CACHE_FILE = args.cache || OUT_FILE;
const PRETTY = Boolean(args.pretty);

export async function main() {
  ensureAnalysisRuntime();

  const viteConfigPath = getViteConfig(SRC_DIR);
  console.log("viteConfigPath", viteConfigPath);
  console.log(`Analyzing project at ${SRC_DIR} using analyzeProject...`);

  const threads =
    args.threads !== undefined ? parseInt(args.threads) : os.cpus().length;
  const useThreads = args["no-threads"] ? 1 : threads;

  const graph = await analyzeProject(SRC_DIR, {
    cacheFile: CACHE_FILE,
    sqlitePath: SQLITE_FILE,
    fileWorkerThreads: useThreads,
  });

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(
    OUT_FILE,
    PRETTY ? JSON.stringify(graph, null, 2) : JSON.stringify(graph),
  );
  console.log(`Graph written to ${OUT_FILE}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
