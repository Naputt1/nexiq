import type { Database, Statement } from "better-sqlite3";
import { gzipSync, gunzipSync, deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * Blob payloads (analyser file_blobs/file_blocked_vars, workspace
 * package_run_artifacts.payload_json) are JSON text stored
 * gzip-compressed: measured 5.6x/5.1x smaller than raw on a real
 * package DB. Reads accept plain strings too, so rows written by older
 * code or inserted by tests keep loading.
 */
export function encodeBlobPayload(text: string): Buffer {
  return gzipSync(text, { level: 6 });
}

export function decodeBlobPayload(value: string | Buffer): string {
  return Buffer.isBuffer(value) ? gunzipSync(value).toString("utf8") : value;
}

/**
 * Row payload codec for the many small per-row JSON texts
 * (entities/relations `data_json`): raw deflate with a fixed preset
 * dictionary (the repeated JSON key shapes), marker-prefixed so plain
 * legacy text is unambiguous. Measured at build time: relations
 * 3.31MB -> 1.61MB, entities 2.32MB -> 1.17MB on a 17MB package DB.
 *
 * The dictionary bytes MUST stay identical in the Rust
 * component-extension and the desktop snapshot reader, which decode
 * without importing this module.
 */
const ROW_PAYLOAD_DICTIONARY = Buffer.from(
  '{"usageId":"","ownerId":"","ownerKind":"component","accessPath":[],"isOptional":false,"isComputed":false,"displayLabel":""}' +
    '{"name":"","hash":"","dependencies":{},"loc":{"line":0,"column":0},"parentId":"","scopeId":"","isStatic":false,"memberKind":"","declarationKind":"const","type":"function","kind":"variable","file":"","id":"","var":{},"children":{},"render":null,"__childrenIds":[],"__renderId":null}' +
    '{"type":"identifier","refType":"named","symbol_id":"","entity_id":"","instanceId":"","srcId":"","tag":"","kind":"normal","data":null,"value":null}',
  "utf8",
);
const ROW_PAYLOAD_MARKER = 1;

export function encodeRowPayload(text: string): Buffer {
  return Buffer.concat([
    Buffer.from([ROW_PAYLOAD_MARKER]),
    deflateRawSync(text, { level: 6, dictionary: ROW_PAYLOAD_DICTIONARY }),
  ]);
}

export function decodeRowPayload(value: string | Buffer): string {
  if (typeof value === "string") return value;
  if (value.length > 0 && value[0] === ROW_PAYLOAD_MARKER) {
    return inflateRawSync(value.subarray(1), {
      dictionary: ROW_PAYLOAD_DICTIONARY,
    }).toString("utf8");
  }
  return value.toString("utf8");
}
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
  EndpointRow,
  StoreRow,
  StoreLinkRow,
} from "../index.js";

export class SqliteDB {
  public db: Database;

  constructor(db: Database, options: { readonly?: boolean } = {}) {
    this.db = db;
    // Cache DBs: freed pages must return to the file instead of
    // accumulating as freelist. INCREMENTAL takes effect for DBs created
    // after this pragma (subclass schema setup runs after super()); the
    // schema-bump drop/recreate paths re-apply it on the emptied DB, and
    // vacuumIfNeeded() below reclaims pages on older files. Setting it
    // on a readonly connection throws, so it is skipped there — the
    // file's existing mode already governs.
    if (!options.readonly) {
      // NOTE: page_size=16384 was tried and reverted — fresh-insert DBs
      // measured +10% at 16KiB (insert fill-factor waste; a VACUUM-rebuilt
      // copy misleadingly shrank 5%). Default 4KiB stays.
      this.db.pragma("auto_vacuum = INCREMENTAL");
    }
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
    // Pre-v21 databases store TEXT endpoints and have no id_map.
    const rows = this.db
      .prepare(
        this.tableExists("id_map")
          ? `
      SELECT mf.txt as 'from', mt.txt as 'to', r.kind as label
      FROM relations r
      JOIN id_map mf ON mf.n = r.from_id
      JOIN id_map mt ON mt.n = r.to_id
      WHERE r.kind NOT IN ('parent-child', 'renders', 'calls')
    `
          : `
      SELECT r.from_id as 'from', r.to_id as 'to', r.kind as label
      FROM relations r
      WHERE r.kind NOT IN ('parent-child', 'renders', 'calls')
    `,
      )
      .all() as { from: string; to: string; label: string }[];
    return rows;
  }

  private idTextByN: Map<number, string> | undefined;

  /**
   * Integer id -> text id (schema v21+ interned ids). Text values pass
   * through (pre-interning rows / staging copies). Public so server and
   * extension readers of raw rows can reconstruct logical ids the same
   * way `getAllData` does.
   */
  public demapId(value: unknown): unknown {
    if (typeof value !== "number") return value;
    if (!this.idTextByN) {
      this.idTextByN = new Map();
      if (this.tableExists("id_map")) {
        const rows = this.db
          .prepare("SELECT n, txt FROM id_map")
          .all() as { n: number; txt: string }[];
        for (const row of rows) this.idTextByN.set(row.n, row.txt);
      }
    }
    return this.idTextByN.get(value) ?? value;
  }

  public demapRowIds<T extends object>(row: T, cols: readonly string[]): T {
    const out: Record<string, unknown> = {
      ...(row as Record<string, unknown>),
    };
    for (const col of cols) {
      if (col in out) {
        out[col] =
          col === "data_json" && Buffer.isBuffer(out[col])
            ? decodeRowPayload(out[col] as Buffer)
            : this.demapId(out[col]);
      }
    }
    if (Buffer.isBuffer(out.data_json)) {
      out.data_json = decodeRowPayload(out.data_json as Buffer);
    }
    return out as T;
  }

  public getAllData() {
    const packages = this.db
      .prepare("SELECT * FROM packages")
      .all() as PackageRow[];
    const package_dependencies = this.db
      .prepare("SELECT * FROM package_dependencies")
      .all() as PackageDependencyRow[];
    const files = this.db.prepare("SELECT * FROM files").all() as FileRow[];
    const entities = (
      this.db.prepare("SELECT * FROM entities").all() as EntityRow[]
    ).map((row) => this.demapRowIds(row, ["id", "scope_id"]));
    const scopes = (
      this.db.prepare("SELECT * FROM scopes").all() as ScopeRow[]
    ).map((row) =>
      this.demapRowIds(row, ["id", "parent_id", "parent_ref", "entity_id"]),
    );
    const symbols = (
      this.db.prepare("SELECT * FROM symbols").all() as SymbolRow[]
    ).map((row) => this.demapRowIds(row, ["id", "entity_id", "scope_id"]));
    const renders = (
      this.db.prepare("SELECT * FROM renders").all() as RenderRow[]
    ).map((row) =>
      this.demapRowIds(row, [
        "id",
        "parent_entity_id",
        "parent_render_id",
        "symbol_id",
      ]),
    );
    const exports = (
      this.db.prepare("SELECT * FROM exports").all() as ExportRow[]
    ).map((row) =>
      this.demapRowIds(row, ["id", "scope_id", "symbol_id", "entity_id"]),
    );
    // line/column use the storage sentinels 0/-1 for "absent"; map back to
    // NULL here (0 is never a real Babel line, -1 never a real column).
    // r.label landed in schema v22; v21 DBs (id_map present) lack the column.
    const labelExpr = this.columnExists("relations", "label")
      ? ", r.label"
      : "";
    const relations = this.db
      .prepare(
        this.tableExists("id_map")
          ? `SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind,
                NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column",
                r.data_json${labelExpr}
         FROM relations r
         JOIN id_map mf ON mf.n = r.from_id
         JOIN id_map mt ON mt.n = r.to_id`
          : `SELECT r.file_id, r.from_id, r.to_id, r.kind,
                NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column",
                r.data_json${labelExpr}
         FROM relations r`,
      )
      .all() as RelationRow[];
    for (const rel of relations) {
      if (Buffer.isBuffer(rel.data_json)) {
        rel.data_json = decodeRowPayload(rel.data_json);
      }
    }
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
    // Endpoint contracts are written by endpoint-scanner extensions after
    // analysis, so the table is absent until one has run.
    const endpoint_contracts = this.tableExists("endpoint_contracts")
      ? (
          this.db.prepare("SELECT * FROM endpoint_contracts").all() as EndpointRow[]
        ).map((row) => this.demapRowIds(row, ["symbol_id"]))
      : undefined;
    // Store contracts/links likewise exist only after a store scanner ran.
    const store_contracts = this.tableExists("store_contracts")
      ? (
          this.db.prepare("SELECT * FROM store_contracts").all() as StoreRow[]
        ).map((row) => this.demapRowIds(row, ["symbol_id"]))
      : undefined;
    const store_links = this.tableExists("store_links")
      ? (
          this.db.prepare("SELECT * FROM store_links").all() as StoreLinkRow[]
        ).map((row) => this.demapRowIds(row, ["from_entity_id"]))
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
      endpoint_contracts,
      store_contracts,
      store_links,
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

  private columnExistsStmt?: Statement;
  private columnExists(table: string, column: string): boolean {
    if (!this.columnExistsStmt) {
      this.columnExistsStmt = this.db.prepare(
        "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
      );
    }
    return (
      this.columnExistsStmt.get(table, column) !== undefined
    );
  }

  /**
   * Return freelist pages to the OS when they exceed ~10% of the file.
   * Best-effort: read-only connections and locked DBs skip silently.
   * No-op on DBs without auto_vacuum (pre-INCREMENTAL files).
   */
  public vacuumIfNeeded(): void {
    try {
      const pageCount = Number(
        this.db.pragma("page_count", { simple: true }) ?? 0,
      );
      const freelist = Number(
        this.db.pragma("freelist_count", { simple: true }) ?? 0,
      );
      if (pageCount >= 16 && freelist / pageCount > 0.1) {
        this.db.pragma(`incremental_vacuum(${freelist})`);
      }
    } catch {
      // Vacuum is housekeeping only; never fail an analysis for it.
    }
  }

  /**
   * Checkpoint and truncate the WAL so a long-lived server connection
   * cannot leave an ever-growing -wal file next to the DB. Best-effort.
   */
  public checkpointWal(): void {
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // Read-only or locked DB: checkpointing is housekeeping only.
    }
  }

  public close() {
    this.db.close();
  }
}
