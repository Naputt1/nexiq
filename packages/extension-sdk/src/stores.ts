import type Database from "better-sqlite3";
import type {
  DatabaseData,
  StoreContract,
  StoreData,
  StoreLink,
  StoreLinkData,
  StoreRow,
  StoreLinkRow,
} from "@nexiq/shared";
import type { MCPTool, MCPToolHandlerArgs } from "./index.js";

/**
 * Storage and query helpers for external-store contracts (see the
 * `StoreContract` / `StoreLink` types in `@nexiq/shared`). Adapters for
 * Zustand, Redux Toolkit, Jotai, and legacy Redux extract contracts and
 * read/write links; this module persists them idempotently and exposes
 * the standard `get_store_flow` MCP tool. Component-local React state
 * (`useState` / `useReducer`) is out of scope by design.
 */

/**
 * Canonical contract id for an external-store contract. `filePath`
 * (project-relative definition site) qualifies the id so same-named
 * stores in different files — the normal case for `useStore` /
 * `counter` slice names — stay distinct contracts.
 */
export function buildStoreContractId(
  framework: string,
  name: string,
  filePath?: string,
): string {
  return filePath
    ? `store::${framework}::${filePath}#${name}`
    : `store::${framework}::${name}`;
}

/** Create the `store_contracts` / `store_links` tables if absent. Idempotent. */
export function initStoreTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_contracts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      framework TEXT NOT NULL,
      source TEXT NOT NULL,
      name TEXT,
      symbol_id TEXT,
      file_path TEXT,
      line INTEGER,
      "column" INTEGER,
      confidence REAL NOT NULL DEFAULT 0,
      data_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_store_contracts_framework
      ON store_contracts (framework);
    CREATE INDEX IF NOT EXISTS idx_store_contracts_kind
      ON store_contracts (kind);
    CREATE TABLE IF NOT EXISTS store_links (
      id TEXT PRIMARY KEY,
      contract_id TEXT NOT NULL,
      from_entity_id TEXT,
      direction TEXT NOT NULL,
      file_path TEXT,
      line INTEGER,
      "column" INTEGER,
      confidence REAL NOT NULL DEFAULT 0,
      data_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_store_links_contract
      ON store_links (contract_id);
  `);
}

function storeLinkOccurrenceId(link: StoreLink): string {
  const parts = [
    link.contractId,
    link.filePath ?? "",
    String(link.line ?? 0),
    String(link.column ?? 0),
    link.direction,
    link.fromEntityId ?? "",
    link.data?.key ?? "",
    link.data?.via ?? "",
    typeof link.data?.subName === "string" ? link.data.subName : "",
  ];
  return `st:${parts.join(":")}`;
}

/** Convert a contract to its persisted row. */
export function toStoreRow(contract: StoreContract): StoreRow {
  const data: StoreData = { ...(contract.data ?? {}) };
  return {
    id: contract.id,
    kind: contract.kind,
    framework: contract.framework,
    source: contract.source,
    name: contract.name ?? null,
    symbol_id: contract.symbolId ?? null,
    file_path: contract.filePath ?? null,
    line: contract.line ?? null,
    column: contract.column ?? null,
    confidence: contract.confidence,
    data_json: JSON.stringify(data),
  };
}

/** Convert a link to its persisted row. */
export function toStoreLinkRow(link: StoreLink): StoreLinkRow {
  const data: StoreLinkData = { ...(link.data ?? {}) };
  return {
    id: link.id ?? storeLinkOccurrenceId(link),
    contract_id: link.contractId,
    from_entity_id: link.fromEntityId ?? null,
    direction: link.direction,
    file_path: link.filePath ?? null,
    line: link.line ?? null,
    column: link.column ?? null,
    confidence: link.confidence,
    data_json: JSON.stringify(data),
  };
}

/** Scope of the delete step inside {@link refreshStoreTables}. */
export interface RefreshStoreTablesOptions {
  /** Delete only rows of this framework; omit to delete all rows. */
  framework?: string;
  /** Delete only rows of this source; omit to delete all sources. */
  source?: string;
}

/**
 * Refresh store rows inside a single transaction: delete the rows
 * scoped by the options (contracts and their links), then insert the
 * given contracts and links. Idempotent — links carry deterministic
 * occurrence ids and contracts are keyed by canonical id, so
 * re-running with the same input yields the same table contents.
 */
export function refreshStoreTables(
  db: Database.Database,
  contracts: readonly StoreContract[],
  links: readonly StoreLink[],
  options: RefreshStoreTablesOptions = {},
): void {
  initStoreTables(db);
  const insertContract = db.prepare(
    `INSERT OR REPLACE INTO store_contracts (
       id, kind, framework, source, name, symbol_id, file_path,
       line, "column", confidence, data_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertLink = db.prepare(
    `INSERT OR REPLACE INTO store_links (
       id, contract_id, from_entity_id, direction, file_path,
       line, "column", confidence, data_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    const where: string[] = [];
    const params: string[] = [];
    if (options.framework !== undefined) {
      where.push("framework = ?");
      params.push(options.framework);
    }
    if (options.source !== undefined) {
      where.push("source = ?");
      params.push(options.source);
    }
    const scopeWhere = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const doomed = db
      .prepare(`SELECT id FROM store_contracts ${scopeWhere}`)
      .all(...params) as { id: string }[];
    const deleteLink = db.prepare(
      "DELETE FROM store_links WHERE contract_id = ?",
    );
    for (const row of doomed) {
      deleteLink.run(row.id);
    }
    db.prepare(`DELETE FROM store_contracts ${scopeWhere}`).run(...params);
    // Only rows inside the refresh scope are inserted, and links must
    // reference a contract being inserted — an orphan link (whose
    // contract_id has no contract row) could never be reached by a
    // later scoped delete, so it is dropped here instead.
    const inScopeContracts = contracts.filter(
      (contract) =>
        (options.framework === undefined ||
          contract.framework === options.framework) &&
        (options.source === undefined || contract.source === options.source),
    );
    const contractIds = new Set(inScopeContracts.map((c) => c.id));
    for (const contract of inScopeContracts) {
      const row = toStoreRow(contract);
      insertContract.run(
        row.id,
        row.kind,
        row.framework,
        row.source,
        row.name,
        row.symbol_id,
        row.file_path,
        row.line,
        row.column,
        row.confidence,
        row.data_json,
      );
    }
    for (const link of links) {
      if (!contractIds.has(link.contractId)) {
        continue;
      }
      const row = toStoreLinkRow(link);
      insertLink.run(
        row.id,
        row.contract_id,
        row.from_entity_id,
        row.direction,
        row.file_path,
        row.line,
        row.column,
        row.confidence,
        row.data_json,
      );
    }
  })();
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
      "get_store_flow requires an open nexiq project (projectManager missing from tool arguments)",
    );
  }
  return pm;
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseRowData<T extends object>(raw: string | null): T {
  if (!raw) {
    return {} as T;
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value !== null) {
      return value as T;
    }
  } catch {
    // Corrupt payload: fall back to empty metadata.
  }
  return {} as T;
}

/**
 * Build the standard `get_store_flow` MCP tool. Reads persisted store
 * contracts and their read/write links back through
 * `DatabaseData.store_contracts` / `store_links`, grouped per contract.
 * `limit` caps the contract list before grouping (mirrors the
 * endpoints limit-before-match fix), so a truncated page never
 * references contracts it does not return.
 */
export function createGetStoreFlowTool(description: string): MCPTool {
  return {
    name: "get_store_flow",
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
            "Workspace sub-project whose package store tables to read; omit for the root package.",
        },
        framework: {
          type: "string",
          description:
            "Only contracts from this framework (zustand, rtk, jotai, redux).",
        },
        kind: {
          type: "string",
          description:
            "Only contracts of this kind (store, slice, action, atom).",
        },
        direction: {
          type: "string",
          enum: ["read", "write"],
          description: "Only links of this direction.",
        },
        store: {
          type: "string",
          description:
            "Only contracts whose name or canonical id contains this substring.",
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
      const direction = parseOptionalString(args.direction);
      const storeNeedle = parseOptionalString(args.store);
      const limit =
        typeof args.limit === "number" && args.limit > 0
          ? Math.floor(args.limit)
          : undefined;

      const contractRows = (data.store_contracts ?? []).filter((row) => {
        if (framework !== undefined && row.framework !== framework) return false;
        if (kind !== undefined && row.kind !== kind) return false;
        if (
          storeNeedle !== undefined &&
          !(row.name ?? "").includes(storeNeedle) &&
          !row.id.includes(storeNeedle)
        ) {
          return false;
        }
        return true;
      });
      // A direction filter pages over contracts that actually have a
      // matching link; otherwise limit slots are consumed by empty
      // contracts and later contracts with writes are truncated away.
      let totalRows = contractRows;
      if (direction !== undefined) {
        const withDirection = new Set(
          (data.store_links ?? [])
            .filter((row) => row.direction === direction)
            .map((row) => row.contract_id),
        );
        totalRows = contractRows.filter((row) => withDirection.has(row.id));
      }
      const total = totalRows.length;
      const pageRows =
        limit !== undefined ? totalRows.slice(0, limit) : totalRows;
      const pageIds = new Set(pageRows.map((row) => row.id));

      const linksByContract = new Map<string, StoreLink[]>();
      let linkTotal = 0;
      for (const row of data.store_links ?? []) {
        if (!pageIds.has(row.contract_id)) continue;
        if (direction !== undefined && row.direction !== direction) continue;
        const link: StoreLink = {
          id: row.id,
          contractId: row.contract_id,
          fromEntityId: row.from_entity_id,
          direction:
            row.direction === "write" ? "write" : "read",
          confidence: row.confidence,
          filePath: row.file_path ?? undefined,
          line: row.line ?? undefined,
          column: row.column ?? undefined,
          data: parseRowData<StoreLinkData>(row.data_json),
        };
        const bucket = linksByContract.get(row.contract_id);
        if (bucket) {
          bucket.push(link);
        } else {
          linksByContract.set(row.contract_id, [link]);
        }
        linkTotal += 1;
      }

      return {
        contracts: pageRows.map((row) => ({
          id: row.id,
          kind: row.kind,
          framework: row.framework,
          source: row.source,
          name: row.name,
          confidence: row.confidence,
          symbolId: row.symbol_id,
          filePath: row.file_path,
          line: row.line,
          column: row.column,
          data: parseRowData<StoreData>(row.data_json),
          links: linksByContract.get(row.id) ?? [],
        })),
        total,
        truncated: total > pageRows.length,
        link_total: linkTotal,
      };
    },
  };
}
