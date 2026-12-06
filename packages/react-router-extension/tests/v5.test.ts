import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import type { RouteScanContext } from "@nexiq/extension-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReactRouterScanner } from "../src/scanner.js";

const SWITCH_SOURCE = `import { Link, Route, Switch } from "react-router-dom";

export function App() {
  return (
    <Switch>
      <Route exact path="/" component={Home} />
      <Route path="/settings/:section" component={Settings} />
      <Route component={NotFound} />
    </Switch>
  );
}

export function Home() {
  return <Link to="/settings">Settings</Link>;
}
`;

const FUNCTION_CHILDREN_SOURCE = `import { Route, Switch } from "react-router-dom";

export function Loader() {
  return (
    <Switch>
      <Route path="/load" children={(props) => <Loader {...props} />} />
    </Switch>
  );
}
`;

const MODERN_SOURCE = `import { Route, Routes } from "react-router-dom";

export function Modern() {
  return (
    <Routes>
      <Route path="/modern" element={<ModernPage />} />
    </Routes>
  );
}
`;

const MIXED_SOURCE = `import { Route, Switch } from "react-router-dom";

export function Mixed() {
  return (
    <Switch>
      <Route path="/mixed" component={MixedPage} />
    </Switch>
  );
}
`;

const SOURCES: Record<string, string> = {
  "src/App.tsx": SWITCH_SOURCE,
  "src/loader.tsx": FUNCTION_CHILDREN_SOURCE,
  "src/modern.tsx": MODERN_SOURCE,
  "src/mixed.tsx": MIXED_SOURCE,
};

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

  const insertFile = db.prepare("INSERT INTO files (id, path) VALUES (?, ?)");
  insertFile.run(1, "/src/App.tsx");
  db.prepare("INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')").run(
    "scope:App",
    1,
  );
  db.prepare(
    `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
     VALUES (?, ?, ?, ?, 'function', 1, 0, 40)`,
  ).run("entity:Home", "scope:App", "component", "Home");
  db.prepare(
    "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
  ).run("symbol:Home", "entity:Home", "scope:App", "Home");
  db.prepare(
    "INSERT INTO exports (id, scope_id, symbol_id, entity_id, name) VALUES (?, ?, ?, ?, ?)",
  ).run("export:Home", "scope:App", "symbol:Home", "entity:Home", "Home");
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
  to_route_id: string | null;
  path_pattern: string | null;
  link_type: string;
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

function byPath(db: DatabaseType, pattern: string): RouteRecord[] {
  return readRoutes(db).filter((route) => route.path_pattern === pattern);
}

function context(db: DatabaseType, projectRoot: string): RouteScanContext {
  return { db, projectRoot };
}

describe("ReactRouterScanner (v5)", () => {
  let projectRoot: string;

  beforeAll(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-router-v5-"));
    fs.writeFileSync(
      path.join(projectRoot, "package.json"),
      JSON.stringify({
        name: "router-v5-fixture",
        private: true,
        dependencies: {
          react: "^18.0.0",
          "react-dom": "^18.0.0",
          "react-router-dom": "^5.3.4",
        },
      }),
    );
    for (const [relative, content] of Object.entries(SOURCES)) {
      const file = path.join(projectRoot, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  });

  afterAll(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("supports v5 projects (manifest declares react-router-dom)", () => {
    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    expect(scanner.supported(context(db, projectRoot))).toBe(true);
    db.close();
  });

  it("emits one flat page route per v5 Switch child", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new ReactRouterScanner();
    scanner.scan(context(db, projectRoot));

    const appRoutes = readRoutes(db).filter(
      (route) => route.file_path === "/src/App.tsx",
    );
    expect(appRoutes.map((route) => route.path_pattern)).toEqual([
      "/",
      "/settings/:section",
      "/*",
    ]);

    const home = byPath(db, "/")[0];
    expect(home?.route_type).toBe("page");
    expect(home?.route_kind).toBe("static");
    expect(home?.parent_route_id).toBeNull();
    expect(home?.priority).toBe(600);
    expect(home?.component_symbol_id).toBe("symbol:Home");
    expect(home?.data_json).toBe(
      JSON.stringify({
        fullPath: "/",
        segmentNames: [],
        dynamicParams: [],
        hasParams: false,
      }),
    );

    const settings = byPath(db, "/settings/:section")[0];
    expect(settings?.route_type).toBe("page");
    expect(settings?.route_kind).toBe("dynamic");
    expect(settings?.parent_route_id).toBeNull();
    expect(settings?.params).toBe(JSON.stringify(["section"]));
    expect(settings?.priority).toBe(402);
    expect(settings?.component_symbol_id).toBeNull();

    const notFound = byPath(db, "/*")[0];
    expect(notFound?.route_type).toBe("page");
    expect(notFound?.route_kind).toBe("catch-all");
    expect(notFound?.parent_route_id).toBeNull();
    expect(notFound?.params).toBe(JSON.stringify(["*"]));
    expect(notFound?.priority).toBe(101);
    expect(notFound?.component_symbol_id).toBeNull();

    db.close();
  });

  it("emits pathless Routes with function children and null symbols", () => {
    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    scanner.scan(context(db, projectRoot));

    const load = byPath(db, "/load")[0];
    expect(load?.route_type).toBe("page");
    expect(load?.route_kind).toBe("static");
    expect(load?.parent_route_id).toBeNull();
    expect(load?.priority).toBe(601);
    expect(load?.component_symbol_id).toBeNull();

    db.close();
  });

  it("leaves v6 Routes and v5 Links unaffected in the same project", () => {
    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    scanner.scan(context(db, projectRoot));

    const modern = byPath(db, "/modern")[0];
    expect(modern?.route_type).toBe("route");
    expect(modern?.route_kind).toBe("static");
    expect(modern?.parent_route_id).toBeNull();

    const mixed = byPath(db, "/mixed")[0];
    expect(mixed?.route_type).toBe("page");
    expect(mixed?.file_path).toBe("/src/mixed.tsx");

    const links = readLinks(db);
    const link = links.find((row) => row.path_pattern === "/settings");
    expect(link?.link_type).toBe("Link");
    expect(link?.to_route_id).toBeNull();

    db.close();
  });
});
