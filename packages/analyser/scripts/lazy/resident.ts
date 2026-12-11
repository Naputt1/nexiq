import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import minimist from "minimist";
import { analyzeProject, deepenFiles } from "../../src/index.ts";
import type { DeepenReuse } from "../../src/index.ts";
import { SqliteDB } from "../../src/db/sqlite.ts";
import { ComponentDB } from "../../src/db/componentDB.ts";
import { PackageJson } from "../../src/db/packageJson.ts";
import { TsConfigManager } from "../../src/tsconfig.ts";
import {
  getTsConfigAliases,
  getTsConfigBaseUrl,
  getViteAliases,
} from "../../src/vite.ts";
import { getViteConfig } from "../../src/analyzer/utils.ts";

/**
 * Cost of ONE deepen call on an already-warm package, against the cost of
 * loading the package per call.
 *
 *   A - resident:  load the package once (`reuse`), then every measured call
 *                  runs on the same live ComponentDB.
 *   B - per call:  a fresh load per call, which is what an SQLite-only
 *                  consumer (the MCP server) does today.
 *
 * Both variants run identical closure inputs against identical copies of the
 * index-tier package database, warmed once and then measured `--runs` times.
 *
 * Usage:
 *   pnpm --filter @nexiq/analyser exec tsx scripts/lazy/resident.ts \
 *     --root /Users/naputt/code/openchamber
 */

interface PackageRow {
  path: string;
  dbPath: string;
}

interface PackageContext {
  canonicalRoot: string;
  srcDir: string;
  dbPath: string;
  sqlite: SqliteDB;
  known: Set<string>;
  paths: string[];
  resolver: ComponentDB;
  imports: Map<string, string[]>;
}

interface Cell {
  label: string;
  canonical: string;
  row: PackageRow;
  fileKey: string;
  closure: string[];
}

interface RunSample {
  durationMs: number;
  analyzeMs: number;
  contextFiles: number;
  filesDeepened: number;
  filesFailed: number;
  phases: Record<string, number>;
}

interface VariantReport {
  variant: "resident" | "per-call";
  runs: RunSample[];
  totalMs: number;
  msPerFile: number;
  analyzeMs: number;
  phases: Record<string, number>;
}

const args = minimist(process.argv.slice(2));
const root = path.resolve(
  String(args.root ?? process.env.SCALE_ROOT ?? "/Users/naputt/code/openchamber"),
);
const threads = Number(args.threads ?? process.env.SCALE_THREADS ?? 4);
const runs = Math.max(2, Number(args.runs ?? 2));
const cacheDir = path.resolve(
  String(
    args.cache ??
      process.env.SCALE_CACHE ??
      path.join("/tmp/nexiq-lazy-deepen", `resident-${Date.now()}`),
  ),
);
const reuseCache = args.reuse === true || args.reuse === "true";
/** When set, measure only the exact-size closures given by --extra-sizes. */
const onlySizes = args["only-sizes"] === true || args["only-sizes"] === "true";
const extraSizes: number[] = (
  args["extra-sizes"] === undefined ? [] : String(args["extra-sizes"]).split(",")
)
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
/** Restrict the exact-size picks to one package (e.g. packages/ui). */
const exactPackage: string | undefined =
  args["exact-package"] === undefined
    ? undefined
    : String(args["exact-package"]).replace(/^\.?\//, "");
const context = "package" as const;

const SEEDS: { label: string; canonical: string }[] = [
  { label: "seed-i18n", canonical: "packages/ui/src/lib/i18n/index.ts" },
  {
    label: "seed-transcript",
    canonical:
      "packages/ui/src/components/chat/column/RetainedDesktopTranscript.tsx",
  },
  { label: "seed-linear", canonical: "packages/web/server/lib/linear/auth.ts" },
];

/** Closure sizes the report asks for; resolved against real closures. */
const FANOUT_TARGETS = [100, 537];

function readWorkspacePackages(workspaceDb: string): PackageRow[] {
  const db = new Database(workspaceDb, { readonly: true, fileMustExist: true });
  try {
    return (
      db
        .prepare("SELECT path, db_path FROM workspace_packages ORDER BY path")
        .all() as { path: string; db_path: string }[]
    ).map((row) => ({ path: row.path, dbPath: row.db_path }));
  } finally {
    db.close();
  }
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

function createContext(row: PackageRow): PackageContext | null {
  if (!fs.existsSync(row.dbPath)) return null;
  const srcDir = path.resolve(row.path);
  const sqlite = new SqliteDB(row.dbPath, { readonly: true });
  const paths = sqlite.getPackageFilePaths();
  const known = new Set(paths);
  const packageJson = new PackageJson(srcDir);
  const resolver = new ComponentDB({
    packageJson,
    viteAliases: {
      ...getViteAliases(getViteConfig(srcDir)),
      ...getTsConfigAliases(srcDir),
    },
    dir: srcDir,
    sqlite: undefined,
    tsConfigManager: new TsConfigManager(srcDir),
    tsConfigBaseUrl: getTsConfigBaseUrl(srcDir),
    knownFilePaths: known,
  });
  return {
    canonicalRoot: path.relative(root, srcDir) || ".",
    srcDir,
    dbPath: row.dbPath,
    sqlite,
    known,
    paths,
    resolver,
    imports: new Map(),
  };
}

function importSources(ctx: PackageContext, fileKey: string): string[] {
  const cached = ctx.imports.get(fileKey);
  if (cached) return cached;
  const data = ctx.sqlite.getLatestSuccessfulFileResult(fileKey);
  const sources = data
    ? [...new Set(Object.values(data.import).map((item) => item.source))]
    : [];
  ctx.imports.set(fileKey, sources);
  return sources;
}

function importClosure(
  ctx: PackageContext,
  start: string,
  maxDepth: number,
): string[] {
  const seen = new Set<string>([start]);
  let frontier = [start];
  for (let depth = 0; depth < maxDepth; depth++) {
    const next: string[] = [];
    for (const fileKey of frontier) {
      for (const source of importSources(ctx, fileKey)) {
        const resolved = ctx.resolver.getImportFileName(source, fileKey);
        if (!resolved) continue;
        const key = resolved.startsWith("/") ? resolved : `/${resolved}`;
        if (!ctx.known.has(key) || seen.has(key)) continue;
        seen.add(key);
        next.push(key);
      }
    }
    frontier = next;
  }
  return [...seen];
}

function toCanonical(pkgRelative: string, fileKey: string): string {
  const rel = fileKey.replace(/^\//, "");
  return pkgRelative === "." ? rel : `${pkgRelative}/${rel}`;
}

function copyDb(src: string, destDir: string): string {
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, path.basename(src));
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(src + suffix)) {
      fs.copyFileSync(src + suffix, dest + suffix);
    }
  }
  return dest;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function loadStats(): string {
  const loads = os.loadavg().map((value) => value.toFixed(2)).join(" / ");
  return `uptime=${(os.uptime() / 3600).toFixed(1)}h load(1/5/15)=${loads} cpus=${os.cpus().length}`;
}

function countRelations(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare("SELECT count(*) AS n FROM relations")
      .get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function summarize(
  variant: "resident" | "per-call",
  samples: RunSample[],
  closureSize: number,
): VariantReport {
  const totalMs = median(samples.map((sample) => sample.durationMs));
  const phaseTotals: Record<string, number> = {};
  for (const sample of samples) {
    for (const [name, ms] of Object.entries(sample.phases)) {
      phaseTotals[name] = (phaseTotals[name] ?? 0) + ms / samples.length;
    }
  }
  return {
    variant,
    runs: samples,
    totalMs,
    msPerFile: totalMs / Math.max(1, closureSize),
    analyzeMs: median(samples.map((sample) => sample.analyzeMs)),
    phases: phaseTotals,
  };
}

/**
 * Measure both variants of one cell on identical database copies. The two
 * variants are interleaved run by run so a drifting machine load hits both
 * equally; the first call of each variant is a discarded warm-up.
 */
async function runCell(
  cell: Cell,
  ctx: PackageContext,
  cellDir: string,
): Promise<{ resident: VariantReport; perCall: VariantReport }> {
  const residentDb = copyDb(ctx.dbPath, path.join(cellDir, "resident"));
  const perCallDb = copyDb(ctx.dbPath, path.join(cellDir, "per-call"));
  const reuse: DeepenReuse = {};
  const call = async (
    variant: "resident" | "per-call",
    dbPath: string,
    index: number,
  ): Promise<RunSample> => {
    const phases: Record<string, number> = {};
    const result = await deepenFiles({
      srcDir: ctx.srcDir,
      packageDbPath: dbPath,
      filePaths: cell.closure,
      context,
      reuse: variant === "resident" ? reuse : undefined,
      runId: `${cell.label}:${variant}:${index}:${Date.now().toString()}`,
      onPhase: (name, ms) => {
        phases[name] = (phases[name] ?? 0) + ms;
      },
    });
    return {
      durationMs: result.durationMs,
      analyzeMs: result.analyzeMs,
      contextFiles: result.contextFiles,
      filesDeepened: result.filesDeepened,
      filesFailed: result.filesFailed,
      phases,
    };
  };

  // Warm-up: the resident call loads the package, the per-call one warms the
  // closure. Both are discarded.
  await call("resident", residentDb, 0);
  await call("per-call", perCallDb, 0);

  const residentSamples: RunSample[] = [];
  const perCallSamples: RunSample[] = [];
  for (let i = 1; i <= runs; i++) {
    if (i % 2 === 1) {
      residentSamples.push(await call("resident", residentDb, i));
      perCallSamples.push(await call("per-call", perCallDb, i));
    } else {
      perCallSamples.push(await call("per-call", perCallDb, i));
      residentSamples.push(await call("resident", residentDb, i));
    }
  }
  reuse.resident?.sqlite.close();

  return {
    resident: summarize("resident", residentSamples, cell.closure.length),
    perCall: summarize("per-call", perCallSamples, cell.closure.length),
  };
}

function readFileBlobs(dbPath: string, keys: string[]): Map<string, string> {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const statement = db.prepare(
      "SELECT data_json FROM file_blobs WHERE path = ? ORDER BY rowid DESC LIMIT 1",
    );
    const blobs = new Map<string, string>();
    for (const key of keys) {
      const row = statement.get(key) as { data_json: string } | undefined;
      if (row) blobs.set(key, row.data_json);
    }
    return blobs;
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(root)) {
    throw new Error(`project root not found: ${root}`);
  }
  const before = loadStats();
  console.log(`[resident] before: ${before}`);

  if (!reuseCache) fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  const workspaceDb = path.join(cacheDir, "workspace.sqlite");
  const packageDbDir = path.join(cacheDir, "packages");

  const report: {
    root: string;
    cacheDir: string;
    index: { durationMs: number; cacheBytes: number };
    runsPerCell: number;
    warmupsPerCell: number;
    context: string;
    cells: {
      label: string;
      canonical: string;
      package: string;
      closureFiles: number;
      resident: VariantReport;
      perCall: VariantReport;
      gapMs: number;
      gapRatio: number;
      totalFiles: number;
      loadAtStart: string;
    }[];
    exactness: { comparedFiles: number; mismatchedBlobs: number; relationsMatch: boolean };
    environment: { before: string; after: string };
  } = {
    root,
    cacheDir,
    index: { durationMs: 0, cacheBytes: 0 },
    runsPerCell: runs,
    warmupsPerCell: 1,
    context,
    cells: [],
    exactness: { comparedFiles: 0, mismatchedBlobs: 0, relationsMatch: true },
    environment: { before, after: "" },
  };

  if (reuseCache && fs.existsSync(workspaceDb)) {
    console.log(`[resident] reusing index cache ${cacheDir}`);
  } else {
    console.log(`[resident] building index tier on ${root} -> ${cacheDir}`);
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
    report.index.durationMs = performance.now() - start;
    report.index.cacheBytes = directorySizeBytes(cacheDir);
    console.log(
      `[resident] index tier: ${report.index.durationMs.toFixed(0)} ms, ` +
        `${(report.index.cacheBytes / (1024 * 1024)).toFixed(1)} MB`,
    );
  }

  const rows = readWorkspacePackages(workspaceDb);
  const contexts = new Map<string, PackageContext>();
  const contextFor = (row: PackageRow): PackageContext => {
    const existing = contexts.get(row.dbPath);
    if (existing) return existing;
    const ctx = createContext(row);
    if (!ctx) throw new Error(`package database not found: ${row.dbPath}`);
    contexts.set(row.dbPath, ctx);
    return ctx;
  };

  const isTestFile = (canonical: string): boolean =>
    /(\.test\.|\.spec\.|\/__tests__\/|\/test-support\/)/.test(canonical);

  // Seed closures.
  const cells: Cell[] = [];
  if (!onlySizes) {
    for (const seed of SEEDS) {
      const row = rows.find((candidate) => {
        const rel = path.relative(root, path.resolve(candidate.path)) || ".";
        return seed.canonical.startsWith(`${rel}/`);
      });
      if (!row) {
        throw new Error(`seed file not found in workspace: ${seed.canonical}`);
      }
      const ctx = contextFor(row);
      const fileKey = `/${seed.canonical.slice(ctx.canonicalRoot.length + 1)}`;
      if (!ctx.known.has(fileKey)) {
        throw new Error(`seed not in package db ${row.path}: ${seed.canonical}`);
      }
      cells.push({
        label: seed.label,
        canonical: seed.canonical,
        row,
        fileKey,
        closure: importClosure(ctx, fileKey, 2),
      });
    }
  }

  // Depth-2 closure size of every file, used to pick real fan-out closures and
  // the exact-size cells.
  const candidates: {
    canonical: string;
    row: PackageRow;
    fileKey: string;
    size: number;
  }[] = [];
  for (const row of rows) {
    const ctx = contextFor(row);
    for (const fileKey of ctx.paths) {
      const canonical = toCanonical(ctx.canonicalRoot, fileKey);
      if (isTestFile(canonical)) continue;
      const size = importClosure(ctx, fileKey, 2).length;
      candidates.push({ canonical, row, fileKey, size });
    }
  }
  candidates.sort(
    (a, b) => a.size - b.size || a.canonical.localeCompare(b.canonical),
  );
  const maxSize = candidates.at(-1)?.size ?? 0;
  console.log(
    `[resident] scanned ${candidates.length} files; max depth-2 closure = ${maxSize}`,
  );

  const used = new Set<string>(cells.map((cell) => cell.canonical));
  if (!onlySizes) {
    for (const target of FANOUT_TARGETS) {
      const pick = candidates
        .filter((candidate) => !used.has(candidate.canonical))
        .reduce((best, candidate) =>
          Math.abs(candidate.size - target) < Math.abs(best.size - target) ||
          (Math.abs(candidate.size - target) === Math.abs(best.size - target) &&
            candidate.size > best.size)
            ? candidate
            : best,
        );
      used.add(pick.canonical);
      cells.push({
        label: `fanout-${target}`,
        canonical: pick.canonical,
        row: pick.row,
        fileKey: pick.fileKey,
        closure: importClosure(contextFor(pick.row), pick.fileKey, 2),
      });
    }
  }

  // Exact-size real closures (a size with no fan-out match gets the closest
  // file above it).
  for (const target of extraSizes) {
    const eligible = candidates.filter(
      (candidate) =>
        !used.has(candidate.canonical) &&
        /\.(?:[cm]?[jt]sx?)$/.test(candidate.canonical) &&
        (exactPackage === undefined ||
          path.relative(root, path.resolve(candidate.row.path)) === exactPackage),
    );
    const pick =
      eligible.find((candidate) => candidate.size === target) ??
      eligible.find((candidate) => candidate.size >= target);
    if (!pick) throw new Error(`no real closure of size ${target}`);
    used.add(pick.canonical);
    cells.push({
      label: `exact-${target}`,
      canonical: pick.canonical,
      row: pick.row,
      fileKey: pick.fileKey,
      closure: importClosure(contextFor(pick.row), pick.fileKey, 2),
    });
  }

  let relationsMatch = true;
  for (const cell of cells) {
    const ctx = contextFor(cell.row);
    const cellDir = path.join(cacheDir, "cells", cell.label);
    const loadAtStart = loadStats();
    console.log(
      `\n[resident] ${cell.label}: ${cell.canonical} closure=${cell.closure.length} ` +
        `package=${ctx.canonicalRoot} files=${ctx.paths.length} | ${loadAtStart}`,
    );
    const { resident, perCall } = await runCell(cell, ctx, cellDir);

    const perCallDb = path.join(cellDir, "per-call", path.basename(ctx.dbPath));
    const residentDb = path.join(cellDir, "resident", path.basename(ctx.dbPath));
    const perCallBlobs = readFileBlobs(perCallDb, cell.closure);
    const residentBlobs = readFileBlobs(residentDb, cell.closure);
    let mismatched = 0;
    for (const key of cell.closure) {
      if (perCallBlobs.get(key) !== residentBlobs.get(key)) mismatched++;
    }
    report.exactness.comparedFiles += cell.closure.length;
    report.exactness.mismatchedBlobs += mismatched;
    if (countRelations(perCallDb) !== countRelations(residentDb)) {
      relationsMatch = false;
    }

    const gapMs = perCall.totalMs - resident.totalMs;
    report.cells.push({
      label: cell.label,
      canonical: cell.canonical,
      package: ctx.canonicalRoot,
      closureFiles: cell.closure.length,
      resident,
      perCall,
      gapMs,
      gapRatio: resident.totalMs > 0 ? perCall.totalMs / resident.totalMs : 0,
      totalFiles: ctx.paths.length,
      loadAtStart,
    });
    console.log(
      `[resident]   A resident ${resident.totalMs.toFixed(1)} ms ` +
        `(${resident.msPerFile.toFixed(2)} ms/file) | ` +
        `B per-call ${perCall.totalMs.toFixed(1)} ms ` +
        `(${perCall.msPerFile.toFixed(2)} ms/file) | gap ${gapMs.toFixed(1)} ms ` +
        `(${gapRatioOf(perCall, resident).toFixed(2)}x) | blobs ${mismatched} mismatched`,
    );
  }

  report.exactness.relationsMatch = relationsMatch;
  report.environment.after = loadStats();
  console.log(`\n[resident] after: ${report.environment.after}`);

  const table = [
    "| closure size | variant A total | A ms/file | variant B total | B ms/file | B−A (saved) |",
    "|---:|---:|---:|---:|---:|---:|",
    ...report.cells.map(
      (cell) =>
        `| ${cell.closureFiles} | ${cell.resident.totalMs.toFixed(0)} ms | ` +
        `${cell.resident.msPerFile.toFixed(1)} | ${cell.perCall.totalMs.toFixed(0)} ms | ` +
        `${cell.perCall.msPerFile.toFixed(1)} | ${cell.gapMs.toFixed(0)} ms |`,
    ),
  ].join("\n");
  console.log(`\n${table}`);
  console.log("\n[resident] summary");
  console.log(JSON.stringify(report, null, 2));

  for (const ctx of contexts.values()) ctx.sqlite.close();
}

function gapRatioOf(perCall: VariantReport, resident: VariantReport): number {
  return resident.totalMs > 0 ? perCall.totalMs / resident.totalMs : 0;
}

await main();
