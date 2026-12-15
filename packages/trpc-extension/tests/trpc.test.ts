import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parseSource } from "@nexiq/extension-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractTrpcConsumers,
  extractTrpcProviders,
} from "../src/extract.js";
import { TrpcScanner } from "../src/scanner.js";

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop() ?? "", { recursive: true, force: true });
  }
});

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-trpc-"));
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
  role: string;
  framework: string;
  confidence: number;
  file_path: string | null;
  data_json: string | null;
}

function scanProject(root: string): EndpointTestRow[] {
  const db = new Database(":memory:");
  try {
    new TrpcScanner().scan({
      db,
      projectRoot: root,
      analysisPaths: [root],
    } as never);
    return db
      .prepare(
        "SELECT contract_id, role, framework, confidence, file_path, data_json FROM endpoint_contracts ORDER BY contract_id, role",
      )
      .all() as EndpointTestRow[];
  } finally {
    db.close();
  }
}

describe("extractTrpcProviders", () => {
  it("expands nested same-file routers to leaf procedures", () => {
    const extraction = extractTrpcProviders(
      parseOrThrow(`
        import { initTRPC } from "@trpc/server";
        const t = initTRPC.create();
        const publicProcedure = t.procedure;
        export const postRouter = createTRPCRouter({
          byId: publicProcedure.input(z.object({ id: z.number() })).query(({ input }) => input),
          create: publicProcedure.mutation(() => null),
          meta: { flag: publicProcedure.query(() => true) },
        });
        export const appRouter = createTRPCRouter({
          post: postRouter,
          health: publicProcedure.query(() => "ok"),
        });
      `),
    );
    const byPath = new Map(
      extraction.providers.map((hit) => [hit.path.join("."), hit]),
    );
    expect(byPath.get("post.byId")?.procedureType).toBe("query");
    expect(byPath.get("post.create")?.procedureType).toBe("mutation");
    expect(byPath.get("post.meta.flag")?.procedureType).toBe("query");
    expect(byPath.get("health")?.procedureType).toBe("query");
    expect(extraction.unresolved).toEqual([]);
  });

  it("reports imported routers as unresolved refs with their prefix", () => {
    const extraction = extractTrpcProviders(
      parseOrThrow(`
        import { postRouter } from "./post";
        export const appRouter = createTRPCRouter({ post: postRouter });
      `),
    );
    expect(extraction.providers).toEqual([]);
    expect(extraction.unresolved).toHaveLength(1);
    expect(extraction.unresolved[0]).toMatchObject({
      name: "postRouter",
      prefix: ["post"],
    });
  });

  it("detects const router = t.router factory aliases (official example style)", () => {
    const extraction = extractTrpcProviders(
      parseOrThrow(`
        import { initTRPC } from "@trpc/server";
        const t = initTRPC.context().create();
        const router = t.router;
        const publicProcedure = t.procedure;
        const postRouter = router({
          createPost: t.procedure.input(z.object({})).mutation(() => null),
          listPosts: publicProcedure.query(() => []),
        });
        const appRouter = router({
          post: postRouter,
          hello: publicProcedure.query(() => "hi"),
          admin: router({
            secret: publicProcedure.query(() => "sauce"),
          }),
        });
      `),
    );
    const byPath = new Map(
      extraction.providers.map((hit) => [hit.path.join("."), hit]),
    );
    expect(byPath.get("post.createPost")?.procedureType).toBe("mutation");
    expect(byPath.get("post.listPosts")?.procedureType).toBe("query");
    expect(byPath.get("hello")?.procedureType).toBe("query");
    expect(byPath.get("admin.secret")?.procedureType).toBe("query");
    // The composed sub-router (postRouter) must not also emit
    // standalone providers at unprefixed paths.
    expect([...byPath.keys()].sort()).toEqual([
      "admin.secret",
      "hello",
      "post.createPost",
      "post.listPosts",
    ]);
    expect(extraction.unresolved).toEqual([]);
  });

  it("detects an imported router factory alias", () => {
    const extraction = extractTrpcProviders(
      parseOrThrow(`
        import { router, publicProcedure } from "~/server/trpc";
        export const appRouter = router({
          greeting: publicProcedure.query(() => "hi"),
        });
      `),
    );
    expect(extraction.providers).toHaveLength(1);
    expect(extraction.providers[0]).toMatchObject({
      path: ["greeting"],
      procedureType: "query",
      rootVar: "appRouter",
    });
  });
});

describe("extractTrpcConsumers", () => {
  it("matches proxy chains and ignores bare TanStack hooks", () => {
    const hits = extractTrpcConsumers(
      parseOrThrow(`
        function PostPage({ id }) {
          const post = trpc.post.byId.useQuery({ id });
          const created = client.post.create.mutate({ title: "x" });
          const plain = useQuery({ queryKey: ["post"] });
          const greeting = useQuery(trpc.greeting.queryOptions({ name: "x" }));
          return null;
        }
      `),
    );
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({
      path: ["post", "byId"],
      terminal: "useQuery",
      enclosingName: "PostPage",
    });
    expect(hits[1]).toMatchObject({
      path: ["post", "create"],
      terminal: "mutate",
    });
    expect(hits[2]).toMatchObject({
      path: ["greeting"],
      terminal: "queryOptions",
    });
  });

  it("ignores chains whose root is not a tRPC client (#295)", () => {
    const hits = extractTrpcConsumers(
      parseOrThrow(`
        function Page() {
          const a = something.deep.chain.useQuery();
          const b = trpc.post.byId.useQuery({ id: 1 });
          return null;
        }
      `),
    );
    expect(hits.map((hit) => hit.path)).toEqual([["post", "byId"]]);
  });
});

describe("TrpcScanner", () => {
  it("composes cross-file routers and pairs with consumers by id", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@trpc/server": "^11.0.0", "@trpc/client": "^11.0.0" },
      }),
      "src/server/post.ts": `
        import { initTRPC } from "@trpc/server";
        const t = initTRPC.create();
        export const postRouter = createTRPCRouter({
          byId: t.procedure.query(() => null),
          create: t.procedure.mutation(() => null),
        });
      `,
      "src/server/router.ts": `
        import { initTRPC } from "@trpc/server";
        import { postRouter } from "./post";
        const t = initTRPC.create();
        export const appRouter = createTRPCRouter({
          post: postRouter,
          health: t.procedure.query(() => "ok"),
        });
      `,
      "src/PostPage.tsx": `
        function PostPage({ id }: { id: number }) {
          const post = trpc.post.byId.useQuery({ id });
          return null;
        }
      `,
    });

    const rows = scanProject(root);
    expect(rows).toHaveLength(4);

    const providers = rows.filter((row) => row.role === "provider");
    const consumers = rows.filter((row) => row.role === "consumer");
    expect(providers.map((row) => row.contract_id)).toEqual([
      "trpc::health",
      "trpc::post.byId",
      "trpc::post.create",
    ]);
    expect(consumers.map((row) => row.contract_id)).toEqual([
      "trpc::post.byId",
    ]);

    const byIdProvider = providers.find(
      (row) => row.contract_id === "trpc::post.byId",
    );
    expect(byIdProvider).toMatchObject({
      framework: "trpc",
      confidence: 0.85,
      file_path: "/src/server/post.ts",
    });
    expect(JSON.parse(byIdProvider?.data_json ?? "{}")).toMatchObject({
      procedureType: "query",
      composedDepth: 1,
    });

    const healthProvider = providers.find(
      (row) => row.contract_id === "trpc::health",
    );
    expect(healthProvider?.confidence).toBe(0.9);
  });

  it("composes cross-file routers through aliased imports (#295)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@trpc/server": "^11.0.0" },
      }),
      "src/server/post.ts": `
        import { initTRPC } from "@trpc/server";
        const t = initTRPC.create();
        export const postRouter = createTRPCRouter({
          byId: t.procedure.query(() => null),
        });
      `,
      "src/server/router.ts": `
        import { initTRPC } from "@trpc/server";
        import { postRouter as posts } from "./post";
        const t = initTRPC.create();
        export const appRouter = createTRPCRouter({
          post: posts,
          health: t.procedure.query(() => "ok"),
        });
      `,
    });
    const ids = scanProject(root)
      .filter((row) => row.role === "provider")
      .map((row) => row.contract_id);
    expect(ids).toContain("trpc::post.byId");
    expect(ids).toContain("trpc::health");
  });

  it("does not compose imported names the target file does not export (#295)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@trpc/server": "^11.0.0" },
      }),
      "src/server/post.ts": `
        import { initTRPC } from "@trpc/server";
        const t = initTRPC.create();
        export const postRouter = createTRPCRouter({
          byId: t.procedure.query(() => null),
        });
      `,
      "src/server/router.ts": `
        import { initTRPC } from "@trpc/server";
        import { missingRouter } from "./post";
        const t = initTRPC.create();
        export const appRouter = createTRPCRouter({
          post: missingRouter,
          health: t.procedure.query(() => "ok"),
        });
      `,
    });
    const ids = scanProject(root)
      .filter((row) => row.role === "provider")
      .map((row) => row.contract_id);
    // No composed path is minted for the unresolvable import; the
    // sub-router file's own standalone root emission remains.
    expect(ids).not.toContain("trpc::post.byId");
    expect(ids).toEqual(expect.arrayContaining(["trpc::health"]));
  });

  it("gates on the manifest when one exists", () => {
    const scanner = new TrpcScanner();
    const withTrpc = makeProject({
      "package.json": JSON.stringify({ dependencies: { "@trpc/server": "^11" } }),
    });
    const without = makeProject({
      "package.json": JSON.stringify({ dependencies: { express: "^4" } }),
    });
    expect(scanner.supported({ projectRoot: withTrpc } as never)).toBe(true);
    expect(scanner.supported({ projectRoot: without } as never)).toBe(false);
  });

  it("detects tRPC deps in workspace member manifests", () => {
    const scanner = new TrpcScanner();
    const npmWorkspace = makeProject({
      "package.json": JSON.stringify({
        workspaces: ["client", "server"],
        devDependencies: { typescript: "^5" },
      }),
      "server/package.json": JSON.stringify({
        dependencies: { "@trpc/server": "^11" },
      }),
      "client/package.json": JSON.stringify({
        dependencies: { react: "^19" },
      }),
    });
    expect(scanner.supported({ projectRoot: npmWorkspace } as never)).toBe(
      true,
    );

    const pnpmWorkspace = makeProject({
      "package.json": JSON.stringify({ private: true }),
      "pnpm-workspace.yaml":
        "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
      "apps/web/package.json": JSON.stringify({
        dependencies: { "@trpc/client": "^11" },
      }),
    });
    expect(scanner.supported({ projectRoot: pnpmWorkspace } as never)).toBe(
      true,
    );
  });
});
