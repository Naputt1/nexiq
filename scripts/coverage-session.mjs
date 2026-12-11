/**
 * Scripted MCP session used to measure file coverage of the analyser.
 *
 * Runs the server's real tool handlers (not the transport) against a target
 * repo, in the same order a coding agent would use them. Requires
 * NEXIQ_TRACE_FILES=1 in the environment (set below before the module loads)
 * and a built packages/server/dist.
 *
 * Usage:
 *   NEXIQ_ANALYSIS_HEAP_MB=6144 node scripts/coverage-session.mjs /path/to/repo
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ROOT = path.resolve(process.argv[2] ?? "/Users/naputt/code/openchamber");
const OUT = path.resolve(
  process.cwd(),
  process.env.NEXIQ_TRACE_FILES_OUT ?? "coverage-session.json",
);
const PACKAGES = (process.env.NEXIQ_COVERAGE_PACKAGES ?? "packages/ui,packages/web,packages/sdk")
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean);

process.env.NEXIQ_TRACE_FILES = "1";
process.env.NEXIQ_TRACE_FILES_OUT = OUT;

const { ProjectManager, BackendServer, resetFileTrace, writeFileTrace } =
  await import(
    path.resolve(process.cwd(), "packages/server/dist/index.js")
  );

const require = createRequire(
  path.resolve(process.cwd(), "packages/server/package.json"),
);
const Database = require("better-sqlite3");

const pm = new ProjectManager();
const server = new BackendServer(pm);

async function call(name, args) {
  const result = await server.handleCallTool({ name, args });
  if (result.isError) {
    throw new Error(
      `${name} failed: ${result.content?.[0]?.text ?? "unknown error"}`,
    );
  }
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

function count(db) {
  return db.prepare("SELECT COUNT(*) AS c FROM files").get().c;
}

function symbolId(db, name, file) {
  const row = db
    .prepare(
      `SELECT s.id AS id
       FROM symbols s
       JOIN entities e ON s.entity_id = e.id
       JOIN scopes sc ON e.scope_id = sc.id
       JOIN files f ON sc.file_id = f.id
       WHERE s.name = ? AND f.path = ?
       ORDER BY s.id
       LIMIT 1`,
    )
    .get(name, file);
  return row?.id;
}

const started = Date.now();
console.log(`target: ${ROOT}`);

// 1. Full workspace analysis first, as an agent would on opening the project.
const workspace = await pm.openProject(ROOT);
const packageRows = new Map(
  (workspace.workspacePackageRows ?? []).map((p) => [p.path, p]),
);
console.log(
  `workspace indexed in ${((Date.now() - started) / 1000).toFixed(1)}s; ` +
    `${packageRows.size} packages`,
);

// Package DBs produced by the workspace analysis are reused only for picking
// symbols in this harness; tool calls below exercise the real read paths.
const selected = PACKAGES.map((pkgPath) => {
  const row = packageRows.get(path.resolve(ROOT, pkgPath));
  if (!row) throw new Error(`package not found in workspace: ${pkgPath}`);
  const db = new Database(row.db_path, { readonly: true });
  return { ...row, sub: path.relative(ROOT, row.path), db, fileCount: count(db) };
});
console.log(
  "packages:",
  selected.map((p) => `${p.path.replace(`${ROOT}/`, "")} (${p.fileCount})`).join(", "),
);

resetFileTrace();

// 2. list_files on 3 packages.
const lists = [];
for (const pkg of selected) {
  const list = await call("list_files", {
    projectPath: ROOT,
    subProject: pkg.sub,
  });
  lists.push({ pkg, files: (list.files ?? []).map((f) => f.path) });
  console.log(
    `list_files ${pkg.path}: ${list.totalFiles} indexed, ${list.files?.length ?? 0} shown`,
  );
}

// 3. get_file_outline on 10 files spread across the packages (4/3/3).
const outlineTargets = [];
for (const [index, { pkg, files }] of lists.entries()) {
  const take = index === 0 ? 4 : 3;
  for (let i = 0; i < take; i++) {
    const file = files[Math.floor(((i + 0.5) * files.length) / take)];
    if (file) outlineTargets.push({ pkg, file });
  }
}

const symbols = [];
for (const { pkg, file } of outlineTargets) {
  let outline;
  try {
    outline = await call("get_file_outline", {
      projectPath: ROOT,
      subProject: pkg.sub,
      filePath: file,
    });
  } catch (error) {
    console.log(`get_file_outline ${file}: ${error.message}`);
    continue;
  }
  const items = outline.items ?? [];
  const target =
    items.find(
      (item) =>
        ["component", "function", "hook", "class"].includes(item.kind) &&
        item.name &&
        !item.name.startsWith("jsx@"),
    ) ?? items[0];
  if (target) symbols.push({ pkg, file, name: target.name, kind: target.kind });
  console.log(
    `get_file_outline ${file}: ${items.length} items -> ${target?.name ?? "none"}`,
  );
}

// 4. get_symbol_info on 10 symbols.
const definitions = [];
for (const symbol of symbols.slice(0, 10)) {
  let info;
  try {
    info = await call("get_symbol_info", {
      projectPath: ROOT,
      subProject: symbol.pkg.sub,
      query: symbol.name,
      props: true,
    });
  } catch (error) {
    console.log(`get_symbol_info ${symbol.name}: ${error.message}`);
    continue;
  }
  const def = (info.definitions ?? [])[0];
  if (def) {
    definitions.push({ ...symbol, def });
    console.log(`get_symbol_info ${symbol.name}: ${def.file}`);
  } else {
    console.log(`get_symbol_info ${symbol.name}: not found`);
  }
}

// 5. get_relations on 5 symbols (the tool takes a symbolId, not a file path).
function symbolIdFile(pkg, name) {
  const row = pkg.db
    .prepare(
      `SELECT f.path AS file FROM symbols s
       JOIN entities e ON s.entity_id = e.id
       JOIN scopes sc ON e.scope_id = sc.id
       JOIN files f ON sc.file_id = f.id
       WHERE s.name = ? ORDER BY s.id LIMIT 1`,
    )
    .get(name);
  return row?.file;
}

const relationTargets = definitions
  .map((target) => ({
    ...target,
    id: symbolId(
      target.pkg.db,
      target.name,
      symbolIdFile(target.pkg, target.name),
    ),
  }))
  .filter((target) => target.id)
  .slice(0, 5);

for (const target of relationTargets) {
  const id = target.id;
  try {
    const rel = await call("get_relations", {
      projectPath: ROOT,
      subProject: target.pkg.sub,
      symbolId: id,
    });
    console.log(
      `get_relations ${target.name}: ${rel.totalOutgoing ?? 0} out / ${rel.totalIncoming ?? 0} in`,
    );
  } catch (error) {
    console.log(`get_relations ${target.name}: ${error.message}`);
  }
}

// 6. trace_data_flow on 3 components (first prop, or children).
const traceTargets = definitions
  .filter(({ def }) => def.kind === "component")
  .slice(0, 3);

for (const target of traceTargets) {
  const fieldPath = target.def.props?.[0]?.name ?? "children";
  try {
    const result = await call("trace_data_flow", {
      projectPath: ROOT,
      subProject: target.pkg.sub,
      componentName: target.name,
      fieldPath,
      maxDepth: 3,
    });
    console.log(
      `trace_data_flow ${target.name}.${fieldPath}: ${result.completeness ?? "?"} (${result.chain?.length ?? 0} steps)`,
    );
  } catch (error) {
    console.log(`trace_data_flow ${target.name}: ${error.message}`);
  }
}

// 7. get_component_hierarchy on 3 components.
const hierarchyTargets = definitions
  .filter(({ def }) => def.kind === "component")
  .slice(0, 3);
for (const target of hierarchyTargets) {
  try {
    const result = await call("get_component_hierarchy", {
      projectPath: ROOT,
      subProject: target.pkg.sub,
      componentName: target.name,
      depth: 2,
    });
    console.log(
      `get_component_hierarchy ${target.name}: ${result.hierarchies?.length ?? 0} roots, ${result.renderedBy?.length ?? 0} renderedBy`,
    );
  } catch (error) {
    console.log(`get_component_hierarchy ${target.name}: ${error.message}`);
  }
}

const summary = writeFileTrace(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : null;
if (summary) {
  const byTool = new Map();
  for (const callRecord of summary.calls) {
    const entry = byTool.get(callRecord.tool) ?? [];
    entry.push(callRecord.files.length);
    byTool.set(callRecord.tool, entry);
  }
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  console.log("\ncoverage summary");
  for (const [tool, values] of byTool) {
    console.log(
      `${tool}: calls=${values.length} median=${median(values)} max=${Math.max(...values)}`,
    );
  }
  console.log(
    `distinct files: ${summary.distinctFiles} (${((summary.distinctFiles / 8586) * 100).toFixed(2)}% of 8,586)`,
  );
  console.log(`calls: ${summary.calls.length}`);
  console.log(`trace: ${OUT}`);
}

for (const pkg of selected) pkg.db.close();
await pm.closeAll();
