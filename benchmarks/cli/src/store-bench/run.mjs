// Bench the store extension against independent baselines (see RESULTS.md).
// Usage: node run.mjs  (requires built CLI + corpora, see README.md)
// Baseline mode: run against a pre-#311 tree — the tool is absent there and
// corpora record `toolAbsent: true` instead of metrics.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const req = createRequire(path.join(repoRoot, "packages/analyser/package.json"));
const parser = req("@babel/parser");

const SKIP_DIRS = new Set(["node_modules", ".nexiq", ".git", "dist", "build", ".next"]);
const SRC_RE = /\.(tsx?|jsx?)$/;
const TEST_RE = /(__tests__\/|\.(test|spec)\.[tj]sx?$)/;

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

function walkNode(node, fn, ancestors = []) {
  if (!node || typeof node.type !== "string") return;
  fn(node, ancestors);
  ancestors.push(node);
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === "string") walkNode(c, fn, ancestors);
    } else if (v && typeof v.type === "string") walkNode(v, fn, ancestors);
  }
  ancestors.pop();
}

function rel(root, file) {
  return "/" + path.relative(root, file).split(path.sep).join("/");
}

// --- Independent Zustand truth ---------------------------------------------
// Deliberately simpler than the scanner: direct `create` calls only (curried
// `create<T>()(...)` unwraps one level), same-file + exact-name import usage.
// Known truth-side gaps (documented in RESULTS): middleware-wrapped creates
// beyond one unwrap, aliased imports, selector destructuring of actions
// invoked via variables not tracked here.
function calleeRootName(callee) {
  if (!callee) return null;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && callee.object?.type === "Identifier") return callee.object.name;
  if (callee.type === "CallExpression") return calleeRootName(callee.callee);
  return null;
}

function truthZustand(root) {
  const defs = new Set();
  const links = new Set(); // "<store>|<direction>|<relfile>"
  const files = walkFiles(root).filter((f) => !TEST_RE.test(rel(root, f)));
  const parsed = new Map();
  const createLocalsOf = (ast) => {
    const createLocals = new Set();
    const nsLocals = new Set();
    walkNode(ast.program, (node) => {
      if (node.type !== "ImportDeclaration") return;
      const src = node.source?.value ?? "";
      for (const s of node.specifiers ?? []) {
        if (s.type === "ImportNamespaceSpecifier" && src === "zustand") nsLocals.add(s.local.name);
        if (s.type === "ImportSpecifier" && src === "zustand") {
          const imported = s.imported?.name;
          if (imported === "create" || imported === "createStore") createLocals.add(s.local.name);
        }
      }
    });
    return { createLocals, nsLocals };
  };
  const isCreateInit = (init, createLocals, nsLocals) => {
    if (!init) return false;
    if (init.type === "CallExpression" && init.callee?.type === "CallExpression") init = init.callee; // curried
    if (init.type !== "CallExpression") return false;
    const callee = init.callee;
    return (
      (callee.type === "Identifier" && createLocals.has(callee.name)) ||
      (callee.type === "MemberExpression" && nsLocals.has(callee.object?.name))
    );
  };
  // Pass 1: collect every store def in the corpus (order-independent),
  // plus each def's action keys (function-valued initial-state entries).
  const actionKeysOf = new Map();
  for (const file of files) {
    const ast = parseFile(file);
    if (!ast) continue;
    parsed.set(file, ast);
    const { createLocals, nsLocals } = createLocalsOf(ast);
    walkNode(ast.program, (node) => {
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && isCreateInit(node.init, createLocals, nsLocals)) {
        defs.add(node.id.name);
        let init = node.init;
        if (init.type === "CallExpression" && init.callee?.type === "CallExpression") init = init.callee;
        const arg = init.arguments?.[0];
        const keys = new Set();
        let objNode = arg?.type === "ObjectExpression" ? arg : null;
        if (!objNode && arg && (arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression")) {
          if (arg.body?.type === "ObjectExpression") {
            objNode = arg.body;
          } else if (arg.body?.type === "BlockStatement") {
            for (const stmt of arg.body.body) {
              if (stmt.type === "ReturnStatement" && stmt.argument?.type === "ObjectExpression") {
                objNode = stmt.argument;
                break;
              }
            }
          }
        }
        if (objNode) {
          for (const p of objNode.properties) {
            if (p.type === "ObjectProperty" && p.key?.name && /Function|Arrow/.test(p.value?.type ?? "")) {
              keys.add(p.key.name);
            }
          }
        }
        actionKeysOf.set(node.id.name, keys);
      }
    });
  }
  // Pass 2: per-file expected links using the global def set.
  for (const file of files) {
    const ast = parsed.get(file);
    if (!ast) continue;
    const relFile = rel(root, file);
    const { createLocals, nsLocals } = createLocalsOf(ast);
    const localStores = new Set();
    const importedStores = new Map();
    walkNode(ast.program, (node) => {
      if (node.type === "ImportDeclaration") {
        for (const s of node.specifiers ?? []) {
          if (s.type === "ImportSpecifier" && s.imported?.name && defs.has(s.imported.name)) {
            importedStores.set(s.local.name, s.imported.name);
          }
        }
      }
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && isCreateInit(node.init, createLocals, nsLocals)) {
        localStores.add(node.id.name);
      }
    });
    const storeLocal = (name) => {
      if (localStores.has(name)) return name;
      return importedStores.get(name) ?? null;
    };
    // Names invoked anywhere in the file (callee identifiers).
    const calledNames = new Set();
    walkNode(ast.program, (node) => {
      if (node.type === "CallExpression" && node.callee?.type === "Identifier") {
        calledNames.add(node.callee.name);
      }
    });
    // destructured action vars: const { inc } = useStore(...)  or  useStore(s => s.inc)
    const actionVars = new Map();
    const suppressedInits = new Set();
    walkNode(ast.program, (node) => {
      if (node.type !== "VariableDeclarator" || !node.init || node.init.type !== "CallExpression") return;
      const store = storeLocal(calleeRootName(node.init.callee)?.split(".")[0]);
      if (!store) return;
      const actions = actionKeysOf.get(store) ?? new Set();
      if (node.id?.type === "ObjectPattern") {
        for (const p of node.id.properties) {
          if (p.type === "ObjectProperty" && p.key?.name && p.value?.type === "Identifier") {
            actionVars.set(p.value.name, store);
            if (actions.has(p.key.name) && calledNames.has(p.value.name)) {
              suppressedInits.add(node.init);
            }
          }
        }
      }
      if (node.id?.type === "Identifier") {
        const arg = node.init.arguments?.[0];
        const body = arg && (arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression") ? arg.body : null;
        if (body?.type === "MemberExpression" && actions.has(body.property?.name)) {
          actionVars.set(node.id.name, store);
          if (calledNames.has(node.id.name)) {
            suppressedInits.add(node.init);
          }
        }
      }
    });
    // useStore.getState().<action>() — inner getState call consumed by the write.
    const consumedGetState = new Set();
    walkNode(ast.program, (node) => {
      if (node.type !== "CallExpression" || node.callee?.type !== "MemberExpression") return;
      const inner = node.callee.object;
      if (inner?.type !== "CallExpression" || inner.callee?.type !== "MemberExpression") return;
      if (inner.callee.property?.name !== "getState" || inner.callee.object?.type !== "Identifier") return;
      const store = storeLocal(inner.callee.object.name);
      if (!store) return;
      const actions = actionKeysOf.get(store) ?? new Set();
      if (actions.has(node.callee.property?.name)) {
        links.add(`${store}|write|${relFile}`);
        consumedGetState.add(inner);
      }
    });
    walkNode(ast.program, (node) => {
      if (node.type !== "CallExpression") return;
      const callee = node.callee;
      // hook call: useStore(...) / useStore.getState() reads; .setState( writes
      if (callee.type === "MemberExpression" && callee.object?.type === "Identifier") {
        const store = storeLocal(callee.object.name);
        const key = callee.property?.name;
        if (store && key === "setState") links.add(`${store}|write|${relFile}`);
        if (store && key === "getState" && !consumedGetState.has(node)) links.add(`${store}|read|${relFile}`);
        return;
      }
      if (callee.type === "Identifier") {
        const store = storeLocal(callee.name);
        if (store && !suppressedInits.has(node)) links.add(`${store}|read|${relFile}`);
        else if (store && suppressedInits.has(node)) links.add(`${store}|write|${relFile}`);
        const actionStore = actionVars.get(callee.name);
        if (actionStore) links.add(`${actionStore}|write|${relFile}`);
      }
    });
  }
  return { defs, links };
}

// --- Independent legacy-redux truth -----------------------------------------
function truthLegacy(root) {
  const defs = new Set();
  const readFiles = new Set();
  // Files with a direct-chain read: a useSelector/connect argument (or a
  // same-file named mapState/selector function it references) whose body
  // accesses `param.<root>...` on its first parameter. Selector-factory
  // and named-selector indirection (the large majority of useSelector
  // calls in real apps) is honestly out of static reach — reported
  // separately as directReadFiles so coverage measures resolution, not
  // indirection.
  const directReadFiles = new Set();
  const DEFS = new Set(["configureStore", "createStore", "combineReducers"]);
  const hasDirectAccess = (fnNode, relFile) => {
    const param = fnNode.params?.[0];
    if (!param || param.type !== "Identifier") return false;
    let found = false;
    walkNode(fnNode.body ?? fnNode, (n) => {
      if (
        n.type === "MemberExpression" &&
        n.object?.type === "Identifier" &&
        n.object.name === param.name &&
        !n.computed
      ) {
        found = true;
      }
    });
    if (found) directReadFiles.add(relFile);
    return found;
  };
  for (const file of walkFiles(root)) {
    const relFile = rel(root, file);
    if (TEST_RE.test(relFile)) continue;
    const ast = parseFile(file);
    if (!ast) continue;
    const namedFns = new Map();
    walkNode(ast.program, (node) => {
      if (
        node.type === "FunctionDeclaration" &&
        node.id?.type === "Identifier"
      ) {
        namedFns.set(node.id.name, node);
      }
      if (
        node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" &&
        (node.init?.type === "ArrowFunctionExpression" ||
          node.init?.type === "FunctionExpression")
      ) {
        namedFns.set(node.id.name, node.init);
      }
    });
    walkNode(ast.program, (node) => {
      if (
        node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" &&
        node.init?.type === "CallExpression"
      ) {
        const name = calleeRootName(node.init.callee);
        if (name && DEFS.has(name)) defs.add(node.id.name);
      }
      if (node.type === "CallExpression") {
        const name = calleeRootName(node.callee);
        if (name === "connect" || name === "useSelector") {
          readFiles.add(relFile);
          for (const arg of node.arguments ?? []) {
            const target =
              arg?.type === "Identifier" ? namedFns.get(arg.name) : arg;
            if (
              target &&
              (target.type === "ArrowFunctionExpression" ||
                target.type === "FunctionExpression" ||
                target.type === "FunctionDeclaration")
            ) {
              hasDirectAccess(target, relFile);
            }
          }
        }
      }
    });
  }
  return { defs, readFiles, directReadFiles };
}

function prs(actual, truth) {
  const A = new Set(actual);
  const T = new Set(truth);
  const hit = [...T].filter((t) => A.has(t)).length;
  return {
    actual: A.size,
    truth: T.size,
    recall: T.size ? hit / T.size : 0,
    precision: A.size ? hit / A.size : 0,
    missed: [...T].filter((t) => !A.has(t)).sort(),
    extra: [...A].filter((a) => !T.has(a)).sort(),
  };
}

function duKb(p) {
  try {
    const out = execFileSync("du", ["-sk", p], { encoding: "utf8" });
    return Number(out.split(/\s+/)[0]) || null;
  } catch {
    return null;
  }
}

async function benchCorpus(client, cfg) {
  const t0 = Date.now();
  const cfgPath = path.join(cfg.root, "nexiq.config.json");
  const hadConfig = fs.existsSync(cfgPath);
  const backup = hadConfig ? fs.readFileSync(cfgPath, "utf8") : null;
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({ extensions: ["@nexiq/store-extension"] }));
    await client.callTool({
      name: "find_entity",
      arguments: { projectPath: cfg.root, query: cfg.query, limit: 1 },
    });
    const openMs = Date.now() - t0;
    const tools = (await client.listTools()).tools.map((t) => t.name);
    const toolName = "store-extension_get_store_flow";
    if (!tools.includes(toolName)) {
      return { name: cfg.name, openMs, toolAbsent: true };
    }
    const res = await client.callTool({
      name: toolName,
      arguments: { projectPath: cfg.root, limit: 100000 },
    });
    const data = res.structuredContent ?? JSON.parse(res.content?.[0]?.text ?? "{}");
    const contracts = data.contracts ?? [];
    const actualNames = contracts.map((c) => c.name).filter(Boolean);
    const byFramework = {};
    for (const c of contracts) byFramework[c.framework] = (byFramework[c.framework] ?? 0) + 1;
    const actualLinks = new Set();
    const linkFiles = new Set();
    for (const c of contracts) {
      for (const l of c.links ?? []) {
        const f = l.filePath ?? l.file_path ?? l.file;
        if (f) {
          actualLinks.add(`${c.name}|${l.direction}|${f.startsWith("/") ? f : "/" + f}`);
          linkFiles.add(f.startsWith("/") ? f : "/" + f);
        }
      }
    }
    const out = {
      name: cfg.name,
      openMs,
      contracts: contracts.length,
      byFramework,
      linkTotal: data.link_total ?? null,
      truncated: data.truncated ?? null,
      dbSizeAfterKb: duKb(path.join(cfg.root, ".nexiq")),
    };
    if (cfg.truth === "zustand") {
      const t = truthZustand(cfg.root);
      out.defs = prs(actualNames.filter((n) => contracts.some((c) => c.name === n && c.framework === "zustand")), t.defs);
      out.links = prs([...actualLinks].filter((s) => s.split("|")[0] && t.defs.has(s.split("|")[0])), [...t.links]);
    } else if (cfg.truth === "legacy") {
      const t = truthLegacy(cfg.root);
      const covered = [...t.readFiles].filter((f) => linkFiles.has(f)).length;
      const directCovered = [...t.directReadFiles].filter((f) =>
        linkFiles.has(f),
      ).length;
      out.defs = prs(actualNames, t.defs);
      out.readCoverage = {
        files: t.readFiles.size,
        covered,
        coverage: t.readFiles.size ? covered / t.readFiles.size : 0,
        directFiles: t.directReadFiles.size,
        directCovered,
        directCoverage: t.directReadFiles.size
          ? directCovered / t.directReadFiles.size
          : 0,
      };
    } else if (cfg.truth === "hand") {
      out.defs = prs(actualNames, cfg.truthDefs);
      out.links = prs(
        [...actualLinks].map((s) => {
          const [store, dir, file] = s.split("|");
          return `${store}|${dir}|${path.basename(file)}`;
        }),
        cfg.truthLinks,
      );
    }
    return out;
  } finally {
    try {
      if (hadConfig) fs.writeFileSync(cfgPath, backup);
      else fs.unlinkSync(cfgPath);
    } catch {}
  }
}

async function main() {
  // Synthetic fixture: exact hand truth across frameworks.
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-storefx-"));
  const mk = (relPath, body) => {
    const p = path.join(fx, relPath);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  mk("package.json", JSON.stringify({
    name: "storefx",
    dependencies: { zustand: "^5.0.0", "@reduxjs/toolkit": "^2.0.0", jotai: "^2.0.0", redux: "^5.0.0", "react-redux": "^9.0.0" },
  }));
  mk("src/theme.ts", [
    'import { create } from "zustand";',
    "export const useThemeStore = create((set) => ({ theme: 'light', toggle: () => set((s) => ({ theme: s.theme === 'light' ? 'dark' : 'light' })) }));",
    "",
  ].join("\n"));
  mk("src/ThemeView.tsx", [
    'import { useThemeStore } from "./theme";',
    "export function ThemeView() { const theme = useThemeStore((s) => s.theme); const toggle = useThemeStore((s) => s.toggle); return <button onClick={() => toggle()}>{theme}</button>; }",
    "",
  ].join("\n"));
  mk("src/counterSlice.ts", [
    'import { createSlice } from "@reduxjs/toolkit";',
    "export const counterSlice = createSlice({ name: 'counter', initialState: { value: 0 }, reducers: { increment: (s) => { s.value += 1; } } });",
    "",
  ].join("\n"));
  mk("src/store.ts", [
    'import { configureStore } from "@reduxjs/toolkit";',
    'import { counterSlice } from "./counterSlice";',
    "export const store = configureStore({ reducer: { counter: counterSlice.reducer } });",
    "",
  ].join("\n"));
  mk("src/CounterView.tsx", [
    'import { useSelector, useDispatch } from "react-redux";',
    'import { counterSlice } from "./counterSlice";',
    "export function CounterView() { const v = useSelector((s) => s.counter.value); const d = useDispatch(); return <button onClick={() => d(counterSlice.actions.increment())}>{v}</button>; }",
    "",
  ].join("\n"));
  mk("src/countAtom.ts", [
    'import { atom } from "jotai";',
    "export const countAtom = atom(0);",
    "",
  ].join("\n"));
  mk("src/CountView.tsx", [
    'import { useAtomValue, useSetAtom } from "jotai";',
    'import { countAtom } from "./countAtom";',
    "export function CountView() { const c = useAtomValue(countAtom); const set = useSetAtom(countAtom); return <button onClick={() => set(1)}>{c}</button>; }",
    "",
  ].join("\n"));

  const corpora = [
    { name: "nexiq-ui (zustand)", root: "/Users/naputt/code/nexiq/nexiq-ui", query: "App", truth: "zustand" },
    { name: "mattermost (legacy redux)", root: path.join(repoRoot, "benchmarks/projects/large"), query: "PostList", truth: "legacy" },
    {
      name: "synthetic fixture",
      root: fx,
      query: "ThemeView",
      truth: "hand",
      truthDefs: new Set(["useThemeStore", "counter", "counter/increment", "store", "countAtom"]),
      truthLinks: new Set([
        "useThemeStore|read|ThemeView.tsx",
        "useThemeStore|write|ThemeView.tsx",
        "counter|read|CounterView.tsx",
        "counter/increment|write|CounterView.tsx",
        "countAtom|read|CountView.tsx",
        "countAtom|write|CountView.tsx",
      ]),
    },
  ];

  const transport = new StdioClientTransport({
    command: "node",
    args: [path.join(repoRoot, "packages/cli/dist/cli.js"), "start", "--foreground", "--port", "3199"],
    env: {
      ...process.env,
      NODE_ENV: "development",
      NEXIQ_TOOL_PROFILE: "full",
      NEXIQ_ANALYSIS_HEAP_MB: "4096",
      NEXIQ_WORKER_HEAP_MB: "2048",
    },
    stderr: "inherit",
  });
  const client = new Client({ name: "store-bench", version: "0.0.1" });
  await client.connect(transport);
  const results = [];
  for (const cfg of corpora) {
    console.log(`\n=== ${cfg.name} ===`);
    try {
      const r = await benchCorpus(client, cfg);
      results.push(r);
      console.log(JSON.stringify(r, null, 1)?.slice(0, 4000));
    } catch (e) {
      results.push({ name: cfg.name, error: String(e?.message ?? e) });
      console.log("ERROR", e?.message ?? e);
    }
  }
  const out = path.join(os.tmpdir(), "store-bench-results.json");
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  console.log("\nWrote", out);

  const failures = [];
  for (const r of results) {
    if (r.error) failures.push(`${r.name}: error ${r.error}`);
    else if (r.toolAbsent) failures.push(`${r.name}: store tool ABSENT (baseline tree?)`);
    else if (r.truth === "hand") {}
    else if (r.defs && (r.defs.recall < 0.9 || r.defs.precision < 0.9)) {
      failures.push(`${r.name}: defs R=${r.defs.recall.toFixed(2)} P=${r.defs.precision.toFixed(2)} < 0.90`);
    }
  }
  const synth = results.find((r) => r.name === "synthetic fixture");
  if (synth && !synth.error && !synth.toolAbsent) {
    if (synth.defs.recall !== 1 || synth.defs.precision !== 1) failures.push(`synthetic: defs not exact R=${synth.defs.recall} P=${synth.defs.precision}`);
    if (synth.links.recall !== 1 || synth.links.precision !== 1) failures.push(`synthetic: links not exact R=${synth.links.recall} P=${synth.links.precision}`);
  }
  for (const f of failures) console.log("FAIL", f);
  await client.close().catch(() => {});
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
