import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { extractOperations, hasSpecMarker } from "../src/extract.js";
import { OpenApiScanner } from "../src/scanner.js";

const JSON_SPEC = JSON.stringify({
  openapi: "3.0.0",
  info: { title: "Users", version: "1.0.0" },
  paths: {
    "/users/{id}": {
      get: {
        operationId: "getUser",
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/User" },
              },
            },
          },
          "404": { description: "missing" },
        },
      },
      delete: {
        responses: { "204": { description: "gone" } },
      },
    },
    "/users": {
      post: {
        operationId: "createUser",
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateUserRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/User" },
              },
            },
          },
        },
      },
    },
    "/health": {
      parameters: [{ name: "x", in: "query", schema: { type: "string" } }],
    },
  },
});

const YAML_SPEC = `openapi: 3.0.0
info:
  title: Pets
  version: '1'
paths:
  /pets:
    get:
      operationId: listPets
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Pet'
    post:
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/NewPet'
      responses:
        '201':
          description: created
servers:
  - url: http://example.com
`;

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop() ?? "", { recursive: true, force: true });
  }
});

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-openapi-"));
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
  source: string;
  framework: string;
  symbol_id: string | null;
  confidence: number;
  data_json: string | null;
}

describe("extractOperations (json)", () => {
  it("reads operations with schema refs and status codes; ignores non-operation keys", () => {
    const operations = extractOperations(JSON_SPEC, "json");
    expect(operations).toHaveLength(3);

    const get = operations.find((o) => o.method === "GET" && o.path === "/users/{id}");
    expect(get).toMatchObject({
      operationId: "getUser",
      responseType: "User",
      statusCodes: [200, 404],
    });
    expect(get?.requestType).toBeUndefined();

    const post = operations.find((o) => o.method === "POST");
    expect(post).toMatchObject({
      operationId: "createUser",
      requestType: "CreateUserRequest",
      responseType: "User",
      statusCodes: [201],
    });
  });

  it("returns [] for non-spec JSON", () => {
    expect(extractOperations('{"name":"pkg"}', "json")).toEqual([]);
    expect(extractOperations("{not json", "json")).toEqual([]);
    expect(hasSpecMarker('{"name":"pkg"}', "json")).toBe(false);
    expect(hasSpecMarker(JSON_SPEC, "json")).toBe(true);
  });
});

describe("extractOperations (yaml)", () => {
  it("reads operations with section-scoped schema refs", () => {
    const operations = extractOperations(YAML_SPEC, "yaml");
    expect(operations).toHaveLength(2);

    const get = operations.find((o) => o.method === "GET");
    expect(get).toMatchObject({
      path: "/pets",
      operationId: "listPets",
      responseType: "Pet",
      statusCodes: [200],
    });

    const post = operations.find((o) => o.method === "POST");
    expect(post).toMatchObject({
      requestType: "NewPet",
      statusCodes: [201],
    });
    expect(post?.responseType).toBeUndefined();
  });

  it("returns [] without an openapi/swagger marker", () => {
    expect(extractOperations("foo: bar\npaths:\n  /x:\n", "yaml")).toEqual([]);
    expect(hasSpecMarker(YAML_SPEC, "yaml")).toBe(true);
  });
});

describe("OpenApiScanner", () => {
  it("persists provider contracts from json and yaml specs, ignoring other files", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "fixture", private: true }),
      "api/openapi.json": JSON_SPEC,
      "api/pets.yaml": YAML_SPEC,
      "api/other.json": '{"hello":"world"}',
      "src/index.ts": "export const x = 1;\n",
    });
    const db = new Database(":memory:");
    const scanner = new OpenApiScanner();
    expect(scanner.supported({ db, projectRoot: root })).toBe(true);

    scanner.scan({ db, projectRoot: root });
    const rows = db
      .prepare("SELECT * FROM endpoint_contracts ORDER BY contract_id")
      .all() as EndpointTestRow[];

    expect(rows.map((r) => r.contract_id)).toEqual([
      "http::DELETE::/users/{p1}",
      "http::GET::/pets",
      "http::GET::/users/{p1}",
      "http::POST::/pets",
      "http::POST::/users",
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        source: "openapi",
        framework: "openapi",
        symbol_id: null,
      });
    }
    const getUser = rows.find((r) => r.contract_id === "http::GET::/users/{p1}");
    expect(getUser?.confidence).toBe(0.9);
    expect(JSON.parse(getUser?.data_json ?? "{}")).toMatchObject({
      operationId: "getUser",
      responseType: "User",
      statusCodes: [200, 404],
      schemaSource: "extracted",
    });
    const listPets = rows.find((r) => r.contract_id === "http::GET::/pets");
    expect(listPets?.confidence).toBe(0.95);
    db.close();
  });

  it("is unsupported and writes no rows when no spec exists", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "fixture" }),
    });
    const db = new Database(":memory:");
    const scanner = new OpenApiScanner();
    expect(scanner.supported({ db, projectRoot: root })).toBe(false);
    scanner.scan({ db, projectRoot: root });
    const count = db
      .prepare("SELECT COUNT(*) AS n FROM endpoint_contracts")
      .get() as { n: number };
    expect(count.n).toBe(0);
    db.close();
  });

  it("re-scanning replaces openapi rows instead of duplicating", () => {
    const root = makeProject({ "openapi.json": JSON_SPEC });
    const db = new Database(":memory:");
    const scanner = new OpenApiScanner();
    scanner.scan({ db, projectRoot: root });
    scanner.scan({ db, projectRoot: root });
    const count = db
      .prepare("SELECT COUNT(*) AS n FROM endpoint_contracts")
      .get() as { n: number };
    expect(count.n).toBe(3);
    db.close();
  });
});
