import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import * as parser from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import minimist from "minimist";
import { parseCode, getFiles } from "../../src/analyzer/utils.ts";
import { traverseFn } from "../../src/utils/babel.ts";
import { buildVisitors } from "../../src/analyzer/visitors.ts";
import { classifyFile } from "../../src/analyzer/fileKind.ts";
import { createUsageCollector } from "../../src/analyzer/usageCollector.ts";
import { ComponentDB } from "../../src/db/componentDB.ts";
import { PackageJson } from "../../src/db/packageJson.ts";
import { TsConfigManager } from "../../src/tsconfig.ts";
import { VISITOR_KEYS } from "@babel/types";
import type { Node as BabelNode } from "@babel/types";

/**
 * Fast-path bake-off for the index tier (see the plan in
 * `~/.opencode/plan/analyser-fast-path-bakeoff.md`).
 *
 * Step 0 splits today's cost: parse-only, dieted-plugins parse-only,
 * parse+empty-traverse (pure @babel/traverse machinery) and
 * parse+index-traverse (real index handlers). Step 1 adds a manual-walk
 * probe over the Babel AST. Oxc / tree-sitter stages run only when those
 * packages are installed locally (dynamic import, reported as unavailable
 * otherwise) so the script carries no new dependency by itself.
 *
 * Corpus file contents are pre-read once; read I/O is excluded from every
 * stage. Usage:
 *   pnpm --filter @nexiq/analyser exec tsx scripts/lazy/parseBench.ts \
 *     --root benchmarks/projects/large [--limit N] [--out results.json]
 */

const args = minimist(process.argv.slice(2));
const defaultRoot = fileURLToPath(
  new URL("../../../../benchmarks/projects/large", import.meta.url),
);
const root = path.resolve(String(args.root ?? defaultRoot));
const limit = args.limit !== undefined ? Number(args.limit) : 0;

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
]);

interface CorpusFile {
  /** Stored-style path with leading slash, e.g. `/src/App.tsx`. */
  storedPath: string;
  absPath: string;
  code: string;
}

interface StageResult {
  ms: number;
  errors: number;
  files: number;
  /** First failure message, when any file errored. */
  firstError?: string | undefined;
  /** Stage-specific note (e.g. installed-but-skipped), when relevant. */
  note?: string;
}

function discoverCorpus(): CorpusFile[] {
  const relFiles = getFiles(root).filter((rel) =>
    SOURCE_EXTENSIONS.has(path.extname(rel)),
  );
  const sliced = limit > 0 ? relFiles.slice(0, limit) : relFiles;
  return sliced.map((rel) => ({
    storedPath: `/${rel}`,
    absPath: path.resolve(root, rel),
    code: fs.readFileSync(path.resolve(root, rel), "utf-8"),
  }));
}

/** Babel plugins by extension; decorators only when the source hints at them. */
function dietedPlugins(file: CorpusFile): string[] {
  const ext = path.extname(file.absPath).toLowerCase();
  const plugins: string[] = [];
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
    plugins.push("typescript");
  }
  if (ext === ".tsx" || ext === ".jsx") {
    plugins.push("jsx");
  }
  if (/@[A-Za-z_$][\w$]*\s*\(/.test(file.code) || /\n\s*@[A-Za-z_$]/.test(file.code)) {
    plugins.push("decorators");
  }
  return plugins;
}

function parseDieted(file: CorpusFile): void {
  parser.parse(file.code, {
    sourceType: "module",
    plugins: dietedPlugins(file) as NonNullable<ParserOptions["plugins"]>,
  });
}

function makeBenchComponentDB(corpus: CorpusFile[]): ComponentDB {
  return new ComponentDB({
    dir: root,
    packageJson: new PackageJson(root),
    viteAliases: {},
    tsConfigManager: new TsConfigManager(root),
    knownFilePaths: new Set(corpus.map((f) => f.storedPath)),
    sqlite: undefined,
  });
}

/**
 * Manual-walk probe: recursive descent over the Babel AST visiting every
 * node without NodePath allocation. Timing only — handler dispatch against a
 * fake path is the implementation-phase question this probe sizes.
 */
function manualWalk(value: unknown, seen: Set<object>): number {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return 0;
  }
  seen.add(value);
  let nodes = 1;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key === "loc" || key === "start" || key === "end" || key === "__clone") {
      continue;
    }
    const child = record[key];
    if (Array.isArray(child)) {
      for (const entry of child) {
        nodes += manualWalk(entry, seen);
      }
    } else if (typeof child === "object" && child !== null) {
      nodes += manualWalk(child, seen);
    }
  }
  return nodes;
}

/**
 * Minimal NodePath shim for the manual-walk prototype: enough of the
 * @babel/traverse surface for the index-tier handlers (node, parentPath
 * chains with isXxx checks, scope.block, scope.getBinding over a
 * pre-collected declaration map, get(key) chaining). Timing/equivalence
 * probe only — the production version would live in the analyser.
 */
type ShimVisitor = (path: ShimPath) => void;
type ShimVisitors = Record<string, ShimVisitor | ShimVisitor[]>;

interface ShimScope {
  block: BabelNode;
  getBinding: (name: string) => { path: ShimPath } | undefined;
}

const BLOCK_NODE_TYPES = new Set([
  "Program",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
]);

class ShimPath {
  node: BabelNode;
  parentPath: ShimPath | null;
  parent: BabelNode | null;
  scope: ShimScope;
  key: string | number;
  listKey: string | undefined;

  constructor(
    node: BabelNode,
    parentPath: ShimPath | null,
    scope: ShimScope,
    key: string | number = "",
    listKey?: string,
  ) {
    this.node = node;
    this.parentPath = parentPath;
    this.parent = parentPath?.node ?? null;
    this.scope = scope;
    this.key = key;
    this.listKey = listKey;
  }

  // isXxx() type checks actually used on paths by the index handlers.
  isVariableDeclarator(): boolean { return this.node.type === "VariableDeclarator"; }
  isCallExpression(): boolean { return this.node.type === "CallExpression"; }
  isFunctionDeclaration(): boolean { return this.node.type === "FunctionDeclaration"; }
  isFunctionExpression(): boolean { return this.node.type === "FunctionExpression"; }
  isArrowFunctionExpression(): boolean { return this.node.type === "ArrowFunctionExpression"; }
  isClassMethod(): boolean { return this.node.type === "ClassMethod"; }
  isClassPrivateMethod(): boolean { return this.node.type === "ClassPrivateMethod"; }
  isObjectMethod(): boolean { return this.node.type === "ObjectMethod"; }
  isProgram(): boolean { return this.node.type === "Program"; }
  isJSXExpressionContainer(): boolean { return this.node.type === "JSXExpressionContainer"; }
  isJSXAttribute(): boolean { return this.node.type === "JSXAttribute"; }
  isObjectProperty(): boolean { return this.node.type === "ObjectProperty"; }
  isMemberExpression(): boolean { return this.node.type === "MemberExpression"; }
  isOptionalMemberExpression(): boolean { return this.node.type === "OptionalMemberExpression"; }
  isNewExpression(): boolean { return this.node.type === "NewExpression"; }
  isAssignmentExpression(): boolean { return this.node.type === "AssignmentExpression"; }
  isReferencedIdentifier(): boolean { return false; }

  findParent(predicate: (candidate: ShimPath) => boolean): ShimPath | null {
    let cursor: ShimPath | null = this.parentPath;
    while (cursor !== null) {
      if (predicate(cursor)) return cursor;
      cursor = cursor.parentPath;
    }
    return null;
  }

  getAncestry(): ShimPath[] {
    const ancestry: ShimPath[] = [];
    let cursor: ShimPath | null = this.parentPath;
    while (cursor !== null) {
      ancestry.push(cursor);
      cursor = cursor.parentPath;
    }
    return ancestry.reverse();
  }

  traverse(visitors: ShimVisitors): void {
    walkShimNode(
      this.node,
      this.parentPath,
      this,
      visitors,
      this.scope.block,
      scopeBindings.get(this) ?? new Map(),
    );
  }

  get(key: string): unknown {
    const value = (this.node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      return value.map((entry, index) =>
        isBabelNode(entry)
          ? new ShimPath(entry, this, this.scope, index, key)
          : entry,
      );
    }
    if (isBabelNode(value)) {
      return new ShimPath(value, this, this.scope, key);
    }
    return value;
  }
}

const scopeBindings = new WeakMap<ShimPath, Map<string, BabelNode>>();

function isBabelNode(value: unknown): value is BabelNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function collectBindings(rootNode: BabelNode): Map<string, BabelNode> {
  const bindings = new Map<string, BabelNode>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (!isBabelNode(value)) return;
    if (value.type === "VariableDeclarator" && value.id.type === "Identifier") {
      bindings.set(value.id.name, value);
    }
    if (
      (value.type === "FunctionDeclaration" || value.type === "ClassDeclaration") &&
      value.id
    ) {
      bindings.set(value.id.name, value);
    }
    for (const key of VISITOR_KEYS[value.type] ?? []) {
      visit((value as unknown as Record<string, unknown>)[key]);
    }
  };
  visit(rootNode);
  return bindings;
}

function walkShimNode(
  node: BabelNode,
  parentPath: ShimPath | null,
  _self: ShimPath | null,
  visitors: ShimVisitors,
  block: BabelNode,
  bindings: Map<string, BabelNode>,
): void {
  const scope: ShimScope = {
    block,
    getBinding: (name) => {
      const bound = bindings.get(name);
      return bound
        ? { path: new ShimPath(bound, parentPath, scopeRef) }
        : undefined;
    },
  };
  const scopeRef = scope;
  const path = new ShimPath(node, parentPath, scope);
  const handler = visitors[node.type];
  // Merged visitors explode to `{ enter: fn[], exit: fn[] }` per type; a bare
  // function check silently skips them (the bug that invalidated the first
  // manualWalkIndex numbers).
  const invokePhase = (entry: unknown, phase: "enter" | "exit"): void => {
    const call = (fn: unknown): void => {
      if (typeof fn === "function") (fn as ShimVisitor)(path);
    };
    if (typeof entry === "function") {
      if (phase === "enter") call(entry);
      return;
    }
    if (typeof entry === "object" && entry !== null) {
      const hooks = (entry as Record<string, unknown>)[phase];
      if (Array.isArray(hooks)) hooks.forEach(call);
      else call(hooks);
    }
  };
  const runPhase = (phase: "enter" | "exit"): void => {
    if (Array.isArray(handler)) {
      for (const entry of handler) invokePhase(entry, phase);
    } else if (handler !== undefined) {
      invokePhase(handler, phase);
    }
  };
  runPhase("enter");
  const childBlock = BLOCK_NODE_TYPES.has(node.type) ? node : block;
  for (const key of VISITOR_KEYS[node.type] ?? []) {
    const child = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(child)) {
      child.forEach((entry, index) => {
        if (isBabelNode(entry)) {
          walkShimNode(entry, path, path, visitors, childBlock, bindings);
          void index;
        }
      });
    } else if (isBabelNode(child)) {
      walkShimNode(child, path, path, visitors, childBlock, bindings);
    }
  }
  runPhase("exit");
}

async function runStage(
  name: string,
  corpus: CorpusFile[],
  fn: (file: CorpusFile) => void,
): Promise<StageResult> {
  // Warm the JIT on a prefix, untimed.
  for (const file of corpus.slice(0, Math.min(25, corpus.length))) {
    try {
      fn(file);
    } catch {
      // Warmup errors are counted by the timed pass.
    }
  }
  let errors = 0;
  let firstError: string | undefined;
  const started = performance.now();
  for (const file of corpus) {
    try {
      fn(file);
    } catch (error) {
      errors += 1;
      firstError ??= error instanceof Error ? error.message : String(error);
    }
  }
  const ms = performance.now() - started;
  return { ms: Math.round(ms), errors, files: corpus.length, firstError };
}

interface OxcParserModule {
  parseSync: (
    filename: string,
    code: string,
  ) => { errors: unknown[]; program: { body: unknown[] } };
}

async function tryOxcStage(corpus: CorpusFile[]): Promise<StageResult | undefined> {
  let mod: OxcParserModule;
  try {
    // Optional stage: oxc-parser is not a dependency; resolves only when a
    // developer installs it locally for the bake-off.
    mod = (await import("oxc-parser" as string)) as OxcParserModule;
  } catch {
    return undefined;
  }
  return runStage("oxc", corpus, (file) => {
    const result = mod.parseSync(file.absPath, file.code);
    if (result.errors.length > 0) {
      throw new Error("oxc parse errors");
    }
    void result.program.body.length;
  });
}

async function main(): Promise<void> {
  const corpus = discoverCorpus();
  const totalBytes = corpus.reduce((sum, f) => sum + f.code.length, 0);
  const componentDB = makeBenchComponentDB(corpus);

  const stages: Record<string, StageResult> = {};
  stages.parseCurrent = await runStage("parseCurrent", corpus, (file) => {
    parseCode(file.code);
  });
  stages.parseDieted = await runStage("parseDieted", corpus, parseDieted);
  stages.parseTraverseEmpty = await runStage(
    "parseTraverseEmpty",
    corpus,
    (file) => {
      traverseFn(parseCode(file.code), {});
    },
  );
  stages.parseTraverseIndex = await runStage(
    "parseTraverseIndex",
    corpus,
    (file) => {
      const ast = parseCode(file.code);
      componentDB.addFile(file.storedPath);
      const kind = classifyFile(file.code);
      const usage = createUsageCollector(componentDB, file.storedPath);
      traverseFn(
        ast,
        buildVisitors(componentDB, file.storedPath, kind, usage, "index"),
      );
      componentDB.clearStack();
    },
  );
  stages.parseTraverseIndexNoScope = await runStage(
    "parseTraverseIndexNoScope",
    corpus,
    (file) => {
      const ast = parseCode(file.code);
      componentDB.addFile(file.storedPath);
      const kind = classifyFile(file.code);
      const usage = createUsageCollector(componentDB, file.storedPath);
      const visitors = buildVisitors(componentDB, file.storedPath, kind, usage, "index");
      traverseFn(ast, { ...visitors, noScope: true } as never);
      componentDB.clearStack();
    },
  );
  stages.manualWalkIndex = await runStage("manualWalkIndex", corpus, (file) => {
    const ast = parseCode(file.code);
    componentDB.addFile(file.storedPath);
    const kind = classifyFile(file.code);
    const usage = createUsageCollector(componentDB, file.storedPath);
    const visitors = buildVisitors(
      componentDB,
      file.storedPath,
      kind,
      usage,
      "index",
    ) as unknown as ShimVisitors;
    const bindings = collectBindings(ast.program);
    const rootScope: ShimScope = {
      block: ast.program,
      getBinding: (name) => {
        const bound = bindings.get(name);
        return bound
          ? { path: new ShimPath(bound, null, rootScope) }
          : undefined;
      },
    };
    void rootScope;
    walkShimNode(
      ast.program,
      null,
      null,
      visitors,
      ast.program,
      bindings,
    );
    componentDB.clearStack();
  });
  let manualNodes = 0;
  stages.manualWalkProbe = await runStage("manualWalkProbe", corpus, (file) => {
    manualNodes += manualWalk(parseCode(file.code).program, new Set());
  });

  const oxc = await tryOxcStage(corpus);
  if (oxc !== undefined) {
    stages.oxcParse = oxc;
  } else {
    stages.oxcParse = {
      ms: 0,
      errors: 0,
      files: 0,
      note: "oxc-parser not installed (optional dynamic import)",
    };
  }
  stages.treeSitterWasm = {
    ms: 0,
    errors: 0,
    files: 0,
    note:
      "deferred: needs grammar .wasm build (tree-sitter-cli); upstream docs " +
      "report WASM considerably slower than native bindings in Node",
  };

  const report = {
    root,
    fileCount: corpus.length,
    totalBytes,
    manualNodes,
    stages,
    processRssMB: Math.round(process.memoryUsage().rss / 1_048_576),
  };
  const json = JSON.stringify(report, null, 2);
  process.stdout.write(`${json}\n`);
  if (args.out !== undefined) {
    fs.writeFileSync(path.resolve(String(args.out)), json);
  }
}

void main();
