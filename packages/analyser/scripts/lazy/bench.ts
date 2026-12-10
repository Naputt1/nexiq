import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import minimist from "minimist";
import { analyzeProject, deepenFiles } from "../../src/index.ts";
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
 * Measurement prototype for the two-tier analyser:
 *
 *   1. build the index tier (NEXIQ_LAZY_INDEX=1) into a fresh cache,
 *   2. pick a hub file and two ordinary files, compute each depth-2 import
 *      closure, and deepen that closure,
 *   3. report ms per file, the projection for a median file and a hub, and
 *      the cache delta after deepening.
 *
 * Usage:
 *   pnpm --filter @nexiq/analyser exec tsx scripts/lazy/bench.ts \
 *     --root /Users/naputt/code/openchamber
 */

interface PackageRow {
  path: string;
  dbPath: string;
}

interface PackageContext {
  srcDir: string;
  dbPath: string;
  sqlite: SqliteDB;
  known: Set<string>;
  paths: string[];
  resolver: ComponentDB;
  imports: Map<string, string[]>;
}

interface SampleReport {
  role: "hub" | "ordinary" | "fanout";
  canonical: string;
  package: string;
  depth2ClosureSize: number;
  durationMs: number;
  analyzeMs: number;
  perFileMs: number;
  perFileAnalyzeMs: number;
  contextFiles: number;
  filesDeepened: number;
  filesFailed: number;
  cacheDeltaBytes: number;
  phases: Record<string, number>;
}

const args = minimist(process.argv.slice(2));
const root = path.resolve(
  String(args.root ?? process.env.SCALE_ROOT ?? "/Users/naputt/code/openchamber"),
);
const threads = Number(
  args.threads ?? process.env.SCALE_THREADS ?? 4,
);
const cacheDir = path.resolve(
  String(
    args.cache ??
      process.env.SCALE_CACHE ??
      path.join("/tmp/nexiq-lazy-deepen", `bench-${Date.now()}`),
  ),
);
const reuseCache = args.reuse === true || args.reuse === "true";
const hubPackage = String(args["hub-package"] ?? "packages/ui");
const hubFile = String(args["hub-file"] ?? "src/lib/i18n/index.ts");
/** Cap the closure-size scan; 0 scans every file. */
const scanStride = Number(args.stride ?? 3);
const context = String(args.context ?? "imports") as "package" | "imports";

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
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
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
    srcDir,
    dbPath: row.dbPath,
    sqlite,
    known,
    paths,
    resolver,
    imports: new Map(),
  };
}

/** Raw import sources of a file, from its persisted blob. */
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

/** Breadth-first import closure including the start file. */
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

async function main(): Promise<void> {
  if (!fs.existsSync(root)) {
    throw new Error(`project root not found: ${root}`);
  }
  if (!reuseCache) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const workspaceDb = path.join(cacheDir, "workspace.sqlite");
  const packageDbDir = path.join(cacheDir, "packages");

  const report: {
    root: string;
    cacheDir: string;
    reusedCache: boolean;
    index: { durationMs: number; cacheBytes: number };
    samples: SampleReport[];
    total: {
      durationMs: number;
      closureFiles: number;
      filesDeepened: number;
      perFileMs: number;
      perFileAnalyzeMs: number;
    };
    projection: {
      medianClosureDepth2: number;
      medianFile: { deepenMs: number; fullRunMs: number; ratio: number };
      hubClosureDepth2: number;
      hubFile: {
        deepenMs: number;
        fullRunMs: number;
        ratio: number;
        closure: number;
      };
      fanoutFile: {
        canonical: string;
        closure: number;
        deepenMs: number;
        fullRunMs: number;
        ratio: number;
      };
    };
  } = {
    root,
    cacheDir,
    reusedCache: reuseCache,
    index: { durationMs: 0, cacheBytes: 0 },
    samples: [],
    total: {
      durationMs: 0,
      closureFiles: 0,
      filesDeepened: 0,
      perFileMs: 0,
      perFileAnalyzeMs: 0,
    },
    projection: {
      medianClosureDepth2: 0,
      medianFile: { deepenMs: 0, fullRunMs: 0, ratio: 0 },
      hubClosureDepth2: 0,
      hubFile: { deepenMs: 0, fullRunMs: 0, ratio: 0, closure: 0 },
      fanoutFile: {
        canonical: "",
        closure: 0,
        deepenMs: 0,
        fullRunMs: 0,
        ratio: 0,
      },
    },
  };

  if (reuseCache && fs.existsSync(workspaceDb)) {
    console.log(`[bench] reusing index cache ${cacheDir}`);
  } else {
    console.log(`[bench] building index tier on ${root} -> ${cacheDir}`);
    const previousFlag = process.env.NEXIQ_LAZY_INDEX;
    process.env.NEXIQ_LAZY_INDEX = "1";
    const indexStart = performance.now();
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
    report.index.durationMs = performance.now() - indexStart;
    report.index.cacheBytes = directorySizeBytes(cacheDir);
    console.log(
      `[bench] index tier: ${report.index.durationMs.toFixed(0)} ms, ${(
        report.index.cacheBytes /
        (1024 * 1024)
      ).toFixed(1)} MB`,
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

  // Depth-2 closure sizes for a deterministic sample of the corpus, used to
  // pick "ordinary" files at the median and to project the median file's cost.
  const hubRow = rows.find((row) => row.path.endsWith(hubPackage));
  if (!hubRow) throw new Error(`hub package not found: ${hubPackage}`);
  const hubCtx = contextFor(hubRow);
  const hubKey = `/${hubFile.replace(/^\//, "")}`;
  if (!hubCtx.known.has(hubKey)) {
    throw new Error(`hub file not found in ${hubPackage}: ${hubFile}`);
  }

  const candidates: {
    canonical: string;
    row: PackageRow;
    fileKey: string;
    depth2: number;
  }[] = [];
  const isTestFile = (canonical: string): boolean =>
    /(\.test\.|\.spec\.|\/__tests__\/|\/test-support\/)/.test(canonical);
  for (const row of rows) {
    const ctx = contextFor(row);
    const stride = Math.max(1, scanStride);
    for (let i = 0; i < ctx.paths.length; i += stride) {
      const fileKey = ctx.paths[i]!;
      if (row.dbPath === hubRow.dbPath && fileKey === hubKey) continue;
      const canonical = toCanonical(
        path.relative(root, row.path) || ".",
        fileKey,
      );
      if (isTestFile(canonical)) continue;
      const depth2 = importClosure(ctx, fileKey, 2).length;
      candidates.push({
        canonical,
        row,
        fileKey,
        depth2,
      });
    }
  }
  candidates.sort((a, b) => a.depth2 - b.depth2 || a.canonical.localeCompare(b.canonical));
  const median = candidates.length
    ? candidates[Math.floor(candidates.length / 2)]!.depth2
    : 0;
  report.projection.medianClosureDepth2 = median;
  const fanout = candidates.reduce(
    (best, candidate) => (candidate.depth2 > best.depth2 ? candidate : best),
    candidates[0]!,
  );

  // Two ordinary files nearest the sampled median, in different packages when
  // possible, with the hub's package kept for the hub sample.
  const ordinary: typeof candidates = [];
  const usedPackages = new Set<string>();
  const sortedByCloseness = [...candidates].sort(
    (a, b) => Math.abs(a.depth2 - median) - Math.abs(b.depth2 - median),
  );
  for (const candidate of sortedByCloseness) {
    if (usedPackages.has(candidate.row.dbPath)) continue;
    ordinary.push(candidate);
    usedPackages.add(candidate.row.dbPath);
    if (ordinary.length === 2) break;
  }

  const samples: {
    role: "hub" | "ordinary" | "fanout";
    row: PackageRow;
    fileKey: string;
    canonical: string;
  }[] = [
    {
      role: "hub",
      row: hubRow,
      fileKey: hubKey,
      canonical: toCanonical(path.relative(root, hubRow.path) || ".", hubKey),
    },
    ...ordinary.map((candidate) => ({
      role: "ordinary" as const,
      row: candidate.row,
      fileKey: candidate.fileKey,
      canonical: candidate.canonical,
    })),
    {
      role: "fanout",
      row: fanout.row,
      fileKey: fanout.fileKey,
      canonical: fanout.canonical,
    },
  ];

  for (const sample of samples) {
    const ctx = contextFor(sample.row);
    const closure = importClosure(ctx, sample.fileKey, 2);
    const before = directorySizeBytes(cacheDir);
    const phases: Record<string, number> = {};
    const result = await deepenFiles({
      srcDir: ctx.srcDir,
      packageDbPath: ctx.dbPath,
      filePaths: closure,
      context,
      runId: `bench:${sample.role}:${Date.now().toString()}`,
      onPhase: (name, ms) => {
        phases[name] = (phases[name] ?? 0) + ms;
      },
    });
    const after = directorySizeBytes(cacheDir);
    const reportEntry: SampleReport = {
      role: sample.role,
      canonical: sample.canonical,
      package: sample.row.path,
      depth2ClosureSize: closure.length,
      durationMs: result.durationMs,
      analyzeMs: result.analyzeMs,
      perFileMs: result.durationMs / Math.max(1, closure.length),
      perFileAnalyzeMs: result.analyzeMs / Math.max(1, closure.length),
      contextFiles: result.contextFiles,
      filesDeepened: result.filesDeepened,
      filesFailed: result.filesFailed,
      cacheDeltaBytes: after - before,
      phases,
    };
    report.samples.push(reportEntry);
    report.total.durationMs += result.durationMs;
    report.total.closureFiles += closure.length;
    report.total.filesDeepened += result.filesDeepened;
    console.log(
      `[bench] ${sample.role} ${sample.canonical}: closure=${closure.length} ` +
        `ms=${result.durationMs.toFixed(1)} ms/file=${reportEntry.perFileMs.toFixed(1)} ` +
        `(traverse-only ${reportEntry.perFileAnalyzeMs.toFixed(1)}) ` +
        `cache delta=${(reportEntry.cacheDeltaBytes / 1024).toFixed(0)} KB`,
    );
  }

  report.total.perFileMs =
    report.total.durationMs / Math.max(1, report.total.closureFiles);
  report.total.perFileAnalyzeMs =
    report.samples.reduce((sum, sample) => sum + sample.analyzeMs, 0) /
    Math.max(1, report.total.closureFiles);

  const hubSample = report.samples.find((sample) => sample.role === "hub");
  const fanoutSample = report.samples.find(
    (sample) => sample.role === "fanout",
  );
  const ordinarySamples = report.samples.filter(
    (sample) => sample.role === "ordinary",
  );
  const ordinaryPerFile =
    ordinarySamples.length > 0
      ? ordinarySamples.reduce((sum, sample) => sum + sample.perFileMs, 0) /
        ordinarySamples.length
      : 0;
  // Known full-run baseline from the index-tier PR: 59.7 s for 8,586 files.
  const fullRunPerFileMs = Number(args["full-run-ms"] ?? 59_700) / 8_586;
  report.projection.medianFile = {
    deepenMs: ordinaryPerFile,
    fullRunMs: fullRunPerFileMs,
    ratio: ordinaryPerFile / fullRunPerFileMs,
  };
  report.projection.hubFile = {
    deepenMs: hubSample?.perFileMs ?? 0,
    fullRunMs: fullRunPerFileMs,
    ratio: (hubSample?.perFileMs ?? 0) / fullRunPerFileMs,
    closure: hubSample?.depth2ClosureSize ?? 0,
  };
  report.projection.fanoutFile = {
    canonical: fanoutSample?.canonical ?? "",
    closure: fanoutSample?.depth2ClosureSize ?? 0,
    deepenMs: fanoutSample?.perFileMs ?? 0,
    fullRunMs: fullRunPerFileMs,
    ratio: (fanoutSample?.perFileMs ?? 0) / fullRunPerFileMs,
  };

  console.log("\n[bench] summary");
  console.log(JSON.stringify(report, null, 2));
  console.log(
    `[bench] median closure (depth 2, sampled) = ${median}; ` +
      `ordinary deepen ≈ ${ordinaryPerFile.toFixed(1)} ms/file vs full-run ` +
      `${fullRunPerFileMs.toFixed(2)} ms/file; ` +
      `fan-out hub closure ${fanoutSample?.depth2ClosureSize ?? 0} → ` +
      `${(fanoutSample?.perFileMs ?? 0).toFixed(1)} ms/file`,
  );

  for (const ctx of contexts.values()) ctx.sqlite.close();
}

await main();
