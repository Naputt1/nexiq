import path from "node:path";
import { minimatch } from "minimatch";
import type Database from "better-sqlite3";

import { isTestFile } from "./testFile.js";

/**
 * `find_unused_exports` core. Conservative, candidate-based: an export is only
 * reported when the graph holds no evidence of a consumer. Dynamic `import()`
 * targets are read from `dynamic-import` relations and suppressed as
 * candidates, but aliased default imports and runtime lookups are still
 * invisible, so every result is `completeness: "partial"` by construction.
 */

export type UnusedExportConfidence = "high" | "medium" | "low";

export interface UnusedExportCandidate {
  exportName: string;
  symbolId: string;
  kind: string;
  file: string;
  line: number | null;
  packageName?: string;
  confidence: UnusedExportConfidence;
  reason: string;
}

export interface UnusedExportFile {
  file: string;
  packageName: string;
  exports: string[];
}

export interface UnusedExportsResult {
  candidates: UnusedExportCandidate[];
  total: number;
  truncated: boolean;
  completeness: "partial";
  partialReason: string;
  files?: UnusedExportFile[];
}

/** A package DB (or the root DB) plus the package it belongs to. */
export interface UnusedExportSource {
  db: Database.Database;
  dbPath: string;
  packageName: string;
  mapFile: (file: string) => string;
}

export interface UnusedExportsOptions {
  packageName?: string;
  includeFiles?: boolean;
  includeTypes?: boolean;
  limit?: number;
  exclude?: string[];
  /** `nexiq.config.json` `entry`, project-relative. */
  entry?: string;
  /** `nexiq.config.json` `analysisPaths`, project-relative roots. */
  analysisPaths?: string[];
}

const USAGE_KINDS = [
  "usage-read",
  "usage-call",
  "usage-render-call",
  "usage-write",
];

const USAGE_KINDS_SQL = USAGE_KINDS.map((kind) => `'${kind}'`).join(", ");

/**
 * Default exports of framework entry conventions are loaded by the framework,
 * not by graph-visible imports. Only default exports are excluded: a named
 * export in the same file is still a normal candidate.
 */
const FRAMEWORK_ENTRY_GLOBS = [
  "**/pages/**/*.{ts,tsx,js,jsx,mjs,cjs}",
  "**/app/**/{page,layout,template,loading,error,global-error,not-found,route}.{ts,tsx,js,jsx,mjs,cjs}",
  "**/*.stories.{ts,tsx,js,jsx}",
  "**/*.config.{ts,js,mjs,cjs}",
];

const INDEX_EXTENSIONS = ["ts", "tsx", "js", "jsx", "mjs", "cjs"];


function normalizePath(filePath: string): string {
  return "/" + filePath.replace(/^\.?\/*/, "").replace(/\\/g, "/");
}

function lineOrNull(line: number | null | undefined): number | null {
  if (line == null || line <= 0) return null;
  return line;
}

function isTypeOnly(row: ExportRow): boolean {
  return row.export_kind === "type" || row.entity_kind === "type";
}

interface ExportRow {
  export_id: string;
  export_name: string | null;
  is_default: number;
  export_kind: string | null;
  entity_id: string | null;
  symbol_id: string | null;
  entity_kind: string | null;
  line: number | null;
  column: number | null;
  file: string;
  entity_file: string | null;
}

interface EntityEvidence {
  incoming_uses: number;
  outgoing_renders: number;
}

interface ExportGroup {
  key: string;
  source: UnusedExportSource;
  evidenceId: string;
  rows: ExportRow[];
}

function rowFile(source: UnusedExportSource, row: ExportRow): string {
  return normalizePath(source.mapFile(row.entity_file ?? row.file));
}

function readExportRows(source: UnusedExportSource): ExportRow[] {
  return source.db
    .prepare(
      `
      SELECT ex.id AS export_id, ex.name AS export_name,
             ex.is_default AS is_default, ex.export_kind AS export_kind,
             ex.entity_id AS entity_id, ex.symbol_id AS symbol_id,
             e.kind AS entity_kind, e.line AS line, e."column" AS column,
             f.path AS file, ef.path AS entity_file
      FROM exports ex
      JOIN scopes sc ON sc.id = ex.scope_id
      JOIN files f ON f.id = sc.file_id
      LEFT JOIN entities e ON e.id = ex.entity_id
      LEFT JOIN scopes es ON es.id = e.scope_id
      LEFT JOIN files ef ON ef.id = es.file_id
      ORDER BY f.path, ex.name
    `,
    )
    .all() as ExportRow[];
}

function readUsedNames(source: UnusedExportSource, into: Set<string>): void {
  const rows = source.db
    .prepare(
      `
      SELECT DISTINCT json_extract(data_json, '$.displayLabel') AS name
      FROM relations
      WHERE kind IN (${USAGE_KINDS_SQL})
        AND json_extract(data_json, '$.displayLabel') IS NOT NULL
    `,
    )
    .all() as Array<{ name: string }>;
  for (const row of rows) into.add(row.name);
}

function readEntryPoints(source: UnusedExportSource): string[] {
  const rows = source.db
    .prepare("SELECT path FROM files WHERE entry_point IS NOT NULL")
    .all() as Array<{ path: string }>;
  return rows.map((row) => normalizePath(source.mapFile(row.path)));
}

/**
 * Evidence is accumulated across every DB, not only the candidate's package:
 * a cross-package consumer is recorded in the *importing* package's DB, in the
 * same direction merged `import` edges use — `from_id` is the consumed export,
 * `to_id` the importing file's `symbol:import:` id.
 */
function buildEvidenceReader(sources: readonly UnusedExportSource[]) {
  const statements = sources.map((source) =>
    source.db.prepare(
      `
      SELECT
        (SELECT COUNT(*) FROM relations
         WHERE kind NOT IN ('parent-child', 're-export', 'render')
           AND (to_id = ? OR (kind = 'import' AND from_id = ?)))
          AS incoming_uses,
        (SELECT COUNT(*) FROM relations
         WHERE from_id = ? AND kind = 'render')
          AS outgoing_renders
    `,
    ),
  );
  return (evidenceId: string): EntityEvidence => {
    let incoming_uses = 0;
    let outgoing_renders = 0;
    for (const statement of statements) {
      const row = statement.get(
        evidenceId,
        evidenceId,
        evidenceId,
      ) as EntityEvidence;
      incoming_uses += row.incoming_uses;
      outgoing_renders += row.outgoing_renders;
    }
    return { incoming_uses, outgoing_renders };
  };
}

/**
 * Files named by a dynamic `import()` anywhere in this DB. A dynamic import has
 * no static binding, so every export of the target file is treated as possibly
 * consumed rather than reported unused.
 */
function buildDynamicImportTargetReader(source: UnusedExportSource) {
  const statement = source.db.prepare(
    "SELECT DISTINCT to_id FROM relations WHERE kind = 'dynamic-import'",
  );
  return (): Set<string> => {
    const rows = statement.all() as Array<{ to_id: string }>;
    return new Set(
      rows.map((row) => normalizePath(source.mapFile(row.to_id))),
    );
  };
}

function buildBarrelReader(source: UnusedExportSource) {
  const statement = source.db.prepare(
    `
    SELECT DISTINCT f.path AS file
    FROM relations r
    JOIN files f ON f.id = r.file_id
    WHERE r.kind = 're-export' AND r.to_id = ?
  `,
  );
  return (evidenceId: string): Set<string> => {
    const rows = statement.all(evidenceId) as Array<{ file: string }>;
    return new Set(
      rows.map((row) => normalizePath(source.mapFile(row.file))),
    );
  };
}

function entryFilesFromConfig(options: UnusedExportsOptions): Set<string> {
  const entryFiles = new Set<string>();
  if (options.entry) entryFiles.add(normalizePath(options.entry));
  for (const root of options.analysisPaths ?? []) {
    if (/\.[a-z0-9]+$/i.test(root)) {
      entryFiles.add(normalizePath(root));
      continue;
    }
    const base = normalizePath(root).replace(/\/+$/, "");
    for (const ext of INDEX_EXTENSIONS) {
      entryFiles.add(`${base}/index.${ext}`);
      entryFiles.add(`${base}/src/index.${ext}`);
    }
  }
  return entryFiles;
}

function matchesGlob(file: string, glob: string): boolean {
  const withoutLeadingSlash = file.replace(/^\/+/, "");
  return (
    minimatch(withoutLeadingSlash, glob, { dot: true, nocase: true }) ||
    minimatch(file, glob, { dot: true, nocase: true }) ||
    minimatch(path.basename(file), glob, { dot: true, nocase: true })
  );
}

function matchesFrameworkEntry(file: string): boolean {
  return FRAMEWORK_ENTRY_GLOBS.some((glob) => matchesGlob(file, glob));
}

function emptyResult(partialReason: string, includeFiles: boolean): UnusedExportsResult {
  return {
    candidates: [],
    total: 0,
    truncated: false,
    completeness: "partial",
    partialReason,
    ...(includeFiles ? { files: [] } : {}),
  };
}

export function findUnusedExportCandidates(
  allSources: UnusedExportSource[],
  options: UnusedExportsOptions = {},
): UnusedExportsResult {
  const includeFiles = options.includeFiles ?? false;
  const includeTypes = options.includeTypes ?? true;
  const limit = Math.max(0, Math.floor(options.limit ?? 100));

  const sources = options.packageName
    ? allSources.filter((source) => source.packageName === options.packageName)
    : allSources;
  if (options.packageName && sources.length === 0) {
    return emptyResult(
      `No analysed package named "${options.packageName}"; call get_workspace_info for package names.`,
      includeFiles,
    );
  }

  const usedNames = new Set<string>();
  const entryFiles = entryFilesFromConfig(options);
  const groups = new Map<string, ExportGroup>();

  // Usage evidence spans every DB. Only the candidate set is package-scoped;
  // filtering the sources before collecting evidence is what made exports
  // imported by another package look unused (issue #107).
  for (const source of allSources) {
    readUsedNames(source, usedNames);
  }

  for (const source of sources) {
    for (const entryPoint of readEntryPoints(source)) {
      entryFiles.add(entryPoint);
    }
    for (const row of readExportRows(source)) {
      if (!row.export_name) continue;
      const evidenceId = row.entity_id ?? row.symbol_id ?? row.export_id;
      const key = `${source.dbPath}\u0000${row.entity_id ?? row.export_id}`;
      const group = groups.get(key);
      if (group) {
        group.rows.push(row);
      } else {
        groups.set(key, {
          key,
          source,
          evidenceId,
          rows: [row],
        });
      }
    }
  }

  const candidates: UnusedExportCandidate[] = [];
  const readEvidence = buildEvidenceReader(allSources);
  const barrelReaders = new Map<
    UnusedExportSource,
    ReturnType<typeof buildBarrelReader>
  >();
  const dynamicImportTargets = new Map<UnusedExportSource, Set<string>>();
  const fileStats = new Map<
    string,
    { file: string; packageName: string; total: number; unused: number; exports: string[] }
  >();

  for (const group of groups.values()) {
    const sortedRows = [...group.rows];
    let readBarrels = barrelReaders.get(group.source);
    if (!readBarrels) {
      readBarrels = buildBarrelReader(group.source);
      barrelReaders.set(group.source, readBarrels);
    }
    const barrelFiles = readBarrels(group.evidenceId);
    const evidence = readEvidence(group.evidenceId);

    // The declaration row (not the barrel's re-export row) is what a cleanup
    // would touch, so prefer non-barrel rows as the representative.
    sortedRows.sort((a, b) => {
      const aFile = rowFile(group.source, a);
      const bFile = rowFile(group.source, b);
      const aBarrel = barrelFiles.has(aFile);
      const bBarrel = barrelFiles.has(bFile);
      if (aBarrel !== bBarrel) return aBarrel ? 1 : -1;
      if (a.is_default !== b.is_default) return a.is_default - b.is_default;
      if (aFile !== bFile) return aFile.localeCompare(bFile);
      return (a.export_name ?? "").localeCompare(b.export_name ?? "");
    });

    const rep = sortedRows[0]!;
    // Rows without a name are filtered before grouping.
    const repName = rep.export_name!;
    const repFile = rowFile(group.source, rep);
    const stat = fileStats.get(repFile) ?? {
      file: repFile,
      packageName: group.source.packageName,
      total: 0,
      unused: 0,
      exports: [],
    };
    stat.total += 1;
    fileStats.set(repFile, stat);

    // With types out of scope, a type-only export is not a candidate but it
    // still stops its file from being reported as "all exports unused".
    if (!includeTypes && group.rows.every(isTypeOnly)) continue;

    const names = [
      ...new Set(
        group.rows
          .map((row) => row.export_name)
          .filter((name): name is string => name !== null),
      ),
    ];
    const used =
      names.some((name) => usedNames.has(name)) ||
      evidence.outgoing_renders > 0 ||
      evidence.incoming_uses > 0;

    if (used) continue;

    // A dynamic import resolves to a file, not a named export; suppress any
    // candidate whose declaration file is one of those targets.
    let dynamicTargets = dynamicImportTargets.get(group.source);
    if (!dynamicTargets) {
      dynamicTargets = buildDynamicImportTargetReader(group.source)();
      dynamicImportTargets.set(group.source, dynamicTargets);
    }
    const dynamicallyImported = sortedRows.some((row) =>
      dynamicTargets.has(rowFile(group.source, row)),
    );
    if (dynamicallyImported) continue;

    const excluded =
      isTestFile(repFile) ||
      (options.exclude ?? []).some((glob) => matchesGlob(repFile, glob));
    if (excluded) continue;

    if (rep.is_default === 1) {
      if (entryFiles.has(repFile)) continue;
      if (matchesFrameworkEntry(repFile)) continue;
    }

    const confidence: UnusedExportConfidence =
      barrelFiles.size > 0 ? "medium" : rep.is_default === 1 ? "low" : "high";
    const reason =
      confidence === "medium"
        ? `Re-exported from ${describeBarrel(barrelFiles)}; unused at its declaration, but barrel consumers may still resolve it.`
        : confidence === "low"
          ? "Default export: aliased default imports are not resolved to this name, so usage evidence may be missing."
          : "No incoming graph relations or usage references for this export.";

    stat.unused += 1;
    stat.exports.push(repName);
    candidates.push({
      exportName: repName,
      symbolId: rep.symbol_id ?? rep.entity_id ?? rep.export_id,
      kind: rep.entity_kind ?? rep.export_kind ?? "unknown",
      file: repFile,
      line: lineOrNull(rep.line),
      packageName: group.source.packageName,
      confidence,
      reason,
    });
  }

  candidates.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) {
      if (a.line == null) return 1;
      if (b.line == null) return -1;
      return a.line - b.line;
    }
    return a.exportName.localeCompare(b.exportName);
  });

  const total = candidates.length;
  const truncated = total > limit;
  const visible = truncated ? candidates.slice(0, limit) : candidates;

  const files = includeFiles
    ? [...fileStats.values()]
        .filter((stat) => stat.total > 0 && stat.unused === stat.total)
        .map((stat) => ({
          file: stat.file,
          packageName: stat.packageName,
          exports: [...stat.exports].sort(),
        }))
        .sort((a, b) => a.file.localeCompare(b.file))
    : undefined;

  const truncatedNote = truncated
    ? ` Showing ${limit} of ${total} candidates; raise limit for the rest.`
    : "";
  const partialReason =
    "Unused-export detection is candidate-based: dynamic import() targets are read from graph relations and suppressed, but aliased default imports and runtime/string-based lookups are not modelled, so verify each candidate with grep_search before deleting." +
    truncatedNote;

  return {
    candidates: visible,
    total,
    truncated,
    completeness: "partial",
    partialReason,
    ...(files ? { files } : {}),
  };
}

function describeBarrel(files: Set<string>): string {
  const [first] = [...files].sort();
  return files.size === 1 && first ? `barrel ${first}` : `${files.size} barrels`;
}
