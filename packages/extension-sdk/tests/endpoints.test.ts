import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { EndpointContract, EndpointRow } from "@nexiq/shared";
import {
  buildHttpContractId,
  buildTrpcContractId,
  createGetEndpointsTool,
  initEndpointTables,
  matchEndpoints,
  normalizeHttpPath,
  refreshEndpointTables,
  resolveEndpointSymbol,
  routeKindForPath,
} from "../src/endpoints.js";

const provider = (overrides: Partial<EndpointContract> = {}): EndpointContract => ({
  id: buildHttpContractId("GET", "/users/:id"),
  kind: "http",
  role: "provider",
  framework: "express",
  source: "code",
  confidence: 0.9,
  method: "GET",
  path: "/users/:id",
  symbolId: "sym:handler",
  filePath: "src/users.ts",
  line: 10,
  column: 2,
  ...overrides,
});

const consumer = (overrides: Partial<EndpointContract> = {}): EndpointContract => ({
  id: buildHttpContractId("GET", "/users/${userId}"),
  kind: "http",
  role: "consumer",
  framework: "fetch",
  source: "code",
  confidence: 0.7,
  method: "GET",
  path: "/users/${userId}",
  symbolId: "sym:caller",
  filePath: "src/page.tsx",
  line: 4,
  column: 8,
  ...overrides,
});

describe("normalizeHttpPath", () => {
  it.each([
    ["/users/:id", "/users/{p1}", ["id"]],
    ["/users/{id}", "/users/{p1}", ["id"]],
    ["/users/<int:id>", "/users/{p1}", ["id"]],
    ["/users/[id]", "/users/{p1}", ["id"]],
    ["/files/[...slug]", "/files/{p1}", ["slug"]],
    ["/docs/[[...opt]]", "/docs/{p1}", ["opt"]],
    ["/users/${userId}", "/users/{p1}", ["userId"]],
    ["/users/$id", "/users/{p1}", ["id"]],
    ["/a/:x/b/{y}/c", "/a/{p1}/b/{p2}/c", ["x", "y"]],
  ])("normalizes %s", (input, path, paramNames) => {
    const normalized = normalizeHttpPath(input);
    expect(normalized.path).toBe(path);
    expect(normalized.paramNames).toEqual(paramNames);
  });

  it("flags catch-all params as wildcard", () => {
    expect(normalizeHttpPath("/files/[...slug]")).toMatchObject({
      wildcard: true,
    });
    expect(normalizeHttpPath("/docs/[[...opt]]")).toMatchObject({
      wildcard: true,
    });
    expect(normalizeHttpPath("/users/[id]")).not.toMatchObject({
      wildcard: true,
    });
  });

  it("strips scheme and host from consumer URLs", () => {
    expect(normalizeHttpPath("https://api.example.com/v1/users/42")).toEqual({
      path: "/v1/users/42",
      paramNames: [],
    });
  });

  it("strips a leading template base slot", () => {
    expect(normalizeHttpPath("${API_URL}/users")).toEqual({
      path: "/users",
      paramNames: [],
    });
    expect(normalizeHttpPath("/${API_URL}/users/${id}")).toEqual({
      path: "/users/{p1}",
      paramNames: ["id"],
    });
  });

  it("strips query strings and fragments from the route identity", () => {
    expect(normalizeHttpPath("/users?active=${x}")).toEqual({
      path: "/users",
      paramNames: [],
    });
    expect(normalizeHttpPath("/users#section")).toEqual({
      path: "/users",
      paramNames: [],
    });
    expect(normalizeHttpPath("/users/${id}?tab=${tab}")).toEqual({
      path: "/users/{p1}",
      paramNames: ["id"],
    });
  });

  it("handles root, trailing slash, quotes, and missing leading slash", () => {
    expect(normalizeHttpPath("/")).toEqual({ path: "/", paramNames: [] });
    expect(normalizeHttpPath("/users/")).toEqual({
      path: "/users",
      paramNames: [],
    });
    expect(normalizeHttpPath("'users'")).toEqual({
      path: "/users",
      paramNames: [],
    });
    expect(normalizeHttpPath("users")).toEqual({
      path: "/users",
      paramNames: [],
    });
  });
});

describe("contract ids", () => {
  it("builds canonical http ids (provider/consumer spellings converge)", () => {
    expect(buildHttpContractId("get", "/users/:id")).toBe(
      "http::GET::/users/{p1}",
    );
    expect(buildHttpContractId("GET", "/users/${id}")).toBe(
      buildHttpContractId("GET", "/users/:id"),
    );
  });

  it("builds trpc ids", () => {
    expect(buildTrpcContractId("userRouter", "getUser")).toBe(
      "trpc::userRouter.getUser",
    );
  });

  it("classifies route kinds", () => {
    expect(routeKindForPath("/users")).toBe("static");
    expect(routeKindForPath("/users/{p1}")).toBe("parametric");
    expect(routeKindForPath("/files/*")).toBe("wildcard");
    expect(routeKindForPath("/files/{rest}")).toBe("wildcard");
  });
});

describe("initEndpointTables + refreshEndpointTables", () => {
  const databases: Database.Database[] = [];
  const createDb = (): Database.Database => {
    const db = new Database(":memory:");
    databases.push(db);
    return db;
  };
  afterEach(() => {
    while (databases.length > 0) {
      databases.pop()?.close();
    }
  });

  const allRows = (db: Database.Database): EndpointRow[] =>
    db.prepare("SELECT * FROM endpoint_contracts ORDER BY id").all() as EndpointRow[];

  it("creates the table idempotently with the expected columns", () => {
    const db = createDb();
    initEndpointTables(db);
    initEndpointTables(db);
    const columns = (
      db.prepare("PRAGMA table_info(endpoint_contracts)").all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(columns).toEqual([
      "id",
      "contract_id",
      "kind",
      "role",
      "framework",
      "source",
      "method",
      "path_pattern",
      "symbol_id",
      "file_path",
      "line",
      "column",
      "confidence",
      "data_json",
    ]);
  });

  it("round-trips provider + consumer rows with canonical metadata", () => {
    const db = createDb();
    refreshEndpointTables(db, [provider(), consumer()]);

    const rows = allRows(db);
    expect(rows).toHaveLength(2);
    const prov = rows.find((r) => r.role === "provider");
    expect(prov).toMatchObject({
      contract_id: "http::GET::/users/{p1}",
      kind: "http",
      framework: "express",
      source: "code",
      method: "GET",
      path_pattern: "/users/{p1}",
      symbol_id: "sym:handler",
      file_path: "src/users.ts",
      line: 10,
      column: 2,
      confidence: 0.9,
    });
    expect(JSON.parse(prov?.data_json ?? "{}")).toMatchObject({
      canonicalId: "http::GET::/users/{p1}",
      originalPath: "/users/:id",
      pathParamNames: ["id"],
      routeKind: "parametric",
    });
  });

  it("is idempotent and scopes deletion by framework", () => {
    const db = createDb();
    refreshEndpointTables(db, [provider()]);
    refreshEndpointTables(db, [provider(), consumer({ framework: "fetch" })], {
      framework: "fetch",
    });
    // The express provider survived the fetch-scoped refresh.
    expect(allRows(db).map((r) => r.framework).sort()).toEqual([
      "express",
      "fetch",
    ]);

    refreshEndpointTables(db, [provider()], { framework: "express" });
    expect(allRows(db)).toHaveLength(2);

    refreshEndpointTables(db, [], { framework: "express" });
    expect(allRows(db).map((r) => r.framework)).toEqual(["fetch"]);
  });

  it("scopes deletion by source and stores trpc router/procedure", () => {
    const db = createDb();
    const trpcProvider: EndpointContract = {
      id: buildTrpcContractId("userRouter", "getUser"),
      kind: "trpc",
      role: "provider",
      framework: "trpc",
      source: "code",
      confidence: 0.9,
      router: "userRouter",
      procedure: "getUser",
      filePath: "src/trpc.ts",
      line: 3,
    };
    refreshEndpointTables(db, [provider(), trpcProvider], {});
    const trpcRow = allRows(db).find((r) => r.kind === "trpc");
    expect(trpcRow).toMatchObject({
      contract_id: "trpc::userRouter.getUser",
      method: null,
      path_pattern: null,
    });
    expect(JSON.parse(trpcRow?.data_json ?? "{}")).toMatchObject({
      router: "userRouter",
      procedure: "getUser",
    });

    refreshEndpointTables(db, [], { source: "code" });
    expect(allRows(db)).toHaveLength(0);
  });
});

describe("matchEndpoints", () => {
  it("pairs providers with consumers sharing a canonical id", () => {
    const result = matchEndpoints([provider(), consumer()]);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0]?.contractId).toBe("http::GET::/users/{p1}");
    expect(result.orphanProviders).toEqual([]);
    expect(result.orphanConsumers).toEqual([]);
  });

  it("reports orphans on both sides, sorted deterministically", () => {
    const result = matchEndpoints([
      provider({ path: "/b", id: buildHttpContractId("GET", "/b") }),
      provider({ path: "/a", id: buildHttpContractId("GET", "/a") }),
      consumer({ path: "/c", id: buildHttpContractId("POST", "/c"), method: "POST" }),
    ]);
    expect(result.matched).toEqual([]);
    expect(result.orphanProviders.map((c) => c.id)).toEqual([
      "http::GET::/a",
      "http::GET::/b",
    ]);
    expect(result.orphanConsumers.map((c) => c.id)).toEqual([
      "http::POST::/c",
    ]);
  });
});

describe("resolveEndpointSymbol", () => {
  it("returns null when the symbol tables are missing", () => {
    const db = new Database(":memory:");
    expect(resolveEndpointSymbol(db, new Set(), 1, "handler")).toBeNull();
    db.close();
  });

  it("prefers a same-file plain function symbol over other files", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE scopes (id TEXT PRIMARY KEY, file_id INTEGER);
      CREATE TABLE entities (id TEXT PRIMARY KEY, scope_id TEXT, kind TEXT, name TEXT);
      CREATE TABLE symbols (id TEXT PRIMARY KEY, entity_id TEXT, scope_id TEXT, name TEXT);
      CREATE TABLE exports (id TEXT PRIMARY KEY, entity_id TEXT, name TEXT);
      INSERT INTO scopes VALUES ('scope:1', 1), ('scope:2', 2);
      INSERT INTO entities VALUES
        ('e:imported', 'scope:2', 'function', 'handler'),
        ('e:local', 'scope:1', 'function', 'handler');
      INSERT INTO symbols VALUES
        ('sym:imported', 'e:imported', 'scope:2', 'handler'),
        ('sym:local', 'e:local', 'scope:1', 'handler');
    `);
    const tables = new Set(["symbols", "entities", "scopes", "exports"]);
    expect(resolveEndpointSymbol(db, tables, 1, "handler")).toBe("sym:local");
    expect(resolveEndpointSymbol(db, tables, 99, "handler")).toBe("sym:imported");
    expect(resolveEndpointSymbol(db, tables, 1, "missing")).toBeNull();
    db.close();
  });
});

describe("applyMountFacts", () => {
  it("rewrites mounted receiver routes to the fully mounted canonical id", async () => {
    const { applyMountFacts } = await import("../src/endpoints.js");
    const mounted = provider({
      path: "/users",
      id: buildHttpContractId("GET", "/users"),
      filePath: "src/routes/users.ts",
      data: { router: "usersRouter" },
    });
    const other = provider({ path: "/health", id: buildHttpContractId("GET", "/health") });
    const result = applyMountFacts([mounted, other], [
      { targetFile: "src/routes/users.ts", receiver: "usersRouter", prefix: "/api/v1" },
    ]);
    expect(result[0]).toMatchObject({
      id: "http::GET::/api/v1/users",
      path: "/api/v1/users",
      data: { router: "usersRouter", mountPrefix: "/api/v1", originalPath: "/users" },
    });
    expect(result[1]).toEqual(other);
    // Idempotent: a second pass does not double-prefix.
    expect(applyMountFacts(result, [
      { targetFile: "src/routes/users.ts", receiver: "usersRouter", prefix: "/api/v1" },
    ])).toEqual(result);
  });

  it("leaves non-http contracts and unmatched receivers untouched", async () => {
    const { applyMountFacts } = await import("../src/endpoints.js");
    const mounted = provider({
      data: { router: "usersRouter" },
      filePath: "src/routes/users.ts",
    });
    expect(
      applyMountFacts([mounted], [
        { targetFile: "src/other.ts", receiver: "usersRouter", prefix: "/api" },
      ]),
    ).toEqual([mounted]);
    expect(applyMountFacts([mounted], [])).toEqual([mounted]);
  });

  it("expands a receiver mounted at several prefixes into one row each", async () => {
    const { applyMountFacts } = await import("../src/endpoints.js");
    const mounted = provider({
      path: "/users",
      id: buildHttpContractId("GET", "/users"),
      filePath: "src/routes/users.ts",
      data: { router: "usersRouter" },
    });
    const result = applyMountFacts([mounted], [
      { targetFile: "src/routes/users.ts", receiver: "usersRouter", prefix: "/v1" },
      { targetFile: "src/routes/users.ts", receiver: "usersRouter", prefix: "/v2" },
      // Duplicate fact for an existing prefix does not duplicate the row.
      { targetFile: "src/routes/users.ts", receiver: "usersRouter", prefix: "/v1" },
    ]);
    expect(result.map((c) => c.id)).toEqual([
      "http::GET::/v1/users",
      "http::GET::/v2/users",
    ]);
    expect(result.map((c) => c.data?.mountPrefix)).toEqual(["/v1", "/v2"]);
  });
});

describe("createGetEndpointsTool", () => {
  const rows: EndpointRow[] = [
    {
      id: "ep:1",
      contract_id: "http::GET::/users/{p1}",
      kind: "http",
      role: "provider",
      framework: "express",
      source: "code",
      method: "GET",
      path_pattern: "/users/{p1}",
      symbol_id: "sym:handler",
      file_path: "src/users.ts",
      line: 10,
      column: 2,
      confidence: 0.9,
      data_json: JSON.stringify({ originalPath: "/users/:id" }),
    },
    {
      id: "ep:2",
      contract_id: "http::GET::/users/{p1}",
      kind: "http",
      role: "consumer",
      framework: "fetch",
      source: "code",
      method: "GET",
      path_pattern: "/users/{p1}",
      symbol_id: "sym:caller",
      file_path: "src/page.tsx",
      line: 4,
      column: 8,
      confidence: 0.7,
      data_json: null,
    },
  ];

  const runTool = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = createGetEndpointsTool("test endpoints");
    const pm = {
      getDatabaseData: async () => ({
        files: [],
        entities: [],
        scopes: [],
        symbols: [],
        renders: [],
        exports: [],
        relations: [],
        endpoint_contracts: rows,
      }),
    };
    const result = await tool.handler({ projectPath: "/proj", projectManager: pm, ...args });
    return result as unknown as Record<string, unknown>;
  };

  it("returns contracts with match pairing by default", async () => {
    const out = await runTool({});
    expect(out.total).toBe(2);
    expect(out.matched_total).toBe(1);
    expect(out.matched).toEqual([
      {
        contract_id: "http::GET::/users/{p1}",
        provider: "http::GET::/users/{p1}",
        provider_framework: "express",
        consumer: "http::GET::/users/{p1}",
        consumer_framework: "fetch",
      },
    ]);
  });

  it("filters by framework/role/method/path and honors limit", async () => {
    expect((await runTool({ framework: "express" })).total).toBe(1);
    expect((await runTool({ role: "consumer" })).total).toBe(1);
    expect((await runTool({ method: "post" })).total).toBe(0);
    expect((await runTool({ path: "/other" })).total).toBe(0);
    const limited = await runTool({ limit: 1 });
    expect(limited.total).toBe(2);
    expect((limited.contracts as unknown[]).length).toBe(1);
  });

  it("requires projectPath", async () => {
    const tool = createGetEndpointsTool("test endpoints");
    await expect(
      tool.handler({ projectManager: { getDatabaseData: async () => ({}) } }),
    ).rejects.toThrow(/projectPath/);
  });
});
