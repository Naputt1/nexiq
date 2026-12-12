/**
 * Opt-in measurement instrumentation for MCP tool file coverage.
 *
 * Enabled only when `NEXIQ_TRACE_FILES=1`. It records the repo-relative file
 * paths whose analysis rows are read while a tool call runs, so the cost of a
 * two-tier (index + deepen-on-read) analyser can be measured against a real
 * session instead of guessed. When the flag is unset every function returns
 * immediately and no process handler is installed.
 */
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";

const TRACE_ENV = "NEXIQ_TRACE_FILES";
const TRACE_OUT_ENV = "NEXIQ_TRACE_FILES_OUT";

export interface FileTraceCall {
  tool: string;
  files: string[];
  /** Size of the union after this call finished. */
  unionSize: number;
}

export interface FileTraceSummary {
  enabled: boolean;
  calls: FileTraceCall[];
  distinctFiles: number;
  files: string[];
}

interface ActiveTrace {
  tool: string;
  files: Set<string>;
}

let active: ActiveTrace | null = null;
const calls: FileTraceCall[] = [];
const union = new Set<string>();

export function isFileTraceEnabled(): boolean {
  return process.env[TRACE_ENV] === "1";
}

/** Normalize a DB or caller path to a repo-relative path with one slash. */
function canonical(file: string, prefix = ""): string {
  const relative = file.replace(/\\/g, "/").replace(/^\/+/, "");
  const base = prefix.replace(/\\/g, "/").replace(/\/+$/, "");
  return `${base}/${relative}`;
}

/**
 * Record one file whose analysis data was read. `prefix` places a
 * package-relative DB path under its workspace package (e.g. `/packages/web`).
 */
export function recordFile(file: unknown, prefix = ""): void {
  if (!isFileTraceEnabled() || !active) return;
  if (typeof file !== "string" || file.length === 0) return;
  active.files.add(canonical(file, prefix));
}

/** Run one MCP tool call under a fresh trace and append its summary. */
export async function withToolTrace<T>(
  tool: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!isFileTraceEnabled()) return fn();

  const previous = active;
  const trace: ActiveTrace = { tool, files: new Set() };
  active = trace;
  try {
    return await fn();
  } finally {
    active = previous;
    for (const file of trace.files) union.add(file);
    calls.push({
      tool,
      files: [...trace.files].sort(),
      unionSize: union.size,
    });
  }
}

export function getFileTraceSummary(): FileTraceSummary {
  const files = [...union].sort();
  return {
    enabled: isFileTraceEnabled(),
    calls: calls.map((call) => ({ ...call, files: [...call.files] })),
    distinctFiles: files.length,
    files,
  };
}

export function resetFileTrace(): void {
  calls.length = 0;
  union.clear();
}

function traceOutputPath(): string {
  const configured = process.env[TRACE_OUT_ENV];
  if (configured && configured.length > 0) return configured;
  return path.join(process.cwd(), ".nexiq-file-trace.json");
}

/** Write the current summary. Returns the path written, or null when inert. */
export function writeFileTrace(outPath = traceOutputPath()): string | null {
  if (!isFileTraceEnabled()) return null;
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(getFileTraceSummary(), null, 2));
    return outPath;
  } catch {
    return null;
  }
}

if (isFileTraceEnabled()) {
  process.once("exit", () => {
    writeFileTrace();
  });
}

/**
 * Queries that read per-file analysis detail (as opposed to the `files`
 * listing, which is index-only). Only these results are scanned for paths.
 */
const DETAIL_SQL =
  /\b(?:entities|scopes|symbols|renders|relations|exports|file_blobs|file_results|imports|package_export_index)\b/i;

const tracedDatabases = new WeakSet<Database.Database>();
const originalPrepare = new WeakMap<
  Database.Database,
  (sql: string) => Database.Statement
>();
const filePathStatements = new WeakMap<Database.Database, Database.Statement>();
const databasePrefixes = new WeakMap<Database.Database, string>();

const TRACED_STATEMENT = Symbol("nexiqFileTraceStatement");

interface TraceableStatement extends Database.Statement {
  [TRACED_STATEMENT]?: boolean;
}

/**
 * Observe row reads on a SQLite handle. `prefix` converts this DB's file paths
 * (relative to its analysis root) into repo-relative paths. Safe to call more
 * than once per handle; later calls with the same handle are ignored.
 */
export function instrumentDatabase(
  db: Database.Database,
  prefix = "",
): void {
  if (!isFileTraceEnabled() || tracedDatabases.has(db)) return;
  tracedDatabases.add(db);
  databasePrefixes.set(db, prefix);

  const prepare = db.prepare.bind(db);
  originalPrepare.set(db, prepare);
  const target = db as unknown as {
    prepare: (sql: string) => Database.Statement;
  };
  target.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (!DETAIL_SQL.test(sql)) return statement;
    return instrumentStatement(db, statement);
  };
}

function instrumentStatement(
  db: Database.Database,
  statement: Database.Statement,
): Database.Statement {
  const target = statement as TraceableStatement;
  if (target[TRACED_STATEMENT]) return statement;
  target[TRACED_STATEMENT] = true;

  const all = statement.all.bind(statement);
  statement.all = ((...args: unknown[]) => {
    const rows = all(...args);
    scanRows(db, rows);
    return rows;
  }) as Database.Statement["all"];

  const get = statement.get.bind(statement);
  statement.get = ((...args: unknown[]) => {
    const row = get(...args);
    scanRow(db, row);
    return row;
  }) as Database.Statement["get"];

  const iterate = statement.iterate.bind(statement);
  statement.iterate = ((...args: unknown[]) => {
    const source = iterate(...args) as IterableIterator<unknown>;
    return (function* () {
      for (const row of source) {
        scanRow(db, row);
        yield row;
      }
    })();
  }) as Database.Statement["iterate"];

  return statement;
}

function scanRows(db: Database.Database, rows: unknown): void {
  if (!active || !Array.isArray(rows)) return;
  for (const row of rows) scanRow(db, row);
}

const PATH_KEY = /(^|_)(file|path)(_?name)?$/i;
const FILE_ID_KEY = /(^|_)file_id$/i;

function scanRow(db: Database.Database, row: unknown): void {
  if (!active || row === null || typeof row !== "object") return;
  if (Array.isArray(row)) return;

  const prefix = databasePrefixes.get(db) ?? "";
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    if (typeof value === "string" && PATH_KEY.test(key)) {
      // Analysis paths are repo- or package-relative and leading-slash
      // normalized. Import specifiers and package labels are not.
      if (value.startsWith("/")) recordFile(value, prefix);
    } else if (typeof value === "number" && FILE_ID_KEY.test(key)) {
      const file = pathForFileId(db, value);
      if (file) recordFile(file, prefix);
    }
  }
}

/** Resolve `file_id` to a path without going through the traced statement. */
function pathForFileId(
  db: Database.Database,
  id: number,
): string | undefined {
  let statement = filePathStatements.get(db);
  if (!statement) {
    const prepare = originalPrepare.get(db);
    if (!prepare) return undefined;
    statement = prepare("SELECT path FROM files WHERE id = ?");
    filePathStatements.set(db, statement);
  }
  const row = statement.get(id) as { path?: string } | undefined;
  return row?.path;
}
