import type Database from "better-sqlite3";
import type {
  DatabaseData,
  EndpointContract,
  EndpointData,
  EndpointMethod,
  EndpointRow,
} from "@nexiq/shared";
import type { MCPTool, MCPToolHandlerArgs } from "./index.js";
import { resolveComponentSymbol } from "./scannerUtils.js";

/**
 * Normalization, storage, and matching for normalized endpoint
 * contracts (see `EndpointContract` in `@nexiq/shared`). Providers
 * and consumers of the same endpoint must reduce to the same
 * canonical contract id here, or they will never pair.
 */

/** Result of {@link normalizeHttpPath}. */
export interface NormalizedHttpPath {
  /** Path with positional params (`{p1}`, `{p2}`, ...). */
  path: string;
  /** Developer-written param names in declaration order. */
  paramNames: string[];
  /** True when any param was a catch-all (`[...slug]`, `[[...slug]]`). */
  wildcard?: boolean;
}

const PARAM_PATTERN =
  /:([A-Za-z_]\w*)|<([A-Za-z_]\w*(?::[A-Za-z_]\w*)?)>|\{([^{}]+)\}|\[{1,2}([^\][\s/]+)\]{1,2}|\$\{([^}]+)\}|\$([A-Za-z_]\w*)/g;

/**
 * Normalize an HTTP path from any framework syntax to the canonical
 * positional form: `:id`, `{id}`, `<int:id>`, `[id]`, `[...slug]`,
 * `${id}`, and `$id` all become `{p1}` (original names returned
 * separately). A leading scheme+host or a leading template base slot
 * (`${API_URL}/users`) is stripped so consumer URLs can pair with
 * provider declarations.
 */
export function normalizeHttpPath(rawPath: string): NormalizedHttpPath {
  let path = rawPath.trim().replace(/^["'`]+|["'`]+$/g, "");

  const schemeIdx = path.indexOf("://");
  if (schemeIdx >= 0) {
    const rest = path.slice(schemeIdx + 3);
    const slash = rest.indexOf("/");
    path = slash >= 0 ? rest.slice(slash) : "/";
  } else {
    // Leading base-URL template slot: `${API_URL}/users`, `/${API}/x`.
    path = path.replace(/^\/?\$\{[^}]+\}/, "");
  }

  // Query strings and fragments are not part of the route identity:
  // `fetch("/users?active=${x}")` must pair with provider `GET /users`.
  const queryCut = path.search(/[?#]/);
  if (queryCut >= 0) {
    path = path.slice(0, queryCut);
  }

  const paramNames: string[] = [];
  let wildcard = false;
  path = path.replace(PARAM_PATTERN, (...groups: unknown[]) => {
    const [, colon, angled, braced, bracketed, template, bare] = groups as [
      string,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
      string | undefined,
    ];
    let name =
      colon ?? angled ?? braced ?? bracketed ?? template ?? bare ?? "";
    if (name.includes(":")) {
      name = name.slice(name.indexOf(":") + 1);
    }
    if (name.startsWith("...")) {
      wildcard = true;
    }
    name = name.replace(/^\.+/, "").trim();
    paramNames.push(name === "" ? "param" : name);
    return `{p${paramNames.length}}`;
  });

  path = path.replace(/\/{2,}/g, "/");
  if (!path.startsWith("/")) {
    path = `/${path}`;
  }
  if (path.length > 1) {
    path = path.replace(/\/+$/, "");
  }
  const result: NormalizedHttpPath = {
    path: path === "" ? "/" : path,
    paramNames,
  };
  if (wildcard) {
    result.wildcard = true;
  }
  return result;
}

/** Classify a normalized path by shape. */
export function routeKindForPath(
  normalizedPath: string,
  wildcard = false,
): string {
  if (
    wildcard ||
    normalizedPath.includes("{rest}") ||
    normalizedPath.split("/").includes("*")
  ) {
    return "wildcard";
  }
  if (normalizedPath.includes("{")) {
    return "parametric";
  }
  return "static";
}

/** Canonical contract id for an HTTP endpoint. */
export function buildHttpContractId(
  method: EndpointMethod,
  rawPath: string,
): string {
  const { path } = normalizeHttpPath(rawPath);
  return `http::${method.toUpperCase()}::${path}`;
}

/** Canonical contract id for a tRPC procedure. */
export function buildTrpcContractId(router: string, procedure: string): string {
  return router === "" ? `trpc::${procedure}` : `trpc::${router}.${procedure}`;
}

/** Create the `endpoint_contracts` table if absent. Idempotent. */
export function initEndpointTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS endpoint_contracts (
      id TEXT PRIMARY KEY,
      contract_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      role TEXT NOT NULL,
      framework TEXT NOT NULL,
      source TEXT NOT NULL,
      method TEXT,
      path_pattern TEXT,
      symbol_id TEXT,
      file_path TEXT,
      line INTEGER,
      "column" INTEGER,
      confidence REAL NOT NULL DEFAULT 0,
      data_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_endpoint_contracts_contract
      ON endpoint_contracts (contract_id);
    CREATE INDEX IF NOT EXISTS idx_endpoint_contracts_framework
      ON endpoint_contracts (framework);
  `);
}

function occurrenceId(contract: EndpointContract): string {
  const parts = [
    contract.framework,
    contract.source,
    contract.id,
    contract.filePath ?? "",
    String(contract.line ?? 0),
    String(contract.column ?? 0),
    contract.symbolId ?? "",
  ];
  return `ep:${parts.join(":")}`;
}

/** Convert a contract to its persisted row. */
export function toEndpointRow(contract: EndpointContract): EndpointRow {
  const data: EndpointData = { ...(contract.data ?? {}) };
  let method: string | null = null;
  let pathPattern: string | null = null;
  if (contract.kind === "http") {
    method = (contract.method ?? "ANY").toUpperCase();
    const raw = contract.path ?? "/";
    const normalized = contract.path
      ? normalizeHttpPath(contract.path)
      : { path: "/", paramNames: [] as string[] };
    pathPattern = normalized.path;
    data.originalPath ??= raw;
    if (data.pathParamNames === undefined && normalized.paramNames.length > 0) {
      data.pathParamNames = normalized.paramNames;
    }
    data.routeKind ??= routeKindForPath(normalized.path, normalized.wildcard ?? false);
  }
  if (contract.kind === "trpc") {
    data.router ??= contract.router;
    data.procedure ??= contract.procedure;
  }
  data.canonicalId = contract.id;
  return {
    id: contract.id.startsWith("ep:") ? contract.id : occurrenceId(contract),
    contract_id: contract.id,
    kind: contract.kind,
    role: contract.role,
    framework: contract.framework,
    source: contract.source,
    method,
    path_pattern: pathPattern,
    symbol_id: contract.symbolId ?? null,
    file_path: contract.filePath ?? null,
    line: contract.line ?? null,
    column: contract.column ?? null,
    confidence: contract.confidence,
    data_json: JSON.stringify(data),
  };
}

/** Scope of the delete step inside {@link refreshEndpointTables}. */
export interface RefreshEndpointTablesOptions {
  /** Delete only rows of this framework; omit to delete all rows. */
  framework?: string;
  /** Delete only rows of this source; omit to delete all sources. */
  source?: string;
}

/**
 * Refresh endpoint rows inside a single transaction: delete the rows
 * scoped by the options, then insert the given contracts. Idempotent
 * — contracts carry deterministic occurrence ids, so re-running with
 * the same input yields the same table contents.
 */
export function refreshEndpointTables(
  db: Database.Database,
  contracts: readonly EndpointContract[],
  options: RefreshEndpointTablesOptions = {},
): void {
  initEndpointTables(db);
  const insert = db.prepare(
    `INSERT OR REPLACE INTO endpoint_contracts (
       id, contract_id, kind, role, framework, source, method,
       path_pattern, symbol_id, file_path, line, "column", confidence,
       data_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    if (options.framework !== undefined && options.source !== undefined) {
      db.prepare(
        "DELETE FROM endpoint_contracts WHERE framework = ? AND source = ?",
      ).run(options.framework, options.source);
    } else if (options.framework !== undefined) {
      db.prepare("DELETE FROM endpoint_contracts WHERE framework = ?").run(
        options.framework,
      );
    } else if (options.source !== undefined) {
      db.prepare("DELETE FROM endpoint_contracts WHERE source = ?").run(
        options.source,
      );
    } else {
      db.prepare("DELETE FROM endpoint_contracts").run();
    }
    for (const contract of contracts) {
      const row = toEndpointRow(contract);
      insert.run(
        row.id,
        row.contract_id,
        row.kind,
        row.role,
        row.framework,
        row.source,
        row.method,
        row.path_pattern,
        row.symbol_id,
        row.file_path,
        row.line,
        row.column,
        row.confidence,
        row.data_json,
      );
    }
  })();
}

/**
 * Resolve the graph symbol an endpoint contract attaches to. Unlike
 * route resolution, handlers/callers are usually plain functions or
 * class methods, so this intentionally accepts any symbol kind
 * (same-file matches win).
 */
export function resolveEndpointSymbol(
  db: Database.Database,
  tables: Set<string>,
  fileId: number | null,
  name: string,
): string | null {
  return resolveComponentSymbol(db, tables, fileId, name);
}

/** One matched provider/consumer pair. */
export interface EndpointMatch {
  contractId: string;
  provider: EndpointContract;
  consumer: EndpointContract;
}

/** Result of {@link matchEndpoints}. */
export interface EndpointMatchResult {
  matched: EndpointMatch[];
  orphanProviders: EndpointContract[];
  orphanConsumers: EndpointContract[];
}

/**
 * Pair providers with consumers by canonical contract id. Every
 * provider in a bucket pairs with every consumer in it; records
 * without a counterpart are orphans.
 */
export function matchEndpoints(
  contracts: readonly EndpointContract[],
): EndpointMatchResult {
  const providers = new Map<string, EndpointContract[]>();
  const consumers = new Map<string, EndpointContract[]>();
  for (const contract of contracts) {
    const bucket = contract.role === "provider" ? providers : consumers;
    const list = bucket.get(contract.id);
    if (list) {
      list.push(contract);
    } else {
      bucket.set(contract.id, [contract]);
    }
  }
  const matched: EndpointMatch[] = [];
  const orphanProviders: EndpointContract[] = [];
  const orphanConsumers: EndpointContract[] = [];
  const ids = new Set([...providers.keys(), ...consumers.keys()]);
  for (const id of ids) {
    const provs = providers.get(id) ?? [];
    const cons = consumers.get(id) ?? [];
    if (cons.length === 0) {
      orphanProviders.push(...provs);
      continue;
    }
    if (provs.length === 0) {
      orphanConsumers.push(...cons);
      continue;
    }
    for (const provider of provs) {
      for (const consumer of cons) {
        matched.push({ contractId: id, provider, consumer });
      }
    }
  }
  const byIdThenFile = (
    a: EndpointContract,
    b: EndpointContract,
  ): number => {
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    const af = a.filePath ?? "";
    const bf = b.filePath ?? "";
    if (af !== bf) return af < bf ? -1 : 1;
    return (a.line ?? 0) - (b.line ?? 0);
  };
  orphanProviders.sort(byIdThenFile);
  orphanConsumers.sort(byIdThenFile);
  return { matched, orphanProviders, orphanConsumers };
}

/**
 * A router-mount fact: routes declared on `receiver` in `targetFile`
 * are served under `prefix` (e.g. `app.use("/api", router)`). Framework
 * adapters collect these (Gortex calls the same idea RouterFacts) and
 * {@link applyMountFacts} rewrites contracts to fully mounted paths.
 * Grouping stays implicit in the joined path — there is intentionally
 * no first-class group entity.
 */
export interface MountFact {
  targetFile: string;
  receiver: string;
  prefix: string;
}

/**
 * Rewrite provider/consumer contracts whose routes live on a mounted
 * receiver to their fully mounted path and canonical id. Contracts
 * match when `filePath === fact.targetFile` and `data.router` equals
 * the receiver local name recorded by the adapter; the first matching
 * fact wins and already-mounted contracts are left alone (idempotent).
 * The pre-mount path is preserved in `data.originalPath`.
 */
export function applyMountFacts(
  contracts: readonly EndpointContract[],
  facts: readonly MountFact[],
): EndpointContract[] {
  if (facts.length === 0) {
    return [...contracts];
  }
  const out: EndpointContract[] = [];
  for (const contract of contracts) {
    if (
      contract.kind !== "http" ||
      contract.path === undefined ||
      contract.data?.mountPrefix !== undefined
    ) {
      out.push(contract);
      continue;
    }
    // One receiver mounted at several prefixes yields one contract row
    // per distinct prefix (`app.use("/v1", r); app.use("/v2", r)`).
    const matching = facts.filter(
      (f) =>
        f.targetFile === contract.filePath &&
        f.receiver === contract.data?.router,
    );
    const prefixes = [...new Set(matching.map((f) => f.prefix))];
    if (prefixes.length === 0) {
      out.push(contract);
      continue;
    }
    for (const rawPrefix of prefixes) {
      const prefix = rawPrefix.length > 1 ? rawPrefix.replace(/\/+$/, "") : rawPrefix;
      const joinedRaw =
        prefix === "/"
          ? contract.path
          : prefix +
            (contract.path.startsWith("/") ? contract.path : `/${contract.path}`);
      // Renormalize so prefix params take the earliest positional slots,
      // matching how a consumer path for the same wire route normalizes.
      const joined = normalizeHttpPath(joinedRaw);
      out.push({
        ...contract,
        id: buildHttpContractId(contract.method ?? "GET", joined.path),
        path: joined.path,
        data: {
          ...(contract.data ?? {}),
          originalPath: contract.data?.originalPath ?? contract.path,
          pathParamNames: joined.paramNames,
          mountPrefix: rawPrefix,
        },
      });
    }
  }
  return out;
}

interface ProjectManagerLike {
  getDatabaseData(
    projectPath: string,
    subProject?: string,
  ): Promise<DatabaseData>;
}

function getProjectManager(args: MCPToolHandlerArgs): ProjectManagerLike {
  const pm = args.projectManager as ProjectManagerLike | undefined;
  if (!pm || typeof pm.getDatabaseData !== "function") {
    throw new Error(
      "get_endpoints requires an open nexiq project (projectManager missing from tool arguments)",
    );
  }
  return pm;
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Build the standard `get_endpoints` MCP tool. Reads persisted
 * endpoint contracts back through `DatabaseData.endpoint_contracts`,
 * optionally filtered, and pairs providers with consumers.
 */
export function createGetEndpointsTool(description: string): MCPTool {
  return {
    name: "get_endpoints",
    description,
    inputSchema: {
      type: "object",
      properties: {
        projectPath: {
          type: "string",
          description:
            "Absolute path of the analyzed project (as passed to open_project).",
        },
        subProject: {
          type: "string",
          description:
            "Workspace sub-project whose package endpoint tables to read; omit for the root package.",
        },
        framework: {
          type: "string",
          description: "Only contracts from this framework (e.g. express).",
        },
        kind: {
          type: "string",
          description: "Only contracts of this kind (http, trpc, ...).",
        },
        role: {
          type: "string",
          enum: ["provider", "consumer"],
          description: "Only provider or only consumer contracts.",
        },
        method: {
          type: "string",
          description: "Only HTTP contracts with this method.",
        },
        path: {
          type: "string",
          description: "Only contracts whose path contains this substring.",
        },
        limit: {
          type: "number",
          description: "Maximum number of contracts to return.",
        },
      },
      required: ["projectPath"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const projectPath = parseOptionalString(args.projectPath);
      if (!projectPath) {
        throw new Error("projectPath is required and must be a non-empty string");
      }
      const pm = getProjectManager(args);
      const data = await pm.getDatabaseData(
        projectPath,
        parseOptionalString(args.subProject),
      );
      const framework = parseOptionalString(args.framework);
      const kind = parseOptionalString(args.kind);
      const role = parseOptionalString(args.role);
      const method = parseOptionalString(args.method)?.toUpperCase();
      const pathNeedle = parseOptionalString(args.path);
      const limit =
        typeof args.limit === "number" && args.limit > 0
          ? Math.floor(args.limit)
          : undefined;

      const rows = (data.endpoint_contracts ?? []).filter((row) => {
        if (framework !== undefined && row.framework !== framework) return false;
        if (kind !== undefined && row.kind !== kind) return false;
        if (role !== undefined && row.role !== role) return false;
        if (method !== undefined && row.method !== method) return false;
        if (pathNeedle !== undefined && !(row.path_pattern ?? "").includes(pathNeedle)) {
          return false;
        }
        return true;
      });
      const contracts: EndpointContract[] = rows.map((row) => {
        let parsed: EndpointData = {};
        if (row.data_json) {
          try {
            const value: unknown = JSON.parse(row.data_json);
            if (typeof value === "object" && value !== null) {
              parsed = value as EndpointData;
            }
          } catch {
            parsed = {};
          }
        }
        return {
          id: row.contract_id,
          kind: row.kind,
          role: row.role,
          framework: row.framework,
          source: row.source,
          confidence: row.confidence,
          method: row.method ?? undefined,
          path: row.path_pattern ?? undefined,
          router: parsed.router,
          procedure: parsed.procedure,
          symbolId: row.symbol_id,
          filePath: row.file_path ?? undefined,
          line: row.line ?? undefined,
          column: row.column ?? undefined,
          data: parsed,
        };
      });
      // Pair only within the returned window: matched entries must
      // never reference contracts the limit sliced away.
      const visible =
        limit !== undefined ? contracts.slice(0, limit) : contracts;
      const { matched, orphanProviders, orphanConsumers } =
        matchEndpoints(visible);
      return {
        contracts: visible,
        total: contracts.length,
        truncated: visible.length < contracts.length,
        matched: matched.map((m) => ({
          contract_id: m.contractId,
          provider: m.provider.id,
          consumer: m.consumer.id,
          provider_framework: m.provider.framework,
          consumer_framework: m.consumer.framework,
        })),
        matched_total: matched.length,
        orphan_providers: orphanProviders,
        orphan_consumers: orphanConsumers,
      };
    },
  };
}
