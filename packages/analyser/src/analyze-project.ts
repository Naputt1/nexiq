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
    // The merged graph document is streamed once by analyzeProject itself
    // (per-file, never materializing the files Record); no second write.
    graphOutput: "file",
    outFile: OUT_FILE,
    pretty: PRETTY,
  });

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
