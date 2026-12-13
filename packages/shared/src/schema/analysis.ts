import type { Database } from "better-sqlite3";

/**
 * Version of the analyser source schema that graph consumers can read.
 *
 * Bump this whenever a contract table or required column changes. The analyser
 * persists the same value in `PRAGMA user_version`; the desktop app rejects a
 * cached database from a different version instead of silently reading a
 * partial schema.
 */
export const ANALYSIS_SCHEMA_VERSION = 22; // v22: entities/scopes/symbols/renders/exports ids are INTEGER keys into id_map; relations gain a label column. v21: relations endpoints interned.

/** Source tables every graph view consumer must be able to read. */
export const ANALYSIS_SOURCE_TABLES = [
  "packages",
  "files",
  "scopes",
  "entities",
  "symbols",
  "renders",
  "exports",
  "relations",
] as const;

export type AnalysisSourceTable = (typeof ANALYSIS_SOURCE_TABLES)[number];

/**
 * Required columns per contract table. Consumers may copy extra columns, but
 * a missing required column is a schema mismatch, not an optional feature.
 */
export const ANALYSIS_SOURCE_COLUMNS = {
  packages: ["id", "name", "version", "path"],
  files: [
    "id",
    "path",
    "package_id",
    "hash",
    "fingerprint",
    "default_export",
    "star_exports_json",
    "entry_point",
    "analysis_tier",
  ],
  scopes: [
    "id",
    "file_id",
    "parent_id",
    "parent_ref",
    "kind",
    "entity_id",
    "data_json",
  ],
  entities: [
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
  symbols: [
    "id",
    "entity_id",
    "scope_id",
    "name",
    "path",
    "is_alias",
    "has_default",
    "data_json",
  ],
  renders: [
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
  exports: [
    "id",
    "scope_id",
    "symbol_id",
    "entity_id",
    "name",
    "is_default",
    "export_kind",
  ],
  relations: ["file_id", "from_id", "to_id", "kind", "line", "column", "data_json", "label"],
} as const satisfies Record<AnalysisSourceTable, readonly string[]>;

/**
 * Contract table DDL. Intentionally has no indexes and no data: consumers use
 * it to create an empty staging database, while the analyser keeps its own
 * indexes and migration policy.
 */
export const ANALYSIS_SOURCE_DDL = `
  CREATE TABLE IF NOT EXISTS packages (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    path TEXT NOT NULL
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
    analysis_tier TEXT NOT NULL DEFAULT 'full',
    FOREIGN KEY (package_id) REFERENCES packages (id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS scopes (
    id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL,
    parent_id TEXT,
    parent_ref TEXT,
    kind TEXT NOT NULL,
    entity_id TEXT,
    data_json TEXT,
    FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT,
    type TEXT,
    line INTEGER,
    column INTEGER,
    end_line INTEGER,
    end_column INTEGER,
    declaration_kind TEXT,
    data_json TEXT,
    FOREIGN KEY (scope_id) REFERENCES scopes (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS symbols (
    id TEXT PRIMARY KEY,
    entity_id TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT,
    is_alias BOOLEAN DEFAULT 0,
    has_default BOOLEAN DEFAULT 0,
    data_json TEXT,
    FOREIGN KEY (scope_id) REFERENCES scopes (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS renders (
    id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL,
    parent_entity_id TEXT NOT NULL,
    parent_render_id TEXT,
    render_index INTEGER NOT NULL,
    tag TEXT NOT NULL,
    symbol_id TEXT,
    line INTEGER,
    column INTEGER,
    kind TEXT NOT NULL,
    data_json TEXT,
    FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS exports (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    symbol_id TEXT,
    entity_id TEXT,
    name TEXT,
    is_default BOOLEAN DEFAULT 0,
    export_kind TEXT,
    FOREIGN KEY (scope_id) REFERENCES scopes (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS relations (
    file_id INTEGER,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    line INTEGER,
    column INTEGER,
    data_json TEXT,
    label TEXT,
    PRIMARY KEY (from_id, to_id, kind, line, column),
    FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
  );
`;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQLite identifier: ${name}`);
  }
  return name;
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Read `PRAGMA user_version` for `main`, `source`, or an attached package. */
export function readAnalysisSchemaVersion(
  db: Database,
  schema = "main",
): number {
  const row = db
    .prepare(`PRAGMA ${identifier(schema)}.user_version`)
    .get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

/**
 * Create the contract tables in an empty database (the desktop app's staging
 * database) and mark it with the current contract version.
 */
export function createAnalysisSourceTables(db: Database): void {
  db.exec(ANALYSIS_SOURCE_DDL);
  db.pragma(`user_version = ${ANALYSIS_SCHEMA_VERSION}`);
}

/**
 * Fail loudly when a cached analyser database is older, newer, or missing a
 * required contract column. Consumers must not silently copy a subset.
 */
export function assertAnalysisSourceSchema(db: Database, schema = "main"): void {
  const schemaName = identifier(schema);
  const version = readAnalysisSchemaVersion(db, schemaName);
  if (version > ANALYSIS_SCHEMA_VERSION) {
    throw new Error(
      `Analysis schema ${schemaName} is v${version}, newer than supported v${ANALYSIS_SCHEMA_VERSION}. Update Nexiq or re-analyse the project.`,
    );
  }
  if (version > 0 && version < ANALYSIS_SCHEMA_VERSION) {
    throw new Error(
      `Analysis schema ${schemaName} is v${version}, older than required v${ANALYSIS_SCHEMA_VERSION}. Re-analyse the project.`,
    );
  }

  const present = new Set(
    (
      db
        .prepare(
          `SELECT name FROM ${schemaName}.sqlite_master WHERE type IN ('table','view')`,
        )
        .all() as { name: string }[]
    ).map((row) => row.name),
  );

  for (const table of ANALYSIS_SOURCE_TABLES) {
    if (!present.has(table)) {
      throw new Error(
        `Analysis schema ${schemaName} is missing table "${table}" (v${ANALYSIS_SCHEMA_VERSION}). Re-analyse the project.`,
      );
    }
    const columns = new Set(
      (
        db
          .prepare(`PRAGMA ${schemaName}.table_info(${quote(table)})`)
          .all() as { name: string }[]
      ).map((row) => row.name),
    );
    for (const column of ANALYSIS_SOURCE_COLUMNS[table]) {
      if (!columns.has(column)) {
        throw new Error(
          `Analysis schema ${schemaName}.${table} is missing column "${column}" (v${ANALYSIS_SCHEMA_VERSION}). Re-analyse the project.`,
        );
      }
    }
  }
}
