import type { Database, Statement } from "better-sqlite3";
import type {
  AnalysisRunRow,
  FileRunStatusRow,
  FileAnalysisErrorRow,
  ResolveErrorRow,
  FileRow,
  EntityRow,
  RelationRow,
  ScopeRow,
  SymbolRow,
  RenderRow,
  ExportRow,
  PackageRow,
  PackageDependencyRow,
  RouteRow,
  RouteLinkRow,
} from "../index.js";

export class SqliteDB {
  public db: Database;

  constructor(db: Database) {
    this.db = db;
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 600000");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("temp_store = MEMORY");
    this.db.pragma("cache_size = -64000"); // 64MB cache
    this.db.pragma("mmap_size = 2000000000"); // 2GB mmap
  }

  private getFileByPathStmt?: Statement;
  public getFileByPath(filePath: string): FileRow | undefined {
    if (!this.getFileByPathStmt) {
      this.getFileByPathStmt = this.db.prepare(
        "SELECT * FROM files WHERE path = ?",
      );
    }
    return this.getFileByPathStmt.get(filePath) as FileRow | undefined;
  }

  public getEdges(): { from: string; to: string; label: string }[] {
    const rows = this.db
      .prepare(
        `
      SELECT from_id as 'from', to_id as 'to', kind as label 
      FROM relations 
      WHERE kind NOT IN ('parent-child', 'renders', 'calls')
    `,
      )
      .all() as { from: string; to: string; label: string }[];
    return rows;
  }

  public getAllData() {
    const packages = this.db
      .prepare("SELECT * FROM packages")
      .all() as PackageRow[];
    const package_dependencies = this.db
      .prepare("SELECT * FROM package_dependencies")
      .all() as PackageDependencyRow[];
    const files = this.db.prepare("SELECT * FROM files").all() as FileRow[];
    const entities = this.db
      .prepare("SELECT * FROM entities")
      .all() as EntityRow[];
    const scopes = this.db.prepare("SELECT * FROM scopes").all() as ScopeRow[];
    const symbols = this.db
      .prepare("SELECT * FROM symbols")
      .all() as SymbolRow[];
    const renders = this.db
      .prepare("SELECT * FROM renders")
      .all() as RenderRow[];
    const exports = this.db
      .prepare("SELECT * FROM exports")
      .all() as ExportRow[];
    // line/column use the storage sentinels 0/-1 for "absent"; map back to
    // NULL here (0 is never a real Babel line, -1 never a real column).
    const relations = this.db
      .prepare(
        `SELECT file_id, from_id, to_id, kind,
                NULLIF(line, 0) AS line, NULLIF("column", -1) AS "column",
                data_json
         FROM relations`,
      )
      .all() as RelationRow[];
    const analysis_runs = this.db
      .prepare("SELECT * FROM analysis_runs")
      .all() as AnalysisRunRow[];
    const file_run_status = this.db
      .prepare("SELECT * FROM file_run_status")
      .all() as FileRunStatusRow[];
    const file_analysis_errors = this.db
      .prepare("SELECT * FROM file_analysis_errors")
      .all() as FileAnalysisErrorRow[];
    const resolve_errors = this.db
      .prepare("SELECT * FROM resolve_errors")
      .all() as ResolveErrorRow[];

    // Route tables are created by route-scanner extensions, so they may not
    // exist in a cache DB at all — only read them when present.
    const routes = this.tableExists("routes")
      ? (this.db.prepare("SELECT * FROM routes").all() as RouteRow[])
      : undefined;
    const route_links = this.tableExists("route_links")
      ? (this.db.prepare("SELECT * FROM route_links").all() as RouteLinkRow[])
      : undefined;

    return {
      packages,
      package_dependencies,
      files,
      entities,
      scopes,
      symbols,
      renders,
      exports,
      relations,
      routes,
      route_links,
      analysis_runs,
      file_run_status,
      file_analysis_errors,
      resolve_errors,
    };
  }

  private tableExistsStmt?: Statement;
  private tableExists(name: string): boolean {
    if (!this.tableExistsStmt) {
      this.tableExistsStmt = this.db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      );
    }
    return this.tableExistsStmt.get(name) !== undefined;
  }

  public close() {
    this.db.close();
  }
}
