import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import {
  SqliteDB as BaseSqliteDB,
  decodeBlobPayload,
  encodeBlobPayload,
} from "@nexiq/shared/db";

/**
 * Number of most-recent runs retained in the cache DBs. Run-scoped rows from
 * older runs are pruned when a new run begins so caches do not grow by a full
 * set of rows on every analysis.
 */
const KEEP_RUNS = 2;

function safeJsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export class WorkspaceSqliteDB extends BaseSqliteDB {
  /** Cached prepared statements — see initStatements. */
  private finishRunStmt!: Database.Statement;
  private getLatestCompletedRunStmt!: Database.Statement;
  private getArtifactMetasStmt!: Database.Statement;
  private getArtifactStmt!: Database.Statement;
  private upsertArtifactStmt!: Database.Statement;
  private selectWorkspacePackageStmt!: Database.Statement;
  private updateWorkspacePackageStmt!: Database.Statement;
  private insertWorkspacePackageStmt!: Database.Statement;
  private insertPackageDependencyStmt!: Database.Statement;
  private clearPackageDependenciesStmt!: Database.Statement;
  private insertPackageRunSummaryStmt!: Database.Statement;
  private updatePackageRunSummaryStatusStmt!: Database.Statement;
  private insertPackageExportStmt!: Database.Statement;
  private insertDeferredExternalImportStmt!: Database.Statement;
  private insertPackageRelationStmt!: Database.Statement;
  private insertCrossPackageResolveErrorStmt!: Database.Statement;

  constructor(dbPath: string, options: { readonly?: boolean } = {}) {
    if (!options.readonly) {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    let db: Database.Database;
    try {
      db = new Database(dbPath, options);
      // Try a simple pragma to verify the database is valid
      db.pragma("user_version");
    } catch (e: unknown) {
      if (options.readonly) {
        throw e;
      }
      console.warn(
        `Failed to open or verify Workspace SQLite database at ${dbPath}, deleting and recreating:`,
        e instanceof Error ? e.message : "Unknown error",
      );
      try {
        if (fs.existsSync(dbPath)) {
          fs.unlinkSync(dbPath);
          // Also delete -shm and -wal if they exist
          if (fs.existsSync(`${dbPath}-shm`)) fs.unlinkSync(`${dbPath}-shm`);
          if (fs.existsSync(`${dbPath}-wal`)) fs.unlinkSync(`${dbPath}-wal`);
        }
      } catch (unlinkError) {
        console.error(
          `Failed to delete corrupted workspace database at ${dbPath}:`,
          unlinkError instanceof Error ? unlinkError.message : "Unknown error",
        );
      }
      db = new Database(dbPath, options);
    }

    super(db, options);
    this.initSchema();
    this.initStatements();
  }

  /**
   * Compiles every statement once. The hot write paths (deferred imports,
   * exports, relations, errors) run thousands of times per analysis and
   * `db.prepare` compiles from scratch on each call otherwise.
   */
  private initStatements() {
    this.finishRunStmt = this.db.prepare(
      "UPDATE workspace_runs SET status = ?, finished_at = ? WHERE id = ?",
    );
    this.getLatestCompletedRunStmt = this.db.prepare(
      "SELECT id FROM workspace_runs WHERE status IN ('completed', 'completed_with_errors') ORDER BY started_at DESC, rowid DESC LIMIT 1",
    );
    this.getArtifactMetasStmt = this.db.prepare(
      "SELECT package_id, digest, deps_json FROM package_run_artifacts WHERE workspace_run_id = ?",
    );
    this.getArtifactStmt = this.db.prepare(
      "SELECT digest, deps_json, payload_json FROM package_run_artifacts WHERE workspace_run_id = ? AND package_id = ?",
    );
    this.upsertArtifactStmt = this.db.prepare(
      `INSERT OR REPLACE INTO package_run_artifacts
       (id, workspace_run_id, package_id, digest, deps_json, payload_json)
       VALUES (@id, @workspace_run_id, @package_id, @digest, @deps_json, @payload_json)`,
    );
    this.selectWorkspacePackageStmt = this.db.prepare(
      "SELECT package_id FROM workspace_packages WHERE package_id = ?",
    );
    this.updateWorkspacePackageStmt = this.db.prepare(
      "UPDATE workspace_packages SET name = ?, version = ?, path = ?, db_path = ? WHERE package_id = ?",
    );
    this.insertWorkspacePackageStmt = this.db.prepare(
      "INSERT INTO workspace_packages (package_id, name, version, path, db_path) VALUES (?, ?, ?, ?, ?)",
    );
    this.insertPackageDependencyStmt = this.db.prepare(
      `INSERT INTO workspace_package_dependencies (package_id, dependency_name, dependency_version, is_dev)
       VALUES (@package_id, @dependency_name, @dependency_version, @is_dev)`,
    );
    this.clearPackageDependenciesStmt = this.db.prepare(
      "DELETE FROM workspace_package_dependencies WHERE package_id = ?",
    );
    this.insertPackageRunSummaryStmt = this.db.prepare(
      "INSERT OR REPLACE INTO package_run_summaries (id, workspace_run_id, package_id, analysis_run_id, status, files_total, files_succeeded, files_failed, resolve_errors) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.updatePackageRunSummaryStatusStmt = this.db.prepare(
      "UPDATE package_run_summaries SET status = ? WHERE id = ?",
    );
    this.insertPackageExportStmt = this.db.prepare(
      "INSERT OR REPLACE INTO package_export_index (id, run_id, package_id, package_name, file_path, export_name, export_type, export_kind, export_id, is_default) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.insertDeferredExternalImportStmt = this.db.prepare(
      "INSERT OR REPLACE INTO deferred_external_imports (id, run_id, package_id, package_name, file_path, source_module, source_package_name, source_subpath, local_name, imported_name, import_type, import_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.insertPackageRelationStmt = this.db.prepare(
      "INSERT OR REPLACE INTO package_relations (from_package_id, to_package_id, relation_kind, source_file_path, target_file_path, source_symbol, target_symbol, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.insertCrossPackageResolveErrorStmt = this.db.prepare(
      "INSERT INTO cross_package_resolve_errors (id, run_id, from_package_id, file_path, source_name, source_module, relation_kind, message, loc_line, loc_column, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
  }

  private initSchema() {
    const versionRow = this.db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    const currentVersion = versionRow.user_version;
    // v7: payload_json stored gzip-compressed (BLOB). Workspace DBs are
    // rebuildable caches like package DBs: drop and re-derive once.
    const targetVersion = 7;

    if (currentVersion < targetVersion) {
      this.db.exec(`
        DROP TABLE IF EXISTS package_run_artifacts;
        DROP TABLE IF EXISTS workspace_package_dependencies;
        DROP TABLE IF EXISTS package_dependencies;
        DROP TABLE IF EXISTS cross_package_resolve_errors;
        DROP TABLE IF EXISTS package_relations;
        DROP TABLE IF EXISTS deferred_external_imports;
        DROP TABLE IF EXISTS package_export_index;
        DROP TABLE IF EXISTS package_run_summaries;
        DROP TABLE IF EXISTS workspace_runs;
        DROP TABLE IF EXISTS workspace_packages;
        PRAGMA user_version = ${targetVersion};
      `);
      // All tables dropped: lock in INCREMENTAL auto-vacuum on the empty
      // file so freed pages return instead of becoming freelist.
      this.db.pragma("auto_vacuum = INCREMENTAL");
      this.db.exec("VACUUM;");
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_packages (
        package_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT,
        path TEXT NOT NULL,
        db_path TEXT NOT NULL
      );
      
      CREATE TABLE IF NOT EXISTS workspace_package_dependencies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        package_id TEXT NOT NULL,
        dependency_name TEXT NOT NULL,
        dependency_version TEXT NOT NULL,
        is_dev BOOLEAN DEFAULT 0,
        FOREIGN KEY (package_id) REFERENCES workspace_packages (package_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS workspace_runs (
        id TEXT PRIMARY KEY,
        root_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS package_run_summaries (
        id TEXT PRIMARY KEY,
        workspace_run_id TEXT NOT NULL,
        package_id TEXT NOT NULL,
        analysis_run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        files_total INTEGER NOT NULL,
        files_succeeded INTEGER NOT NULL,
        files_failed INTEGER NOT NULL,
        resolve_errors INTEGER NOT NULL,
        FOREIGN KEY (workspace_run_id) REFERENCES workspace_runs (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS package_export_index (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        package_id TEXT NOT NULL,
        package_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        export_name TEXT NOT NULL,
        export_type TEXT NOT NULL,
        export_kind TEXT NOT NULL,
        export_id TEXT NOT NULL,
        is_default BOOLEAN NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS deferred_external_imports (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        package_id TEXT NOT NULL,
        package_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        source_module TEXT NOT NULL,
        source_package_name TEXT NOT NULL,
        source_subpath TEXT,
        local_name TEXT NOT NULL,
        imported_name TEXT,
        import_type TEXT NOT NULL,
        import_kind TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS package_relations (
        from_package_id TEXT NOT NULL,
        to_package_id TEXT NOT NULL,
        relation_kind TEXT NOT NULL,
        source_file_path TEXT,
        target_file_path TEXT,
        source_symbol TEXT,
        target_symbol TEXT,
        run_id TEXT NOT NULL,
        PRIMARY KEY (run_id, from_package_id, to_package_id, relation_kind, source_file_path, source_symbol)
      );

      -- Per-package inputs (digest) and the exact merge contribution of a
      -- completed sqlite-output run. The next run can replay a package whose
      -- digest and dependency digests are unchanged instead of rehydrating
      -- its files. Rows live exactly as long as their run (FK cascade), so
      -- KEEP_RUNS pruning cannot leave a digest pointing at pruned data.
      CREATE TABLE IF NOT EXISTS package_run_artifacts (
        id TEXT PRIMARY KEY,
        workspace_run_id TEXT NOT NULL,
        package_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        deps_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (workspace_run_id) REFERENCES workspace_runs (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS cross_package_resolve_errors (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        from_package_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        source_name TEXT,
        source_module TEXT,
        relation_kind TEXT NOT NULL,
        message TEXT NOT NULL,
        loc_line INTEGER,
        loc_column INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_package_export_index_package ON package_export_index (package_id, export_name, is_default);
      CREATE INDEX IF NOT EXISTS idx_deferred_external_imports_package ON deferred_external_imports (package_id, source_package_name);
      CREATE INDEX IF NOT EXISTS idx_package_relations_run ON package_relations (run_id, from_package_id, to_package_id);
      CREATE INDEX IF NOT EXISTS idx_workspace_package_dependencies_package ON workspace_package_dependencies (package_id);
      -- beginWorkspaceRun prunes old runs with DELETE ... WHERE run_id = ?
      -- on every child table. These three had no run_id index, so each prune
      -- was a full scan (~27k rows) while holding the write lock.
      CREATE INDEX IF NOT EXISTS idx_package_export_index_run ON package_export_index (run_id);
      CREATE INDEX IF NOT EXISTS idx_deferred_external_imports_run ON deferred_external_imports (run_id);
      CREATE INDEX IF NOT EXISTS idx_cross_package_resolve_errors_run ON cross_package_resolve_errors (run_id);
      CREATE INDEX IF NOT EXISTS idx_package_run_artifacts_run ON package_run_artifacts (workspace_run_id, package_id);
    `);
  }

  public beginWorkspaceRun(data: {
    id: string;
    root_dir: string;
    status: string;
    started_at: string;
  }) {
    const begin = this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT OR REPLACE INTO workspace_runs (id, root_dir, status, started_at, finished_at) VALUES (?, ?, ?, ?, NULL)",
        )
        .run(data.id, data.root_dir, data.status, data.started_at);

      // Keep only the last KEEP_RUNS runs (the one just inserted included).
      // `started_at` is an ISO timestamp; rowid breaks ties deterministically.
      const staleRuns = this.db
        .prepare(
          "SELECT id FROM workspace_runs ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?",
        )
        .all(KEEP_RUNS) as { id: string }[];

      // These tables are run-scoped by `run_id` but declare no foreign key to
      // workspace_runs, so deleting the parent row cannot cascade to them.
      // (package_run_summaries does declare ON DELETE CASCADE and is covered
      // by the workspace_runs delete below.)
      const deleteChildren = [
        "package_export_index",
        "deferred_external_imports",
        "package_relations",
        "cross_package_resolve_errors",
      ].map((table) =>
        this.db.prepare(`DELETE FROM ${table} WHERE run_id = ?`),
      );
      const deleteRun = this.db.prepare(
        "DELETE FROM workspace_runs WHERE id = ?",
      );

      for (const { id } of staleRuns) {
        for (const statement of deleteChildren) {
          statement.run(id);
        }
        deleteRun.run(id);
      }
    });
    begin();
    // Pruning freed whole runs of rows; return the pages when bloat is
    // significant (self-gating, best-effort).
    this.vacuumIfNeeded();
    this.checkpointWal();
  }

  /**
   * Runs `fn` inside one SQLite transaction. Nested calls (for example
   * `upsertWorkspacePackage`, which is transactional on its own) become
   * savepoints, so callers can batch many row writes without changing the
   * order or per-statement semantics.
   */
  public transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Delete package DB files sitting in the registered packages'
   * directory that no `workspace_packages` row points at: renamed or
   * removed packages otherwise leave whole orphaned DBs behind forever.
   * Best-effort housekeeping only.
   */
  public pruneStalePackageDbs(): void {
    try {
      const rows = this.db
        .prepare("SELECT db_path FROM workspace_packages")
        .all() as { db_path: string }[];
      const keep = new Set(rows.map((r) => path.resolve(r.db_path)));
      const dirs = new Set([...keep].map((p) => path.dirname(p)));
      for (const dir of dirs) {
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith(".sqlite")) continue;
          const full = path.join(dir, name);
          if (keep.has(path.resolve(full))) continue;
          for (const candidate of [full, `${full}-wal`, `${full}-shm`]) {
            fs.rmSync(candidate, { force: true });
          }
        }
      }
    } catch {
      // Housekeeping only: never fail an analysis for it.
    }
  }

  public finishWorkspaceRun(id: string, status: string) {
    this.finishRunStmt.run(status, new Date().toISOString(), id);
  }

  /** Latest completed run, read before the new run is inserted. */
  public getLatestCompletedRunId(): string | null {
    const row = this.getLatestCompletedRunStmt.get() as
      | { id: string }
      | undefined;
    return row?.id ?? null;
  }

  /**
   * Digest/dependency state for every package of a run. Used to decide the
   * next run's skips before any package is rehydrated.
   */
  public getPackageArtifactMetas(
    runId: string,
  ): Map<string, { digest: string; deps: string[] }> {
    const rows = this.getArtifactMetasStmt.all(runId) as {
      package_id: string;
      digest: string;
      deps_json: string;
    }[];
    const metas = new Map<string, { digest: string; deps: string[] }>();
    for (const row of rows) {
      metas.set(row.package_id, {
        digest: row.digest,
        deps: safeJsonArray(row.deps_json),
      });
    }
    return metas;
  }

  public getPackageArtifact(
    runId: string,
    packageId: string,
  ): { digest: string; deps: string[]; payload: unknown } | undefined {
    const row = this.getArtifactStmt.get(runId, packageId) as
      | { digest: string; deps_json: string; payload_json: string | Buffer }
      | undefined;
    if (!row) return undefined;
    try {
      return {
        digest: row.digest,
        deps: safeJsonArray(row.deps_json),
        payload: JSON.parse(decodeBlobPayload(row.payload_json)) as unknown,
      };
    } catch {
      // Corrupt artifact: treat the package as changed and rebuild it.
      return undefined;
    }
  }

  public upsertPackageArtifact(data: {
    id: string;
    workspace_run_id: string;
    package_id: string;
    digest: string;
    deps_json: string;
    payload_json: string;
  }) {
    this.upsertArtifactStmt.run({
      ...data,
      payload_json: encodeBlobPayload(data.payload_json),
    });
  }

  public upsertWorkspacePackage(data: {
    package_id: string;
    name: string;
    version?: string | null;
    path: string;
    db_path: string;
  }) {
    // Explicitly ensure FKs are ON before this operation if possible,
    // although it's set in constructor.
    this.db.pragma("foreign_keys = ON");

    // Use a transaction for the upsert to ensure consistency
    const transaction = this.db.transaction(() => {
      // First, check if it exists
      const existing = this.selectWorkspacePackageStmt.get(data.package_id);

      if (existing) {
        // Update existing row
        this.updateWorkspacePackageStmt.run(
          data.name,
          data.version || null,
          data.path,
          data.db_path,
          data.package_id,
        );
      } else {
        // Insert new row
        this.insertWorkspacePackageStmt.run(
          data.package_id,
          data.name,
          data.version || null,
          data.path,
          data.db_path,
        );
      }
    });

    try {
      transaction();
    } catch (err: unknown) {
      console.error(
        `Error in upsertWorkspacePackage for ${data.package_id}:`,
        err,
      );
      throw err;
    }
  }

  public insertPackageDependency(data: {
    package_id: string;
    dependency_name: string;
    dependency_version: string;
    is_dev: boolean;
  }) {
    this.insertPackageDependencyStmt.run({
      package_id: data.package_id,
      dependency_name: data.dependency_name,
      dependency_version: data.dependency_version,
      is_dev: data.is_dev ? 1 : 0,
    });
  }

  public clearPackageDependencies(packageId: string) {
    this.clearPackageDependenciesStmt.run(packageId);
  }

  public insertPackageRunSummary(data: {
    id: string;
    workspace_run_id: string;
    package_id: string;
    analysis_run_id: string;
    status: string;
    files_total: number;
    files_succeeded: number;
    files_failed: number;
    resolve_errors: number;
  }) {
    this.insertPackageRunSummaryStmt.run(
      data.id,
      data.workspace_run_id,
      data.package_id,
      data.analysis_run_id,
      data.status,
      data.files_total,
      data.files_succeeded,
      data.files_failed,
      data.resolve_errors,
    );
  }

  public updatePackageRunSummaryStatus(id: string, status: string) {
    this.updatePackageRunSummaryStatusStmt.run(status, id);
  }

  public insertPackageExport(data: {
    id: string;
    run_id: string;
    package_id: string;
    package_name: string;
    file_path: string;
    export_name: string;
    export_type: string;
    export_kind: string;
    export_id: string;
    is_default: boolean;
  }) {
    this.insertPackageExportStmt.run(
      data.id,
      data.run_id,
      data.package_id,
      data.package_name,
      data.file_path,
      data.export_name,
      data.export_type,
      data.export_kind,
      data.export_id,
      data.is_default ? 1 : 0,
    );
  }

  public insertDeferredExternalImport(data: {
    id: string;
    run_id: string;
    package_id: string;
    package_name: string;
    file_path: string;
    source_module: string;
    source_package_name: string;
    source_subpath?: string | undefined;
    local_name: string;
    imported_name: string | null;
    import_type: string;
    import_kind: string;
  }) {
    this.insertDeferredExternalImportStmt.run(
      data.id,
      data.run_id,
      data.package_id,
      data.package_name,
      data.file_path,
      data.source_module,
      data.source_package_name,
      data.source_subpath || null,
      data.local_name,
      data.imported_name,
      data.import_type,
      data.import_kind,
    );
  }

  public insertPackageRelation(data: {
    from_package_id: string;
    to_package_id: string;
    relation_kind: string;
    source_file_path?: string | undefined;
    target_file_path?: string | undefined;
    source_symbol?: string | undefined;
    target_symbol?: string | undefined;
    run_id: string;
  }) {
    this.insertPackageRelationStmt.run(
      data.from_package_id,
      data.to_package_id,
      data.relation_kind,
      data.source_file_path || null,
      data.target_file_path || null,
      data.source_symbol || null,
      data.target_symbol || null,
      data.run_id,
    );
  }

  public insertCrossPackageResolveError(data: {
    id: string;
    run_id: string;
    from_package_id: string;
    file_path: string;
    source_name?: string | undefined;
    source_module?: string | undefined;
    relation_kind: string;
    message: string;
    loc_line?: number | undefined;
    loc_column?: number | undefined;
  }) {
    this.insertCrossPackageResolveErrorStmt.run(
      data.id,
      data.run_id,
      data.from_package_id,
      data.file_path,
      data.source_name || null,
      data.source_module || null,
      data.relation_kind,
      data.message,
      data.loc_line || null,
      data.loc_column || null,
      new Date().toISOString(),
    );
  }
}
