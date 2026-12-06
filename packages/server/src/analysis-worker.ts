import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeProject } from "@nexiq/analyser";

interface WorkerInput {
  srcDir: string;
  cacheFile?: string;
  sqlitePath?: string;
  ignorePatterns?: string[];
  analysisPaths?: string[];
  monorepo?: boolean;
}

/**
 * Output-mode wiring. With persistence (sqlitePath) the server's central
 * SQLite database is the source of truth, so the merged graph is never
 * materialized in the worker ("sqlite" mode). Without sqlite the graph cache
 * file is the output document ("file" mode streams it, compact, exactly the
 * shape the parent reads back). Only with neither does the graph materialize
 * ("memory").
 */
export function resolveWorkerGraphOutput(
  input: Pick<WorkerInput, "sqlitePath" | "cacheFile">,
): "sqlite" | "file" | "memory" {
  if (input.sqlitePath) return "sqlite";
  if (input.cacheFile) return "file";
  return "memory";
}

export async function main() {
  const inputJson = await new Promise<string>((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
  const input: WorkerInput = JSON.parse(inputJson.trim());

  const options: Record<string, unknown> = {};
  if (input.cacheFile) options.cacheFile = input.cacheFile;
  if (input.sqlitePath) options.sqlitePath = input.sqlitePath;
  if (input.ignorePatterns) options.ignorePatterns = input.ignorePatterns;
  if (input.analysisPaths) options.analysisPaths = input.analysisPaths;
  if (input.monorepo) options.monorepo = input.monorepo;

  // Output-mode wiring (see resolveWorkerGraphOutput).
  options.graphOutput = resolveWorkerGraphOutput(input);
  if (options.graphOutput === "file") {
    options.outFile = input.cacheFile;
  }

  // The return value is intentionally unused: in "file" mode the streamed
  // document was already written to the cache file, and in "sqlite" mode the
  // workspace databases hold the result.
  await analyzeProject(input.srcDir, options);

  process.exit(0);
}

/**
 * Decide whether this module is the process entry point.
 *
 * `import.meta.url` is a percent-encoded, realpath-resolved URL, while
 * `process.argv[1]` is the raw launch path. Comparing them as strings fails
 * for paths with spaces and for paths reached through a symlink (macOS
 * `/tmp` -> `/private/tmp`), which silently skips `main()`. Compare file URLs,
 * then fall back to resolved real paths for symlinked launches.
 */
export function shouldRunAsWorker(
  url: string,
  argvPath: string | undefined,
): boolean {
  if (!argvPath) return false;
  if (pathToFileURL(argvPath).href === url) return true;
  try {
    return (
      pathToFileURL(fs.realpathSync(argvPath)).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(url))).href
    );
  } catch {
    return false;
  }
}

if (shouldRunAsWorker(import.meta.url, process.argv[1])) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    process.stderr.write("Analysis worker fatal error:\n" + msg + "\n");
    process.exit(1);
  });
}
