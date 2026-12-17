import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import type { RouteScanContext } from "@nexiq/extension-sdk";
import { collectSourceFiles, toProjectPath } from "@nexiq/extension-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reactRouterExtension } from "../src/index.js";
import { ReactRouterScanner } from "../src/scanner.js";

const APP_SOURCE = `import { Link, Navigate, Route, Routes } from "react-router-dom";

export function App() {
  return (
    <Routes>
      <>
        <Route path="/frag" element={<Frag />} />
      </>
      <Route path="/" element={<Home />}>
        <Route index element={<Dashboard />} />
        <Route path="users" element={<Users />}>
          <Route path=":id" element={<UserDetail />} />
        </Route>
        <Route path="files/*" element={<Files />} />
        <Route path="optional/:id?" element={<Optional />} />
      </Route>
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

export function Home() {
  return (
    <>
      <Link to="/users">Users</Link>
      <Navigate to={{ pathname: "/users" }} />
    </>
  );
}
`;

const ROUTER_SOURCE = `import { createHashRouter, useNavigate } from "react-router-dom";

const routes = [
  {
    path: "/",
    element: <Layout />,
    children: [
      { index: true, element: <IndexPage /> },
      { path: "settings", element: <Settings /> },
    ],
  },
];

export const router = createHashRouter(routes);

export function Settings() {
  const navigate = useNavigate();
  navigate("/settings");
  return null;
}
`;

const PLAIN_SOURCE = `import { Link } from "react-router-dom";

export function Plain() {
  navigate("../back");
  return <Link to="../relative">rel</Link>;
}
`;

const DEEP_SOURCE = `import { useRoutes } from "react-router-dom";

export function Deep() {
  return useRoutes([
    { path: "/deep", element: <DeepPage /> },
  ]);
}
`;

const DOTTED_SOURCE = `import React from "react";
import { Route, Routes } from "react-router-dom";

export function Dotted() {
  return (
    <Routes>
      <React.Fragment>
        <Route path="/dotted" element={<DottedPage />} />
      </React.Fragment>
    </Routes>
  );
}
`;

const BROKEN_SOURCE = `export function Broken( {
`;

const MIXED_SOURCE = `import { useNavigate } from "react-router-dom";

export function MixedA() {
  const navigate = useNavigate();
  navigate("/mixed-a");
  return null;
}

export function MixedB() {
  navigate("/mixed-b");
  return null;
}
`;

const SOURCES: Record<string, string> = {
  "src/App.tsx": APP_SOURCE,
  "src/router.tsx": ROUTER_SOURCE,
  "src/plain.tsx": PLAIN_SOURCE,
  "src/deep.tsx": DEEP_SOURCE,
  "src/dotted.tsx": DOTTED_SOURCE,
  "src/broken.tsx": BROKEN_SOURCE,
  "src/mixed.tsx": MIXED_SOURCE,
  "src/styles.css": ".root { color: red; }",
  "node_modules/fake/index.tsx": "export const x = 1;",
  "dist/generated.tsx": "export const y = 1;",
};

function lineOf(source: string, needle: string): number {
  return source.slice(0, source.indexOf(needle)).split("\n").length;
}

function writeProject(root: string): void {
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "router-fixture",
        private: true,
        dependencies: {
          react: "^19.0.0",
          "react-dom": "^19.0.0",
          "react-router-dom": "^7.0.0",
        },
      },
      null,
      2,
    ),
  );
  for (const [relative, content] of Object.entries(SOURCES)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

function seedAnalyserTables(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE files (
      id INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      package_id TEXT,
      hash TEXT NOT NULL DEFAULT '',
      fingerprint TEXT NOT NULL DEFAULT '',
      default_export TEXT,
      star_exports_json TEXT,
      entry_point TEXT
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

  const files: Array<[number, string]> = [
    [1, "/src/App.tsx"],
    [2, "/src/router.tsx"],
    [3, "/src/plain.tsx"],
    [4, "/src/Users.tsx"],
  ];
  const insertFile = db.prepare("INSERT INTO files (id, path) VALUES (?, ?)");
  for (const [id, filePath] of files) {
    insertFile.run(id, filePath);
  }

  const insertScope = db.prepare(
    "INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')",
  );
  insertScope.run("scope:App", 1);
  insertScope.run("scope:Home", 1);
  insertScope.run("scope:Settings", 2);
  insertScope.run("scope:Plain", 3);
  insertScope.run("scope:Users", 4);

  const appStart = lineOf(APP_SOURCE, "export function App");
  const homeStart = lineOf(APP_SOURCE, "export function Home");
  const settingsStart = lineOf(ROUTER_SOURCE, "export function Settings");
  const plainStart = lineOf(PLAIN_SOURCE, "export function Plain");

  const insertEntity = db.prepare(
    `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
     VALUES (?, ?, ?, ?, 'function', ?, 0, ?)`,
  );
  insertEntity.run("entity:App", "scope:App", "component", "App", appStart, appStart + 20);
  insertEntity.run("entity:Home", "scope:Home", "component", "Home", homeStart, homeStart + 10);
  insertEntity.run(
    "entity:Settings",
    "scope:Settings",
    "component",
    "Settings",
    settingsStart,
    settingsStart + 10,
  );
  insertEntity.run(
    "entity:Plain",
    "scope:Plain",
    "component",
    "Plain",
    plainStart,
    plainStart + 10,
  );
  insertEntity.run("entity:Users", "scope:Users", "component", "Users", 1, 10);

  const insertSymbol = db.prepare(
    "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
  );
  insertSymbol.run("symbol:Home", "entity:Home", "scope:Home", "Home");
  insertSymbol.run("symbol:Settings", "entity:Settings", "scope:Settings", "Settings");
  insertSymbol.run("symbol:Users", "entity:Users", "scope:Users", "Users");

  db.prepare(
    "INSERT INTO exports (id, scope_id, symbol_id, entity_id, name) VALUES (?, ?, ?, ?, ?)",
  ).run("export:Users", "scope:Users", "symbol:Users", "entity:Users", "Users");
}

interface RouteRecord {
  id: string;
  framework: string;
  path_pattern: string;
  route_type: string;
  route_kind: string;
  file_path: string | null;
  component_symbol_id: string | null;
  parent_route_id: string | null;
  params: string | null;
  priority: number;
  data_json: string | null;
}

interface LinkRecord {
  id: string;
  from_entity_id: string | null;
  to_route_id: string | null;
  path_pattern: string | null;
  link_type: string;
  line: number | null;
  column: number | null;
  file_path: string | null;
}

function readRoutes(db: DatabaseType): RouteRecord[] {
  return db
    .prepare("SELECT * FROM routes ORDER BY id")
    .all() as RouteRecord[];
}

function readLinks(db: DatabaseType): LinkRecord[] {
  return db
    .prepare("SELECT * FROM route_links ORDER BY id")
    .all() as LinkRecord[];
}

function context(db: DatabaseType, projectRoot: string): RouteScanContext {
  return { db, projectRoot };
}

describe("reactRouterExtension", () => {
  it("exports exactly one route scanner extension", () => {
    expect(reactRouterExtension.id).toBe("react-router-extension");
    const scanner = reactRouterExtension.routeScanner;
    expect(Array.isArray(scanner)).toBe(false);
    if (Array.isArray(scanner) || !scanner) {
      throw new Error("expected a scanner");
    }
    expect(scanner.id).toBe("react-router");
    expect(scanner.framework).toBe("react-router");
  });
});

describe("ReactRouterScanner", () => {
  let projectRoot: string;

  beforeAll(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-router-"));
    writeProject(projectRoot);
  });

  afterAll(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("detects react-router from package.json", () => {
    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    expect(scanner.supported(context(db, projectRoot))).toBe(true);
    db.close();
  });

  it("rejects projects without react-router and accepts projects without a manifest", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-plain-"));
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { react: "^19.0.0" } }),
    );
    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    expect(scanner.supported(context(db, dir))).toBe(false);
    expect(scanner.supported(context(db, path.join(dir, "missing")))).toBe(true);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates route tables on an empty project without throwing", () => {
    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    expect(() =>
      scanner.scan(context(db, path.join(projectRoot, "does-not-exist"))),
    ).not.toThrow();

    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(tables).toContain("routes");
    expect(tables).toContain("route_links");
    expect(readRoutes(db)).toHaveLength(0);
    expect(readLinks(db)).toHaveLength(0);
    db.close();
  });

  it("scans declarative and data-router routes with nesting and kinds", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new ReactRouterScanner();
    scanner.scan(context(db, projectRoot));

    const routes = readRoutes(db);
    const byPath = (pattern: string): RouteRecord[] =>
      routes.filter((route) => route.path_pattern === pattern);

    expect(routes.length).toBeGreaterThan(0);

    const root = byPath("/").find((route) => route.route_type === "root");
    expect(root).toBeDefined();
    expect(root?.framework).toBe("react-router");
    expect(root?.route_kind).toBe("static");
    expect(root?.priority).toBe(1000);
    expect(root?.file_path).toBe("/src/App.tsx");
    expect(root?.component_symbol_id).toBe("symbol:Home");

    const indexRoutes = byPath("/").filter(
      (route) => route.route_type === "route",
    );
    expect(indexRoutes.length).toBeGreaterThanOrEqual(2);
    expect(indexRoutes.every((route) => route.priority >= 900)).toBe(true);

    const users = byPath("/users")[0];
    expect(users?.route_kind).toBe("static");
    expect(users?.component_symbol_id).toBe("symbol:Users");

    const userDetail = byPath("/users/:id")[0];
    expect(userDetail?.route_kind).toBe("dynamic");
    expect(userDetail?.params).toBe(JSON.stringify(["id"]));
    expect(userDetail?.parent_route_id).toBe(users?.id);

    const files = byPath("/files/*")[0];
    expect(files?.route_kind).toBe("catch-all");
    expect(files?.params).toBe(JSON.stringify(["*"]));

    const optional = byPath("/optional/:id?")[0];
    expect(optional?.route_kind).toBe("optional-catch-all");
    expect(optional?.params).toBe(JSON.stringify(["id"]));

    const splat = byPath("/*")[0];
    expect(splat?.route_kind).toBe("catch-all");

    const settings = byPath("/settings")[0];
    expect(settings?.route_kind).toBe("static");
    expect(settings?.component_symbol_id).toBe("symbol:Settings");
    expect(settings?.parent_route_id).toBe(byPath("/").find((r) => r.component_symbol_id === null && r.file_path === "/src/router.tsx")?.id);

    expect(byPath("/deep")[0]?.file_path).toBe("/src/deep.tsx");
    expect(byPath("/dotted")[0]?.file_path).toBe("/src/dotted.tsx");
    expect(byPath("/frag")[0]?.file_path).toBe("/src/App.tsx");

    const data = JSON.parse(byPath("/users/:id")[0]?.data_json ?? "{}") as {
      fullPath?: string;
      segmentNames?: string[];
      dynamicParams?: string[];
      hasParams?: boolean;
    };
    expect(data).toEqual({
      fullPath: "/users/:id",
      segmentNames: ["users"],
      dynamicParams: ["id"],
      hasParams: true,
    });

    db.close();
  });

  it("scans framework-mode routes.ts declarations", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-framework-"));
    try {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          dependencies: { "react-router-dom": "^7.0.0" },
        }),
      );
      const write = (relative: string, content: string): void => {
        const file = path.join(dir, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      };
      write(
        "app/routes.ts",
        `import type { RouteConfig } from "@react-router/dev/routes";
import { index, layout, prefix, route } from "@react-router/dev/routes";

export default [
  layout("routes/auth/layout.tsx", [
    route("/login", "routes/auth/login.tsx"),
    route("/signup", "routes/auth/signup.tsx"),
  ]),
  index("routes/home.tsx"),
  prefix("concerts", [
    index("routes/concerts/index.tsx"),
    route(":citySlug", "routes/concerts/city.tsx"),
  ]),
  route("dashboard", "routes/dashboard.tsx", [
    index("routes/dashboard/index.tsx"),
    route("settings", "routes/dashboard/settings.tsx"),
  ]),
] satisfies RouteConfig;
`,
      );
      for (const relative of [
        "routes/auth/layout.tsx",
        "routes/auth/login.tsx",
        "routes/auth/signup.tsx",
        "routes/home.tsx",
        "routes/concerts/index.tsx",
        "routes/concerts/city.tsx",
        "routes/dashboard.tsx",
        "routes/dashboard/index.tsx",
        "routes/dashboard/settings.tsx",
      ]) {
        write(`app/${relative}`, "export default function Page() { return null; }\n");
      }

      const db = new Database(":memory:");
      seedAnalyserTables(db);
      new ReactRouterScanner().scan(context(db, dir));
      const routes = readRoutes(db).filter((route) =>
        route.id.startsWith("rrf:"),
      );
      const byPath = (pattern: string): RouteRecord[] =>
        routes.filter((route) => route.path_pattern === pattern);
      const byFile = (pattern: string): RouteRecord | undefined =>
        routes.find((route) => route.file_path === pattern);

      const authLayout = byFile("/app/routes/auth/layout.tsx");
      expect(authLayout?.path_pattern).toBe("/");
      expect(authLayout?.parent_route_id).toBeNull();

      const login = byFile("/app/routes/auth/login.tsx");
      expect(login?.path_pattern).toBe("/login");
      expect(login?.parent_route_id).toBe(authLayout?.id);

      expect(byFile("/app/routes/auth/signup.tsx")?.path_pattern).toBe(
        "/signup",
      );
      expect(byFile("/app/routes/home.tsx")?.path_pattern).toBe("/");

      expect(byPath("/concerts")).toHaveLength(1);
      expect(
        byFile("/app/routes/concerts/index.tsx")?.path_pattern,
      ).toBe("/concerts");
      const city = byFile("/app/routes/concerts/city.tsx");
      expect(city?.path_pattern).toBe("/concerts/:citySlug");
      expect(city?.route_kind).toBe("dynamic");
      expect(city?.params).toBe(JSON.stringify(["citySlug"]));

      const dashboard = byFile("/app/routes/dashboard.tsx");
      expect(dashboard?.path_pattern).toBe("/dashboard");
      const dashboardIndex = byFile("/app/routes/dashboard/index.tsx");
      expect(dashboardIndex?.path_pattern).toBe("/dashboard");
      expect(dashboardIndex?.parent_route_id).toBe(dashboard?.id);
      expect(
        byFile("/app/routes/dashboard/settings.tsx")?.parent_route_id,
      ).toBe(dashboard?.id);

      // A configured `appDirectory` relocates the routes.ts lookup.
      write(
        "react-router.config.ts",
        `import type { Config } from "@react-router/dev/config";

export default {
  appDirectory: "web",
  ssr: true,
} satisfies Config;
`,
      );
      write(
        "web/routes.ts",
        `import { route } from "@react-router/dev/routes";

export default [route("/custom", "routes/custom.tsx")];
`,
      );
      write("web/routes/custom.tsx", "export default function Page() { return null; }\n");
      new ReactRouterScanner().scan(context(db, dir));
      const custom = readRoutes(db).find(
        (route) => route.id.startsWith("rrf:") && route.path_pattern === "/custom",
      );
      expect(custom?.file_path).toBe("/web/routes/custom.tsx");
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads framework children past an options object, skips dynamic paths, resolves default-export symbols (#293)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-framework2-"));
    try {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ dependencies: { "react-router-dom": "^7.0.0" } }),
      );
      const write = (relative: string, content: string): void => {
        const file = path.join(dir, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      };
      write(
        "app/routes.ts",
        [
          'import { index, layout, route } from "@react-router/dev/routes";',
          "export default [",
          '  layout("routes/auth/layout.tsx", [route("/login", "routes/auth/login.tsx")]),',
          '  route("dashboard", "routes/dashboard.tsx", { id: "dash" }, [',
          '    index("routes/dashboard/index.tsx"),',
          '    route("settings", "routes/dashboard/settings.tsx"),',
          "  ]),",
          '  route(somePath, "routes/dynamic.tsx"),',
          '  index("routes/home.tsx"),',
          "] satisfies RouteConfig;",
        ].join("\n"),
      );
      for (const relative of [
        "routes/auth/layout.tsx",
        "routes/auth/login.tsx",
        "routes/dashboard.tsx",
        "routes/dashboard/index.tsx",
        "routes/dashboard/settings.tsx",
        "routes/dynamic.tsx",
        "routes/home.tsx",
      ]) {
        write(`app/${relative}`, "export default function Page() { return null; }\n");
      }

      const db = new Database(":memory:");
      seedAnalyserTables(db);
      db.prepare("INSERT INTO files (id, path) VALUES (901, '/app/routes/home.tsx')").run();
      db.prepare("INSERT INTO scopes (id, file_id, kind) VALUES ('scope:Page', 901, 'module')").run();
      db.prepare(
        `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
         VALUES ('entity:Page', 'scope:Page', 'component', 'Page', 'function', 1, 0, 1)`,
      ).run();
      db.prepare(
        "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('symbol:Page', 'entity:Page', 'scope:Page', 'Page')",
      ).run();

      new ReactRouterScanner().scan(context(db, dir));
      const routes = readRoutes(db).filter((route) => route.id.startsWith("rrf:"));
      const byFile = (pattern: string): RouteRecord | undefined =>
        routes.find((route) => route.file_path === pattern);

      expect(byFile("/app/routes/auth/layout.tsx")?.route_type).toBe("layout");
      expect(byFile("/app/routes/dashboard/index.tsx")?.path_pattern).toBe("/dashboard");
      expect(byFile("/app/routes/dashboard/settings.tsx")?.path_pattern).toBe("/dashboard/settings");
      expect(byFile("/app/routes/dynamic.tsx")).toBeUndefined();
      expect(byFile("/app/routes/home.tsx")?.component_symbol_id).toBe("symbol:Page");
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not invent a duplicate row for a dynamic data-router parent (#294)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-datarouter-"));
    try {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ dependencies: { "react-router-dom": "^7.0.0" } }),
      );
      const file = path.join(dir, "src", "router.tsx");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        [
          'import { createBrowserRouter } from "react-router-dom";',
          "export const router = createBrowserRouter([",
          "  {",
          "    path: someVar,",
          "    children: [",
          '      { path: "child", element: <div /> },',
          '      { path: "other", element: <div /> },',
          "    ],",
          "  },",
          "]);",
        ].join("\n"),
      );
      const db = new Database(":memory:");
      seedAnalyserTables(db);
      new ReactRouterScanner().scan(context(db, dir));
      const paths = readRoutes(db).map((route) => route.path_pattern);
      expect(paths).toContain("/child");
      expect(paths).toContain("/other");
      expect(paths.filter((pattern) => pattern === "/")).toHaveLength(0);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records links with types, route targets and enclosing entities", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new ReactRouterScanner();
    scanner.scan(context(db, projectRoot));

    const links = readLinks(db);
    const link = links.find(
      (row) => row.link_type === "Link" && row.path_pattern === "/users",
    );
    expect(link).toBeDefined();
    expect(link?.from_entity_id).toBe("entity:Home");
    expect(link?.file_path).toBe("/src/App.tsx");
    expect(link?.to_route_id).toBe(
      readRoutes(db).find((route) => route.path_pattern === "/users")?.id,
    );

    const redirect = links.find((row) => row.link_type === "redirect");
    expect(redirect?.path_pattern).toBe("/users");
    expect(redirect?.to_route_id).toBe(link?.to_route_id);

    const useNavigate = links.find(
      (row) => row.link_type === "useNavigate" && row.path_pattern === "/settings",
    );
    expect(useNavigate?.path_pattern).toBe("/settings");
    expect(useNavigate?.from_entity_id).toBe("entity:Settings");
    expect(useNavigate?.to_route_id).toBe(
      readRoutes(db).find((route) => route.path_pattern === "/settings")?.id,
    );

    const plain = links.find(
      (row) => row.link_type === "navigate" && row.path_pattern === "../back",
    );
    expect(plain?.path_pattern).toBe("../back");
    expect(plain?.from_entity_id).toBe("entity:Plain");
    expect(plain?.to_route_id).toBeNull();

    const relative = links.find((row) => row.path_pattern === "../relative");
    expect(relative?.link_type).toBe("Link");
    expect(relative?.to_route_id).toBeNull();

    const mixed = links
      .filter((row) => row.file_path === "/src/mixed.tsx")
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    expect(mixed.map((row) => row.link_type)).toEqual([
      "useNavigate",
      "navigate",
    ]);
    expect(mixed.map((row) => row.path_pattern)).toEqual([
      "/mixed-a",
      "/mixed-b",
    ]);

    expect(links.every((row) => row.line !== null && row.column !== null)).toBe(
      true,
    );

    db.close();
  });

  it("is idempotent and refreshes stale rows", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new ReactRouterScanner();
    scanner.scan(context(db, projectRoot));
    const firstRoutes = readRoutes(db);
    const firstLinks = readLinks(db);

    db.prepare(
      "INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority) VALUES ('rr:stale#0', 'react-router', '/stale', 'route', 'static', 0)",
    ).run();
    db.prepare(
      "INSERT INTO route_links (id, link_type) VALUES ('rrl:stale#0', 'Link')",
    ).run();

    scanner.scan(context(db, projectRoot));
    const secondRoutes = readRoutes(db);
    const secondLinks = readLinks(db);

    expect(secondRoutes).toHaveLength(firstRoutes.length);
    expect(secondLinks).toHaveLength(firstLinks.length);
    expect(secondRoutes.some((route) => route.path_pattern === "/stale")).toBe(
      false,
    );
    expect(secondLinks.some((row) => row.id === "rrl:stale#0")).toBe(false);
    expect(new Set(secondRoutes.map((route) => route.id)).size).toBe(
      secondRoutes.length,
    );

    db.close();
  });

  it("ignores non-source files and ignored directories", () => {
    const files = collectSourceFiles(projectRoot).map((file) =>
      path.relative(projectRoot, file).split(path.sep).join("/"),
    );
    expect(files).not.toContain("src/styles.css");
    expect(files).not.toContain("node_modules/fake/index.tsx");
    expect(files).not.toContain("dist/generated.tsx");
    expect(files).toContain("src/App.tsx");
    expect(toProjectPath(projectRoot, path.join(projectRoot, "src/App.tsx"))).toBe(
      "/src/App.tsx",
    );
  });
});

describe("ReactRouterScanner v5 nested and standalone routes (#284)", () => {
  let projectRoot: string;

  beforeAll(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-router-v5-"));
    fs.writeFileSync(
      path.join(projectRoot, "package.json"),
      JSON.stringify({
        name: "v5-fixture",
        private: true,
        dependencies: { "react-router-dom": "^5.3.0" },
      }),
    );
    fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, "src/app.tsx"),
      [
        'import { Route, Router } from "react-router-dom";',
        "",
        "export function App() {",
        "  return (",
        "    <Router>",
        "      <Route path=\"/\" component={Root} />",
        "    </Router>",
        "  );",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(projectRoot, "src/center.tsx"),
      [
        'import { Route, Switch } from "react-router-dom";',
        "",
        "export function Center({ url, enabled }: { url: string; enabled: boolean }) {",
        "  return (",
        "    <Switch>",
        "      <Route path={`${url}/pl/:postid`} component={Permalink} />",
        "      {enabled ? (",
        "        <Route path=\"/:team/threads/:threadIdentifier?\" component={Threads} />",
        "      ) : null}",
        "      {enabled && <Route path=\"/:team/drafts\" component={Drafts} />}",
        "      <Guard>",
        "        <Route path=\"/:team/activity-and-insights\" component={Insights} />",
        "      </Guard>",
        "      <Route {...routeProps} component={Wrapped} />",
        "      <Route component={NotFound} />",
        "    </Switch>",
        "  );",
        "}",
      ].join("\n"),
    );
  });

  afterAll(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("extracts standalone, conditional, wrapped, and template-path v5 routes without duplicates", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    new ReactRouterScanner().scan(context(db, projectRoot));
    const paths = readRoutes(db).map((route) => route.path_pattern);
    // 5 declared paths + the pathless catch-all; the spread-path route
    // (`<Route {...props}>`) emits nothing — its path is not statically known.
    expect(paths).toHaveLength(6);
    expect(new Set(paths)).toEqual(
      new Set([
        "/",
        "/*",
        "/:param/pl/:postid",
        "/:team/threads/:threadIdentifier?",
        "/:team/drafts",
        "/:team/activity-and-insights",
      ]),
    );
    db.close();
  });
});
