import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import {
  deepenFiles,
  disposeDeepenResident,
  type DeepenReuse,
} from "@nexiq/analyser";

/**
 * One analysed package: the directory the analysis used as its srcDir (paths
 * in the package database are relative to it) and the database itself.
 */
export interface DeepenPackage {
  srcDir: string;
  packageDbPath: string;
}

export interface DeepenOutcome {
  /** Files whose full analysis was written into their package database. */
  filesDeepened: number;
  /** Files the traversal could not read or parse. */
  filesFailed: number;
  /** Packages that actually ran a deepen pass. */
  packages: number;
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
  private readonly deepened = new Set<string>();
  private readonly discoveredPackages = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(packages: readonly DeepenPackage[]) {
    this.packages = packages;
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

  /** Close every resident package database. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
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
      if (this.deepened.has(key)) continue;
      const target = this.resolvePackage(key);
      if (!target) continue;
      const group = byPackage.get(target);
      if (group) group.push(key);
      else byPackage.set(target, [key]);
    }

    for (const [target, files] of byPackage) {
      const result = await deepenFiles({
        srcDir: target.srcDir,
        packageDbPath: target.packageDbPath,
        filePaths: files,
        context: "imports",
        reuse: this.residentFor(target),
      });
      outcome.packages += 1;
      outcome.filesDeepened += result.filesDeepened;
      outcome.filesFailed += result.filesFailed;
      for (const file of files) this.deepened.add(file);
    }
    return outcome;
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
