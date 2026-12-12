import fs from "node:fs";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import {
  deepenFiles,
  disposeDeepenResident,
  type DeepenReuse,
} from "@nexiq/analyser";
import { deepenSignalAborted, reportDeepenProgress } from "./deepenProgress.js";

/**
 * Files deepened per `deepenFiles` call. Chunking bounds how long a single
 * call can run without a progress ping or a chance to honour a cancel
 * request, at the cost of a handful of extra resident traversals.
 */
export const DEEPEN_CHUNK_SIZE = 50;

/**
 * One analysed package: the directory the analysis used as its srcDir (paths
 * in the package database are relative to it) and the database itself.
 */
export interface DeepenPackage {
  srcDir: string;
  packageDbPath: string;
  /** Workspace package name when known; used to resolve bare imports. */
  name?: string;
}

export interface DeepenOutcome {
  /** Files whose full analysis was written into their package database. */
  filesDeepened: number;
  /** Files the traversal could not read or parse. */
  filesFailed: number;
  /** Packages that actually ran a deepen pass. */
  packages: number;
  /**
   * True when the run stopped early (caller signal or `cancelActive`)
   * instead of attempting every planned file. Unattempted files are counted
   * in `filesFailed` so existing partial reasons stay accurate.
   */
  aborted?: boolean;
}

/**
 * One file to deepen, identified by the package database that holds it and
 * the path as stored in that database. Two packages can store the same
 * relative path, so the package is part of the identity.
 */
export interface DeepenTarget {
  packageDbPath: string;
  filePath: string;
}

/** Cumulative deepen activity of one `ProjectDeepener` (one open project). */
export interface DeepenStats {
  /** Files deepened since the deepener was created. */
  filesDeepened: number;
  /** `ensureDeepened`/`ensureAllDeepened` calls that ran a pass. */
  calls: number;
}

/**
 * Deepens files of a project that was analysed at the index tier, on demand.
 *
 * The package database is the source of truth the MCP tools read, so a file
 * whose rows hold only imports/exports/declarations answers questions about
 * its definitions but not about its props or the components it renders.
 * Deepening rewrites that one file's rows with the full analysis; the tools
 * then see complete data without a project-wide re-analysis.
 *
 * A package keeps its `ComponentDB` resident between calls (`DeepenReuse`), so
 * repeated queries pay the package load once. Calls are serialised: the
 * resident refuses overlapping traversals by design.
 */
export class ProjectDeepener {
  private readonly packages: readonly DeepenPackage[];
  private readonly residents = new Map<string, DeepenReuse>();
  private readonly fileToPackage = new Map<string, DeepenPackage>();
  private readonly deepenablePackages = new Set<string>();
  /**
   * Files already deepened, keyed by package database + path: two packages
   * can hold the same relative path (`/src/App.tsx`) and deepening one must
   * not mark the other's file as done.
   */
  private readonly deepened = new Set<string>();
  private readonly discoveredPackages = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;
  private statsFilesDeepened = 0;
  private statsCalls = 0;
  /** Persisted totals loaded from the sidecar; session counts add on top. */
  private baseFilesDeepened = 0;
  private baseCalls = 0;
  private readonly statsPath?: string;
  /**
   * The run currently inside `runGroups`, if any. Calls are serialised on
   * `chain`, so at most one run is active; `cancelActive` aborts it between
   * chunks.
   */
  private activeRun: {
    controller: AbortController;
    startedAt: number;
    filesTotal: number;
  } | null = null;

  constructor(
    packages: readonly DeepenPackage[],
    options: { statsPath?: string } = {},
  ) {
    this.packages = packages;
    this.statsPath = options.statsPath;
    if (this.statsPath) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(this.statsPath, "utf-8"),
        ) as Partial<DeepenStats>;
        if (typeof parsed.filesDeepened === "number" && Number.isFinite(parsed.filesDeepened) && parsed.filesDeepened >= 0) {
          this.baseFilesDeepened = parsed.filesDeepened;
        }
        if (typeof parsed.calls === "number" && Number.isFinite(parsed.calls) && parsed.calls >= 0) {
          this.baseCalls = parsed.calls;
        }
      } catch {
        // Missing or corrupt sidecar: start from zero, first persist rewrites it.
      }
    }
  }

  /**
   * Deepen `filePaths` (project paths as stored in the databases). Files that
   * are already full, unknown, or in a package that has no index rows are
   * skipped. Never throws for a single unreadable file: it is counted in
   * `filesFailed` so the caller can report a partial answer.
   */
  async ensureDeepened(filePaths: readonly string[]): Promise<DeepenOutcome> {
    const run = this.chain.then(() => this.runDeepen(filePaths));
    // Keep the chain alive after a failure; the caller still sees the error.
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Deepen every remaining index-tier file of every package. Graph-wide tools
   * (hierarchy, relations, change impact, …) need the resolved graph of the
   * whole project, which the index tier never built; answering them from
   * index rows would silently return missing edges. Grouping is per package
   * (not by path resolution) so two packages holding the same relative path
   * are both deepened.
   */
  async ensureAllDeepened(): Promise<DeepenOutcome> {
    const run = this.chain.then(() => this.runEnsureAll());
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Deepen `filePaths` in the one package identified by `packageDbPath`.
   * Unlike `ensureDeepened`, the caller already knows which package holds
   * each file (e.g. from the import index), so no path resolution is needed
   * and same-path files in different packages stay distinct.
   */
  async ensureDeepenedInPackage(
    packageDbPath: string,
    filePaths: readonly string[],
  ): Promise<DeepenOutcome> {
    const run = this.chain.then(() =>
      this.runDeepenInPackage(packageDbPath, filePaths),
    );
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The deepen run in flight right now, for `get_analysis_status`. */
  getActiveRun(): { startedAt: number; filesTotal: number } | null {
    if (!this.activeRun) return null;
    return {
      startedAt: this.activeRun.startedAt,
      filesTotal: this.activeRun.filesTotal,
    };
  }

  /**
   * Ask the in-flight run to stop between chunks. Files already deepened
   * stay deepened; the rest are reported through the run's outcome so the
   * tool that triggered it answers partial instead of hanging. Returns
   * false when nothing is running.
   */
  cancelActive(): boolean {
    if (!this.activeRun) return false;
    this.activeRun.controller.abort();
    return true;
  }

  /**
   * Cumulative deepen activity across sessions (the persisted sidecar plus
   * this session), for status surfaces and the tier decision.
   */
  getStats(): DeepenStats {
    return {
      filesDeepened: this.baseFilesDeepened + this.statsFilesDeepened,
      calls: this.baseCalls + this.statsCalls,
    };
  }

  /** Best-effort sidecar write; telemetry must never fail a deepen. */
  private persistStats(): void {
    if (!this.statsPath) return;
    try {
      fs.writeFileSync(
        this.statsPath,
        JSON.stringify(
          { ...this.getStats(), updatedAt: new Date().toISOString() },
          null,
          2,
        ),
      );
    } catch {
      // Read-only cache dir or a race with another writer: counters are
      // advisory, the deepened rows themselves are already persisted.
    }
  }

  /** Close every resident package database. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.persistStats();
    for (const resident of this.residents.values()) {
      try {
        disposeDeepenResident(resident);
      } catch {
        // A package that already failed to close must not block the rest.
      }
    }
    this.residents.clear();
    this.deepened.clear();
  }

  private async runDeepen(
    filePaths: readonly string[],
  ): Promise<DeepenOutcome> {
    if (this.disposed) {
      throw new Error("ProjectDeepener was disposed");
    }
    const outcome: DeepenOutcome = {
      filesDeepened: 0,
      filesFailed: 0,
      packages: 0,
    };
    const byPackage = new Map<DeepenPackage, string[]>();
    for (const filePath of filePaths) {
      const key = filePath.startsWith("/") ? filePath : `/${filePath}`;
      const target = this.resolvePackage(key);
      if (!target) continue;
      if (this.deepened.has(this.deepenedKey(target, key))) continue;
      const group = byPackage.get(target);
      if (group) {
        if (!group.includes(key)) group.push(key);
      } else byPackage.set(target, [key]);
    }

    await this.runGroups(byPackage, outcome);
    return outcome;
  }

  private async runEnsureAll(): Promise<DeepenOutcome> {
    if (this.disposed) {
      throw new Error("ProjectDeepener was disposed");
    }
    const outcome: DeepenOutcome = {
      filesDeepened: 0,
      filesFailed: 0,
      packages: 0,
    };
    const byPackage = new Map<DeepenPackage, string[]>();
    for (const pkg of this.packages) {
      this.discoveredPackages.add(pkg.packageDbPath);
      let db: SqliteDB | undefined;
      try {
        db = new SqliteDB(pkg.packageDbPath, { readonly: true });
        const tiers = db.getFileTiers();
        let hasIndex = false;
        for (const [filePath, tier] of tiers) {
          if (!this.fileToPackage.has(filePath)) {
            this.fileToPackage.set(filePath, pkg);
          }
          if (tier !== "index") continue;
          hasIndex = true;
          if (this.deepened.has(this.deepenedKey(pkg, filePath))) continue;
          const group = byPackage.get(pkg);
          if (group) group.push(filePath);
          else byPackage.set(pkg, [filePath]);
        }
        if (hasIndex) this.deepenablePackages.add(pkg.packageDbPath);
      } catch {
        // A missing or unreadable package database cannot be deepened; the
        // caller reports the answer as partial.
        continue;
      } finally {
        db?.close();
      }
    }

    await this.runGroups(byPackage, outcome);
    return outcome;
  }

  private async runDeepenInPackage(
    packageDbPath: string,
    filePaths: readonly string[],
  ): Promise<DeepenOutcome> {
    if (this.disposed) {
      throw new Error("ProjectDeepener was disposed");
    }
    const outcome: DeepenOutcome = {
      filesDeepened: 0,
      filesFailed: 0,
      packages: 0,
    };
    const pkg = this.packages.find(
      (candidate) => candidate.packageDbPath === packageDbPath,
    );
    if (!pkg) return outcome;

    if (!this.discoveredPackages.has(packageDbPath)) {
      this.discoveredPackages.add(packageDbPath);
      let db: SqliteDB | undefined;
      try {
        db = new SqliteDB(packageDbPath, { readonly: true });
        if (db.getAnalysisTierSummary().index > 0) {
          this.deepenablePackages.add(packageDbPath);
          for (const storedPath of db.getPackageFilePaths()) {
            if (!this.fileToPackage.has(storedPath)) {
              this.fileToPackage.set(storedPath, pkg);
            }
          }
        }
      } catch {
        // An unreadable package database cannot be deepened; the caller
        // reports the answer as partial.
        outcome.filesFailed = filePaths.length;
        return outcome;
      } finally {
        db?.close();
      }
    }
    // A package with no index rows holds only full files: nothing to do,
    // and that is not a failure.
    if (!this.deepenablePackages.has(packageDbPath)) return outcome;

    const files: string[] = [];
    for (const filePath of filePaths) {
      const key = filePath.startsWith("/") ? filePath : `/${filePath}`;
      if (this.deepened.has(this.deepenedKey(pkg, key))) continue;
      if (!files.includes(key)) files.push(key);
    }
    if (files.length === 0) return outcome;

    await this.runGroups(new Map([[pkg, files]]), outcome);
    return outcome;
  }

  private async runGroups(
    byPackage: Map<DeepenPackage, string[]>,
    outcome: DeepenOutcome,
  ): Promise<void> {
    let filesTotal = 0;
    for (const files of byPackage.values()) filesTotal += files.length;
    if (filesTotal === 0) return;

    const controller = new AbortController();
    this.activeRun = { controller, startedAt: Date.now(), filesTotal };
    let filesDone = 0;
    let stopped = false;
    try {
      for (const [target, files] of byPackage) {
        if (stopped) break;
        for (let i = 0; i < files.length; i += DEEPEN_CHUNK_SIZE) {
          if (controller.signal.aborted || deepenSignalAborted()) {
            stopped = true;
            outcome.aborted = true;
            // Everything not yet attempted counts as failed, so callers
            // report a partial answer rather than silently trusting the
            // still-index rows of the remaining files.
            outcome.filesFailed += filesTotal - filesDone;
            break;
          }
          const chunk = files.slice(i, i + DEEPEN_CHUNK_SIZE);
          const result = await deepenFiles({
            srcDir: target.srcDir,
            packageDbPath: target.packageDbPath,
            filePaths: chunk,
            context: "imports",
            reuse: this.residentFor(target),
          });
          if (i === 0) outcome.packages += 1;
          outcome.filesDeepened += result.filesDeepened;
          outcome.filesFailed += result.filesFailed;
          for (const file of chunk) {
            this.deepened.add(this.deepenedKey(target, file));
          }
          filesDone += chunk.length;
          reportDeepenProgress({
            filesDone,
            filesTotal,
            message: `Deepening index-tier files (${filesDone}/${filesTotal})`,
          });
        }
      }
      if (outcome.packages > 0) {
        this.statsCalls += 1;
        this.statsFilesDeepened += outcome.filesDeepened;
        this.persistStats();
      }
    } finally {
      this.activeRun = null;
    }
  }

  private deepenedKey(pkg: DeepenPackage, filePath: string): string {
    return `${pkg.packageDbPath}\n${filePath}`;
  }

  private residentFor(target: DeepenPackage): DeepenReuse {
    const existing = this.residents.get(target.packageDbPath);
    if (existing) return existing;
    const resident: DeepenReuse = {};
    this.residents.set(target.packageDbPath, resident);
    return resident;
  }

  /**
   * Which package holds `filePath`. The first lookup reads each package's file
   * list once and records whether the package has index rows at all; a
   * package whose files are all full is never deepened.
   */
  private resolvePackage(filePath: string): DeepenPackage | undefined {
    const known = this.fileToPackage.get(filePath);
    if (known) {
      return this.deepenablePackages.has(known.packageDbPath) ? known : undefined;
    }
    if (this.discoveredPackages.size === this.packages.length) return undefined;

    for (const pkg of this.packages) {
      if (this.discoveredPackages.has(pkg.packageDbPath)) continue;
      this.discoveredPackages.add(pkg.packageDbPath);
      let db: SqliteDB | undefined;
      try {
        db = new SqliteDB(pkg.packageDbPath, { readonly: true });
        const summary = db.getAnalysisTierSummary();
        if (summary.index > 0) this.deepenablePackages.add(pkg.packageDbPath);
        if (summary.index === 0) continue;
        for (const path of db.getPackageFilePaths()) {
          if (!this.fileToPackage.has(path)) this.fileToPackage.set(path, pkg);
        }
        const match = this.fileToPackage.get(filePath);
        if (match) {
          return this.deepenablePackages.has(pkg.packageDbPath)
            ? pkg
            : undefined;
        }
      } catch {
        // A missing or unreadable package database cannot be deepened.
        continue;
      } finally {
        db?.close();
      }
    }
    return undefined;
  }
}
