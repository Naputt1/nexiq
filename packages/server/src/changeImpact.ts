import type Database from "better-sqlite3";

import { isTestFile as isTestFilePath } from "./testFile.js";

/**
 * Relation kinds traversed by `get_change_impact` by default. `parent-child`
 * is structural (scope nesting), not a dependency, so it never reveals what a
 * change breaks. `dynamic-import` points at a file rather than a symbol; the
 * traversal matches it against the file each frontier entity lives in.
 */
export const DEFAULT_IMPACT_KINDS = [
  "render",
  "import",
  "dependency",
  "re-export",
  "dynamic-import",
  "usage-read",
  "usage-call",
  "usage-write",
  "usage-render-call",
] as const;

export type ImpactRelationKind = (typeof DEFAULT_IMPACT_KINDS)[number];

/**
 * Relation kinds whose edges point from the consumer to the thing consumed:
 * `usage-call`/`usage-render-call`/`usage-write` go from the owning symbol to
 * the callee/rendered component/state it touches, `re-export` goes from the
 * barrel symbol to the original export, and `dynamic-import` goes from the
 * importing owner to the loaded file.
 *
 * Every other impact kind points the other way: `render`, `import`,
 * `dependency` and `usage-read` edges go from the consumed symbol to its
 * consumer (the analyzer's child-to-parent convention). The traversal follows
 * both shapes toward the consumer, so seeding on X answers "who uses X" rather
 * than "what does X use".
 */
const CONSUMER_TO_TARGET_KINDS = new Set<string>([
  "re-export",
  "usage-call",
  "usage-render-call",
  "usage-write",
  "dynamic-import",
]);

/**
 * One read-only package DB plus the mapping that turns its file paths into
 * workspace-relative paths. Mirrors `GraphQuerySource` in projectManager so a
 * caller can hand over `buildGraphQuerySources` output directly.
 */
export interface ImpactSource {
  db: Database.Database;
  dbPath: string;
  packagePath?: string;
  mapFile: (file: string) => string;
}

export interface ChangeImpactOptions {
  maxDepth: number;
  kinds: readonly string[];
  includeTests: boolean;
  includeRoutes: boolean;
  limit: number;
}

export interface ChangeImpactSeed {
  /** Index into the sources array that owns the seed entity. */
  sourceIndex: number;
  entityId: string;
  symbolId: string;
  name: string;
  kind: string;
  /** Workspace-relative path, for display and callers. */
  file: string;
  /** Path as stored in the owning DB; used to match dynamic-import targets. */
  sourceFile: string;
  line: number | null;
  column: number | null;
}

export interface ChangeImpactAffected {
  symbolId: string;
  name: string;
  kind: string;
  file: string;
  line: number | null;
  column: number | null;
  distance: number;
  via: string;
}

export interface ChangeImpactFile {
  file: string;
  maxDistance: number;
  count: number;
}

export interface ChangeImpactResult {
  seed: ChangeImpactSeed & { distance: 0; via: "" };
  affected: ChangeImpactAffected[];
  files: ChangeImpactFile[];
  total: number;
  truncated: boolean;
  completeness: "verified" | "partial";
  partialReason?: string;
  routes?: ChangeImpactAffected[];
}

export interface SeedSelector {
  symbolId?: string;
  symbol?: string;
}

export interface SeedCandidate {
  name: string;
  file: string;
  symbolId: string;
}

export type SeedResolution =
  | { seed: ChangeImpactSeed }
  | { error: string; hint?: string; candidates?: SeedCandidate[] };

export { isTestFile as isTestFilePath } from "./testFile.js";

const MAX_CANDIDATES = 10;
const ID_CHUNK = 400;

interface SymbolRow {
  symbol_id: string;
  entity_id: string;
  name: string;
  kind: string;
  line: number | null;
  column: number | null;
  file: string;
}

interface RelationRow {
  from_id: string;
  to_id: string;
  kind: string;
  line: number | null;
  column: number | null;
  entity_id: string | null;
  entity_name: string | null;
  entity_kind: string | null;
  symbol_id: string | null;
  symbol_name: string | null;
  file: string | null;
  /** Frontier id this row was reached from (the consumed endpoint). */
  parent_id: string;
  /** Consumer endpoint: the next node of the walk. */
  consumer_id: string;
}

const SYMBOL_SELECT = `
  SELECT s.id AS symbol_id, s.entity_id, s.name, e.kind,
         NULLIF(e.line, 0) AS line, NULLIF(e."column", -1) AS "column",
         f.path AS file
  FROM symbols s
  JOIN entities e ON s.entity_id = e.id
  JOIN scopes sc ON e.scope_id = sc.id
  JOIN files f ON sc.file_id = f.id
  WHERE e.kind != 'import'
`;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function toCandidate(row: SymbolRow, index: number, sources: ImpactSource[]): SeedCandidate {
  return {
    name: row.name,
    file: sources[index]!.mapFile(row.file),
    symbolId: row.symbol_id,
  };
}

/**
 * Resolve the seed from `symbolId` or an exact symbol name across every DB.
 * A name that matches more than one entity is ambiguous (same-named symbols in
 * different files/packages); when nothing matches exactly, close candidates
 * from a substring pass are returned so the caller can retry.
 */
export function resolveChangeImpactSeed(
  sources: ImpactSource[],
  selector: SeedSelector,
): SeedResolution {
  const symbolId = selector.symbolId;
  const symbol = selector.symbol;

  if (symbolId && symbol) {
    return { error: "Pass exactly one of symbolId or symbol, not both." };
  }
  if (!symbolId && !symbol) {
    return { error: "Pass one of symbolId or symbol." };
  }

  const exactRows: Array<{ row: SymbolRow; index: number }> = [];
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    const rows = (
      symbolId
        ? source.db
            .prepare(`${SYMBOL_SELECT} AND s.id = ?`)
            .all(symbolId)
        : source.db
            .prepare(`${SYMBOL_SELECT} AND s.name = ? ORDER BY s.id`)
            .all(symbol)
    ) as SymbolRow[];
    for (const row of rows) exactRows.push({ row, index });
  }

  if (exactRows.length === 0) {
    const candidates: SeedCandidate[] = [];
    const seen = new Set<string>();
    if (symbol && sources.length > 0) {
      for (let index = 0; index < sources.length; index++) {
        const source = sources[index]!;
        const rows = source.db
          .prepare(`${SYMBOL_SELECT} AND s.name LIKE ? ORDER BY f.path, s.name LIMIT ?`)
          .all(`%${symbol}%`, MAX_CANDIDATES) as SymbolRow[];
        for (const row of rows) {
          const candidate = toCandidate(row, index, sources);
          if (seen.has(candidate.symbolId)) continue;
          seen.add(candidate.symbolId);
          candidates.push(candidate);
          if (candidates.length >= MAX_CANDIDATES) break;
        }
        if (candidates.length >= MAX_CANDIDATES) break;
      }
    }
    return {
      error: symbolId
        ? `Symbol "${symbolId}" not found.`
        : `Symbol "${symbol}" not found.`,
      hint:
        "Use find_entity to resolve the exact name, or grep_search to locate it.",
      ...(candidates.length > 0 ? { candidates } : {}),
    };
  }

  // Multiple symbols can point at the same entity (aliases); collapse those.
  const byEntity = new Map<string, { row: SymbolRow; index: number }>();
  for (const entry of exactRows) {
    const key = `${entry.index}:${entry.row.entity_id}`;
    if (!byEntity.has(key)) byEntity.set(key, entry);
  }

  if (byEntity.size > 1) {
    return {
      error: `Symbol "${symbol ?? symbolId}" is ambiguous; it matches ${byEntity.size} entities.`,
      hint: "Pass symbolId to pick one of the matches.",
      candidates: Array.from(byEntity.values()).map((entry) =>
        toCandidate(entry.row, entry.index, sources),
      ),
    };
  }

  const only = Array.from(byEntity.values())[0]!;
  return {
    seed: {
      sourceIndex: only.index,
      entityId: only.row.entity_id,
      symbolId: only.row.symbol_id,
      name: only.row.name,
      kind: only.row.kind,
      file: sources[only.index]!.mapFile(only.row.file),
      sourceFile: only.row.file,
      line: only.row.line,
      column: only.row.column,
    },
  };
}

interface FrontierEntry {
  sourceIndex: number;
  entityId: string;
  via: string;
  /** Raw DB file path of the entity; a dynamic-import target matches this. */
  file?: string;
}

/** Fallback display metadata for a file-scope owner (`scope:module:<path>`). */
function moduleScopeFile(fromId: string): string | null {
  const prefix = "scope:module:";
  return fromId.startsWith(prefix) ? fromId.slice(prefix.length) : null;
}

/**
 * Import bindings are stored as `symbol:import:<file>:<localName>` and have no
 * entity row, so the consumer of an `import` edge needs its display fields
 * reconstructed from the id.
 */
function importSymbol(id: string): { file: string; name: string } | null {
  const prefix = "symbol:import:";
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  const separator = rest.lastIndexOf(":");
  return { file: rest.slice(0, separator), name: rest.slice(separator + 1) };
}

/**
 * Selects relation rows with the consumer on `consumerSide`. The joins resolve
 * the consumer's entity/symbol/file; `parent_id` keeps the consumed endpoint so
 * the BFS can find the frontier entry the row extends.
 */
function consumerSelect(consumerSide: "from_id" | "to_id"): string {
  const parentSide = consumerSide === "from_id" ? "to_id" : "from_id";
  return `
    SELECT r.from_id, r.to_id, r.kind,
           NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column",
           c.id AS entity_id, c.name AS entity_name, c.kind AS entity_kind,
           s.id AS symbol_id, s.name AS symbol_name,
           COALESCE(f.path, rf.path) AS file,
           r.${parentSide} AS parent_id,
           COALESCE(c.id, r.${consumerSide}) AS consumer_id
    FROM relations r
    LEFT JOIN entities c ON r.${consumerSide} = c.id
    LEFT JOIN scopes sc ON c.scope_id = sc.id
    LEFT JOIN files f ON sc.file_id = f.id
    LEFT JOIN symbols s ON s.entity_id = c.id
    LEFT JOIN files rf ON r.file_id = rf.id
  `;
}

function collectConsumers(
  sources: ImpactSource[],
  frontier: readonly FrontierEntry[],
  kinds: readonly string[],
): Array<{ entry: FrontierEntry; row: RelationRow }> {
  const results: Array<{ entry: FrontierEntry; row: RelationRow }> = [];
  const followDynamicImports = kinds.includes("dynamic-import");
  // `dynamic-import` is addressed by target file, so it runs separately.
  const backwardKinds = kinds.filter(
    (kind) => kind !== "dynamic-import" && CONSUMER_TO_TARGET_KINDS.has(kind),
  );
  const forwardKinds = kinds.filter(
    (kind) => !CONSUMER_TO_TARGET_KINDS.has(kind),
  );

  const bySource = new Map<
    number,
    { ids: string[]; files: string[]; entries: FrontierEntry[] }
  >();
  for (const entry of frontier) {
    const bucket = bySource.get(entry.sourceIndex) ?? {
      ids: [],
      files: [],
      entries: [],
    };
    bucket.ids.push(entry.entityId);
    bucket.entries.push(entry);
    if (followDynamicImports && entry.file) bucket.files.push(entry.file);
    bySource.set(entry.sourceIndex, bucket);
  }

  for (const [sourceIndex, bucket] of bySource) {
    const source = sources[sourceIndex]!;
    const ids = Array.from(new Set(bucket.ids));
    const files = Array.from(new Set(bucket.files));

    const rows: RelationRow[] = [];
    const read = (
      select: string,
      chunks: readonly string[][],
      makeQuery: (placeholders: string) => string,
      extraParams: readonly string[],
    ): void => {
      for (const values of chunks) {
        const placeholders = values.map(() => "?").join(",");
        rows.push(
          ...(source.db
            .prepare(`${select} ${makeQuery(placeholders)}`)
            .all(...values, ...extraParams) as RelationRow[]),
        );
      }
    };

    if (forwardKinds.length > 0) {
      const kindPlaceholders = forwardKinds.map(() => "?").join(",");
      read(
        consumerSelect("to_id"),
        chunk(ids, ID_CHUNK),
        (placeholders) => `
          WHERE r.from_id IN (${placeholders})
            AND r.kind IN (${kindPlaceholders})
          ORDER BY r.kind, file, s.name`,
        forwardKinds,
      );
    }

    if (backwardKinds.length > 0) {
      const kindPlaceholders = backwardKinds.map(() => "?").join(",");
      read(
        consumerSelect("from_id"),
        chunk(ids, ID_CHUNK),
        (placeholders) => `
          WHERE r.to_id IN (${placeholders})
            AND r.kind IN (${kindPlaceholders})
          ORDER BY r.kind, file, s.name`,
        backwardKinds,
      );
    }

    if (followDynamicImports) {
      read(
        consumerSelect("from_id"),
        chunk(files, ID_CHUNK),
        (placeholders) => `
          WHERE r.kind = 'dynamic-import'
            AND r.to_id IN (${placeholders})
          ORDER BY r.kind, file, s.name`,
        [],
      );
    }

    const parentsById = new Map<string, FrontierEntry>();
    const parentsByFile = new Map<string, FrontierEntry>();
    for (const entry of bucket.entries) {
      parentsById.set(entry.entityId, entry);
      if (entry.file && !parentsByFile.has(entry.file)) {
        parentsByFile.set(entry.file, entry);
      }
    }

    for (const row of rows) {
      // The query only returns rows whose consumed endpoint is in the frontier,
      // so the parent lookup always resolves.
      const parent = (row.kind === "dynamic-import"
        ? parentsByFile.get(row.parent_id)
        : parentsById.get(row.parent_id))!;
      results.push({
        entry: {
          sourceIndex,
          entityId: row.consumer_id,
          via: parent.via ? `${parent.via}<-${row.kind}` : row.kind,
          ...(row.file ? { file: row.file } : {}),
        },
        row,
      });
    }
  }
  return results;
}

function hasRoutesTable(db: Database.Database): boolean {
  const row = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'routes'`,
    )
    .get() as { name: string } | undefined;
  return row !== undefined;
}

interface RouteRow {
  component_symbol_id: string;
  path_pattern: string;
  file_path: string | null;
}

/**
 * Route hits for symbols already in the impact set: a route component is an
 * entry point, so changing it affects the URL too. Only read when the router
 * extension created its tables; absent tables mean no route data, not an
 * error.
 */
function collectRouteHits(
  sources: ImpactSource[],
  distances: Map<string, number>,
): ChangeImpactAffected[] {
  const hits: ChangeImpactAffected[] = [];
  for (const source of sources) {
    if (!hasRoutesTable(source.db)) continue;
    const ids = Array.from(distances.keys());
    for (const idChunk of chunk(ids, ID_CHUNK)) {
      const placeholders = idChunk.map(() => "?").join(",");
      const rows = source.db
        .prepare(
          `SELECT component_symbol_id, path_pattern, file_path
           FROM routes
           WHERE component_symbol_id IN (${placeholders})
           ORDER BY path_pattern`,
        )
        .all(...idChunk) as RouteRow[];
      for (const row of rows) {
        const distance = distances.get(row.component_symbol_id)!;
        hits.push({
          symbolId: row.component_symbol_id,
          name: row.path_pattern,
          kind: "route",
          file: row.file_path ? source.mapFile(row.file_path) : "",
          line: null,
          column: null,
          distance,
          via: "route",
        });
      }
    }
  }
  return hits;
}

function groupFiles(entries: readonly ChangeImpactAffected[]): ChangeImpactFile[] {
  const grouped = new Map<string, ChangeImpactFile>();
  for (const entry of entries) {
    if (!entry.file) continue;
    const existing = grouped.get(entry.file);
    if (existing) {
      existing.maxDistance = Math.max(existing.maxDistance, entry.distance);
      existing.count++;
    } else {
      grouped.set(entry.file, {
        file: entry.file,
        maxDistance: entry.distance,
        count: 1,
      });
    }
  }
  return Array.from(grouped.values()).sort(
    (a, b) => a.maxDistance - b.maxDistance || a.file.localeCompare(b.file),
  );
}

/**
 * BFS over `relations` toward consumers: from the seed's entity, follow each
 * requested relation kind in the direction that ends at the consumer, so the
 * answer is "who renders, imports, or uses this" rather than the seed's
 * dependencies. `render`, `import`, `dependency` and `usage-read` edges are
 * stored consumed→consumer; the remaining kinds are stored consumer→consumed
 * (see `CONSUMER_TO_TARGET_KINDS`). Edges are batched per source and per hop,
 * so the cost is one query per DB per depth rather than one per node. A JS
 * `visited` set makes cycles harmless.
 */
export function computeChangeImpact(
  sources: ImpactSource[],
  seed: ChangeImpactSeed,
  options: ChangeImpactOptions,
): ChangeImpactResult {
  const affected: ChangeImpactAffected[] = [];
  const visited = new Set<string>([`${seed.sourceIndex}:${seed.entityId}`]);

  let frontier: FrontierEntry[] =
    options.kinds.length > 0
      ? [
          {
            sourceIndex: seed.sourceIndex,
            entityId: seed.entityId,
            via: "",
            file: seed.sourceFile,
          },
        ]
      : [];
  let depthReached = 0;

  for (let depth = 1; depth <= options.maxDepth && frontier.length > 0; depth++) {
    const incoming = collectConsumers(sources, frontier, options.kinds);
    const next: FrontierEntry[] = [];

    for (const { entry, row } of incoming) {
      const key = `${entry.sourceIndex}:${entry.entityId}`;
      if (visited.has(key)) continue;
      visited.add(key);

      const moduleFile = moduleScopeFile(row.consumer_id);
      const importBinding = importSymbol(row.consumer_id);
      const file = row.file ?? importBinding?.file ?? moduleFile;
      if (file === null) continue;

      // Tests are pruned (not just hidden): their dependents are tests too, so
      // walking through them only burns the depth budget.
      if (!options.includeTests && isTestFilePath(file)) continue;

      affected.push({
        symbolId: row.symbol_id ?? row.entity_id ?? row.consumer_id,
        name:
          row.symbol_name ??
          row.entity_name ??
          importBinding?.name ??
          moduleFile ??
          row.consumer_id,
        kind:
          row.entity_kind ??
          (importBinding ? "import" : moduleFile ? "module" : "unknown"),
        file: sources[entry.sourceIndex]!.mapFile(file),
        line: row.line,
        column: row.column,
        distance: depth,
        via: entry.via,
      });
      next.push(entry);
    }

    frontier = next;
    if (next.length > 0) depthReached = depth;
  }

  affected.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.file.localeCompare(b.file) ||
      a.name.localeCompare(b.name),
  );

  const truncated = affected.length > options.limit;
  const capped = truncated ? affected.slice(0, options.limit) : affected;

  // Routes are attached only to the capped set, so a truncated answer does not
  // smuggle in entries that the limit excluded.
  const cappedDistances = new Map<string, number>([[seed.symbolId, 0]]);
  for (const entry of capped) {
    if (!cappedDistances.has(entry.symbolId)) {
      cappedDistances.set(entry.symbolId, entry.distance);
    }
  }
  const routeHits =
    options.includeRoutes ? collectRouteHits(sources, cappedDistances) : [];

  const allEntries = [...capped, ...routeHits];

  const reach =
    depthReached === 0
      ? "No incoming relations were found within the traversed kinds"
      : `Reverse traversal reached ${depthReached} hop(s)`;
  const truncation = truncated
    ? `Result truncated at limit ${options.limit}; `
    : "";
  const partialReason =
    `${truncation}${reach} (dynamic imports are followed through their target ` +
    `files), but HOCs and string-based references cannot be ruled out, so this ` +
    `impact set may be incomplete. Verify with grep_search when the answer ` +
    `looks insufficient.`;

  return {
    seed: { ...seed, distance: 0, via: "" },
    affected: capped,
    files: groupFiles(allEntries),
    total: allEntries.length,
    truncated,
    completeness: "partial",
    partialReason,
    ...(options.includeRoutes ? { routes: routeHits } : {}),
  };
}
