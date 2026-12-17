import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parseSource } from "@nexiq/extension-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { extractHonoRoutes } from "../src/extract.js";
import { HonoScanner } from "../src/scanner.js";

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop() ?? "", { recursive: true, force: true });
  }
});

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-hono-"));
  tempRoots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

interface EndpointTestRow {
  contract_id: string;
  method: string | null;
  path_pattern: string | null;
  role: string;
  framework: string;
  confidence: number;
  data_json: string | null;
}

function scanProject(root: string): EndpointTestRow[] {
  const db = new Database(":memory:");
  try {
    new HonoScanner().scan({
      db,
      projectRoot: root,
      analysisPaths: [root],
    } as never);
    return db
      .prepare(
        "SELECT contract_id, method, path_pattern, role, framework, confidence, data_json FROM endpoint_contracts ORDER BY contract_id",
      )
      .all() as EndpointTestRow[];
  } finally {
    db.close();
  }
}

describe("extractHonoRoutes", () => {
  it("finds verbs, basePath prefixes, on() methods, and route() mounts", () => {
    const ast = parseSource(`
      import { Hono } from "hono";
      const api = new Hono().basePath("/v1");
      api.get("/users", listUsers);
      api.on("DELETE", "/users/:id", removeUser);
      const app = new Hono();
      app.route("/api", api);
      app.get("/health", (c) => c.text("ok"));
    `);
    if (ast === null) {
      throw new Error("parse failed");
    }
    const { routes, mounts } = extractHonoRoutes(ast);
    expect(routes.map((r) => `${r.method} ${r.rawPath}`)).toEqual([
      "GET /v1/users",
      "DELETE /v1/users/:id",
      "GET /health",
    ]);
    expect(mounts).toEqual([
      { receiver: "app", prefix: "/api", mountedName: "api" },
    ]);
  });
});

describe("HonoScanner", () => {
  it("persists mounted providers with fully joined canonical ids", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { hono: "^4.6.0" },
      }),
      "src/api.ts": `
        import { Hono } from "hono";
        export const api = new Hono().basePath("/v1");
        export function listUsers(c) { return c.json([]); }
        api.get("/users", listUsers);
        api.delete("/users/:id", (c) => c.json({}));
      `,
      "src/app.ts": `
        import { Hono } from "hono";
        import { api } from "./api.js";
        const app = new Hono();
        app.route("/api", api);
        app.get("/health", (c) => c.text("ok"));
      `,
    });
    const rows = scanProject(root);
    const byId = new Map(rows.map((r) => [r.contract_id, r]));
    expect(byId.get("http::GET::/api/v1/users")).toMatchObject({
      method: "GET",
      path_pattern: "/api/v1/users",
      role: "provider",
      framework: "hono",
      confidence: 0.9,
    });
    expect(byId.get("http::DELETE::/api/v1/users/{p1}")).toBeDefined();
    expect(byId.get("http::GET::/health")).toBeDefined();
    expect(byId.get("http::GET::/v1/users")).toBeUndefined();
  });

  it("accumulates nested route() chain prefixes into mounted paths (#297)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { hono: "^4.0.0" } }),
      "src/app.ts": `
        import { Hono } from "hono";
        const app = new Hono();
        function listUsers(c) { return c.json([]); }
        app.route("/api").route("/v1").get("/users", listUsers);
      `,
    });
    const ids = scanProject(root).map((r) => r.contract_id);
    expect(ids).toContain("http::GET::/api/v1/users");
  });

  it("only supports projects whose manifest lists hono (or none)", () => {
    const withDep = makeProject({
      "package.json": JSON.stringify({ dependencies: { hono: "^4.0.0" } }),
    });
    const withoutDep = makeProject({
      "package.json": JSON.stringify({ dependencies: { react: "^19.0.0" } }),
    });
    const scanner = new HonoScanner();
    expect(
      scanner.supported({
        projectRoot: withDep,
        analysisPaths: [withDep],
      } as never),
    ).toBe(true);
    expect(
      scanner.supported({
        projectRoot: withoutDep,
        analysisPaths: [withoutDep],
      } as never),
    ).toBe(false);
  });
});
