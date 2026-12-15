import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parseSource } from "@nexiq/extension-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { extractFastifyRoutes } from "../src/extract.js";
import { FastifyScanner } from "../src/scanner.js";

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop() ?? "", { recursive: true, force: true });
  }
});

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-fastify-"));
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
    new FastifyScanner().scan({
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

describe("extractFastifyRoutes", () => {
  it("finds verbs, route() objects, and register() mounts", () => {
    const ast = parseSource(`
      async function usersPlugin(fastify) {
        fastify.get("/users", listUsers);
        fastify.route({ method: ["POST", "PUT"], url: "/users", handler: createUser });
      }
      app.register(usersPlugin, { prefix: "/api/v1" });
    `);
    if (ast === null) {
      throw new Error("parse failed");
    }
    const { routes, mounts } = extractFastifyRoutes(ast);
    expect(routes.map((r) => `${r.method} ${r.rawPath}`)).toEqual([
      "GET /users",
      "POST /users",
      "PUT /users",
    ]);
    expect(routes.map((r) => r.receiver)).toEqual([
      "fastify",
      "fastify",
      "fastify",
    ]);
    expect(mounts).toEqual([
      { receiver: "app", prefix: "/api/v1", mountedName: "usersPlugin" },
    ]);
  });

  it("defaults route() to GET only when method is absent (#296)", () => {
    const ast = parseSource(`
      fastify.route({ method: methodVar, url: "/dyn", handler: h });
      fastify.route({ url: "/plain", handler: h });
      fastify.route({ method: "DELETE", url: "/gone", handler: h });
    `);
    if (ast === null) {
      throw new Error("parse failed");
    }
    const { routes } = extractFastifyRoutes(ast);
    expect(routes.map((r) => `${r.method} ${r.rawPath}`)).toEqual([
      "GET /plain",
      "DELETE /gone",
    ]);
  });
});

describe("FastifyScanner", () => {
  it("persists register-mounted plugin providers with joined canonical ids", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { fastify: "^4.28.0" },
      }),
      "src/users.ts": `
        import fp from "fastify-plugin";
        export function listUsers(req, reply) { reply.send([]); }
        export function createUser(req, reply) { reply.send({}); }
        export const usersPlugin = fp(async (fastify) => {
          fastify.get("/users", listUsers);
          fastify.route({ method: ["POST", "PUT"], url: "/users", handler: createUser });
        });
      `,
      "src/app.ts": `
        import Fastify from "fastify";
        import { usersPlugin } from "./users.js";
        const app = Fastify();
        app.register(usersPlugin, { prefix: "/api/v1" });
        app.get("/health", async () => ({}));
      `,
    });
    const rows = scanProject(root);
    const byId = new Map(rows.map((r) => [r.contract_id, r]));
    expect(byId.get("http::GET::/api/v1/users")).toMatchObject({
      method: "GET",
      path_pattern: "/api/v1/users",
      role: "provider",
      framework: "fastify",
      confidence: 0.9,
    });
    expect(byId.get("http::POST::/api/v1/users")).toBeDefined();
    expect(byId.get("http::PUT::/api/v1/users")).toBeDefined();
    expect(byId.get("http::GET::/health")).toBeDefined();
    expect(byId.get("http::GET::/users")).toBeUndefined();
  });

  it("only supports projects whose manifest lists fastify (or none)", () => {
    const withDep = makeProject({
      "package.json": JSON.stringify({ dependencies: { fastify: "^4.0.0" } }),
    });
    const withoutDep = makeProject({
      "package.json": JSON.stringify({ dependencies: { react: "^19.0.0" } }),
    });
    const scanner = new FastifyScanner();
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
