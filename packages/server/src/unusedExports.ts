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

/** Where the exported entity is declared, as a cleanup would edit it. */
export interface UnusedExportDeclarationSite {
  file: string;
  line: number | null;
  column: number | null;
  kind: string;
  name: string;
}

/**
 * The negative-result audit trail for one candidate. `relationsChecked` is the
 * number of incoming relation rows examined across every source DB (structural
 * kinds included), so it reports coverage rather than a usage count.
 */
export interface UnusedExportUsagesSearched {
  /** `"workspace"` for a multi-package search, else the searched package name. */
  scope: string;
  relationsChecked: number;
  filesSearched?: number;
}

/**
 * Inline evidence that lets an agent answer from a `high` candidate without a
 * grep loop. `similarNames` lists *used* names that are near-misses for the
 * export (`Foo` vs `FooBar`), which is the cheapest signal that a negative may
 * be a naming artifact. `lastModifiedNote` is intentionally never populated.
 */
export interface UnusedExportEvidence {
  declarationSite: UnusedExportDeclarationSite;
  usagesSearched: UnusedExportUsagesSearched;
  similarNames?: string[];
  lastModifiedNote?: never;
}

export interface UnusedExportCandidate {
  exportName: string;
  symbolId: string;
  kind: string;
  file: string;
  line: number | null;
  packageName?: string;
  confidence: UnusedExportConfidence;
  reason: string;
  evidence: UnusedExportEvidence;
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

const SIMILAR_NAME_MAX_DISTANCE = 2;
const SIMILAR_NAME_MIN_LENGTH = 3;
const SIMILAR_NAME_MAX_RESULTS = 5;
const SIMILAR_NAME_PREFIX_SCAN_LIMIT = 50;

interface SimilarNameIndex {
  byLength: Map<number, string[]>;
  sorted: string[];
  names: Set<string>;
}

function buildSimilarNameIndex(usedNames: Set<string>): SimilarNameIndex {
  const sorted = [...usedNames].sort();
  const byLength = new Map<number, string[]>();
  for (const name of sorted) {
    const bucket = byLength.get(name.length);
    if (bucket) bucket.push(name);
    else byLength.set(name.length, [name]);
  }
  return { byLength, sorted, names: usedNames };
}

/** Levenshtein distance with an early exit once a row exceeds `max`. */
function withinEditDistance(a: string, b: string, max: number): boolean {
  let prev = new Int32Array(b.length + 1);
  let curr = new Int32Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const value = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
      curr[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return false;
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[b.length]! <= max;
}

function lowerBound(sorted: readonly string[], value: string): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid]! < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Used names that are near-misses for `name`: distance ≤ 2 (typos) or a
 * prefix relation (`Foo` ↔ `FooBar`). Returning the used variant is what stops
 * an agent from grepping the variant itself after a negative.
 */
function findSimilarNames(
  name: string,
  index: SimilarNameIndex,
): string[] | undefined {
  if (name.length < SIMILAR_NAME_MIN_LENGTH) return undefined;
  const found = new Set<string>();

  const minLength = Math.max(
    SIMILAR_NAME_MIN_LENGTH,
    name.length - SIMILAR_NAME_MAX_DISTANCE,
  );
  for (
    let length = minLength;
    length <= name.length + SIMILAR_NAME_MAX_DISTANCE;
    length += 1
  ) {
    for (const used of index.byLength.get(length) ?? []) {
      if (withinEditDistance(name, used, SIMILAR_NAME_MAX_DISTANCE)) {
        found.add(used);
      }
    }
  }

  // A used name that extends the export name (Foo -> FooBar) is the common
  // near-miss; a used name the export extends (FooBar -> Foo) is the reverse.
  let scanned = 0;
  for (
    let i = lowerBound(index.sorted, name);
    i < index.sorted.length && scanned < SIMILAR_NAME_PREFIX_SCAN_LIMIT;
    i += 1, scanned += 1
  ) {
    const used = index.sorted[i]!;
    if (!used.startsWith(name)) break;
    found.add(used);
  }

  for (let length = SIMILAR_NAME_MIN_LENGTH; length < name.length; length += 1) {
    const prefix = name.slice(0, length);
    if (index.names.has(prefix)) found.add(prefix);
  }

  if (found.size === 0) return undefined;
  return [...found].sort().slice(0, SIMILAR_NAME_MAX_RESULTS);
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
  relations_checked: number;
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
             mf.txt AS entity_id, ms.txt AS symbol_id,
             e.kind AS entity_kind, e.line AS line, e."column" AS column,
             f.path AS file, ef.path AS entity_file
      FROM exports ex
      LEFT JOIN id_map mf ON mf.n = ex.entity_id
      LEFT JOIN id_map ms ON ms.n = ex.symbol_id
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

function countSearchedFiles(sources: readonly UnusedExportSource[]): number {
  let total = 0;
  for (const source of sources) {
    const row = source.db
      .prepare("SELECT COUNT(*) AS count FROM files")
      .get() as { count: number };
    total += row.count;
  }
  return total;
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
           AND (to_id = (SELECT n FROM id_map WHERE txt = ?) OR (kind = 'import' AND from_id = (SELECT n FROM id_map WHERE txt = ?))))
          AS incoming_uses,
        (SELECT COUNT(*) FROM relations
         WHERE from_id = (SELECT n FROM id_map WHERE txt = ?) AND kind = 'render')
          AS outgoing_renders,
        (SELECT COUNT(*) FROM relations
         WHERE to_id = (SELECT n FROM id_map WHERE txt = ?) OR (kind = 'import' AND from_id = (SELECT n FROM id_map WHERE txt = ?)))
          AS relations_checked
    `,
    ),
  );
  return (evidenceId: string): EntityEvidence => {
    let incoming_uses = 0;
    let outgoing_renders = 0;
    let relations_checked = 0;
    for (const statement of statements) {
      const row = statement.get(
        evidenceId,
        evidenceId,
        evidenceId,
        evidenceId,
        evidenceId,
      ) as EntityEvidence;
      incoming_uses += row.incoming_uses;
      outgoing_renders += row.outgoing_renders;
      relations_checked += row.relations_checked;
    }
    return { incoming_uses, outgoing_renders, relations_checked };
  };
}

/**
 * Files named by a dynamic `import()` anywhere in this DB. A dynamic import has
 * no static binding, so every export of the target file is treated as possibly
 * consumed rather than reported unused.
 */
function buildDynamicImportTargetReader(source: UnusedExportSource) {
  const statement = source.db.prepare(
    "SELECT DISTINCT mt.txt AS to_id FROM relations r JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'dynamic-import'",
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
    WHERE r.kind = 're-export' AND r.to_id = (SELECT n FROM id_map WHERE txt = ?)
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
  const filesSearched = countSearchedFiles(allSources);
  const usageScope =
    allSources.length === 1 ? allSources[0]!.packageName : "workspace";
  let similarNameIndex: SimilarNameIndex | null = null;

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
    const entityEvidence = readEvidence(group.evidenceId);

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
      entityEvidence.outgoing_renders > 0 ||
      entityEvidence.incoming_uses > 0;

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

    if (!similarNameIndex) {
      similarNameIndex = buildSimilarNameIndex(usedNames);
    }
    const similarNames = findSimilarNames(repName, similarNameIndex);

    const kind = rep.entity_kind ?? rep.export_kind ?? "unknown";
    const line = lineOrNull(rep.line);
    stat.unused += 1;
    stat.exports.push(repName);
    candidates.push({
      exportName: repName,
      symbolId: rep.symbol_id ?? rep.entity_id ?? rep.export_id,
      kind,
      file: repFile,
      line,
      packageName: group.source.packageName,
      confidence,
      reason,
      evidence: {
        declarationSite: {
          file: repFile,
          line,
          column: rep.column ?? null,
          kind,
          name: repName,
        },
        usagesSearched: {
          scope: usageScope,
          relationsChecked: entityEvidence.relations_checked,
          filesSearched,
        },
        ...(similarNames ? { similarNames } : {}),
      },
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
    "Unused-export detection is candidate-based: dynamic import() targets are read from graph relations and suppressed, but aliased default imports and runtime/string-based lookups are not modelled. Each candidate carries evidence: declarationSite locates the export, usagesSearched.relationsChecked reports how many incoming graph relations were examined, and similarNames lists near-miss used names when they exist. Answer directly from a \"high\" confidence candidate whose evidence shows the declaration site, zero incoming usages and no similarNames; verify only medium (barrel re-export) and low (default export) candidates with grep_search before deleting." +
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
