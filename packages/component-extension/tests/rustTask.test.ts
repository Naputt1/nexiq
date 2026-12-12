import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runComponentTaskSqlite } from "../index.cjs";
import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OutCombo, OutEdge, OutNode } from "@nexiq/extension-sdk";
import { encodeRowPayload } from "@nexiq/shared/db";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function materializeSqliteBuffer(buffer: Buffer): any {
  const tempPath = path.resolve(
    __dirname,
    `./temp-res-${Math.random().toString(36).substring(7)}.sqlite`,
  );
  fs.writeFileSync(tempPath, buffer);
  const resDb = new Database(tempPath);

  const nodes = resDb
    .prepare(
      "SELECT id, name, type, combo_id as combo, color, radius, display_name as displayName FROM out_nodes",
    )
    .all();
  const combos = resDb
    .prepare(
      "SELECT id, name, type, parent_id as combo, color, radius, collapsed, display_name as displayName FROM out_combos",
    )
    .all();
  const edges = resDb.prepare("SELECT * FROM out_edges").all();
  const details = resDb.prepare("SELECT * FROM out_details").all();

  resDb.close();
  if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);

  return { nodes, combos, edges, details };
}

describe("Rust Component Task", () => {
  let dbPath: string;
  let db: Database.Database;

  beforeEach(() => {
    dbPath = path.resolve(
      __dirname,
      `./test-${Math.random().toString(36).substring(7)}.sqlite`,
    );
    db = new Database(dbPath);

    // Initialize Schema
    db.exec(`
            CREATE TABLE packages (id TEXT PRIMARY KEY, name TEXT, version TEXT, path TEXT);
            CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, package_id TEXT, hash TEXT, fingerprint TEXT, entry_point TEXT);
            CREATE TABLE entities (id TEXT PRIMARY KEY, scope_id TEXT, kind TEXT, name TEXT, type TEXT, line INTEGER, column INTEGER, data_json TEXT);
            CREATE TABLE scopes (id TEXT PRIMARY KEY, file_id INTEGER, parent_id TEXT, kind TEXT, entity_id TEXT, data_json TEXT);
            CREATE TABLE symbols (id TEXT PRIMARY KEY, entity_id TEXT, scope_id TEXT, name TEXT, path TEXT, is_alias INTEGER DEFAULT 0, has_default INTEGER DEFAULT 0, data_json TEXT);
            CREATE TABLE renders (id TEXT PRIMARY KEY, file_id INTEGER, parent_entity_id TEXT, parent_render_id TEXT, symbol_id TEXT, tag TEXT, line INTEGER, column INTEGER, kind TEXT, data_json TEXT);
            CREATE TABLE relations (from_id TEXT, to_id TEXT, kind TEXT, line INTEGER, column INTEGER, data_json TEXT);
            CREATE TABLE exports (id TEXT PRIMARY KEY, scope_id TEXT, symbol_id TEXT, entity_id TEXT, name TEXT, is_default INTEGER);

            INSERT INTO packages (id, name, version, path) VALUES ('pkg-1', 'test-pkg', '1.0.0', '/root');
            INSERT INTO files (id, path, package_id, hash, fingerprint) VALUES (1, '/root/src/App.tsx', 'pkg-1', 'h1', 'f1');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('s-module', 1, NULL, 'module', NULL);
        `);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {}
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  it("should correctly classify 'normal' variables as 'variable' type", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-var', 's-module', 'normal', 'MY_VAR', 'data');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-var', 'e-var', 's-module', 'MY_VAR');
        `);

    const context = {
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: dbPath,
    };

    db.close();
    const resultBuffer = runComponentTaskSqlite(context);
    const snapshot = materializeSqliteBuffer(resultBuffer as Buffer);

    const node = snapshot.nodes.find((n: OutNode) => n.name === "MY_VAR");
    expect(node).toBeDefined();
    expect(node?.type).toBe("variable");
  });

  it("reconstructs relations endpoints from id_map in schema v21 caches", () => {
    // Same graph as a render test, but relations endpoints are id_map
    // integers (schema v21): the copy must reconstruct TEXT ids or the
    // edge below silently disappears.
    const v21Path = path.resolve(
      __dirname,
      `./test-v21-${Math.random().toString(36).substring(7)}.sqlite`,
    );
    const v21 = new Database(v21Path);
    v21.exec(`
            CREATE TABLE packages (id TEXT PRIMARY KEY, name TEXT, version TEXT, path TEXT);
            CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, package_id TEXT, hash TEXT, fingerprint TEXT, entry_point TEXT);
            CREATE TABLE entities (id TEXT PRIMARY KEY, scope_id TEXT, kind TEXT, name TEXT, type TEXT, line INTEGER, column INTEGER, end_line INTEGER, end_column INTEGER, declaration_kind TEXT, data_json TEXT);
            CREATE TABLE scopes (id TEXT PRIMARY KEY, file_id INTEGER, parent_id TEXT, parent_ref TEXT, kind TEXT, entity_id TEXT, data_json TEXT);
            CREATE TABLE symbols (id TEXT PRIMARY KEY, entity_id TEXT, scope_id TEXT, name TEXT, path TEXT, is_alias INTEGER DEFAULT 0, has_default INTEGER DEFAULT 0, data_json TEXT);
            CREATE TABLE renders (id TEXT PRIMARY KEY, file_id INTEGER, parent_entity_id TEXT, parent_render_id TEXT, symbol_id TEXT, tag TEXT, render_index INTEGER, line INTEGER, column INTEGER, kind TEXT, data_json TEXT);
            CREATE TABLE relations (file_id INTEGER, from_id INTEGER, to_id INTEGER, kind TEXT, line INTEGER, column INTEGER, data_json TEXT);
            CREATE TABLE id_map (n INTEGER PRIMARY KEY, txt TEXT NOT NULL);
            CREATE TABLE exports (id TEXT PRIMARY KEY, scope_id TEXT, symbol_id TEXT, entity_id TEXT, name TEXT, is_default INTEGER, export_kind TEXT);

            INSERT INTO packages (id, name, version, path) VALUES ('pkg-1', 'test-pkg', '1.0.0', '/root');
            INSERT INTO files (id, path, package_id, hash, fingerprint) VALUES (1, '/root/src/App.tsx', 'pkg-1', 'h1', 'f1');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('s-module', 1, NULL, 'module', NULL);
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('ent-app', 's-module', 'component', 'App', 'function');
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('ent-button', 's-module', 'component', 'Button', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-app', 'ent-app', 's-module', 'App');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-button', 'ent-button', 's-module', 'Button');
            INSERT INTO id_map (n, txt) VALUES (1, 'ent-button'), (2, 'ent-app');
            INSERT INTO relations (file_id, from_id, to_id, kind, line, column, data_json) VALUES (1, 1, 2, 'render', 1, 0, NULL);
        `);
    // Dictionary-compressed usage payload (#260): decoding must restore
    // the JSON so the occurrence label reaches the output edges.
    v21.prepare(
      "INSERT INTO relations (file_id, from_id, to_id, kind, line, column, data_json) VALUES (1, 1, 2, 'usage-read', 2, 0, ?)",
    ).run(
      encodeRowPayload(
        JSON.stringify({
          usageId: "u1",
          line: 2,
          column: 0,
          displayLabel: "run",
        }),
      ),
    );
    v21.close();

    const resultBuffer = runComponentTaskSqlite({
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: v21Path,
    });
    fs.unlinkSync(v21Path);
    const snapshot = materializeSqliteBuffer(resultBuffer as Buffer);
    const edge = snapshot.edges.find(
      (e: OutEdge) => e.label === "render" || e.kind === "render",
    );
    expect(edge).toBeDefined();
    expect(JSON.stringify(snapshot.edges)).toContain("run");
  });

  it("should filter out setState (index 1) for state hooks", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-state', 's-module', 'state', 'count', 'function');
            -- State variable (index 0)
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-state', 'e-state', 's-module', 'count', '[0]');
            -- State setter (index 1) - should be filtered
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-setter', 'e-state', 's-module', 'setCount', '[1]');
        `);

    const context = {
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: dbPath,
    };

    db.close();
    const resultBuffer = runComponentTaskSqlite(context);
    const snapshot = materializeSqliteBuffer(resultBuffer as Buffer);

    const stateNodes = snapshot.nodes.filter(
      (n: OutNode) => n.name === "count" || n.name === "setCount",
    );
    expect(stateNodes.length).toBe(1);
    expect(stateNodes[0].name).toBe("count");
  });

  it("should only show the state value and hide entity-level name and setter", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-state', 's-module', 'state', '[count, setCount]', 'function');
            -- Entity-level pattern name - should be filtered (path is null)
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-pattern', 'e-state', 's-module', '[count, setCount]');
            -- State variable (index 0) - should be shown
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-state', 'e-state', 's-module', 'count', '[0]');
            -- State setter (index 1) - should be filtered
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-setter', 'e-state', 's-module', 'setCount', '[1]');
        `);

    const context = {
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: dbPath,
    };

    db.close();
    const resultBuffer = runComponentTaskSqlite(context);
    const snapshot = materializeSqliteBuffer(resultBuffer as Buffer);

    // Only count should appear
    const stateNodes = snapshot.nodes.filter(
      (n: OutNode) =>
        n.name === "count" ||
        n.name === "setCount" ||
        n.name === "[count, setCount]",
    );
    expect(stateNodes.length).toBe(1);
    expect(stateNodes[0].name).toBe("count");

    // Entity-level name and setter should not appear
    expect(
      snapshot.nodes.find((n: OutNode) => n.name === "[count, setCount]"),
    ).toBeUndefined();
    expect(
      snapshot.nodes.find((n: OutNode) => n.name === "setCount"),
    ).toBeUndefined();
  });

  it("should redirect state setter call relations to the state value symbol", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-caller', 's-module', 'component', 'Caller', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-caller', 'e-caller', 's-module', 'Caller');

            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-state', 's-module', 'state', 'count', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-state', 'e-state', 's-module', 'count', '[0]');
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-setter', 'e-state', 's-module', 'setCount', '[1]');

            -- usage-call from component to setCount should be redirected to count
            INSERT INTO relations (from_id, to_id, kind) VALUES ('sym-caller', 'sym-setter', 'usage-call');
        `);

    const context = {
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: dbPath,
    };

    db.close();
    const resultBuffer = runComponentTaskSqlite(context);
    const snapshot = materializeSqliteBuffer(resultBuffer as Buffer);

    // Edge target should be sym-state (the value), not sym-setter (the setter)
    const edge = snapshot.edges.find(
      (e: OutEdge) => e.source === "sym-caller",
    );
    expect(edge).toBeDefined();
    expect(edge?.target).toBe("sym-state");
    expect(edge?.kind).toBe("usage-call");
  });

  it("should process JSX renders into render groups and combos", () => {
    db.exec(`
            -- Component
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-app', 's-module', 'component', 'App', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-app', 'e-app', 's-module', 'App');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('s-app-block', 1, 's-module', 'block', 'e-app');
            
            -- Render
            INSERT INTO renders (id, file_id, parent_entity_id, tag, kind) VALUES ('r-1', 1, 'e-app', 'div', 'jsx');
        `);

    const context = {
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: dbPath,
    };

    db.close();
    const resultBuffer = runComponentTaskSqlite(context);
    const snapshot = materializeSqliteBuffer(resultBuffer as Buffer);

    // Check for Render Group
    const renderGroup = snapshot.combos.find(
      (c: OutCombo) => c.type === "render-group",
    );
    expect(renderGroup).toBeDefined();
    expect(renderGroup?.combo).toBe("s-app-block");

    // Check for Render item
    const renderItem = snapshot.combos.find(
      (c: OutCombo) => c.type === "render",
    );
    expect(renderItem).toBeDefined();
    expect(renderItem?.name).toBe("div");
    expect(renderItem?.combo).toBe(renderGroup?.id);
  });

  it("should process attribute renders with type=attribute", () => {
    db.exec(`
            -- Component
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-app', 's-module', 'component', 'App', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-app', 'e-app', 's-module', 'App');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('s-app-block', 1, 's-module', 'block', 'e-app');

            -- Attribute render (with parent_render_id)
            INSERT INTO renders (id, file_id, parent_entity_id, parent_render_id, tag, kind) VALUES ('r-attr', 1, 'e-app', 'r-parent', 'onClick', 'attribute');
        `);

    const context = {
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: dbPath,
    };

    db.close();
    const resultBuffer = runComponentTaskSqlite(context);
    const snapshot = materializeSqliteBuffer(resultBuffer as Buffer);

    // Check for attribute combo
    const attrCombo = snapshot.combos.find(
      (c: OutCombo) => c.type === "attribute",
    );
    expect(attrCombo).toBeDefined();
    expect(attrCombo?.name).toBe("onClick");
  });

  it("should hide import nodes and redirect relations", () => {
    db.exec(`
            -- File 2 with export
            INSERT INTO files (id, path, package_id) VALUES (2, '/root/src/Comp.tsx', 'pkg-1');
            INSERT INTO scopes (id, file_id, parent_id, kind) VALUES ('s-comp-module', 2, NULL, 'module');
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-comp', 's-comp-module', 'component', 'Comp', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-comp', 'e-comp', 's-comp-module', 'Comp');
            INSERT INTO exports (id, scope_id, symbol_id, entity_id, name) VALUES ('exp-1', 's-comp-module', 'sym-comp', 'e-comp', 'Comp');

            -- File 1 with import and usage
            INSERT INTO entities (id, scope_id, kind, name, type, data_json) VALUES ('e-import', 's-module', 'import', 'Comp', 'data', '{"source":"/root/src/Comp.tsx","importedName":"Comp"}');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-import', 'e-import', 's-module', 'Comp');
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-app', 's-module', 'component', 'App', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-app', 'e-app', 's-module', 'App');
            
            -- Relation from App -> Import
            INSERT INTO relations (from_id, to_id, kind, data_json) VALUES ('sym-app', 'sym-import', 'usage-read', '{"filePath":"/root/src/App.tsx", "line":10}');
        `);

    const context = {
      projectRoot: "/root",
      viewType: "component",
      cacheDbPath: dbPath,
    };
    db.close();
    const snapshot = materializeSqliteBuffer(
      runComponentTaskSqlite(context) as Buffer,
    );

    // Verify import node is NOT present
    const importNode = snapshot.nodes.find(
      (n: OutNode) => n.id === "sym-import",
    );
    expect(importNode).toBeUndefined();

    // Verify edge is redirected to sym-comp
    const edge = snapshot.edges.find((e: OutEdge) => e.target === "sym-comp");
    expect(edge).toBeDefined();
    expect(edge?.source).toBe("sym-app");
    expect(edge?.kind).toBe("usage-read");
  });

  it("groups repeated usage relations into a single edge with occurrences", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-app', 's-module', 'component', 'App', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-app', 'e-app', 's-module', 'App');
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-util', 's-module', 'function', 'util', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-util', 'e-util', 's-module', 'util');

            INSERT INTO relations (from_id, to_id, kind, data_json) VALUES ('sym-app', 'sym-util', 'usage-read', '{"line":10}');
            INSERT INTO relations (from_id, to_id, kind, data_json) VALUES ('sym-app', 'sym-util', 'usage-read', '{"line":20}');
        `);

    db.close();
    const snapshot = materializeSqliteBuffer(
      runComponentTaskSqlite({
        projectRoot: "/root",
        viewType: "component",
        cacheDbPath: dbPath,
      }) as Buffer,
    );

    const edge = snapshot.edges.find(
      (e: OutEdge) => e.source === "sym-app" && e.target === "sym-util",
    );
    expect(edge).toBeDefined();

    const meta = JSON.parse(edge?.meta_json || "{}");
    expect(meta.usageCount).toBe(2);
    expect(meta.usages).toHaveLength(2);
  });

  it("should group destructured variables by their path", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-hook', 's-module', 'hook', 'useTable', 'data');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-hook', 'e-hook', 's-module', 'useTable');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('s-app-block', 1, 's-module', 'block', NULL);

            -- Destructured symbol with path ["rows", "0", "original"]
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-orig', 'e-hook', 's-app-block', 'original', '["rows", "0", "original"]');
        `);

    db.close();
    const snapshot = materializeSqliteBuffer(
      runComponentTaskSqlite({
        projectRoot: "/root",
        viewType: "component",
        cacheDbPath: dbPath,
      }) as Buffer,
    );

    // Path should create combos: s-app-block:source:e-hook -> ...path:rows -> ...path:rows/0
    const rowsCombo = snapshot.combos.find((c: OutCombo) => c.name === "rows");
    const indexCombo = snapshot.combos.find((c: OutCombo) => c.name === "0");

    expect(rowsCombo).toBeDefined();
    expect(indexCombo).toBeDefined();
    expect(indexCombo?.combo).toBe(rowsCombo?.id);

    const node = snapshot.nodes.find((n: OutNode) => n.id === "sym-orig");
    expect(node?.combo).toBe(indexCombo?.id);
  });

  it("should show effect nodes and their dependencies", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type, data_json) VALUES (
                'e-app', 's-module', 'component', 'App', 'function',
                '{"effects": {"eff-1": {"name": "useEffect", "loc": {"line": 10, "column": 5}, "reactDeps": [{"id": "sym-dep"}]}}}'
            );
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('sym-app', 'e-app', 's-module', 'App');
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('e-dep', 's-module', 'state', 'count', 'data');
            INSERT INTO symbols (id, entity_id, scope_id, name, path) VALUES ('sym-dep', 'e-dep', 's-module', 'count', '[]');
        `);

    db.close();
    const snapshot = materializeSqliteBuffer(
      runComponentTaskSqlite({
        projectRoot: "/root",
        viewType: "component",
        cacheDbPath: dbPath,
      }) as Buffer,
    );

    const effectCombo = snapshot.combos.find(
      (c: OutCombo) => c.id === "eff-1",
    );
    expect(effectCombo).toBeDefined();
    expect(effectCombo?.type).toBe("effect");

    const edge = snapshot.edges.find(
      (e: OutEdge) => e.target === "eff-1" && e.source === "sym-dep",
    );
    expect(edge).toBeDefined();
    expect(edge?.kind).toBe("usage-read");
  });

  it("should not create a source group for non-alias single-segment hook selector paths", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type, data_json) VALUES ('e-selector', 's-module', 'hook', 'selectedSubProjects', 'data', '{"call":{"name":"useAppStateStore"}}');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('s-app-block', 1, 's-module', 'block', NULL);
            INSERT INTO symbols (id, entity_id, scope_id, name, path, is_alias) VALUES ('sym-selector', 'e-selector', 's-app-block', 'selectedSubProjects', '["selectedSubProjects"]', 0);
        `);

    db.close();
    const snapshot = materializeSqliteBuffer(
      runComponentTaskSqlite({
        projectRoot: "/root",
        viewType: "component",
        cacheDbPath: dbPath,
      }) as Buffer,
    );

    const sourceCombo = snapshot.combos.find(
      (c: OutCombo) => c.id === "s-app-block:source:e-selector",
    );
    expect(sourceCombo).toBeUndefined();

    const selectorNode = snapshot.nodes.find(
      (n: OutNode) => n.id === "sym-selector",
    );
    expect(selectorNode?.combo).toBe("s-app-block");
  });

  it("should use the caller name when a real hook source group is created", () => {
    db.exec(`
            INSERT INTO entities (id, scope_id, kind, name, type, data_json) VALUES ('e-selector', 's-module', 'hook', 'selectedSubProjects', 'data', '{"call":{"name":"useAppStateStore"}}');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('s-app-block', 1, 's-module', 'block', NULL);
            INSERT INTO symbols (id, entity_id, scope_id, name, path, is_alias) VALUES ('sym-selector', 'e-selector', 's-app-block', 'selectedSubProjects', '["data","selectedSubProjects"]', 1);
        `);

    db.close();
    const snapshot = materializeSqliteBuffer(
      runComponentTaskSqlite({
        projectRoot: "/root",
        viewType: "component",
        cacheDbPath: dbPath,
      }) as Buffer,
    );

    const sourceCombo = snapshot.combos.find(
      (c: OutCombo) => c.id === "s-app-block:source:e-selector",
    );
    expect(sourceCombo).toBeDefined();
    expect(sourceCombo?.name).toBe("useAppStateStore");
  });

  it("should redirect cross-package imports using package names", () => {
    db.exec(`
            INSERT INTO packages (id, name, version, path) VALUES ('pkg-2', '@workspace/pkg-b', '1.0.0', 'packages/pkg-b');
            INSERT INTO files (id, path, package_id, hash, fingerprint) VALUES (2, '/packages/pkg-b/src/Comp.tsx', 'pkg-2', 'h2', 'f2');
            INSERT INTO scopes (id, file_id, parent_id, kind, entity_id) VALUES ('workspace:pkg-b:s-comp-module', 2, NULL, 'module', NULL);
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('workspace:pkg-b:e-comp', 'workspace:pkg-b:s-comp-module', 'component', 'Comp', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('workspace:pkg-b:sym-comp', 'workspace:pkg-b:e-comp', 'workspace:pkg-b:s-comp-module', 'Comp');
            INSERT INTO exports (id, scope_id, symbol_id, entity_id, name, is_default) VALUES ('workspace:pkg-b:exp-1', 'workspace:pkg-b:s-comp-module', 'workspace:pkg-b:sym-comp', 'workspace:pkg-b:e-comp', 'Comp', 0);

            INSERT INTO entities (id, scope_id, kind, name, type, data_json) VALUES ('workspace:pkg-a:e-import', 's-module', 'import', 'Comp', 'data', '{"source":"@workspace/pkg-b","importedName":"Comp","type":"named"}');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('workspace:pkg-a:sym-import', 'workspace:pkg-a:e-import', 's-module', 'Comp');
            INSERT INTO entities (id, scope_id, kind, name, type) VALUES ('workspace:pkg-a:e-caller', 's-module', 'component', 'caller', 'function');
            INSERT INTO symbols (id, entity_id, scope_id, name) VALUES ('workspace:pkg-a:sym-caller', 'workspace:pkg-a:e-caller', 's-module', 'caller');
            INSERT INTO relations (from_id, to_id, kind, line, column, data_json) VALUES ('workspace:pkg-a:sym-caller', 'workspace:pkg-a:sym-import', 'usage-call', 10, 5, NULL);
        `);

    db.close();
    const snapshot = materializeSqliteBuffer(
      runComponentTaskSqlite({
        projectRoot: "/root",
        viewType: "component",
        cacheDbPath: dbPath,
      }) as Buffer,
    );

    const usageEdge = snapshot.edges.find(
      (e: OutEdge) => e.kind === "usage-call",
    );
    expect(usageEdge).toBeDefined();
    expect(usageEdge?.source).toBe("workspace:pkg-a:sym-caller");
    expect(usageEdge?.target).toBe("workspace:pkg-b:sym-comp");
  });
});
