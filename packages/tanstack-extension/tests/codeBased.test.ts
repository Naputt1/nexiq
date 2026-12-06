import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import type { RouteScanContext } from "@nexiq/extension-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TanstackScanner } from "../src/scanner.js";

// Mirrors the real-world shape (GEMS `src/router.tsx`): a `createRootRoute()`
// without arguments, `createRoute` calls with `getParentRoute: () => X`,
// `path` props and `component` identifiers, closed by the
// `createRouter({ routeTree })` boilerplate that must emit no row.
const ROUTER_FILE = `import {
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";

function HomePage() {
  return null;
}

function PostPage() {
  return null;
}

export const rootRoute = createRootRoute();

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: HomePage,
});

const postRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/posts/$postId",
  component: PostPage,
});

const routeTree = rootRoute.addChildren([indexRoute, postRoute]);

export default createRouter({ routeTree });
`;

// Mirrors the real-world GEMS `src/app/router.tsx` shape: the parent route
// (`rootRoute`) is imported from another file, so it must not resolve.
const APP_ROUTER_FILE = `import { createRoute } from "@tanstack/react-router";
import { rootRoute } from "@/router";
import AppLayout from "./layout";

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/app",
  component: AppLayout,
});

const storeDetailRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/store/$storeID",
  component: AppLayout,
});

appRoute.addChildren([storeDetailRoute]);
`;

const PLAIN_FILE = "export function format(value: string): string {\n  return value;\n}\n";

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

function readRoutes(db: DatabaseType): RouteRecord[] {
  return db.prepare("SELECT * FROM routes ORDER BY id").all() as RouteRecord[];
}

function writeProject(root: string, files: Record<string, string>): void {
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "tanstack-code-fixture",
        private: true,
        dependencies: {
          "@tanstack/react-router": "^1.0.0",
          react: "^19.0.0",
        },
      },
      null,
      2,
    ),
  );
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** Seed the analyser tables so `component` identifiers resolve for
 * `/src/router.tsx` like the file-based scanner tests do. */
function seedRouterTables(db: DatabaseType): void {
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

  db.prepare("INSERT INTO files (id, path) VALUES (?, ?)").run(
    1,
    "/src/router.tsx",
  );
  const insertScope = db.prepare(
    "INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')",
  );
  insertScope.run("scope:Router", 1);
  const insertEntity = db.prepare(
    `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
     VALUES (?, ?, 'component', ?, 'function', 1, 0, 20)`,
  );
  insertEntity.run("entity:Home", "scope:Router", "HomePage");
  insertEntity.run("entity:Post", "scope:Router", "PostPage");
  const insertSymbol = db.prepare(
    "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
  );
  insertSymbol.run("symbol:Home", "entity:Home", "scope:Router", "HomePage");
  insertSymbol.run("symbol:Post", "entity:Post", "scope:Router", "PostPage");
}

function context(
  db: DatabaseType,
  projectRoot: string,
  analysisPaths?: string[],
): RouteScanContext {
  return { db, projectRoot, analysisPaths };
}

describe("TanstackScanner code-based detection", () => {
  it("accepts a project with code-based route calls and no src/routes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-code-"));
    try {
      writeProject(root, { "src/router.tsx": ROUTER_FILE, "src/util.ts": PLAIN_FILE });
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a project with neither src/routes nor code-based calls", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-nocode-"));
    try {
      writeProject(root, { "src/app.ts": PLAIN_FILE });
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(false);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects code-based calls without the tanstack dependency", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-codep-"));
    try {
      writeProject(root, { "src/router.tsx": ROUTER_FILE });
      // writeProject declares the dependency; strip it again so only the
      // dependency differs from the accepted fixture.
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { react: "^19.0.0" } }),
      );
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(false);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("TanstackScanner code-based scan", () => {
  let projectRoot: string;

  beforeAll(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-codescan-"));
    writeProject(projectRoot, {
      "src/router.tsx": ROUTER_FILE,
      "src/util.ts": PLAIN_FILE,
    });
  });

  afterAll(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("emits one row per route definition with file-based conventions", () => {
    const db = new Database(":memory:");
    seedRouterTables(db);
    const scanner = new TanstackScanner();
    scanner.scan(context(db, projectRoot));

    const routes = readRoutes(db);
    expect(routes).toHaveLength(3);
    expect(routes.every((route) => route.framework === "tanstack")).toBe(true);
    expect(routes.every((route) => route.file_path === "/src/router.tsx")).toBe(
      true,
    );

    // Definition order in the file: rootRoute, indexRoute, postRoute.
    const root = routes.find(
      (route) => route.id === "tsr:/src/router.tsx#0",
    ) as RouteRecord;
    expect(root.route_type).toBe("root");
    expect(root.path_pattern).toBe("/");
    expect(root.route_kind).toBe("static");
    expect(root.parent_route_id).toBeNull();
    expect(root.priority).toBe(1000);
    expect(root.params).toBeNull();
    expect(root.component_symbol_id).toBeNull();
    expect(JSON.parse(root.data_json ?? "{}")).toEqual({
      fullPath: "/",
      segmentNames: [],
      dynamicParams: [],
      hasParams: false,
    });

    const index = routes.find(
      (route) => route.id === "tsr:/src/router.tsx#1",
    ) as RouteRecord;
    expect(index.route_type).toBe("page");
    expect(index.path_pattern).toBe("/");
    expect(index.route_kind).toBe("static");
    expect(index.parent_route_id).toBe(root.id);
    expect(index.priority).toBe(900);
    expect(index.params).toBeNull();
    expect(index.component_symbol_id).toBe("symbol:Home");

    const post = routes.find(
      (route) => route.id === "tsr:/src/router.tsx#2",
    ) as RouteRecord;
    expect(post.route_type).toBe("page");
    expect(post.path_pattern).toBe("/posts/:postId");
    expect(post.route_kind).toBe("dynamic");
    expect(post.parent_route_id).toBe(root.id);
    expect(post.priority).toBe(402);
    expect(post.params).toBe(JSON.stringify(["postId"]));
    expect(post.component_symbol_id).toBe("symbol:Post");
    expect(JSON.parse(post.data_json ?? "{}")).toEqual({
      fullPath: "/posts/:postId",
      segmentNames: ["posts"],
      dynamicParams: ["postId"],
      hasParams: true,
    });

    // The `createRouter({ routeTree })` boilerplate and files without route
    // calls never produce rows.
    expect(routes.some((route) => route.path_pattern === "/routeTree")).toBe(
      false,
    );
    expect(
      routes.some((route) => route.file_path === "/src/util.ts"),
    ).toBe(false);

    db.close();
  });

  it("stays safe when analyser tables are missing", () => {
    const db = new Database(":memory:");
    const scanner = new TanstackScanner();
    expect(() => scanner.scan(context(db, projectRoot))).not.toThrow();

    const routes = readRoutes(db);
    expect(routes).toHaveLength(3);
    expect(routes.every((route) => route.component_symbol_id === null)).toBe(
      true,
    );
    db.close();
  });
});

describe("TanstackScanner code-based cross-file parenting", () => {
  it("resolves local parents and leaves imported parents null", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-cross-"));
    try {
      writeProject(root, {
        "src/app/router.tsx": APP_ROUTER_FILE,
        "src/app/layout.tsx": "export default function AppLayout() {\n  return null;\n}\n",
      });
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      scanner.scan(context(db, root));

      const routes = readRoutes(db);
      expect(routes).toHaveLength(2);

      // `getParentRoute: () => rootRoute` targets an import — out of scope.
      const appRoute = routes.find(
        (route) => route.id === "tsr:/src/app/router.tsx#0",
      ) as RouteRecord;
      expect(appRoute.path_pattern).toBe("/app");
      expect(appRoute.parent_route_id).toBeNull();
      expect(appRoute.component_symbol_id).toBeNull();

      // `getParentRoute: () => appRoute` is a local route definition.
      const storeDetail = routes.find(
        (route) => route.id === "tsr:/src/app/router.tsx#1",
      ) as RouteRecord;
      expect(storeDetail.path_pattern).toBe("/app/store/:storeID");
      expect(storeDetail.parent_route_id).toBe(appRoute.id);
      expect(storeDetail.params).toBe(JSON.stringify(["storeID"]));
      expect(storeDetail.priority).toBe(403);

      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
