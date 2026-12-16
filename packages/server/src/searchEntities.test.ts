import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import { ProjectManager } from "./projectManager.js";

vi.mock("@parcel/watcher", () => ({
  subscribe: vi.fn(async () => ({ unsubscribe: vi.fn(async () => {}) })),
}));

// The analysis itself is not under test: searchEntities reads the SQLite
// files, so they are seeded by hand with the same schema the analyser
// produces and `analyzeProject` is stubbed to a no-op.
vi.mock("@nexiq/analyser", () => ({
  analyzeProject: vi.fn(async () => ({ src: "", files: {}, edges: [] })),
  readMemoryBudget: vi.fn(() => ({
    totalMB: 8192,
    totalWorkers: 4,
    parentHeapMB: 512,
    workerHeapMB: 1024,
    gcInterval: 0,
  })),
  discoverWorkspacePackages: vi.fn(() => []),
  getWorkspacePatterns: vi.fn(() => []),
}));

interface SeedEntitySpec {
  /** Path as stored in this DB's files table. */
  file: string;
  name: string;
  kind: string;
  line?: number;
  column?: number;
  dataJson?: string;
  exportNames?: string[];
  /** Override the otherwise-unique entity id (used for collision tests). */
  entityId?: string;
}

/**
 * Package DBs are created with the analyser's real SqliteDB (full schema,
 * correct user_version) and then seeded by hand, so `searchEntities` reads
 * exactly the schema it reads in production.
 */
function seedPackageDb(dbPath: string, entities: SeedEntitySpec[]): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const schemaDb = new SqliteDB(dbPath);
  schemaDb.close();
  const db = new Database(dbPath);

  const fileScopeIds = new Map<string, number>();
  const intern = (txt: string): number => {
    db.prepare("INSERT OR IGNORE INTO id_map (txt) VALUES (?)").run(txt);
    return (
      db.prepare("SELECT n FROM id_map WHERE txt = ?").get(txt) as {
        n: number;
      }
    ).n;
  };
  let counter = 0;
  for (const spec of entities) {
    let scopeId = fileScopeIds.get(spec.file);
    if (scopeId === undefined) {
      const info = db
        .prepare("INSERT INTO files (path, hash, fingerprint) VALUES (?, '', '')")
        .run(spec.file);
      scopeId = intern(`scope:${spec.file}`);
      db.prepare(
        "INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')",
      ).run(scopeId, Number(info.lastInsertRowid));
      fileScopeIds.set(spec.file, scopeId);
    }

    const entityId = intern(spec.entityId ?? `ent:${++counter}:${spec.name}`);
    db.prepare(
      `INSERT INTO entities (id, scope_id, kind, name, line, "column", data_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entityId,
      scopeId,
      spec.kind,
      spec.name,
      spec.line ?? 1,
      spec.column ?? 1,
      spec.dataJson ?? null,
    );

    if (spec.exportNames && spec.exportNames.length > 0) {
      const symbolId = intern(`sym:${spec.entityId ?? entityId}`);
      db.prepare(
        "INSERT INTO symbols (id, entity_id, scope_id, name) VALUES (?, ?, ?, ?)",
      ).run(symbolId, entityId, scopeId, spec.name);
      for (const exportName of spec.exportNames) {
        db.prepare(
          "INSERT INTO exports (id, scope_id, symbol_id, name, is_default) VALUES (?, ?, ?, ?, 0)",
        ).run(intern(`exp:${entityId}:${exportName}`), scopeId, symbolId, exportName);
      }
    }
  }
  db.close();
}

interface SeedWorkspacePackage {
  name: string;
  /** Workspace-relative package path. */
  path: string;
  entities: SeedEntitySpec[];
}

interface SeedExportIndexRow {
  packageName: string;
  /** Package-relative file path, as stored in the package DB's files table. */
  filePath: string;
  exportName: string;
}

/** Replicates getProjectStoragePaths for a non-multi, non-subProject open. */
function centralWorkspaceDbPath(root: string): string {
  const pathHash = crypto
    .createHash("sha256")
    .update(fs.realpathSync(root))
    .digest("hex")
    .slice(0, 8);
  const safeBaseName = path
    .basename(root)
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 50);
  return path.join(root, ".nexiq", "cache", `${safeBaseName}-${pathHash}.sqlite`);
}

/** Replicates the root package DB redirect path from _openProjectInternal. */
function rootPackageDbPath(root: string): string {
  return path.join(
    root,
    ".nexiq",
    "packages",
    `${root.replace(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`,
  );
}

function seedWorkspaceCentralDb(
  dbPath: string,
  packages: Array<{
    name: string;
    path: string;
    db_path: string;
  }>,
  exportIndex: SeedExportIndexRow[],
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("user_version = 9");
  db.exec(`
    CREATE TABLE workspace_packages (
      package_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT,
      path TEXT NOT NULL,
      db_path TEXT NOT NULL
    );
    CREATE TABLE package_export_index (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      package_id TEXT NOT NULL,
      package_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      export_name TEXT NOT NULL,
      export_type TEXT NOT NULL,
      export_kind TEXT NOT NULL,
      export_id TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insertPackage = db.prepare(
    "INSERT INTO workspace_packages (package_id, name, version, path, db_path) VALUES (?, ?, '0.0.0', ?, ?)",
  );
  packages.forEach((pkg, index) => {
    insertPackage.run(`pkg-${index}`, pkg.name, pkg.path, pkg.db_path);
  });
  const insertExport = db.prepare(
    `INSERT INTO package_export_index
     (id, run_id, package_id, package_name, file_path, export_name, export_type, export_kind, export_id, is_default)
     VALUES (?, 'run-1', ?, ?, ?, ?, 'function', 'named', ?, 0)`,
  );
  exportIndex.forEach((row, index) => {
    insertExport.run(
      `exp-idx-${index}`,
      row.packageName,
      row.packageName,
      row.filePath,
      row.exportName,
      row.exportName,
    );
  });
  db.close();
}

describe("searchEntities (find_entity)", () => {
  let projectManager: ProjectManager;
  let tmpRoot: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    projectManager = new ProjectManager();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-find-entity-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** Single-package project: the central sqlitePath holds the entities. */
  async function setupSimpleProject(entities: SeedEntitySpec[]): Promise<string> {
    const root = path.join(tmpRoot, "app");
    fs.mkdirSync(root, { recursive: true });
    seedPackageDb(centralWorkspaceDbPath(root), entities);
    return root;
  }

  /** Monorepo fixture: root package DB + workspace package DBs + central DB. */
  async function setupWorkspaceFixture(spec: {
    rootEntities: SeedEntitySpec[];
    packages: SeedWorkspacePackage[];
    exportIndex?: SeedExportIndexRow[];
  }): Promise<string> {
    const root = path.join(tmpRoot, "mono");
    fs.mkdirSync(root, { recursive: true });

    const rootDbPath = rootPackageDbPath(root);
    seedPackageDb(rootDbPath, spec.rootEntities);

    const packageRows = [
      {
        name: "@mono/root",
        path: root,
        db_path: rootDbPath,
      },
      ...spec.packages.map((pkg) => {
        const dbPath = path.join(
          root,
          ".nexiq",
          "packages",
          `${pkg.name.replace(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`,
        );
        seedPackageDb(dbPath, pkg.entities);
        return { name: pkg.name, path: path.join(root, pkg.path), db_path: dbPath };
      }),
    ];

    seedWorkspaceCentralDb(
      centralWorkspaceDbPath(root),
      packageRows,
      spec.exportIndex ?? [],
    );
    return root;
  }

  it("ranks tiered fuzzy matches end-to-end over a real DB", async () => {
    const root = await setupSimpleProject([
      { file: "/src/sidebar.tsx", name: "sidebar", kind: "component", exportNames: ["sidebar"] },
      { file: "/src/SideBar.tsx", name: "SideBar", kind: "component", exportNames: ["SideBar"] },
      { file: "/src/SidebarNavigation.tsx", name: "SidebarNavigation", kind: "component", exportNames: ["SidebarNavigation"] },
      { file: "/src/useSidebarState.ts", name: "useSidebarState", kind: "hook" },
      { file: "/src/Sidebr.tsx", name: "Sidebr", kind: "component" },
      { file: "/src/AuthModal.tsx", name: "AuthModal", kind: "component", exportNames: ["AuthModal"] },
    ]);

    const result = await projectManager.searchEntities(root, "sidebar");

    expect(result.found).toBe(true);
    expect(result.matches.map((m) => m.name)).toEqual([
      "sidebar",
      "SideBar",
      "useSidebarState",
      "SidebarNavigation",
      "Sidebr",
    ]);
    expect(result.matches.map((m) => m.matchTier)).toEqual([
      "exact",
      "case-insensitive",
      "substring",
      "substring",
      "levenshtein",
    ]);
    // Identity blocks carry the chainable fields.
    const first = result.matches[0]!;
    expect(first.kind).toBe("component");
    expect(first.packageName).toBe("app");
    expect(first.filePath).toBe("/src/sidebar.tsx");
    expect(first.isExported).toBe(true);
    expect(first.exportNames).toEqual(["sidebar"]);
    expect(first.line).toBe(1);
    expect(typeof first.score).toBe("number");
    // candidatesConsidered = rows that passed the (intentionally broad)
    // prefilter and reached the ranker, including the one the ranker drops.
    expect(result.searched).toEqual({ packages: 1, entities: 6 });
    expect(result.matches.some((m) => m.name === "AuthModal")).toBe(false);
  });

  it("kind filter excludes other kinds", async () => {
    const root = await setupSimpleProject([
      { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component", exportNames: ["Sidebar"] },
      { file: "/src/useSidebarState.ts", name: "useSidebarState", kind: "hook" },
      { file: "/src/sidebarHelper.ts", name: "sidebarHelper", kind: "function" },
    ]);

    const hooksOnly = await projectManager.searchEntities(root, "sidebar", {
      kinds: ["hook"],
    });
    expect(hooksOnly.matches.map((m) => m.name)).toEqual(["useSidebarState"]);

    const componentsOnly = await projectManager.searchEntities(root, "sidebar", {
      kinds: ["component"],
    });
    expect(componentsOnly.matches.map((m) => m.name)).toEqual(["Sidebar"]);

    const everything = await projectManager.searchEntities(root, "sidebar");
    expect(new Set(everything.matches.map((m) => m.name)).size).toBe(3);
  });

  it("unions matches from the root DB and a workspace package DB", async () => {
    const root = await setupWorkspaceFixture({
      rootEntities: [
        { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component", exportNames: ["Sidebar"] },
      ],
      packages: [
        {
          name: "@mono/ui",
          path: "packages/ui",
          entities: [
            {
              file: "src/SidebarFooter.tsx",
              name: "SidebarFooter",
              kind: "component",
              exportNames: ["SidebarFooter"],
            },
          ],
        },
      ],
    });

    const result = await projectManager.searchEntities(root, "sidebar");

    expect(result.found).toBe(true);
    expect(result.searched.packages).toBe(2);
    const rootMatch = result.matches.find((m) => m.name === "Sidebar");
    const uiMatch = result.matches.find((m) => m.name === "SidebarFooter");
    expect(rootMatch).toMatchObject({
      packageName: "@mono/root",
      filePath: "/src/Sidebar.tsx",
    });
    expect(uiMatch).toMatchObject({
      packageName: "@mono/ui",
      filePath: "/packages/ui/src/SidebarFooter.tsx",
    });
  });

  it("returns both same-named components in different files (collision)", async () => {
    const root = await setupSimpleProject([
      { file: "/src/a/Sidebar.tsx", name: "Sidebar", kind: "component", exportNames: ["Sidebar"] },
      { file: "/src/b/Sidebar.tsx", name: "Sidebar", kind: "component", exportNames: ["Sidebar"] },
    ]);

    const result = await projectManager.searchEntities(root, "sidebar");

    expect(result.found).toBe(true);
    expect(result.matches).toHaveLength(2);
    expect(result.matches.map((m) => m.filePath).sort()).toEqual([
      "/src/a/Sidebar.tsx",
      "/src/b/Sidebar.tsx",
    ]);
  });

  it("reaches the right entity from a garbled query via the levenshtein tier", async () => {
    const root = await setupSimpleProject([
      { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component", exportNames: ["Sidebar"] },
      { file: "/src/AuthModal.tsx", name: "AuthModal", kind: "component" },
    ]);

    const result = await projectManager.searchEntities(root, "sidebr");

    expect(result.found).toBe(true);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      name: "Sidebar",
      matchTier: "levenshtein",
    });
  });

  it("honors limit and projects matches to the requested fields", async () => {
    const root = await setupSimpleProject([
      { file: "/src/sidebar.tsx", name: "sidebar", kind: "component", exportNames: ["sidebar"] },
      { file: "/src/SideBar.tsx", name: "SideBar", kind: "component", exportNames: ["SideBar"] },
      { file: "/src/SidebarNavigation.tsx", name: "SidebarNavigation", kind: "component" },
      { file: "/src/useSidebarState.ts", name: "useSidebarState", kind: "hook" },
    ]);

    const result = await projectManager.searchEntities(root, "sidebar", {
      limit: 2,
      fields: ["name", "kind", "matchTier", "packageName"],
    });

    expect(result.found).toBe(true);
    expect(result.matches).toHaveLength(2);
    expect(result.matches.map((m) => m.name)).toEqual(["sidebar", "SideBar"]);
    for (const match of result.matches) {
      expect(Object.keys(match).sort()).toEqual([
        "kind",
        "matchTier",
        "name",
        "packageName",
      ]);
    }
  });

  it("returns found:false with empty matches when nothing matches", async () => {
    const root = await setupSimpleProject([
      { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component" },
    ]);

    const result = await projectManager.searchEntities(root, "zzqqxxww");

    expect(result.found).toBe(false);
    expect(result.matches).toEqual([]);
    expect(result.searched).toEqual({ packages: 1, entities: 0 });
  });

  it("exportsOnly keeps exported entities, including the export-index fallback", async () => {
    const root = await setupWorkspaceFixture({
      rootEntities: [
        { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component", exportNames: ["Sidebar"] },
        { file: "/src/SidebarInternal.tsx", name: "SidebarInternal", kind: "component" },
      ],
      packages: [
        {
          name: "@mono/ui",
          path: "packages/ui",
          entities: [
            // No local exports row: the central export index is the only signal.
            { file: "src/SidebarFooter.tsx", name: "SidebarFooter", kind: "component" },
            // Index row points at a different file: not exported.
            { file: "src/SidebarPanel.tsx", name: "SidebarPanel", kind: "component" },
            // Not exported anywhere.
            { file: "src/SidebarHeader.tsx", name: "SidebarHeader", kind: "component" },
          ],
        },
      ],
      exportIndex: [
        { packageName: "@mono/ui", filePath: "src/SidebarFooter.tsx", exportName: "SidebarFooter" },
        { packageName: "@mono/ui", filePath: "src/Other.tsx", exportName: "SidebarPanel" },
      ],
    });

    const result = await projectManager.searchEntities(root, "sidebar", {
      exportsOnly: true,
    });

    expect(result.matches.map((m) => m.name).sort()).toEqual([
      "Sidebar",
      "SidebarFooter",
    ]);
    const footer = result.matches.find((m) => m.name === "SidebarFooter");
    expect(footer).toMatchObject({
      packageName: "@mono/ui",
      isExported: true,
      exportNames: ["SidebarFooter"],
    });
    const rootSidebar = result.matches.find((m) => m.name === "Sidebar");
    expect(rootSidebar).toMatchObject({ isExported: true });
  });

  it("unfiltered (no exportsOnly) returns non-exported workspace entities too", async () => {
    const root = await setupWorkspaceFixture({
      rootEntities: [],
      packages: [
        {
          name: "@mono/ui",
          path: "packages/ui",
          entities: [
            { file: "src/SidebarHeader.tsx", name: "SidebarHeader", kind: "component" },
          ],
        },
      ],
    });

    const result = await projectManager.searchEntities(root, "sidebar");

    expect(result.found).toBe(true);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      name: "SidebarHeader",
      isExported: false,
      exportNames: [],
      packageName: "@mono/ui",
      filePath: "/packages/ui/src/SidebarHeader.tsx",
    });
  });

  it("packageName narrows the fan-out to one package", async () => {
    const root = await setupWorkspaceFixture({
      rootEntities: [
        { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component" },
      ],
      packages: [
        {
          name: "@mono/ui",
          path: "packages/ui",
          entities: [
            { file: "src/SidebarFooter.tsx", name: "SidebarFooter", kind: "component" },
          ],
        },
      ],
    });

    const result = await projectManager.searchEntities(root, "sidebar", {
      packageName: "@mono/ui",
    });

    expect(result.searched.packages).toBe(1);
    expect(result.matches.map((m) => m.packageName)).toEqual(["@mono/ui"]);
  });

  it("fileGlob filters matches by file path", async () => {
    const root = await setupSimpleProject([
      { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component" },
      { file: "/src/SideBarNav.tsx", name: "SideBarNav", kind: "component" },
    ]);

    const result = await projectManager.searchEntities(root, "sidebar", {
      fileGlob: "**/SideBar.tsx",
    });

    expect(result.matches.map((m) => m.name)).toEqual(["Sidebar"]);
    expect(result.matches[0]!.filePath).toBe("/src/Sidebar.tsx");
  });

  it("returns found:false for a blank query without opening the project", async () => {
    const result = await projectManager.searchEntities("/nonexistent", "   ");
    expect(result.found).toBe(false);
    expect(result.matches).toEqual([]);
  });

  it("recall fallback fires on sparse tiered results and surfaces the entity by type description", async () => {
    // Corpus-style descriptive query: no tier matches "Sidebar" directly
    // ("the sidebar component" only shares the token "sidebar" through the
    // recall tier), so the fallback must collect and surface it.
    const root = await setupSimpleProject([
      { file: "/src/Sidebar.tsx", name: "Sidebar", kind: "component", exportNames: ["Sidebar"] },
      { file: "/src/AuthModal.tsx", name: "AuthModal", kind: "component", exportNames: ["AuthModal"] },
      { file: "/src/useAuthStore.ts", name: "useAuthStore", kind: "hook" },
    ]);

    const result = await projectManager.searchEntities(root, "the sidebar component");

    expect(result.found).toBe(true);
    expect(result.matches[0]).toMatchObject({
      name: "Sidebar",
      kind: "component",
      matchTier: "recall",
    });
  });

  it("recall fallback finds settings components from 'settings page component'", async () => {
    const root = await setupSimpleProject([
      { file: "/src/UserSettings.tsx", name: "UserSettings", kind: "component", exportNames: ["UserSettings"] },
      { file: "/src/SettingsService.ts", name: "SettingsService", kind: "function" },
      { file: "/src/AuthModal.tsx", name: "AuthModal", kind: "component" },
    ]);

    const result = await projectManager.searchEntities(root, "settings page component");

    expect(result.found).toBe(true);
    // Only "settings" is informative ("page"/"component" are stopwords); both
    // hits tie on fraction, so the shorter, component-shaped name leads.
    expect(result.matches.map((m) => m.name)).toEqual(["UserSettings", "SettingsService"]);
    expect(result.matches[0]!.matchTier).toBe("recall");
  });

  it("recall fallback finds the theme hook from 'the hook that stores the theme'", async () => {
    const root = await setupSimpleProject([
      { file: "/src/useTheme.ts", name: "useTheme", kind: "hook", exportNames: ["useTheme"] },
      { file: "/src/ThemeToggle.tsx", name: "ThemeToggle", kind: "component" },
      { file: "/src/AuthModal.tsx", name: "AuthModal", kind: "component" },
    ]);

    const result = await projectManager.searchEntities(root, "the hook that stores the theme");

    expect(result.found).toBe(true);
    expect(result.matches[0]).toMatchObject({
      name: "useTheme",
      kind: "hook",
      matchTier: "recall",
    });
  });

  it("recall tier never displaces an established levenshtein match", async () => {
    const root = await setupSimpleProject([
      { file: "/src/ThemeToggle.tsx", name: "ThemeToggle", kind: "component" },
      { file: "/src/ThemeToggleButton.tsx", name: "ThemeToggleButton", kind: "component" },
    ]);

    // "togglx" is distance 2 from "ThemeToggle" (levenshtein tier, no token
    // correspondence) but only recalls "ThemeToggleButton" via the "theme"
    // token, which must not outrank the levenshtein hit.
    const result = await projectManager.searchEntities(root, "theme togglx");

    expect(result.found).toBe(true);
    expect(result.matches[0]).toMatchObject({
      name: "ThemeToggle",
      matchTier: "levenshtein",
    });
    expect(result.matches[1]).toMatchObject({
      name: "ThemeToggleButton",
      matchTier: "recall",
    });
  });

  it("skips the fuzzy prefilter for 1-character queries (exact + case-insensitive only)", async () => {
    const root = await setupSimpleProject([
      { file: "/src/e.ts", name: "e", kind: "variable" },
      { file: "/src/E.tsx", name: "E", kind: "component" },
      { file: "/src/Avatar.tsx", name: "Avatar", kind: "component" },
    ]);

    const result = await projectManager.searchEntities(root, "e");

    expect(result.found).toBe(true);
    expect(result.matches.map((m) => m.name)).toEqual(["e", "E"]);
    expect(result.matches.map((m) => m.matchTier)).toEqual(["exact", "case-insensitive"]);
    // Only the equality lookup ran: "Avatar" never even reached the ranker.
    expect(result.searched).toEqual({ packages: 1, entities: 2 });
  });
});
