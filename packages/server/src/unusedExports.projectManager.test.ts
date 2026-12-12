import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import type { SqliteDB as SqliteDBType } from "@nexiq/analyser/db/sqlite";
import { ProjectManager } from "./projectManager.js";

interface SeedExport {
  file: string;
  name: string;
  kind?: string;
  isDefault?: boolean;
}

function seedDb(dbPath: string, exports: SeedExport[]): void {
  new SqliteDB(dbPath).close();
  const db = new Database(dbPath);
  const intern = (txt: string): number => {
    db.prepare("INSERT OR IGNORE INTO id_map (txt) VALUES (?)").run(txt);
    return (
      db.prepare("SELECT n FROM id_map WHERE txt = ?").get(txt) as {
        n: number;
      }
    ).n;
  };
  try {
    const fileIds = new Map<string, number>();
    for (const exp of exports) {
      let fileId = fileIds.get(exp.file);
      if (fileId === undefined) {
        fileId = Number(
          db
            .prepare(
              "INSERT INTO files (path, hash, fingerprint) VALUES (?, '', '')",
            )
            .run(exp.file).lastInsertRowid,
        );
        fileIds.set(exp.file, fileId);
      }
      const scopeId = intern(`scope:${exp.file}`);
      if (
        !db.prepare("SELECT 1 FROM scopes WHERE id = ?").get(scopeId)
      ) {
        db.prepare(
          "INSERT INTO scopes (id, file_id, kind) VALUES (?, ?, 'module')",
        ).run(scopeId, fileId);
      }
      const entityId = `ent:${exp.file}:${exp.name}`;
      db.prepare(
        `INSERT INTO entities (id, scope_id, kind, name, line, "column")
         VALUES (?, ?, ?, ?, 4, 2)`,
      ).run(intern(entityId), scopeId, exp.kind ?? "function", exp.name);
      db.prepare(
        `INSERT INTO exports (id, scope_id, symbol_id, entity_id, name, is_default, export_kind)
         VALUES (?, ?, NULL, ?, ?, ?, 'value')`,
      ).run(
        intern(`exp:${exp.file}:${exp.name}`),
        scopeId,
        intern(entityId),
        exp.name,
        exp.isDefault ? 1 : 0,
      );
    }
  } finally {
    db.close();
  }
}

function projectInfo(input: {
  projectPath: string;
  sqlitePath: string;
  workspacePackageRows?: Array<{ name: string; path: string; db_path: string }>;
}): Awaited<ReturnType<ProjectManager["openProject"]>> {
  return {
    projectPath: input.projectPath,
    sqlitePath: input.sqlitePath,
    extensions: [],
    nodeDetailCache: new Map(),
    workspacePackageRows: input.workspacePackageRows,
    db: { db: new Database(input.sqlitePath, { readonly: true }) } as unknown as SqliteDBType,
  } as unknown as Awaited<ReturnType<ProjectManager["openProject"]>>;
}

describe("ProjectManager.findUnusedExports", () => {
  let tmpDir: string;
  let manager: ProjectManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-unused-pm-"));
    manager = new ProjectManager();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("reads the root DB and excludes config-entry default exports", async () => {
    const dbPath = path.join(tmpDir, "root.sqlite");
    seedDb(dbPath, [
      { file: "/src/entry.tsx", name: "App", kind: "component", isDefault: true },
      { file: "/src/orphan.ts", name: "Orphan" },
    ]);
    fs.writeFileSync(
      path.join(tmpDir, "nexiq.config.json"),
      JSON.stringify({ entry: "src/entry.tsx" }),
    );
    vi.spyOn(manager, "openProject").mockResolvedValue(
      projectInfo({ projectPath: tmpDir, sqlitePath: dbPath }),
    );

    const result = await manager.findUnusedExports(tmpDir, {
      includeFiles: true,
    });

    expect(result.total).toBe(1);
    expect(result.candidates[0]).toMatchObject({
      exportName: "Orphan",
      file: "/src/orphan.ts",
      line: 4,
      packageName: path.basename(tmpDir),
      confidence: "high",
    });
    expect(result.files).toEqual([
      {
        file: "/src/orphan.ts",
        packageName: path.basename(tmpDir),
        exports: ["Orphan"],
      },
    ]);
  });

  it("fans out over workspace package DBs and scopes by package name", async () => {
    const rootDbPath = path.join(tmpDir, "root.sqlite");
    const uiDbPath = path.join(tmpDir, "ui.sqlite");
    seedDb(rootDbPath, [{ file: "/src/root.ts", name: "RootUnused" }]);
    seedDb(uiDbPath, [{ file: "/src/ui.ts", name: "UiUnused" }]);
    const uiPath = path.join(tmpDir, "packages", "ui");
    vi.spyOn(manager, "openProject").mockResolvedValue(
      projectInfo({
        projectPath: tmpDir,
        sqlitePath: rootDbPath,
        workspacePackageRows: [
          { name: "root", path: tmpDir, db_path: rootDbPath },
          { name: "ui", path: uiPath, db_path: uiDbPath },
        ],
      }),
    );

    const result = await manager.findUnusedExports(tmpDir, {
      packageName: "ui",
    });

    expect(result.candidates.map((candidate) => candidate.exportName)).toEqual([
      "UiUnused",
    ]);
    expect(result.candidates[0]).toMatchObject({
      file: "/packages/ui/src/ui.ts",
      packageName: "ui",
    });
  });

  it("returns a partial result when the project database is unavailable", async () => {
    vi.spyOn(manager, "openProject").mockResolvedValue({
      projectPath: tmpDir,
      sqlitePath: path.join(tmpDir, "missing.sqlite"),
      extensions: [],
      nodeDetailCache: new Map(),
    } as unknown as Awaited<ReturnType<ProjectManager["openProject"]>>);

    const result = await manager.findUnusedExports(tmpDir, {
      includeFiles: true,
    });

    expect(result).toMatchObject({
      candidates: [],
      total: 0,
      truncated: false,
      completeness: "partial",
      files: [],
    });
    expect(result.partialReason).toContain("not available");
  });
});
