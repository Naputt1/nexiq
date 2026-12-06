import fs from "node:fs";
import path from "node:path";

export interface AnalyserBuildCheck {
  stale: boolean;
  newestSrcMs: number | null;
  newestDistMs: number | null;
}

/**
 * Newest mtime (ms) among files under `dir` whose name ends with `extension`.
 * Returns null when the directory does not exist or has no matching files.
 */
function newestMtimeMs(dir: string, extension: string): number | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  let newest: number | null = null;
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = newestMtimeMs(fullPath, extension);
      if (nested !== null && (newest === null || nested > newest)) {
        newest = nested;
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(extension)) {
      continue;
    }
    const mtimeMs = fs.statSync(fullPath).mtimeMs;
    if (newest === null || mtimeMs > newest) {
      newest = mtimeMs;
    }
  }
  return newest;
}

/**
 * Compare the newest `packages/analyser/src/**\/*.ts` mtime against the newest
 * `packages/analyser/dist/**\/*.js` mtime. Dist is stale when it is missing or
 * older than the newest source file.
 */
export function checkAnalyserBuild(
  srcDir: string,
  distDir: string,
): AnalyserBuildCheck {
  const newestSrcMs = newestMtimeMs(srcDir, ".ts");
  const newestDistMs = newestMtimeMs(distDir, ".js");
  if (newestSrcMs === null) {
    throw new Error(`No analyser source files (.ts) found under ${srcDir}`);
  }
  return {
    stale: newestDistMs === null || newestSrcMs > newestDistMs,
    newestSrcMs,
    newestDistMs,
  };
}

function formatMtime(ms: number | null): string {
  return ms === null ? "missing" : new Date(ms).toISOString();
}

export interface EnsureAnalyserBuildOptions {
  srcDir: string;
  distDir: string;
  rebuild: boolean;
  runBuild: () => void;
  log: (message: string) => void;
}

/**
 * Guard benchmark startup against recording results from a stale analyser dist.
 * Returns true when the dist is fresh (or was rebuilt successfully), false when
 * the caller should abort.
 */
export function ensureAnalyserBuild(
  options: EnsureAnalyserBuildOptions,
): boolean {
  const { srcDir, distDir, rebuild, runBuild, log } = options;

  let check = checkAnalyserBuild(srcDir, distDir);
  if (!check.stale) {
    log(
      `Analyser dist is fresh (newest src ${formatMtime(check.newestSrcMs)} <= newest dist ${formatMtime(check.newestDistMs)}).`,
    );
    return true;
  }

  log(
    `WARNING: @nexiq/analyser dist is stale: newest src ${formatMtime(check.newestSrcMs)} is newer than newest dist ${formatMtime(check.newestDistMs)}.`,
  );

  if (!rebuild) {
    log(
      "ABORTING: recorded results would not reflect the current analyser sources. Re-run with --rebuild to build @nexiq/analyser first.",
    );
    return false;
  }

  log("Rebuilding @nexiq/analyser (--rebuild)...");
  runBuild();

  check = checkAnalyserBuild(srcDir, distDir);
  if (check.stale) {
    log(
      `WARNING: @nexiq/analyser dist is still stale after rebuild: newest src ${formatMtime(check.newestSrcMs)} vs newest dist ${formatMtime(check.newestDistMs)}. ABORTING.`,
    );
    return false;
  }

  log(
    `Analyser dist is fresh after rebuild (newest src ${formatMtime(check.newestSrcMs)} <= newest dist ${formatMtime(check.newestDistMs)}).`,
  );
  return true;
}
