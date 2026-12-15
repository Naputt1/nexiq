import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import type { RouteScanContext } from "@nexiq/extension-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tanstackExtension } from "../src/index.js";
import { TanstackScanner } from "../src/scanner.js";

const ROOT_FILE = `import { Outlet } from "@tanstack/react-router";

export default function RootLayout() {
  return <Outlet />;
}
`;

const INDEX_FILE = "export default function HomeIndex() {\n  return null;\n}\n";

const ABOUT_FILE = `import { Link, useNavigate } from "@tanstack/react-router";

export default function About() {
  const navigate = useNavigate();
  return (
    <div>
      <Link to="/">Home</Link>
      <Link to="/dashboard/settings">Settings</Link>
      <button onClick={() => navigate({ to: "/posts/42" })}>Post</button>
      <button onClick={() => navigate("/profile")}>Profile</button>
    </div>
  );
}
`;

const POST_FILE = `import { createFileRoute, Link } from "@tanstack/react-router";

function PostPage() {
  return <Link to="/">Home</Link>;
}

export const Route = createFileRoute("/posts/$postId")({
  component: PostPage,
  loader: async () => ({ ok: true }),
});
`;

const POST_INDEX_FILE = "export default function PostsIndex() {\n  return null;\n}\n";

const PATHLESS_FILE = "export default function PathlessLayout() {\n  return null;\n}\n";

const LOGIN_FILE = "export default function Login() {\n  return null;\n}\n";

const DASHBOARD_ROUTE_FILE = `import { Outlet } from "@tanstack/react-router";

export default function DashboardLayout() {
  return <Outlet />;
}
`;

const DASHBOARD_INDEX_FILE =
  "export default function DashboardIndex() {\n  return null;\n}\n";

const SETTINGS_FILE = "export default function Settings() {\n  return null;\n}\n";

const PROFILE_LAZY_FILE =
  "export default function Profile() {\n  return null;\n}\n";

const USERS_FILE = "export default function Users() {\n  return null;\n}\n";

const USERS_LAZY_FILE =
  "export default function UsersLazy() {\n  return null;\n}\n";

function writeProject(root: string): void {
  const files: Record<string, string> = {
    "src/routes/__root.tsx": ROOT_FILE,
    "src/routes/index.tsx": INDEX_FILE,
    "src/routes/about.tsx": ABOUT_FILE,
    "src/routes/posts/$postId.tsx": POST_FILE,
    "src/routes/posts/index.tsx": POST_INDEX_FILE,
    "src/routes/_pathless.tsx": PATHLESS_FILE,
    "src/routes/_pathless/login.tsx": LOGIN_FILE,
    "src/routes/dashboard/route.tsx": DASHBOARD_ROUTE_FILE,
    "src/routes/dashboard/index.tsx": DASHBOARD_INDEX_FILE,
    "src/routes/dashboard/settings.tsx": SETTINGS_FILE,
    "src/routes/profile.lazy.tsx": PROFILE_LAZY_FILE,
    "src/routes/users.tsx": USERS_FILE,
    "src/routes/users.lazy.tsx": USERS_LAZY_FILE,
    // never a TanStack route convention
    "src/routes/loading.tsx": "export default function Loading() {}",
    // ignored: not in src/routes
    "src/other.tsx": "export const other = 1;",
    "src/routes/styles.css": ".x { color: red; }",
  };
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "tanstack-fixture",
        private: true,
        dependencies: {
          "@tanstack/react-router": "^1.0.0",
          react: "^19.0.0",
          "react-dom": "^19.0.0",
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
    [1, "/src/routes/about.tsx"],
    [2, "/src/routes/posts/$postId.tsx"],
  ];
  const insertFile = db.prepare("INSERT INTO files (id, path) VALUES (?, ?)");
  for (const [id, filePath] of files) {
    insertFile.run(id, filePath);
  }

  const insertScope = db.prepare(
    "INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')",
  );
  insertScope.run("scope:About", 1);
  insertScope.run("scope:Post", 2);
  const insertEntity = db.prepare(
    `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
     VALUES (?, ?, 'component', ?, 'function', 1, 0, 40)`,
  );
  insertEntity.run("entity:About", "scope:About", "About");
  insertEntity.run("entity:Post", "scope:Post", "PostPage");
  const insertSymbol = db.prepare(
    "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
  );
  insertSymbol.run("symbol:About", "entity:About", "scope:About", "About");
  insertSymbol.run("symbol:Post", "entity:Post", "scope:Post", "PostPage");
  const insertExport = db.prepare(
    "INSERT INTO exports (id, scope_id, symbol_id, entity_id, name, is_default) VALUES (?, ?, ?, ?, ?, ?)",
  );
  insertExport.run("export:About", "scope:About", "symbol:About", "entity:About", "About", 1);
  insertExport.run("export:Post", "scope:Post", "symbol:Post", "entity:Post", "PostPage", 0);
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
  return db.prepare("SELECT * FROM route_links ORDER BY id").all() as LinkRecord[];
}

function context(
  db: DatabaseType,
  projectRoot: string,
  analysisPaths?: string[],
): RouteScanContext {
  return { db, projectRoot, analysisPaths };
}

function lineOf(source: string, needle: string): number {
  return source.slice(0, source.indexOf(needle)).split("\n").length;
}

describe("tanstackExtension", () => {
  it("exports exactly one route scanner extension", () => {
    expect(tanstackExtension.id).toBe("tanstack-extension");
    const scanner = tanstackExtension.routeScanner;
    expect(Array.isArray(scanner)).toBe(false);
    if (Array.isArray(scanner) || !scanner) {
      throw new Error("expected a scanner");
    }
    expect(scanner.id).toBe("tanstack");
    expect(scanner.framework).toBe("tanstack");
  });
});

describe("TanstackScanner detection", () => {
  it("accepts projects that declare @tanstack/react-router and ship src/routes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-detect-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { "@tanstack/react-router": "^1.0.0" } }),
      );
      fs.mkdirSync(path.join(root, "src", "routes"), { recursive: true });
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts the dependency from devDependencies", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-dev-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ devDependencies: { "@tanstack/react-router": "^1.0.0" } }),
      );
      fs.mkdirSync(path.join(root, "src", "routes"), { recursive: true });
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects projects without the tanstack dependency even with src/routes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-plain-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { react: "^19.0.0" } }),
      );
      fs.mkdirSync(path.join(root, "src", "routes"), { recursive: true });
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(false);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects tanstack projects without a src/routes directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-nodir-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { "@tanstack/react-router": "^1.0.0" } }),
      );
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(false);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid manifests and honours analysisPaths", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-mono-"));
    try {
      const invalid = path.join(root, "invalid");
      fs.mkdirSync(invalid, { recursive: true });
      fs.writeFileSync(path.join(invalid, "package.json"), "{not json");

      const pkg = path.join(root, "packages", "site");
      fs.mkdirSync(path.join(pkg, "src", "routes"), { recursive: true });
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({ peerDependencies: { "@tanstack/react-router": "^1.0.0" } }),
      );

      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, invalid))).toBe(false);
      expect(scanner.supported(context(db, root, [pkg]))).toBe(true);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("TanstackScanner scan", () => {
  let projectRoot: string;

  beforeAll(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-"));
    writeProject(projectRoot);
  });

  afterAll(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("creates route tables on a project without a routes directory", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-empty-"));
    try {
      fs.writeFileSync(
        path.join(empty, "package.json"),
        JSON.stringify({ dependencies: { "@tanstack/react-router": "^1.0.0" } }),
      );
      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(() => scanner.scan(context(db, empty))).not.toThrow();

      const tables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name: string }[]
      ).map((row) => row.name);
      expect(tables).toContain("routes");
      expect(tables).toContain("route_links");
      expect(readRoutes(db)).toHaveLength(0);
      db.close();
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("scans the routes directory into a deterministic row set", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new TanstackScanner();
    scanner.scan(context(db, projectRoot));

    const routes = readRoutes(db);
    const byFile = (file: string): RouteRecord =>
      routes.find((route) => route.id === `tsr:${file}`) as RouteRecord;

    expect(routes).toHaveLength(12);
    expect(new Set(routes.map((route) => route.id)).size).toBe(12);
    expect(routes.every((route) => route.framework === "tanstack")).toBe(true);

    const root = byFile("/src/routes/__root.tsx");
    expect(root).toBeDefined();
    expect(root.route_type).toBe("root");
    expect(root.path_pattern).toBe("/");
    expect(root.route_kind).toBe("static");
    expect(root.parent_route_id).toBeNull();
    expect(root.priority).toBe(1000);
    expect(root.params).toBeNull();
    expect(JSON.parse(root.data_json ?? "{}")).toEqual({
      fullPath: "/",
      segmentNames: [],
      dynamicParams: [],
      hasParams: false,
    });

    const index = byFile("/src/routes/index.tsx");
    expect(index.route_type).toBe("page");
    expect(index.path_pattern).toBe("/");
    expect(index.parent_route_id).toBe(root.id);
    expect(index.priority).toBe(900);

    const about = byFile("/src/routes/about.tsx");
    expect(about.route_type).toBe("page");
    expect(about.path_pattern).toBe("/about");
    expect(about.parent_route_id).toBe(root.id);
    expect(about.priority).toBe(601);
    expect(about.component_symbol_id).toBe("symbol:About");

    const post = byFile("/src/routes/posts/$postId.tsx");
    expect(post.route_type).toBe("page");
    expect(post.route_kind).toBe("dynamic");
    expect(post.path_pattern).toBe("/posts/:postId");
    expect(post.params).toBe(JSON.stringify(["postId"]));
    expect(post.parent_route_id).toBe(root.id);
    expect(post.priority).toBe(402);
    expect(post.component_symbol_id).toBe("symbol:Post");
    expect(JSON.parse(post.data_json ?? "{}")).toEqual({
      fullPath: "/posts/:postId",
      segmentNames: ["posts"],
      dynamicParams: ["postId"],
      hasParams: true,
      hasLoader: true,
    });

    const postsIndex = byFile("/src/routes/posts/index.tsx");
    expect(postsIndex.path_pattern).toBe("/posts");
    expect(postsIndex.parent_route_id).toBe(root.id);
    expect(postsIndex.priority).toBe(901);

    const pathless = byFile("/src/routes/_pathless.tsx");
    expect(pathless.route_type).toBe("layout");
    expect(pathless.path_pattern).toBe("/");
    expect(pathless.parent_route_id).toBe(root.id);
    expect(JSON.parse(pathless.data_json ?? "{}")).toEqual({
      fullPath: "/",
      segmentNames: [],
      dynamicParams: [],
      hasParams: false,
      flags: ["pathless"],
    });

    const login = byFile("/src/routes/_pathless/login.tsx");
    expect(login.path_pattern).toBe("/login");
    expect(login.parent_route_id).toBe(pathless.id);

    const dashboardLayout = byFile("/src/routes/dashboard/route.tsx");
    expect(dashboardLayout.route_type).toBe("layout");
    expect(dashboardLayout.path_pattern).toBe("/dashboard");
    expect(dashboardLayout.parent_route_id).toBe(root.id);

    const dashboardIndex = byFile("/src/routes/dashboard/index.tsx");
    expect(dashboardIndex.path_pattern).toBe("/dashboard");
    expect(dashboardIndex.parent_route_id).toBe(dashboardLayout.id);
    expect(dashboardIndex.priority).toBe(901);

    const settings = byFile("/src/routes/dashboard/settings.tsx");
    expect(settings.path_pattern).toBe("/dashboard/settings");
    expect(settings.parent_route_id).toBe(dashboardLayout.id);
    expect(settings.priority).toBe(602);

    const profile = byFile("/src/routes/profile.lazy.tsx");
    expect(profile.path_pattern).toBe("/profile");
    expect(JSON.parse(profile.data_json ?? "{}")).toEqual({
      fullPath: "/profile",
      segmentNames: ["profile"],
      dynamicParams: [],
      hasParams: false,
      flags: ["lazy"],
    });

    const users = byFile("/src/routes/users.tsx");
    expect(users).toBeDefined();
    expect(users.path_pattern).toBe("/users");
    expect(JSON.parse(users.data_json ?? "{}")).toEqual({
      fullPath: "/users",
      segmentNames: ["users"],
      dynamicParams: [],
      hasParams: false,
      flags: ["lazy"],
    });
    expect(routes.some((route) => route.id === "tsr:/src/routes/users.lazy.tsx")).toBe(
      false,
    );

    // loading.tsx and non-route files are skipped
    expect(routes.some((route) => route.path_pattern === "/loading")).toBe(false);
    expect(routes.some((route) => route.file_path === "/src/other.tsx")).toBe(false);

    db.close();
  });

  it("records Link and useNavigate links with enclosing entities and positions", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new TanstackScanner();
    scanner.scan(context(db, projectRoot));

    const links = readLinks(db);
    const aboutLinks = links.filter(
      (link) => link.file_path === "/src/routes/about.tsx",
    );
    expect(aboutLinks.map((link) => [link.link_type, link.path_pattern])).toEqual([
      ["Link", "/"],
      ["Link", "/dashboard/settings"],
      ["useNavigate", "/posts/42"],
      ["useNavigate", "/profile"],
    ]);
    expect(aboutLinks.every((link) => link.from_entity_id === "entity:About")).toBe(
      true,
    );
    // link targets are resolved to route rows by refreshRouteTables where the
    // path pattern matches one
    const settingsLink = aboutLinks.find(
      (link) => link.path_pattern === "/dashboard/settings",
    );
    expect(settingsLink?.to_route_id).toBe(
      "tsr:/src/routes/dashboard/settings.tsx",
    );
    expect(aboutLinks[0]?.line).toBe(lineOf(ABOUT_FILE, "<Link to=\"/\">"));
    expect(aboutLinks[0]?.column).toBeGreaterThanOrEqual(0);
    expect(aboutLinks[0]?.id).toBe("tsrl:/src/routes/about.tsx#0");

    // a Link inside a route file with a loader/component factory
    const postLinks = links.filter(
      (link) => link.file_path === "/src/routes/posts/$postId.tsx",
    );
    expect(postLinks).toHaveLength(1);
    expect(postLinks[0]?.link_type).toBe("Link");
    expect(postLinks[0]?.from_entity_id).toBe("entity:Post");
    // "/" resolves to the first route row with that pattern (the __root row)
    expect(postLinks[0]?.to_route_id).toBe("tsr:/src/routes/__root.tsx");

    db.close();
  });

  it("resolves symbols through analysisPaths root candidates", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new TanstackScanner();
    scanner.scan(context(db, projectRoot, [projectRoot]));

    const about = readRoutes(db).find(
      (route) => route.id === "tsr:/src/routes/about.tsx",
    );
    expect(about?.component_symbol_id).toBe("symbol:About");
    db.close();
  });

  it("is idempotent, refreshes stale rows and preserves other frameworks", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new TanstackScanner();
    scanner.scan(context(db, projectRoot));
    const firstRoutes = readRoutes(db);

    db.prepare(
      "INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority) VALUES ('tsr:stale', 'tanstack', '/stale', 'page', 'static', 0)",
    ).run();
    db.prepare(
      "INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority) VALUES ('rr:stale#0', 'react-router', '/stale', 'route', 'static', 0)",
    ).run();
    db.prepare(
      "INSERT INTO route_links (id, link_type) VALUES ('rrl:stale#0', 'Link')",
    ).run();

    scanner.scan(context(db, projectRoot));
    const secondRoutes = readRoutes(db);
    const secondTanstackRoutes = secondRoutes.filter(
      (route) => route.framework === "tanstack",
    );

    expect(secondTanstackRoutes).toHaveLength(firstRoutes.length);
    expect(secondTanstackRoutes.some((route) => route.id === "tsr:stale")).toBe(
      false,
    );
    expect(
      secondRoutes.some((route) => route.id === "rr:stale#0"),
    ).toBe(true);
    const links = readLinks(db);
    expect(links.some((link) => link.id === "rrl:stale#0")).toBe(true);
    // our own link rows are refreshed, not duplicated
    expect(links.filter((link) => link.id.startsWith("tsrl:"))).toHaveLength(5);

    db.close();
  });

  it("stays safe when analyser tables are missing", () => {
    const db = new Database(":memory:");
    const scanner = new TanstackScanner();
    expect(() => scanner.scan(context(db, projectRoot))).not.toThrow();

    const routes = readRoutes(db);
    expect(routes).toHaveLength(12);
    expect(routes.every((route) => route.component_symbol_id === null)).toBe(
      true,
    );
    db.close();
  });

  it("skips unreadable directories and unreadable source files", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-locked-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { "@tanstack/react-router": "^1.0.0" } }),
      );
      const lockedDir = path.join(root, "src", "routes", "locked-dir");
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.writeFileSync(
        path.join(lockedDir, "page.tsx"),
        "export default function LockedPage() {}\n",
      );
      const lockedFile = path.join(root, "src", "routes", "page.tsx");
      fs.writeFileSync(lockedFile, "export default function HomePage() {}\n");
      fs.chmodSync(lockedDir, 0o000);
      fs.chmodSync(lockedFile, 0o000);

      const db = new Database(":memory:");
      const scanner = new TanstackScanner();
      expect(() => scanner.scan(context(db, root))).not.toThrow();

      const routes = readRoutes(db);
      expect(
        routes.some((route) =>
          route.id.startsWith("tsr:/src/routes/locked-dir/page.tsx"),
        ),
      ).toBe(false);
      const page = routes.find((route) => route.id === "tsr:/src/routes/page.tsx");
      expect(page).toBeDefined();
      expect(page?.component_symbol_id).toBeNull();
      db.close();
    } finally {
      fs.chmodSync(path.join(root, "src", "routes", "locked-dir"), 0o755);
      fs.chmodSync(path.join(root, "src", "routes", "page.tsx"), 0o644);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

const SALON_DESK_FILE = `import { createFileRoute } from "@tanstack/react-router";

export default function SalonDeskPage() {
  return null;
}
`;

const DASHBOARD_FILE = `import { Link } from "@tanstack/react-router";
import { Button } from "../ui/button";

export function Dashboard({ branchId }: { branchId: string }) {
  return (
    <Button render={<Link to="/branch/$branchId/salon-desk" params={{ branchId }} />}>
      Salon desk
    </Button>
  );
}

export function DashboardHome() {
  return <Link to="/branch/$branchId/salon-desk">Open</Link>;
}
`;

describe("TanstackScanner project-wide links", () => {
  it("collects links from feature files outside src/routes with enclosing entities", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-feature-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          dependencies: {
            "@tanstack/react-router": "^1.0.0",
            react: "^19.0.0",
            "react-dom": "^19.0.0",
          },
        }),
      );
      for (const [relative, content] of Object.entries({
        "src/routes/__root.tsx": ROOT_FILE,
        "src/routes/branch/$branchId/salon-desk.tsx": SALON_DESK_FILE,
        "src/features/branch/dashboard/Dashboard.tsx": DASHBOARD_FILE,
      })) {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }

      const db = new Database(":memory:");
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
      db.prepare("INSERT INTO files (id, path) VALUES (1, ?)").run(
        "/src/features/branch/dashboard/Dashboard.tsx",
      );
      db.prepare(
        "INSERT INTO scopes (id, file_id, kind) VALUES ('scope:Dashboard', 1, 'module')",
      ).run();
      db.prepare(
        `INSERT INTO entities (id, scope_id, kind, name, type, line, "column")
         VALUES ('entity:Dashboard', 'scope:Dashboard', 'component', 'Dashboard', 'function', 1, 0)`,
      ).run();
      db.prepare(
        `INSERT INTO entities (id, scope_id, kind, name, type, line, "column")
         VALUES ('entity:DashboardHome', 'scope:Dashboard', 'component', 'DashboardHome', 'function', 12, 0)`,
      ).run();

      const scanner = new TanstackScanner();
      scanner.scan(context(db, root));

      // The root route and the $branchId salon-desk route, nothing else.
      const routes = readRoutes(db);
      expect(routes.map((route) => route.path_pattern).sort()).toEqual([
        "/",
        "/branch/:branchId/salon-desk",
      ]);

      // Links live in a feature file that is no route file and holds no
      // route factory, so only the project-wide link pass can find them.
      const links = readLinks(db);
      expect(links.map((link) => link.id)).toEqual([
        "tsrl:/src/features/branch/dashboard/Dashboard.tsx#0",
        "tsrl:/src/features/branch/dashboard/Dashboard.tsx#1",
      ]);
      for (const link of links) {
        expect(link.file_path).toBe(
          "/src/features/branch/dashboard/Dashboard.tsx",
        );
        expect(link.from_entity_id).toBe(
          link.id.endsWith("#0") ? "entity:Dashboard" : "entity:DashboardHome",
        );
        expect(link.link_type).toBe("Link");
        expect(link.path_pattern).toBe("/branch/$branchId/salon-desk");
        // `$branchId` resolves against the `:branchId` route pattern.
        expect(link.to_route_id).toBe(
          "tsr:/src/routes/branch/$branchId/salon-desk.tsx",
        );
      }
      expect(links[0]?.line).toBe(lineOf(DASHBOARD_FILE, "<Link to="));
      expect(links[1]?.line).toBe(
        lineOf(DASHBOARD_FILE, '<Link to="/branch/$branchId/salon-desk">'),
      );
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("TanstackScanner dot notation and configured routes directory", () => {
  function writeFile(root: string, relative: string, content: string): void {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  function writeManifest(root: string): void {
    writeFile(
      root,
      "package.json",
      JSON.stringify({
        dependencies: { "@tanstack/react-router": "^1.0.0" },
      }),
    );
  }

  it("resolves dot-notation index/layout, pathless parents and (group) folders", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-dots-"));
    try {
      writeManifest(root);
      writeFile(root, "src/routes/__root.tsx", ROOT_FILE);
      writeFile(root, "src/routes/posts.route.tsx", DASHBOARD_ROUTE_FILE);
      writeFile(root, "src/routes/posts.index.tsx", POST_INDEX_FILE);
      writeFile(root, "src/routes/posts.$postId.tsx", POST_FILE);
      writeFile(root, "src/routes/_auth.tsx", PATHLESS_FILE);
      writeFile(root, "src/routes/_auth.profile.tsx", LOGIN_FILE);
      writeFile(root, "src/routes/(account)/settings.tsx", SETTINGS_FILE);
      writeFile(root, "src/routes/-components/hidden.tsx", LOGIN_FILE);
      writeFile(
        root,
        "src/routes/dashboard.invoices.route.tsx",
        DASHBOARD_ROUTE_FILE,
      );
      writeFile(
        root,
        "src/routes/dashboard.invoices.index.tsx",
        DASHBOARD_INDEX_FILE,
      );

      const db = new Database(":memory:");
      seedAnalyserTables(db);
      new TanstackScanner().scan(context(db, root));
      const routes = readRoutes(db);
      const byFile = (filePath: string): RouteRecord | undefined =>
        routes.find((route) => route.file_path === filePath);
      const paths = routes.map((route) => route.path_pattern);

      const postsLayout = byFile("/src/routes/posts.route.tsx");
      expect(postsLayout?.path_pattern).toBe("/posts");
      const postsIndex = byFile("/src/routes/posts.index.tsx");
      expect(postsIndex?.path_pattern).toBe("/posts");
      expect(postsIndex?.parent_route_id).toBe(postsLayout?.id);
      expect(byFile("/src/routes/posts.$postId.tsx")?.path_pattern).toBe(
        "/posts/:postId",
      );

      const authLayout = byFile("/src/routes/_auth.tsx");
      const profile = byFile("/src/routes/_auth.profile.tsx");
      expect(profile?.path_pattern).toBe("/profile");
      expect(profile?.parent_route_id).toBe(authLayout?.id);

      expect(byFile("/src/routes/(account)/settings.tsx")?.path_pattern).toBe(
        "/settings",
      );

      const invoicesLayout = byFile(
        "/src/routes/dashboard.invoices.route.tsx",
      );
      expect(invoicesLayout?.path_pattern).toBe("/dashboard/invoices");
      const invoicesIndex = byFile(
        "/src/routes/dashboard.invoices.index.tsx",
      );
      expect(invoicesIndex?.path_pattern).toBe("/dashboard/invoices");
      expect(invoicesIndex?.parent_route_id).toBe(invoicesLayout?.id);

      expect(paths).not.toContain("/posts/index");
      expect(paths).not.toContain("/posts/route");
      expect(paths).not.toContain("/hidden");
      expect(paths).not.toContain("/(account)/settings");
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("honors routesDirectory from the Vite plugin options", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-vite-"));
    try {
      writeManifest(root);
      writeFile(
        root,
        "vite.config.ts",
        `import { tanstackRouter } from "@tanstack/react-router/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tanstackRouter({ routesDirectory: "app/routes" })],
});
`,
      );
      writeFile(root, "app/routes/__root.tsx", ROOT_FILE);
      writeFile(root, "app/routes/home.tsx", INDEX_FILE);
      writeFile(root, "src/routes/decoy.tsx", LOGIN_FILE);

      const db = new Database(":memory:");
      seedAnalyserTables(db);
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      scanner.scan(context(db, root));
      const routes = readRoutes(db);
      const paths = routes.map((route) => route.path_pattern);
      expect(paths).toContain("/home");
      expect(paths).not.toContain("/decoy");
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("honors routesDirectory from tsr.config.json", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsr-config-"));
    try {
      writeManifest(root);
      writeFile(
        root,
        "tsr.config.json",
        JSON.stringify({ routesDirectory: "web/routes" }),
      );
      writeFile(root, "web/routes/about.tsx", ABOUT_FILE);

      const db = new Database(":memory:");
      seedAnalyserTables(db);
      const scanner = new TanstackScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      scanner.scan(context(db, root));
      const paths = readRoutes(db).map((route) => route.path_pattern);
      expect(paths).toContain("/about");
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
