import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import type {
  AnalysisRunRow,
  ComponentFile,
  ComponentFileBlockScope,
  ComponentFileExport,
  ComponentFileVar,
  ComponentInfoRender,
  ExportRow,
  FileAnalysisErrorRow,
  EntityRow,
  PackageRow,
  RelationRow,
  RenderRow,
  ResolveErrorRow,
  DBBatch,
  DataEdge,
  ScopeRow,
} from "@nexiq/shared";
import { ANALYSIS_SCHEMA_VERSION } from "@nexiq/shared";
import {
  SqliteDB as BaseSqliteDB,
  decodeBlobPayload,
  decodeRowPayload,
  encodeBlobPayload,
  encodeRowPayload,
} from "@nexiq/shared/db";
import { getVariableNameKey } from "../analyzer/pattern.ts";
import { getDeterministicId } from "../utils/hash.ts";
import type { AnalyserTier, FileRunStatus } from "../types.ts";
import {
  PersistedVarSkeletons,
  toVarSkeleton,
} from "./variable/variable.ts";
import { File } from "./fileDB.ts";

/** Recursively collect the serialized skeleton of every variable in a tree. */
function collectVarSkeletons(
  vars: Record<string, ComponentFileVar>,
  out: PersistedVarSkeletons,
): void {
  for (const v of Object.values(vars)) {
    out.set(v.id, toVarSkeleton(v));
    const nested = (v as { var?: Record<string, ComponentFileVar> }).var;
    if (nested) collectVarSkeletons(nested, out);
  }
}

/**
 * A JSX variable's root `render` is the same object `File.addRender` stores in
 * the owning component variable's `children` map. Serializing both writes the
 * whole render tree twice, so the slim blob stores `{ __renderRef: render.id }`
 * in place of the second copy; the children copy rebuilds it on read. Only
 * aliased renders are replaced, so a JSX variable whose tree has no serialized
 * children copy keeps its `render` verbatim.
 */
const RENDER_REF_KEY = "__renderRef";

interface RenderRefMarker {
  [RENDER_REF_KEY]: string;
}

function isRenderRefMarker(value: unknown): value is RenderRefMarker {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).length === 1 &&
    typeof record[RENDER_REF_KEY] === "string"
  );
}

function collectChildRenders(
  vars: Record<string, ComponentFileVar>,
  out: Set<ComponentInfoRender>,
): void {
  for (const v of Object.values(vars)) {
    const children = (
      v as { children?: Record<string, ComponentInfoRender> }
    ).children;
    if (children) {
      for (const render of Object.values(children)) out.add(render);
    }
    const nested = (v as { var?: Record<string, ComponentFileVar> }).var;
    if (nested) collectChildRenders(nested, out);
  }
}

function collectAliasedRenders(
  vars: Record<string, ComponentFileVar>,
): Set<ComponentInfoRender> {
  const childRenders = new Set<ComponentInfoRender>();
  collectChildRenders(vars, childRenders);
  const aliased = new Set<ComponentInfoRender>();
  if (childRenders.size === 0) return aliased;
  const walk = (tree: Record<string, ComponentFileVar>): void => {
    for (const v of Object.values(tree)) {
      const node = v as {
        render?: ComponentInfoRender | null;
        var?: Record<string, ComponentFileVar>;
      };
      if (node.render && childRenders.has(node.render)) {
        aliased.add(node.render);
      }
      if (node.var) walk(node.var);
    }
  };
  walk(vars);
  return aliased;
}

function renderRefReplacer(
  aliased: Set<ComponentInfoRender>,
): (key: string, value: unknown) => unknown {
  return (key: string, value: unknown): unknown => {
    if (key !== "render" || typeof value !== "object" || value === null) {
      return value;
    }
    if (!aliased.has(value as ComponentInfoRender)) return value;
    return { [RENDER_REF_KEY]: (value as ComponentInfoRender).id };
  };
}

/**
 * Replace render reference markers, using the children copies that stayed in
 * the blob. Assignment keeps the `render` key at its serialized position, so
 * the restored object stays in getData()'s key order without rebuilding it.
 */
function restoreAliasedRenders(
  vars: Record<string, ComponentFileVar> | undefined,
  filePath: string,
): void {
  if (!vars) return;
  let index: Map<string, ComponentInfoRender> | undefined;
  const walk = (tree: Record<string, ComponentFileVar>): void => {
    for (const v of Object.values(tree)) {
      const node = v as {
        render?: unknown;
        var?: Record<string, ComponentFileVar>;
      };
      if (isRenderRefMarker(node.render)) {
        if (!index) {
          const renders = new Set<ComponentInfoRender>();
          collectChildRenders(vars, renders);
          index = new Map<string, ComponentInfoRender>();
          for (const render of renders) {
            if (!index.has(render.id)) index.set(render.id, render);
          }
        }
        const render = index.get(node.render[RENDER_REF_KEY]);
        if (!render) {
          throw new Error(
            `render reference ${node.render[RENDER_REF_KEY]} has no children copy in ${filePath}`,
          );
        }
        node.render = render;
      }
      if (node.var) walk(node.var);
    }
  };
  walk(vars);
}

/**
 * Number of most-recent analysis runs retained in the package DBs. Run-scoped
 * rows from older runs (file_run_status, file_analysis_errors, resolve_errors)
 * are pruned when a new run begins so caches do not grow on every analysis.
 */
const KEEP_RUNS = 2;

/** Rows per multi-row INSERT OR REPLACE statement in processBatch. */
const BATCH_INSERT_ROWS = 512;

/** Match the pre-optimisation normalisation: 0 → null line, -1 → null column. */
function normaliseRelation(rel: RelationRow): RelationRow {
  return {
    ...rel,
    line: rel.line === 0 ? null : rel.line,
    column: rel.column === -1 ? null : rel.column,
  };
}

/**
 * One resolved cross-package import, stored in the *importing* package's
 * `relations` table. `fromId` is the target package's export entity id and
 * `toId` the importing file's synthetic `symbol:import:<file>:<name>` id, the
 * same direction merged `import` graph edges use (consumed → consumer).
 */
export interface CrossPackageImportRelation {
  sourceFilePath: string;
  fromId: string;
  toId: string;
}

export interface AnalyzedFileResult {
  file: ComponentFile;
}

type FileResultWithPackage = ComponentFile & {
  package_id?: string | undefined;
};

function isENOTDIR(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as NodeJS.ErrnoException).code === "ENOTDIR";
}

interface FileVarRows {
  entities: EntityRow[];
  scopes: ScopeRow[];
  renders: RenderRow[];
}

interface CachedVarBackfill {
  var: Record<string, ComponentFileVar>;
  blockScopes?: ComponentFileBlockScope[] | undefined;
}

/**
 * A warm run loads every cached file twice: packageMaster hydrates the live
 * component DB, then centralMaster streams the same blobs for the merged
 * graph. Keep the row-rebuilt var tree for that second read so the lossless
 * row path does not double the warm cost. Entries carry a use count instead of
 * growing forever, and writes invalidate them.
 */
const varBackfillCache = new Map<
  string,
  { value: CachedVarBackfill; uses: number }
>();

/**
 * The warm flow reads every cached file twice: packageMaster hydrates the live
 * component DB from the blob, then centralMaster reads the same blob again for
 * the merged graph (test mode's remap pass or production's merge stream). The
 * second read re-parsed the blob and repeated the row backfill to rebuild an
 * object identical to the first. Keep the finished result until that follow-up
 * read consumes it, and validate it against the current blob so an out-of-band
 * rewrite (another process, or a raw UPDATE) still rehydrates fresh data.
 * One use is expected: the follow-up read is the last consumer, so any further
 * read re-parses from the DB. Only the discover pass opts in (`remember`) —
 * cold blobs are written and then read once, and caching them would retain a
 * whole graph's file objects through the merge for no reuse. Writes invalidate
 * the entry.
 */
const fileResultCache = new Map<
  string,
  { value: ComponentFile; digest: string; uses: number }
>();
const FILE_RESULT_CACHE_LIMIT = 5000;

export class SqliteDB extends BaseSqliteDB {
  /**
   * Warm runs stream every cached file of a package through one readonly
   * connection. Loading the var rows per file means four queries per file;
   * one grouped pass per connection keeps warm analysis at blob-path speed.
   */
  private varRowsByFile: Map<number, FileVarRows> | undefined;
  /**
   * Relations endpoint dictionary (schema v21): text id -> integer key,
   * loaded lazily on first write and extended append-only. Pruned in
   * deleteStaleFiles when no relation references an entry any more.
   * Single-writer by construction (the package master owns writes), so
   * no cross-process coordination is needed.
   */
  private idMap: Map<string, number> | undefined;
  private nextId = 1;
  private insertIdMapStmt!: Database.Statement;
  constructor(dbPath: string, options: { readonly?: boolean } = {}) {
    let resolvedPath = dbPath;

    // Ensure directory exists if not readonly
    if (!options.readonly) {
      const dir = path.dirname(resolvedPath);
      if (!fs.existsSync(dir)) {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch (e: unknown) {
          if (isENOTDIR(e)) {
            // Walk up the path to find a valid parent directory
            resolvedPath = SqliteDB.resolveCachePath(resolvedPath);
          } else {
            throw e;
          }
        }
      }
    }

    let db: Database.Database;
    try {
      db = new Database(resolvedPath, options);
      // Try a simple pragma to verify the database is valid
      db.pragma("user_version");
    } catch (e: unknown) {
      if (options.readonly) {
        throw e;
      }
      try {
        if (fs.existsSync(resolvedPath)) {
          fs.unlinkSync(resolvedPath);
          // Also delete -shm and -wal if they exist
          if (fs.existsSync(`${resolvedPath}-shm`)) fs.unlinkSync(`${resolvedPath}-shm`);
          if (fs.existsSync(`${resolvedPath}-wal`)) fs.unlinkSync(`${resolvedPath}-wal`);
        }
      } catch {
        // ignore unlink error
      }
      db = new Database(resolvedPath, options);
    }
    super(db, options);
    // Package DBs are rebuildable caches: WAL + synchronous=OFF trades
    // crash-durability for write throughput on the bulk persist transaction
    // (a torn write costs a re-analysis, and the constructor recovery path
    // already unlinks corrupt DBs). The durable workspace DB is a separate
    // class and keeps its own NORMAL setting. Readonly connections cannot
    // change journal mode, so they keep whatever the file already uses.
    this.db.pragma("busy_timeout = 600000");
    if (!options.readonly) {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = OFF");
    }
    this.db.pragma("temp_store = MEMORY");
    this.db.pragma("mmap_size = 0");
    // A cold package DB holds ~356MB of b-trees for the 3,931-file fixture, so
    // a 64MB page cache made every bulk insert spill to disk. Writable
    // connections use a 256MB cache; readonly connections keep the smaller
    // warm-read cache (their reads are sequential blob lookups, not b-tree
    // churn).
    this.db.pragma(`cache_size = ${options.readonly ? -64000 : -262144}`);
    this.initSchema();
    this.initStatements();
  }

  /**
   * When the passed cache path falls inside a file segment (ENOTDIR),
   * walk up the path tree to find the first existing directory and
   * reconstruct the cache path under `.nexiq/cache` in that directory.
   */
  static resolveCachePath(badPath: string): string {
    let current = path.dirname(badPath);
    for (let i = 0; i < 20; i++) {
      const parent = path.dirname(current);
      if (parent === current) break;
      try {
        if (fs.statSync(parent).isDirectory()) {
          const fallback = path.join(parent, ".nexiq", "cache");
          return path.join(fallback, path.basename(badPath));
        }
      } catch {
        // continue walking up
      }
      current = parent;
    }
    return badPath;
  }

  private insertFileStmt!: Database.Statement;
  private selectFileIdStmt!: Database.Statement;
  private deleteRelationsByScopeStmt!: Database.Statement;
  private deleteRelationsByFileStmt!: Database.Statement;
  private deleteExportsStmt!: Database.Statement;
  private deleteRendersStmt!: Database.Statement;
  private deleteSymbolsStmt!: Database.Statement;
  private deleteScopesStmt!: Database.Statement;
  private insertRelationStmt!: Database.Statement;
  private upsertEdgeStmt!: Database.Statement;
  /**
   * Multi-row INSERT OR REPLACE statements, keyed by `table:rowCount`. Batch
   * sizes repeat across files, so each compiled statement is reused instead
   * of re-prepared per batch.
   */
  private batchInsertStmts = new Map<string, Database.Statement>();

  private insertFileRunStatusStmt!: Database.Statement;
  private insertFileBlobStmt!: Database.Statement;
  private loadFileBlobStmt!: Database.Statement;
  private selectFilePathsStmt!: Database.Statement;
  private selectFileFingerprintsStmt!: Database.Statement;
  private deleteFileBlobStmt!: Database.Statement;
  private insertFileBlockedVarsStmt!: Database.Statement;
  private loadFileBlockedVarsStmt!: Database.Statement;
  private deleteFileBlockedVarsStmt!: Database.Statement;
  private loadUsageRelationsStmt!: Database.Statement;
  private loadEntityRowsStmt!: Database.Statement;
  private loadImportTypeRowsStmt!: Database.Statement;
  private saveFileResultsTransaction!: Database.Transaction;

  private initStatements() {
    this.insertFileStmt = this.db.prepare(`
      INSERT INTO files (path, package_id, hash, fingerprint, default_export, star_exports_json, entry_point, analysis_tier)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        package_id = excluded.package_id,
        hash = excluded.hash,
        fingerprint = excluded.fingerprint,
        default_export = excluded.default_export,
        star_exports_json = excluded.star_exports_json,
        entry_point = excluded.entry_point,
        analysis_tier = excluded.analysis_tier
    `);

    this.selectFileIdStmt = this.db.prepare("SELECT id FROM files WHERE path = ?");

    // Relations owned by this file's declarations include NULL-file_id
    // cross edges upserted by from_id (entity or symbol ids), which the
    // file_id delete cannot reach; symbols are included alongside entities.
    this.deleteRelationsByScopeStmt = this.db.prepare(
      "DELETE FROM relations WHERE from_id IN (" +
        "SELECT e.id FROM entities e JOIN scopes s ON e.scope_id = s.id WHERE s.file_id = ? " +
        "UNION SELECT sym.id FROM symbols sym JOIN scopes s ON sym.scope_id = s.id WHERE s.file_id = ?)",
    );

    this.deleteRelationsByFileStmt = this.db.prepare(
      "DELETE FROM relations WHERE file_id = ?",
    );

    this.deleteExportsStmt = this.db.prepare(
      "DELETE FROM exports WHERE scope_id IN (SELECT id FROM scopes WHERE file_id = ?)",
    );

    this.deleteRendersStmt = this.db.prepare(
      "DELETE FROM renders WHERE file_id = ?",
    );

    this.deleteSymbolsStmt = this.db.prepare(
      "DELETE FROM symbols WHERE scope_id IN (SELECT id FROM scopes WHERE file_id = ?)",
    );

    this.deleteScopesStmt = this.db.prepare(
      "DELETE FROM scopes WHERE file_id = ?",
    );

    this.insertRelationStmt = this.db.prepare(
      "INSERT OR REPLACE INTO relations (file_id, from_id, to_id, kind, line, column, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );

    this.upsertEdgeStmt = this.db.prepare(`
      INSERT INTO relations (file_id, from_id, to_id, kind, line, column, data_json)
      VALUES (NULL, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(from_id, to_id, kind, line, column) DO UPDATE SET
        data_json = COALESCE(excluded.data_json, relations.data_json)
    `);

    this.insertIdMapStmt = this.db.prepare(
      "INSERT INTO id_map (n, txt) VALUES (?, ?)",
    );

    this.insertFileRunStatusStmt = this.db.prepare(`
      INSERT OR REPLACE INTO file_run_status
      (id, run_id, package_id, file_path, status, started_at, finished_at, attempt, file_hash, fingerprint)
      VALUES (@id, @run_id, @package_id, @file_path, @status, @started_at, @finished_at, @attempt, @file_hash, @fingerprint)
    `);

    // One prepared statement per concern so bulk per-file reads in the
    // workspace merge pass never re-prepare per file.
    this.insertFileBlobStmt = this.db.prepare(
      "INSERT OR REPLACE INTO file_blobs (path, data_json) VALUES (?, ?)",
    );
    this.loadFileBlobStmt = this.db.prepare(
      "SELECT data_json FROM file_blobs WHERE path = ?",
    );
    this.selectFilePathsStmt = this.db.prepare("SELECT path FROM files");
    this.selectFileFingerprintsStmt = this.db.prepare(
      "SELECT path, fingerprint, hash, analysis_tier FROM files",
    );
    this.deleteFileBlobStmt = this.db.prepare(
      "DELETE FROM file_blobs WHERE path = ?",
    );
    this.insertFileBlockedVarsStmt = this.db.prepare(
      "INSERT OR REPLACE INTO file_blocked_vars (path, data_json) VALUES (?, ?)",
    );
    this.loadFileBlockedVarsStmt = this.db.prepare(
      "SELECT data_json FROM file_blocked_vars WHERE path = ?",
    );
    this.deleteFileBlockedVarsStmt = this.db.prepare(
      "DELETE FROM file_blocked_vars WHERE path = ?",
    );
    this.loadUsageRelationsStmt = this.db.prepare(
      // Cross-package `import` rows are graph edges, not file usage: they must
      // not be rehydrated into a file's in-memory relations, or a warm run
      // would differ from a cold one. The file path is selected for the usage
      // occurrence rebuild (`data_json` no longer duplicates it).
      `SELECT rel.file_id, mf.txt AS from_id, mt.txt AS to_id, rel.kind,
              rel.line, rel.column, rel.data_json, f.path AS row_file_path
       FROM relations rel
       JOIN files f ON f.id = rel.file_id
       JOIN id_map mf ON mf.n = rel.from_id
       JOIN id_map mt ON mt.n = rel.to_id
       WHERE rel.file_id = ? AND rel.kind != 'import'
       ORDER BY rel.rowid`,
    );
    // Cached per-file entity queries. Preparing these inside the loader
    // re-planned the same join on every rehydrated file (3.9k times on the
    // large fixture), which dominated the cold workspace merge.
    this.loadEntityRowsStmt = this.db.prepare(
      "SELECT e.* FROM entities e JOIN scopes s ON e.scope_id = s.id WHERE s.file_id = ? ORDER BY e.rowid",
    );
    this.loadImportTypeRowsStmt = this.db.prepare(
      `SELECT e.* FROM entities e JOIN scopes s ON e.scope_id = s.id
       WHERE s.file_id = ? AND e.kind IN ('import', 'type') ORDER BY e.rowid`,
    );
    this.saveFileResultsTransaction = this.db.transaction(
      (data: FileResultWithPackage | File, tier: AnalyserTier) => {
        this.writeSingleFileResult(data, tier);
      },
    );
  }

  private writeSingleFileResult(
    data: FileResultWithPackage | File,
    tier: AnalyserTier = "full",
  ) {
    let file: File;
    if (data instanceof File) {
      file = data;
    } else {
      file = new File();
      file.load(data, true);
    }

    // 1. Insert/Update file
    this.insertFileStmt.run(
      file.path,
      file.package_id || null,
      file.hash,
      file.fingerPrint,
      file.defaultExport,
      JSON.stringify(file.starExports),
      file.entryPoint ? JSON.stringify(file.entryPoint) : null,
      tier,
    );

    const fileId = (this.selectFileIdStmt.get(file.path) as { id: number }).id;

    // Purge stale rows for this file before persisting fresh ones, so
    // declarations removed/renamed in the current source aren't
    // resurrected — and don't accumulate as orphan rows on every
    // re-analysis (measured +65% DB growth after one edit round when
    // only relations were purged; see plan/sqlite-cache-size.md).
    // Scopes go last: deleting them cascades to their entities (and any
    // symbols/exports not already removed above).
    this.deleteRelationsByFileStmt.run(fileId);
    this.deleteRelationsByScopeStmt.run(fileId, fileId);
    this.deleteRendersStmt.run(fileId);
    this.deleteExportsStmt.run(fileId);
    this.deleteSymbolsStmt.run(fileId);
    this.deleteScopesStmt.run(fileId);

    // Serialize the file once: the blob needs it anyway, and the per-variable
    // skeletons written into entity rows are derived from the same tree so the
    // row fallback can rebuild the var tree byte-identically.
    const blockedVars = file.getBlockedVars();
    let fileData: ComponentFile | undefined;
    let skeletons: PersistedVarSkeletons | undefined;
    if (data instanceof File) {
      fileData = file.getData();
      skeletons = new PersistedVarSkeletons();
      collectVarSkeletons(fileData.var, skeletons);
      for (const scopeVars of Object.values(blockedVars)) {
        collectVarSkeletons(scopeVars, skeletons);
      }
    }

    const batch: DBBatch = {
      entities: new Set(),
      scopes: new Set(),
      symbols: new Set(),
      renders: new Set(),
      exports: new Set(),
      relations: new Set(),
    };
    file.toDBRow(batch, skeletons);
    this.processBatch(fileId, batch);
    this.varRowsByFile = undefined;
    this.invalidateVarBackfill(file.path);

    // Slim blob: `relations`, `import`, `tsTypes`, `starExports`, and
    // `defaultExport` have lossless row carriers (relations/entities and files
    // columns). `var` and `blockScopes` stay in the blob because that is the
    // fast warm path; their faithful row representation is the fallback used
    // when a blob omits them. A JSX variable's root render is also replaced by
    // a reference when the owning variable's `children` map already stores the
    // same tree (see `collectAliasedRenders`). Pre-serialized plain objects
    // keep the complete payload in the blob itself.
    let dataJson: string;
    if (fileData) {
      const {
        relations: _relations,
        import: _import,
        tsTypes: _tsTypes,
        starExports: _starExports,
        defaultExport: _defaultExport,
        ...blobData
      } = fileData;
      const aliasedRenders = collectAliasedRenders(blobData.var);
      dataJson = JSON.stringify(
        blobData,
        aliasedRenders.size > 0 ? renderRefReplacer(aliasedRenders) : undefined,
      );
    } else {
      dataJson = JSON.stringify(data);
    }
    this.insertFileBlobStmt.run(file.path, encodeBlobPayload(dataJson));

    // Block-scoped variables are not part of getData()'s var tree (Scope
    // serialization only covers root and function-nested variables). Persist
    // them alongside the blob so warm-cache rehydration restores the live
    // tree exactly; an empty payload clears any stale row for the file.
    if (Object.keys(blockedVars).length > 0) {
      this.insertFileBlockedVarsStmt.run(
        file.path,
        encodeBlobPayload(JSON.stringify(blockedVars)),
      );
    } else {
      this.deleteFileBlockedVarsStmt.run(file.path);
    }
  }

  private initSchema() {
    // Check schema version to force updates
    const versionRow = this.db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    const currentVersion = versionRow.user_version;
    // v11 stores exports.export_kind so the row fallback no longer has to force
    // "value". v12 fixes relations file_id/data_json corruption and NULL-in-PK
    // duplicate rows. v13 adds dynamic-import relations, so cached graphs must
    // be rebuilt to persist them. v14 drops idx_relations_from: the relations
    // primary key (from_id, to_id, kind, line, column) autoindex already serves
    // every from_id-prefix lookup. v15 slims persisted bytes: entity skeletons
    // no longer repeat row columns, usage occurrences no longer repeat
    // file/line/column, and scope-derived parent-child rows are no longer
    // written. v17 replaces a JSX variable's duplicated root render in the file
    // blob with a reference to its children copy. v19 stores
    // file_blobs/file_blocked_vars JSON gzip-compressed and drops
    // idx_entities_scope (the (scope_id, kind) composite covers it). v20
    // drops idx_renders_hierarchy / idx_file_run_status_file (no SQL
    // filters by those columns). v21 interns relations endpoints as
    // integers into id_map. WITHOUT ROWID relations was tried for
    // v20 and reverted: fresh DBs measured larger (secondary indexes
    // carry the full PK; clustered inserts land in analysis order).
    // Package DBs are rebuildable
    // caches: an older DB is dropped and the package is re-analyzed once.
    const targetVersion = ANALYSIS_SCHEMA_VERSION;

    if (currentVersion < targetVersion) {
      // Force recreation of affected tables to apply new schema/FK changes
      this.db.exec(`
        DROP TABLE IF EXISTS relations;
        DROP TABLE IF EXISTS id_map;
        DROP TABLE IF EXISTS exports;
        DROP TABLE IF EXISTS renders;
        DROP TABLE IF EXISTS symbols;
        DROP TABLE IF EXISTS var_occurrences;
        DROP TABLE IF EXISTS scopes;
        DROP TABLE IF EXISTS entities;
        DROP TABLE IF EXISTS files;
        DROP TABLE IF EXISTS file_blobs;
        DROP TABLE IF EXISTS file_blocked_vars;
        DROP TABLE IF EXISTS package_dependencies;
        DROP TABLE IF EXISTS packages;
        DROP TABLE IF EXISTS resolve_errors;
        DROP TABLE IF EXISTS file_analysis_errors;
        DROP TABLE IF EXISTS file_run_status;
        DROP TABLE IF EXISTS analysis_runs;
        PRAGMA user_version = ${targetVersion};
      `);
      // All tables dropped: lock in INCREMENTAL auto-vacuum on the empty
      // file so freed pages return instead of becoming freelist.
      this.db.pragma("auto_vacuum = INCREMENTAL");
      this.db.exec("VACUUM;");
    }

    // Drop old views if they exist (they conflict with the new tables)
    const viewNames = ["symbols", "renders"];
    for (const name of viewNames) {
      const info = this.db
        .prepare("SELECT type FROM sqlite_master WHERE name = ?")
        .get(name) as { type: string } | undefined;
      if (info && info.type === "view") {
        this.db.exec(`DROP VIEW ${name}`);
      }
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS packages (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        path TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS package_dependencies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        package_id TEXT NOT NULL,
        dependency_name TEXT NOT NULL,
        dependency_version TEXT NOT NULL,
        is_dev BOOLEAN DEFAULT 0,
        FOREIGN KEY (package_id) REFERENCES packages (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT UNIQUE NOT NULL,
        package_id TEXT,
        hash TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        default_export TEXT,
        star_exports_json TEXT,
        entry_point TEXT,
        -- "index" rows hold imports/exports/declarations/TS types only and
        -- must be deepened before a tool answers deep questions from them.
        analysis_tier TEXT NOT NULL DEFAULT 'full',
        FOREIGN KEY (package_id) REFERENCES packages (id) ON DELETE SET NULL
      );

      -- Lossless per-file rehydration source: the exact getData() JSON that
      -- produced the rows. The row tables serve relational consumers; the
      -- blob serves the workspace merge stream (Commit C of the memory
      -- architecture plan) and file-cache rehydration.
      CREATE TABLE IF NOT EXISTS file_blobs (
        path TEXT PRIMARY KEY,
        data_json TEXT NOT NULL
      );

      -- Block-scoped variables: Scope serialization only covers root and
      -- function-nested variables, so the blob alone cannot restore them.
      -- This table holds the exact getBlockedVars() payloads loadBlockedVars()
      -- consumes, separate from the blob so rehydrated ComponentFile objects
      -- (which flow into graph output) never carry traversal-internal state.
      CREATE TABLE IF NOT EXISTS file_blocked_vars (
        path TEXT PRIMARY KEY,
        data_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS analysis_runs (
        id TEXT PRIMARY KEY,
        package_id TEXT,
        src_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (package_id) REFERENCES packages (id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS file_run_status (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        package_id TEXT,
        file_path TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        file_hash TEXT,
        fingerprint TEXT,
        FOREIGN KEY (run_id) REFERENCES analysis_runs (id) ON DELETE CASCADE,
        FOREIGN KEY (package_id) REFERENCES packages (id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS file_analysis_errors (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        package_id TEXT,
        file_path TEXT NOT NULL,
        stage TEXT NOT NULL,
        error_code TEXT,
        message TEXT NOT NULL,
        line INTEGER,
        column INTEGER,
        stack TEXT,
        parser TEXT,
        file_hash TEXT,
        fingerprint TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES analysis_runs (id) ON DELETE CASCADE,
        FOREIGN KEY (package_id) REFERENCES packages (id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS resolve_errors (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        package_id TEXT,
        file_path TEXT NOT NULL,
        scope_id TEXT,
        entity_id TEXT,
        relation_kind TEXT NOT NULL,
        source_name TEXT,
        source_module TEXT,
        target_hint TEXT,
        resolver_stage TEXT NOT NULL,
        message TEXT NOT NULL,
        loc_line INTEGER,
        loc_column INTEGER,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES analysis_runs (id) ON DELETE CASCADE,
        FOREIGN KEY (package_id) REFERENCES packages (id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS entities (
        id INTEGER PRIMARY KEY,
        scope_id INTEGER NOT NULL,
        kind TEXT NOT NULL, -- 'component', 'hook', 'function', 'class', 'variable', 'import', 'jsx', etc.
        name TEXT, -- The raw name or pattern
        type TEXT, -- 'function', 'data', 'jsx'
        line INTEGER,
        column INTEGER,
        end_line INTEGER,
        end_column INTEGER,
        declaration_kind TEXT, -- 'const', 'let', 'var'
        data_json TEXT,
        FOREIGN KEY (scope_id) REFERENCES scopes (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS scopes (
        id INTEGER PRIMARY KEY,
        file_id INTEGER NOT NULL,
        parent_id INTEGER, -- parent scope (tree placement / ordering)
        parent_ref INTEGER, -- block's semantic parent, for getBlockScopes.parentId
        kind TEXT NOT NULL, -- 'module', 'block'
        entity_id INTEGER, -- the entity that owns this scope (if kind is 'block')
        data_json TEXT, -- e.g. return variable info
        FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS symbols (
        id INTEGER PRIMARY KEY,
        entity_id INTEGER NOT NULL, -- the declaration that produced this symbol
        scope_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        path TEXT, -- JSON path if destructured, e.g. "['test1']"
        is_alias BOOLEAN DEFAULT 0,
        has_default BOOLEAN DEFAULT 0,
        data_json TEXT,
        FOREIGN KEY (scope_id) REFERENCES scopes (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS renders (
        id INTEGER PRIMARY KEY,
        file_id INTEGER NOT NULL,
        parent_entity_id INTEGER NOT NULL, -- referenced entity (e.g. the component or function where this is used)
        parent_render_id INTEGER, -- hierarchy within JSX
        render_index INTEGER NOT NULL,
        tag TEXT NOT NULL,
        symbol_id INTEGER, -- reference to the symbol (if it's a component/hook)
        line INTEGER,
        column INTEGER,
        kind TEXT NOT NULL, -- 'jsx', 'ternary', 'loop', etc.
        data_json TEXT,
        FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS exports (
        id INTEGER PRIMARY KEY,
        scope_id INTEGER NOT NULL, -- module scope
        symbol_id INTEGER, -- the symbol being exported
        entity_id INTEGER, -- for anonymous exports
        name TEXT, -- export name
        is_default BOOLEAN DEFAULT 0,
        export_kind TEXT, -- value | type | component | function | class
        FOREIGN KEY (scope_id) REFERENCES scopes (id) ON DELETE CASCADE
      );

      -- v21: endpoints are INTEGER keys into id_map (text id stored once
      -- per DB instead of in every row + PK autoindex + both secondary
      -- indexes; measured -28.5% whole-DB on the relations-inclusive
      -- prototype). Readers reconstruct text via id_map joins; the
      -- logical contract (string ids) is unchanged above this layer.
      CREATE TABLE IF NOT EXISTS relations (
        file_id INTEGER, -- Optional, for cascading deletes
        from_id INTEGER NOT NULL, -- id_map.n; can be symbol_id or entity_id depending on context
        to_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        line INTEGER,
        column INTEGER,
        data_json TEXT,
        label TEXT, -- displayLabel ?? name extracted at write time (v22; for SQL filtering if data_json is compressed later, #260)
        PRIMARY KEY (from_id, to_id, kind, line, column),
        FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS id_map (
        n INTEGER PRIMARY KEY,
        txt TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_id_map_txt ON id_map (txt);

      -- No idx_entities_scope: idx_entities_scope_kind below serves every
      -- scope_id-only lookup via its (scope_id) prefix, so a standalone
      -- index duplicated a whole b-tree on every insert (dropped in v19).
      -- loadImportTypeRows filters kind IN ('import','type') while walking a
      -- file's scopes. Without the composite index it reads every entity of
      -- every scope and discards most of them (5.7x rows fetched vs kept).
      -- Measured per big package: 2.3s -> 0.25s; index build 0.46s.
      CREATE INDEX IF NOT EXISTS idx_entities_scope_kind ON entities (scope_id, kind);
      CREATE INDEX IF NOT EXISTS idx_scopes_file ON scopes (file_id);
      -- loadUsageRelations walks scopes(parent_id) for every rehydrated file.
      -- Without a persistent index SQLite builds an automatic covering index
      -- per recursive-CTE invocation, which made warm rehydration ~50ms/file
      -- on the 3,931-file fixture (see the index in the schema tests).
      CREATE INDEX IF NOT EXISTS idx_scopes_parent ON scopes (parent_id);
      CREATE INDEX IF NOT EXISTS idx_symbols_scope ON symbols (scope_id);
      CREATE INDEX IF NOT EXISTS idx_symbols_entity ON symbols (entity_id);
      CREATE INDEX IF NOT EXISTS idx_renders_parent ON renders (parent_entity_id);
      -- No idx_renders_hierarchy: no SQL query filters by parent_render_id
      -- (render trees are assembled in JS from per-file loads). Dropped v20.
      CREATE INDEX IF NOT EXISTS idx_renders_file ON renders (file_id);
      CREATE INDEX IF NOT EXISTS idx_exports_scope ON exports (scope_id);
      -- No idx_relations_from: the PRIMARY KEY autoindex on
      -- (from_id, to_id, kind, line, column) already covers from_id-prefix
      -- lookups, and a second b-tree on every insert is pure write cost.
      CREATE INDEX IF NOT EXISTS idx_relations_to ON relations (to_id);
      CREATE INDEX IF NOT EXISTS idx_relations_file ON relations (file_id);
      CREATE INDEX IF NOT EXISTS idx_files_package ON files (package_id);
      CREATE INDEX IF NOT EXISTS idx_package_dependencies_package ON package_dependencies (package_id);
      CREATE INDEX IF NOT EXISTS idx_analysis_runs_package ON analysis_runs (package_id);
      CREATE INDEX IF NOT EXISTS idx_file_run_status_run ON file_run_status (run_id);
      -- No idx_file_run_status_file: nothing selects run status by file_path
      -- (pruning is by run_id above). Dropped v20.
      CREATE INDEX IF NOT EXISTS idx_file_analysis_errors_run ON file_analysis_errors (run_id);
      CREATE INDEX IF NOT EXISTS idx_resolve_errors_run ON resolve_errors (run_id);
    `);
  }


  public beginRun(
    data: Omit<AnalysisRunRow, "finished_at"> & { finished_at?: string | null },
  ) {
    const begin = this.db.transaction(() => {
      this.db
        .prepare(
          `
        INSERT OR REPLACE INTO analysis_runs (id, package_id, src_dir, status, started_at, finished_at)
        VALUES (@id, @package_id, @src_dir, @status, @started_at, @finished_at)
      `,
        )
        .run({
          ...data,
          finished_at: data.finished_at ?? null,
        });

      // Keep only the last KEEP_RUNS runs (the one just inserted included).
      // file_run_status, file_analysis_errors and resolve_errors declare
      // ON DELETE CASCADE on run_id, so they are pruned with their run.
      const staleRuns = this.db
        .prepare(
          "SELECT id FROM analysis_runs ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?",
        )
        .all(KEEP_RUNS) as { id: string }[];
      const deleteRun = this.db.prepare(
        "DELETE FROM analysis_runs WHERE id = ?",
      );
      for (const { id } of staleRuns) {
        deleteRun.run(id);
      }
    });
    begin();
  }

  public finishRun(
    runId: string,
    status: string,
    finishedAt: string = new Date().toISOString(),
  ) {
    this.db
      .prepare(
        "UPDATE analysis_runs SET status = ?, finished_at = ? WHERE id = ?",
      )
      .run(status, finishedAt, runId);
  }

  public markFileStatus(data: {
    id: string;
    run_id: string;
    package_id?: string | null;
    file_path: string;
    status: FileRunStatus;
    started_at: string;
    finished_at?: string | null;
    attempt?: number;
    file_hash?: string | null;
    fingerprint?: string | null;
  }) {
    this.insertFileRunStatusStmt.run({
      ...data,
      package_id: data.package_id ?? null,
      finished_at: data.finished_at ?? null,
      attempt: data.attempt ?? 1,
      file_hash: data.file_hash ?? null,
      fingerprint: data.fingerprint ?? null,
    });
  }

  public recordFileAnalysisError(
    data: Omit<FileAnalysisErrorRow, "created_at"> & { created_at?: string },
  ) {
    this.db
      .prepare(
        `
        INSERT INTO file_analysis_errors
        (id, run_id, package_id, file_path, stage, error_code, message, line, column, stack, parser, file_hash, fingerprint, created_at)
        VALUES (@id, @run_id, @package_id, @file_path, @stage, @error_code, @message, @line, @column, @stack, @parser, @file_hash, @fingerprint, @created_at)
      `,
      )
      .run({
        ...data,
        package_id: data.package_id ?? null,
        error_code: data.error_code ?? null,
        line: data.line ?? null,
        column: data.column ?? null,
        stack: data.stack ?? null,
        parser: data.parser ?? null,
        file_hash: data.file_hash ?? null,
        fingerprint: data.fingerprint ?? null,
        created_at: data.created_at ?? new Date().toISOString(),
      });
  }

  public recordResolveError(
    data: Omit<ResolveErrorRow, "created_at"> & { created_at?: string },
  ) {
    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO resolve_errors
        (id, run_id, package_id, file_path, scope_id, entity_id, relation_kind, source_name, source_module, target_hint, resolver_stage, message, loc_line, loc_column, retry_count, created_at)
        VALUES (@id, @run_id, @package_id, @file_path, @scope_id, @entity_id, @relation_kind, @source_name, @source_module, @target_hint, @resolver_stage, @message, @loc_line, @loc_column, @retry_count, @created_at)
      `,
      )
      .run({
        ...data,
        package_id: data.package_id ?? null,
        scope_id: data.scope_id ?? null,
        entity_id: data.entity_id ?? null,
        source_name: data.source_name ?? null,
        source_module: data.source_module ?? null,
        target_hint: data.target_hint ?? null,
        loc_line: data.loc_line ?? null,
        loc_column: data.loc_column ?? null,
        retry_count: data.retry_count ?? 0,
        created_at: data.created_at ?? new Date().toISOString(),
      });
  }

  public getLatestSuccessfulFileResult(
    filePath: string,
    remember = false,
  ): ComponentFile | undefined {
    return this.loadFileResults(filePath, remember);
  }

  /**
   * Restores the persisted getBlockedVars() payload for a file, or undefined
   * when the file has none. Warm cache hits feed this into
   * ComponentDB.loadBlockedVars so the rehydrated live tree matches the
   * traversal-built one (the blob's var tree excludes block-scoped variables).
   */
  public loadBlockedVarsForFile(
    filePath: string,
  ): Record<string, Record<string, ComponentFileVar>> | undefined {
    const row = this.loadFileBlockedVarsStmt.get(filePath) as
      | { data_json: string | Buffer }
      | undefined;
    if (!row?.data_json) return undefined;
    return JSON.parse(decodeBlobPayload(row.data_json)) as Record<
      string,
      Record<string, ComponentFileVar>
    >;
  }

  private varCacheKey(filePath: string): string {
    return `${this.db.name}\u0000${filePath}`;
  }

  private takeCachedVarBackfill(filePath: string): CachedVarBackfill | undefined {
    const key = this.varCacheKey(filePath);
    const entry = varBackfillCache.get(key);
    if (!entry) return undefined;
    entry.uses -= 1;
    if (entry.uses <= 0) varBackfillCache.delete(key);
    return entry.value;
  }

  private storeVarBackfill(filePath: string, value: CachedVarBackfill): void {
    varBackfillCache.set(this.varCacheKey(filePath), { value, uses: 2 });
    if (varBackfillCache.size > 5000) {
      const oldest = varBackfillCache.keys().next().value;
      if (oldest !== undefined) varBackfillCache.delete(oldest);
    }
  }

  private invalidateVarBackfill(filePath: string): void {
    varBackfillCache.delete(this.varCacheKey(filePath));
    fileResultCache.delete(this.varCacheKey(filePath));
  }

  private rememberFileResult(
    filePath: string,
    value: ComponentFile,
    digest: string,
  ): ComponentFile {
    fileResultCache.set(this.varCacheKey(filePath), {
      value,
      digest,
      uses: 1,
    });
    if (fileResultCache.size > FILE_RESULT_CACHE_LIMIT) {
      const oldest = fileResultCache.keys().next().value;
      if (oldest !== undefined) fileResultCache.delete(oldest);
    }
    return value;
  }

  private getVarRowsForFile(fileId: number): FileVarRows {
    if (!this.varRowsByFile) {
      const byFile = new Map<number, FileVarRows>();
      const rowsFor = (id: number): FileVarRows => {
        let rows = byFile.get(id);
        if (!rows) {
          rows = { entities: [], scopes: [], renders: [] };
          byFile.set(id, rows);
        }
        return rows;
      };

      const entities = this.db
        .prepare(
          "SELECT e.*, s.file_id AS row_file_id FROM entities e JOIN scopes s ON e.scope_id = s.id ORDER BY e.rowid",
        )
        .all() as Array<EntityRow & { row_file_id: number }>;
      for (const row of entities) {
        const { row_file_id, ...entity } = row;
        rowsFor(row_file_id).entities.push(
          this.demapRowIdsLocal(entity, ["id", "scope_id"]) as unknown as EntityRow,
        );
      }

      const scopes = this.db
        .prepare(
          "SELECT id, file_id, parent_id, parent_ref, kind, entity_id, data_json FROM scopes ORDER BY rowid",
        )
        .all() as ScopeRow[];
      for (const row of scopes)
        rowsFor(row.file_id).scopes.push(
          this.demapRowIdsLocal(row, ["id", "parent_id", "parent_ref", "entity_id"]) as unknown as ScopeRow,
        );

      const renders = this.db
        .prepare("SELECT * FROM renders ORDER BY rowid")
        .all() as RenderRow[];
      for (const row of renders)
        rowsFor(row.file_id).renders.push(
          this.demapRowIdsLocal(row, ["id", "parent_entity_id", "parent_render_id", "symbol_id"]) as unknown as RenderRow,
        );

      this.varRowsByFile = byFile;
    }

    return (
      this.varRowsByFile.get(fileId) ?? {
        entities: [],
        scopes: [],
        renders: [],
      }
    );
  }

  /**
   * Rebuild the render tree in the same key order `File.addRender` creates it:
   * id, srcId, instanceId, tag, dependencies, isDependency, loc, parentId?,
   * renderIndex, kind, children. The map is keyed by both render id and
   * instance id because `children` maps are keyed by instanceId.
   */
  private buildRenderMap(
    rows: RenderRow[],
  ): Map<string, ComponentInfoRender> {
    const map = new Map<string, ComponentInfoRender>();
    for (const r of rows) {
      const data = JSON.parse(r.data_json || "{}") as {
        instanceId?: string;
        srcId?: string;
        dependencies?: ComponentInfoRender["dependencies"];
        isDependency?: boolean;
      };
      const instanceId = data.instanceId ?? r.id;
      const render: ComponentInfoRender = {
        id: r.id,
        srcId: data.srcId,
        instanceId,
        tag: r.tag,
        dependencies: data.dependencies ?? [],
        isDependency: data.isDependency,
        loc: { line: r.line ?? 0, column: r.column ?? 0 },
        ...(r.parent_render_id ? { parentId: r.parent_render_id } : {}),
        renderIndex: r.render_index,
        kind: r.kind as ComponentInfoRender["kind"],
        children: {},
      };
      map.set(r.id, render);
      map.set(instanceId, render);
    }
    for (const r of rows) {
      if (!r.parent_render_id) continue;
      const parent = map.get(r.parent_render_id);
      const child = map.get(r.id);
      if (parent && child) parent.children[child.instanceId] = child;
    }
    return map;
  }

  private loadEntityRows(fileId: number): EntityRow[] {
    return (this.loadEntityRowsStmt.all(fileId) as EntityRow[]).map((row) =>
      this.demapRowIdsLocal(row, ["id", "scope_id"]),
    );
  }

  private loadImportTypeRows(fileId: number): EntityRow[] {
    return (this.loadImportTypeRowsStmt.all(fileId) as EntityRow[]).map(
      (row) => this.demapRowIdsLocal(row, ["id", "scope_id"]),
    );
  }

  /**
   * Build the serialized `var` record from rows. The scope graph is the
   * canonical nesting source: a variable belongs to the scope named by
   * `entities.scope_id`, and a function/class owns `scope:block:<id>` for its
   * body. That is exactly the live tree's shape, without needing parent-child
   * relation rows (v15 no longer writes them).
   */
  private buildVarTreeFromRows(
    entities: EntityRow[],
    scopes: ScopeRow[],
    filePath: string,
    renders?: Map<string, ComponentInfoRender>,
  ): Record<string, ComponentFileVar> {
    const moduleScope = scopes.find((scope) => scope.kind === "module");
    if (!moduleScope) return {};

    const entitiesByScope = this.groupVarEntitiesByScope(entities);

    const build = (scopeId: string): Record<string, ComponentFileVar> => {
      const vars: Record<string, ComponentFileVar> = {};
      for (const e of entitiesByScope.get(scopeId) ?? []) {
        const node = this.parseVarEntity(e, filePath, renders);
        if ("var" in node) {
          (node as { var: Record<string, ComponentFileVar> }).var = build(
            `scope:block:${e.id}`,
          );
        }
        vars[e.id] = node;
      }
      return vars;
    };

    return build(moduleScope.id);
  }

  private groupVarEntitiesByScope(
    entities: EntityRow[],
  ): Map<string, EntityRow[]> {
    const byScope = new Map<string, EntityRow[]>();
    for (const e of entities) {
      if (e.kind === "import" || e.kind === "type" || e.kind === "prop") {
        continue;
      }
      const list = byScope.get(e.scope_id);
      if (list) list.push(e);
      else byScope.set(e.scope_id, [e]);
    }
    return byScope;
  }

  /**
   * Durable entity rows carry the variable's serialized getData() form with its
   * recursive fields emptied (`var: {}`, `children: {}`, `render: null`) plus
   * the render ids needed to reattach them. The base fields duplicated by the
   * entity row (`id`, `kind`, `type`, `file`, `declarationKind`, `loc`) are
   * stripped at write time and replayed here in their canonical order, so the
   * rebuilt tree stays byte-identical to the live one. Rows written before that
   * format only carry class metadata, so they fall back to the column-driven
   * shape.
   */
  private parseVarSkeleton(
    dataJson: string,
    entity: EntityRow,
    filePath: string,
    renders?: Map<string, ComponentInfoRender>,
  ): ComponentFileVar {
    const parsed = JSON.parse(dataJson || "{}") as Record<string, unknown>;
    const renderId = parsed.__renderId as string | null | undefined;
    const childrenIds = parsed.__childrenIds as string[] | undefined;
    delete parsed.__renderId;
    delete parsed.__childrenIds;

    const node: Record<string, unknown> = {
      id: entity.id,
      name: parsed.name,
      kind: entity.kind,
      type: entity.type,
      file: filePath,
      hash: parsed.hash,
    };
    if ("parentId" in parsed) node.parentId = parsed.parentId;
    if (entity.declaration_kind) node.declarationKind = entity.declaration_kind;
    if ("dependencies" in parsed) node.dependencies = parsed.dependencies;
    node.loc = { line: entity.line ?? 0, column: entity.column ?? 0 };
    if ("scopeId" in parsed) node.scopeId = parsed.scopeId;
    if ("isStatic" in parsed) node.isStatic = parsed.isStatic;
    if ("memberKind" in parsed) node.memberKind = parsed.memberKind;
    for (const [key, value] of Object.entries(parsed)) {
      if (!(key in node)) node[key] = value;
    }

    if (childrenIds) {
      const children: Record<string, ComponentInfoRender> = {};
      for (const id of childrenIds) {
        const render = renders?.get(id);
        if (render) children[id] = render;
      }
      node.children = children;
    }
    if (renderId !== undefined) {
      node.render = renderId ? (renders?.get(renderId) ?? null) : null;
    }
    return node as unknown as ComponentFileVar;
  }

  private parseVarEntity(
    e: EntityRow,
    filePath: string,
    renders?: Map<string, ComponentInfoRender>,
  ): ComponentFileVar {
    const parsed = JSON.parse(e.data_json || "{}") as Record<string, unknown>;
    if (typeof parsed.hash === "string" && "name" in parsed) {
      return this.parseVarSkeleton(e.data_json || "{}", e, filePath, renders);
    }

    const node: Record<string, unknown> = {
      id: e.id,
      kind: e.kind,
      name:
        e.name && (e.name.startsWith("{") || e.name.startsWith("["))
          ? JSON.parse(e.name)
          : e.name,
      type: e.type,
      loc: { line: e.line ?? 0, column: e.column ?? 0 },
      ...parsed,
    };
    if (e.type === "function" || e.type === "class") {
      node.var = {};
      node.children = {};
      node.scope = {
        start: { line: e.line ?? 0, column: e.column ?? 0 },
        end: { line: e.end_line ?? 0, column: e.end_column ?? 0 },
      };
    } else if (e.type === "jsx") {
      node.children = {};
    }
    return node as unknown as ComponentFileVar;
  }

  /**
   * Rebuild `blockScopes` in the same depth-first order as Scope.getBlockScopes:
   * each scope's nested function bodies first (in variable order), then its
   * direct block children (row order) with their nested content.
   */
  private buildBlockScopesFromRows(
    entities: EntityRow[],
    scopes: ScopeRow[],
  ): ComponentFileBlockScope[] {
    const entitiesByScope = this.groupVarEntitiesByScope(entities);
    const blocksByParent = new Map<string, ScopeRow[]>();
    for (const scope of scopes) {
      if (scope.kind !== "block" || !scope.parent_id) continue;
      const list = blocksByParent.get(scope.parent_id);
      if (list) list.push(scope);
      else blocksByParent.set(scope.parent_id, [scope]);
    }

    const out: ComponentFileBlockScope[] = [];
    const walk = (scopeId: string) => {
      // Nested function/class bodies first, in variable insertion order.
      for (const e of entitiesByScope.get(scopeId) ?? []) {
        const node = JSON.parse(e.data_json || "{}") as { var?: unknown };
        if ("var" in node) walk(`scope:block:${e.id}`);
      }
      for (const block of blocksByParent.get(scopeId) ?? []) {
        const parentId = block.parent_ref ?? undefined;
        out.push({
          id: block.id,
          parentId,
          scope: JSON.parse(block.data_json || "{}"),
        });
        walk(block.id);
      }
    };

    const moduleScope = scopes.find((scope) => scope.kind === "module");
    if (moduleScope) walk(moduleScope.id);
    return out;
  }

  /**
   * Usage occurrences are persisted without `filePath`/`line`/`column`: the
   * row already carries all three (`file_id` joins to `files.path`) and the
   * stripping is undone here, restoring the occurrence's original key order so
   * the rehydrated graph stays byte-identical to the live one.
   */
  private loadUsageRelations(fileId: number): RelationRow[] {
    const rows = this.loadUsageRelationsStmt.all(fileId) as Array<
      RelationRow & { row_file_path: string }
    >;
    return rows.map(({ row_file_path, ...rel }) => {
      if (rel.data_json) {
        const parsed = JSON.parse(decodeRowPayload(rel.data_json)) as Record<string, unknown>;
        if (typeof parsed.usageId === "string") {
          const { usageId, ...rest } = parsed;
          rel.data_json = JSON.stringify({
            usageId,
            filePath: row_file_path,
            line: rel.line,
            column: rel.column,
            ...rest,
          });
        }
      }
      return normaliseRelation(rel);
    });
  }

  public getFileErrorsForRun(runId: string, filePath?: string) {
    const sql = filePath
      ? "SELECT * FROM file_analysis_errors WHERE run_id = ? AND file_path = ?"
      : "SELECT * FROM file_analysis_errors WHERE run_id = ?";
    return this.db
      .prepare(sql)
      .all(
        ...(filePath ? [runId, filePath] : [runId]),
      ) as FileAnalysisErrorRow[];
  }

  public getResolveErrorsForRun(runId: string) {
    return this.db
      .prepare("SELECT * FROM resolve_errors WHERE run_id = ?")
      .all(runId) as ResolveErrorRow[];
  }

  public insertPackage(data: PackageRow) {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO packages (id, name, version, path)
      VALUES (@id, @name, @version, @path)
    `);
    stmt.run(data);
  }

  public insertPackageDependency(data: {
    package_id: string;
    dependency_name: string;
    dependency_version: string;
    is_dev: boolean;
  }) {
    const stmt = this.db.prepare(`
      INSERT INTO package_dependencies (package_id, dependency_name, dependency_version, is_dev)
      VALUES (@package_id, @dependency_name, @dependency_version, @is_dev)
    `);
    stmt.run({
      package_id: data.package_id,
      dependency_name: data.dependency_name,
      dependency_version: data.dependency_version,
      is_dev: data.is_dev ? 1 : 0,
    });
  }

  public clearPackageDependencies(packageId: string) {
    this.db
      .prepare("DELETE FROM package_dependencies WHERE package_id = ?")
      .run(packageId);
  }

  /**
   * Multi-row INSERT OR REPLACE: one statement per chunk instead of one per
   * row. SQLite applies the VALUES rows in order, so a duplicate primary key
   * inside a chunk still keeps the last write, matching the per-row
   * statements this replaces (regression-tested in sqlite-duplicate-key.test).
   */
  private runBatchedInsert(
    table: string,
    columns: readonly string[],
    rows: readonly unknown[][],
  ): void {
    for (let start = 0; start < rows.length; start += BATCH_INSERT_ROWS) {
      const chunk = rows.slice(start, start + BATCH_INSERT_ROWS);
      const key = `${table}:${chunk.length}`;
      let stmt = this.batchInsertStmts.get(key);
      if (!stmt) {
        const placeholder = `(${columns.map(() => "?").join(", ")})`;
        stmt = this.db.prepare(
          `INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES ${Array(chunk.length).fill(placeholder).join(", ")}`,
        );
        this.batchInsertStmts.set(key, stmt);
      }
      stmt.run(chunk.flat());
    }
  }

  private processBatch(fileId: number, batch: DBBatch) {
    // Assign entity ints in batch order FIRST: scopes reference their
    // owning entity, and INTEGER PRIMARY KEY makes int order = rowid
    // order, which loaders rely on to rebuild trees in write order.
    for (const entity of batch.entities) this.internId(entity.id);

    if (batch.scopes.size > 0) {
      const rows: unknown[][] = [];
      for (const scope of batch.scopes) {
        rows.push([
          this.internId(scope.id),
          fileId,
          scope.parent_id ? this.internId(scope.parent_id) : null,
          scope.parent_ref ? this.internId(scope.parent_ref) : null,
          scope.kind,
          scope.entity_id ? this.internId(scope.entity_id) : null,
          scope.data_json || null,
        ]);
      }
      this.runBatchedInsert(
        "scopes",
        [
          "id",
          "file_id",
          "parent_id",
          "parent_ref",
          "kind",
          "entity_id",
          "data_json",
        ],
        rows,
      );
    }

    if (batch.entities.size > 0) {
      const rows: unknown[][] = [];
      for (const entity of batch.entities) {
        const nameStr = !entity.name
          ? ""
          : typeof entity.name === "string"
            ? entity.name
            : getVariableNameKey(entity.name);
        rows.push([
          this.internId(entity.id),
          this.internId(entity.scope_id),
          entity.kind,
          nameStr,
          entity.type || null,
          entity.line ?? null,
          entity.column ?? null,
          entity.end_line ?? null,
          entity.end_column ?? null,
          entity.declaration_kind || null,
          entity.data_json
            ? encodeRowPayload(entity.data_json)
            : entity.metadata
              ? encodeRowPayload(JSON.stringify(entity.metadata))
              : null,
        ]);
      }
      this.runBatchedInsert(
        "entities",
        [
          "id",
          "scope_id",
          "kind",
          "name",
          "type",
          "line",
          "column",
          "end_line",
          "end_column",
          "declaration_kind",
          "data_json",
        ],
        rows,
      );
    }

    if (batch.symbols.size > 0) {
      const rows: unknown[][] = [];
      for (const symbol of batch.symbols) {
        rows.push([
          this.internId(symbol.id),
          this.internId(symbol.entity_id),
          this.internId(symbol.scope_id),
          symbol.name,
          symbol.path || null,
          symbol.is_alias ? 1 : 0,
          symbol.has_default ? 1 : 0,
          symbol.data_json || null,
        ]);
      }
      this.runBatchedInsert(
        "symbols",
        [
          "id",
          "entity_id",
          "scope_id",
          "name",
          "path",
          "is_alias",
          "has_default",
          "data_json",
        ],
        rows,
      );
    }

    if (batch.renders.size > 0) {
      const rows: unknown[][] = [];
      for (const render of batch.renders) {
        rows.push([
          this.internId(render.id),
          fileId,
          this.internId(render.parent_entity_id),
          render.parent_render_id ? this.internId(render.parent_render_id) : null,
          render.render_index,
          render.tag || "unknown",
          render.symbol_id ? this.internId(render.symbol_id) : null,
          render.line ?? null,
          render.column ?? null,
          render.kind,
          render.data_json || null,
        ]);
      }
      this.runBatchedInsert(
        "renders",
        [
          "id",
          "file_id",
          "parent_entity_id",
          "parent_render_id",
          "render_index",
          "tag",
          "symbol_id",
          "line",
          "column",
          "kind",
          "data_json",
        ],
        rows,
      );
    }

    if (batch.exports.size > 0) {
      const rows: unknown[][] = [];
      for (const exp of batch.exports) {
        rows.push([
          this.internId(exp.id),
          this.internId(exp.scope_id),
          exp.symbol_id ? this.internId(exp.symbol_id) : null,
          exp.entity_id ? this.internId(exp.entity_id) : null,
          exp.name || null,
          exp.is_default ? 1 : 0,
          exp.export_kind ?? null,
        ]);
      }
      this.runBatchedInsert(
        "exports",
        [
          "id",
          "scope_id",
          "symbol_id",
          "entity_id",
          "name",
          "is_default",
          "export_kind",
        ],
        rows,
      );
    }

    if (batch.relations.size > 0) {
      const rows: unknown[][] = [];
      for (const rel of batch.relations) {
        rows.push([
          fileId,
          this.internId(rel.from_id),
          this.internId(rel.to_id),
          rel.kind,
          rel.line ?? 0,
          rel.column ?? -1,
          rel.data_json ? encodeRowPayload(rel.data_json) : null,
          this.relationLabel(rel.data_json),
        ]);
      }
      this.runBatchedInsert(
        "relations",
        ["file_id", "from_id", "to_id", "kind", "line", "column", "data_json", "label"],
        rows,
      );
    }
  }

  private idMapReverse: Map<number, string> | undefined;

  /** Load (once) both directions of the id dictionary + next key. */
  private loadIdMap(): Map<string, number> {
    if (!this.idMap) {
      this.idMap = new Map();
      this.idMapReverse = new Map();
      let max = 0;
      const rows = this.db
        .prepare("SELECT n, txt FROM id_map")
        .all() as { n: number; txt: string }[];
      for (const row of rows) {
        this.idMap.set(row.txt, row.n);
        this.idMapReverse.set(row.n, row.txt);
        if (row.n > max) max = row.n;
      }
      this.nextId = max + 1;
    }
    return this.idMap;
  }

  /**
   * Integer id -> text id for loader outputs. Text values pass through
   * (rows inserted by older code/tests before interning existed).
   */
  private demapIdLocal(value: unknown): unknown {
    if (typeof value !== "number") return value;
    this.loadIdMap();
    const hit = this.idMapReverse!.get(value);
    if (hit !== undefined) return hit;
    // Another connection may have interned this id since our map loaded
    // (resident deepen connections beside per-call ones); look it up.
    const row = this.db
      .prepare("SELECT txt FROM id_map WHERE n = ?")
      .get(value) as { txt: string } | undefined;
    if (!row) return value;
    this.idMapReverse!.set(value, row.txt);
    this.idMap!.set(row.txt, value);
    return row.txt;
  }

  private demapRowIdsLocal<T extends object>(row: T, cols: readonly string[]): T {
    const out: Record<string, unknown> = {
      ...(row as Record<string, unknown>),
    };
    for (const col of cols) {
      if (col in out) {
        out[col] =
          col === "data_json" && Buffer.isBuffer(out[col])
            ? decodeRowPayload(out[col] as Buffer)
            : this.demapIdLocal(out[col]);
      }
    }
    if (Buffer.isBuffer(out.data_json)) {
      out.data_json = decodeRowPayload(out.data_json as Buffer);
    }
    return out as T;
  }

  /** displayLabel ?? name out of a relation's data_json, for the label column. */
  private relationLabel(dataJson: unknown): string | null {
    if (!dataJson || typeof dataJson !== "string") return null;
    try {
      const obj = JSON.parse(dataJson) as {
        displayLabel?: unknown;
        name?: unknown;
      };
      const label = obj.displayLabel ?? obj.name;
      return typeof label === "string" ? label : null;
    } catch {
      return null;
    }
  }

  /** Integer key for a text id, inserting a dictionary row when new. */
  private internId(txt: string): number {
    const map = this.loadIdMap();
    const hit = map.get(txt);
    if (hit !== undefined) return hit;
    // Another connection (e.g. a per-call DB beside a resident one) may
    // have interned ids since this map loaded. Adopt existing keys;
    // never reuse a taken key.
    const existing = this.db
      .prepare("SELECT n FROM id_map WHERE txt = ?")
      .get(txt) as { n: number } | undefined;
    if (existing) {
      map.set(txt, existing.n);
      this.idMapReverse!.set(existing.n, txt);
      return existing.n;
    }
    const dbMax = this.db
      .prepare("SELECT COALESCE(MAX(n), 0) AS m FROM id_map")
      .get() as { m: number };
    const n = Math.max(this.nextId, dbMax.m + 1);
    this.nextId = n + 1;
    map.set(txt, n);
    this.idMapReverse!.set(n, txt);
    this.insertIdMapStmt.run(n, txt);
    return n;
  }

  /**
   * Drop dictionary entries no relation references anymore (deleted
   * files' entities). Only relations endpoints use the dictionary in
   * this schema phase, so the anti-join is exact.
   */
  private pruneIdMap(): void {
    this.db.exec(`
      DELETE FROM id_map WHERE n NOT IN (
        SELECT id FROM entities UNION SELECT scope_id FROM entities
        UNION SELECT id FROM scopes UNION SELECT parent_id FROM scopes WHERE parent_id IS NOT NULL
        UNION SELECT parent_ref FROM scopes WHERE parent_ref IS NOT NULL
        UNION SELECT entity_id FROM scopes WHERE entity_id IS NOT NULL
        UNION SELECT id FROM symbols UNION SELECT entity_id FROM symbols UNION SELECT scope_id FROM symbols
        UNION SELECT id FROM renders UNION SELECT parent_entity_id FROM renders
        UNION SELECT parent_render_id FROM renders WHERE parent_render_id IS NOT NULL
        UNION SELECT symbol_id FROM renders WHERE symbol_id IS NOT NULL
        UNION SELECT id FROM exports UNION SELECT scope_id FROM exports
        UNION SELECT symbol_id FROM exports WHERE symbol_id IS NOT NULL
        UNION SELECT entity_id FROM exports WHERE entity_id IS NOT NULL
        UNION SELECT from_id FROM relations UNION SELECT to_id FROM relations)`);
    this.idMap = undefined;
    this.idMapReverse = undefined;
  }

  public deleteFile(filePath: string) {
    const file = this.getFileByPath(filePath);
    if (file) {
      this.db.prepare("DELETE FROM files WHERE id = ?").run(file.id);
    }
    this.deleteFileBlobStmt.run(filePath);
    this.deleteFileBlockedVarsStmt.run(filePath);
    this.varRowsByFile = undefined;
    this.invalidateVarBackfill(filePath);
    this.vacuumIfNeeded();
    this.checkpointWal();
  }

  /**
   * Purge DB rows for files that are no longer present in the given active
   * path set. Cascades clean scopes, entities, relations, renders, etc.
   */
  public deleteStaleFiles(activePaths: Set<string>) {
    const allFilePaths = (
      this.db.prepare("SELECT path FROM files").all() as { path: string }[]
    ).map((row) => row.path);

    const deleteStmt = this.db.prepare("DELETE FROM files WHERE path = ?");
    const purge = this.db.transaction((paths: string[]) => {
      for (const stalePath of paths) {
        deleteStmt.run(stalePath);
      }
    });

    const stale = allFilePaths.filter((p) => !activePaths.has(p));
    if (stale.length > 0) {
      purge(stale);
      for (const stalePath of stale) {
        this.deleteFileBlobStmt.run(stalePath);
        this.deleteFileBlockedVarsStmt.run(stalePath);
        this.invalidateVarBackfill(stalePath);
      }
      this.varRowsByFile = undefined;
      this.pruneIdMap();
      this.vacuumIfNeeded();
      this.checkpointWal();
    }
  }

  public saveFileResults(
    fileData: FileResultWithPackage | File,
    tier: AnalyserTier = "full",
  ) {
    this.saveFileResultsTransaction(fileData, tier);
  }

  /**
   * File paths currently persisted in this db (the `files` table), in rowid
   * order. Cheap enough to call for a whole package: it drives the canonical
   * path map of the workspace merge without loading any file content.
   */
  public getPackageFilePaths(): string[] {
    return (this.selectFilePathsStmt.all() as { path: string }[]).map(
      (row) => row.path,
    );
  }

  /**
   * Persisted change stamps (`fingerprint`, content `hash`) per file path, in
   * one query. The warm discover loop uses these to decide whether a blob
   * parse is even worth doing: a file whose stat fingerprint moved is queued
   * for re-analysis, so parsing its stale blob only to discard it wastes the
   * most expensive step of discover. The hash lets a stat-only change (touch)
   * keep the cached blob exactly as before.
   */
  public getFileCacheStamps(): Map<
    string,
    { fingerprint: string; hash: string; tier: AnalyserTier }
  > {
    const rows = this.selectFileFingerprintsStmt.all() as {
      path: string;
      fingerprint: string;
      hash: string;
      analysis_tier: string;
    }[];
    const stamps = new Map<
      string,
      { fingerprint: string; hash: string; tier: AnalyserTier }
    >();
    for (const row of rows) {
      stamps.set(row.path, {
        fingerprint: row.fingerprint,
        hash: row.hash,
        tier: row.analysis_tier === "index" ? "index" : "full",
      });
    }
    return stamps;
  }

  /**
   * Per-file analysis tier, keyed by path. Tools use this to tell the caller
   * that a file's deep data (render/usage/blocked vars) is absent because only
   * the index tier was built, instead of returning a silently partial answer.
   */
  public getFileTiers(): Map<string, AnalyserTier> {
    const rows = this.db
      .prepare("SELECT path, analysis_tier FROM files")
      .all() as { path: string; analysis_tier: string }[];
    return new Map(
      rows.map((row) => [
        row.path,
        row.analysis_tier === "index" ? ("index" as const) : ("full" as const),
      ]),
    );
  }

  /** Counts of index vs full files, for status/phase output. */
  public getAnalysisTierSummary(): {
    total: number;
    index: number;
    full: number;
  } {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(analysis_tier = 'index') AS index_count FROM files",
      )
      .get() as { total: number; index_count: number | null };
    const index = row.index_count ?? 0;
    return { total: row.total, index, full: row.total - index };
  }

  public saveFileResultsForRun(
    runId: string,
    fileData: FileResultWithPackage | File,
    packageId?: string,
    tier: AnalyserTier = "full",
  ) {
    this.saveFileResults(fileData, tier);
    this.markFileStatus({
      id: `${runId}:${fileData.path}`,
      run_id: runId,
      package_id: packageId ?? fileData.package_id ?? null,
      file_path: fileData.path,
      status: "persisted",
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      file_hash: fileData.hash,
      fingerprint: fileData.fingerPrint,
    });
  }

  /**
   * Persist a whole succeeded-file set in ONE transaction: every file's
   * saveFileResults rows plus its per-file "persisted" file_run_status row.
   * Same rows per file as saveFileResultsForRun, just without the per-file
   * transaction and per-call statement preparation overhead.
   */
  public saveFileResultsBatch(
    files: Array<FileResultWithPackage | File>,
    runId: string,
    packageId?: string,
    tier: AnalyserTier = "full",
  ) {
    if (files.length === 0) return;

    const batch = this.db.transaction(() => {
      for (const fileData of files) {
        this.writeSingleFileResult(fileData, tier);
        const now = new Date().toISOString();
        this.insertFileRunStatusStmt.run({
          id: `${runId}:${fileData.path}`,
          run_id: runId,
          package_id: packageId ?? fileData.package_id ?? null,
          file_path: fileData.path,
          status: "persisted",
          started_at: now,
          finished_at: now,
          attempt: 1,
          file_hash: fileData.hash,
          fingerprint: fileData.fingerPrint,
        });
      }
    });
    batch();
  }

  public loadFileResults(
    filePath: string,
    remember = false,
    options?: { relations?: boolean },
  ): ComponentFile | undefined {
    // Fast path: the blob written alongside the rows. File blobs omit
    // `relations` (the rows are the source of truth), `import`/`tsTypes`
    // (entities rows), and `starExports`/`defaultExport` (files columns), so
    // they are backfilled below, rebuilding the object in getData()'s key
    // order to stay byte-identical to the in-memory graph path. `var` and
    // `blockScopes` normally come straight from the blob; when a blob omits
    // them, the same key-driven path rebuilds them from scope/entity/render/
    // occurrence rows. Complete blobs from older DBs still return unchanged
    // and plain-object blobs keep their verbatim payload.
    const blobRow = this.loadFileBlobStmt.get(filePath) as
      | { data_json: string | Buffer }
      | undefined;
    const blob = blobRow?.data_json
      ? decodeBlobPayload(blobRow.data_json)
      : undefined;
    if (blob) {
      const cacheKey = this.varCacheKey(filePath);
      const memo = fileResultCache.get(cacheKey);
      // Hashing 18KB of JSON per file only pays off when it either validates a
      // memo entry or feeds one; a cold blob is written and read once, so it
      // skips the hash entirely.
      const digest =
        memo || remember ? getDeterministicId(blob) : undefined;
      if (memo && memo.digest === digest) {
        memo.uses -= 1;
        if (memo.uses <= 0) fileResultCache.delete(cacheKey);
        return memo.value;
      }
      const cached = JSON.parse(blob) as ComponentFile;
      // Pre-v17 blobs (and blobs whose renders had no children copy) carry no
      // marker, so the search skips the tree walk entirely.
      if (blob.includes(RENDER_REF_KEY)) {
        restoreAliasedRenders(cached.var, filePath);
      }
      const backfillRelations = cached.relations === undefined;
      const backfillImport = cached.import === undefined;
      const backfillTsTypes = cached.tsTypes === undefined;
      const backfillStarExports = cached.starExports === undefined;
      const backfillDefaultExport = cached.defaultExport === undefined;
      const backfillVar = cached.var === undefined;
      // The workspace merge streams files only to rewrite import/type targets
      // and collect usage edges; it never reads usage relations. Skipping the
      // per-file relation query and its JSON parse is the difference between
      // a ~2s and a ~0.6s merge on the large fixture.
      const includeRelations = options?.relations !== false;
      if (
        backfillRelations ||
        backfillImport ||
        backfillTsTypes ||
        backfillStarExports ||
        backfillDefaultExport ||
        backfillVar
      ) {
        const fileRow = this.getFileByPath(filePath);

        let imports = cached.import;
        let tsTypes = cached.tsTypes;
        if (backfillImport || backfillTsTypes) {
          if (backfillImport) imports = {};
          if (backfillTsTypes) tsTypes = {};
          if (fileRow) {
            // Only import/type rows are needed here; the full entity pass can
            // be tens of MB per package on the blob fast path.
            for (const e of this.loadImportTypeRows(fileRow.id)) {
              if (e.name == null) continue;
              if (e.kind === "import") {
                imports[e.name] = JSON.parse(e.data_json || "{}");
              } else if (e.kind === "type") {
                tsTypes[e.name] = JSON.parse(e.data_json || "{}");
              }
            }
          }
        }

        let varTree = cached.var;
        let blockScopes = cached.blockScopes;
        if (backfillVar) {
          const memo = this.takeCachedVarBackfill(filePath);
          if (memo) {
            varTree = memo.var;
            blockScopes = memo.blockScopes;
          } else {
            const varRows = fileRow
              ? this.getVarRowsForFile(fileRow.id)
              : undefined;
            const entities = varRows?.entities ?? [];
            const scopes = varRows?.scopes ?? [];
            const renderMap = this.buildRenderMap(varRows?.renders ?? []);
            varTree = this.buildVarTreeFromRows(
              entities,
              scopes,
              filePath,
              renderMap,
            );
            const rebuiltBlockScopes = this.buildBlockScopesFromRows(
              entities,
              scopes,
            );
            blockScopes =
              rebuiltBlockScopes.length > 0 ? rebuiltBlockScopes : undefined;
            this.storeVarBackfill(filePath, { var: varTree, blockScopes });
          }
        }

        const relations = backfillRelations
          ? fileRow && includeRelations
            ? this.loadUsageRelations(fileRow.id).map((rel) => ({
                from_id: rel.from_id,
                to_id: rel.to_id,
                kind: rel.kind,
                line: rel.line,
                column: rel.column,
                data_json: rel.data_json ? JSON.parse(decodeRowPayload(rel.data_json)) : null,
              }))
            : []
          : cached.relations;

        const rebuilt: ComponentFile = {
          path: cached.path,
          fingerPrint: cached.fingerPrint,
          hash: cached.hash,
          package_id: cached.package_id,
          import: imports,
          export: cached.export,
          starExports: backfillStarExports
            ? JSON.parse(fileRow?.star_exports_json || "[]")
            : cached.starExports,
          defaultExport: backfillDefaultExport
            ? (fileRow?.default_export ?? null)
            : cached.defaultExport,
          tsTypes,
          var: varTree,
          ...(blockScopes ? { blockScopes } : {}),
          relations,
          ...(cached.entryPoint ? { entryPoint: cached.entryPoint } : {}),
        };
        return remember && digest
          ? this.rememberFileResult(filePath, rebuilt, digest)
          : rebuilt;
      }
      return remember && digest
        ? this.rememberFileResult(filePath, cached, digest)
        : cached;
    }

    const fileRow = this.getFileByPath(filePath);
    if (!fileRow) return undefined;

    const fileId = fileRow.id;
    const varRows = this.getVarRowsForFile(fileId);
    const entities = varRows.entities;
    const scopes = varRows.scopes;
    const exports_ = (
      this.db
        .prepare(
          "SELECT e.* FROM exports e JOIN scopes sc ON e.scope_id = sc.id WHERE sc.file_id = ?",
        )
        .all(fileId) as ExportRow[]
    ).map((row) =>
      this.demapRowIdsLocal(row, ["id", "scope_id", "symbol_id", "entity_id"]),
    );

    const renderMap = this.buildRenderMap(varRows.renders);
    const varTree = this.buildVarTreeFromRows(
      entities,
      scopes,
      fileRow.path,
      renderMap,
    );
    const blockScopes = this.buildBlockScopesFromRows(entities, scopes);

    const result: ComponentFile = {
      path: fileRow.path,
      fingerPrint: fileRow.fingerprint,
      hash: fileRow.hash,
      package_id: fileRow.package_id ?? undefined,
      import: {},
      export: {},
      starExports: JSON.parse(fileRow.star_exports_json || "[]"),
      defaultExport: fileRow.default_export,
      tsTypes: {},
      var: varTree,
      ...(blockScopes.length > 0 ? { blockScopes } : {}),
      relations: this.loadUsageRelations(fileId).map((rel) => ({
        from_id: rel.from_id,
        to_id: rel.to_id,
        kind: rel.kind,
        line: rel.line,
        column: rel.column,
        data_json: rel.data_json ? JSON.parse(decodeRowPayload(rel.data_json)) : null,
      })),
      ...(fileRow.entry_point
        ? { entryPoint: JSON.parse(fileRow.entry_point) }
        : {}),
    };

    // Reconstruct imports
    for (const e of entities.filter((e) => e.kind === "import")) {
      result.import[e.name!] = JSON.parse(e.data_json || "{}");
    }

    // Reconstruct exports
    for (const exp of exports_) {
      if (exp.name == null) continue;

      result.export[exp.name] = {
        id: exp.entity_id || (exp.symbol_id ? exp.symbol_id : ""),
        name: exp.name,
        type: exp.is_default ? "default" : "named",
        exportKind: (exp.export_kind ?? "value") as ComponentFileExport["exportKind"],
      };
    }

    // Reconstruct TS types
    for (const e of entities.filter((e) => e.kind === "type")) {
      if (e.name == null) continue;
      result.tsTypes[e.name] = JSON.parse(e.data_json || "{}");
    }

    return result;
  }

  /**
   * Delete the package-level edges owned by the given files.
   *
   * `saveEdges` is upsert-only and writes `file_id = NULL` rows, so a file
   * whose render tree changes (a deepen, or a re-analysis of an edited file)
   * would otherwise leave its previous edges behind as ghosts. Callers that
   * re-derive a file's edges must delete them first. Rows are attributed to a
   * file through the `from` side (entity/symbol declared in that file), which
   * is exactly how `File.getEdges()` produces them.
   */
  /**
   * Delete the edges a set of files' own analysis derived, so a re-run can
   * replace them instead of upserting over them. `saveEdges` has no delete and
   * edges carry `file_id = NULL`, so an edge the new tree no longer derives
   * (a removed JSX child, a hook that stops resolving) would survive forever.
   *
   * An edge is anchored at the file whose tree produced it, but not always by
   * the same endpoint: a hook edge is `from: the calling variable` (the walked
   * file) and `to: the hook`, while a render edge is
   * `from: rendered entity (possibly defined elsewhere)` and
   * `to: the containing component`. So hook edges are owned by `from_id`, and a
   * render edge belongs to a file if either endpoint is one of its entities.
   */
  public deleteEdgesForFiles(filePaths: readonly string[]): number {
    if (filePaths.length === 0) return 0;

    let deleted = 0;
    const chunkSize = 400;
    for (let i = 0; i < filePaths.length; i += chunkSize) {
      const chunk = filePaths.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const ownedIds = `
        SELECT e.id FROM entities e
        JOIN scopes s ON e.scope_id = s.id
        JOIN files f ON s.file_id = f.id
        WHERE f.path IN (${placeholders})
        UNION
        SELECT sy.id FROM symbols sy
        JOIN scopes s ON sy.scope_id = s.id
        JOIN files f ON s.file_id = f.id
        WHERE f.path IN (${placeholders})
      `;
      const statement = this.db.prepare(`
        DELETE FROM relations
        WHERE file_id IS NULL
          AND (
            (kind = 'hook' AND from_id IN (${ownedIds}))
            OR (
              kind <> 'hook'
              AND (
                from_id IN (${ownedIds})
                OR to_id IN (${ownedIds})
              )
            )
          )
      `);
      const params = [...chunk, ...chunk, ...chunk, ...chunk, ...chunk, ...chunk];
      deleted += statement.run(...params).changes;
    }
    return deleted;
  }

  public saveEdges(edges: DataEdge[]) {
    const transaction = this.db.transaction(
      (edgeList: DataEdge[]) => {
        for (const edge of edgeList) {
          this.upsertEdgeStmt.run(
            this.internId(edge.from),
            this.internId(edge.to),
            edge.label,
            edge.line ?? 0,
            edge.column ?? -1,
            null,
          );
        }
      },
    );
    transaction(edges);
  }

  /**
   * Replace the cross-package `import` relations this package owns. The whole
   * `import` kind is cleared first: a fresh package analysis has just rewritten
   * every other relation, so any `import` row still present is stale (a removed
   * import, or a resolved export id that changed). Rows carry `file_id` so every
   * relation is tied to the importing file and `change_impact` can name that
   * file without an entity row for the synthetic import id.
   */
  public replaceCrossPackageImportRelations(
    relations: readonly CrossPackageImportRelation[],
  ) {
    const deleteAll = this.db.prepare(
      "DELETE FROM relations WHERE kind = 'import'",
    );
    const selectFileId = this.db.prepare("SELECT id FROM files WHERE path = ?");
    const transaction = this.db.transaction(
      (rows: readonly CrossPackageImportRelation[]) => {
        deleteAll.run();
        for (const row of rows) {
          const fileRow = selectFileId.get(row.sourceFilePath) as
            | { id: number }
            | undefined;
          this.insertRelationStmt.run(
            fileRow?.id ?? null,
            this.internId(row.fromId),
            this.internId(row.toId),
            "import",
            0,
            -1,
            null,
          );
        }
      },
    );
    transaction(relations);
  }
}
