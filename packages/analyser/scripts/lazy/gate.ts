import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import minimist from "minimist";
import { analyzeProject, deepenFiles } from "../../src/index.ts";
import { SqliteDB } from "../../src/db/sqlite.ts";
import { discoverFiles } from "../../src/analyzer/utils.ts";
import { runDump } from "../golden/dump.ts";
import { diffDumps } from "../golden/diff.ts";

/**
 * Exactness gate for the two-tier analyser:
 *
 *   1. build a plain (flag off) full reference dump,
 *   2. build the index tier (NEXIQ_LAZY_INDEX=1) into a separate cache,
 *   3. deepen every file in every package database,
 *   4. dump the deepened databases through the normal golden dump path
 *      (a warm run must skip every package; that is asserted),
 *   5. golden-diff the two dumps: zero differing files, zero pointers.
 *
 * Usage:
 *   pnpm --filter @nexiq/analyser exec tsx scripts/lazy/gate.ts \
 *     --root /Users/naputt/code/openchamber \
 *     --ref-out /tmp/nexiq-lazy-deepen/ref-dump \
 *     --candidate-out /tmp/nexiq-lazy-deepen/deep-dump \
 *     --cache /tmp/nexiq-lazy-deepen/gate-cache
 */

interface PackageRow {
  path: string;
  dbPath: string;
}

interface PackageDeepenReport {
  package: string;
  filesTotal: number;
  contextFiles: number;
  filesDeepened: number;
  filesFailed: number;
  durationMs: number;
  analyzeMs: number;
  perFileMs: number;
  phases: Record<string, number>;
}

const args = minimist(process.argv.slice(2));
const root = path.resolve(
  String(args.root ?? process.env.SCALE_ROOT ?? "/Users/naputt/code/openchamber"),
);
const threads = Number(args.threads ?? process.env.SCALE_THREADS ?? 4);
const baseDir = path.resolve(
  String(args.base ?? path.join("/tmp/nexiq-lazy-deepen", `gate-${Date.now()}`)),
);
const cacheDir = path.resolve(String(args.cache ?? path.join(baseDir, "cache")));
const refOut = path.resolve(String(args["ref-out"] ?? path.join(baseDir, "ref")));
const candidateOut = path.resolve(
  String(args["candidate-out"] ?? path.join(baseDir, "deepened")),
);
const reuseCache = args["reuse-cache"] === true || args["reuse-cache"] === "true";
const reuseReference =
  args["reuse-reference"] === true || args["reuse-reference"] === "true";
const onlyDiff = args["only-diff"] === true || args["only-diff"] === "true";
const context = String(args.context ?? "package") as "package" | "imports";
const partialFiles: string[] = (
  args.files === undefined
    ? []
    : Array.isArray(args.files)
      ? args.files
      : String(args.files).split(",")
).map((value: string) => value.trim()).filter(Boolean);

function readWorkspacePackages(workspaceDb: string): PackageRow[] | null {
  if (!fs.existsSync(workspaceDb)) return null;
  const db = new Database(workspaceDb, { readonly: true, fileMustExist: true });
  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_packages'",
      )
      .get() as { name: string } | undefined;
    if (!table) return null;
    return (
      db
        .prepare("SELECT path, db_path FROM workspace_packages ORDER BY path")
        .all() as { path: string; db_path: string }[]
    ).map((row) => ({ path: row.path, dbPath: row.db_path }));
  } finally {
    db.close();
  }
}

function packageSources(workspaceDb: string): PackageRow[] {
  const packages = readWorkspacePackages(workspaceDb);
  if (packages && packages.length > 0) return packages;
  return [{ path: root, dbPath: workspaceDb }];
}

function fileKey(filePath: string): string {
  return `/${filePath.replaceAll("\\", "/").replace(/^\.?\//, "")}`;
}

/**
 * Content fingerprint of the persisted per-file payloads. The candidate dump
 * must be a pure replay: a warm monorepo run skips every package DB entirely,
 * while a warm single-package run may still touch run bookkeeping, so mtime is
 * not a reliable signal. Blob count and byte total are.
 */
function snapshotDbStats(paths: string[]): Map<string, string> {
  const stats = new Map<string, string>();
  for (const dbPath of paths) {
    try {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const row = db
          .prepare(
            "SELECT count(*) AS n, coalesce(sum(length(data_json)), 0) AS bytes FROM file_blobs",
          )
          .get() as { n: number; bytes: number };
        stats.set(dbPath, `${row.n}:${row.bytes}`);
      } finally {
        db.close();
      }
    } catch {
      stats.set(dbPath, "missing");
    }
  }
  return stats;
}

function directorySizeBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    }
  }
  return total;
}

async function main(): Promise<void> {
  if (!fs.existsSync(root)) throw new Error(`project root not found: ${root}`);
  const referenceCache = path.join(refOut + ".cache");
  const timings: Record<string, number | string> = {};

  // 1. Reference: plain full run, flag off.
  if (reuseReference && fs.existsSync(path.join(refOut, "manifest.json"))) {
    console.log(`[gate] reusing reference dump ${refOut}`);
  } else {
    const previousFlag = process.env.NEXIQ_LAZY_INDEX;
    delete process.env.NEXIQ_LAZY_INDEX;
    console.log(`[gate] reference full run -> ${refOut}`);
    const start = performance.now();
    try {
      await runDump({
        root,
        out: refOut,
        persistDir: referenceCache,
        threads,
        output: "sqlite",
        reuseCache: false,
      });
    } finally {
      if (previousFlag !== undefined) {
        process.env.NEXIQ_LAZY_INDEX = previousFlag;
      }
    }
    timings.referenceDumpMs = performance.now() - start;
    console.log(
      `[gate] reference: ${(timings.referenceDumpMs / 1000).toFixed(1)} s`,
    );
  }

  const workspaceDb = path.join(cacheDir, "workspace.sqlite");
  const packageDbDir = path.join(cacheDir, "packages");
  const deepenReports: PackageDeepenReport[] = [];
  let deepenMs = 0;
  let deepenAnalyzeMs = 0;
  let filesDeepened = 0;
  let filesFailed = 0;

  if (onlyDiff) {
    console.log("[gate] --only-diff: skipping index build and deepening");
  } else {
    if (!reuseCache || !fs.existsSync(workspaceDb)) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      console.log(`[gate] index tier -> ${cacheDir}`);
      const previousFlag = process.env.NEXIQ_LAZY_INDEX;
      process.env.NEXIQ_LAZY_INDEX = "1";
      const start = performance.now();
      try {
        await analyzeProject(root, {
          persist: true,
          graphOutput: "sqlite",
          sqlitePath: workspaceDb,
          centralSqlitePath: workspaceDb,
          packageDbDir,
          fileWorkerThreads: threads,
          packageConcurrency: 1,
        });
      } finally {
        if (previousFlag === undefined) delete process.env.NEXIQ_LAZY_INDEX;
        else process.env.NEXIQ_LAZY_INDEX = previousFlag;
      }
      timings.indexMs = performance.now() - start;
      timings.indexCacheBytes = directorySizeBytes(cacheDir);
      console.log(
        `[gate] index: ${(timings.indexMs / 1000).toFixed(1)} s, ` +
          `${(Number(timings.indexCacheBytes) / (1024 * 1024)).toFixed(1)} MB`,
      );
    } else {
      console.log(`[gate] reusing index cache ${cacheDir}`);
    }

    // 2. Deepen every file of every package (or only --files, for a scoped
    //    exactness check of the closure-scoped context).
    const sources = packageSources(workspaceDb);
    const beforeDeepenBytes = directorySizeBytes(cacheDir);
    const requested = new Set(partialFiles);
    const foundRequested = new Set<string>();
    for (const source of sources) {
      const sqlite = new SqliteDB(source.dbPath, { readonly: true });
      let known: Set<string>;
      try {
        known = new Set(sqlite.getPackageFilePaths());
      } finally {
        sqlite.close();
      }
      const pkgRel = path.relative(root, source.path);
      const canonicalOf = (key: string): string =>
        (pkgRel ? `${pkgRel}/` : "") + key.replace(/^\//, "");
      let targets: string[];
      if (requested.size > 0) {
        targets = [];
        for (const key of known) {
          const canonical = canonicalOf(key);
          if (!requested.has(canonical)) continue;
          foundRequested.add(canonical);
          targets.push(key);
        }
        if (targets.length === 0) continue;
      } else {
        const discovered = discoverFiles(path.resolve(source.path)).files.map(
          fileKey,
        );
        targets = discovered.filter((key) => known.has(key));
        const discoveredSet = new Set(targets);
        const leftovers = [...known].filter((key) => !discoveredSet.has(key));
        if (leftovers.length > 0) {
          // A DB file that discovery no longer sees would be silently skipped,
          // which would make the gate lie. Keep it in the deepen set and report.
          console.warn(
            `[gate] ${source.path}: ${leftovers.length} db file(s) not rediscovered; deepening them anyway`,
          );
          targets.push(...leftovers);
        }
      }
      const phases: Record<string, number> = {};
      const result = await deepenFiles({
        srcDir: path.resolve(source.path),
        packageDbPath: source.dbPath,
        filePaths: targets,
        context,
        runId: `gate:${path.basename(source.path)}:${Date.now().toString()}`,
        onPhase: (name, ms) => {
          phases[name] = (phases[name] ?? 0) + ms;
        },
      });
      deepenMs += result.durationMs;
      deepenAnalyzeMs += result.analyzeMs;
      filesDeepened += result.filesDeepened;
      filesFailed += result.filesFailed;
      deepenReports.push({
        package: path.relative(root, source.path) || ".",
        filesTotal: result.filesTotal,
        contextFiles: result.contextFiles,
        filesDeepened: result.filesDeepened,
        filesFailed: result.filesFailed,
        durationMs: result.durationMs,
        analyzeMs: result.analyzeMs,
        perFileMs: result.durationMs / Math.max(1, result.filesDeepened),
        phases,
      });
      console.log(
        `[gate] deepen ${path.relative(root, source.path) || "."}: ` +
          `${result.filesDeepened}/${result.filesTotal} files, ` +
          `context=${result.contextFiles}, in ${result.durationMs.toFixed(0)} ms ` +
          `(${(result.durationMs / Math.max(1, result.filesDeepened)).toFixed(1)} ms/file, ` +
          `traverse-only ${(result.analyzeMs / Math.max(1, result.filesDeepened)).toFixed(1)}, ` +
          `phases ${JSON.stringify(
            Object.fromEntries(
              Object.entries(phases).map(([key, value]) => [key, Math.round(value)]),
            ),
          )})`,
      );
    }
    if (requested.size > 0) {
      const missing = [...requested].filter((path) => !foundRequested.has(path));
      if (missing.length > 0) {
        throw new Error(`--files not found in any package db: ${missing.join(", ")}`);
      }
    }
    timings.deepenMs = deepenMs;
    timings.deepenAnalyzeMs = deepenAnalyzeMs;
    timings.filesDeepened = filesDeepened;
    timings.filesFailed = filesFailed;
    timings.cacheDeltaBytes = directorySizeBytes(cacheDir) - beforeDeepenBytes;
    console.log(
      `[gate] deepened ${filesDeepened} files in ${(deepenMs / 1000).toFixed(1)} s ` +
        `(${(deepenMs / Math.max(1, filesDeepened)).toFixed(1)} ms/file, ` +
        `traverse-only ${(deepenAnalyzeMs / Math.max(1, filesDeepened)).toFixed(1)})`,
    );
  }

  // 3. Candidate dump: must be a pure warm replay; any package DB write means
  //    the analyser re-analysed instead of reading the deepened rows.
  const sources = packageSources(workspaceDb);
  const beforeDump = snapshotDbStats(sources.map((source) => source.dbPath));
  console.log(`[gate] candidate dump (warm) -> ${candidateOut}`);
  const start = performance.now();
  await runDump({
    root,
    out: candidateOut,
    persistDir: cacheDir,
    threads,
    output: "sqlite",
    reuseCache: true,
  });
  timings.candidateDumpMs = performance.now() - start;
  const rewritten: string[] = [];
  for (const source of sources) {
    const before = beforeDump.get(source.dbPath);
    const after = snapshotDbStats([source.dbPath]).get(source.dbPath);
    if (before !== after) rewritten.push(source.path);
  }
  if (rewritten.length > 0) {
    console.error(
      `[gate] WARNING: warm dump rewrote file payloads in ${rewritten.length} ` +
        `package database(s): ${rewritten.slice(0, 5).join(", ")}. ` +
        `The gate result is not a pure replay.`,
    );
    process.exitCode = 2;
  }

  // 4. Diff.
  console.log(`[gate] diff ${refOut} vs ${candidateOut}`);
  const diff = diffDumps(
    refOut,
    candidateOut,
    partialFiles.length > 0 ? { only: partialFiles } : {},
  );
  const summary = diff.summary;
  const pointers = Object.values(summary.byCategory).reduce(
    (sum, value) => sum + value,
    0,
  );
  console.log(
    `[gate] files compared=${summary.filesCompared} differing=${summary.filesDiffering} ` +
      `missing=${summary.missing} extra=${summary.extra} pointers=${pointers}`,
  );
  console.log(JSON.stringify({ timings, deepen: deepenReports, diff: summary }, null, 2));
  if (summary.filesDiffering > 0 || summary.missing > 0 || summary.extra > 0) {
    process.exitCode = 1;
  } else if (process.exitCode !== 2) {
    console.log("[gate] PASS: deepened output is identical to the full run");
  }
}

await main();
