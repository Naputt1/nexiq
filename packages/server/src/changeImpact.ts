import type Database from "better-sqlite3";

/**
 * Relation kinds traversed by `get_change_impact` by default. `parent-child`
 * is structural (scope nesting), not a dependency, so it never reveals what a
 * change breaks.
 */
export const DEFAULT_IMPACT_KINDS = [
  "render",
  "import",
  "dependency",
  "re-export",
  "usage-read",
  "usage-call",
  "usage-write",
  "usage-render-call",
] as const;

export type ImpactRelationKind = (typeof DEFAULT_IMPACT_KINDS)[number];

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
  file: string;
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

/**
 * Matches the test-file conventions used by `isTestFile` in projectManager:
 * `**\/__tests__/`, `test/`, `tests/` directories and `*.test.*` / `*.spec.*`
 * file names.
 */
export const isTestFilePath = (filePath: string): boolean =>
  /(^|\/)(__tests__|test|tests)\//i.test(filePath) ||
  /\.(test|spec)\.[^/]+$/i.test(filePath);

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
  entity_id: string;
  entity_name: string;
  entity_kind: string;
  symbol_id: string | null;
  symbol_name: string | null;
  file: string;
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
      line: only.row.line,
      column: only.row.column,
    },
  };
}

interface FrontierEntry {
  sourceIndex: number;
  entityId: string;
  via: string;
}

function collectIncoming(
  sources: ImpactSource[],
  frontier: readonly FrontierEntry[],
  kinds: readonly string[],
): Array<{ entry: FrontierEntry; row: RelationRow }> {
  const results: Array<{ entry: FrontierEntry; row: RelationRow }> = [];
  const kindPlaceholders = kinds.map(() => "?").join(",");

  const bySource = new Map<number, string[]>();
  for (const entry of frontier) {
    const ids = bySource.get(entry.sourceIndex) ?? [];
    ids.push(entry.entityId);
    bySource.set(entry.sourceIndex, ids);
  }

  for (const [sourceIndex, rawIds] of bySource) {
    const source = sources[sourceIndex]!;
    const ids = Array.from(new Set(rawIds));

    for (const idChunk of chunk(ids, ID_CHUNK)) {
      const placeholders = idChunk.map(() => "?").join(",");
      const rows = source.db
        .prepare(
          `
          SELECT r.from_id, r.to_id, r.kind,
                 NULLIF(r.line, 0) AS line, NULLIF(r."column", -1) AS "column",
                 e.id AS entity_id, e.name AS entity_name, e.kind AS entity_kind,
                 s.id AS symbol_id, s.name AS symbol_name,
                 f.path AS file
          FROM relations r
          JOIN entities e ON r.from_id = e.id
          JOIN scopes sc ON e.scope_id = sc.id
          JOIN files f ON sc.file_id = f.id
          LEFT JOIN symbols s ON s.entity_id = e.id
          WHERE r.to_id IN (${placeholders})
            AND r.kind IN (${kindPlaceholders})
          ORDER BY r.kind, f.path, s.name
        `,
        )
        .all(...idChunk, ...kinds) as RelationRow[];

      const parents = new Map(
        frontier
          .filter((entry) => entry.sourceIndex === sourceIndex)
          .map((entry) => [entry.entityId, entry] as const),
      );
      for (const row of rows) {
        const parent = parents.get(row.to_id)!;
        results.push({
          entry: {
            sourceIndex,
            entityId: row.from_id,
            via: parent.via ? `${parent.via}<-${row.kind}` : row.kind,
          },
          row,
        });
      }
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
 * Reverse BFS over `relations`: from the seed's entity, follow edges whose
 * `to_id` is the current node and move to `from_id` ("who depends on this").
 * Edges are batched per source and per hop, so the cost is one query per DB
 * per depth rather than one per node. A JS `visited` set makes cycles
 * harmless.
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
      ? [{ sourceIndex: seed.sourceIndex, entityId: seed.entityId, via: "" }]
      : [];
  let depthReached = 0;

  for (let depth = 1; depth <= options.maxDepth && frontier.length > 0; depth++) {
    const incoming = collectIncoming(sources, frontier, options.kinds);
    const next: FrontierEntry[] = [];

    for (const { entry, row } of incoming) {
      const key = `${entry.sourceIndex}:${entry.entityId}`;
      if (visited.has(key)) continue;
      visited.add(key);

      // Tests are pruned (not just hidden): their dependents are tests too, so
      // walking through them only burns the depth budget.
      if (!options.includeTests && isTestFilePath(row.file)) continue;

      const entitySymbolId = row.symbol_id ?? row.entity_id;
      const entryDistance = depth;
      affected.push({
        symbolId: entitySymbolId,
        name: row.symbol_name ?? row.entity_name,
        kind: row.entity_kind,
        file: sources[entry.sourceIndex]!.mapFile(row.file),
        line: row.line,
        column: row.column,
        distance: entryDistance,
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
    `${truncation}${reach}, but dynamic imports, HOCs, and string-based ` +
    `references cannot be ruled out, so this impact set may be incomplete. ` +
    `Verify with grep_search when the answer looks insufficient.`;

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
