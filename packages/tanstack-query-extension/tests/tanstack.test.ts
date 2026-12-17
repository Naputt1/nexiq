import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parseSource } from "@nexiq/extension-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { extractTanStackCalls, normalizeQueryKey } from "../src/extract.js";
import { TanStackQueryScanner } from "../src/scanner.js";

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop() ?? "", { recursive: true, force: true });
  }
});

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tanstack-"));
  tempRoots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function parseOrThrow(source: string) {
  const ast = parseSource(source);
  if (ast === null) {
    throw new Error("parse failed");
  }
  return ast;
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
    new TanStackQueryScanner().scan({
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

describe("extractTanStackCalls", () => {
  it("classifies hooks, factories, and queryClient fetches", () => {
    const calls = extractTanStackCalls(
      parseOrThrow(`
        import { useQuery, useMutation, queryOptions } from "@tanstack/react-query";
        function UserPage({ id }) {
          const query = useQuery({
            queryKey: ["user", id],
            queryFn: () => fetch("/users/" + id).then((r) => r.json()),
          });
          const save = useMutation({ mutationFn: saveUser });
          const opts = useQuery(queryOptions({ queryKey: ["me"], queryFn: fetchMe }));
          queryClient.fetchQuery({ queryKey: ["x"], queryFn: () => api.get("/x") });
          trpc.post.byId.useQuery({ id: 1 });
        }
      `),
    );
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({
      hook: "useQuery",
      tanstackKind: "query",
      queryKey: '["user",{}]',
      enclosingName: "UserPage",
    });
    expect(calls[0]?.queryFn).toMatchObject({ kind: "inline" });
    expect(calls[1]).toMatchObject({
      tanstackKind: "mutation",
      queryFn: { kind: "named", name: "saveUser" },
    });
    expect(calls[2]).toMatchObject({
      queryKey: '["me"]',
      queryFn: { kind: "named", name: "fetchMe" },
    });
    expect(calls[3]).toMatchObject({
      hook: "fetchQuery",
      queryFn: { kind: "inline" },
    });
  });

  it("records factory-object callsites for scanner resolution", () => {
    const calls = extractTanStackCalls(
      parseOrThrow(`
        import { useQuery } from "@tanstack/react-query";
        import { postsQueries } from "./services/posts/queries";
        function PostsPage() {
          const list = useQuery(postsQueries.list());
          const detail = useQuery(postsQueries.detail(1));
          void list; void detail;
          return null;
        }
      `),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      hook: "useQuery",
      tanstackKind: "query",
      queryFn: null,
      enclosingName: "PostsPage",
    });
    expect(calls[0]?.factoryCallNode?.type).toBe("CallExpression");
    expect(calls[1]?.factoryCallNode?.type).toBe("CallExpression");
  });

  it("normalizes query keys positionally", () => {
    const ast = parseOrThrow(`const k = ["a", 1, true, null, { id: 2 }, ["b"]];`);
    // Reuse the public normalizer through a synthetic call instead.
    void ast;
    const calls = extractTanStackCalls(
      parseOrThrow(`
        import { useQuery } from "@tanstack/react-query";
        useQuery({ queryKey: ["a", 1, true, null, { id: 2 }], queryFn: fetchX });
      `),
    );
    expect(calls[0]?.queryKey).toBe('["a",1,true,null,{}]');
    expect(normalizeQueryKey(null)).toBeNull();
  });
});

describe("TanStackQueryScanner", () => {
  it("emits consumers through inline, same-file, and imported queryFns", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@tanstack/react-query": "^5.0.0" },
      }),
      "src/api.ts": `
        export async function fetchUser(id: string) {
          const res = await fetch(\`/users/\${id}\`);
          return res.json();
        }
        export async function createUser(body: unknown) {
          const res = await fetch("/users", { method: "POST", body: JSON.stringify(body) });
          return res.json();
        }
        export const apiClient = {
          getSelf: async () => {
            const res = await fetch("/users/me");
            return res.json();
          },
        };
      `,
      "src/UserPage.tsx": `
        import { useQuery, useMutation } from "@tanstack/react-query";
        import { fetchUser, createUser, apiClient } from "./api";
        export function UserPage({ id }: { id: string }) {
          const user = useQuery({
            queryKey: ["user", id],
            queryFn: () => fetchUser(id),
          });
          const health = useQuery({
            queryKey: ["health"],
            queryFn: () => fetch("/health").then((r) => r.json()),
          });
          const save = useMutation({ mutationFn: createUser });
          const self = useQuery({
            queryKey: ["self"],
            queryFn: () => apiClient.getSelf(),
          });
          void self;
          return null;
        }
      `,
    });
    const rows = scanProject(root);
    const byId = new Map(rows.map((r) => [r.contract_id, r]));
    expect(rows).toHaveLength(4);

    const userRow = byId.get("http::GET::/users/{p1}");
    expect(userRow).toBeDefined();
    expect(userRow).toMatchObject({ role: "consumer", framework: "tanstack-query" });
    expect(
      JSON.parse(userRow?.data_json ?? "{}"),
    ).toMatchObject({
      tanstackKind: "query",
      queryKey: '["user",{}]',
      queryFnSymbol: "fetchUser",
      wrapperDepth: 1,
      httpClient: "fetch",
    });

    const createRow = [...byId.values()].find((r) => r.method === "POST");
    expect(createRow?.path_pattern).toBe("/users");
    expect(JSON.parse(createRow?.data_json ?? "{}")).toMatchObject({
      tanstackKind: "mutation",
      queryFnSymbol: "createUser",
    });

    const healthRow = byId.get("http::GET::/health");
    expect(JSON.parse(healthRow?.data_json ?? "{}")).toMatchObject({
      wrapperDepth: 0,
      queryFnSymbol: null,
    });

    // Imported object-property wrapper: queryFn calls apiClient.getSelf().
    const selfRow = byId.get("http::GET::/users/me");
    expect(selfRow).toBeDefined();
    expect(selfRow).toMatchObject({ role: "consumer", framework: "tanstack-query" });
    expect(JSON.parse(selfRow?.data_json ?? "{}")).toMatchObject({
      tanstackKind: "query",
      queryFnSymbol: "getSelf",
      wrapperDepth: 1,
      crossFileWrapper: true,
      httpClient: "fetch",
    });
  });

  it("resolves query-options factory objects across files", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@tanstack/react-query": "^5.0.0" },
      }),
      "src/services/posts/api.ts": `
        export const postsAPI = {
          getPosts: async () => {
            const response = await fetch("https://jsonplaceholder.typicode.com/posts");
            return response.json();
          },
          getPost: async (id: number) => {
            const response = await fetch(\`https://jsonplaceholder.typicode.com/posts/\${id}\`);
            return response.json();
          },
        };
      `,
      "src/services/posts/queries.ts": `
        import { queryOptions } from "@tanstack/react-query";
        import { postsAPI } from "./api";
        export const postsQueries = {
          all: () => ["posts"] as const,
          list: () =>
            queryOptions({
              queryKey: [...postsQueries.all(), "list"] as const,
              queryFn: () => postsAPI.getPosts(),
            }),
          detail: (id: number) =>
            queryOptions({
              queryKey: [...postsQueries.all(), "detail", id] as const,
              queryFn: () => postsAPI.getPost(id),
            }),
        };
      `,
      "src/PostsPage.tsx": `
        import { useQuery } from "@tanstack/react-query";
        import { postsQueries } from "./services/posts/queries";
        export function PostsPage() {
          const list = useQuery(postsQueries.list());
          const detail = useQuery(postsQueries.detail(1));
          void list; void detail;
          return null;
        }
      `,
    });
    const rows = scanProject(root);
    const byId = new Map(rows.map((r) => [r.contract_id, r]));
    expect(rows).toHaveLength(2);

    const listRow = byId.get("http::GET::/posts");
    expect(listRow).toBeDefined();
    expect(listRow).toMatchObject({ role: "consumer", framework: "tanstack-query" });
    expect(JSON.parse(listRow?.data_json ?? "{}")).toMatchObject({
      tanstackKind: "query",
      queryFnSymbol: "getPosts",
      httpClient: "fetch",
    });

    const detailRow = byId.get("http::GET::/posts/{p1}");
    expect(detailRow).toBeDefined();
    expect(JSON.parse(detailRow?.data_json ?? "{}")).toMatchObject({
      queryFnSymbol: "getPost",
      httpClient: "fetch",
    });
  });

  it("supports projects whose manifest lists react-query (or none)", () => {
    const scanner = new TanStackQueryScanner();
    const withQuery = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@tanstack/react-query": "5" },
      }),
    });
    const without = makeProject({
      "package.json": JSON.stringify({ dependencies: { express: "4" } }),
    });
    const noManifest = makeProject({ "src/index.ts": "export {};" });
    const ctx = (projectRoot: string) =>
      ({ projectRoot, analysisPaths: [projectRoot] }) as never;
    expect(scanner.supported?.(ctx(withQuery))).toBe(true);
    expect(scanner.supported?.(ctx(without))).toBe(false);
    expect(scanner.supported?.(ctx(noManifest))).toBe(true);
  });
});

describe("aliased imports (review fixes)", () => {
  it("extracts aliased hooks via their canonical imported name", () => {
    const calls = extractTanStackCalls(
      parseOrThrow(`
        import { useQuery as uq } from "@tanstack/react-query";
        function Page() {
          return uq({ queryKey: ["u"], queryFn: () => fetch("/users") });
        }
      `),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      hook: "useQuery",
      tanstackKind: "query",
    });
  });
});
