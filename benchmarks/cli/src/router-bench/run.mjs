// Bench router scanners against independent baselines (see RESULTS.md).
// Usage: node run.mjs  (requires built CLI + corpora, see README.md)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const req = createRequire(path.join(repoRoot, "packages/analyser/package.json"));
const parser = req("@babel/parser");
const traverseMod = req("@babel/traverse");
const traverse = traverseMod.default ?? traverseMod;

const SKIP_DIRS = new Set(["node_modules", ".nexiq", ".git", "dist", "build", ".next"]);
const SRC_RE = /\.(tsx?|jsx?)$/;

function walkFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(path.join(dir, e.name));
      } else if (SRC_RE.test(e.name)) {
        out.push(path.join(dir, e.name));
      }
    }
  }
  return out;
}

function segments(p) {
  return p
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => {
      if (s === "*") return "*";
      if (s.startsWith(":") || s.startsWith("$") || s.startsWith("{") || s.startsWith("[")) return "{}";
      return s;
    });
}
function normalize(p) {
  if (typeof p !== "string" || p.length === 0) return null;
  let s = p.trim();
  if (s === "__root__" || s === "__root") return null;
  if (!s.startsWith("/")) s = "/" + s;
  const segs = segments(s);
  return "/" + segs.join("/");
}
function joinPaths(a, b) {
  if (!b) return a || "/";
  if (b.startsWith("/")) return b;
  if (!a || a === "/") return "/" + b;
  return a.replace(/\/$/, "") + "/" + b;
}
function strVal(node) {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral")
    // Interpolations become :param placeholders (normalized to {} later),
    // so `${match.url}/messaging` still counts as a declared route.
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join(":param");
  return null;
}
function parseFile(file) {
  const code = fs.readFileSync(file, "utf8");
  if (code.length > 2_000_000) return null;
  try {
    return parser.parse(code, {
      sourceType: "module",
      plugins: ["typescript", "jsx"],
      errorRecovery: true,
    });
  } catch {
    return null;
  }
}
function walkNode(node, fn) {
  if (!node || typeof node.type !== "string") return;
  fn(node);
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === "string") walkNode(c, fn);
    } else if (v && typeof v.type === "string") walkNode(v, fn);
  }
}

// Independent React Router truth: JSX <Route> trees + data-router arrays.
function truthReactRouter(root) {
  const paths = new Set();
  const addObj = (obj, parent) => {
    if (!obj || obj.type !== "ObjectExpression") return;
    let own = null;
    let index = false;
    let children = null;
    for (const p of obj.properties) {
      if (p.type !== "ObjectProperty") continue;
      const k = p.key.type === "Identifier" ? p.key.name : p.key.value;
      if (k === "path") own = strVal(p.value);
      if (k === "index" && p.value.type === "BooleanLiteral" && p.value.value) index = true;
      if (k === "children" && p.value.type === "ArrayExpression") children = p.value.elements;
    }
    const full = index ? parent : joinPaths(parent, own ?? "");
    if (own !== null || index) paths.add(full);
    for (const c of children ?? []) addObj(c, full);
  };
  for (const file of walkFiles(root)) {
    const ast = parseFile(file);
    if (!ast) continue;
    const visitJsx = (node, stack) => {
      if (!node || typeof node.type !== "string") return;
      let pushed = false;
      if (node.type === "JSXElement") {
        const name = node.openingElement.name;
        const elName = name.type === "JSXIdentifier" ? name.name : null;
        if (elName === "Route") {
          let own = null;
          let index = false;
          for (const a of node.openingElement.attributes) {
            if (a.type !== "JSXAttribute") continue;
            if (a.name.name === "path") {
              if (a.value?.type === "StringLiteral") own = a.value.value;
              else if (a.value?.type === "JSXExpressionContainer") own = strVal(a.value.expression);
            }
            if (a.name.name === "index") index = true;
          }
          const parent = stack.length ? stack[stack.length - 1] : "/";
          // A template starting with an interpolation (`${match.url}/x`)
          // denotes a runtime-absolute prefix, not a relative segment:
          // do not parent-join it onto the enclosing route.
          const full = index
            ? parent
            : own !== null && own.startsWith(":param")
              ? "/" + own
              : joinPaths(parent, own ?? "");
          if (own !== null || index) paths.add(full);
          stack.push(full);
          pushed = true;
        }
      }
      if (node.type === "CallExpression") {
        const callee = node.callee;
        const cname = callee.type === "Identifier" ? callee.name : null;
        if (cname && ["createBrowserRouter", "createHashRouter", "createMemoryRouter", "useRoutes"].includes(cname)) {
          const arg = node.arguments[0];
          if (arg?.type === "ArrayExpression") for (const el of arg.elements) addObj(el, "/");
        }
      }
      for (const key of Object.keys(node)) {
        const v = node[key];
        if (Array.isArray(v)) {
          for (const c of v) if (c && typeof c.type === "string") visitJsx(c, stack);
        } else if (v && typeof v.type === "string") visitJsx(v, stack);
      }
      if (pushed) stack.pop();
    };
    visitJsx(ast.program, []);
  }
  return paths;
}

// Independent TanStack file-based truth: committed routeTree.gen.ts fullPath keys.
function truthTanStackGen(root) {
  const gen = path.join(root, "src/routeTree.gen.ts");
  if (!fs.existsSync(gen)) return null;
  const code = fs.readFileSync(gen, "utf8");
  const start = code.indexOf("interface FileRoutesByFullPath");
  const seg = start >= 0 ? code.slice(start, start + 20000) : code;
  const body = seg.slice(0, seg.indexOf("\n}"));
  const paths = new Set();
  for (const m of body.matchAll(/'([^']+)'\s*:/g)) paths.add(m[1]);
  for (const m of body.matchAll(/"([^"]+)"\s*:/g)) paths.add(m[1]);
  return paths;
}

// Independent TanStack code-based truth: createRoute({path, getParentRoute}).
function truthTanStackCode(root) {
  const byVar = new Map(); // varName -> {path, parentVar}
  let rootVar = null;
  for (const file of walkFiles(root)) {
    const ast = parseFile(file);
    if (!ast) continue;
    walkNode(ast.program, (node) => {
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init?.type === "CallExpression") {
        const callee = node.init.callee;
        const cname = callee.type === "Identifier" ? callee.name : null;
        if (cname === "createRootRoute") { rootVar = node.id.name; byVar.set(node.id.name, { path: "", parentVar: null }); }
        if (cname === "createRoute") {
          const arg = node.init.arguments[0];
          let p = null, parentVar = null;
          if (arg?.type === "ObjectExpression") {
            for (const prop of arg.properties) {
              if (prop.type !== "ObjectProperty") continue;
              const k = prop.key.type === "Identifier" ? prop.key.name : prop.key.value;
              if (k === "path") p = strVal(prop.value);
              if (k === "getParentRoute" && prop.value?.type === "ArrowFunctionExpression") {
                const b = prop.value.body;
                if (b?.type === "Identifier") parentVar = b.name;
              }
            }
          }
          byVar.set(node.id.name, { path: p ?? "", parentVar });
        }
      }
    });
  }
  const resolve = (v, seen) => {
    if (!v || seen.has(v)) return "/";
    seen.add(v);
    const e = byVar.get(v);
    if (!e) return "/";
    const parent = e.parentVar ? resolve(e.parentVar, seen) : "/";
    return joinPaths(parent, e.path);
  };
  const paths = new Set();
  for (const [v] of byVar) if (v !== rootVar) paths.add(resolve(v, new Set()));
  return paths;
}

function metrics(actual, truth) {
  const A = new Set([...actual].map(normalize).filter(Boolean));
  const T = new Set([...truth].map(normalize).filter(Boolean));
  const hit = [...T].filter((t) => A.has(t)).length;
  const recall = T.size ? hit / T.size : 0;
  const precision = A.size ? hit / A.size : 0;
  const missed = [...T].filter((t) => !A.has(t)).sort();
  const extra = [...A].filter((a) => !T.has(a)).sort();
  return { actual: A.size, truth: T.size, recall, precision, missed, extra };
}

async function benchCorpus(client, cfg) {
  const t0 = Date.now();
  const cfgPath = path.join(cfg.root, "nexiq.config.json");
  // The corpus may be a real checkout with its own nexiq.config.json:
  // back it up and restore it verbatim instead of clobbering/deleting it.
  let priorConfig = null;
  try { priorConfig = fs.readFileSync(cfgPath, "utf8"); } catch {}
  const bar = cfg.bar ?? 0.95;
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({ extensions: [cfg.pkg] }));
    const open = await client.callTool({ name: "find_entity", arguments: { projectPath: cfg.root, query: cfg.query, limit: 1 } });
    const openMs = Date.now() - t0;
    const tools = (await client.listTools()).tools.map((t) => t.name);
    const toolName = `${cfg.extId}_get_routes`;
    if (!tools.includes(toolName)) {
      return { name: cfg.name, bar, error: `tool ${toolName} not registered; available: ${tools.filter((t) => t.includes("routes")).join(",")}` };
    }
    const res = await client.callTool({ name: toolName, arguments: { projectPath: cfg.root } });
    const data = res.structuredContent ?? JSON.parse(res.content?.[0]?.text ?? "{}");
    const rows = data.routes ?? [];
    if (rows.length && !cfg.dumped) {
      console.log(`[dump ${cfg.name}] first row keys: ${Object.keys(rows[0]).join(",")}`);
      console.log(`[dump ${cfg.name}] first row: ${JSON.stringify(rows[0]).slice(0, 400)}`);
      cfg.dumped = true;
    }
    const actual = rows.map((r) => r.path_pattern ?? r.pathPattern ?? r.path ?? r.pattern).filter(Boolean);
    const truth = cfg.truth === "gen" ? truthTanStackGen(cfg.root)
      : cfg.truth === "code" ? truthTanStackCode(cfg.root)
      : truthReactRouter(cfg.root);
    if (!truth) return { name: cfg.name, bar, error: "no truth extracted", actual: actual.length, openMs, links: data.link_total };
    const m = metrics(actual, truth);
    return { name: cfg.name, bar, openMs, links: data.link_total ?? null, actualPaths: [...new Set(actual)].sort(), ...m };
  } finally {
    try {
      if (priorConfig === null) fs.unlinkSync(cfgPath);
      else fs.writeFileSync(cfgPath, priorConfig);
    } catch {}
  }
}

async function main() {
  // RR framework-mode fixture: expected gap demo.
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-rrfx-"));
  const mk = (rel, body) => {
    const p = path.join(fx, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  mk("package.json", JSON.stringify({ name: "rrfx", dependencies: { "react-router": "^7.0.0" } }));
  mk("app/root.tsx", "export default function Root() { return <div/>; }\n");
  mk("app/routes/_index.tsx", "export default function Home() { return <div/>; }\n");
  mk("app/routes/dashboard.tsx", "export default function Dashboard() { return <div/>; }\n");
  mk("app/routes/users.$id.tsx", "export default function User() { return <div/>; }\n");
  mk("app/routes.ts", [
    'import { type RouteConfig, route, index } from "@react-router/dev/routes";',
    "export default [index('routes/_index.tsx'), route('dashboard', 'routes/dashboard.tsx'), route('users/:id', 'routes/users.$id.tsx')] satisfies RouteConfig;",
    "",
  ].join("\n"));

  const corpora = [
    { name: "nexiq-ui (RR v7 JSX)", root: "/Users/naputt/code/nexiq/nexiq-ui", extId: "react-router-extension", pkg: "@nexiq/react-router-extension", query: "App", truth: "rr" },
    { name: "mattermost (RR v5 Switch)", root: path.join(repoRoot, "benchmarks/projects/large"), extId: "react-router-extension", pkg: "@nexiq/react-router-extension", query: "PostList", truth: "rr", bar: 0.9 },
    { name: "tanstack basic-file-based", root: path.join(repoRoot, "benchmarks/projects/tanstack-router/examples/react/basic-file-based"), extId: "tanstack-extension", pkg: "@nexiq/tanstack-extension", query: "App", truth: "gen" },
    { name: "tanstack kitchen-sink-file-based", root: path.join(repoRoot, "benchmarks/projects/tanstack-router/examples/react/kitchen-sink-file-based"), extId: "tanstack-extension", pkg: "@nexiq/tanstack-extension", query: "App", truth: "gen" },
    { name: "tanstack basic (code-based)", root: path.join(repoRoot, "benchmarks/projects/tanstack-router/examples/react/basic"), extId: "tanstack-extension", pkg: "@nexiq/tanstack-extension", query: "App", truth: "code" },
    { name: "tanstack kitchen-sink (code-based)", root: path.join(repoRoot, "benchmarks/projects/tanstack-router/examples/react/kitchen-sink"), extId: "tanstack-extension", pkg: "@nexiq/tanstack-extension", query: "App", truth: "code" },
    { name: "RR v7 framework-mode fixture (gap demo)", root: fx, extId: "react-router-extension", pkg: "@nexiq/react-router-extension", query: "Home", truth: "hand" },
  ];
  corpora[corpora.length - 1].truthSet = new Set(["/", "/dashboard", "/users/:id"]);

  const transport = new StdioClientTransport({
    command: "node",
    args: [path.join(repoRoot, "packages/cli/dist/cli.js"), "start", "--foreground", "--port", "3198"],
    env: {
      ...process.env,
      NODE_ENV: "development",
      NEXIQ_TOOL_PROFILE: "full",
      NEXIQ_ANALYSIS_HEAP_MB: "4096",
      NEXIQ_WORKER_HEAP_MB: "2048",
    },
    stderr: "inherit",
  });
  const client = new Client({ name: "router-bench", version: "0.0.1" });
  await client.connect(transport);
  const results = [];
  for (const cfg of corpora) {
    console.log(`\n=== ${cfg.name} ===`);
    try {
      const r = cfg.truth === "hand" ? await benchCorpus(client, { ...cfg, truth: "rr" }) : await benchCorpus(client, cfg);
      // hand fixture: truth script finds nothing (no JSX/code routes) — replace with declared set
      if (cfg.truth === "hand" && r && !r.error) {
        const m = metrics(new Set(r.actualPaths ?? []), cfg.truthSet);
        Object.assign(r, m);
      }
      results.push(r);
      console.log(JSON.stringify(r, null, 1)?.slice(0, 3000));
    } catch (e) {
      results.push({ name: cfg.name, error: String(e?.message ?? e) });
      console.log("ERROR", e?.message ?? e);
    }
  }
  const out = path.join(os.tmpdir(), "router-bench-results.json");
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  console.log("\nWrote", out);
  await client.close().catch(() => {});
  const failures = results.filter(
    (r) =>
      r.error ||
      (r.recall ?? 0) < (r.bar ?? 0.95) ||
      (r.precision ?? 0) < (r.bar ?? 0.95),
  );
  for (const f of failures) {
    console.log(
      `FAIL ${f.name}: ${f.error ?? `recall=${(f.recall ?? 0).toFixed(2)} precision=${(f.precision ?? 0).toFixed(2)} bar=${f.bar ?? 0.95}`}`,
    );
  }
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
