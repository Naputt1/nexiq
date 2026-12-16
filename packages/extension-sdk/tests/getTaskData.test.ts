import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getTaskData, type TaskContext } from "../src/index.js";
import {
  buildStoreContractId,
  initStoreTables,
  refreshStoreTables,
} from "../src/stores.js";

// #263: getTaskData must read pre-v21 TEXT package DBs (and TEXT staging
// copies) verbatim, and select relations.label / scopes.parent_ref when
// those columns exist — without crashing when they do not.

const TEXT_PKG_DDL = `
  CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, package_id TEXT);
  CREATE TABLE scopes (
    id TEXT PRIMARY KEY, file_id INTEGER NOT NULL, parent_id TEXT,
    parent_ref TEXT, kind TEXT NOT NULL, entity_id TEXT, data_json TEXT
  );
  CREATE TABLE entities (
    id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT, name TEXT,
    type TEXT, line INTEGER, "column" INTEGER, end_line INTEGER,
    end_column INTEGER, declaration_kind TEXT, data_json TEXT
  );
  CREATE TABLE symbols (
    id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, scope_id TEXT NOT NULL,
    name TEXT, path TEXT, is_alias INTEGER, has_default INTEGER, data_json TEXT
  );
  CREATE TABLE renders (
    id TEXT PRIMARY KEY, file_id INTEGER NOT NULL, parent_entity_id TEXT NOT NULL,
    parent_render_id TEXT, symbol_id TEXT, tag TEXT, render_index INTEGER,
    line INTEGER, "column" INTEGER, kind TEXT, data_json TEXT
  );
  CREATE TABLE exports (
    id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, symbol_id TEXT,
    entity_id TEXT, name TEXT, is_default INTEGER
  );
  CREATE TABLE relations (
    file_id INTEGER, from_id TEXT, to_id TEXT, kind TEXT,
    line INTEGER, "column" INTEGER, data_json TEXT, label TEXT
  );
`;

const INTERNED_PKG_DDL = `
  CREATE TABLE id_map (n INTEGER PRIMARY KEY, txt TEXT NOT NULL);
  CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, package_id TEXT);
  CREATE TABLE scopes (
    id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, parent_id INTEGER,
    parent_ref INTEGER, kind TEXT NOT NULL, entity_id INTEGER, data_json TEXT
  );
  CREATE TABLE entities (
    id INTEGER PRIMARY KEY, scope_id INTEGER NOT NULL, kind TEXT, name TEXT,
    type TEXT, line INTEGER, "column" INTEGER, end_line INTEGER,
    end_column INTEGER, declaration_kind TEXT, data_json TEXT
  );
  CREATE TABLE symbols (
    id INTEGER PRIMARY KEY, entity_id INTEGER NOT NULL, scope_id INTEGER NOT NULL,
    name TEXT, path TEXT, is_alias INTEGER, has_default INTEGER, data_json TEXT
  );
  CREATE TABLE renders (
    id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, parent_entity_id INTEGER NOT NULL,
    parent_render_id INTEGER, symbol_id INTEGER, tag TEXT, render_index INTEGER,
    line INTEGER, "column" INTEGER, kind TEXT, data_json TEXT
  );
  CREATE TABLE exports (
    id INTEGER PRIMARY KEY, scope_id INTEGER NOT NULL, symbol_id INTEGER,
    entity_id INTEGER, name TEXT, is_default INTEGER
  );
  CREATE TABLE relations (
    file_id INTEGER, from_id INTEGER, to_id INTEGER, kind TEXT,
    line INTEGER, "column" INTEGER, data_json TEXT, label TEXT
  );
`;

describe("getTaskData legacy/interned schemas (#263)", () => {
  const tmpDirs: string[] = [];
  const databases: Database.Database[] = [];

  afterEach(() => {
    for (const db of databases.splice(0)) db.close();
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTmpDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-sdk-"));
    tmpDirs.push(dir);
    return dir;
  };

  const openFileDb = (filePath: string): Database.Database => {
    const db = new Database(filePath);
    databases.push(db);
    return db;
  };

  const openMemoryDb = (): Database.Database => {
    const db = new Database(":memory:");
    databases.push(db);
    return db;
  };

  function seedTextPkg(db: Database.Database): void {
    db.exec(TEXT_PKG_DDL);
    db.prepare("INSERT INTO files VALUES (1, 'src/a.vue', 'pkg-a')").run();
    db.prepare("INSERT INTO scopes VALUES ('s1', 1, NULL, 's2', 'block', 'e1', '{}')").run();
    db.prepare("INSERT INTO scopes VALUES ('s2', 1, 's1', NULL, 'module', NULL, '{}')").run();
    db.prepare(
      "INSERT INTO entities VALUES ('e1', 's1', 'component', 'A', 'function', 1, 0, 9, 1, 'function', '{}')",
    ).run();
    db.prepare("INSERT INTO symbols VALUES ('sym1', 'e1', 's1', 'A', 'src/a.vue', 0, 1, '{}')").run();
    db.prepare(
      "INSERT INTO renders VALUES ('r1', 1, 'e1', NULL, 'sym1', 'A', 0, 2, 4, 'component', '{}')",
    ).run();
    db.prepare("INSERT INTO exports VALUES ('ex1', 's1', NULL, 'e1', 'A', 1)").run();
    db.prepare(
      "INSERT INTO relations VALUES (1, 'e1', 'sym1', 'renders', 2, 4, '{}', 'lbl-a')",
    ).run();
  }

  function seedInternedPkg(db: Database.Database): void {
    db.exec(INTERNED_PKG_DDL);
    const map = db.prepare("INSERT INTO id_map (n, txt) VALUES (?, ?)");
    for (const [n, txt] of [
      [1, "s1"],
      [2, "s2"],
      [3, "e1"],
      [4, "sym1"],
      [5, "r1"],
      [6, "ex1"],
    ] as const) {
      map.run(n, txt);
    }
    db.prepare("INSERT INTO files VALUES (1, 'src/b.vue', 'pkg-b')").run();
    db.prepare("INSERT INTO scopes VALUES (1, 1, NULL, 2, 'block', 3, '{}')").run();
    db.prepare("INSERT INTO scopes VALUES (2, 1, 1, NULL, 'module', NULL, '{}')").run();
    db.prepare(
      "INSERT INTO entities VALUES (3, 1, 'component', 'B', 'function', 1, 0, 9, 1, 'function', '{}')",
    ).run();
    db.prepare("INSERT INTO symbols VALUES (4, 3, 1, 'B', 'src/b.vue', 0, 1, '{}')").run();
    db.prepare(
      "INSERT INTO renders VALUES (5, 1, 3, NULL, 4, 'B', 0, 2, 4, 'component', '{}')",
    ).run();
    db.prepare("INSERT INTO exports VALUES (6, 1, NULL, 3, 'B', 1)").run();
    db.prepare(
      "INSERT INTO relations VALUES (1, 3, 4, 'renders', 2, 4, '{}', 'lbl-b')",
    ).run();
  }

  it("aggregates TEXT and interned workspace packages with prefixed ids, parent_ref and label", () => {
    const tmpDir = makeTmpDir();
    const textPkgPath = path.join(tmpDir, "a.db");
    const textPkg = openFileDb(textPkgPath);
    seedTextPkg(textPkg);
    textPkg.close();
    databases.splice(databases.indexOf(textPkg), 1);

    const internedPkgPath = path.join(tmpDir, "b.db");
    const internedPkg = openFileDb(internedPkgPath);
    seedInternedPkg(internedPkg);
    internedPkg.close();
    databases.splice(databases.indexOf(internedPkg), 1);

    const indexDb = openMemoryDb();
    indexDb.exec(
      "CREATE TABLE workspace_packages (package_id TEXT, db_path TEXT, name TEXT, version TEXT, path TEXT)",
    );
    const insertPkg = indexDb.prepare(
      "INSERT INTO workspace_packages VALUES (?, ?, ?, ?, ?)",
    );
    insertPkg.run("pkg-a", textPkgPath, "pkg-a", "1.0.0", "packages/a");
    insertPkg.run("pkg-b", internedPkgPath, "pkg-b", "1.0.0", "packages/b");

    const context: TaskContext = {
      db: indexDb,
      projectRoot: tmpDir,
      viewType: "component",
    };
    const data = getTaskData(context);

    const a = "workspace:pkg-a:";
    const b = "workspace:pkg-b:";

    // Scopes: parent_ref prefixed when set, NULL preserved; parent_id same.
    const scopeA1 = data.scopes.find((s) => s.id === `${a}s1`);
    expect(scopeA1?.parent_ref).toBe(`${a}s2`);
    expect(scopeA1?.parent_id).toBeNull();
    expect(scopeA1?.entity_id).toBe(`${a}e1`);
    const scopeA2 = data.scopes.find((s) => s.id === `${a}s2`);
    expect(scopeA2?.parent_ref).toBeNull();
    expect(scopeA2?.parent_id).toBe(`${a}s1`);

    const scopeB1 = data.scopes.find((s) => s.id === `${b}s1`);
    expect(scopeB1?.parent_ref).toBe(`${b}s2`);
    expect(scopeB1?.entity_id).toBe(`${b}e1`);

    // Entities / symbols: ids and references prefixed on both paths.
    expect(data.entities.find((e) => e.id === `${a}e1`)?.scope_id).toBe(`${a}s1`);
    expect(data.entities.find((e) => e.id === `${b}e1`)?.scope_id).toBe(`${b}s1`);
    expect(data.symbols.find((s) => s.id === `${a}sym1`)?.entity_id).toBe(`${a}e1`);
    expect(data.symbols.find((s) => s.id === `${b}sym1`)?.scope_id).toBe(`${b}s1`);

    // Renders: nullable parent_render_id stays NULL, symbol_id prefixed.
    const renderA = data.renders.find((r) => r.id === `${a}r1`);
    expect(renderA?.parent_render_id).toBeNull();
    expect(renderA?.symbol_id).toBe(`${a}sym1`);
    expect(renderA?.parent_entity_id).toBe(`${a}e1`);
    const renderB = data.renders.find((r) => r.id === `${b}r1`);
    expect(renderB?.parent_render_id).toBeNull();
    expect(renderB?.symbol_id).toBe(`${b}sym1`);

    // Exports: nullable symbol_id stays NULL, entity_id prefixed.
    const exportA = data.exports.find((e) => e.id === `${a}ex1`);
    expect(exportA?.symbol_id).toBeNull();
    expect(exportA?.entity_id).toBe(`${a}e1`);
    expect(data.exports.find((e) => e.id === `${b}ex1`)?.scope_id).toBe(`${b}s1`);

    // Relations: endpoints prefixed/demapped and label selected on both paths.
    const relA = data.relations.find((r) => r.from_id === `${a}e1`);
    expect(relA?.to_id).toBe(`${a}sym1`);
    expect(relA?.label).toBe("lbl-a");
    const relB = data.relations.find((r) => r.from_id === `${b}e1`);
    expect(relB?.to_id).toBe(`${b}sym1`);
    expect(relB?.label).toBe("lbl-b");
  });

  it("workspace store aggregation prefixes contract ids on both rows (#312)", () => {
    const tmpDir = makeTmpDir();
    const pkgPath = path.join(tmpDir, "a.db");
    const pkgDb = openFileDb(pkgPath);
    seedTextPkg(pkgDb);
    initStoreTables(pkgDb);
    const cid = buildStoreContractId(
      "zustand",
      "useThemeStore",
      "/src/themeStore.ts",
    );
    refreshStoreTables(
      pkgDb,
      [
        {
          id: cid,
          kind: "store",
          framework: "zustand",
          source: "code",
          confidence: 0.9,
          name: "useThemeStore",
          filePath: "/src/themeStore.ts",
        },
      ],
      [
        {
          contractId: cid,
          direction: "read",
          confidence: 0.85,
          filePath: "/src/Panel.tsx",
          line: 2,
          column: 0,
          data: { key: "theme" },
        },
      ],
    );
    pkgDb.close();
    databases.splice(databases.indexOf(pkgDb), 1);

    const indexDb = openMemoryDb();
    indexDb.exec(
      "CREATE TABLE workspace_packages (package_id TEXT, db_path TEXT, name TEXT, version TEXT, path TEXT)",
    );
    indexDb
      .prepare("INSERT INTO workspace_packages VALUES (?, ?, ?, ?, ?)")
      .run("pkg-a", pkgPath, "pkg-a", "1.0.0", "packages/a");

    const context: TaskContext = {
      db: indexDb,
      projectRoot: tmpDir,
      viewType: "component",
    };
    const data = getTaskData(context);
    const contracts = data.store_contracts ?? [];
    const links = data.store_links ?? [];
    expect(contracts).toHaveLength(1);
    expect(links).toHaveLength(1);
    expect(contracts[0]?.id).toBe(`workspace:pkg-a:${cid}`);
    // The join key must carry the same prefix or consumers see zero links.
    expect(links[0]?.contract_id).toBe(contracts[0]?.id);
  });

  function makeSingleDb(withLabel: boolean): Database.Database {
    const db = openMemoryDb();
    db.exec(`
      CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT);
      CREATE TABLE entities (id TEXT PRIMARY KEY, scope_id TEXT, data_json TEXT);
      CREATE TABLE scopes (id TEXT PRIMARY KEY, file_id INTEGER, parent_id TEXT, kind TEXT, entity_id TEXT, data_json TEXT);
      CREATE TABLE symbols (id TEXT PRIMARY KEY, entity_id TEXT, scope_id TEXT, data_json TEXT);
      CREATE TABLE renders (id TEXT PRIMARY KEY, parent_entity_id TEXT, data_json TEXT);
      CREATE TABLE relations (
        file_id INTEGER, from_id TEXT, to_id TEXT, kind TEXT,
        line INTEGER, "column" INTEGER, data_json TEXT${withLabel ? ", label TEXT" : ""}
      );
    `);
    db.prepare(
      `INSERT INTO relations VALUES (1, 'e1', 'e2', 'calls', 1, 0, '{}'${withLabel ? ", 'lbl-s'" : ""})`,
    ).run();
    return db;
  }

  it("single-project path selects relations.label when the column exists", () => {
    const db = makeSingleDb(true);
    const data = getTaskData({
      db,
      projectRoot: "/project",
      viewType: "component",
    });
    expect(data.relations).toHaveLength(1);
    expect(data.relations[0]?.from_id).toBe("e1");
    expect(data.relations[0]?.label).toBe("lbl-s");
  });

  it("single-project path does not crash when relations.label is absent", () => {
    const db = makeSingleDb(false);
    const data = getTaskData({
      db,
      projectRoot: "/project",
      viewType: "component",
    });
    expect(data.relations).toHaveLength(1);
    expect(data.relations[0]?.from_id).toBe("e1");
    expect(data.relations[0]?.label).toBeUndefined();
  });
});
