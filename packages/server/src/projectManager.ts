import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { minimatch } from "minimatch";
import * as watcher from "@parcel/watcher";
import {
  analyzeProject,
  readMemoryBudget,
  type AnalyserTier,
} from "@nexiq/analyser";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import {
  ProjectDeepener,
  type DeepenOutcome,
  type DeepenPackage,
  type DeepenStats,
} from "./deepen.js";
import {
  buildImportIndex,
  fileRefKey,
  stripModuleExtension,
  type FileRef,
  type ImportIndex,
} from "./importIndex.js";
import {
  deepenClosure,
  type ClosureDeepenOutcome,
} from "./closureDeepen.js";
import Database from "better-sqlite3";
import {
  type JsonData,
  type ProjectStatus,
  type GitStatus,
  type GitCommit,
  type GitFileDiff,
  type NexiqConfig,
  type DeepenAllResponse,
  type SubProject,
  getDisplayName,
  parseRawDiff,
  type DatabaseData,
  type SymbolRow,
  type RenderRow,
  type UsageOccurrence,
} from "@nexiq/shared";
import { decodeRowPayload } from "@nexiq/shared/db";
import {
  discoverWorkspacePackages,
  getWorkspacePatterns,
} from "@nexiq/analyser";
import type { Extension, GraphNodeDetail } from "@nexiq/extension-sdk";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  rankEntityCandidates,
  normalizeEntityName,
  informativeQueryTokens,
  type EntityCandidate,
  type MatchTier,
} from "./entityMatcher.js";
import { isTestFile } from "./testFile.js";
import { instrumentDatabase } from "./fileTrace.js";
import {
  computeChangeImpact,
  resolveChangeImpactSeed,
  DEFAULT_IMPACT_KINDS,
  type ChangeImpactResult,
  type SeedCandidate,
  type SeedSelector,
} from "./changeImpact.js";
import {
  findUnusedExportCandidates,
  type UnusedExportSource,
  type UnusedExportsResult,
} from "./unusedExports.js";

const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Detail rows retain the parsed `data_json` payload, so an unbounded cache
 * grows with every node a client inspects. Keep the selected node and recent
 * history hot without retaining a whole corpus.
 */
const NODE_DETAIL_CACHE_LIMIT = 256;

/**
 * Interned-id reconstruction tolerant of DB-like doubles without the
 * dictionary helpers (test mocks): real analyser DBs demap, anything
 * else passes values through unchanged.
 */
function demapIdValue(db: unknown, value: unknown): unknown {
  const fn = (db as { demapId?: unknown } | null | undefined)?.demapId;
  return typeof fn === "function"
    ? (fn as (v: unknown) => unknown).call(db, value)
    : value;
}

function demapRowValues<T extends object>(
  db: unknown,
  row: T,
  cols: readonly string[],
): T {
  const fn = (db as { demapRowIds?: unknown } | null | undefined)
    ?.demapRowIds;
  return typeof fn === "function"
    ? (fn as (r: T, c: readonly string[]) => T).call(db, row, cols)
    : row;
}

/**
 * Resolve an arbitrary entity to the component that encloses it. `usage-render-call`
 * rows point at the JSX owner (e.g. `jsx@52:12`), whose scope chain ends at a
 * component entity. Only the first component ancestor is returned.
 */
const RESOLVE_ENCLOSING_COMPONENT_SQL = `
  WITH RECURSIVE ancestry(scope_id) AS (
    SELECT e.scope_id FROM entities e WHERE e.id = (SELECT n FROM id_map WHERE txt = ?)
    UNION
    SELECT sc.parent_id
    FROM scopes sc
    JOIN ancestry a ON sc.id = a.scope_id
    WHERE sc.parent_id IS NOT NULL
  )
  SELECT mf.txt as id, e.name as name, f.path as file
  FROM ancestry a
  JOIN scopes sc ON sc.id = a.scope_id
  JOIN entities e ON e.id = sc.entity_id
  JOIN id_map mf ON mf.n = e.id
  JOIN files f ON sc.file_id = f.id
  WHERE e.kind = 'component'
  LIMIT 1
`;

/**
 * An owner may already be the component entity itself (JSX passed through a
 * prop is attributed to the enclosing component rather than a JSX variable).
 */
const DIRECT_COMPONENT_SQL = `
  SELECT mf.txt as id, e.name as name, f.path as file
  FROM entities e
  JOIN id_map mf ON mf.n = e.id
  JOIN scopes sc ON e.scope_id = sc.id
  JOIN files f ON sc.file_id = f.id
  WHERE e.id = (SELECT n FROM id_map WHERE txt = ?) AND e.kind = 'component'
  LIMIT 1
`;

import { exec, execSync, fork, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { simpleGit, type LogOptions } from "simple-git";
import tmp from "tmp";

const execAsync = promisify(exec);

/** Default bound on a forked analysis, matching the historical 600s value. */
const DEFAULT_ANALYSIS_TIMEOUT_S = 600;

/**
 * Forked analysis timeout in milliseconds from `NEXIQ_ANALYSIS_TIMEOUT_S`
 * (seconds), default 600s.
 *
 * `0` disables the timeout: a very large monorepo can spend longer than any
 * fixed bound in the post-package workspace merge, and killing it at an
 * arbitrary limit throws away work that was already done. Negative or
 * non-integer values fall back to the default rather than silently disabling
 * the watchdog.
 */
export function readAnalysisTimeoutMs(): number {
  const raw = process.env.NEXIQ_ANALYSIS_TIMEOUT_S;
  if (raw === undefined || raw === "") {
    return DEFAULT_ANALYSIS_TIMEOUT_S * 1000;
  }
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 0) {
    return DEFAULT_ANALYSIS_TIMEOUT_S * 1000;
  }
  return seconds * 1000;
}

/** A `-wal` file touched within this window marks a DB as possibly live. */
const WAL_ACTIVE_WINDOW_MS = 60_000;

function hasRecentWal(basePath: string, now: number): boolean {
  try {
    return (
      now - fs.statSync(`${basePath}-wal`).mtimeMs <= WAL_ACTIVE_WINDOW_MS
    );
  } catch {
    return false;
  }
}

/**
 * Bound the per-project cache DB files in `.nexiq/cache/`: each file is a
 * full copy of the project's DB, keyed by a hash of the analysis path, so
 * path-spelling churn (symlinked worktree corpora, moved projects,
 * abandoned subProject selections) otherwise leaves whole DBs behind
 * forever (#307). Keeps the newest non-preserved entries per basename group
 * (default 2, tunable via NEXIQ_CACHE_KEEP) plus `preservePath` (the DB
 * just opened, whose mtime may be older than its siblings on a warm-cache
 * hit) and any `additionalPreservePaths` (other live in-process projects).
 * Preserved entries do not consume a keep slot. Entries with a recently
 * written `-wal` are skipped as possibly held by another process (#309),
 * and failures on one entry never abort the rest of the sweep. Files that
 * do not match the `<name>-<8hex>.sqlite` pattern (e.g. `central.sqlite`)
 * and subdirectories (e.g. `commits/`) are untouched. Best-effort
 * housekeeping only: never throws.
 */
export function pruneCacheDbs(
  cacheDir: string,
  preservePath?: string,
  additionalPreservePaths: Iterable<string> = [],
): void {
  try {
    const requested = Number(process.env.NEXIQ_CACHE_KEEP);
    const keep =
      Number.isInteger(requested) && requested > 0 ? requested : 2;
    const pattern = /^(.+)-[0-9a-f]{8}\.sqlite$/;
    const groups = new Map<string, { name: string; mtime: number }[]>();
    for (const name of fs.readdirSync(cacheDir)) {
      const match = pattern.exec(name);
      if (!match) continue;
      const group = match[1]!;
      try {
        const entry = {
          name,
          mtime: fs.statSync(path.join(cacheDir, name)).mtimeMs,
        };
        const entries = groups.get(group);
        if (entries) entries.push(entry);
        else groups.set(group, [entry]);
      } catch {
        // Entry vanished or is unreadable between readdir and stat; skip
        // it without aborting the rest of the sweep.
      }
    }
    const preserved = new Set<string>();
    if (preservePath) preserved.add(path.basename(preservePath));
    for (const preserve of additionalPreservePaths) {
      preserved.add(path.basename(preserve));
    }
    const now = Date.now();
    for (const entries of groups.values()) {
      entries.sort((a, b) => b.mtime - a.mtime);
      let kept = 0;
      for (const entry of entries) {
        if (preserved.has(entry.name)) continue;
        if (kept < keep) {
          kept += 1;
          continue;
        }
        const base = path.join(cacheDir, entry.name);
        if (hasRecentWal(base, now)) continue;
        for (const candidate of [base, `${base}-wal`, `${base}-shm`]) {
          try {
            fs.rmSync(candidate, { force: true });
          } catch {
            // Per-file best-effort: keep sweeping remaining entries.
          }
        }
      }
    }
  } catch {
    // Housekeeping only: never fail an open for pruning.
  }
}

/**
 * Import an extension module from a directory that contains the extension's
 * package.json. Returns null when the directory does not exist or the module
 * cannot be imported.
 */
async function importExtensionFromDir(
  candidate: string,
): Promise<Record<string, unknown> | null> {
  const candidatePkgJson = path.join(candidate, "package.json");
  if (!fs.existsSync(candidatePkgJson)) {
    return null;
  }
  try {
    const pkg = JSON.parse(
      fs.readFileSync(candidatePkgJson, "utf-8"),
    ) as PackageExports;
    const entry = resolvePackageEntry(pkg);
    return (await import(
      pathToFileURL(path.join(candidate, entry)).href
    )) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface PackageExports {
  exports?: string | Record<string, unknown>;
  module?: string;
  main?: string;
}

/**
 * Resolve a package's ESM entry: "." in exports (string, import or default
 * variant) wins, then module, then main, then index.js.
 */
function resolvePackageEntry(pkg: PackageExports): string {
  const dot = typeof pkg.exports === "object" ? pkg.exports?.["."] : undefined;
  if (typeof dot === "string") {
    return dot;
  }
  if (dot && typeof dot === "object") {
    const variants = dot as Record<string, unknown>;
    const imp = variants["import"] ?? variants["default"];
    if (typeof imp === "string") {
      return imp;
    }
    if (imp && typeof imp === "object") {
      const defaulted = (imp as Record<string, unknown>)["default"];
      if (typeof defaulted === "string") {
        return defaulted;
      }
    }
  }
  return pkg.module || pkg.main || "index.js";
}

/**
 * Resolve and load an extension module: first from the server's own
 * node_modules (bare import), then from the analyzed project's node_modules,
 * then from global npm/pnpm roots.
 */
async function loadExtensionModule(
  name: string,
  projectRoot?: string,
): Promise<Record<string, unknown> | null> {
  // 1. Try bare import (resolves from server's own node_modules)
  try {
    return (await import(name)) as Record<string, unknown>;
  } catch {
    // fall through
  }

  // 2. Try the analyzed project's node_modules
  if (projectRoot) {
    const fromProject = await importExtensionFromDir(
      path.join(projectRoot, "node_modules", name),
    );
    if (fromProject) {
      return fromProject;
    }
  }

  // 3. Try global npm/pnpm roots
  const globalPaths: string[] = [
    "/usr/local/lib/node_modules",
    "/opt/homebrew/lib/node_modules",
    path.join(os.homedir(), ".npm", "lib", "node_modules"),
    path.join(os.homedir(), ".config", "yarn", "global", "node_modules"),
    path.join(os.homedir(), "Library", "pnpm", "global", "node_modules"),
  ];

  // Dynamically add npm/pnpm global roots
  try {
    const npmRoot = execSync("npm root -g", {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
    if (npmRoot && !globalPaths.includes(npmRoot)) {
      globalPaths.push(npmRoot);
    }
  } catch {
    // fall through
  }
  try {
    const pnpmRoot = execSync("pnpm root -g", {
      encoding: "utf8",
      timeout: 2000,
    }).trim();
    if (pnpmRoot && !globalPaths.includes(pnpmRoot)) {
      globalPaths.push(pnpmRoot);
    }
  } catch {
    // fall through
  }

  for (const globalPath of globalPaths) {
    const fromGlobal = await importExtensionFromDir(
      path.join(globalPath, name),
    );
    if (fromGlobal) {
      return fromGlobal;
    }
  }

  return null;
}

interface ExtendedSymbolRow extends SymbolRow {
  file: string;
  line: number;
  column: number;
  kind: string;
  type: string;
}

interface ExtendedRenderRow extends RenderRow {
  file: string;
  in_name: string | null;
}

export interface PackageJson {
  name?: string;
  workspaces?: string[] | { packages?: string[] };
}

/**
 * Upper bound on how many definition files one symbol query deepens. A name
 * declared in more files than this stays index-tier for the rest; the answer
 * reports partial completeness rather than stalling the query.
 */
const MAX_DEEPEN_FILES_PER_QUERY = 20;

/**
 * Cap on consumer (importer) files deepened for one symbol-usage query. A
 * popular component can be imported by hundreds of files; beyond the cap the
 * answer stays labelled partial instead of paying for the whole repo.
 */
const MAX_IMPORTER_DEEPEN_FILES_PER_QUERY = 200;

/**
 * Budget for targeted closure deepening: graph-wide tools deepen the
 * index-tier files reachable from their seeds instead of the whole project,
 * but never more than this many files per query. Beyond the budget the
 * answer stays labelled partial rather than deepening the entire repo.
 */
const MAX_CLOSURE_DEEPEN_FILES_PER_QUERY = 500;

export interface WorkspacePackageRecord {
  name: string;
  path: string;
  db_path: string;
}

export interface ProjectInfo {
  projectPath: string;
  subProject?: string;
  graph?: JsonData;
  subscription?: watcher.AsyncSubscription;
  extensions: Extension[];
  sqlitePath: string;
  db?: SqliteDB;
  nodeDetailCache: Map<string, GraphNodeDetail>;
  /** Package roots declared by the workspace, captured before the DB is redirected. */
  workspacePackages?: Set<string>;
  /** Full workspace_packages rows, retained for cross-package lookups. */
  workspacePackageRows?: WorkspacePackageRecord[];
  /** Central workspace DB that holds package_export_index. */
  workspaceDbPath?: string;
  /** Last time this project was used, for idle eviction. */
  lastUsedAt?: number;
  /** Timestamp of the last successful analysis, for freshness reporting. */
  lastRunAt?: number;
  /** Timestamp of the newest relevant watcher event not yet reflected in a run. */
  dirtyAt?: number;
  /** Files with relevant watcher events not yet reflected in a clean run. */
  dirtyFiles?: Set<string>;
  /** Pending trailing-debounce timer for a watcher-triggered re-analysis. */
  watchTimer?: ReturnType<typeof setTimeout>;
  /** True while a watcher-triggered re-analysis is running. */
  watchAnalysisInFlight?: boolean;
  /** A change arrived during the in-flight run; exactly one rerun is owed. */
  watchRerunPending?: boolean;
  /** Resolvers waiting for the watcher to go idle (no timer, no run, no owed rerun). */
  watchIdleResolvers?: Array<() => void>;
  /** Set on close so a late timer or analysis completion cannot mutate the record. */
  closed?: boolean;
  /** User labels, mirrored from the `labels` table. */
  labels?: Map<string, string[]>;
  /**
   * Completeness of the stored analysis. `"index"` means at least one package
   * database holds index-only rows: definitions and imports are complete, but
   * a file's props and renders are only present once it has been deepened.
   */
  analysisTier?: AnalyserTier;
  /**
   * Package directories and their databases, resolved once at open. Used to
   * read the stored tier and to build the deepener.
   */
  deepenPackages?: DeepenPackage[];
  /**
   * Tier of the stored rows, read on the first query that needs it. Undefined
   * until then, and cleared whenever a re-analysis rewrites the databases.
   */
  analysisTierCache?: AnalyserTier;
  /** Deepens index-tier files on demand; created on first use. */
  deepener?: ProjectDeepener;
  /**
   * Cross-package import index, built on first use. Undefined until then,
   * and cleared whenever a re-analysis rewrites the package databases.
   */
  importIndexCache?: ImportIndex;
  /**
   * Lazily opened read-only workspace package DB handles. Reused across graph
   * queries and closed when the project is evicted or closed.
   */
  packageDbHandles?: Map<string, Database.Database>;
}

export interface SymbolSearchResult {
  kind?: string;
  usage_kind?: string;
  name: string;
  file: string;
  loc: { line: number; column: number };
  props?: unknown[];
  in?: string; // Context where it's used
  usages?: SymbolSearchResult[]; // Grouped usages
  /** True total when `usages` was truncated by the result-size diet. */
  usagesTotal?: number;
}

export type Completeness = "verified" | "partial";

/** A read-only DB plus the mapping that turns its file paths into project paths. */
interface GraphQuerySource {
  db: Database.Database;
  dbPath: string;
  packagePath?: string;
  mapFile: (file: string) => string;
}

/** Row shape of the `re-export` relation lookup in `findSymbol`. */
interface ReExportRow {
  from_id: string;
  to_id: string;
  line: number | null;
  column: number | null;
  data_json: string | null;
  barrel_file: string;
  target_name: string | null;
  target_kind: string | null;
  target_line: number | null;
  target_column: number | null;
  target_file: string | null;
}

export interface CompletenessFields {
  completeness: Completeness;
  partialReason?: string;
}

export interface SymbolInfo {
  definitions: SymbolSearchResult[];
  externalUsages?: SymbolSearchResult[];
  /**
   * Occurrences in reference position: currently barrels that directly
   * re-export the symbol. Renaming or removing the symbol's export breaks these
   * files, even though they do not consume it. Always present (empty when
   * none).
   */
  references?: SymbolSearchResult[];
  /** True totals when the corresponding list was truncated by the diet. */
  referencesTotal?: number;
  externalUsagesTotal?: number;
  completeness?: Completeness;
  partialReason?: string;
}

/** One ranked neighborhood entry in a `getTaskContext` result. */
export interface TaskContextCandidateResult {
  identity: EntityCandidate & { matchTier: MatchTier; score: number };
  score: number;
  usageCount: number;
  usageFiles: string[];
  relationCount: number;
  relationKinds: string[];
  children?: string[];
  source?: string;
}

/** Bundled first-look neighborhood returned by `getTaskContext`. */
export interface TaskContextResult extends CompletenessFields {
  task: string;
  candidates: TaskContextCandidateResult[];
  filesToChange: string[];
  neighborhoodComplete: boolean;
  truncated: boolean;
  estimatedTokens: number;
  searched: { packages: number; entities: number };
}

export interface FieldAccessResult {
  file: string;
  line: number;
  column: number;
  owner: string;
  accessPath: string[];
  displayLabel: string;
  context: string[];
}

export interface ComponentHierarchyNode {
  id: string;
  name: string;
  children: (ComponentHierarchyNode | { name: string; status: string })[];
  status?: string;
}

const LIKE_ESCAPE_CHAR = "\\";

/** Stopwords dropped when tokenizing a task description for `getTaskContext`. */
const TASK_STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are",
  "with", "that", "this", "it", "where", "how", "does", "do", "when", "why",
  "component", "hook", "function", "file", "code", "used", "uses", "using",
]);

/**
 * Split free text (or an identifier) into lowercase search tokens: camelCase
 * and snake_case boundaries become separators, short tokens and stopwords
 * are dropped. Deterministic, no I/O.
 */
function tokenizeTaskText(text: string): string[] {
  const spaced = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  const tokens = spaced
    .split(/[^a-zA-Z0-9]+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 3 && !TASK_STOPWORDS.has(t));
  return [...new Set(tokens)];
}

/** Rough token estimate (~4 chars/token) for budget packing; never persisted. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Escape SQL LIKE wildcards in user-supplied prefilter fragments. */
function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => LIKE_ESCAPE_CHAR + ch);
}

/**
 * Lossless SQL prefilter for `searchEntities`, evaluated per package DB
 * before any candidate reaches `rankEntityCandidates`.
 *
 * Shape: one `%q%` substring pattern plus a family of "pair window" patterns
 * `%c1{_{g}}c2%` for every ordered pair of normalized query characters
 * (c1 before c2) whose query positions are at most maxLevenshtein + 1 apart,
 * with 0..maxLevenshtein wildcard characters between them. For a
 * maxLevenshtein of 2 that is 3 pair distances x 3 gaps per position pair,
 * deduplicated; searchEntities passes 2 for short queries and 3 for queries
 * of normalized length >= 12 (see the call site for why 3 is only needed
 * there).
 *
 * Why no tier can be lost (i.e. every candidate the ranker could pick a tier
 * for necessarily satisfies at least one pattern):
 * - exact / case-insensitive: name equals the trimmed query (up to case), so
 *   the raw name contains the lowercased query — covered by `%q%`.
 * - substring: nameNorm contains qNorm contiguously, so two consecutive
 *   normalized query characters appear in the raw name separated by at most
 *   one separator character — covered by `%ab%` and `%a_b%`.
 * - normalized: nameNorm == qNorm, same witness as substring.
 * - token: some query-token group is prefix-related to a name token, so the
 *   first two characters of that group appear contiguously inside a name
 *   token; adjacent in qNorm too — covered by `%ab%`. Single-character-token
 *   queries can only ever hit exact/case-insensitive (the matcher disables
 *   the fuzzy tiers for them), covered by `%q%`.
 * - levenshtein: with <= k edits, at least |q| - k query characters are
 *   matched, so among the matched query positions two are within distance
 *   k + 1 in the query. In the raw name those two characters appear within
 *   distance <= k of each other (a substitution contributes one character,
 *   insertions at most k characters between). Every such pair is enumerated
 *   by the gap patterns above, so the winner is kept.
 *
 * Known residual (documented, not a tier loss today): the ranker also scores
 * `displayName`, which is extracted from `data_json.displayLabel` only for
 * rows that already passed this prefilter. Entity rows in the current schema
 * do not carry `displayLabel` in `data_json` (it lives on usage/render
 * relation rows), so a displayName-only match has no witness today; if a
 * future entity kind stores displayLabel there, the prefilter must be
 * extended to `COALESCE(json_extract(e.data_json,'$.displayLabel'), e.name)`.
 */
interface EntityPrefilter {
  clause: string;
  params: string[];
}

function buildEntityPrefilter(
  query: string,
  maxLevenshtein: number,
): EntityPrefilter {
  const trimmed = query.trim();
  const params = new Set<string>();
  if (trimmed) {
    params.add(`%${escapeLikeLiteral(trimmed.toLowerCase())}%`);
  }

  const norm = normalizeEntityName(trimmed).toLowerCase();
  if (norm.length >= 2) {
    const maxPairDistance = Math.max(1, maxLevenshtein + 1);
    for (let i = 0; i < norm.length - 1; i++) {
      for (let j = i + 1; j < norm.length && j - i <= maxPairDistance; j++) {
        for (let gap = 0; gap <= maxLevenshtein; gap++) {
          params.add(
            `%${escapeLikeLiteral(norm[i]!)}${"_".repeat(gap)}${escapeLikeLiteral(norm[j]!)}%`,
          );
        }
      }
    }
  }

  const patternList = [...params];
  const clause = patternList.map(() => `e.name LIKE ? ESCAPE '\\'`).join(" OR ");
  return { clause, params: patternList };
}

/**
 * Upper bound on candidates collected by the recall fallback across all
 * package DBs. Fetched per token in rarity order (rarest first), so a common
 * token ("bar" hitting 40k rows) only fills whatever rare tokens left open.
 */
const RECALL_POOL_CAP = 2000;

/** Extract `displayLabel` from an entity row's data_json, if present. */
function extractEntityDisplayName(
  dataJson: string | Buffer | null,
): string | undefined {
  if (!dataJson) return undefined;
  try {
    const data = JSON.parse(decodeRowPayload(dataJson)) as {
      displayLabel?: unknown;
    };
    return typeof data.displayLabel === "string" && data.displayLabel
      ? data.displayLabel
      : undefined;
  } catch {
    return undefined;
  }
}

/** A read-only entity lookup source: one analysed package's SQLite DB. */
interface EntitySearchSource {
  db: Database.Database;
  packageName: string;
  /** Maps the DB's raw file paths to project-relative paths. */
  mapFile: (file: string) => string;
  /** The root package DB never consults the central export index. */
  isRootPackage: boolean;
}

interface EntityPrefilterRow {
  id: string;
  kind: string;
  name: string | null;
  line: number | null;
  column: number | null;
  data_json: string | null;
  file: string;
  export_name: string | null;
  export_is_default: number | null;
}

/** Mutable per-entity accumulator while grouping join rows. */
interface EntityCandidateAccum {
  id: string;
  kind: string;
  name: string;
  line: number | null;
  column: number | null;
  data_json: string | null;
  file: string;
  exportNames: Set<string>;
}

/**
 * Analysis state of one open project, for `get_analysis_status`: the stored
 * tier of every package database, how much of it on-demand deepening has
 * already rewritten, and whether a deepen run is in flight right now.
 */
export interface AnalysisStatus {
  analysisTier: AnalyserTier;
  /** Files stored in the project's package databases. */
  totalFiles: number;
  /** Files still at the index tier. */
  indexFiles: number;
  /** Files at the full tier (analysed eagerly or deepened on demand). */
  deepenedFiles: number;
  /** Cumulative deepen activity of this open project session. */
  stats: DeepenStats;
  /** A deepen run is currently executing. */
  deepenInProgress: boolean;
  /** Files planned by the in-flight run; present only while it runs. */
  activeDeepenFilesTotal?: number;
}

export class ProjectManager {
  private projects = new Map<string, ProjectInfo>();
  private pendingProjects = new Map<string, Promise<ProjectInfo>>();
  private activeChildren = new Set<ChildProcess>();

  async openProject(
    projectPath: string,
    subProject?: string,
    subProjects?: string[],
  ): Promise<ProjectInfo> {
    const effectiveSubProject =
      subProjects && subProjects.length > 0
        ? subProject
        : this.normalizeSubProject(projectPath, subProject);
    const key = subProjects
      ? `${projectPath}:multi:${subProjects.join(",")}`
      : effectiveSubProject
        ? `${projectPath}:${effectiveSubProject}`
        : projectPath;
    if (this.projects.has(key)) {
      const project = this.projects.get(key)!;
      // Robustness check: if the database file is gone or the handle is broken, re-open
      let isHealthy = fs.existsSync(project.sqlitePath);
      if (isHealthy && project.db) {
        try {
          project.db.db.prepare("SELECT 1").get();
        } catch (e) {
          console.error(`Database handle broken for ${key}, re-opening...`, e);
          isHealthy = false;
        }
      }

      if (isHealthy) {
        project.lastUsedAt = Date.now();
        return project;
      }
      console.error(`Project health check failed for ${key}, re-opening...`);
      // Same teardown as eviction: without it the old watcher keeps firing
      // alongside the replacement subscribed below (issue #83).
      this.teardownWatcher(project);
      try {
        if (project.subscription) await project.subscription.unsubscribe();
      } catch {
        // Best-effort: a dead watcher must not block re-opening.
      }
      if (project.db) {
        try {
          project.db.close();
        } catch {
          // The handle may already be broken; nothing to salvage.
        }
      }
      this.closePackageDbHandles(project);
      this.projects.delete(key);
    }

    if (this.pendingProjects.has(key)) {
      console.error(
        `Project already opening: ${key}, returning pending promise`,
      );
      return this.pendingProjects.get(key)!;
    }

    const openPromise = (async () => {
      try {
        const result = await this._openProjectInternal(
          projectPath,
          effectiveSubProject,
          subProjects,
        );
        result.lastUsedAt = Date.now();
        if (result.db) {
          instrumentDatabase(
            result.db.db,
            this.tracePrefixForPath(projectPath, effectiveSubProject),
          );
        }
        this.projects.set(key, result);
        await this.evictIdleProjects(key);
        return result;
      } finally {
        this.pendingProjects.delete(key);
      }
    })();

    this.pendingProjects.set(key, openPromise);
    return openPromise;
  }

  private static readonly MAX_OPEN_PROJECTS = Number(
    process.env.NEXIQ_MAX_OPEN_PROJECTS || 3,
  );

  /**
   * Each open project holds a SQLite handle and a watcher. Evict the least
   * recently used one so a long-lived server does not accumulate corpora.
   */
  private async evictIdleProjects(keepKey: string) {
    while (this.projects.size > ProjectManager.MAX_OPEN_PROJECTS) {
      let oldestKey: string | undefined;
      let oldest = Number.POSITIVE_INFINITY;
      for (const [key, project] of this.projects) {
        if (key === keepKey || this.pendingProjects.has(key)) continue;
        const usedAt = project.lastUsedAt ?? 0;
        if (usedAt < oldest) {
          oldest = usedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) return;
      const project = this.projects.get(oldestKey)!;
      this.projects.delete(oldestKey);
      console.error(
        `Closing idle project ${oldestKey} (limit ${ProjectManager.MAX_OPEN_PROJECTS})`,
      );
      this.teardownWatcher(project);
      try {
        if (project.subscription) await project.subscription.unsubscribe();
      } catch {
        /* already closed */
      }
      try {
        project.db?.close();
      } catch {
        /* already closed */
      }
      this.closePackageDbHandles(project);
    }
  }

  /**
   * `NEXIQ_WATCHER_DEBOUNCE_MS`, default 250. `0` runs immediately, matching
   * the pre-debounce behaviour; invalid or negative values fall back to the
   * default rather than disabling analysis.
   */
  private watcherDebounceMs(): number {
    const raw = process.env.NEXIQ_WATCHER_DEBOUNCE_MS;
    if (raw === undefined || raw === "") return 250;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return 250;
    return parsed;
  }

  /**
   * Trailing debounce plus single-flight for watcher-triggered analyses.
   *
   * `dirtyAt` is recorded synchronously on every relevant event so freshness
   * is observable while the debounce timer is still waiting. Only one analysis
   * runs per project; changes that arrive during it collapse into one pending
   * rerun, which is scheduled when the run finishes (with debounce applied
   * again).
   */
  private scheduleWatcherAnalysis(
    project: ProjectInfo,
    run: () => Promise<void>,
  ): void {
    project.dirtyAt = Date.now();
    if (project.closed) return;

    if (project.watchAnalysisInFlight) {
      project.watchRerunPending = true;
      return;
    }

    if (project.watchTimer) {
      clearTimeout(project.watchTimer);
    }

    const debounceMs = this.watcherDebounceMs();
    if (debounceMs === 0) {
      project.watchTimer = undefined;
      void this.runWatcherAnalysis(project, run);
      return;
    }

    project.watchTimer = setTimeout(() => {
      project.watchTimer = undefined;
      void this.runWatcherAnalysis(project, run);
    }, debounceMs);
  }

  private async runWatcherAnalysis(
    project: ProjectInfo,
    run: () => Promise<void>,
  ): Promise<void> {
    project.watchAnalysisInFlight = true;
    try {
      await run();
      if (project.closed) return;
      project.lastRunAt = Date.now();
      // A change seen during the run is not part of this result, so only a
      // clean run clears the dirty marker.
      if (!project.watchRerunPending) {
        project.dirtyAt = undefined;
        project.dirtyFiles?.clear();
      }
    } catch (error) {
      console.error(
        `Re-analysis failed for ${project.projectPath}:`,
        error,
      );
    } finally {
      project.watchAnalysisInFlight = false;
      if (!project.closed && project.watchRerunPending) {
        project.watchRerunPending = false;
        this.scheduleWatcherAnalysis(project, run);
      }
      this.notifyWatcherIdle(project);
    }
  }

  /**
   * Stop watcher work for a project that is being evicted or closed. Clearing
   * the timer prevents a deferred rerun from firing after the project's DB
   * handle and subscription are gone; `closed` covers an analysis that was
   * already in flight.
   */
  private teardownWatcher(project: ProjectInfo): void {
    project.closed = true;
    if (project.watchTimer) {
      clearTimeout(project.watchTimer);
      project.watchTimer = undefined;
    }
    project.watchRerunPending = false;
    project.dirtyFiles?.clear();
    this.notifyWatcherIdle(project);
  }

  /** Idle means no debounce pending, no analysis running, and no rerun owed. */
  private isWatcherIdle(project: ProjectInfo): boolean {
    return (
      project.closed === true ||
      (!project.watchTimer &&
        !project.watchAnalysisInFlight &&
        !project.watchRerunPending)
    );
  }

  /** Wake every `waitForWatcherIdle` waiter when the project became idle. */
  private notifyWatcherIdle(project: ProjectInfo): void {
    if (!this.isWatcherIdle(project)) return;
    const waiters = project.watchIdleResolvers;
    project.watchIdleResolvers = undefined;
    waiters?.forEach((resolve) => resolve());
  }

  /** How long a graph query may wait out a watcher re-analysis (ms). */
  private staleWaitMs(): number {
    const raw = process.env.NEXIQ_STALE_WAIT_MS;
    if (raw === undefined) return 8000;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 8000;
  }

  /**
   * Wait (bounded) for a watcher's re-analysis to settle so a graph query
   * does not answer from rows that predate the newest edit. A project that
   * is not open in this process — or already idle — resolves immediately;
   * the query path then opens it, and the initial analysis blocks as before.
   */
  async waitForWatcherIdle(
    projectPath: string,
    subProject?: string,
    timeoutMs?: number,
  ): Promise<{ idle: boolean; dirtyAt?: number }> {
    const project = this.findProjectRecord(projectPath, subProject);
    if (!project || project.closed || this.isWatcherIdle(project)) {
      return { idle: true };
    }

    const timeout = timeoutMs ?? this.staleWaitMs();
    if (timeout <= 0) {
      return project.dirtyAt !== undefined
        ? { idle: false, dirtyAt: project.dirtyAt }
        : { idle: false };
    }

    await new Promise<void>((resolve) => {
      const holder: { timer?: ReturnType<typeof setTimeout> } = {};
      const entry = (): void => {
        if (holder.timer) clearTimeout(holder.timer);
        resolve();
      };
      const onTimeout = (): void => {
        project.watchIdleResolvers = project.watchIdleResolvers?.filter(
          (r) => r !== entry,
        );
        resolve();
      };
      holder.timer = setTimeout(onTimeout, timeout);
      (project.watchIdleResolvers ??= []).push(entry);
    });

    if (!project.closed && !this.isWatcherIdle(project)) {
      return project.dirtyAt !== undefined
        ? { idle: false, dirtyAt: project.dirtyAt }
        : { idle: false };
    }
    return { idle: true };
  }

  /**
   * Files changed by the watcher since the last clean analysis run, or
   * `undefined` when the project is not open in this process — no dirty
   * information is available then, which callers must treat as unknown
   * rather than clean.
   */
  getDirtyFiles(
    projectPath: string,
    subProject?: string,
  ): string[] | undefined {
    const project = this.findProjectRecord(projectPath, subProject);
    if (!project || project.closed) return undefined;
    return [...(project.dirtyFiles ?? [])];
  }

  private graphCacheEnabled(): boolean {
    return process.env.NEXIQ_GRAPH_CACHE === "1";
  }

  /** Labels live in SQLite so they survive without the JSON graph cache. */
  private loadLabels(project: ProjectInfo) {
    const labels = new Map<string, string[]>();
    project.labels = labels;
    const db = project.db?.db;
    if (!db) return;
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS labels (entity_id TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (entity_id, label))",
      );
      const rows = db
        .prepare("SELECT entity_id, label FROM labels ORDER BY rowid")
        .all() as { entity_id: string; label: string }[];
      for (const row of rows) {
        const existing = labels.get(row.entity_id);
        if (existing) {
          existing.push(row.label);
        } else {
          labels.set(row.entity_id, [row.label]);
        }
      }
    } catch (e) {
      console.error(
        "Failed to load labels:",
        e instanceof Error ? e.message : "Unknown error",
      );
    }
  }

  private safeWriteFileSync(filePath: string, content: string | Buffer) {
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(filePath, content);
    } catch (e) {
      console.error(
        `Failed to write to ${filePath}:`,
        e instanceof Error ? e.message : "Unknown error",
      );
    }
  }

  private async forkAndAnalyze(
    srcDir: string,
    options: {
      cacheFile?: string;
      ignorePatterns?: string[];
      sqlitePath?: string;
      analysisPaths?: string[];
      monorepo?: boolean;
      tier?: AnalyserTier;
    },
  ): Promise<JsonData> {
    if (process.env.VITEST) {
      return analyzeProject(srcDir, options);
    }

    const lockPath = path.join(
      os.tmpdir(),
      `nexiq-analyze-${crypto.createHash("md5").update(srcDir).digest("hex")}.lock`,
    );
    await this.acquireAnalysisLock(lockPath);
    try {
      return await this.runAnalysisWorker(srcDir, options);
    } finally {
      this.releaseAnalysisLock(lockPath);
    }
  }

  private async acquireAnalysisLock(lockPath: string): Promise<void> {
    const staleTimeout = 60_000;
    for (let i = 0; i < 120; i++) {
      try {
        fs.mkdirSync(lockPath);
        return;
      } catch {
        // Lock exists — check if stale
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > staleTimeout) {
            fs.rmdirSync(lockPath);
            continue;
          }
        } catch {
          // Lock was released by another process between stat and rmdir
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Timed out waiting for analysis lock: ${lockPath}`);
  }

  private releaseAnalysisLock(lockPath: string) {
    try {
      fs.rmdirSync(lockPath);
    } catch {
      // Already released by another process, or never existed
    }
  }

  private async runAnalysisWorker(
    srcDir: string,
    options: {
      cacheFile?: string;
      ignorePatterns?: string[];
      sqlitePath?: string;
      analysisPaths?: string[];
      monorepo?: boolean;
      tier?: AnalyserTier;
    },
  ): Promise<JsonData> {
    const workerPath = fileURLToPath(
      new URL("analysis-worker.js", import.meta.url),
    );
    const execArgv = [
      `--max-old-space-size=${readMemoryBudget().parentHeapMB}`,
      "--expose-gc",
    ];
    console.error(
      `Spawning analysis worker with execArgv: ${execArgv.join(" ")}`,
    );
    // Used to reject a graph cache file left over from an earlier run: in
    // "sqlite" mode the worker does not write the cache file at all, so only
    // a file written during this run may be read back as the graph.
    const workerStartMs = Date.now();
    const child = fork(workerPath, [], {
      stdio: ["pipe", "ignore", "pipe", "ipc"],
      execArgv,
    });
    this.activeChildren.add(child);

    const input = JSON.stringify({ srcDir, ...options });
    child.stdin!.write(input);
    child.stdin!.end();

    let stderrBuf = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => (stderrBuf += chunk));

    const exitPromise = new Promise<void>((resolve, reject) => {
      child.on("exit", (code) => {
        this.activeChildren.delete(child);
        if (code !== 0)
          reject(
            new Error(
              `Worker exited with code ${code}. Stderr: ${stderrBuf.slice(-2000)}`,
            ),
          );
        else resolve();
      });
      child.on("error", (e) => {
        this.activeChildren.delete(child);
        (e as Error & { stderr?: string }).stderr = stderrBuf;
        reject(e);
      });
    });

    const timeoutMs = readAnalysisTimeoutMs();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exitPromise.finally(() => clearTimeout(timeoutHandle)),
        new Promise<never>((_, reject) => {
          // 0 disables the watchdog: the worker's own exit decides.
          if (timeoutMs === 0) return;
          timeoutHandle = setTimeout(() => {
            child.kill();
            const elapsedSeconds = ((Date.now() - workerStartMs) / 1000).toFixed(
              1,
            );
            const stderrTail = stderrBuf.slice(-500);
            reject(
              new Error(
                `Analysis timed out after ${elapsedSeconds}s (limit ${timeoutMs / 1000}s) for ${srcDir}. Last worker stderr: ${
                  stderrTail || "(no stderr output)"
                }`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } catch (e) {
      // A worker failure must reach the caller: returning an empty graph here
      // made a crashed/timed-out analysis indistinguishable from a successful
      // one (issue #111).
      console.error(`Analysis failed for ${srcDir}:`, e);
      throw e;
    }

    // Exit code 0 is not success on its own: a worker that never ran the
    // analysis also exits 0 (issue #96). Require the output this run was asked
    // to produce, mirroring the worker's own output-mode precedence
    // (resolveWorkerGraphOutput in analysis-worker.ts): sqlitePath first, then
    // cacheFile. In "sqlite" mode the worker deliberately does not write the
    // cache file, so the cache file must not be required when both are given.
    if (options.sqlitePath) {
      this.assertFreshWorkerOutput(
        srcDir,
        options.sqlitePath,
        "SQLite database",
        workerStartMs,
      );
      return {} as JsonData;
    }

    if (options.cacheFile) {
      this.assertFreshWorkerOutput(
        srcDir,
        options.cacheFile,
        "graph cache file",
        workerStartMs,
      );
      try {
        return JSON.parse(
          fs.readFileSync(options.cacheFile, "utf-8"),
        ) as JsonData;
      } catch (e) {
        const message = `Analysis worker for ${srcDir} exited with code 0 but its graph cache file ${
          options.cacheFile
        } could not be read (worker started at ${new Date(
          workerStartMs,
        ).toISOString()}): ${e instanceof Error ? e.message : String(e)}`;
        console.error(message);
        throw new Error(message, { cause: e });
      }
    }

    // Memory mode: neither output path was requested. Not reachable through
    // forkAndAnalyze, which always supplies sqlitePath; a direct call keeps the
    // pre-existing memory contract.
    return {} as JsonData;
  }

  /**
   * A worker that exits 0 must have written the output it was asked for.
   *
   * `mtimeMs >= workerStartMs` is the freshness convention the cache-file read
   * has always used: an older file belongs to an earlier run, and a missing one
   * means this run produced nothing. A successful analysis always advances the
   * sqlite mtime because the analyser records a run row even when no file
   * changed.
   */
  private assertFreshWorkerOutput(
    srcDir: string,
    outputPath: string,
    outputKind: string,
    workerStartMs: number,
  ): void {
    const startedAt = new Date(workerStartMs).toISOString();
    let mtimeMs: number | undefined;
    try {
      mtimeMs = fs.statSync(outputPath).mtimeMs;
    } catch {
      // Missing output: reported below with the same detail as a stale one.
    }

    if (mtimeMs === undefined) {
      const message = `Analysis worker for ${srcDir} exited with code 0 but produced no ${outputKind}: expected ${outputPath}, which does not exist. Worker started at ${startedAt}; the worker likely never ran the analysis.`;
      console.error(message);
      throw new Error(message);
    }

    if (mtimeMs < workerStartMs) {
      const message = `Analysis worker for ${srcDir} exited with code 0 but produced no fresh ${outputKind}: ${outputPath} has mtime ${new Date(
        mtimeMs,
      ).toISOString()}, older than the worker start ${startedAt}. The file belongs to an earlier run.`;
      console.error(message);
      throw new Error(message);
    }
  }

  /** If `p` is a file path, return its parent directory; otherwise return as-is. */
  private ensureDirectory(p: string): string {
    try {
      const stat = fs.statSync(p);
      if (stat.isFile()) return path.dirname(p);
      return p; // Already a directory
    } catch {
      // Path doesn't exist — walk up to find the first existing directory
      let current = p;
      for (let i = 0; i < 20; i++) {
        const parent = path.dirname(current);
        if (parent === current) break;
        try {
          const stat = fs.statSync(parent);
          if (stat.isDirectory()) return parent;
        } catch {
          /* empty */
        }
        current = parent;
      }
    }
    return p;
  }

  private async _openProjectInternal(
    projectPath: string,
    subProject?: string,
    subProjects?: string[],
  ): Promise<ProjectInfo> {
    // LLM sometimes passes a file path instead of project root; resolve to directory
    const safeProjectPath = this.ensureDirectory(projectPath);
    const { analysisPath, cacheRoot, cacheDir, cacheFile, sqlitePath } =
      this.getProjectStoragePaths(safeProjectPath, subProject, subProjects);

    const isMultiProject = subProjects && subProjects.length > 0;

    try {
      if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true });
      }
    } catch (e) {
      console.warn(`Failed to create cache directory at ${cacheDir}:`, e);
    }

    // Load config
    const configPath = path.join(cacheRoot, "nexiq.config.json");
    let ignorePatterns: string[] | undefined;
    let analysisTier: AnalyserTier | undefined;
    let extensionNames: string[] = [];

    if (fs.existsSync(configPath)) {
      try {
        const config = JSON.parse(
          fs.readFileSync(configPath, "utf-8"),
        ) as NexiqConfig;
        ignorePatterns = config.ignorePatterns;
        analysisTier = config.analysisTier;
        extensionNames = config.extensions || [];
      } catch (e: unknown) {
        console.warn("Failed to load config for project", e);
      }
    }

    // Load extensions dynamically
    const extensions: Extension[] = [];
    for (const name of extensionNames) {
      try {
        const loaded = await loadExtensionModule(name, cacheRoot);
        if (!loaded) {
          console.error(
            `Failed to load extension ${name}: not found in any resolve path`,
          );
          continue;
        }

        const extension = Object.values(loaded).find(
          (val: unknown): val is Extension =>
            !!(val && typeof val === "object" && "id" in val),
        );

        if (extension) {
          extensions.push(extension);
          console.error(`Loaded extension: ${extension.id} from ${name}`);
        }
      } catch (e: unknown) {
        console.error(
          `Failed to load extension ${name}:`,
          e instanceof Error ? e.message : "Unknown error",
        );
      }
    }

    console.error(
      `Analyzing project: ${cacheRoot} (Selection: ${analysisPath})`,
    );
    const graph = await this.forkAndAnalyze(
      subProjects && subProjects.length > 0 ? projectPath : analysisPath,
      {
        cacheFile: this.graphCacheEnabled() ? cacheFile : undefined,
        ignorePatterns,
        sqlitePath,
        analysisPaths: subProjects?.map((p) =>
          path.join(projectPath, p.replace(/^\/+/, "")),
        ),
        monorepo: subProjects && subProjects.length > 0 ? true : undefined,
        tier: analysisTier,
      },
    );

    // Only persist the graph cache when the graph was actually materialized
    // (graphOutput "memory"): in "file"/"sqlite" mode the merged files never
    // exist in this process, and a files-less document would poison the
    // cache for later single-package cache reads.
    if (
      this.graphCacheEnabled() &&
      process.env.MODE !== "production" &&
      graph.files
    ) {
      this.safeWriteFileSync(cacheFile, JSON.stringify(graph, null, 2));
    }

    const projectInfo: ProjectInfo = {
      projectPath,
      subProject,
      graph,
      extensions,
      sqlitePath,
      db: new SqliteDB(sqlitePath),
      nodeDetailCache: new Map<string, GraphNodeDetail>(),
      labels: new Map<string, string[]>(),
    };
    this.loadLabels(projectInfo);

    // For workspace/monorepo analysis, the sqlitePath contains the central DB
    // (workspace-level metadata like package_relations, not actual symbols).
    // Redirect project.db to the root package's DB for queries.
    try {
      const hasWorkspaceTables = projectInfo
        .db!.db.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_packages'",
        )
        .get();
      if (hasWorkspaceTables) {
        try {
          const declared = projectInfo.db!.db
            .prepare("SELECT name, path, db_path FROM workspace_packages")
            .all() as WorkspacePackageRecord[];
          projectInfo.workspacePackages = new Set(
            declared.map((row) => row.path),
          );
          projectInfo.workspacePackageRows = declared;
          projectInfo.workspaceDbPath = sqlitePath;
        } catch {
          // Workspace metadata is optional; fall back to accepting subProjects.
        }
        const packageDbDir = path.join(cacheRoot, ".nexiq", "packages");
        const rootPkgDb = path.join(
          packageDbDir,
          `${analysisPath.replace(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`,
        );
        if (fs.existsSync(rootPkgDb)) {
          projectInfo.db!.close();
          projectInfo.db = new SqliteDB(rootPkgDb);
          projectInfo.sqlitePath = rootPkgDb;
        }
      }
    } catch {
      // Not a workspace DB, use as-is
    }

    // Housekeeping: bound cache DB files minted by past path spellings.
    // The just-opened DB (#307) and other live in-process projects' DBs
    // (#309) are preserved regardless of mtime.
    const liveDbPaths = new Set<string>([sqlitePath]);
    for (const open of this.projects.values()) {
      liveDbPaths.add(open.sqlitePath);
      if (open.workspaceDbPath) liveDbPaths.add(open.workspaceDbPath);
    }
    pruneCacheDbs(cacheDir, sqlitePath, liveDbPaths);

    // A cold run can store only the index tier (config `analysisTier`); the
    // package list lets a later query read the stored tier and deepen files.
    projectInfo.deepenPackages = this.deepenPackages(
      projectInfo,
      analysisPath,
      cacheRoot,
    );

    // Run router scanners against the cache database after analysis completes.
    await this.runRouteScanners(projectInfo, {
      projectRoot: analysisPath,
      analysisPaths: subProjects?.map((p) =>
        path.join(projectPath, p.replace(/^\/+/, "")),
      ),
    });

    // The initial analysis is complete; record it before subscribing so a
    // watcher event arriving immediately after is never considered older.
    projectInfo.lastRunAt = Date.now();

    // Set up watcher
    try {
      const subscription = await watcher.subscribe(
        cacheRoot,
        (err, events) => {
          if (err) {
            console.error(`Watcher error for ${cacheRoot}:`, err);
            return;
          }

          const relevantPaths = events
            .map((event) => event.path)
            .filter(
              (filePath) =>
                filePath.endsWith(".ts") ||
                filePath.endsWith(".tsx") ||
                filePath.endsWith(".js") ||
                filePath.endsWith(".jsx"),
            );

          if (relevantPaths.length > 0) {
            const dirtyFiles = (projectInfo.dirtyFiles ??= new Set<string>());
            for (const filePath of relevantPaths) dirtyFiles.add(filePath);
            const reAnalyze = async (): Promise<void> => {
              if (projectInfo.closed) return;
              console.error(
                `Changes detected in ${cacheRoot}, re-analyzing...`,
              );
              const newGraph = await analyzeProject(
                isMultiProject ? projectPath : analysisPath,
                {
                  cacheFile: this.graphCacheEnabled() ? cacheFile : undefined,
                  ignorePatterns,
                  sqlitePath: projectInfo.sqlitePath,
                  analysisPaths: subProjects?.map((p) =>
                    path.join(projectPath, p.replace(/^\/+/, "")),
                  ),
                  monorepo: isMultiProject ? true : undefined,
                  // The central workspace db is the source of truth: the merged
                  // graph's files must never materialize in the server process.
                  // VITEST direct calls keep the default "memory" contract.
                  graphOutput:
                    process.env.VITEST || process.env.MODE === "test"
                      ? undefined
                      : "sqlite",
                },
              );
              if (projectInfo.closed) return;

              projectInfo.graph = newGraph;
              // The run rewrote the package databases; the resident deepen
              // connections and the recorded tier belong to the old rows.
              this.resetDeepener(projectInfo);
              if (
                this.graphCacheEnabled() &&
                process.env.MODE !== "production" &&
                projectInfo.graph.files
              ) {
                this.safeWriteFileSync(
                  cacheFile,
                  JSON.stringify(projectInfo.graph, null, 2),
                );
              }

              if (projectInfo.db) projectInfo.db.close();
              projectInfo.db = new SqliteDB(projectInfo.sqlitePath);
              projectInfo.nodeDetailCache.clear();
              // Package DBs may also have been rewritten; drop cached
              // handles so the next query reopens them lazily.
              this.closePackageDbHandles(projectInfo);

              await this.runRouteScanners(projectInfo, {
                projectRoot: analysisPath,
                analysisPaths: subProjects?.map((p) =>
                  path.join(projectPath, p.replace(/^\/+/, "")),
                ),
              });
              console.error(
                `Project ${cacheRoot} re-analyzed successfully.`,
              );
            };
            this.scheduleWatcherAnalysis(projectInfo, reAnalyze);
          }
        },
        {
          ignore: [
            "node_modules",
            ".git",
            ".nexiq",
            "dist",
            "build",
            ".next",
            ".vite",
            ...(ignorePatterns || []).map((p) =>
              p.replace(/^\*\*\/|\/\*\*$/g, ""),
            ),
          ],
        },
      );
      projectInfo.subscription = subscription;
    } catch (watcherError) {
      console.error(
        `Failed to start watcher for ${analysisPath}:`,
        watcherError,
      );
    }

    return projectInfo;
  }

  /**
   * Run registered route scanners after analysis so framework-specific router
   * data (routes/route_links tables) is persisted into the cache database.
   *
   * In workspace mode every package owns its own cache database and the
   * extension-sdk aggregates routes per package, so scanners run once per
   * package DB (plus the root package DB) instead of once against a single
   * database.
   */
  private async runRouteScanners(
    project: ProjectInfo,
    options: {
      projectRoot: string;
      analysisPaths?: string[];
    },
  ): Promise<void> {
    if (!project.db) {
      return;
    }

    const scanners = project.extensions.flatMap((ext) =>
      ext.routeScanner
        ? Array.isArray(ext.routeScanner)
          ? ext.routeScanner
          : [ext.routeScanner]
        : [],
    );
    if (scanners.length === 0) {
      return;
    }

    type ScanTarget = {
      db: Database.Database | null;
      projectRoot: string;
      /** Set for package DBs opened by this method, which must be closed. */
      closeWhenDone: boolean;
    };

    const targets: ScanTarget[] = [
      { db: project.db.db, projectRoot: options.projectRoot, closeWhenDone: false },
    ];
    const scanned = new Set<string>([project.sqlitePath]);
    for (const pkg of project.workspacePackageRows ?? []) {
      if (!pkg.db_path || scanned.has(pkg.db_path)) {
        continue;
      }
      scanned.add(pkg.db_path);
      if (!fs.existsSync(pkg.db_path)) {
        continue;
      }
      let db: Database.Database;
      try {
        db = new Database(pkg.db_path);
      } catch (e) {
        console.error(
          `Could not open package DB ${pkg.db_path} for route scanning:`,
          e instanceof Error ? e.message : e,
        );
        continue;
      }
      targets.push({ db, projectRoot: pkg.path, closeWhenDone: true });
    }

    try {
      for (const target of targets) {
        if (!target.db) {
          continue;
        }
        const context = {
          db: target.db,
          projectRoot: target.projectRoot,
          analysisPaths: options.analysisPaths,
        };
        for (const scanner of scanners) {
          try {
            if (scanner.supported && !scanner.supported(context)) {
              continue;
            }
            await scanner.scan(context);
            console.error(
              `Route scanner ${scanner.id} finished for ${target.projectRoot}`,
            );
          } catch (e) {
            console.error(
              `Route scanner ${scanner.id} failed for ${target.projectRoot}:`,
              e instanceof Error ? e.message : e,
            );
          }
        }
      }
    } finally {
      for (const target of targets) {
        if (target.closeWhenDone && target.db) {
          target.db.close();
        }
      }
    }
  }

  private cacheNodeDetail(
    project: ProjectInfo,
    nodeId: string,
    detail: GraphNodeDetail,
  ): void {
    if (project.nodeDetailCache.size >= NODE_DETAIL_CACHE_LIMIT) {
      const oldest = project.nodeDetailCache.keys().next().value;
      project.nodeDetailCache.delete(oldest!);
    }
    project.nodeDetailCache.set(nodeId, detail);
  }

  async getNodeDetail(
    projectPath: string,
    nodeId: string,
  ): Promise<GraphNodeDetail | null> {
    const project = this.projects.get(projectPath);
    if (!project || !project.db) return null;

    if (project.nodeDetailCache.has(nodeId)) {
      return project.nodeDetailCache.get(nodeId)!;
    }

    // Try to find as symbol
    const symbolResult = project.db.db
      .prepare<
        [string, string, string],
        {
          id: string;
          name: string;
          pure_path: string;
          kind: string;
          componentType: string;
          line: number;
          column: number;
          data_json: string;
          fileName: string;
        }
      >(
        `SELECT 
          s.id, s.name, s.path as pure_path, e.kind, e.type as componentType, e.line, e."column", e.data_json, f.path as fileName
        FROM symbols s
        JOIN entities e ON s.entity_id = e.id
        JOIN scopes sc ON s.scope_id = sc.id
        JOIN files f ON sc.file_id = f.id
        WHERE s.id = (SELECT n FROM id_map WHERE txt = ?) OR ('workspace:' || ? || ':' || (SELECT txt FROM id_map WHERE n = s.id)) = ?`,
      )
      .get(nodeId, project.subProject || "", nodeId);

    if (symbolResult) {
      const detail: GraphNodeDetail = {
        id: nodeId,
        name: symbolResult.name,
        fileName: symbolResult.fileName,
        projectPath: projectPath,
        loc: { line: symbolResult.line || 0, column: symbolResult.column || 0 },
        componentType: symbolResult.componentType,
        raw: symbolResult.data_json
          ? JSON.parse(decodeRowPayload(symbolResult.data_json))
          : undefined,
      };
      this.cacheNodeDetail(project, nodeId, detail);
      return detail;
    }

    // Try to find as render
    const renderResult = project.db.db
      .prepare<
        [string, string, string],
        {
          id: string;
          name: string;
          line: number;
          column: number;
          data_json: string;
          fileName: string;
        }
      >(
        `SELECT 
          r.id, r.tag as name, r.line, r."column", r.data_json, f.path as fileName
        FROM renders r
        JOIN files f ON r.file_id = f.id
        WHERE r.id = ? OR ('workspace:' || ? || ':' || r.id) = ?`,
      )
      .get(nodeId, project.subProject || "", nodeId);

    if (renderResult) {
      const detail: GraphNodeDetail = {
        id: nodeId,
        name: renderResult.name,
        fileName: renderResult.fileName,
        projectPath: projectPath,
        loc: { line: renderResult.line || 0, column: renderResult.column || 0 },
        raw: renderResult.data_json
          ? JSON.parse(decodeRowPayload(renderResult.data_json))
          : undefined,
      };
      this.cacheNodeDetail(project, nodeId, detail);
      return detail;
    }

    return null;
  }

  public async getDatabaseData(
    projectPath: string,
    subProject?: string,
  ): Promise<DatabaseData> {
    const project = await this.openProject(projectPath, subProject);
    return project.db!.getAllData();
  }

  getOpenProjectPaths(): string[] {
    return Array.from(this.projects.values()).map((p) => p.projectPath);
  }

  getProject(
    projectPath: string,
    subProject?: string,
  ): ProjectInfo | undefined {
    const key = subProject ? `${projectPath}:${subProject}` : projectPath;
    return this.projects.get(key);
  }

  getAllExtensions(): Extension[] {
    const all = new Map<string, Extension>();
    for (const project of this.projects.values()) {
      for (const ext of project.extensions) {
        all.set(ext.id, ext);
      }
    }
    return Array.from(all.values());
  }

  async findSymbol(
    projectPath: string,
    query: string,
    subProject?: string,
    strict: boolean = true,
    includeProps: boolean = false,
    includeUsages: boolean = false,
    exclude?: string[],
  ): Promise<SymbolInfo> {
    const project = await this.openProject(projectPath, subProject);

    const definitions_results: SymbolSearchResult[] = [];
    const externalUsages: SymbolSearchResult[] = [];

    const matchesExclude = (filePath: string) => {
      if (!exclude || exclude.length === 0) return false;
      return exclude.some(
        (pattern) =>
          minimatch(filePath, pattern, { dot: true, nocase: true }) ||
          minimatch(path.basename(filePath), pattern, {
            dot: true,
            nocase: true,
          }),
      );
    };
    const isExcluded = (filePath: string) => matchesExclude(filePath);
    // `DEFAULT_EXCLUDES` drops tests from symbol lookups. Tests are still
    // meaningful usages (they construct the component under test), so an
    // explicit usage query keeps them unless the caller excludes them.
    const isExcludedFromUsage = (filePath: string) =>
      matchesExclude(filePath) && !isTestFile(filePath);

    // 1. Find the symbol's definition(s)
    const readDefinitions = (): ExtendedSymbolRow[] =>
      strict
        ? (project
            .db!.db.prepare(
              `
          SELECT s.*, f.path as file, e.line, e.column, e.kind, e.type, e.data_json 
          FROM symbols s
          JOIN entities e ON s.entity_id = e.id
          JOIN scopes sc ON e.scope_id = sc.id
          JOIN files f ON sc.file_id = f.id
          WHERE s.name = ? and e.kind != 'import'
        `,
            )
            .all(query) as ExtendedSymbolRow[]).map((row) =>
            demapRowValues(project.db, row, ["id", "entity_id", "scope_id"]),
          )
        : (project
            .db!.db.prepare(
              `
          SELECT s.*, f.path as file, e.line, e.column, e.kind, e.type, e.data_json 
          FROM symbols s
          JOIN entities e ON s.entity_id = e.id
          JOIN scopes sc ON e.scope_id = sc.id
          JOIN files f ON sc.file_id = f.id
          WHERE (s.name = ? OR s.name LIKE ?) and e.kind != 'import'
        `,
            )
            .all(query, `%${query}%`) as ExtendedSymbolRow[]).map((row) =>
            demapRowValues(project.db, row, ["id", "entity_id", "scope_id"]),
          );

    let definitions = readDefinitions();
    // Index-tier rows carry no props and no render edges: deepen the files
    // that declare the symbol, then re-read so the answer is built from full
    // data. A failed deepen leaves the partial rows in place and is reported
    // through `completeness` below.
    const definitionFiles = [
      ...new Set(definitions.map((definition) => definition.file)),
    ];
    const isIndexTier = this.projectTier(project) === "index";
    const cappedDefinitionFiles = isIndexTier
      ? Math.max(
          0,
          definitionFiles.length - MAX_DEEPEN_FILES_PER_QUERY,
        )
      : 0;
    let deepenOutcome: DeepenOutcome | undefined;
    if (isIndexTier && definitions.length > 0) {
      const cappedDefinitions = definitionFiles.slice(
        0,
        MAX_DEEPEN_FILES_PER_QUERY,
      );
      const mapped = this.definitionFileRefs(project, cappedDefinitions);
      const ran = await this.deepenProjectTargets(project, mapped.refs).catch(
        () => undefined,
      );
      // Files with no package mapping, and a swallowed deepen failure, both
      // leave the definition data missing: count them as failures so the
      // completeness reason names the gap instead of staying silent.
      deepenOutcome = ran ?? {
        filesDeepened: 0,
        filesFailed: mapped.refs.length,
        packages: 0,
      };
      deepenOutcome.filesFailed += mapped.unmapped;
    }
    if (deepenOutcome && deepenOutcome.filesDeepened > 0) {
      definitions = readDefinitions();
    }

    // Render usages are recorded by the consumer files, not the definition
    // file. Import entities exist at the index tier and store the resolved
    // source path, so the consumers of the definition files can be deepened
    // too and the usage list becomes complete (within the caps below).
    let importerOutcome: DeepenOutcome | undefined;
    let importerTotal = 0;
    let importersCapped = false;
    let importDiscoveryComplete = true;
    let importDiscoveryFailedPackages = 0;
    if (isIndexTier && includeUsages && definitions.length > 0) {
      const found = this.findImporterTargets(project, definitionFiles);
      importDiscoveryComplete = found.discoveryComplete;
      importDiscoveryFailedPackages = found.failedPackages;
      const importers = found.targets.filter(
        (target) => !isExcludedFromUsage(target.filePath),
      );
      importerTotal = importers.length;
      const toDeepen = importers.slice(
        0,
        MAX_IMPORTER_DEEPEN_FILES_PER_QUERY,
      );
      importersCapped = importers.length > toDeepen.length;
      if (toDeepen.length > 0) {
        importerOutcome = await this.deepenProjectTargets(
          project,
          toDeepen,
        ).catch(() => undefined);
      }
    }

    for (const def of definitions) {
      if (isExcluded(def.file)) continue;

      const definition: SymbolSearchResult = {
        kind: def.kind,
        name: def.name,
        file: def.file,
        loc: { line: def.line || 0, column: def.column || 0 },
      };

      if (includeProps && def.data_json) {
        try {
          const data = JSON.parse(decodeRowPayload(def.data_json));
          definition.props = data.props || [];
        } catch {
          definition.props = [];
        }
      }

      if (includeUsages) {
        definition.usages = [];
        // 2. Find usages via relations table (render edges)
        // Relations store use: from_id = rendered component's entity_id, to_id = parent component's entity_id
        // Resolve the file through the render target's scope; relation rows
        // themselves may not carry a usable file_id for every edge kind.
        const usages = project
          .db!.db.prepare(
            `
          SELECT DISTINCT
            f.path as file,
            e_to.name as in_name,
            e_to.line,
            e_to.column
          FROM relations rel
          JOIN entities e_to ON e_to.id = rel.to_id
          JOIN scopes sc_to ON e_to.scope_id = sc_to.id
          JOIN files f ON sc_to.file_id = f.id
          WHERE rel.from_id = (SELECT n FROM id_map WHERE txt = ?) AND rel.kind = 'render'
        `,
          )
          .all(def.entity_id) as Array<{
          file: string;
          in_name: string;
          line: number;
          column: number;
        }>;

        for (const usage of usages) {
          if (isExcluded(usage.file)) continue;

          definition.usages.push({
            kind: "render",
            name: def.name,
            file: usage.file,
            loc: { line: usage.line || 0, column: usage.column || 0 },
            in: usage.in_name || "unknown",
          });
        }
      }

      definitions_results.push(definition);
    }

    // Re-export relations are the only record of a barrel exposing this
    // symbol. Query the existing `re-export` edges once: `references` reports
    // each barrel occurrence, and the definition fallback below reuses the same
    // rows when the name has no local declaration. No new analysis is done
    // here.
    const reExports = project
      .db!.db.prepare(
        `
        SELECT mf.txt AS from_id, mt.txt AS to_id,
               NULLIF(rel.line, 0) AS line, NULLIF(rel.column, -1) AS column,
               rel.data_json,
               f.path AS barrel_file,
               e.name AS target_name, e.kind AS target_kind,
               e.line AS target_line, e.column AS target_column,
               tf.path AS target_file
        FROM relations rel
        JOIN id_map mf ON mf.n = rel.from_id
        JOIN id_map mt ON mt.n = rel.to_id
        JOIN files f ON rel.file_id = f.id
        LEFT JOIN entities e ON e.id = rel.to_id
        LEFT JOIN scopes sc ON e.scope_id = sc.id
        LEFT JOIN files tf ON sc.file_id = tf.id
        WHERE rel.kind = 're-export'
          AND (rel.label = ? OR e.name = ?)
      `,
      )
      .all(query, query) as ReExportRow[];

    const barrelFiles = new Set(reExports.map((row) => row.barrel_file));
    const references: SymbolSearchResult[] = [];
    const seenReferences = new Set<string>();
    for (const row of reExports) {
      const declaredFile = row.target_file ?? row.barrel_file;
      if (isExcluded(row.barrel_file) || isExcluded(declaredFile)) continue;

      let name = query;
      let source: string | undefined;
      if (row.data_json) {
        try {
          const data = JSON.parse(decodeRowPayload(row.data_json)) as {
            name?: unknown;
            source?: unknown;
          };
          if (typeof data.name === "string") name = data.name;
          if (typeof data.source === "string") source = data.source;
        } catch {
          /* keep the queried name */
        }
      }

      // A barrel that re-exports another matching barrel is a transitive
      // hop: its reference position is that intermediate barrel, which is
      // reported on its own row. Only direct re-exports are references.
      if (source !== undefined && barrelFiles.has(source)) continue;

      const line = row.line ?? 0;
      const column = row.column ?? 0;
      const key = `${name}:${row.barrel_file}:${line}:${column}`;
      if (seenReferences.has(key)) continue;
      seenReferences.add(key);

      references.push({
        kind: "re-export",
        name,
        file: row.barrel_file,
        loc: { line, column },
      });
    }

    // Re-export indirection: a barrel can expose a symbol that has no local
    // declaration, either because the name is an alias or because the original
    // lives outside the analysed file set. Follow the same `re-export` edge so
    // the answer still points at the declaring file when it is available, and
    // mark the result partial because usages are not complete.
    let resolvedViaReExport = false;
    let reExportPartialReason: string | undefined;
    if (definitions_results.length === 0) {
      const seenDefinitions = new Set<string>();
      const resolvedBarrelFiles = new Set<string>();

      for (const row of reExports) {
        const declaredFile = row.target_file ?? row.barrel_file;
        if (isExcluded(row.barrel_file) || isExcluded(declaredFile)) continue;

        const line = row.target_file ? (row.target_line ?? 0) : (row.line ?? 0);
        const column = row.target_file
          ? (row.target_column ?? 0)
          : (row.column ?? 0);
        const key = `${declaredFile}:${line}:${column}`;
        if (seenDefinitions.has(key)) continue;
        seenDefinitions.add(key);

        definitions_results.push({
          kind: row.target_kind ?? "re-export",
          name: row.target_name ?? query,
          file: declaredFile,
          loc: { line, column },
        });
        resolvedViaReExport = true;
        resolvedBarrelFiles.add(row.barrel_file);
      }

      if (resolvedViaReExport) {
        const via = [...resolvedBarrelFiles].join(", ");
        reExportPartialReason =
          `Symbol "${query}" was resolved through a re-export in ${via}; ` +
          `definitions and usages may be incomplete. Use 'search_workspace_symbol' or 'grep_search' to verify.`;
      }
    }

    // 3. Query usage-render-call relations for cross-file JSX usage
    //    These are created by usageCollector.ts during analysis and always
    //    have correct cross-file data (unlike the renders table which misses
    //    entries created during the resolve phase)
    if (includeUsages) {
      const defFiles = new Set(definitions_results.map((d) => d.file));
      const seenUsageFiles = new Set<string>();

      // Wrapper components named after the target (`ConfirmModalRedux`,
      // `NotifyConfirmModal`) are reached indirectly: consumers reference the
      // wrapper, and the wrapper renders the target. Including the wrapper's
      // own usages turns an impact query into a closed set without following
      // arbitrary render edges. Only prefix/suffix matches are considered.
      const wrapperRows = project
        .db!.db.prepare(
          `
        /* usage-family */
        SELECT DISTINCT s.name as name
        FROM symbols s
        JOIN entities e ON s.entity_id = e.id
        WHERE e.kind = 'component'
          AND s.name != ?
          AND (s.name LIKE ? OR s.name LIKE ?)
      `,
        )
        .all(query, `${query}%`, `%${query}`) as { name: string }[];
      const familyNames = [
        query,
        ...wrapperRows.map((row) => row.name).filter((name) => name !== query),
      ];
      const labelPlaceholders = familyNames.map(() => "?").join(", ");
      let sawIndirectUsage = false;

      const results = project
        .db!.db.prepare(
          `
        SELECT DISTINCT NULLIF(rel.line, 0) AS line, NULLIF(rel.column, -1) AS column,
               rel.data_json,
               e_from.name as in_name,
               f.path as file
        FROM relations rel
        JOIN id_map mt ON mt.n = rel.to_id
        JOIN entities e_from ON e_from.id = rel.from_id
        JOIN scopes sc_from ON e_from.scope_id = sc_from.id
        JOIN files f ON sc_from.file_id = f.id
        WHERE rel.kind = 'usage-render-call'
          AND rel.label IN (${labelPlaceholders})
          AND (
            mt.txt LIKE 'symbol:import:%'
            OR EXISTS (
              SELECT 1 FROM entities e_to
              WHERE e_to.id = rel.to_id AND e_to.kind = 'component'
            )
          )
      `,
        )
        .all(...familyNames) as {
        line: number;
        column: number;
        data_json: string | null;
        in_name: string;
        file: string;
      }[];

      for (const usage of results) {
        if (isExcludedFromUsage(usage.file)) continue;
        if (defFiles.has(usage.file)) continue;
        if (seenUsageFiles.has(usage.file)) continue;
        seenUsageFiles.add(usage.file);

        let tag = query;
        if (usage.data_json) {
          try {
            const data = JSON.parse(decodeRowPayload(usage.data_json));
            if (data.displayLabel) tag = data.displayLabel;
          } catch {
            /* empty */
          }
        }
        if (tag !== query) sawIndirectUsage = true;

        externalUsages.push({
          kind: "render",
          name: tag,
          file: usage.file,
          loc: { line: usage.line || 0, column: usage.column || 0 },
          in: usage.in_name || "unknown",
        });
      }

      // Call-shaped usages of imported symbols (e.g. a HOC applied at module
      // level: `export default connect()(App)`). JSX usage is captured by the
      // `usage-render-call` query above; plain calls carry their file in the
      // relation row rather than through an owning entity, so read it directly.
      const callResults = project
        .db!.db.prepare(
          `
        SELECT DISTINCT NULLIF(uc.line, 0) AS line, NULLIF(uc.column, -1) AS column,
               uc.data_json,
               f.path as file
        FROM relations uc
        JOIN files f ON uc.file_id = f.id
        WHERE uc.kind = 'usage-call'
          AND uc.label IN (${labelPlaceholders})
      `,
        )
        .all(...familyNames) as {
        line: number;
        column: number;
        data_json: string | null;
        file: string;
      }[];

      for (const usage of callResults) {
        if (isExcludedFromUsage(usage.file)) continue;
        if (defFiles.has(usage.file)) continue;
        if (seenUsageFiles.has(usage.file)) continue;
        seenUsageFiles.add(usage.file);

        let tag = query;
        let inName = "unknown";
        if (usage.data_json) {
          try {
            const data = JSON.parse(decodeRowPayload(usage.data_json));
            if (data.displayLabel) tag = data.displayLabel;
            if (data.ownerKind) inName = data.ownerKind;
          } catch {
            /* empty */
          }
        }
        if (tag !== query) sawIndirectUsage = true;

        externalUsages.push({
          kind: "call",
          name: tag,
          file: usage.file,
          loc: { line: usage.line || 0, column: usage.column || 0 },
          in: inName,
        });
      }

      // Expression-position references to imported bindings: a component
      // passed as a prop value (`dialogType: NotifyConfirmModal`) or a barrel
      // re-export (`export default ConfirmModal`) is a usage-read whose source
      // is the import symbol (`symbol:import:<file>:<localName>`). Restricting
      // to that id keeps same-name local variables out of the usage list.
      const referenceResults = project
        .db!.db.prepare(
          `
        SELECT DISTINCT NULLIF(ur.line, 0) AS line, NULLIF(ur.column, -1) AS column,
               ur.data_json,
               f.path as file
        FROM relations ur
        JOIN id_map mf ON mf.n = ur.from_id
        JOIN files f ON ur.file_id = f.id
        WHERE ur.kind = 'usage-read'
          AND mf.txt LIKE 'symbol:import:%'
          AND ur.label IN (${labelPlaceholders})
      `,
        )
        .all(...familyNames) as {
        line: number;
        column: number;
        data_json: string | null;
        file: string;
      }[];

      for (const usage of referenceResults) {
        if (isExcludedFromUsage(usage.file)) continue;
        if (defFiles.has(usage.file)) continue;
        if (seenUsageFiles.has(usage.file)) continue;
        seenUsageFiles.add(usage.file);

        let tag = query;
        let inName = "unknown";
        if (usage.data_json) {
          try {
            const data = JSON.parse(decodeRowPayload(usage.data_json));
            if (data.displayLabel) tag = data.displayLabel;
            if (data.ownerKind) inName = data.ownerKind;
          } catch {
            /* empty */
          }
        }
        if (tag !== query) sawIndirectUsage = true;

        externalUsages.push({
          kind: "reference",
          name: tag,
          file: usage.file,
          loc: { line: usage.line || 0, column: usage.column || 0 },
          in: inName,
        });
      }

      // An impact query for a wrapped component includes the definition: the
      // wrapper sites only make sense in terms of the target it renders.
      if (sawIndirectUsage) {
        for (const definition of definitions_results) {
          if (seenUsageFiles.has(definition.file)) continue;
          seenUsageFiles.add(definition.file);
          externalUsages.push({
            kind: "definition",
            name: definition.name,
            file: definition.file,
            loc: definition.loc,
          });
        }
      }
    }

    if (definitions_results.length === 0) {
      // A symbol missing from the local (root package) index may still be
      // exported by a workspace sibling, where usages are not visible here.
      const owningPackage = this.findExportingPackage(
        project,
        projectPath,
        subProject,
        query,
      );
      if (owningPackage) {
        return {
          definitions: definitions_results,
          externalUsages,
          references,
          completeness: "partial",
          partialReason:
            `Symbol "${query}" was not found in the local analysis but is exported by workspace package "${owningPackage}"; ` +
            `definitions and usages may be incomplete. Use 'search_workspace_symbol' or 'grep_search' to verify.`,
        };
      }
    }

    if (resolvedViaReExport) {
      return {
        definitions: definitions_results,
        externalUsages,
        references,
        completeness: "partial",
        partialReason: reExportPartialReason,
      };
    }

    const tierReason = this.indexTierPartialReason(
      project,
      includeUsages,
      deepenOutcome,
      {
        cappedDefinitions: cappedDefinitionFiles,
        importerTotal,
        importerCapped: importersCapped,
        importerOutcome,
        importDiscoveryComplete,
        importDiscoveryFailedPackages,
      },
    );
    return {
      definitions: definitions_results,
      externalUsages,
      references,
      completeness: tierReason ? "partial" : "verified",
      ...(tierReason ? { partialReason: tierReason } : {}),
    };
  }

  /**
   * Why an index-tier answer cannot be called verified, or undefined when the
   * project holds full rows. Deepening recovers the definition files (props,
   * declarations) and — for usage queries — the importer files that record
   * render edges. Anything the per-query caps or a failed deepen left behind
   * keeps the answer partial with a reason naming the gap.
   */
  private indexTierPartialReason(
    project: ProjectInfo,
    includeUsages: boolean,
    deepenOutcome: DeepenOutcome | undefined,
    extra?: {
      cappedDefinitions: number;
      importerTotal: number;
      importerCapped: boolean;
      importerOutcome?: DeepenOutcome;
      importDiscoveryComplete?: boolean;
      importDiscoveryFailedPackages?: number;
    },
  ): string | undefined {
    if (this.projectTier(project) !== "index") return undefined;
    const parts: string[] = [];
    const exactHint =
      `Re-run the analysis with \`"analysisTier": "full"\` if the answer must be exact.`;
    if (deepenOutcome && deepenOutcome.filesFailed > 0) {
      parts.push(
        `${deepenOutcome.filesFailed} file(s) holding this symbol could not be ` +
          `deepened, so their props and edges are missing. ${exactHint}`,
      );
    }
    if (extra && extra.cappedDefinitions > 0) {
      parts.push(
        `${extra.cappedDefinitions} definition file(s) exceed the per-query ` +
          `deepen cap (${MAX_DEEPEN_FILES_PER_QUERY} files), so their props may ` +
          `be missing. ${exactHint}`,
      );
    }
    if (includeUsages) {
      const importerFailed = extra?.importerOutcome?.filesFailed ?? 0;
      // Usages are complete only when importer discovery read every package
      // database (and resolved its workspace imports) and every importer
      // found was deepened within the caps.
      const discoveryIncomplete = extra?.importDiscoveryComplete === false;
      const importersCovered =
        !discoveryIncomplete &&
        !extra?.importerCapped &&
        importerFailed === 0 &&
        // A thrown deepen is swallowed by the caller as `undefined`; when
        // importers exist but none were accounted for, stay partial.
        !(extra && extra.importerTotal > 0 && !extra.importerOutcome);
      if (importerFailed > 0) {
        parts.push(
          `${importerFailed} consumer file(s) could not be deepened, so usages ` +
            `recorded there are missing. ${exactHint}`,
        );
      } else if (extra?.importerCapped) {
        parts.push(
          `More than ${MAX_IMPORTER_DEEPEN_FILES_PER_QUERY} files import the ` +
            `defining file(s); only the first ${MAX_IMPORTER_DEEPEN_FILES_PER_QUERY} ` +
            `were deepened, so the usage list is a lower bound. ${exactHint}`,
        );
      } else if (discoveryIncomplete) {
        const failed = extra?.importDiscoveryFailedPackages ?? 0;
        parts.push(
          `Importer discovery was incomplete` +
            (failed > 0
              ? `: ${failed} package database(s) could not be read`
              : `: some workspace imports could not be resolved to files`) +
            `, so consumers there may be missing from the usage list. ${exactHint}`,
        );
      }
      if (
        !importersCovered &&
        importerFailed === 0 &&
        !extra?.importerCapped &&
        !discoveryIncomplete
      ) {
        parts.push(
          "This project is analysed at the index tier: render usages are " +
            "recorded in consumer files, which have not all been deepened. " +
            "Treat the usage list as a lower bound.",
        );
      }
    }
    return parts.length > 0 ? parts.join(" ") : undefined;
  }

  /**
   * The cross-package import index for an open project, built on first use
   * and dropped whenever a re-analysis rewrites the package databases.
   */
  private getImportIndex(project: ProjectInfo): ImportIndex {
    if (!project.importIndexCache) {
      project.importIndexCache = buildImportIndex(
        project.deepenPackages ?? [],
        project.projectPath,
      );
    }
    return project.importIndexCache;
  }

  /**
   * Map root-DB definition files to the package files holding them. In a
   * single-package project the root-DB path is the stored path; in a
   * monorepo each package srcDir is tried so the same relative path in
   * different packages stays distinct. Files with no match are counted as
   * unmapped so the caller can report them instead of silently skipping.
   */
  private definitionFileRefs(
    project: ProjectInfo,
    definitionFiles: readonly string[],
  ): { refs: FileRef[]; unmapped: number } {
    const index = this.getImportIndex(project);
    const packages = project.deepenPackages ?? [];
    const byKey = new Map<string, FileRef>();
    let unmapped = 0;
    for (const file of definitionFiles) {
      const normalized = file.startsWith("/") ? file : `/${file}`;
      let mapped = false;
      for (const pkg of packages) {
        const abs = path.join(pkg.srcDir, `.${normalized}`);
        const candidates = [
          index.targetByAbsPath.get(abs),
          ...(index.extlessTargetsByAbsPath.get(
            stripModuleExtension(abs),
          ) ?? []),
        ];
        for (const ref of candidates) {
          if (ref) {
            byKey.set(fileRefKey(ref), ref);
            mapped = true;
          }
        }
      }
      if (!mapped) unmapped += 1;
    }
    return { refs: [...byKey.values()], unmapped };
  }

  /**
   * Index-tier files in any package whose imports resolve to one of
   * `definitionFiles`, excluding the definition files themselves. Import
   * rows exist at the index tier, which makes this discovery independent
   * of the usage edges that only deepening produces. Already-full files
   * are filtered out by tier.
   */
  private findImporterTargets(
    project: ProjectInfo,
    definitionFiles: readonly string[],
  ): {
    targets: FileRef[];
    discoveryComplete: boolean;
    failedPackages: number;
  } {
    const index = this.getImportIndex(project);
    const packages = project.deepenPackages ?? [];
    const srcDirByDbPath = new Map(
      packages.map((pkg) => [pkg.packageDbPath, pkg.srcDir]),
    );
    const definitionRefs = this.definitionFileRefs(project, definitionFiles)
      .refs;
    const definitionKeys = new Set(definitionRefs.map(fileRefKey));
    const byKey = new Map<string, FileRef>();
    for (const ref of definitionRefs) {
      const srcDir = srcDirByDbPath.get(ref.packageDbPath);
      if (!srcDir) continue;
      const stored = ref.filePath.startsWith("/")
        ? ref.filePath
        : `/${ref.filePath}`;
      const abs = path.join(srcDir, `.${stored}`);
      for (const importer of index.importersByTargetAbs.get(abs) ?? []) {
        const key = fileRefKey(importer);
        if (definitionKeys.has(key)) continue;
        if (!index.indexFileKeys.has(key)) continue;
        byKey.set(key, importer);
      }
    }
    return {
      targets: [...byKey.values()],
      discoveryComplete:
        index.complete && index.unresolvedWorkspaceImports === 0,
      failedPackages: index.failedPackages,
    };
  }

  /** Deepen explicit package files inside an already-open project record. */
  private async deepenProjectTargets(
    project: ProjectInfo,
    targets: readonly FileRef[],
  ): Promise<DeepenOutcome | undefined> {
    const deepener = this.projectDeepener(project);
    if (!deepener || targets.length === 0) return undefined;
    const byPackage = new Map<string, string[]>();
    for (const target of targets) {
      const files = byPackage.get(target.packageDbPath);
      if (files) files.push(target.filePath);
      else byPackage.set(target.packageDbPath, [target.filePath]);
    }
    const outcome: DeepenOutcome = {
      filesDeepened: 0,
      filesFailed: 0,
      packages: 0,
    };
    for (const [packageDbPath, files] of byPackage) {
      const result = await deepener.ensureDeepenedInPackage(
        packageDbPath,
        files,
      );
      outcome.filesDeepened += result.filesDeepened;
      outcome.filesFailed += result.filesFailed;
      outcome.packages += result.packages;
    }
    // Node details embed the files' full data; drop them so the next read
    // rebuilds from the deepened rows.
    project.nodeDetailCache.clear();
    return outcome;
  }

  /**
   * Deepen every remaining index-tier file of an open project, for graph-wide
   * tools whose answers are silently wrong (missing edges) on index rows.
   * Returns undefined for a full-tier project. The tier cache is invalidated
   * afterwards because the stored rows changed tier.
   */
  private async ensureProjectFullyDeepened(
    project: ProjectInfo,
  ): Promise<DeepenOutcome | undefined> {
    const deepener = this.projectDeepener(project);
    if (!deepener) return undefined;
    const outcome = await deepener.ensureAllDeepened();
    project.nodeDetailCache.clear();
    project.analysisTierCache = undefined;
    return outcome;
  }

  /**
   * Partial reason for a graph-wide tool that deepened everything it could:
   * undefined when nothing is missing, a specific reason for failed files,
   * and a generic one when the deepen itself threw (swallowed by callers).
   */
  private tierDeepenPartialReason(
    project: ProjectInfo,
    outcome: DeepenOutcome | undefined,
  ): string | undefined {
    if (outcome) {
      if (outcome.filesFailed === 0) return undefined;
      return (
        `${outcome.filesFailed} file(s) could not be deepened from the index ` +
        `tier, so their edges are missing from this answer. ` +
        `Re-run the analysis with \`"analysisTier": "full"\` if the answer must be exact.`
      );
    }
    if (this.projectTier(project) !== "index") return undefined;
    return (
      "This project is analysed at the index tier and its files could not be " +
      "deepened for this query, so edges recorded in consumer files may be " +
      "missing. Treat the result as a lower bound."
    );
  }

  /**
   * Deepen only the index-tier files reachable from `seedFiles` (relation
   * edges plus import hops in both directions), instead of the whole
   * project. Returns undefined when no closure can be planned — full-tier
   * project, or seeds that map to no package file — so callers fall back to
   * deepening everything (#236 behaviour as the worst case).
   */
  private async ensureClosureDeepened(
    project: ProjectInfo,
    seedFiles: readonly string[],
    maxFiles: number = MAX_CLOSURE_DEEPEN_FILES_PER_QUERY,
  ): Promise<ClosureDeepenOutcome | undefined> {
    if (this.projectTier(project) !== "index") return undefined;
    const { refs } = this.definitionFileRefs(project, seedFiles);
    if (refs.length === 0) return undefined;
    const index = this.getImportIndex(project);
    return deepenClosure(
      refs,
      {
        deepen: (batch) => this.deepenProjectTargets(project, batch),
        neighbors: (batch) => this.closureNeighbors(project, batch),
        isIndexFile: (ref) => index.indexFileKeys.has(fileRefKey(ref)),
      },
      maxFiles,
    );
  }

  /**
   * Partial reason for a graph-wide tool that deepened its closure:
   * undefined when the closure completed, otherwise what is missing.
   */
  private closurePartialReason(
    outcome: ClosureDeepenOutcome,
  ): string | undefined {
    if (outcome.completed) return undefined;
    const parts: string[] = [];
    if (outcome.filesFailed > 0) {
      parts.push(
        `${outcome.filesFailed} file(s) could not be deepened from the index ` +
          `tier, so their edges are missing from this answer.`,
      );
    }
    if (outcome.budgetHit) {
      parts.push(
        `Deepening stopped after ${outcome.filesAttempted} file(s) (budget) ` +
          `with files still at the index tier, so edges they would add are ` +
          `missing from this answer.`,
      );
    }
    if (outcome.readFailed) {
      parts.push(
        `Part of the graph could not be walked because a package database ` +
          `could not be read.`,
      );
    }
    if (parts.length === 0) return undefined;
    return (
      parts.join(" ") +
      ` Re-run the analysis with \`"analysisTier": "full"\` if the answer must be exact.`
    );
  }

  /**
   * Tier handling for graph-wide tools: deepen the seed closure when one
   * can be planned, otherwise deepen everything. Returns the partial
   * reason to report, or undefined when nothing index-tier is missing.
   */
  private async graphTierReason(
    project: ProjectInfo,
    seedFiles: readonly string[],
  ): Promise<string | undefined> {
    if (this.projectTier(project) !== "index") return undefined;
    const closure = await this.ensureClosureDeepened(project, seedFiles).catch(
      () => undefined,
    );
    if (closure) return this.closurePartialReason(closure);
    const outcome = await this.ensureProjectFullyDeepened(project).catch(
      () => undefined,
    );
    return this.tierDeepenPartialReason(project, outcome);
  }

  /**
   * `graphTierReason` with seeds resolved by symbol name. The name scan
   * runs only on index-tier projects: on a full-tier project it would be
   * wasted work (and an extra query against databases tools already read).
   */
  private async graphTierReasonForName(
    project: ProjectInfo,
    name: string,
  ): Promise<string | undefined> {
    if (this.projectTier(project) !== "index") return undefined;
    return this.graphTierReason(
      project,
      this.findNamedDefinitionFiles(project, name),
    );
  }

  /**
   * Files adjacent to `refs`: import/importer hops from the import index,
   * plus both endpoint files and the recording file of every relation in
   * the refs' own package databases. Throws when a package database cannot
   * be opened — the closure planner turns that into an incomplete outcome.
   */
  private async closureNeighbors(
    project: ProjectInfo,
    refs: readonly FileRef[],
  ): Promise<FileRef[]> {
    const index = this.getImportIndex(project);
    const packages = project.deepenPackages ?? [];
    const srcDirByDbPath = new Map(
      packages.map((pkg) => [pkg.packageDbPath, pkg.srcDir]),
    );
    const byKey = new Map<string, FileRef>();
    const add = (ref: FileRef): void => {
      byKey.set(fileRefKey(ref), ref);
    };
    for (const ref of refs) {
      const srcDir = srcDirByDbPath.get(ref.packageDbPath);
      if (!srcDir) continue;
      const stored = ref.filePath.startsWith("/")
        ? ref.filePath
        : `/${ref.filePath}`;
      const abs = path.join(srcDir, `.${stored}`);
      for (const importer of index.importersByTargetAbs.get(abs) ?? []) {
        add(importer);
      }
      for (const target of index.importTargetsByImporterAbs.get(abs) ?? []) {
        add(target);
      }
    }
    const byPackage = new Map<string, string[]>();
    for (const ref of refs) {
      const files = byPackage.get(ref.packageDbPath);
      if (files) files.push(ref.filePath);
      else byPackage.set(ref.packageDbPath, [ref.filePath]);
    }
    for (const [dbPath, storedPaths] of byPackage) {
      const db = this.packageDbHandle(project, dbPath);
      if (!db) {
        throw new Error(
          `Cannot read package database ${dbPath} while expanding the graph`,
        );
      }
      const placeholders = storedPaths.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT f1.path AS a, f2.path AS b, fr.path AS rec
           FROM relations r
           JOIN entities e1 ON e1.id = r.from_id
           JOIN scopes s1 ON s1.id = e1.scope_id
           JOIN files f1 ON f1.id = s1.file_id
           JOIN entities e2 ON e2.id = r.to_id
           JOIN scopes s2 ON s2.id = e2.scope_id
           JOIN files f2 ON f2.id = s2.file_id
           JOIN files fr ON fr.id = r.file_id
           WHERE fr.path IN (${placeholders})
              OR f1.path IN (${placeholders})
              OR f2.path IN (${placeholders})`,
        )
        .all(...storedPaths, ...storedPaths, ...storedPaths) as Array<{
        a: string;
        b: string;
        rec: string;
      }>;
      for (const row of rows) {
        add({ packageDbPath: dbPath, filePath: row.a });
        add({ packageDbPath: dbPath, filePath: row.b });
        add({ packageDbPath: dbPath, filePath: row.rec });
      }
    }
    return [...byKey.values()];
  }

  /**
   * Files declaring a symbol called `name`, found without deepening: scans
   * the root DB and every package DB handle for declared symbols.
   * Best-effort by design — an unreadable database yields no seeds from it,
   * and empty seeds make the caller fall back to deepening everything.
   */
  private findNamedDefinitionFiles(
    project: ProjectInfo,
    name: string,
  ): string[] {
    const files = new Set<string>();
    const scan = (db: Database.Database): void => {
      try {
        // The symbols table holds only declarations (import bindings are
        // entities without symbols), and at the index tier a component's
        // entity kind is still 'normal' — so match on the symbol name with
        // no kind constraint.
        const rows = db
          .prepare(
            `SELECT DISTINCT f.path AS file
             FROM symbols s
             JOIN entities e ON e.id = s.entity_id
             JOIN scopes sc ON sc.id = e.scope_id
             JOIN files f ON f.id = sc.file_id
             WHERE s.name = ?`,
          )
          .all(name) as Array<{ file: string }>;
        for (const row of rows) files.add(row.file);
      } catch {
        // Best-effort scan: a database that cannot answer contributes no
        // seeds, and the caller falls back to deepening everything.
      }
    };
    if (project.db?.db) scan(project.db.db);
    for (const pkg of project.deepenPackages ?? []) {
      const handle = this.packageDbHandle(project, pkg.packageDbPath);
      if (handle) scan(handle);
    }
    return [...files];
  }

  async getSymbolUsagesWithContext(
    projectPath: string,
    query: string,
    subProject?: string,
    strict: boolean = true,
    contextLines: number = 2,
    exclude?: string[],
  ) {
    const symbolInfo = await this.findSymbol(
      projectPath,
      query,
      subProject,
      strict,
      false,
      true,
      exclude,
    );

    const allUsages: SymbolSearchResult[] = [];
    symbolInfo.definitions.forEach((def) => {
      if (def.usages) allUsages.push(...def.usages);
    });
    if (symbolInfo.externalUsages) {
      allUsages.push(...symbolInfo.externalUsages);
    }

    const fileCache = new Map<string, string[]>();
    const results = [];

    const analysisPath = this.getAnalysisPath(projectPath, subProject);

    for (const usage of allUsages) {
      const fullPath = path.resolve(
        analysisPath,
        usage.file.startsWith("/") ? usage.file.slice(1) : usage.file,
      );

      if (!fs.existsSync(fullPath)) continue;

      let lines = fileCache.get(fullPath);
      if (!lines) {
        lines = fs.readFileSync(fullPath, "utf-8").split("\n");
        fileCache.set(fullPath, lines);
      }

      const lineIdx = usage.loc.line - 1;
      const start = Math.max(0, lineIdx - contextLines);
      const end = Math.min(lines.length - 1, lineIdx + contextLines);
      const context = lines.slice(start, end + 1);

      results.push({
        file: usage.file,
        line: usage.loc.line,
        column: usage.loc.column,
        in: usage.in,
        kind: usage.kind,
        context,
      });
    }

    return {
      items: results,
      completeness: symbolInfo.completeness ?? "verified",
      ...(symbolInfo.partialReason
        ? { partialReason: symbolInfo.partialReason }
        : {}),
    };
  }

  async getFieldAccesses(
    projectPath: string,
    query: string,
    fieldPath: string,
    subProject?: string,
    contextLines: number = 2,
  ): Promise<
    {
      symbol: string;
      fieldPath: string;
      results: FieldAccessResult[];
    } & CompletenessFields
  > {
    const project = await this.openProject(projectPath, subProject);
    const analysisPath = this.getAnalysisPath(projectPath, subProject);

    // Find all usage-read relations with matching field access
    const results: FieldAccessResult[] = [];
    const suffixPattern = `%.${fieldPath}`;

    const accesses = project
      .db!.db.prepare(
        `
      SELECT NULLIF(r.line, 0) AS line, NULLIF(r.column, -1) AS column, r.data_json,
             f.path AS file
      FROM relations r
      JOIN files f ON f.id = r.file_id
      WHERE r.kind = 'usage-read'
        AND (r.label = ?
             OR r.label LIKE ?)
    `,
      )
      .all(fieldPath, suffixPattern) as Array<{
      line: number;
      column: number;
      data_json: string | null;
      file: string;
    }>;

    // Look up entity IDs matching the query symbol name for owner filtering
    const queryEntityIds = new Set(
      (
        project
          .db!.db.prepare(
            `SELECT DISTINCT e.id FROM entities e JOIN symbols s ON s.entity_id = e.id WHERE s.name = ?`,
          )
          .all(query) as { id: string }[]
      ).map((r) => demapIdValue(project.db, r.id) as string),
    );

    const ownerMatched: FieldAccessResult[] = [];
    const otherResults: FieldAccessResult[] = [];

    for (const access of accesses) {
      if (!access.data_json) continue;
      const data = JSON.parse(decodeRowPayload(access.data_json)) as UsageOccurrence;
      const file = access.file;
      if (!file) continue;

      const result: FieldAccessResult = {
        file,
        line: access.line,
        column: access.column,
        owner: data.ownerKind || "unknown",
        accessPath: data.accessPath || [],
        displayLabel: data.displayLabel || "",
        context: [],
      };

      if (data.ownerId && queryEntityIds.has(data.ownerId)) {
        ownerMatched.push(result);
      } else {
        otherResults.push(result);
      }
    }

    // Use owner-matched results when available; otherwise fall back to all
    results.push(...(ownerMatched.length > 0 ? ownerMatched : otherResults));

    // Step 3: Read context lines if requested
    if (contextLines > 0) {
      const fileCache = new Map<string, string[]>();
      for (const result of results) {
        const fullPath = path.resolve(
          analysisPath,
          result.file.startsWith("/") ? result.file.slice(1) : result.file,
        );
        if (!fs.existsSync(fullPath)) continue;

        let lines = fileCache.get(fullPath);
        if (!lines) {
          lines = fs.readFileSync(fullPath, "utf-8").split("\n");
          fileCache.set(fullPath, lines);
        }

        const lineIdx = result.line - 1;
        const start = Math.max(0, lineIdx - contextLines);
        const end = Math.min(lines.length - 1, lineIdx + contextLines);
        result.context = lines.slice(start, end + 1);
      }
    }

    let completeness: Completeness = "verified";
    let partialReason: string | undefined;
    if (queryEntityIds.size === 0) {
      // Without a local definition the query cannot be owner-filtered; the
      // symbol may live in a workspace package whose accesses are elsewhere.
      const owningPackage = this.findExportingPackage(
        project,
        projectPath,
        subProject,
        query,
      );
      completeness = "partial";
      partialReason = owningPackage
        ? `Symbol "${query}" is exported by workspace package "${owningPackage}", not the local analysis; field accesses may be incomplete.`
        : `Symbol "${query}" was not found in the local analysis; field accesses may be incomplete.`;
    }

    return {
      symbol: query,
      fieldPath,
      results,
      completeness,
      ...(partialReason ? { partialReason } : {}),
    };
  }

  async getPropDefinitions(
    projectPath: string,
    query: string,
    subProject?: string,
  ) {
    const symbolInfo = await this.findSymbol(
      projectPath,
      query,
      subProject,
      true, // strict
      true, // includeProps
      false, // includeUsages
    );

    const analysisPath = this.getAnalysisPath(projectPath, subProject);
    const results = [];

    for (const def of symbolInfo.definitions) {
      let props = def.props || [];
      if (props.length === 0 && def.file && analysisPath) {
        const fullPath = path.resolve(
          analysisPath,
          def.file.startsWith("/") ? def.file.slice(1) : def.file,
        );
        if (fs.existsSync(fullPath)) {
          const content = fs.readFileSync(fullPath, "utf-8");
          props = extractPropsFromSource(content);
        }
      }
      results.push({ name: def.name, file: def.file, props });
    }

    return {
      component: query,
      definitions: results,
      completeness: symbolInfo.completeness ?? "verified",
      ...(symbolInfo.partialReason
        ? { partialReason: symbolInfo.partialReason }
        : {}),
    };
  }

  async findFiles(projectPath: string, pattern: string, subProject?: string) {
    const project = await this.openProject(projectPath, subProject);

    const rows = project.db!.db.prepare("SELECT path FROM files").all() as {
      path: string;
    }[];
    const files =
      rows.length > 0
        ? rows.map((r) => r.path)
        : Object.keys(project.graph?.files || {});

    const isGlob = /[*?[\]]/.test(pattern);
    if (isGlob) {
      const results = files.filter(
        (p) =>
          minimatch(p, pattern, { dot: true, nocase: true }) ||
          minimatch(path.basename(p), pattern, { dot: true, nocase: true }),
      );
      return results.sort();
    }

    const regex = new RegExp(pattern, "i");
    const results = files.filter(
      (p) => regex.test(p) || regex.test(path.basename(p)),
    );
    return results.sort();
  }

  async getFileImports(
    projectPath: string,
    filePath: string,
    subProject?: string,
  ) {
    const project = await this.openProject(projectPath, subProject);

    const normalizedPath = filePath.startsWith("/") ? filePath : `/${filePath}`;

    const rows = project
      .db!.db.prepare(
        `SELECT e.name, e.data_json
         FROM entities e
         JOIN scopes s ON e.scope_id = s.id
         JOIN files f ON s.file_id = f.id
         WHERE f.path = ? AND e.kind = 'import'`,
      )
      .all(normalizedPath) as { name: string; data_json: string | null }[];

    if (rows.length > 0) {
      const imports: Record<string, unknown> = {};
      for (const row of rows) {
        if (row.name) {
          imports[row.name] = JSON.parse(decodeRowPayload(row.data_json || "{}"));
        }
      }
      return imports;
    }

    const file = project.graph?.files?.[normalizedPath];
    if (!file) throw new Error(`File not found: ${normalizedPath}`);
    return file.import;
  }

  private queryStartComponents(
    db: Database.Database,
    componentName: string,
  ): ExtendedSymbolRow[] {
    return db
      .prepare(
        `
        SELECT ms.txt AS id, me.txt AS entity_id, msc.txt AS scope_id,
               s.name, s.path, s.is_alias, s.has_default, s.data_json,
               f.path as file, e.line, e.column, e.kind, e.type
        FROM symbols s
        JOIN id_map ms ON ms.n = s.id
        JOIN id_map me ON me.n = s.entity_id
        JOIN id_map msc ON msc.n = s.scope_id
        JOIN entities e ON s.entity_id = e.id
        JOIN scopes sc ON e.scope_id = sc.id
        JOIN files f ON sc.file_id = f.id
        WHERE s.name = ? AND e.kind = 'component'
      `,
      )
      .all(componentName) as ExtendedSymbolRow[];
  }

  /**
   * Open (once) and cache a read-only workspace package DB. Handles are reused
   * across graph queries and closed when the project is evicted or closed.
   */
  private packageDbHandle(
    project: ProjectInfo,
    dbPath: string,
  ): Database.Database | null {
    if (!dbPath || !fs.existsSync(dbPath)) return null;
    const handles =
      project.packageDbHandles ?? new Map<string, Database.Database>();
    project.packageDbHandles = handles;
    const cached = handles.get(dbPath);
    if (cached) return cached;
    try {
      const db = new Database(dbPath, { readonly: true });
      instrumentDatabase(db, this.tracePrefixForPackage(project, dbPath));
      handles.set(dbPath, db);
      return db;
    } catch {
      return null;
    }
  }

  /** Repo-relative trace prefix for a subproject path ("" at the root). */
  private tracePrefixForPath(projectPath: string, subPath?: string): string {
    if (!subPath) return "";
    const relative = path
      .relative(projectPath, path.resolve(projectPath, subPath))
      .replace(/\\/g, "/");
    if (!relative || relative.startsWith("..")) return "";
    return `/${relative}`;
  }

  /** Trace prefix for the workspace package stored at `dbPath`, if known. */
  private tracePrefixForPackage(project: ProjectInfo, dbPath: string): string {
    const row = (project.workspacePackageRows ?? []).find(
      (candidate) => candidate.db_path === dbPath,
    );
    return row?.path
      ? this.tracePrefixForPath(project.projectPath, row.path)
      : "";
  }

  private deepenPackages(
    project: ProjectInfo,
    analysisPath: string,
    cacheRoot: string,
  ): DeepenPackage[] {
    // Rows written before `db_path` existed, and test fixtures, can lack it;
    // such a package cannot be deepened, so the single-package entry covers
    // the root database instead.
    const rows = (project.workspacePackageRows ?? []).filter(
      (row) => typeof row.path === "string" && typeof row.db_path === "string",
    );
    if (rows.length > 0) {
      return rows.map((row) => ({
        srcDir: path.isAbsolute(row.path)
          ? row.path
          : path.resolve(cacheRoot, row.path),
        packageDbPath: path.isAbsolute(row.db_path)
          ? row.db_path
          : path.resolve(cacheRoot, row.db_path),
        name: row.name,
      }));
    }
    return [{ srcDir: analysisPath, packageDbPath: project.sqlitePath }];
  }

  /**
   * The tier is a property of the stored rows, not of the config: a package
   * database written before the setting changed keeps its rows, and a single
   * index-tier package makes the project's answers partial. Read on first use
   * so opening a project costs no extra database connection.
   */
  private projectTier(project: ProjectInfo): AnalyserTier {
    if (!project.analysisTierCache) {
      project.analysisTierCache = this.readAnalysisTier(
        project.deepenPackages ?? [],
      );
    }
    return project.analysisTierCache;
  }

  /** The deepener for an index-tier project, created on first use. */
  private projectDeepener(project: ProjectInfo): ProjectDeepener | undefined {
    if (this.projectTier(project) !== "index") return undefined;
    if (!project.deepener) {
      project.deepener = new ProjectDeepener(project.deepenPackages ?? [], {
        statsPath: `${project.sqlitePath}.deepen-stats.json`,
      });
    }
    return project.deepener;
  }

  /**
   * Drop the deepener and the recorded tier after a re-analysis rewrote the
   * package databases under it. The next query re-reads the tier.
   */
  private resetDeepener(project: ProjectInfo): void {
    project.deepener?.dispose();
    project.deepener = undefined;
    project.analysisTierCache = undefined;
    project.importIndexCache = undefined;
  }

  /** Index/full file counts across package databases (status surfaces). */
  private analysisTierCounts(packages: readonly DeepenPackage[]): {
    total: number;
    index: number;
  } {
    let total = 0;
    let index = 0;
    for (const pkg of packages) {
      let db: SqliteDB | undefined;
      try {
        db = new SqliteDB(pkg.packageDbPath, { readonly: true });
        const summary = db.getAnalysisTierSummary();
        total += summary.total;
        index += summary.index;
      } catch {
        // Unreadable package DB contributes nothing to the counts.
      } finally {
        db?.close();
      }
    }
    return { total, index };
  }

  private readAnalysisTier(packages: readonly DeepenPackage[]): AnalyserTier {
    for (const pkg of packages) {
      let db: SqliteDB | undefined;
      try {
        db = new SqliteDB(pkg.packageDbPath, { readonly: true });
        if (db.getAnalysisTierSummary().index > 0) return "index";
      } catch {
        // Unreadable package database: no tier to report, the next run
        // rewrites it.
      } finally {
        db?.close();
      }
    }
    return "full";
  }

  /**
   * Status of the project's stored analysis tier: counts reflect the package
   * databases as they are now, so files deepened on demand move from
   * `indexFiles` to `deepenedFiles` without a re-analysis.
   */
  async getAnalysisStatus(
    projectPath: string,
    subProject?: string,
  ): Promise<AnalysisStatus> {
    const project = await this.openProject(projectPath, subProject);
    const counts = this.analysisTierCounts(project.deepenPackages ?? []);
    const deepener = project.deepener;
    const active = deepener?.getActiveRun();
    const status: AnalysisStatus = {
      analysisTier: this.projectTier(project),
      totalFiles: counts.total,
      indexFiles: counts.index,
      deepenedFiles: counts.total - counts.index,
      stats: deepener?.getStats() ?? { filesDeepened: 0, calls: 0 },
      deepenInProgress: active !== null && active !== undefined,
    };
    if (active) status.activeDeepenFilesTotal = active.filesTotal;
    return status;
  }

  /**
   * Stop the project's in-flight deepen run between chunks. The tool call
   * that triggered the run still answers, with the unattempted files
   * reported as partial. Returns whether a run was actually stopped.
   */
  async cancelAnalysis(
    projectPath: string,
    subProject?: string,
  ): Promise<{ cancelled: boolean }> {
    const project = await this.openProject(projectPath, subProject);
    return { cancelled: project.deepener?.cancelActive() ?? false };
  }

  /**
   * Deepen every remaining index-tier file (the UI's "Deepen all" action).
   * Counts in the response reflect the stored rows after the run, so the
   * caller can refresh tier surfaces without a separate status round-trip.
   */
  async deepenAll(
    projectPath: string,
    subProject?: string,
  ): Promise<DeepenAllResponse> {
    const project = await this.openProject(projectPath, subProject);
    const outcome = await this.ensureProjectFullyDeepened(project);
    const counts = this.analysisTierCounts(project.deepenPackages ?? []);
    return {
      filesDeepened: outcome?.filesDeepened ?? 0,
      filesFailed: outcome?.filesFailed ?? 0,
      ...(outcome?.aborted ? { aborted: true } : {}),
      analysisTier: counts.index > 0 ? "index" : "full",
      indexFiles: counts.index,
      totalFiles: counts.total,
      deepenedFiles:
        project.deepener?.getStats().filesDeepened ??
        counts.total - counts.index,
    };
  }

  /**
   * Deepen index-tier files so a query sees their full analysis (props,
   * renders, usage edges). Returns undefined for a full-tier project, which
   * needs no work, and never deepens a file twice.
   */
  async deepenFilesForProject(
    projectPath: string,
    subProject: string | undefined,
    filePaths: readonly string[],
  ): Promise<DeepenOutcome | undefined> {
    if (filePaths.length === 0) return undefined;
    const project = await this.openProject(projectPath, subProject);
    return this.deepenProjectFiles(project, filePaths);
  }

  /** Deepen `filePaths` inside an already-open project record. */
  private async deepenProjectFiles(
    project: ProjectInfo,
    filePaths: readonly string[],
  ): Promise<DeepenOutcome | undefined> {
    const deepener = this.projectDeepener(project);
    if (!deepener || filePaths.length === 0) return undefined;
    const outcome = await deepener.ensureDeepened(filePaths);
    // Node details embed the file's full data; drop them so the next read
    // rebuilds from the deepened rows.
    project.nodeDetailCache.clear();
    return outcome;
  }

  /** Close cached package DB handles when a project leaves the cache. */
  private closePackageDbHandles(project: ProjectInfo) {
    // Resident deepen connections are tied to the same lifetime as the cached
    // package handles: both hold the package DBs open and both go stale when a
    // watcher re-analysis rewrites them.
    project.deepener?.dispose();
    project.deepener = undefined;
    const handles = project.packageDbHandles;
    if (!handles) return;
    for (const db of handles.values()) {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
    handles.clear();
    project.packageDbHandles = undefined;
  }

  /**
   * Every DB that can hold hierarchy/render rows for a project: the owning
   * package (when the start component lives there), the root DB, and every
   * other existing workspace package DB. Ordering is deterministic and the
   * owning package comes first so its rows win before cross-package names.
   */
  private buildGraphQuerySources(
    project: ProjectInfo,
    projectPath: string,
    owningPackage?: { dbPath: string; packagePath: string },
  ): GraphQuerySource[] {
    const sources: GraphQuerySource[] = [];
    const seen = new Set<string>();
    const add = (source: GraphQuerySource) => {
      if (seen.has(source.dbPath)) return;
      seen.add(source.dbPath);
      sources.push(source);
    };

    if (owningPackage) {
      const db =
        owningPackage.dbPath === project.sqlitePath
          ? project.db!.db
          : this.packageDbHandle(project, owningPackage.dbPath);
      if (db) {
        add({
          db,
          dbPath: owningPackage.dbPath,
          packagePath: owningPackage.packagePath,
          mapFile: (file) =>
            this.mapPackageFile(projectPath, owningPackage.packagePath, file),
        });
      }
    }

    add({
      db: project.db!.db,
      dbPath: project.sqlitePath,
      mapFile: (file) => file,
    });

    for (const pkg of project.workspacePackageRows ?? []) {
      if (!pkg.db_path) continue;
      if (pkg.path === owningPackage?.packagePath) continue;
      if (pkg.db_path === project.sqlitePath || seen.has(pkg.db_path)) continue;
      const db = this.packageDbHandle(project, pkg.db_path);
      if (!db) continue;
      add({
        db,
        dbPath: pkg.db_path,
        packagePath: pkg.path,
        mapFile: (file) =>
          this.mapPackageFile(projectPath, pkg.path, file),
      });
    }

    return sources;
  }

  /**
   * When a component lives in another workspace package, find it through
   * package_export_index and return the cached read-only package DB. The
   * handle is owned by the project cache, so callers must not close it.
   */
  private openWorkspacePackageForComponent(
    project: ProjectInfo,
    componentName: string,
  ): {
    db: Database.Database;
    rows: ExtendedSymbolRow[];
    packagePath: string;
    dbPath: string;
  } | null {
    const workspaceDbPath = project.workspaceDbPath;
    const packages = project.workspacePackageRows;
    if (!workspaceDbPath || !packages || packages.length === 0) return null;
    if (!fs.existsSync(workspaceDbPath)) return null;

    let central: Database.Database | null = null;
    try {
      central = new Database(workspaceDbPath, { readonly: true });
      const matches = central
        .prepare(
          `
          SELECT DISTINCT package_name
          FROM package_export_index
          WHERE export_name = ? AND export_kind != 'type'
        `,
        )
        .all(componentName) as { package_name: string }[];

      for (const match of matches) {
        const pkg = packages.find((row) => row.name === match.package_name);
        if (!pkg || !pkg.db_path) continue;
        const db = this.packageDbHandle(project, pkg.db_path);
        if (!db) continue;
        const rows = this.queryStartComponents(db, componentName);
        if (rows.length > 0) {
          return {
            db,
            rows,
            packagePath: pkg.path,
            dbPath: pkg.db_path,
          };
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      central?.close();
    }
  }

  /**
   * Find the workspace package that exports `symbol`, from the central
   * package_export_index. Read-only: opens only existing DBs and never runs
   * an analysis. Returns null when the index is unavailable or has no match.
   */
  private findExportingPackage(
    project: ProjectInfo,
    projectPath: string,
    subProject: string | undefined,
    symbol: string,
  ): string | null {
    const workspaceDbPath =
      project.workspaceDbPath ?? this._findWorkspaceDb(projectPath, subProject);
    if (!workspaceDbPath || !fs.existsSync(workspaceDbPath)) return null;
    let db: Database.Database | null = null;
    try {
      db = new Database(workspaceDbPath, { readonly: true });
      const row = db
        .prepare(
          `SELECT package_name FROM package_export_index
           WHERE export_name = ? AND export_kind != 'type'
           ORDER BY package_name LIMIT 1`,
        )
        .get(symbol) as { package_name?: string } | undefined;
      return row?.package_name ?? null;
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }

  /** Map a package-relative file path to a workspace-relative path. */
  private mapPackageFile(
    projectPath: string,
    packagePath: string,
    file: string,
  ): string {
    const relativePackage = path.relative(projectPath, packagePath);
    const segments = [relativePackage, file.replace(/^\/+/, "")].filter(
      (segment) => segment.length > 0,
    );
    return "/" + segments.join("/").replace(/\\/g, "/");
  }

  private dedupeRenderedBy<T extends { id: string; file: string }>(
    rows: T[],
  ): T[] {
    const seen = new Set<string>();
    const result: T[] = [];
    for (const row of rows) {
      const key = row.file || row.id;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(row);
    }
    return result;
  }

  async getComponentHierarchy(
    projectPath: string,
    componentName: string,
    subProject?: string,
    depth: number = 2,
  ): Promise<
    | ({
        component: string;
        hierarchies: ComponentHierarchyNode[];
        renderedBy: { id: string; name: string; file: string }[];
      } & CompletenessFields)
    | { error: string; hint?: string }
  > {
    const project = await this.openProject(projectPath, subProject);

    // The hierarchy is built from render edges, which the index tier never
    // wrote. Deepen the component's closure first (falling back to
    // deepening everything when the component cannot be located at the
    // index tier). This must precede the start-component lookup: at the
    // index tier a component may have no component-kind symbol yet, so
    // looking it up first would report "not found" for a component that
    // exists.
    const tierReason = await this.graphTierReasonForName(
      project,
      componentName,
    );

    // Find the starting component(s). Workspace packages are stored in their
    // own DBs, so fall back to package_export_index when the root DB misses.
    let owningPackage: { dbPath: string; packagePath: string } | undefined;
    let startComponents = this.queryStartComponents(
      project.db!.db,
      componentName,
    );

    if (startComponents.length === 0) {
      const packageLookup = this.openWorkspacePackageForComponent(
        project,
        componentName,
      );
      if (packageLookup) {
        owningPackage = {
          dbPath: packageLookup.dbPath,
          packagePath: packageLookup.packagePath,
        };
        startComponents = packageLookup.rows;
      }
    }

    if (startComponents.length === 0) {
      return {
        error: `Component "${componentName}" not found.`,
        hint: `The component may be in an external monorepo package, or registered under a different name. Use 'get_symbol_info' with usages=false to find it, or 'grep_search' to locate references.`,
      };
    }

    const sources = this.buildGraphQuerySources(
      project,
      projectPath,
      owningPackage,
    );
    const startSource = owningPackage
      ? (sources[0] ?? sources.find((s) => s.dbPath === project.sqlitePath)!)
      : sources[0]!;

    const isComponentTag = (tag: string, kind?: string): boolean =>
      tag !== "Fragment" &&
      (kind === "component" ||
        (tag.length > 0 && tag[0] === tag[0]?.toUpperCase()));

    // Tags that look like components but are not defined in any locally
    // analysed DB. These are the only remaining boundary for the hierarchy.
    const unresolvedComponentTags = new Set<string>();

    interface RenderedByRow {
      id: string;
      name: string;
      file: string;
    }

    const findChildSource = (
      source: GraphQuerySource,
      render: ExtendedRenderRow,
    ): { source: GraphQuerySource; symbol: SymbolRow } | null => {
      if (render.symbol_id) {
        const symbol = source.db
          .prepare(
            `SELECT ms.txt AS id, me.txt AS entity_id, msc.txt AS scope_id,
                    s.name, s.path, s.is_alias, s.has_default, s.data_json
             FROM symbols s
             JOIN id_map ms ON ms.n = s.id
             JOIN id_map me ON me.n = s.entity_id
             JOIN id_map msc ON msc.n = s.scope_id
             WHERE s.id = (SELECT n FROM id_map WHERE txt = ?)`,
          )
          .get(render.symbol_id) as SymbolRow | undefined;
        if (symbol) return { source, symbol };
      }
      if (!isComponentTag(render.tag, render.kind)) return null;
      // Cross-package renders keep a dependency tag instead of a resolved
      // symbol id. Resolve the tag by name in the owning DB first, then the
      // root DB and the other workspace package DBs.
      for (const candidate of [
        source,
        ...sources.filter((candidate) => candidate !== source),
      ]) {
        const rows = this.queryStartComponents(candidate.db, render.tag);
        if (rows.length > 0) {
          return { source: candidate, symbol: rows[0]! };
        }
      }
      return null;
    };

    const buildHierarchy = (
      source: GraphQuerySource,
      symbolId: string,
      currentDepth: number,
      visited: Set<string>,
    ): ComponentHierarchyNode => {
      const visitKey = `${source.dbPath}:${symbolId}`;
      const sym = source.db
        .prepare(
          `SELECT ms.txt AS id, me.txt AS entity_id, msc.txt AS scope_id,
                  s.name, s.path, s.is_alias, s.has_default, s.data_json
           FROM symbols s
           JOIN id_map ms ON ms.n = s.id
           JOIN id_map me ON me.n = s.entity_id
           JOIN id_map msc ON msc.n = s.scope_id
           WHERE s.id = (SELECT n FROM id_map WHERE txt = ?)`,
        )
        .get(symbolId) as SymbolRow | undefined;
      if (!sym || currentDepth > depth || visited.has(visitKey)) {
        return {
          id: symbolId,
          name: sym?.name || "unknown",
          children: [],
          status: "limit-or-circular",
        };
      }
      visited.add(visitKey);

      const children = source.db
        .prepare(
          `SELECT mf.txt AS id, r.file_id, mt.txt AS parent_entity_id, mp.txt AS parent_render_id, r.render_index, r.tag, ms.txt AS symbol_id, r.line, r.column, r.kind, r.data_json, f.path as file FROM renders r JOIN files f ON r.file_id = f.id JOIN id_map mf ON mf.n = r.id JOIN id_map mt ON mt.n = r.parent_entity_id LEFT JOIN id_map mp ON mp.n = r.parent_render_id LEFT JOIN id_map ms ON ms.n = r.symbol_id WHERE r.parent_entity_id = (SELECT entity_id FROM symbols WHERE id = (SELECT n FROM id_map WHERE txt = ?))`,
        )
        .all(symbolId) as ExtendedRenderRow[];

      return {
        id: sym.id,
        name: sym.name,
        children: children.map((c) => {
          const child = findChildSource(source, c);
          if (child) {
            return buildHierarchy(
              child.source,
              String(child.symbol.id),
              currentDepth + 1,
              new Set(visited),
            );
          }
          if (isComponentTag(c.tag, c.kind)) {
            unresolvedComponentTags.add(c.tag);
          }
          return {
            name: c.tag,
            status: "unresolved",
            kind: c.kind,
            index: c.render_index,
          };
        }),
      };
    };

    const startEntityIds = [
      ...new Set(startComponents.map((component) => component.entity_id)),
    ];
    const startEntityIdSet = new Set(startEntityIds);

    // Relation-based renderers, keyed by each start entity instead of a
    // name-based LIMIT 1 symbol lookup (duplicate component names).
    const relationParents: RenderedByRow[] = [];
    for (const source of sources) {
      const relationParentStmt = source.db.prepare(`
        SELECT DISTINCT mf.txt as id,
                        COALESCE(s.name, e_parent.name, '') as name,
                        f.path as file
        FROM relations rel
        JOIN entities e_parent ON e_parent.id = rel.to_id
        JOIN id_map mf ON mf.n = e_parent.id
        LEFT JOIN symbols s ON s.entity_id = e_parent.id
        JOIN scopes sc ON e_parent.scope_id = sc.id
        JOIN files f ON sc.file_id = f.id
        WHERE rel.from_id = (SELECT n FROM id_map WHERE txt = ?) AND rel.kind = 'render'
          AND e_parent.kind = 'component'
      `);
      for (const entityId of startEntityIds) {
        const rows = relationParentStmt.all(entityId) as RenderedByRow[];
        for (const row of rows) {
          if (startEntityIdSet.has(row.id)) continue;
          relationParents.push({
            ...row,
            file: source.mapFile(row.file),
          });
        }
      }
    }

    // `usage-render-call` is the reliable signal when render relations are
    // missing or point at JSX owners. Resolve each owner to its enclosing
    // component through the scope chain, in every DB that can hold renderers.
    const usageParents: RenderedByRow[] = [];
    for (const source of sources) {
      const usageOwnerStmt = source.db.prepare(`
        SELECT DISTINCT mf.txt AS from_id, f.path as file
        FROM relations rel
        JOIN id_map mf ON mf.n = rel.from_id
        JOIN files f ON rel.file_id = f.id
        WHERE rel.kind = 'usage-render-call'
          AND rel.label = ?
      `);
      const resolveOwnerStmt = source.db.prepare(RESOLVE_ENCLOSING_COMPONENT_SQL);
      const directOwnerStmt = source.db.prepare(DIRECT_COMPONENT_SQL);
      const owners = usageOwnerStmt.all(componentName) as {
        from_id: string;
        file: string;
      }[];
      for (const owner of owners) {
        const resolved = (resolveOwnerStmt.get(owner.from_id) ??
          directOwnerStmt.get(owner.from_id)) as RenderedByRow | undefined;
        if (!resolved) {
          // Module-level JSX (a config object or a top-level constant) and
          // prop-passed JSX have no enclosing component entity to resolve.
          // The file is still a render site, so keep it with a module owner.
          if (!owner.file) continue;
          usageParents.push({
            id: `file:${owner.file}`,
            name: "module",
            file: source.mapFile(owner.file),
          });
          continue;
        }
        if (
          startEntityIdSet.has(resolved.id) ||
          resolved.name === componentName
        ) {
          continue;
        }
        usageParents.push({
          id: resolved.id,
          name: resolved.name,
          file: source.mapFile(resolved.file),
        });
      }
    }

    // Render relations and usage rows are complementary, not alternatives:
    // render relations only cover sites rewritten during the resolve phase,
    // while `usage-render-call` also covers files whose JSX tag was never
    // linked back to the component. Union them for every component.
    // `renderedBy` is shipped-source renderer discovery, so test files are
    // dropped here — the same exclusion symbol lookups apply (#277).
    const renderedBy = this.dedupeRenderedBy([
      ...relationParents,
      ...usageParents,
    ]).filter((row) => !isTestFile(row.file));

    const unresolved = [...unresolvedComponentTags];
    const boundaryReason =
      unresolved.length > 0
        ? `Child component${unresolved.length === 1 ? "" : "s"} ${unresolved
            .map((tag) => `"${tag}"`)
            .join(", ")} rendered by "${componentName}" ` +
          `${
            unresolved.length === 1 ? "is" : "are"
          } not defined in the root or any analysed workspace package database; ` +
          `results may be incomplete for components outside the analysed packages.`
        : undefined;

    const partialReason =
      [tierReason, boundaryReason].filter(Boolean).join(" ") || undefined;

    return {
      component: componentName,
      hierarchies: startComponents.map((c) =>
        buildHierarchy(startSource, String(c.id), 0, new Set()),
      ),
      renderedBy,
      completeness: partialReason ? "partial" : "verified",
      ...(partialReason ? { partialReason } : {}),
    };
  }

  async getRelations(
    projectPath: string,
    symbolId: string,
    subProject?: string,
    kind?: string,
    direction: "outgoing" | "incoming" | "both" = "both",
  ) {
    const project = await this.openProject(projectPath, subProject);

    // Relations live in consumer files' full rows; on the index tier this
    // query would return "no relations" for a component that has plenty.
    // Locate the symbol first (its row exists at the index tier) and deepen
    // its closure; when the symbol only appears after deepening, fall back
    // to deepening everything and look again.
    const symbolQuery = `
      SELECT s.id, s.name, e.id as entity_id, f.path AS file
      FROM symbols s
      JOIN entities e ON s.entity_id = e.id
      JOIN scopes sc ON sc.id = e.scope_id
      JOIN files f ON f.id = sc.file_id
      WHERE s.id = (SELECT n FROM id_map WHERE txt = ?)
    `;
    type SymbolRow = { id: string; name: string; entity_id: string; file: string };
    let symbol = project.db!.db.prepare(symbolQuery).get(symbolId) as
      | SymbolRow
      | undefined;
    if (symbol) symbol = demapRowValues(project.db, symbol, ["id", "entity_id"]);
    let tierReason: string | undefined;
    if (symbol) {
      tierReason = await this.graphTierReason(project, [symbol.file]);
    } else {
      tierReason = await this.graphTierReason(project, []);
      symbol = project.db!.db.prepare(symbolQuery).get(symbolId) as
        | SymbolRow
        | undefined;
      if (symbol) symbol = demapRowValues(project.db, symbol, ["id", "entity_id"]);
    }

    if (!symbol) {
      return { error: `Symbol "${symbolId}" not found.` };
    }

    const kindFilter = kind ? "AND r.kind = ?" : "";
    const kindParams = kind ? [kind] : [];

    const queryEdge = (selectCols: string, joinCol: string, dirLabel: string) =>
      (
        project.db!.db.prepare(
          `
        SELECT r.kind, NULLIF(r.line, 0) AS line, NULLIF(r.column, -1) AS column,
               r.data_json,
               ${selectCols}.id as other_id,
               ${selectCols}.name as other_name,
               f.path as file,
               e_other.kind as other_kind,
               e_other.type as other_type
        FROM relations r
        JOIN entities e_other ON e_other.id = r.${joinCol}
        JOIN scopes sc_other ON e_other.scope_id = sc_other.id
        JOIN files f ON sc_other.file_id = f.id
        LEFT JOIN symbols ${selectCols} ON ${selectCols}.entity_id = e_other.id
        WHERE r.${dirLabel === "outgoing" ? "from_id" : "to_id"} = (SELECT n FROM id_map WHERE txt = ?) ${kindFilter}
        ORDER BY r.kind, r.line
      `,
        )
        .all(symbol.entity_id, ...kindParams) as {
        kind: string;
        line: number;
        column: number;
        data_json: string | null;
        other_id: string;
        other_name: string | null;
        file: string;
        other_kind: string;
        other_type: string;
      }[]).map((row) => ({
        ...row,
        other_id: demapIdValue(project.db, row.other_id) as string,
      }));

    const outgoing =
      direction !== "incoming"
        ? queryEdge("s_to", "to_id", "outgoing").map((e) => ({
            kind: e.kind,
            toName: e.other_name || "anonymous",
            toId: e.other_id,
            toKind: e.other_kind,
            toType: e.other_type,
            file: e.file,
            line: e.line,
            column: e.column,
          }))
        : [];

    const incoming =
      direction !== "outgoing"
        ? queryEdge("s_from", "from_id", "incoming").map((e) => ({
            kind: e.kind,
            fromName: e.other_name || "anonymous",
            fromId: e.other_id,
            fromKind: e.other_kind,
            fromType: e.other_type,
            file: e.file,
            line: e.line,
            column: e.column,
          }))
        : [];

    return {
      symbolId: symbol.id,
      symbolName: symbol.name,
      totalOutgoing: outgoing.length,
      totalIncoming: incoming.length,
      completeness: tierReason ? ("partial" as const) : ("verified" as const),
      ...(tierReason ? { partialReason: tierReason } : {}),
      ...(outgoing.length > 0 ? { outgoing } : {}),
      ...(incoming.length > 0 ? { incoming } : {}),
    };
  }

  async traceDataFlow(
    projectPath: string,
    componentName: string,
    fieldPath: string,
    subProject?: string,
    maxDepth: number = 3,
  ) {
    const project = await this.openProject(projectPath, subProject);

    // The trace walks render edges across consumer files; deepen the
    // component's closure first (falling back to deepening everything when
    // it cannot be located at the index tier) so an index-tier project does
    // not report an empty chain.
    const tierReason = await this.graphTierReasonForName(
      project,
      componentName,
    );

    // Find the starting component(s), falling back to the package that exports
    // it. Then trace across the root DB and every workspace package DB, so an
    // app-local parent of a package-local component is still part of the chain.
    let owningPackage: { dbPath: string; packagePath: string } | undefined;
    let startRows = this.queryStartComponents(project.db!.db, componentName);

    if (startRows.length === 0) {
      const packageLookup = this.openWorkspacePackageForComponent(
        project,
        componentName,
      );
      if (packageLookup) {
        owningPackage = {
          dbPath: packageLookup.dbPath,
          packagePath: packageLookup.packagePath,
        };
        startRows = packageLookup.rows;
      }
    }

    if (startRows.length === 0) {
      return { error: `Component "${componentName}" not found.` };
    }

    const sources = this.buildGraphQuerySources(
      project,
      projectPath,
      owningPackage,
    );
    const startSource = owningPackage
      ? (sources[0] ?? sources.find((s) => s.dbPath === project.sqlitePath)!)
      : sources[0]!;

    const entities = startRows.map((row) => ({
      id: row.entity_id,
      file: startSource.mapFile(row.file),
    }));

    interface ParentRow {
      parent_entity_id: string;
      parent_name: string;
      parent_file: string;
    }

    interface UsageSource {
      owners: Database.Statement<[string], { from_id: string }>;
      resolve: Database.Statement<[string], { id: string; name: string; file: string }>;
      mapFile: (file: string) => string;
    }

    interface TraceSource {
      source: GraphQuerySource;
      findParent: Database.Statement;
      findRender: Database.Statement;
      usage: UsageSource;
    }

    const makeUsageSource = (
      db: Database.Database,
      resolveFile: (file: string) => string,
    ): UsageSource => ({
      owners: db.prepare(
        `SELECT DISTINCT mf.txt AS from_id FROM relations r JOIN id_map mf ON mf.n = r.from_id WHERE r.kind = 'usage-render-call' AND r.label = ?`,
      ) as unknown as UsageSource["owners"],
      resolve: db.prepare(RESOLVE_ENCLOSING_COMPONENT_SQL) as unknown as UsageSource["resolve"],
      mapFile: resolveFile,
    });

    // Render relations point from a component to the components/elements it
    // renders, so a parent must be a component entity.
    const traceSources: TraceSource[] = sources.map((source) => ({
      source,
      findParent: source.db.prepare(`
        SELECT DISTINCT mt.txt as parent_entity_id,
               COALESCE(s_parent.name, e_parent.name, '') as parent_name,
               f_parent.path as parent_file
        FROM relations rel
        JOIN id_map mt ON mt.n = rel.to_id
        JOIN entities e_parent ON e_parent.id = rel.to_id
        LEFT JOIN symbols s_parent ON s_parent.entity_id = e_parent.id
        JOIN scopes sc_parent ON e_parent.scope_id = sc_parent.id
        JOIN files f_parent ON sc_parent.file_id = f_parent.id
        WHERE rel.from_id = (SELECT n FROM id_map WHERE txt = ?) AND rel.kind = 'render'
          AND e_parent.kind = 'component'
      `),
      findRender: source.db.prepare(`
        SELECT r.*
        FROM renders r
        WHERE r.parent_entity_id = (SELECT n FROM id_map WHERE txt = ?) AND r.tag = ?
        LIMIT 1
      `),
      usage: makeUsageSource(source.db, source.mapFile),
    }));

    // Score a candidate parent by whether its render of the current
    // component actually passes the traced field, and whether that
    // dependency resolved to a symbol (`valueId`): a resolved field-passing
    // render outranks an unresolved one, which outranks a render that does
    // not pass the field at all (#276).
    const scoreCandidateRender = (
      render: RenderRow | undefined,
      field: string,
    ): number => {
      if (!render?.data_json) return 0;
      try {
        const data = JSON.parse(decodeRowPayload(render.data_json)) as {
          dependencies?: Array<{
            name: string;
            value: { type: string; refType?: string; valueId?: string };
          }>;
        };
        const dep = (data.dependencies || []).find((c) => c.name === field);
        if (!dep) return 0;
        return dep.value.valueId ? 2 : 1;
      } catch {
        return 0;
      }
    };

    const findNextParent = (
      currentEntityId: string,
      currentName: string,
      currentField: string,
      visited: Set<string>,
    ): {
      parent: ParentRow;
      source: TraceSource;
      alternatives?: ParentRow[];
    } | null => {
      // Gather every relation parent across sources and pick by traced-field
      // score (then deterministically by name/file) instead of DB row order.
      const byParent = new Map<
        string,
        { parent: ParentRow; source: TraceSource; score: number }
      >();
      for (const traceSource of traceSources) {
        const relationParents = (
          traceSource.findParent.all(currentEntityId) as ParentRow[]
        ).filter(
          (parent) =>
            parent.parent_entity_id !== currentEntityId &&
            !visited.has(parent.parent_entity_id),
        );
        for (const parent of relationParents) {
          const render = traceSource.findRender.get(
            parent.parent_entity_id,
            currentName,
          ) as RenderRow | undefined;
          const score = scoreCandidateRender(render, currentField);
          const existing = byParent.get(parent.parent_entity_id);
          if (!existing || score > existing.score) {
            byParent.set(parent.parent_entity_id, {
              parent,
              source: traceSource,
              score,
            });
          }
        }
      }
      if (byParent.size > 0) {
        const candidates = [...byParent.values()].sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          const byName = a.parent.parent_name.localeCompare(
            b.parent.parent_name,
          );
          if (byName !== 0) return byName;
          return a.parent.parent_file.localeCompare(b.parent.parent_file);
        });
        const best = candidates[0]!;
        const tied = candidates.filter(
          (c) =>
            c !== best &&
            c.score === best.score &&
            c.score > 0 &&
            c.parent.parent_entity_id !== best.parent.parent_entity_id,
        );
        return {
          parent: best.parent,
          source: best.source,
          ...(tied.length > 0
            ? { alternatives: tied.map((c) => c.parent) }
            : {}),
        };
      }

      // Fallback: usage-render-call rows matched by display label, with the
      // owner entity mapped to its enclosing component via the scope chain.
      for (const traceSource of traceSources) {
        const owners = traceSource.usage.owners.all(currentName);
        for (const owner of owners) {
          const resolved = traceSource.usage.resolve.get(owner.from_id);
          if (!resolved) continue;
          if (
            visited.has(resolved.id) ||
            resolved.id === currentEntityId ||
            resolved.name === currentName
          ) {
            continue;
          }
          return {
            parent: {
              parent_entity_id: resolved.id,
              parent_name: resolved.name,
              parent_file: traceSource.usage.mapFile(resolved.file),
            },
            source: traceSource,
          };
        }
      }
      return null;
    };

    interface TraceResult {
      chain: {
        step: number;
        component: string;
        file: string;
        renderLoc?: { line: number; column: number };
        expression?: { type: string; name: string; refType?: string };
      }[];
      depth: number;
      fieldFound: boolean;
      stopped?: { step: number; component: string; reason: string };
      ambiguities?: { step: number; component: string; candidates: string[] }[];
    }

    const traceFrom = (startEntity: {
      id: string;
      file: string;
    }): TraceResult => {
      const chain: TraceResult["chain"] = [];
      const visited = new Set<string>([startEntity.id]);
      let currentEntityId = startEntity.id;
      let currentEntityFile = startEntity.file;
      let currentName = componentName;
      let currentField = fieldPath;
      let currentDepth = 0;
      let fieldFound = false;
      let stopped: TraceResult["stopped"];
      const ambiguities: NonNullable<TraceResult["ambiguities"]> = [];

      while (currentDepth < maxDepth) {
        const found = findNextParent(
          currentEntityId,
          currentName,
          currentField,
          visited,
        );

        if (found?.alternatives && found.alternatives.length > 0) {
          ambiguities.push({
            step: currentDepth + 1,
            component: currentName,
            candidates: [
              found.parent.parent_name,
              ...found.alternatives.map((a) => a.parent_name),
            ],
          });
        }

        if (!found) {
          const stoppedStep = currentDepth + 1;
          chain.push({
            step: stoppedStep,
            component: currentName,
            file: currentEntityFile,
          });
          if (currentDepth < maxDepth && !fieldFound) {
            stopped = {
              step: stoppedStep,
              component: currentName,
              reason: `no matching render relation or usage-render-call row was found for "${currentName}"`,
            };
          }
          break;
        }

        const parent = found.parent;
        const render = found.source.findRender.get(
          parent.parent_entity_id,
          currentName,
        ) as RenderRow | undefined;

        let expression:
          | { type: string; name: string; refType?: string }
          | undefined;
        let nextField = currentField;
        if (render?.data_json) {
          try {
            const data = JSON.parse(decodeRowPayload(render.data_json)) as {
              dependencies?: Array<{
                name: string;
                value: { type: string; name: string; refType?: string };
              }>;
            };
            const dep = (data.dependencies || []).find(
              (candidate) => candidate.name === currentField,
            );
            if (dep) {
              fieldFound = true;
              expression = {
                type: dep.value.type,
                name: dep.value.name,
                refType: dep.value.refType,
              };
              if (expression.type === "ref" && expression.refType === "named") {
                nextField = expression.name;
              }
            }
          } catch {
            // Malformed dependency payload: advance without an expression.
          }
        }

        chain.push({
          step: currentDepth + 1,
          component: currentName,
          file: currentEntityFile,
          ...(render
            ? {
                renderLoc: {
                  line: render.line || 0,
                  column: render.column || 0,
                },
              }
            : {}),
          ...(expression ? { expression } : {}),
        });

        currentEntityId = parent.parent_entity_id;
        currentEntityFile = parent.parent_file;
        currentName = parent.parent_name;
        currentField = nextField;
        visited.add(currentEntityId);
        currentDepth++;
      }

      return {
        chain,
        depth: currentDepth,
        fieldFound,
        stopped,
        ...(ambiguities.length > 0 ? { ambiguities } : {}),
      };
    };

    const results = entities.map((entity) => traceFrom(entity));
    results.sort((a, b) => {
      if (a.fieldFound !== b.fieldFound) return b.fieldFound ? 1 : -1;
      return b.depth - a.depth;
    });

    const best: TraceResult = results[0] ?? {
      chain: [],
      depth: 0,
      fieldFound: false,
    };

    let completeness: Completeness = "verified";
    let partialReason: string | undefined;
    if (best.stopped && !best.fieldFound) {
      completeness = "partial";
      partialReason =
        `Data-flow trace stopped at step ${best.stopped.step} ("${best.stopped.component}") because ${best.stopped.reason}; ` +
        `the field "${fieldPath}" was not resolved further and results may be incomplete.`;
    }
    if (tierReason) {
      completeness = "partial";
      partialReason = partialReason
        ? `${tierReason} ${partialReason}`
        : tierReason;
    }
    if (best.ambiguities && best.ambiguities.length > 0) {
      completeness = "partial";
      const detail = best.ambiguities
        .map(
          (a) =>
            `step ${a.step} ("${a.component}"): ${a.candidates.join(", ")}`,
        )
        .join("; ");
      const reason =
        `Multiple render parents pass the traced field at ${detail}; ` +
        `the chain shows one deterministic choice and the actual origin may differ.`;
      partialReason = partialReason
        ? `${reason} ${partialReason}`
        : reason;
    }

    return {
      component: componentName,
      field: fieldPath,
      chain: best.chain,
      ambiguities: best.ambiguities,
      note:
        best.chain.length > 0
          ? "Further resolution may require reading source at the final render location."
          : "No render parent chain found for this component.",
      completeness,
      partialReason,
    };
  }

  /**
   * `get_change_impact`: transitive reverse traversal ("what breaks if I
   * change X") over the relation graph. Seed resolution and the traversal
   * itself live in changeImpact.ts; this method only resolves the project,
   * enumerates the root + workspace package DBs, and clamps the options.
   */
  async getChangeImpact(
    projectPath: string,
    seed: SeedSelector,
    options?: {
      maxDepth?: number;
      kinds?: string[];
      includeRoutes?: boolean;
      includeTests?: boolean;
      limit?: number;
    },
    subProject?: string,
  ): Promise<
    | ChangeImpactResult
    | { error: string; hint?: string; candidates?: SeedCandidate[] }
  > {
    const project = await this.openProject(projectPath, subProject);
    // Change impact expands reverse edges from every consumer file; on the
    // index tier those edges do not exist yet. Resolve the seed first (its
    // symbol row exists at the index tier) and deepen its closure; when the
    // seed only resolves after deepening, fall back to deepening everything
    // and resolve again.
    const sources = this.buildGraphQuerySources(project, projectPath);
    let resolution = resolveChangeImpactSeed(sources, seed);
    let tierReason: string | undefined;
    if ("error" in resolution) {
      tierReason = await this.graphTierReason(project, []);
      resolution = resolveChangeImpactSeed(sources, seed);
      if ("error" in resolution) return resolution;
    } else {
      tierReason = await this.graphTierReason(project, [
        resolution.seed.sourceFile,
      ]);
    }

    const maxDepth = Math.min(10, Math.max(1, options?.maxDepth ?? 5));
    const limit = Math.max(1, options?.limit ?? 200);

    const result = computeChangeImpact(sources, resolution.seed, {
      maxDepth,
      kinds: options?.kinds?.length ? options.kinds : DEFAULT_IMPACT_KINDS,
      includeTests: options?.includeTests ?? false,
      includeRoutes: options?.includeRoutes ?? false,
      limit,
    });
    if (!tierReason) return result;
    return {
      ...result,
      completeness: "partial" as const,
      partialReason: result.partialReason
        ? `${tierReason} ${result.partialReason}`
        : tierReason,
    };
  }

  async getWorkspaceInfo(projectPath: string, subProject?: string) {
    const freshness = this.getWorkspaceFreshness(projectPath, subProject);
    const analysisRoot = subProject
      ? path.resolve(projectPath, subProject)
      : projectPath;
    const workspaceDbPath = path.join(
      analysisRoot,
      ".nexiq",
      "workspace.sqlite",
    );

    if (!fs.existsSync(workspaceDbPath)) {
      // Also check for a central DB in the cache directory
      const cacheDbPath = path.join(
        analysisRoot,
        ".nexiq",
        "cache",
        "central.sqlite",
      );
      if (fs.existsSync(cacheDbPath)) {
        return { ...this._queryWorkspaceDb(cacheDbPath), ...freshness };
      }
      return {
        isMonorepo: false,
        packages: [],
        note: "No workspace database found. This may not be a monorepo.",
        ...freshness,
      };
    }

    return { ...this._queryWorkspaceDb(workspaceDbPath), ...freshness };
  }

  /**
   * Freshness of the in-memory project record: the last successful analysis
   * and whether a watcher event has arrived since. Projects that were never
   * opened in this process have no watcher, so they report `stale: false` and
   * an unknown `lastRunAt`.
   */
  private getWorkspaceFreshness(
    projectPath: string,
    subProject?: string,
  ): { lastRunAt: string | null; stale: boolean } {
    const project = this.findProjectRecord(projectPath, subProject);
    if (!project) {
      return { lastRunAt: null, stale: false };
    }

    const dirtyAt = project.dirtyAt;
    // `dirtyAt` is cleared only by a clean successful run, so its presence
    // means the current graph predates at least one relevant change. A pending
    // rerun is covered by the same marker but stated explicitly for clarity.
    const stale =
      project.watchRerunPending === true || dirtyAt !== undefined;

    return {
      lastRunAt:
        project.lastRunAt === undefined
          ? null
          : new Date(project.lastRunAt).toISOString(),
      stale,
    };
  }

  /**
   * Look up an open project record by logical path. The map key is not always
   * `projectPath:subProject` (multi-package opens use a composite key), so a
   * direct key hit is followed by a scan of the records.
   */
  private findProjectRecord(
    projectPath: string,
    subProject?: string,
  ): ProjectInfo | undefined {
    const direct = this.getProject(projectPath, subProject);
    if (direct) return direct;

    for (const project of this.projects.values()) {
      if (project.projectPath !== projectPath) continue;
      if (subProject === undefined) {
        if (project.subProject === undefined) return project;
      } else if (project.subProject === subProject) {
        return project;
      }
    }
    return undefined;
  }

  private _queryWorkspaceDb(workspaceDbPath: string) {
    const db = new Database(workspaceDbPath, { readonly: true });
    try {
      const packages = db
        .prepare(
          `
        SELECT wp.package_id, wp.name, wp.path, wp.db_path,
               COALESCE(prs.files_total, 0) as file_count,
               COALESCE(prs.status, 'unknown') as analysis_status
        FROM workspace_packages wp
        LEFT JOIN package_run_summaries prs ON wp.package_id = prs.package_id
        ORDER BY wp.name
      `,
        )
        .all() as Array<{
        package_id: string;
        name: string;
        path: string;
        db_path: string;
        file_count: number;
        analysis_status: string;
      }>;

      return {
        isMonorepo: packages.length > 0,
        packages: packages.map((p) => ({
          packageId: p.package_id,
          name: p.name,
          path: p.path,
          fileCount: p.file_count,
          analysisStatus: p.analysis_status,
        })),
      };
    } finally {
      db.close();
    }
  }

  async searchWorkspaceSymbol(
    projectPath: string,
    symbol: string,
    subProject?: string,
    packageName?: string,
  ) {
    const workspaceDbPath = this._findWorkspaceDb(projectPath, subProject);
    if (!workspaceDbPath) {
      return {
        found: false,
        matches: [],
        note: "No workspace database found. This project may not have been analyzed as a monorepo.",
      };
    }

    const db = new Database(workspaceDbPath, { readonly: true });
    try {
      const packageFilter = packageName ? "AND package_name = ?" : "";
      const packageParams = packageName ? [packageName] : [];

      const matches = db
        .prepare(
          `
        SELECT export_name, export_type, export_kind, package_name, file_path, is_default
        FROM package_export_index
        WHERE export_name = ? OR export_name LIKE ? ${packageFilter}
        ORDER BY package_name, file_path
      `,
        )
        .all(symbol, `%${symbol}%`, ...packageParams) as Array<{
        export_name: string;
        export_type: string;
        export_kind: string;
        package_name: string;
        file_path: string;
        is_default: number;
      }>;

      return {
        found: matches.length > 0,
        totalPackagesSearched: db
          .prepare("SELECT COUNT(*) as cnt FROM workspace_packages")
          .get() as { cnt: number },
        matches: matches.map((m) => ({
          exportName: m.export_name,
          exportType: m.export_type,
          exportKind: m.export_kind,
          packageName: m.package_name,
          filePath: m.file_path,
          isDefault: m.is_default === 1,
        })),
      } as {
        found: boolean;
        matches: unknown[];
        totalPackagesSearched: { cnt: number };
      };
    } finally {
      db.close();
    }
  }

  /**
   * `find_unused_exports`: conservative cleanup candidates. Fans out over the
   * root package DB and every analysed workspace package DB (same enumeration
   * as `searchEntities`), and treats an export as used when a usage relation
   * carries its name, when its entity is rendered by a parent, or when it has
   * an incoming non-structural relation. Config entry files are excluded from
   * default-export verdicts; everything else is reported as a candidate, never
   * as a final answer.
   */
  async findUnusedExports(
    projectPath: string,
    opts?: {
      packageName?: string;
      includeFiles?: boolean;
      includeTypes?: boolean;
      limit?: number;
      exclude?: string[];
    },
  ): Promise<UnusedExportsResult> {
    const project = await this.openProject(projectPath);
    if (!project.db) {
      return {
        candidates: [],
        total: 0,
        truncated: false,
        completeness: "partial",
        partialReason: "Project database is not available; open the project first.",
        ...(opts?.includeFiles ? { files: [] } : {}),
      };
    }

    const rootPackageRow = (project.workspacePackageRows ?? []).find(
      (row) => row.db_path === project.sqlitePath,
    );
    const sources: UnusedExportSource[] = [
      {
        db: project.db.db,
        dbPath: project.sqlitePath,
        packageName: rootPackageRow?.name ?? path.basename(projectPath),
        mapFile: (file) => file,
      },
    ];
    const seenDbPaths = new Set<string>([project.sqlitePath]);
    for (const pkg of project.workspacePackageRows ?? []) {
      if (!pkg.db_path || seenDbPaths.has(pkg.db_path)) continue;
      const db = this.packageDbHandle(project, pkg.db_path);
      if (!db) continue;
      seenDbPaths.add(pkg.db_path);
      sources.push({
        db,
        dbPath: pkg.db_path,
        packageName: pkg.name,
        mapFile: (file) => this.mapPackageFile(projectPath, pkg.path, file),
      });
    }

    // Unused means "no consumer edge anywhere"; at the index tier the
    // consumer edges are missing, so every used export looks unused.
    // Deepen the whole project first so the candidate list is computed from
    // complete data (the result stays `partial` by construction either way).
    const deepenOutcome = await this.ensureProjectFullyDeepened(
      project,
    ).catch(() => undefined);
    const tierReason = this.tierDeepenPartialReason(project, deepenOutcome);

    const config = this.readNexiqConfig(projectPath);
    const result = findUnusedExportCandidates(sources, {
      ...opts,
      entry: config?.entry,
      analysisPaths: config?.analysisPaths,
    });
    if (!tierReason) return result;
    return {
      ...result,
      partialReason: `${tierReason} ${result.partialReason}`,
    };
  }

  /** Read `nexiq.config.json` from the analysed root; absent config is normal. */
  private readNexiqConfig(projectPath: string): NexiqConfig | null {
    try {
      const configPath = path.join(projectPath, "nexiq.config.json");
      return JSON.parse(fs.readFileSync(configPath, "utf-8")) as NexiqConfig;
    } catch {
      return null;
    }
  }

  /**
   * `find_entity`: resolve an entity's identity when the exact name is
   * unknown but the kind is. Fans out over the root package DB and every
   * analysed workspace package DB (same enumeration as
   * `buildGraphQuerySources` without an owning package), applies a lossless
   * SQL prefilter per DB, unions and deduplicates the candidates by entity
   * id, then ranks them with the tiered fuzzy matcher.
   */
  async searchEntities(
    projectPath: string,
    query: string,
    opts?: {
      kinds?: string[];
      exportsOnly?: boolean;
      packageName?: string;
      fileGlob?: string;
      limit?: number;
      fields?: string[];
      subProject?: string;
    },
  ): Promise<{
    found: boolean;
    matches: Array<EntityCandidate & { matchTier: MatchTier; score: number }>;
    searched: { packages: number; entities: number };
  }> {
    const empty = { packages: 0, entities: 0 };
    if (!query.trim()) {
      return { found: false, matches: [], searched: empty };
    }

    const project = await this.openProject(projectPath, opts?.subProject);
    if (!project.db) {
      return { found: false, matches: [], searched: empty };
    }

    // Same fan-out as buildGraphQuerySources (root DB + every existing
    // workspace package DB), but annotated with the package name each DB
    // belongs to, which the identity blocks carry.
    const rootPackageRow = (project.workspacePackageRows ?? []).find(
      (row) => row.db_path === project.sqlitePath,
    );
    const sources: EntitySearchSource[] = [
      {
        db: project.db.db,
        packageName: rootPackageRow?.name ?? path.basename(projectPath),
        mapFile: (file) => file,
        isRootPackage: true,
      },
    ];
    const seenDbPaths = new Set<string>([project.sqlitePath]);
    for (const pkg of project.workspacePackageRows ?? []) {
      if (!pkg.db_path || seenDbPaths.has(pkg.db_path)) continue;
      const db = this.packageDbHandle(project, pkg.db_path);
      if (!db) continue;
      seenDbPaths.add(pkg.db_path);
      sources.push({
        db,
        packageName: pkg.name,
        mapFile: (file) => this.mapPackageFile(projectPath, pkg.path, file),
        isRootPackage: false,
      });
    }

    const kindFilter = opts?.kinds?.length
      ? ` AND e.kind IN (${opts.kinds.map(() => "?").join(",")})`
      : "";
    const kindParams = opts?.kinds?.length ? [...opts.kinds] : [];

    // Prefilter bound: the ranker grants compound headroom (edit distance up
    // to 3) only to names of normalized length >= 15, and a distance-3 match
    // against such a name requires a normalized query of length >= 12, so
    // shorter queries keep the tighter, cheaper bound of 2 without losing a
    // tier. Queries of normalized length <= 1 skip the fuzzy prefilter
    // entirely: they can only rank in the exact / case-insensitive tiers,
    // which the equality lookup below covers (the fuzzy `%q%` scan is what
    // made a 1-character probe cost ~565 ms on the large fixture).
    const queryNorm = normalizeEntityName(query);
    const prefilter =
      queryNorm.length <= 1
        ? {
            clause: "e.name = ? OR lower(e.name) = lower(?)",
            params: [query.trim(), query.trim().toLowerCase()],
          }
        : buildEntityPrefilter(query, queryNorm.length >= 12 ? 3 : 2);

    const entitySelect = (whereClause: string) => `
      SELECT mf.txt AS id, e.kind, e.name, e.line, e."column", e.data_json,
             f.path as file,
             ex.name as export_name, ex.is_default as export_is_default
      FROM entities e
      JOIN id_map mf ON mf.n = e.id
      JOIN scopes sc ON e.scope_id = sc.id
      JOIN files f ON sc.file_id = f.id
      LEFT JOIN symbols s ON s.entity_id = e.id
      LEFT JOIN exports ex ON ex.symbol_id = s.id
      WHERE e.kind != 'import'${kindFilter}
        AND (${whereClause})
    `;

    const candidates: EntityCandidate[] = [];
    const seenEntityIds = new Set<string>();
    let queriedPackages = 0;
    let candidatesConsidered = 0;

    // Turns one source's prefilter rows into candidates: groups the join rows
    // per entity, applies the export-index fallback, exportsOnly and fileGlob
    // filters. Shared by the main prefilter pass and the recall fallback
    // pass. Returns how many candidates were added.
    const collectRows = (
      rows: EntityPrefilterRow[],
      source: EntitySearchSource,
    ): number => {
      if (rows.length === 0) return 0;

      // Group join rows per entity: aliases produce several symbol rows and
      // exports multiply on top of them.
      const accum = new Map<string, EntityCandidateAccum>();
      for (const row of rows) {
        if (!row.name) continue;
        let entry = accum.get(row.id);
        if (!entry) {
          entry = {
            id: row.id,
            kind: row.kind,
            name: row.name,
            line: row.line,
            column: row.column,
            data_json: row.data_json,
            file: row.file,
            exportNames: new Set<string>(),
          };
          accum.set(row.id, entry);
        }
        if (row.export_name) {
          entry.exportNames.add(row.export_name);
        } else if (row.export_is_default === 1) {
          entry.exportNames.add("default");
        }
      }
      if (accum.size === 0) return 0;

      // The central package_export_index is the fallback export signal for
      // workspace package entities that have no local exports row: an exact
      // (name, file) match in the entity's own package counts as exported.
      // The root package never consults the index (its exports table is
      // authoritative and its file paths are project-relative).
      let exportIndexStmt: Database.Statement | null = null;
      // Wrapped in a holder object so TypeScript does not narrow it to null
      // across the closure boundary (assignments happen in lookupExportIndex).
      const centralRef: { db: Database.Database | null } = { db: null };
      const lookupExportIndex = (
        name: string,
        file: string,
      ): string | null => {
        if (source.isRootPackage) return null;
        const workspaceDbPath = project.workspaceDbPath;
        if (!workspaceDbPath || !fs.existsSync(workspaceDbPath)) return null;
        try {
          if (!centralRef.db) {
            centralRef.db = new Database(workspaceDbPath, { readonly: true });
          }
          if (!exportIndexStmt) {
            exportIndexStmt = centralRef.db.prepare(
              `SELECT export_name FROM package_export_index
               WHERE export_name = ? AND file_path = ? LIMIT 1`,
            );
          }
          const hit = exportIndexStmt.get(name, file) as
            | { export_name: string }
            | undefined;
          return hit?.export_name ?? null;
        } catch {
          return null;
        }
      };

      let added = 0;
      for (const entry of accum.values()) {
        if (seenEntityIds.has(entry.id)) continue;

        let isExported = entry.exportNames.size > 0;
        let exportNames = [...entry.exportNames];
        if (!isExported) {
          const indexed = lookupExportIndex(entry.name, entry.file);
          if (indexed) {
            isExported = true;
            exportNames = [indexed];
          }
        }
        if (opts?.exportsOnly && !isExported) continue;

        const filePath = source.mapFile(entry.file);
        if (
          opts?.fileGlob &&
          !minimatch(filePath, opts.fileGlob, { dot: true, nocase: true })
        ) {
          continue;
        }

        seenEntityIds.add(entry.id);
        candidatesConsidered++;
        added++;
        candidates.push({
          id: entry.id,
          kind: entry.kind,
          name: entry.name,
          displayName: extractEntityDisplayName(entry.data_json),
          packageName: source.packageName,
          filePath,
          line: entry.line ?? undefined,
          column: entry.column ?? undefined,
          isExported,
          exportNames,
        });
      }

      centralRef.db?.close();
      return added;
    };

    // Runs one SELECT shape over every source. Counts a package even when it
    // returns zero rows (mirrors the previous behavior of `searched`).
    const querySources = (whereClause: string, params: string[]): number => {
      const sql = entitySelect(whereClause);
      let packages = 0;
      for (const source of sources) {
        if (opts?.packageName && source.packageName !== opts.packageName) {
          continue;
        }
        let rows: EntityPrefilterRow[];
        try {
          rows = source.db
            .prepare(sql)
            .all(...kindParams, ...params) as EntityPrefilterRow[];
        } catch {
          continue;
        }
        packages++;
        candidatesConsidered += collectRows(rows, source);
      }
      return packages;
    };

    queriedPackages += querySources(prefilter.clause, prefilter.params);

    let ranked = rankEntityCandidates(query, candidates, {
      limit: opts?.limit,
    });

    // Recall fallback for descriptive ("type-only") queries like "the
    // sidebar component": tiered ranking needs token-group or name-tail
    // correspondence and returns nothing for them. When ranking comes back
    // sparse — fewer results than the caller's limit asks for (floored at 5)
    // or nothing above the token tier — collect additional candidates whose
    // name contains any informative query token and re-rank everything with
    // the matcher's "recall" tier enabled. The recall tier ranks below
    // "levenshtein", so established matches never move.
    const effectiveLimit = opts?.limit ?? 25;
    const aboveTokenTiers: ReadonlySet<MatchTier> = new Set([
      "exact",
      "case-insensitive",
      "normalized",
      "substring",
    ]);
    // When the tiered list already fills the limit, recall candidates can
    // never enter the slice (they rank strictly below every existing tier),
    // so the recall pass — two extra ranks plus per-token scans — is skipped.
    // A full list of token-tier hits ("side nav" -> 25 token results) is a
    // perfectly good answer without recall.
    const sparse =
      (ranked.length < Math.min(5, effectiveLimit) ||
        !ranked.some((match) => aboveTokenTiers.has(match.matchTier))) &&
      ranked.length < effectiveLimit;
    const recallTokens = sparse ? informativeQueryTokens(query) : [];

    // Recall candidate collection. Token rarity is measured per source with
    // one aggregate scan (per-token SUM of LIKEs over `entities`), then
    // tokens are fetched rarest-first, each into whatever room is left under
    // RECALL_POOL_CAP — so a common token ("bar" over 40k rows) only fills
    // what the rare tokens left open instead of flooding the pool. Candidates
    // already collected by the main pass are skipped via seenEntityIds.
    const collectRecallCandidates = (tokens: string[]): number => {
      let added = 0;
      for (const source of sources) {
        if (opts?.packageName && source.packageName !== opts.packageName) {
          continue;
        }
        if (added >= RECALL_POOL_CAP) break;

        let counts: Array<number | null>;
        try {
          const countSql = `SELECT ${tokens
            .map((_, i) => `SUM(e.name LIKE ? ESCAPE '\\') AS c${i}`)
            .join(", ")}
            FROM entities e WHERE e.kind != 'import'${kindFilter}`;
          const row = source.db
            .prepare(countSql)
            .get(...kindParams, ...tokens.map((t) => `%${escapeLikeLiteral(t)}%`)) as Record<
            string,
            number | null
          >;
          counts = tokens.map((_, i) => row[`c${i}`] ?? 0);
        } catch {
          continue;
        }
        const order = tokens
          .map((token, i) => ({
            token,
            count: counts[i] ?? 0,
            pattern: `%${escapeLikeLiteral(token)}%`,
          }))
          .filter((entry) => entry.count > 0)
          .sort((a, b) => a.count - b.count);

        for (const entry of order) {
          if (added >= RECALL_POOL_CAP) break;
          const remaining = RECALL_POOL_CAP - added;
          try {
            const rows = source.db
              .prepare(
                `${entitySelect(`e.name LIKE ? ESCAPE '\\'`)} LIMIT ${remaining}`,
              )
              .all(...kindParams, entry.pattern) as EntityPrefilterRow[];
            added += collectRows(rows, source);
          } catch {
            continue;
          }
        }
      }
      return added;
    };

    // Re-rank whenever the query is sparse and has informative tokens, even
    // when the recall scan adds nothing: candidates already collected by the
    // main prefilter (it is intentionally broad) may have earned no tier and
    // only score once the matcher's recall tier is enabled.
    if (recallTokens.length > 0) {
      collectRecallCandidates(recallTokens);
      ranked = rankEntityCandidates(query, candidates, {
        limit: opts?.limit,
        recall: true,
      });
    }


    // Project each match to the requested identity-block keys, mirroring the
    // server's filterFields semantics (unknown keys are skipped; a projection
    // that matches nothing keeps the match intact).
    const fields = opts?.fields;
    const matches =
      fields && fields.length > 0
        ? ranked.map((match) => {
            const projected: Record<string, unknown> = {};
            for (const field of fields) {
              if (field in match) {
                projected[field] =
                  (match as unknown as Record<string, unknown>)[field];
              }
            }
            return Object.keys(projected).length > 0
              ? (projected as unknown as EntityCandidate & {
                  matchTier: MatchTier;
                  score: number;
                })
              : match;
          })
        : ranked;

    return {
      found: matches.length > 0,
      matches,
      searched: { packages: queriedPackages, entities: candidatesConsidered },
    };
  }

  async getPackageImports(
    projectPath: string,
    filePath: string,
    subProject?: string,
  ) {
    const project = await this.openProject(projectPath, subProject);
    const workspaceDbPath = this._findWorkspaceDb(projectPath, subProject);

    // Get local imports from the per-package DB
    const localImports = project
      .db!.db.prepare(
        `
      SELECT e.name, e.data_json, e.line, e.column
      FROM entities e
      JOIN scopes sc ON e.scope_id = sc.id
      JOIN files f ON sc.file_id = f.id
      WHERE f.path = ? AND e.kind = 'import'
      ORDER BY e.line
    `,
      )
      .all(filePath) as Array<{
      name: string;
      data_json: string | null;
      line: number;
      column: number;
    }>;

    const imports = localImports.map((imp) => {
      const data = imp.data_json ? JSON.parse(decodeRowPayload(imp.data_json)) : {};
      return {
        localName: imp.name,
        importedName: data.importedName || null,
        sourceModule: data.source || null,
        importType: data.type || "named",
        line: imp.line,
        column: imp.column,
      } as Record<string, unknown>;
    });

    // Enrich with workspace info if available
    if (workspaceDbPath) {
      const db = new Database(workspaceDbPath, { readonly: true });
      try {
        const deferred = db
          .prepare(
            `
          SELECT source_module, source_package_name, source_subpath,
                 imported_name, import_type, local_name
          FROM deferred_external_imports
          WHERE file_path = ?
        `,
          )
          .all(filePath) as Array<{
          source_module: string;
          source_package_name: string;
          source_subpath: string | null;
          imported_name: string | null;
          import_type: string;
          local_name: string;
        }>;

        if (deferred.length > 0) {
          const deferredMap = new Map(deferred.map((d) => [d.local_name, d]));
          for (const imp of imports) {
            const match = deferredMap.get(imp.localName as string);
            if (match) {
              (imp as Record<string, unknown>).resolvedToPackage =
                match.source_package_name;
              (imp as Record<string, unknown>).sourceSubpath =
                match.source_subpath;
            }
          }
        }
      } finally {
        db.close();
      }
    }

    return {
      file: filePath,
      totalImports: imports.length,
      imports,
    };
  }

  private _findWorkspaceDb(
    projectPath: string,
    subProject?: string,
  ): string | null {
    const analysisRoot = subProject
      ? path.resolve(projectPath, subProject)
      : projectPath;
    const candidates = [
      path.join(analysisRoot, ".nexiq", "workspace.sqlite"),
      path.join(analysisRoot, ".nexiq", "cache", "central.sqlite"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  async getSymbolLocation(
    projectPath: string,
    query: string,
    subProject?: string,
  ): Promise<
    {
      id: string;
      name: string;
      file: string;
      loc: { line: number; column: number };
      kind: string;
      type: string;
    }[]
  > {
    const project = await this.openProject(projectPath, subProject);

    const symbols = project
      .db!.db.prepare(
        `
        SELECT s.id, s.name, f.path as file, e.line, e.column, e.kind, e.type 
        FROM symbols s
        JOIN entities e ON s.entity_id = e.id
        JOIN scopes sc ON e.scope_id = sc.id
        JOIN files f ON sc.file_id = f.id
        WHERE s.name = ?
      `,
      )

      .all(query) as ExtendedSymbolRow[];
    return symbols.map((s) => ({
      id: demapIdValue(project.db, s.id) as string,
      name: s.name,
      file: s.file,
      loc: { line: s.line || 0, column: s.column || 0 },
      kind: s.kind,
      type: s.type, // Keep database type, UI expects this as symbol type
    }));
  }

  /**
   * One-shot task neighborhood: rank likely-involved entities for a free-text
   * task (or a symbol name), then bundle each candidate's identity block,
   * usage summary, depth-1 relations, component children, and — budget
   * permitting, top-ranked first — definition source. Composed from the
   * existing single-symbol queries so ranking stays in one place
   * (`searchEntities` tiers) and completeness propagates from each part.
   */
  async getTaskContext(
    projectPath: string,
    args: {
      task: string;
      tokenBudget?: number;
      maxSymbols?: number;
      includeSource?: boolean;
      subProject?: string;
    },
  ): Promise<TaskContextResult> {
    const subProject = args.subProject;
    const tokenBudget = args.tokenBudget ?? 4000;
    const maxSymbols = Math.min(25, Math.max(1, args.maxSymbols ?? 8));
    const includeSource = args.includeSource !== false;
    const reasons: string[] = [];
    const noteReason = (reason?: string): void => {
      if (reason && !reasons.includes(reason)) reasons.push(reason);
    };

    const tokens = tokenizeTaskText(args.task).slice(0, 10);
    const queries = [...new Set([args.task.trim(), ...tokens])].filter(
      (q) => q.length > 0,
    );

    // Merge per-query fuzzy searches by entity id, keeping the best score.
    type Scored = EntityCandidate & { matchTier: MatchTier; score: number };
    const merged = new Map<string, Scored>();
    let searched = { packages: 0, entities: 0 };
    for (const [index, q] of queries.entries()) {
      const res = await this.searchEntities(projectPath, q, {
        limit: 25,
        subProject,
      });
      if (index === 0) searched = res.searched;
      for (const match of res.matches) {
        const prev = merged.get(match.id);
        if (!prev || match.score > prev.score) merged.set(match.id, match);
      }
    }

    const kindWeight: Record<string, number> = {
      component: 3,
      hook: 2,
      function: 2,
      class: 1,
      jsx: 1,
    };
    const nameHit = (candidate: Scored): number =>
      tokenizeTaskText(candidate.name).filter((t) => tokens.includes(t))
        .length;
    const fileHit = (candidate: Scored): number => {
      const lower = candidate.filePath.toLowerCase();
      return tokens.filter((t) => lower.includes(t)).length;
    };

    const ranked = [...merged.values()]
      .map((candidate) => ({
        candidate,
        score:
          candidate.score +
          nameHit(candidate) * 5 +
          fileHit(candidate) * 2 +
          (kindWeight[candidate.kind] ?? 0),
      }))
      .sort((a, b) => b.score - a.score);
    const poolTruncated = ranked.length > maxSymbols;
    const top = ranked.slice(0, maxSymbols);

    // Gather each candidate's neighborhood from the single-symbol queries.
    const candidates: TaskContextCandidateResult[] = [];
    for (const { candidate, score } of top) {
      const entry: TaskContextCandidateResult = {
        identity: candidate,
        score,
        usageCount: 0,
        usageFiles: [],
        relationCount: 0,
        relationKinds: [],
      };

      try {
        const info = await this.findSymbol(
          projectPath,
          candidate.name,
          subProject,
          true,
          false,
          true,
        );
        noteReason(info.partialReason);
        const usages = info.externalUsages ?? [];
        const nested = info.definitions.reduce(
          (sum, d) => sum + (d.usages?.length ?? 0),
          0,
        );
        entry.usageCount = usages.length + nested;
        entry.usageFiles = [
          ...new Set([
            ...usages.map((u) => u.file),
            ...(info.references ?? []).map((r) => r.file),
          ]),
        ];
      } catch {
        noteReason(`usage lookup failed for "${candidate.name}"`);
      }

      try {
        const rel = await this.getRelations(
          projectPath,
          candidate.id,
          subProject,
        );
        if ("error" in rel) {
          noteReason(rel.error);
        } else {
          entry.relationCount = rel.totalOutgoing + rel.totalIncoming;
          entry.relationKinds = [
            ...new Set([
              ...((rel.outgoing ?? []).map((e) => e.kind) as string[]),
              ...((rel.incoming ?? []).map((e) => e.kind) as string[]),
            ]),
          ];
          noteReason(rel.partialReason);
        }
      } catch {
        noteReason(`relation lookup failed for "${candidate.name}"`);
      }

      if (candidate.kind === "component" || candidate.kind === "jsx") {
        try {
          const hier = await this.getComponentHierarchy(
            projectPath,
            candidate.name,
            subProject,
            1,
          );
          if (!("error" in hier)) {
            entry.children = (
              hier.hierarchies[0]?.children ?? []
            )
              .map((c) => c.name)
              .slice(0, 20);
            noteReason(hier.partialReason);
          }
        } catch {
          noteReason(`hierarchy lookup failed for "${candidate.name}"`);
        }
      }

      candidates.push(entry);
    }

    // Budget packing: identity/usage payloads first, then source slices
    // highest-ranked-first until the budget is exhausted.
    let truncated = poolTruncated;
    if (includeSource) {
      let used = candidates.reduce(
        (sum, c) => sum + estimateTokens(JSON.stringify(c)),
        0,
      );
      for (const [i, entry] of candidates.entries()) {
        const { candidate } = top[i]!;
        let source: string | undefined;
        try {
          const content = await this.getSymbolContent(
            projectPath,
            candidate.name,
            subProject,
            0,
          );
          if (Array.isArray(content)) {
            const picked =
              content.find((c) => c.file === candidate.filePath) ??
              content[0];
            source = picked?.content;
          }
        } catch {
          noteReason(`source lookup failed for "${candidate.name}"`);
        }
        if (!source) continue;
        const cost = estimateTokens(source);
        if (used + cost <= tokenBudget) {
          entry.source = source;
          used += cost;
        } else {
          truncated = true;
        }
      }
    }
    if (truncated) noteReason("source packing truncated at token budget");

    const usageFreq = new Map<string, number>();
    for (const c of candidates) {
      for (const f of c.usageFiles) {
        usageFreq.set(f, (usageFreq.get(f) ?? 0) + 1);
      }
    }
    const filesToChange = [
      ...new Set([
        ...candidates.map((c) => c.identity.filePath),
        ...[...usageFreq.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([f]) => f),
      ]),
    ].slice(0, 20);

    const estimatedTokens = estimateTokens(JSON.stringify(candidates));
    const neighborhoodComplete =
      candidates.length > 0 &&
      !truncated &&
      (!includeSource || candidates.every((c) => c.source !== undefined));

    return {
      task: args.task,
      candidates,
      filesToChange,
      neighborhoodComplete,
      truncated,
      estimatedTokens,
      completeness: reasons.length > 0 ? "partial" : "verified",
      ...(reasons.length > 0 ? { partialReason: reasons.join("; ") } : {}),
      searched,
    };
  }

  async getSymbolContent(
    projectPath: string,
    query: string,
    subProject?: string,
    contextLines: number = 0,
  ): Promise<
    | {
        id: string;
        name: string;
        file: string;
        loc: { line: number; column: number };
        kind: string;
        type: string;
        content?: string;
        error?: string;
      }[]
    | { error: string }
  > {
    const locations = await this.getSymbolLocation(
      projectPath,
      query,
      subProject,
    );
    if (locations.length === 0)
      return { error: `Symbol "${query}" not found.` };

    const analysisPath = this.getAnalysisPath(projectPath, subProject);
    const results: {
      id: string;
      name: string;
      file: string;
      loc: { line: number; column: number };
      kind: string;
      type: string;
      content?: string;
      error?: string;
    }[] = [];

    for (const locInfo of locations) {
      const fullPath = path.resolve(
        analysisPath,
        locInfo.file.startsWith("/") ? locInfo.file.slice(1) : locInfo.file,
      );
      if (!fs.existsSync(fullPath)) {
        results.push({ ...locInfo, error: "File not found on disk." });
        continue;
      }

      const fileContent = fs.readFileSync(fullPath, "utf-8");
      const lines = fileContent.split("\n");
      const lineIdx = locInfo.loc.line - 1;

      // Scan backward from symbol to find preceding interface/type declarations
      const scanBoundary = Math.max(0, lineIdx - contextLines);
      let contentStart = scanBoundary;
      for (let i = lineIdx - 1; i >= scanBoundary; i--) {
        const line = lines[i]!.trim();
        if (
          line.startsWith("export interface") ||
          line.startsWith("interface") ||
          line.startsWith("export type") ||
          line.startsWith("type ")
        ) {
          contentStart = i;
        }
      }

      const end = Math.min(lines.length, lineIdx + contextLines + 1);

      results.push({
        ...locInfo,
        content: lines.slice(contentStart, end).join("\n"),
      });
    }

    return results;
  }

  async addLabel(
    projectPath: string,
    id: string,
    label: string,
    subProject?: string,
  ): Promise<string[]> {
    const project = await this.openProject(projectPath, subProject);
    const labels = project.labels ?? new Map<string, string[]>();
    project.labels = labels;
    const current = labels.get(id) ?? [];
    if (!current.includes(label)) {
      current.push(label);
      labels.set(id, current);
      try {
        project.db?.db
          .prepare(
            "INSERT OR IGNORE INTO labels (entity_id, label) VALUES (?, ?)",
          )
          .run(id, label);
      } catch (e) {
        console.error(
          "Failed to persist label:",
          e instanceof Error ? e.message : "Unknown error",
        );
      }
    }
    return [...current];
  }

  async removeLabel(
    projectPath: string,
    id: string,
    label: string,
    subProject?: string,
  ): Promise<string[]> {
    const project = await this.openProject(projectPath, subProject);
    const labels = project.labels ?? new Map<string, string[]>();
    project.labels = labels;
    const current = labels.get(id);
    if (!current) return [];
    const next = current.filter((l) => l !== label);
    if (next.length === 0) {
      labels.delete(id);
    } else {
      labels.set(id, next);
    }
    try {
      project.db?.db
        .prepare("DELETE FROM labels WHERE entity_id = ? AND label = ?")
        .run(id, label);
    } catch (e) {
      console.error(
        "Failed to remove label:",
        e instanceof Error ? e.message : "Unknown error",
      );
    }
    return next;
  }

  async getLabels(
    projectPath: string,
    subProject?: string,
  ): Promise<Record<string, string[]>> {
    const project = await this.openProject(projectPath, subProject);
    const labels = project.labels ?? new Map<string, string[]>();
    return Object.fromEntries(
      [...labels.entries()].map(([id, values]) => [id, [...values]]),
    );
  }

  async findEntitiesByLabel(
    projectPath: string,
    label: string,
    subProject?: string,
  ): Promise<string[]> {
    const project = await this.openProject(projectPath, subProject);
    const ids: string[] = [];
    for (const [id, labels] of project.labels ?? []) {
      if (labels.includes(label)) ids.push(id);
    }
    return ids;
  }

  async listDirectory(
    projectPath: string,
    dirPath: string,
    subProject?: string,
  ) {
    const project = await this.openProject(projectPath, subProject);
    const normalizedDir = dirPath.startsWith("/") ? dirPath : `/${dirPath}`;

    const allFiles: string[] = [];
    const rows = project
      .db!.db.prepare(
        `SELECT path FROM files WHERE path LIKE ? || '%' ORDER BY path`,
      )
      .all(normalizedDir) as { path: string }[];
    if (rows.length > 0) {
      allFiles.push(...rows.map((r) => r.path));
    } else {
      const graphFiles = project.graph?.files;
      if (graphFiles) {
        for (const filePath of Object.keys(graphFiles)) {
          if (filePath.startsWith(normalizedDir)) {
            allFiles.push(filePath);
          }
        }
      }
    }

    const filesInDir = new Set<string>();
    const subDirs = new Set<string>();
    for (const filePath of allFiles) {
      const relative = filePath.slice(normalizedDir.length).replace(/^\//, "");
      const parts = relative.split("/");
      if (parts.length === 1 && parts[0] !== "") filesInDir.add(parts[0]!);
      else if (parts.length > 1) subDirs.add(parts[0]!);
    }
    return {
      directories: Array.from(subDirs).sort(),
      files: Array.from(filesInDir).sort(),
    };
  }

  async getFileOutline(
    projectPath: string,
    filePath: string,
    subProject?: string,
  ) {
    const project = await this.openProject(projectPath, subProject);
    const normalizedPath = filePath.startsWith("/") ? filePath : `/${filePath}`;

    const rows = project
      .db!.db.prepare(
        `SELECT e.id, e.name, e.kind, e.type, e.line
         FROM entities e
         JOIN scopes s ON e.scope_id = s.id
         JOIN files f ON s.file_id = f.id
         WHERE f.path = ? AND e.kind != 'import' AND e.name IS NOT NULL
         ORDER BY e.line ASC`,
      )
      .all(normalizedPath) as {
      id: string;
      name: string;
      kind: string;
      type: string;
      line: number;
    }[];

    if (rows.length > 0) {
      return rows
        .filter((r) => !getDisplayName(r.name).startsWith("jsx@"))
        .map((r) => ({
          id: demapIdValue(project.db, r.id) as string,
          name: getDisplayName(r.name),
          kind: r.kind,
          type: r.type,
          line: r.line || 0,
        }));
    }

    const file = project.graph?.files?.[normalizedPath];
    if (!file) throw new Error(`File not found: ${normalizedPath}`);
    const outline = Object.values(file.var || {})
      .filter((v) => !getDisplayName(v.name).startsWith("jsx@"))
      .map((v) => ({
        id: v.id,
        name: getDisplayName(v.name),
        kind: v.kind,
        type: v.type,
        line: v.loc.line,
      }));
    return outline.sort((a, b) => a.line - b.line);
  }

  async readFile(
    projectPath: string,
    filePath: string,
    subProject?: string,
    startLine?: number,
    endLine?: number,
  ) {
    const analysisPath = subProject
      ? path.join(projectPath, subProject.replace(/^\/+/, ""))
      : projectPath;
    const fullPath = path.resolve(
      analysisPath,
      filePath.startsWith("/") ? filePath.slice(1) : filePath,
    );
    if (!fs.existsSync(fullPath))
      throw new Error(`File not found: ${filePath}`);
    const content = fs.readFileSync(fullPath, "utf-8");
    if (startLine != null) {
      const lines = content.split("\n");
      const from = Math.max(0, startLine - 1);
      const to =
        endLine != null ? Math.min(lines.length, endLine) : lines.length;
      return lines.slice(from, to).join("\n") + "\n";
    }
    return content;
  }

  async grepSearch(
    projectPath: string,
    pattern: string,
    subProject?: string,
    exclude?: string[],
  ): Promise<{ file: string; line: number; content: string }[]> {
    const _project = await this.openProject(projectPath, subProject);
    const results: { file: string; line: number; content: string }[] = [];
    const regex = new RegExp(pattern, "i");
    const analysisPath = this.getAnalysisPath(projectPath, subProject);

    const isExcluded = (filePath: string) => {
      if (!exclude || exclude.length === 0) return false;
      return exclude.some(
        (pattern) =>
          minimatch(filePath, pattern, { dot: true, nocase: true }) ||
          minimatch(path.basename(filePath), pattern, {
            dot: true,
            nocase: true,
          }),
      );
    };

    const isSourceFile = (name: string) =>
      /\.(tsx?|jsx?|mjs|cjs|mts|cts|js|ts|json|md|css|scss|html|vue|svelte|astro)$/i.test(
        name,
      );

    const walkDir = async (dir: string, rootRel: string) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (results.length >= 100) return;
        const fullPath = path.join(dir, entry.name);
        const relPath = rootRel ? `${rootRel}/${entry.name}` : `/${entry.name}`;

        if (isExcluded(relPath) || isExcluded(entry.name)) continue;

        if (entry.isDirectory()) {
          await walkDir(fullPath, relPath);
        } else if (entry.isFile() && isSourceFile(entry.name)) {
          let content: string;
          try {
            content = await fs.promises.readFile(fullPath, "utf-8");
          } catch {
            continue;
          }
          if (content.length > MAX_GREP_FILE_BYTES) continue;
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
              results.push({
                file: relPath,
                line: i + 1,
                content: lines[i].trim(),
              });
              if (results.length >= 100) return;
            }
          }
        }
      }
    };

    await walkDir(analysisPath, "");
    return results;
  }

  async runShellCommand(
    projectPath: string,
    command: string,
    subProject?: string,
  ): Promise<{
    stdout?: string;
    stderr?: string;
    error?: string;
    exitCode: number;
  }> {
    const analysisPath = this.getAnalysisPath(projectPath, subProject);
    const dangerous = [
      "rm -rf",
      "mkfs",
      "dd if=",
      "> /dev/",
      "shutdown",
      "reboot",
    ];
    if (dangerous.some((c) => command.includes(c)))
      throw new Error(`Command "${command}" is restricted.`);
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd: analysisPath,
        timeout: 30000,
        maxBuffer: 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (e: unknown) {
      const err = e as {
        message: string;
        stdout?: string;
        stderr?: string;
        code?: number;
      };
      return {
        error: err.message,
        stdout: err.stdout,
        stderr: err.stderr,
        exitCode: err.code ?? 1,
      };
    }
  }

  async checkProjectStatus(directoryPath: string): Promise<ProjectStatus> {
    const status: ProjectStatus = {
      hasConfig: false,
      isMonorepo: false,
      projectType: "unknown",
      config: null,
      subProjects: [],
    };

    try {
      const configPath = path.join(directoryPath, "nexiq.config.json");
      if (fs.existsSync(configPath)) {
        status.hasConfig = true;
        try {
          status.config = JSON.parse(
            fs.readFileSync(configPath, "utf-8"),
          ) as NexiqConfig;
        } catch (e: unknown) {
          console.error("Error reading config", e);
        }
      }

      const packageJsonPath = path.join(directoryPath, "package.json");
      const workspacePatterns = getWorkspacePatterns(directoryPath);

      if (workspacePatterns.length > 0) {
        status.isMonorepo = true;
      } else if (fs.existsSync(packageJsonPath)) {
        try {
          const pkg = JSON.parse(
            fs.readFileSync(packageJsonPath, "utf-8"),
          ) as PackageJson;
          if (pkg.workspaces) {
            status.isMonorepo = true;
          }
        } catch {
          // ignore
        }
      }

      if (status.isMonorepo && workspacePatterns.length > 0) {
        try {
          const subProjects: SubProject[] = [];
          const entries = await discoverWorkspacePackages(directoryPath);
          for (const entry of entries) {
            subProjects.push({
              name: entry.name,
              path: entry.path,
            });
          }
          status.subProjects = subProjects;
        } catch (e: unknown) {
          console.error("Error resolving workspaces", e);
        }
      }

      if (
        fs.existsSync(path.join(directoryPath, "vite.config.ts")) ||
        fs.existsSync(path.join(directoryPath, "vite.config.js"))
      ) {
        status.projectType = "vite";
      } else if (fs.existsSync(path.join(directoryPath, "next.config.js"))) {
        status.projectType = "next";
      }

      // When the project is already open, surface its stored tier so clients
      // can show that answers may be deepened on demand.
      const open = this.projects.get(directoryPath);
      if (open) {
        status.analysisTier = this.projectTier(open);
        const counts = this.analysisTierCounts(open.deepenPackages ?? []);
        status.indexFiles = counts.index;
        status.totalFiles = counts.total;
        status.deepenedFiles =
          open.deepener?.getStats().filesDeepened ?? 0;
      }
    } catch (error) {
      console.error("Error checking project status:", error);
    }

    return status;
  }

  async saveProjectConfig(
    directoryPath: string,
    config: NexiqConfig,
  ): Promise<boolean> {
    try {
      const configPath = path.join(directoryPath, "nexiq.config.json");
      let oldConfig: NexiqConfig | null = null;
      if (fs.existsSync(configPath)) {
        try {
          oldConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
        } catch (e: unknown) {
          console.error("Failed to read old config", e);
        }
      }

      const configContent = JSON.stringify(config, null, 2);
      this.safeWriteFileSync(configPath, configContent);

      const patternsChanged =
        JSON.stringify(oldConfig?.ignorePatterns) !==
        JSON.stringify(config.ignorePatterns);

      if (patternsChanged) {
        const { cacheDir } = this.getProjectStoragePaths(directoryPath);
        if (fs.existsSync(cacheDir)) {
          const files = fs.readdirSync(cacheDir);
          for (const file of files) {
            if (file.endsWith(".json")) {
              fs.unlinkSync(path.join(cacheDir, file));
            }
          }
          console.log("Ignore patterns changed, cleared cache.");
        }
      }

      return true;
    } catch (error) {
      console.error("Error saving config:", error);
      return false;
    }
  }

  async gitStatus(projectRoot: string): Promise<GitStatus> {
    const git = simpleGit(projectRoot);
    const status = await git.status();

    return {
      current: status.current,
      tracking: status.tracking,
      detached: status.detached,
      files: status.files.map((f) => ({
        path: f.path,
        index: f.index,
        working_dir: f.working_dir,
      })),
      staged: status.staged,
    };
  }

  async gitLog(
    projectRoot: string,
    options: number | { limit?: number; path?: string } = 50,
  ): Promise<GitCommit[]> {
    const git = simpleGit(projectRoot);

    let limit: number;
    let pathFilter: string | undefined;

    if (typeof options === "number") {
      limit = options;
    } else {
      limit = options.limit || 50;
      pathFilter = options.path;
    }

    const logOptions: LogOptions = { maxCount: limit };
    if (pathFilter) {
      logOptions.file = pathFilter;
    }

    const log = await git.log(logOptions);

    return log.all.map((commit) => ({
      hash: commit.hash,
      date: commit.date,
      message: commit.message,
      author_name: commit.author_name,
      author_email: commit.author_email,
    }));
  }

  async gitDiff(
    projectRoot: string,
    options: {
      file?: string;
      commit?: string;
      baseCommit?: string;
      staged?: boolean;
    },
  ): Promise<GitFileDiff[]> {
    const git = simpleGit(projectRoot);

    let rawDiff: string;
    const sanitizedFile = options.file?.startsWith("/")
      ? options.file.slice(1)
      : options.file;

    if (options.baseCommit && options.commit) {
      const args: string[] = [options.baseCommit, options.commit];
      if (sanitizedFile) {
        args.push("--", sanitizedFile);
      }
      rawDiff = await git.diff(args);
    } else if (options.commit && !options.staged) {
      const args: string[] = [options.commit];
      if (sanitizedFile) {
        args.push("--", sanitizedFile);
      }
      rawDiff = await git.show(args);
    } else {
      const args: string[] = [];
      if (options.staged) {
        args.push("--staged");
      }
      if (sanitizedFile) {
        args.push("--", sanitizedFile);
      }
      rawDiff = await git.diff(args);
    }

    return parseRawDiff(rawDiff, sanitizedFile);
  }

  async gitAnalyzeCommit(
    projectRoot: string,
    commitHash: string,
    subProject?: string,
  ): Promise<{ sqlitePath: string }> {
    const git = simpleGit(projectRoot);
    const resolvedHash = await git.revparse([commitHash]);

    const relativeSubPath = subProject
      ? path.isAbsolute(subProject)
        ? path.relative(projectRoot, subProject)
        : subProject
      : undefined;

    const cacheKey = relativeSubPath
      ? `${resolvedHash}-${relativeSubPath.replace(/[/\\]/g, "_")}`
      : resolvedHash;
    const commitCacheDir = path.join(projectRoot, ".nexiq", "cache", "commits");
    const sqlitePath = path.join(commitCacheDir, `${cacheKey}.sqlite`);

    if (fs.existsSync(sqlitePath)) {
      return { sqlitePath };
    }

    if (!fs.existsSync(commitCacheDir)) {
      fs.mkdirSync(commitCacheDir, { recursive: true });
    }

    const tempDir = tmp.dirSync({ unsafeCleanup: true });
    try {
      await new Promise<void>((resolve, reject) => {
        exec(
          `git archive ${resolvedHash} | tar -x -C "${tempDir.name}"`,
          { cwd: projectRoot },
          (error) => {
            if (error) reject(error);
            else resolve();
          },
        );
      });

      const analysisPath = relativeSubPath
        ? path.join(tempDir.name, relativeSubPath)
        : tempDir.name;

      const configPath = path.join(projectRoot, "nexiq.config.json");
      let ignorePatterns: string[] | undefined = undefined;
      if (fs.existsSync(configPath)) {
        try {
          const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
          ignorePatterns = config.ignorePatterns;
        } catch (e: unknown) {
          console.warn("Failed to load config for git analysis", e);
        }
      }

      await analyzeProject(analysisPath, undefined, ignorePatterns, sqlitePath);
      this.pruneCommitCaches(commitCacheDir);
      return { sqlitePath };
    } finally {
      tempDir.removeCallback();
    }
  }

  /**
   * Bound the per-commit caches: each entry is a full copy of the project
   * DB, so unbounded retention multiplies cache size by the number of
   * analysed commits. Keeps the newest entries (default 3, tunable via
   * NEXIQ_COMMIT_CACHE_KEEP). Best-effort housekeeping only.
   */
  private pruneCommitCaches(commitCacheDir: string): void {
    try {
      const requested = Number(process.env.NEXIQ_COMMIT_CACHE_KEEP);
      const keep =
        Number.isInteger(requested) && requested > 0 ? requested : 3;
      const entries = fs
        .readdirSync(commitCacheDir)
        .filter((name) => name.endsWith(".sqlite"))
        .map((name) => ({
          name,
          mtime: fs.statSync(path.join(commitCacheDir, name)).mtimeMs,
        }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const stale of entries.slice(keep)) {
        const base = path.join(commitCacheDir, stale.name);
        for (const candidate of [base, `${base}-wal`, `${base}-shm`]) {
          fs.rmSync(candidate, { force: true });
        }
      }
    } catch {
      // Pruning must never fail a commit analysis.
    }
  }

  async getProjectIcon(projectRoot: string): Promise<string | null> {
    try {
      const localIcons = [
        "favicon.ico",
        "logo.svg",
        "logo.png",
        "vite.svg",
        "public/favicon.ico",
        "public/logo.svg",
        "public/logo.png",
        "public/vite.svg",
      ];

      for (const icon of localIcons) {
        const iconPath = path.join(projectRoot, icon);
        if (fs.existsSync(iconPath)) {
          const buffer = fs.readFileSync(iconPath);
          const ext = path.extname(icon).toLowerCase();
          const mimeType =
            ext === ".svg"
              ? "image/svg+xml"
              : ext === ".ico"
                ? "image/x-icon"
                : `image/${ext.slice(1)}`;
          return `data:${mimeType};base64,${buffer.toString("base64")}`;
        }
      }

      if (fs.existsSync(path.join(projectRoot, ".git"))) {
        const git = simpleGit(projectRoot);
        try {
          const remotes = await git.getRemotes(true);
          const origin = remotes.find((r) => r.name === "origin") || remotes[0];
          if (origin && origin.refs.fetch) {
            const url = origin.refs.fetch;
            const match = url.match(/github\.com[/:]([^/]+)\//);
            if (match && match[1]) {
              const owner = match[1];
              return `https://github.com/${owner}.png`;
            }
          }
        } catch (e: unknown) {
          console.warn("Failed to get git remotes", e);
        }
      }

      return null;
    } catch (e: unknown) {
      console.error("Failed to get project icon", e);
      return null;
    }
  }

  async writeFile(
    projectRoot: string,
    filePath: string,
    content: string,
  ): Promise<boolean> {
    const safePath = filePath.replace(/^\//, "");
    const absolutePath = path.resolve(projectRoot, safePath);
    if (!absolutePath.startsWith(path.resolve(projectRoot))) {
      throw new Error("Path is outside of project root");
    }

    try {
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, content, "utf-8");
      return true;
    } catch (error) {
      console.error(`Error writing file ${filePath}:`, error);
      return false;
    }
  }

  async replaceFileContent(
    projectRoot: string,
    filePath: string,
    oldString: string,
    newString: string,
  ): Promise<boolean> {
    const safePath = filePath.replace(/^\//, "");
    const absolutePath = path.resolve(projectRoot, safePath);
    if (!absolutePath.startsWith(path.resolve(projectRoot))) {
      throw new Error("Path is outside of project root");
    }

    try {
      if (!fs.existsSync(absolutePath)) {
        throw new Error(`File not found: ${filePath}`);
      }
      const content = fs.readFileSync(absolutePath, "utf-8");
      if (!content.includes(oldString)) {
        throw new Error(`Old string not found in ${filePath}`);
      }
      const newContent = content.replace(oldString, newString);
      fs.writeFileSync(absolutePath, newContent, "utf-8");
      return true;
    } catch (error) {
      console.error(`Error replacing content in ${filePath}:`, error);
      throw error;
    }
  }

  async multiReplaceFileContent(
    projectRoot: string,
    filePath: string,
    replacements: { oldString: string; newString: string }[],
  ): Promise<boolean> {
    const safePath = filePath.replace(/^\//, "");
    const absolutePath = path.resolve(projectRoot, safePath);
    if (!absolutePath.startsWith(path.resolve(projectRoot))) {
      throw new Error("Path is outside of project root");
    }

    try {
      if (!fs.existsSync(absolutePath)) {
        throw new Error(`File not found: ${filePath}`);
      }
      let content = fs.readFileSync(absolutePath, "utf-8");
      for (const { oldString, newString } of replacements) {
        if (!content.includes(oldString)) {
          throw new Error(`Old string not found in ${filePath}`);
        }
        content = content.replace(oldString, newString);
      }
      fs.writeFileSync(absolutePath, content, "utf-8");
      return true;
    } catch (error) {
      console.error(`Error in multi-replace for ${filePath}:`, error);
      throw error;
    }
  }

  async closeAll() {
    for (const child of this.activeChildren) {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already exited */
      }
    }
    this.activeChildren.clear();
    for (const project of this.projects.values()) {
      this.teardownWatcher(project);
      if (project.subscription) await project.subscription.unsubscribe();

      if (project.db) project.db.close();
      this.closePackageDbHandles(project);
    }
    this.projects.clear();
  }

  /**
   * subProject often arrives from an LLM guessing a directory name. Once a
   * workspace root is open, only declared package roots may start their own
   * analysis: analyzing an arbitrary directory blocks every MCP request until
   * it finishes, which reads as a hang.
   */
  private normalizeSubProject(
    projectPath: string,
    subProject?: string,
  ): string | undefined {
    if (!subProject) return undefined;

    const declared = this.projects.get(projectPath)?.workspacePackages;
    if (!declared || declared.size === 0) return subProject;

    const resolved = path.isAbsolute(subProject)
      ? subProject
      : path.join(projectPath, subProject.replace(/^\/+/, ""));
    const candidates = new Set([
      subProject,
      subProject.replace(/^\/+/, ""),
      resolved,
      path.relative(projectPath, resolved),
    ]);
    for (const candidate of candidates) {
      if (candidate && declared.has(candidate)) return subProject;
    }

    console.warn(
      `Ignoring unknown subProject "${subProject}" for ${projectPath}; analyzing the workspace root instead.`,
    );
    return undefined;
  }

  private getAnalysisPath(projectPath: string, subProject?: string): string {
    projectPath = this.ensureDirectory(projectPath);
    subProject = this.normalizeSubProject(projectPath, subProject);
    if (!subProject) return projectPath;
    if (path.isAbsolute(subProject)) {
      // If it's inside projectPath, we can still use it.
      if (subProject.startsWith(projectPath)) return subProject;
      // Fallback for cases like "/src" which are absolute but we want relative
      return path.join(projectPath, subProject.replace(/^\/+/, ""));
    }
    return path.join(projectPath, subProject.replace(/^\/+/, ""));
  }

  private getProjectStoragePaths(
    projectPath: string,
    subProject?: string,
    subProjects?: string[],
  ) {
    const analysisPath = this.getAnalysisPath(projectPath, subProject);
    const isMultiProject =
      (subProjects && subProjects.length > 0) ||
      (subProject && subProject.includes(","));

    // For monorepos/multi-project, we store in the workspace root.
    const cacheRoot = isMultiProject ? projectPath : analysisPath;
    const cacheDir = path.join(cacheRoot, ".nexiq", "cache");

    // Create a stable hash of the selection. Canonicalize first so the same
    // corpus opened through different path spellings (symlinked worktree
    // corpora, /var vs /private/var) shares one cache file instead of
    // minting a full-size DB per spelling (#307).
    let canonicalPath = analysisPath;
    try {
      const resolved = fs.realpathSync(analysisPath);
      if (typeof resolved === "string" && resolved) {
        canonicalPath = resolved;
      }
    } catch {
      // Path does not exist (yet); fall back to the raw string.
    }
    const pathHash = crypto
      .createHash("sha256")
      .update(canonicalPath)
      .digest("hex")
      .slice(0, 8);

    // Ensure safe filename length
    let safeBaseName = "workspace";
    if (!isMultiProject) {
      const base = path.basename(canonicalPath);
      safeBaseName = base.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);
    }

    return {
      analysisPath,
      cacheRoot,
      cacheDir,
      cacheFile: path.join(cacheDir, `${safeBaseName}-${pathHash}.json`),
      sqlitePath: path.join(cacheDir, `${safeBaseName}-${pathHash}.sqlite`),
      pathHash,
      isMultiProject,
    };
  }
}

function extractPropsFromSource(
  content: string,
): { name: string; type: string; kind: string }[] {
  const props: { name: string; type: string; kind: string }[] = [];
  const lines = content.split("\n");
  let inInterface = false;
  let interfaceDepth = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (!inInterface) {
      if (
        /^(export\s+)?interface\s+Props/.test(line) ||
        /^(export\s+)?type\s+Props\s*=/.test(line)
      ) {
        inInterface = true;
        interfaceDepth = line.includes("{")
          ? (line.match(/{/g) || []).length
          : 0;
        if (interfaceDepth === 0) interfaceDepth = 1;
      }
      continue;
    }

    interfaceDepth += (line.match(/{/g) || []).length;
    interfaceDepth -= (line.match(/}/g) || []).length;

    if (interfaceDepth <= 0) {
      inInterface = false;
      interfaceDepth = 0;
      continue;
    }

    const propMatch = line.match(/^\s*(\w[\w\d_]*)\??\s*:/);
    if (propMatch) {
      const name = propMatch[1];
      if (!props.some((p) => p.name === name)) {
        props.push({ name, type: "any", kind: "prop" });
      }
    }
  }

  return props;
}
