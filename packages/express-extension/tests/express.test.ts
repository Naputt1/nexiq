import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parseSource } from "@nexiq/extension-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { extractExpressRoutes } from "../src/extract.js";
import { ExpressScanner } from "../src/scanner.js";

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop() ?? "", { recursive: true, force: true });
  }
});

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-express-"));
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
    new ExpressScanner().scan({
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

describe("extractExpressRoutes", () => {
  it("finds verb registrations, route chains, and mounts", () => {
    const ast = parseSource(`
      import express from "express";
      const app = express();
      const router = express.Router();
      app.get("/health", healthCheck);
      app.post("/users", (req, res) => { res.json({}); });
      router.route("/users/:id").delete(users.remove);
      app.use("/api", router);
      app.use(sessionMiddleware);
    `);
    expect(ast).not.toBeNull();
    if (ast === null) {
      return;
    }
    const { routes, mounts } = extractExpressRoutes(ast);
    expect(routes).toHaveLength(3);
    expect(routes[0]).toMatchObject({
      method: "GET",
      rawPath: "/health",
      receiver: "app",
      handlerName: "healthCheck",
      handlerKind: "named",
    });
    expect(routes[1]).toMatchObject({
      method: "POST",
      rawPath: "/users",
      handlerKind: "inline",
      handlerName: null,
    });
    expect(routes[2]).toMatchObject({
      method: "DELETE",
      rawPath: "/users/:id",
      receiver: "router",
      handlerKind: "member",
      handlerExpr: "users.remove",
    });
    expect(mounts).toEqual([
      { receiver: "app", prefix: "/api", mountedName: "router" },
    ]);
  });
});

describe("ExpressScanner", () => {
  it("persists mounted providers with fully joined canonical ids", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { express: "^4.19.0" },
      }),
      "src/users.ts": `
        import { Router } from "express";
        export const usersRouter = Router();
        export function getUserList(req, res) { res.json([]); }
        usersRouter.get("/users", getUserList);
        usersRouter.get("/users/:id", (req, res) => res.json({}));
      `,
      "src/app.ts": `
        import express from "express";
        import { usersRouter } from "./users";
        const app = express();
        app.use("/api/v1", usersRouter);
        app.get("/health", (req, res) => res.send("ok"));
      `,
    });
    const rows = scanProject(root);
    const byId = new Map(rows.map((r) => [r.contract_id, r]));
    expect(byId.get("http::GET::/api/v1/users")).toMatchObject({
      method: "GET",
      path_pattern: "/api/v1/users",
      role: "provider",
      framework: "express",
      confidence: 0.9,
    });
    expect(byId.get("http::GET::/api/v1/users/{p1}")).toMatchObject({
      confidence: 0.8,
    });
    expect(
      JSON.parse(
        byId.get("http::GET::/api/v1/users/{p1}")?.data_json ?? "{}",
      ),
    ).toMatchObject({
      mountPrefix: "/api/v1",
      originalPath: "/users/:id",
      syntheticHandler: expect.stringMatching(/^express-handler@\d+$/),
    });
    expect(byId.get("http::GET::/health")).toBeDefined();
  });

  it("resolves NodeNext .js-suffixed imports to .ts files for mounts (#281)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { express: "^4.19.0" },
      }),
      "src/users.ts": `
        import { Router } from "express";
        export const usersRouter = Router();
        export function getUserList(req, res) { res.json([]); }
        usersRouter.get("/users", getUserList);
      `,
      "src/app.ts": `
        import express from "express";
        import { usersRouter } from "./users.js";
        const app = express();
        app.use("/api/v1", usersRouter);
      `,
    });
    const rows = scanProject(root);
    const byId = new Map(rows.map((r) => [r.contract_id, r]));
    expect(byId.get("http::GET::/api/v1/users")).toMatchObject({
      path_pattern: "/api/v1/users",
      role: "provider",
      framework: "express",
    });
    expect(byId.get("http::GET::/users")).toBeUndefined();
  });

  it("joins the prefix for default-imported routers via the target-file receiver", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { express: "^4.19.0" },
      }),
      "src/users.ts": `
        import { Router } from "express";
        const usersRouter = Router();
        export function getUserList(req, res) { res.json([]); }
        usersRouter.get("/users", getUserList);
        export default usersRouter;
      `,
      "src/app.ts": `
        import express from "express";
        import usersRouter from "./users";
        const app = express();
        app.use("/api", usersRouter);
      `,
    });
    const byId = new Map(scanProject(root).map((r) => [r.contract_id, r]));
    expect(byId.get("http::GET::/api/users")).toMatchObject({
      path_pattern: "/api/users",
      role: "provider",
      framework: "express",
    });
    expect(byId.get("http::GET::/users")).toBeUndefined();
  });

  it("emits one row per prefix when a receiver is mounted twice", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { express: "^4.19.0" },
      }),
      "src/app.ts": `
        import express from "express";
        const app = express();
        const r = express.Router();
        r.get("/thing", (req, res) => res.json({}));
        app.use("/v1", r);
        app.use("/v2", r);
      `,
    });
    const ids = scanProject(root).map((r) => r.contract_id);
    expect(ids).toContain("http::GET::/v1/thing");
    expect(ids).toContain("http::GET::/v2/thing");
  });

  it("accumulates nested route() chain prefixes into mounted paths (#297)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { express: "4" } }),
      "src/app.ts": `
        import express from "express";
        const app = express();
        function listUsers(req, res) { res.json([]); }
        app.route("/api").route("/v1").get(listUsers);
      `,
    });
    const ids = scanProject(root).map((r) => r.contract_id);
    expect(ids).toContain("http::GET::/api/v1");
  });

  it("only supports projects whose manifest lists express (or none)", () => {
    const scanner = new ExpressScanner();
    const withExpress = makeProject({
      "package.json": JSON.stringify({ dependencies: { express: "4" } }),
    });
    const without = makeProject({
      "package.json": JSON.stringify({ dependencies: { fastify: "4" } }),
    });
    const noManifest = makeProject({ "src/index.ts": "export {};" });
    const ctx = (projectRoot: string) =>
      ({ projectRoot, analysisPaths: [projectRoot] }) as never;
    expect(scanner.supported?.(ctx(withExpress))).toBe(true);
    expect(scanner.supported?.(ctx(without))).toBe(false);
    expect(scanner.supported?.(ctx(noManifest))).toBe(true);
  });
});
