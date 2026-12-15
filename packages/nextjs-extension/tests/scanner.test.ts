import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import type { RouteScanContext } from "@nexiq/extension-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nextjsExtension } from "../src/index.js";
import { NextjsScanner } from "../src/scanner.js";

const LINKS_SOURCE = `import Link from "next/link";

export default function SiteLinks() {
  return (
    <nav>
      <Link href="/">Home</Link>
      <Link href="/blog">Blog</Link>
      <Link href={{ pathname: "/about" }}>About</Link>
      <Link href={\`/blog/\${slug}\`}>Post</Link>
    </nav>
  );
}
`;

const ACTIONS_SOURCE = `import { useRouter } from "next/navigation";
import { redirect } from "next/navigation";

export function Toolbar() {
  const router = useRouter();
  return (
    <button onClick={() => router.push("/docs")}>Docs</button>
  );
}

export function swapShop() {
  const router = useRouter();
  router.replace("/shop");
}

export function leave() {
  redirect("/pricing");
}
`;

function writeProject(root: string): void {
  const files: Record<string, string> = {
    "app/layout.tsx": "export default function RootLayout() {\n  return null;\n}\n",
    "app/page.tsx": "export default function HomePage() {\n  return null;\n}\n",
    "app/loading.tsx": "export default function Loading() {\n  return null;\n}\n",
    "app/error.tsx": "export default function ErrorPage() {\n  return null;\n}\n",
    "app/not-found.tsx": "export default function NotFound() {\n  return null;\n}\n",
    "app/template.tsx": "export default function Template() {\n  return null;\n}\n",
    "app/api/route.ts":
      "export async function GET() {\n  return Response.json({});\n}\n",
    "app/blog/layout.tsx":
      "export default function BlogLayout() {\n  return null;\n}\n",
    "app/blog/[slug]/page.tsx":
      "export default function BlogPostPage() {\n  return null;\n}\n",
    "app/docs/[...path]/page.tsx":
      "export default function DocsPage() {\n  return null;\n}\n",
    "app/shop/[[...slug]]/page.tsx":
      "export default function () {\n  return null;\n}\n",
    "app/(marketing)/pricing/page.tsx":
      "export default function PricingPage() {\n  return null;\n}\n",
    "app/(marketing)/about/@cta/page.tsx":
      "export default function CtaSlot() {\n  return null;\n}\n",
    "app/links.tsx": LINKS_SOURCE,
    "app/actions.tsx": ACTIONS_SOURCE,
  };
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "next-fixture",
        private: true,
        dependencies: {
          next: "^15.0.0",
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
    [1, "/app/layout.tsx"],
    [2, "/app/page.tsx"],
    [3, "/app/blog/[slug]/page.tsx"],
    [4, "/app/links.tsx"],
  ];
  const insertFile = db.prepare("INSERT INTO files (id, path) VALUES (?, ?)");
  for (const [id, filePath] of files) {
    insertFile.run(id, filePath);
  }

  db.prepare("INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')").run(
    "scope:Home",
    2,
  );
  db.prepare(
    `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
     VALUES (?, ?, 'component', ?, 'function', 1, 0, 10)`,
  ).run("entity:Home", "scope:Home", "HomePage");
  db.prepare(
    "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
  ).run("symbol:Home", "entity:Home", "scope:Home", "HomePage");
  db.prepare(
    "INSERT INTO exports (id, scope_id, symbol_id, entity_id, name, is_default) VALUES (?, ?, ?, ?, ?, 1)",
  ).run("export:Home", "scope:Home", "symbol:Home", "entity:Home", "HomePage");

  db.prepare("INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')").run(
    "scope:Links",
    4,
  );
  db.prepare(
    `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
     VALUES (?, ?, 'component', ?, 'function', 1, 0, 30)`,
  ).run("entity:Links", "scope:Links", "SiteLinks");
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

function readRoutes(db: DatabaseType): RouteRecord[] {
  return db
    .prepare("SELECT * FROM routes ORDER BY id")
    .all() as RouteRecord[];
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
  data_json: string | null;
}

function readLinks(db: DatabaseType): LinkRecord[] {
  return db.prepare("SELECT * FROM route_links ORDER BY id").all() as LinkRecord[];
}

/** 1-based line of the first fixture line containing the needle. */
function lineOf(source: string, needle: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(needle));
  return index + 1;
}

function context(
  db: DatabaseType,
  projectRoot: string,
  analysisPaths?: string[],
): RouteScanContext {
  return { db, projectRoot, analysisPaths };
}

describe("nextjsExtension", () => {
  it("exports exactly one route scanner extension", () => {
    expect(nextjsExtension.id).toBe("nextjs-extension");
    const scanner = nextjsExtension.routeScanner;
    expect(Array.isArray(scanner)).toBe(false);
    if (Array.isArray(scanner) || !scanner) {
      throw new Error("expected a scanner");
    }
    expect(scanner.id).toBe("nextjs");
    expect(scanner.framework).toBe("nextjs");
  });
});

describe("NextjsScanner detection", () => {
  it("accepts projects that declare next and ship an app directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-detect-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { next: "^15.0.0" } }),
      );
      fs.mkdirSync(path.join(root, "app"));
      const db = new Database(":memory:");
      const scanner = new NextjsScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts an app directory under src/", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-src-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ devDependencies: { next: "^15.0.0" } }),
      );
      fs.mkdirSync(path.join(root, "src", "app"), { recursive: true });
      const db = new Database(":memory:");
      const scanner = new NextjsScanner();
      expect(scanner.supported(context(db, root))).toBe(true);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects projects without a next manifest even with an app dir", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-plain-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { react: "^19.0.0" } }),
      );
      fs.mkdirSync(path.join(root, "app"));
      const db = new Database(":memory:");
      const scanner = new NextjsScanner();
      expect(scanner.supported(context(db, root))).toBe(false);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects next projects without an app directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-pages-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { next: "^15.0.0" } }),
      );
      const db = new Database(":memory:");
      const scanner = new NextjsScanner();
      expect(scanner.supported(context(db, root))).toBe(false);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid manifests and honours analysisPaths", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-mono-"));
    try {
      const invalid = path.join(root, "invalid");
      fs.mkdirSync(invalid, { recursive: true });
      fs.writeFileSync(path.join(invalid, "package.json"), "{not json");

      const pkg = path.join(root, "packages", "site");
      fs.mkdirSync(path.join(pkg, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({ peerDependencies: { next: "^15.0.0" } }),
      );

      const db = new Database(":memory:");
      const scanner = new NextjsScanner();
      expect(scanner.supported(context(db, invalid))).toBe(false);
      expect(scanner.supported(context(db, root, [pkg]))).toBe(true);
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("NextjsScanner scan", () => {
  let projectRoot: string;

  beforeAll(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-"));
    writeProject(projectRoot);
  });

  afterAll(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("creates route tables on a project without an app directory", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-empty-"));
    try {
      fs.writeFileSync(
        path.join(empty, "package.json"),
        JSON.stringify({ dependencies: { next: "^15.0.0" } }),
      );
      const db = new Database(":memory:");
      const scanner = new NextjsScanner();
      expect(() => scanner.scan(context(db, empty))).not.toThrow();

      const tables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name: string }[]
      ).map((row) => row.name);
      expect(tables).toContain("routes");
      expect(tables).toContain("route_links");
      expect(tables).toContain("endpoint_contracts");
      expect(readRoutes(db)).toHaveLength(0);
      db.close();
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("emits one endpoint provider per exported HTTP verb of route.ts files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-verbs-"));
    try {
      fs.mkdirSync(path.join(root, "app", "users", "[id]"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { next: "^15.0.0" } }),
      );
      fs.writeFileSync(
        path.join(root, "app", "users", "[id]", "route.ts"),
        [
          'export const dynamic = "force-dynamic";',
          "export async function GET() { return Response.json({}); }",
          "export const POST = async () => Response.json({});",
          "async function remove() { return Response.json({}); }",
          "export { remove as DELETE };",
          "",
        ].join("\n"),
      );
      const db = new Database(":memory:");
      seedAnalyserTables(db);
      new NextjsScanner().scan(context(db, root));

      const rows = db
        .prepare("SELECT * FROM endpoint_contracts ORDER BY method")
        .all() as Array<Record<string, unknown>>;
      expect(rows.map((r) => r.method)).toEqual(["DELETE", "GET", "POST"]);
      expect(rows.map((r) => r.contract_id)).toEqual([
        "http::DELETE::/users/{p1}",
        "http::GET::/users/{p1}",
        "http::POST::/users/{p1}",
      ]);
      for (const row of rows) {
        expect(row).toMatchObject({
          kind: "http",
          role: "provider",
          framework: "nextjs",
          source: "file-based",
          path_pattern: "/users/{p1}",
          confidence: 0.95,
        });
        expect(JSON.parse(row.data_json as string)).toMatchObject({
          exportedVerb: row.method,
          originalPath: "/users/[id]",
          pathParamNames: ["id"],
          routeKind: "parametric",
        });
      }
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves aliased verb export symbols by their local name (#305)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-alias-"));
    try {
      fs.mkdirSync(path.join(root, "app", "users", "[id]"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { next: "^15.0.0" } }),
      );
      fs.writeFileSync(
        path.join(root, "app", "users", "[id]", "route.ts"),
        [
          "async function remove() { return Response.json({}); }",
          "export { remove as DELETE };",
          "",
        ].join("\n"),
      );
      const db = new Database(":memory:");
      seedAnalyserTables(db);
      db.prepare("INSERT INTO files (id, path) VALUES (901, '/app/users/[id]/route.ts')").run();
      db.prepare("INSERT INTO scopes (id, file_id, kind) VALUES ('scope:Remove', 901, 'module')").run();
      db.prepare(
        `INSERT INTO entities (id, scope_id, kind, name, type, line, "column", end_line)
         VALUES ('entity:remove', 'scope:Remove', 'function', 'remove', 'function', 1, 0, 1)`,
      ).run();
      db.prepare(
        "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('symbol:remove', 'entity:remove', 'scope:Remove', 'remove')",
      ).run();
      new NextjsScanner().scan(context(db, root));
      const row = db
        .prepare("SELECT * FROM endpoint_contracts WHERE method = 'DELETE'")
        .get() as Record<string, unknown> | undefined;
      expect(row?.contract_id).toBe("http::DELETE::/users/{p1}");
      expect(row?.symbol_id).toBe("symbol:remove");
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scans the app directory into a deterministic row set", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new NextjsScanner();
    scanner.scan(context(db, projectRoot));

    const routes = readRoutes(db);
    const byFile = (file: string): RouteRecord =>
      routes.find((route) => route.id === `nx:${file}`) as RouteRecord;

    expect(routes).toHaveLength(13);
    expect(new Set(routes.map((route) => route.id)).size).toBe(13);
    expect(routes.every((route) => route.framework === "nextjs")).toBe(true);

    const root = byFile("/app/layout.tsx");
    expect(root).toBeDefined();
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
      flags: ["layout"],
    });

    const page = byFile("/app/page.tsx");
    expect(page.route_type).toBe("page");
    expect(page.parent_route_id).toBe(root.id);
    expect(page.priority).toBe(900);
    expect(page.component_symbol_id).toBe("symbol:Home");

    for (const file of [
      "/app/loading.tsx",
      "/app/error.tsx",
      "/app/not-found.tsx",
      "/app/template.tsx",
    ]) {
      const row = byFile(file);
      expect(row.path_pattern).toBe("/");
      expect(row.parent_route_id).toBe(root.id);
      expect(row.priority).toBe(600);
    }
    expect(byFile("/app/loading.tsx").route_type).toBe("loading");
    expect(byFile("/app/error.tsx").route_type).toBe("error");
    expect(byFile("/app/not-found.tsx").route_type).toBe("not-found");
    expect(byFile("/app/template.tsx").route_type).toBe("template");

    const api = byFile("/app/api/route.ts");
    expect(api.route_type).toBe("route");
    expect(api.path_pattern).toBe("/api");
    expect(api.parent_route_id).toBeNull();
    expect(api.priority).toBe(601);

    const blogLayout = byFile("/app/blog/layout.tsx");
    expect(blogLayout.route_type).toBe("layout");
    expect(blogLayout.path_pattern).toBe("/blog");
    expect(blogLayout.parent_route_id).toBe(root.id);

    const blogPost = byFile("/app/blog/[slug]/page.tsx");
    expect(blogPost.route_type).toBe("page");
    expect(blogPost.route_kind).toBe("dynamic");
    expect(blogPost.path_pattern).toBe("/blog/[slug]");
    expect(blogPost.params).toBe(JSON.stringify(["slug"]));
    expect(blogPost.parent_route_id).toBe(blogLayout.id);
    expect(blogPost.priority).toBe(902);
    expect(blogPost.file_path).toBe("/app/blog/[slug]/page.tsx");
    expect(JSON.parse(blogPost.data_json ?? "{}")).toEqual({
      fullPath: "/blog/[slug]",
      segmentNames: ["blog"],
      dynamicParams: ["slug"],
      hasParams: true,
    });

    const docs = byFile("/app/docs/[...path]/page.tsx");
    expect(docs.route_kind).toBe("catch-all");
    expect(docs.params).toBe(JSON.stringify(["path"]));
    expect(docs.priority).toBe(902);
    expect(docs.parent_route_id).toBe(root.id);

    const shop = byFile("/app/shop/[[...slug]]/page.tsx");
    expect(shop.route_kind).toBe("optional-catch-all");
    expect(shop.params).toBe(JSON.stringify(["slug"]));
    expect(shop.priority).toBe(902);
    expect(shop.component_symbol_id).toBeNull();

    const pricing = byFile("/app/(marketing)/pricing/page.tsx");
    expect(pricing.path_pattern).toBe("/pricing");
    expect(pricing.parent_route_id).toBe(root.id);
    expect(JSON.parse(pricing.data_json ?? "{}")).toEqual({
      fullPath: "/pricing",
      segmentNames: ["pricing"],
      dynamicParams: [],
      hasParams: false,
      groupNames: ["marketing"],
    });

    const cta = byFile("/app/(marketing)/about/@cta/page.tsx");
    expect(cta.path_pattern).toBe("/about");
    expect(cta.parent_route_id).toBe(root.id);
    expect(JSON.parse(cta.data_json ?? "{}")).toEqual({
      fullPath: "/about",
      segmentNames: ["about"],
      dynamicParams: [],
      hasParams: false,
      groupNames: ["marketing"],
      parallelSlots: ["cta"],
    });

    db.close();
  });

  it("resolves symbols through analysisPaths root candidates", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new NextjsScanner();
    scanner.scan(context(db, projectRoot, [projectRoot]));

    const page = readRoutes(db).find(
      (route) => route.id === "nx:/app/page.tsx",
    );
    expect(page?.component_symbol_id).toBe("symbol:Home");
    db.close();
  });

  it("records next/link, useRouter and redirect links with targets and positions", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new NextjsScanner();
    scanner.scan(context(db, projectRoot));

    const links = readLinks(db);
    const routes = readRoutes(db);
    const nxl = links.filter((row) => row.id.startsWith("nxl:"));
    expect(nxl).toHaveLength(7);

    const home = links.find(
      (row) => row.link_type === "Link" && row.path_pattern === "/",
    );
    expect(home?.id).toBe("nxl:/app/links.tsx#0");
    expect(home?.file_path).toBe("/app/links.tsx");
    expect(home?.from_entity_id).toBe("entity:Links");
    expect(home?.line).toBe(lineOf(LINKS_SOURCE, '<Link href="/">'));
    expect(home?.column).toBeGreaterThan(0);
    // The layout row is emitted first among the routes sharing "/", so the
    // SDK's first-match route index resolves the link to the root layout.
    expect(home?.to_route_id).toBe("nx:/app/layout.tsx");

    const blog = links.find(
      (row) => row.link_type === "Link" && row.path_pattern === "/blog",
    );
    expect(blog?.to_route_id).toBe(
      routes.find((route) => route.path_pattern === "/blog")?.id,
    );

    const objectHref = links.find(
      (row) => row.link_type === "Link" && row.path_pattern === "/about",
    );
    expect(objectHref).toBeDefined();
    // The (marketing)/about/@cta slot page owns the "/about" URL, so the
    // object href resolves to it.
    expect(objectHref?.to_route_id).toBe(
      "nx:/app/(marketing)/about/@cta/page.tsx",
    );

    // Dynamic template hrefs follow the sibling scanners' convention: the
    // link is recorded, the pattern stays null because the target is dynamic.
    const templateHref = links.find(
      (row) => row.link_type === "Link" && row.path_pattern === null,
    );
    expect(templateHref?.id).toBe("nxl:/app/links.tsx#3");
    expect(templateHref?.to_route_id).toBeNull();

    const push = links.find(
      (row) => row.link_type === "useRouter" && row.path_pattern === "/docs",
    );
    expect(push?.file_path).toBe("/app/actions.tsx");
    expect(push?.from_entity_id).toBeNull();
    expect(push?.line).toBe(lineOf(ACTIONS_SOURCE, 'router.push("/docs")'));
    expect(push?.to_route_id).toBeNull();

    const replace = links.find(
      (row) => row.link_type === "useRouter" && row.path_pattern === "/shop",
    );
    expect(replace?.id).toBe("nxl:/app/actions.tsx#1");
    expect(replace?.to_route_id).toBeNull();

    const redirect = links.find((row) => row.link_type === "redirect");
    expect(redirect?.path_pattern).toBe("/pricing");
    expect(redirect?.line).toBe(lineOf(ACTIONS_SOURCE, 'redirect("/pricing")'));
    expect(redirect?.to_route_id).toBe(
      routes.find((route) => route.path_pattern === "/pricing")?.id,
    );

    expect(
      links
        .filter((row) => row.id.startsWith("nxl:"))
        .every((row) => row.line !== null && row.column !== null),
    ).toBe(true);
    db.close();
  });

  it("is idempotent, refreshes stale rows and preserves other frameworks", () => {
    const db = new Database(":memory:");
    seedAnalyserTables(db);
    const scanner = new NextjsScanner();
    scanner.scan(context(db, projectRoot));
    const firstRoutes = readRoutes(db);

    db.prepare(
      "INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority) VALUES ('nx:stale', 'nextjs', '/stale', 'page', 'static', 0)",
    ).run();
    db.prepare(
      "INSERT INTO routes (id, framework, path_pattern, route_type, route_kind, priority) VALUES ('rr:stale#0', 'react-router', '/stale', 'route', 'static', 0)",
    ).run();
    db.prepare(
      "INSERT INTO route_links (id, link_type) VALUES ('rrl:stale#0', 'Link')",
    ).run();

    scanner.scan(context(db, projectRoot));
    const secondRoutes = readRoutes(db);
    const secondNextRoutes = secondRoutes.filter(
      (route) => route.framework === "nextjs",
    );

    expect(secondNextRoutes).toHaveLength(firstRoutes.length);
    expect(secondNextRoutes.some((route) => route.id === "nx:stale")).toBe(
      false,
    );
    expect(
      secondRoutes.some((route) => route.id === "rr:stale#0"),
    ).toBe(true);
    expect(readLinks(db).some((link) => link.id === "rrl:stale#0")).toBe(true);
    db.close();
  });

  it("stays safe when analyser tables are missing", () => {
    const db = new Database(":memory:");
    const scanner = new NextjsScanner();
    expect(() => scanner.scan(context(db, projectRoot))).not.toThrow();

    const routes = readRoutes(db);
    expect(routes).toHaveLength(13);
    expect(routes.every((route) => route.component_symbol_id === null)).toBe(
      true,
    );
    db.close();
  });

  it("skips unreadable directories and unreadable source files", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-next-locked-"));
    try {
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ dependencies: { next: "^15.0.0" } }),
      );
      const lockedDir = path.join(root, "app", "locked-dir");
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.writeFileSync(path.join(lockedDir, "page.tsx"), "export default 1;\n");
      const lockedFile = path.join(root, "app", "page.tsx");
      fs.writeFileSync(lockedFile, "export default function HomePage() {}\n");
      fs.chmodSync(lockedDir, 0o000);
      fs.chmodSync(lockedFile, 0o000);

      const db = new Database(":memory:");
      const scanner = new NextjsScanner();
      expect(() => scanner.scan(context(db, root))).not.toThrow();

      const routes = readRoutes(db);
      expect(
        routes.some((route) => route.id === "nx:/app/locked-dir/page.tsx"),
      ).toBe(false);
      const page = routes.find((route) => route.id === "nx:/app/page.tsx");
      expect(page).toBeDefined();
      expect(page?.component_symbol_id).toBeNull();
      db.close();
    } finally {
      const lockedDir = path.join(root, "app", "locked-dir");
      fs.chmodSync(lockedDir, 0o755);
      fs.chmodSync(path.join(root, "app", "page.tsx"), 0o644);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
