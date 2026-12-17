import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import type { DatabaseData, MCPToolHandlerArgs, RouteRow } from "@nexiq/extension-sdk";
import {
  analyzePath,
  collectSourceFiles,
  computePriority,
  createGetRoutesTool,
  enclosingEntityName,
  findFileRow,
  getVitePluginOptions,
  initRouteTables,
  joinRoutePath,
  listTables,
  normalizeRoutePath,
  parseSource,
  refreshRouteTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  toProjectPath,
  walkAst,
} from "../src/index.js";
import * as t from "@babel/types";
import { afterEach, describe, expect, it, vi } from "vitest";

const databases: DatabaseType[] = [];

const createDb = (): DatabaseType => {
  const db = new Database(":memory:");
  databases.push(db);
  return db;
};

afterEach(() => {
  while (databases.length > 0) {
    databases.pop()?.close();
  }
});

describe("path helpers", () => {
  it("normalizes route paths", () => {
    expect(normalizeRoutePath("users//:id/")).toBe("/users/:id");
    expect(normalizeRoutePath("/a/./b/../c")).toBe("/a/c");
    expect(normalizeRoutePath("")).toBe("/");
  });

  it("joins parent and child route paths", () => {
    expect(joinRoutePath("/users", ":id")).toBe("/users/:id");
    expect(joinRoutePath("/users", null)).toBe("/users");
    expect(joinRoutePath("/users", "/absolute")).toBe("/absolute");
  });

  it("classifies route kinds", () => {
    expect(analyzePath("/users/:id").routeKind).toBe("dynamic");
    expect(analyzePath("/files/*").routeKind).toBe("catch-all");
    expect(analyzePath("/optional/:id?").routeKind).toBe("optional-catch-all");
    expect(analyzePath("/users").routeKind).toBe("static");
  });

  it("computes priorities by specificity", () => {
    expect(computePriority("static", 0, false, true)).toBe(1000);
    expect(computePriority("static", 1, true, false)).toBe(901);
    expect(computePriority("static", 1, false, false)).toBe(601);
    expect(computePriority("catch-all", 1, false, false)).toBe(101);
  });
});

describe("collectSourceFiles", () => {
  it("walks directories and applies ignore rules", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-sdk-walk-"));
    const write = (relative: string, content: string): void => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    write("src/App.tsx", "export const a = 1;");
    write("src/lib/util.ts", "export const b = 2;");
    write("src/styles.css", ".root { color: red; }");
    write("node_modules/fake/index.tsx", "export const x = 1;");
    write("dist/generated.tsx", "export const y = 1;");
    write("build/bundle.ts", "export const z = 1;");
    write(".next/server/route.ts", "export const w = 1;");
    write(".vite/deps/chunk.js", "export const v = 1;");
    write(".git/hooks/hook.ts", "export const u = 1;");
    write(".nexiq/cache/c.ts", "export const t = 1;");

    const files = collectSourceFiles(root)
      .map((file) => path.relative(root, file).split(path.sep).join("/"))
      .sort();
    expect(files).toEqual(["src/App.tsx", "src/lib/util.ts"]);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("ignores common build-output directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-sdk-outdirs-"));
    const write = (relative: string, content: string): void => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    write("src/app.tsx", "export const a = 1;");
    write("out-build/bundle/app.tsx", "export const b = 1;");
    write("out/main.js", "export const c = 1;");
    write(".output/server/index.mjs.ts", "export const d = 1;");

    const files = collectSourceFiles(root)
      .map((file) => path.relative(root, file).split(path.sep).join("/"))
      .sort();
    expect(files).toEqual(["src/app.tsx"]);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("accepts a single source file and returns empty for others or missing roots", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-sdk-walk2-"));
    fs.writeFileSync(path.join(root, "a.tsx"), "export const a = 1;");
    fs.writeFileSync(path.join(root, "readme.md"), "# hi");

    expect(collectSourceFiles(path.join(root, "a.tsx"))).toEqual([
      path.join(root, "a.tsx"),
    ]);
    expect(collectSourceFiles(path.join(root, "readme.md"))).toEqual([]);
    expect(collectSourceFiles(path.join(root, "missing"))).toEqual([]);

    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("toProjectPath", () => {
  it("converts inside-root paths to project-relative form and keeps outside paths", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-sdk-pp-"));
    expect(toProjectPath(root, path.join(root, "src", "App.tsx"))).toBe(
      "/src/App.tsx",
    );
    expect(toProjectPath(root, "/elsewhere/file.tsx")).toBe(
      "/elsewhere/file.tsx",
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("listTables and id resolution helpers", () => {
  const seedAnalyserTables = (db: DatabaseType): void => {
    db.exec(`
      CREATE TABLE files (
        id INTEGER PRIMARY KEY,
        path TEXT UNIQUE NOT NULL
      );
      CREATE TABLE scopes (
        id TEXT PRIMARY KEY,
        file_id INTEGER NOT NULL,
        parent_id TEXT,
        kind TEXT NOT NULL,
        entity_id TEXT,
        data_json TEXT
      );
      CREATE TABLE entities (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT,
        type TEXT,
        line INTEGER,
        "column" INTEGER,
        end_line INTEGER,
        end_column INTEGER,
        declaration_kind TEXT,
        data_json TEXT
      );
      CREATE TABLE symbols (
        id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT,
        is_alias BOOLEAN DEFAULT 0,
        has_default BOOLEAN DEFAULT 0,
        data_json TEXT
      );
      CREATE TABLE exports (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        symbol_id TEXT,
        entity_id TEXT,
        name TEXT,
        is_default BOOLEAN DEFAULT 0
      );
    `);
    db.prepare("INSERT INTO files (id, path) VALUES (?, ?)").run(
      1,
      "/src/App.tsx",
    );
    db.prepare("INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')").run(
      "scope:App",
      1,
    );
    db.prepare(
      `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
       VALUES (?, ?, 'component', ?, 'function', ?, 0, ?)`,
    ).run("entity:Home", "scope:App", "Home", 1, 20);
    db.prepare(
      "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
    ).run("symbol:Home", "entity:Home", "scope:App", "Home");
    db.prepare(
      "INSERT INTO exports (id, scope_id, symbol_id, entity_id, name) VALUES (?, ?, ?, ?, ?)",
    ).run("export:Home", "scope:App", "symbol:Home", "entity:Home", "Home");
  };

  it("lists table names", () => {
    const db = createDb();
    db.exec("CREATE TABLE alpha (id TEXT); CREATE TABLE beta (id TEXT);");
    expect(listTables(db)).toEqual(
      new Set(["alpha", "beta"]),
    );
  });

  it("resolves file rows by candidate paths", () => {
    const db = createDb();
    seedAnalyserTables(db);
    const tables = listTables(db);
    expect(findFileRow(db, tables, ["/src/missing.tsx", "/src/App.tsx"])).toEqual({
      id: 1,
      path: "/src/App.tsx",
    });
    expect(findFileRow(db, tables, ["/src/missing.tsx"])).toBeNull();
  });

  it("returns null when the files table is absent", () => {
    const db = createDb();
    expect(findFileRow(db, listTables(db), ["/src/App.tsx"])).toBeNull();
  });

  it("resolves the enclosing entity for a source position", () => {
    const db = createDb();
    seedAnalyserTables(db);
    const tables = listTables(db);
    expect(resolveEnclosingEntity(db, tables, 1, "Home", 5)).toBe("entity:Home");
    expect(resolveEnclosingEntity(db, tables, 1, "Home", 30)).toBeNull();
  });

  it("resolves component symbols preferring same-file components", () => {
    const db = createDb();
    seedAnalyserTables(db);
    const tables = listTables(db);
    expect(resolveComponentSymbol(db, tables, 1, "Home")).toBe("symbol:Home");
  });

  it("returns null for resolution helpers when tables are absent", () => {
    const db = createDb();
    const tables = listTables(db);
    expect(resolveEnclosingEntity(db, tables, 1, "Home", 1)).toBeNull();
    expect(resolveComponentSymbol(db, tables, 1, "Home")).toBeNull();
  });
});

describe("refreshRouteTables", () => {
  const route = (id: string, pathPattern: string): {
    id: string;
    framework: string;
    pathPattern: string;
    routeType: string;
    routeKind: string;
    filePath: string;
    componentSymbolId: string | null;
    parentRouteId: string | null;
    params: string | null;
    priority: number;
    data: unknown;
  } => ({
    id,
    framework: "test",
    pathPattern,
    routeType: "route",
    routeKind: "static",
    filePath: "/src/App.tsx",
    componentSymbolId: null,
    parentRouteId: null,
    params: null,
    priority: 100,
    data: { fullPath: pathPattern },
  });

  const link = (
    id: string,
    pathPattern: string | null,
  ): {
    id: string;
    fromEntityId: string | null;
    pathPattern: string | null;
    linkType: string;
    line: number | null;
    column: number | null;
    filePath: string;
  } => ({
    id,
    fromEntityId: "entity:Home",
    pathPattern,
    linkType: "Link",
    line: 1,
    column: 2,
    filePath: "/src/App.tsx",
  });

  const readRoutes = (db: DatabaseType): RouteRow[] =>
    db.prepare("SELECT * FROM routes ORDER BY id").all() as RouteRow[];

  const readLinks = (
    db: DatabaseType,
  ): Array<{
    id: string;
    from_entity_id: string | null;
    to_route_id: string | null;
    path_pattern: string | null;
  }> =>
    db
      .prepare(
        "SELECT id, from_entity_id, to_route_id, path_pattern FROM route_links ORDER BY id",
      )
      .all() as Array<{
      id: string;
      from_entity_id: string | null;
      to_route_id: string | null;
      path_pattern: string | null;
    }>;

  it("persists rows and resolves link targets by exact and normalized pattern", () => {
    const db = createDb();
    initRouteTables(db);
    refreshRouteTables(
      db,
      [route("r1", "/users"), route("r2", "/users/:id")],
      [
        link("l1", "/users"),
        link("l2", "/users//:id/"),
        link("l3", "../back"),
        link("l4", null),
      ],
    );

    const routes = readRoutes(db);
    expect(routes.map((row) => row.id)).toEqual(["r1", "r2"]);
    expect(routes[0]).toMatchObject({
      framework: "test",
      path_pattern: "/users",
      priority: 100,
      data_json: JSON.stringify({ fullPath: "/users" }),
    });

    const links = readLinks(db);
    expect(links.map((row) => row.id)).toEqual(["l1", "l2", "l3", "l4"]);
    expect(links.find((row) => row.id === "l1")?.to_route_id).toBe("r1");
    expect(links.find((row) => row.id === "l2")?.to_route_id).toBe("r2");
    expect(links.find((row) => row.id === "l3")?.to_route_id).toBeNull();
    expect(links.find((row) => row.id === "l4")?.to_route_id).toBeNull();
  });

  it("is idempotent and replaces previous rows", () => {
    const db = createDb();
    initRouteTables(db);
    refreshRouteTables(db, [route("r1", "/users")], [link("l1", "/users")]);
    const first = readRoutes(db);

    db.prepare(
      "INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority) VALUES ('stale', 'test', '/stale', 'route', 'static', 0)",
    ).run();
    db.prepare(
      "INSERT INTO route_links (id, link_type) VALUES ('stale-link', 'Link')",
    ).run();

    refreshRouteTables(db, [route("r1", "/users")], [link("l1", "/users")]);
    expect(readRoutes(db)).toEqual(first);
    expect(
      readRoutes(db).every((row) => row.path_pattern !== "/stale"),
    ).toBe(true);
    expect(
      readLinks(db).every((row) => row.id !== "stale-link"),
    ).toBe(true);
  });

  it("respects the framework and link id prefix scopes", () => {
    const db = createDb();
    initRouteTables(db);
    refreshRouteTables(
      db,
      [route("other:1", "/keep")],
      [link("other:link:1", "/keep")],
    );
    db.prepare(
      "UPDATE routes SET framework = 'other-framework' WHERE id = 'other:1'",
    ).run();
    db.prepare(
      "UPDATE route_links SET id = 'other-link:1' WHERE id = 'other:link:1'",
    ).run();

    refreshRouteTables(
      db,
      [route("r1", "/users")],
      [link("l1", "/users")],
      { routeFramework: "test", routeLinkIdPrefix: "l" },
    );

    expect(
      readRoutes(db).map((row) => row.id).sort(),
    ).toEqual(["other:1", "r1"]);
    expect(
      readLinks(db).map((row) => row.id).sort(),
    ).toEqual(["l1", "other-link:1"]);
  });

  it("deletes all pre-existing rows when no scope options are given", () => {
    const db = createDb();
    initRouteTables(db);
    db.prepare(
      "INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority) VALUES ('any', 'any', '/any', 'route', 'static', 0)",
    ).run();
    db.prepare(
      "INSERT INTO route_links (id, link_type) VALUES ('any-link', 'Link')",
    ).run();

    refreshRouteTables(db, [route("r1", "/users")], []);

    expect(readRoutes(db).map((row) => row.id)).toEqual(["r1"]);
    expect(readLinks(db)).toEqual([]);
  });

  it("resolves TanStack `$param` link targets against `:param` route patterns", () => {
    const db = createDb();
    initRouteTables(db);
    refreshRouteTables(
      db,
      [route("r1", "/branch/:branchId/salon-desk")],
      [
        link("l1", "/branch/$branchId/salon-desk"),
        link("l2", "/branch/$branchId"),
        link("l3", "/static/$literal"),
      ],
    );

    const byId = new Map(readLinks(db).map((row) => [row.id, row]));
    expect(byId.get("l1")?.to_route_id).toBe("r1");
    expect(byId.get("l2")?.to_route_id).toBeNull();
    expect(byId.get("l3")?.to_route_id).toBeNull();
  });
});

describe("enclosingEntityName", () => {
  it("names anonymous functions assigned to class property fields", () => {
    const source = `class SecurityTab {
      createSignInSection = () => {
        return 1;
      };
    }`;
    const file = parseSource(source);
    expect(file).not.toBeNull();
    let chain: t.Node[] = [];
    walkAst(file as unknown as t.Node, [], (node, ancestors) => {
      if (t.isNumericLiteral(node)) {
        chain = [...ancestors];
      }
    });
    expect(chain.length).toBeGreaterThan(0);
    expect(enclosingEntityName(chain)).toBe("createSignInSection");
  });
});

describe("createGetRoutesTool", () => {
  const routeRow: RouteRow = {
    id: "rr:/src/App.tsx#0",
    framework: "react-router",
    path_pattern: "/",
    route_type: "route",
    route_kind: "static",
    file_path: "/proj/src/App.tsx",
    component_symbol_id: "abc123",
    parent_route_id: null,
    params: null,
    priority: 0,
    data_json: null,
  };

  function makeArgs(
    overrides: Partial<MCPToolHandlerArgs> = {},
  ): MCPToolHandlerArgs {
    return {
      projectPath: "/proj",
      projectManager: {
        getDatabaseData: vi.fn(async (): Promise<DatabaseData> =>
          Promise.resolve({
            files: [],
            entities: [],
            scopes: [],
            symbols: [],
            renders: [],
            exports: [],
            relations: [],
            routes: [routeRow],
            route_links: [],
          }),
        ),
      },
      ...overrides,
    };
  }

  it("builds a get_routes tool with the given description", () => {
    const tool = createGetRoutesTool("test description");
    expect(tool.name).toBe("get_routes");
    expect(tool.description).toBe("test description");
    expect(tool.inputSchema.required).toEqual(["projectPath"]);
  });

  it("returns routes and route_links from the project database", async () => {
    const tool = createGetRoutesTool("d");
    const result = (await tool.handler(makeArgs())) as {
      routes: RouteRow[];
      route_links: unknown[];
      total: number;
      link_total: number;
    };
    expect(result.routes).toEqual([routeRow]);
    expect(result.route_links).toEqual([]);
    expect(result.total).toBe(1);
    expect(result.link_total).toBe(0);
  });

  it("passes subProject through to getDatabaseData", async () => {
    const tool = createGetRoutesTool("d");
    const getDatabaseData = vi.fn(async (): Promise<DatabaseData> => ({}));
    await tool.handler(
      makeArgs({ projectManager: { getDatabaseData }, subProject: "pkg-a" }),
    );
    expect(getDatabaseData).toHaveBeenCalledWith("/proj", "pkg-a");
  });

  it("passes undefined subProject when omitted", async () => {
    const tool = createGetRoutesTool("d");
    const getDatabaseData = vi.fn(async (): Promise<DatabaseData> => ({}));
    await tool.handler(makeArgs({ projectManager: { getDatabaseData } }));
    expect(getDatabaseData).toHaveBeenCalledWith("/proj", undefined);
  });

  it("defaults missing routes/route_links arrays to empty", async () => {
    const tool = createGetRoutesTool("d");
    const emptyData = {
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
    } as DatabaseData;
    const result = (await tool.handler(
      makeArgs({ projectManager: { getDatabaseData: vi.fn(async () => emptyData) } }),
    )) as { routes: unknown[]; route_links: unknown[]; total: number };
    expect(result.routes).toEqual([]);
    expect(result.route_links).toEqual([]);
    expect(result.total).toBe(0);
  });

  it("throws without a projectPath", async () => {
    await expect(
      createGetRoutesTool("d").handler({ projectManager: {} }),
    ).rejects.toThrow("projectPath is required");
  });

  it("throws with a non-string projectPath", async () => {
    await expect(
      createGetRoutesTool("d").handler(makeArgs({ projectPath: 42 })),
    ).rejects.toThrow("projectPath is required");
  });

  it("throws when the server did not inject a projectManager", async () => {
    await expect(
      createGetRoutesTool("d").handler({ projectPath: "/proj" }),
    ).rejects.toThrow("projectManager missing");
  });

  it("throws when projectManager has no getDatabaseData", async () => {
    await expect(
      createGetRoutesTool("d").handler(makeArgs({ projectManager: {} })),
    ).rejects.toThrow("projectManager missing");
  });

  it("propagates database read errors", async () => {
    await expect(
      createGetRoutesTool("d").handler(
        makeArgs({
          projectManager: {
            getDatabaseData: vi.fn(async () => {
              throw new Error("project not open");
            }),
          },
        }),
      ),
    ).rejects.toThrow("project not open");
  });
});

describe("findFileRow candidate priority (#302)", () => {
  it("returns the row for the first candidate that exists", () => {
    const db = createDb();
    db.exec("CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT)");
    db.prepare("INSERT INTO files (id, path) VALUES (?, ?)").run(1, "/b.ts");
    db.prepare("INSERT INTO files (id, path) VALUES (?, ?)").run(2, "/a.ts");
    const tables = new Set(["files"]);
    expect(findFileRow(db, tables, ["/b.ts", "/a.ts"])).toEqual({
      id: 1,
      path: "/b.ts",
    });
    expect(findFileRow(db, tables, ["/a.ts", "/b.ts"])).toEqual({
      id: 2,
      path: "/a.ts",
    });
    expect(findFileRow(db, tables, ["/missing.ts"])).toBeNull();
  });
});

describe("getVitePluginOptions merging (#302)", () => {
  it("merges string props across matching plugin calls, later winning", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-vite-opts-"));
    try {
      fs.writeFileSync(
        path.join(dir, "vite.config.ts"),
        [
          'import { tanstackRouter } from "@tanstack/router-plugin/vite";',
          'import { defineConfig } from "vite";',
          "export default defineConfig({ plugins: [",
          '  tanstackRouter({ routesDirectory: "./src/routes", target: "react" }),',
          '  tanstackRouter({ target: "vue" }),',
          "]});",
        ].join("\n"),
      );
      expect(getVitePluginOptions(dir, ["tanstackRouter"])).toEqual({
        routesDirectory: "./src/routes",
        target: "vue",
      });
      expect(getVitePluginOptions(dir, ["someOtherPlugin"])).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
