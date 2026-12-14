import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { analyzeProject } from "./index.ts";
import { SqliteDB } from "./db/sqlite.ts";

function createTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

describe("analyser orchestration", () => {
  it("stores parse failures for invalid files", async () => {
    const projectDir = createTempDir("nexiq-parse-error-");
    const sqlitePath = path.join(projectDir, "analysis.sqlite");

    writeJson(path.join(projectDir, "package.json"), {
      name: "parse-error-project",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "src", "Broken.tsx"),
      "export const Broken = () => <div>{</div>;",
    );
    fs.writeFileSync(
      path.join(projectDir, "src", "Valid.tsx"),
      "export const Valid = () => <div>ok</div>;",
    );

    await analyzeProject(projectDir, {
      sqlitePath,
      fileWorkerThreads: 1,
    });

    const sqlite = new SqliteDB(sqlitePath);
    const errors = sqlite.db
      .prepare("SELECT * FROM file_analysis_errors")
      .all() as { file_path: string; stage: string }[];
    sqlite.close();

    expect(errors).toHaveLength(1);
    expect(errors[0]?.file_path).toBe("/src/Broken.tsx");
    expect(errors[0]?.stage).toBe("parse");
  });

  it("keeps the last good canonical file result when a rerun fails", async () => {
    const projectDir = createTempDir("nexiq-last-good-");
    const sqlitePath = path.join(projectDir, "analysis.sqlite");

    writeJson(path.join(projectDir, "package.json"), {
      name: "last-good-project",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    const appPath = path.join(projectDir, "src", "App.tsx");

    fs.writeFileSync(
      appPath,
      "export default function App(){ return <div>ok</div>; }",
    );
    await analyzeProject(projectDir, {
      sqlitePath,
      fileWorkerThreads: 1,
    });

    fs.writeFileSync(
      appPath,
      "export default function App(){ return <div>{</div>; }",
    );
    await analyzeProject(projectDir, {
      sqlitePath,
      fileWorkerThreads: 1,
    });

    const sqlite = new SqliteDB(sqlitePath);
    const cachedFile = sqlite.loadFileResults("/src/App.tsx");
    const errors = sqlite.db
      .prepare("SELECT * FROM file_analysis_errors WHERE file_path = ?")
      .all("/src/App.tsx") as { stage: string }[];
    sqlite.close();

    expect(cachedFile).toBeDefined();
    expect(cachedFile?.path).toBe("/src/App.tsx");
    expect(errors.some((error) => error.stage === "parse")).toBe(true);
  });

  it("analyses a project whose package.json has no name/version (#272)", async () => {
    // vercel/commerce shape: a private app with neither name nor version. Its
    // file rows still carry a package_id, which is a FK into `packages`; the
    // analyser used to write "." as that id with no matching row, so the whole
    // batch aborted with "FOREIGN KEY constraint failed".
    const projectDir = createTempDir("nexiq-unnamed-package-");
    const sqlitePath = path.join(projectDir, "analysis.sqlite");

    writeJson(path.join(projectDir, "package.json"), {
      private: true,
      dependencies: { next: "15.0.0" },
      devDependencies: { typescript: "5.0.0" },
    });
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "src", "App.tsx"),
      "export default function App() {\n  return <div>ok</div>;\n}\n",
    );

    // Force the worker path as well: it stamps each file with the id of its
    // nearest package.json and used to disagree with the serial path here.
    const previousMinFiles = process.env["NEXIQ_MIN_FILES_FOR_WORKERS"];
    process.env["NEXIQ_MIN_FILES_FOR_WORKERS"] = "1";
    try {
      await expect(
        analyzeProject(projectDir, { sqlitePath, fileWorkerThreads: 2 }),
      ).resolves.toBeDefined();
    } finally {
      if (previousMinFiles === undefined) {
        delete process.env["NEXIQ_MIN_FILES_FOR_WORKERS"];
      } else {
        process.env["NEXIQ_MIN_FILES_FOR_WORKERS"] = previousMinFiles;
      }
    }

    const sqlite = new SqliteDB(sqlitePath);
    const packages = sqlite.db
      .prepare("SELECT id, name, version FROM packages")
      .all() as { id: string; name: string; version: string }[];
    const files = sqlite.db
      .prepare("SELECT package_id FROM files")
      .all() as { package_id: string | null }[];
    const violations = sqlite.db.prepare("PRAGMA foreign_key_check").all();
    sqlite.close();

    expect(files.length).toBeGreaterThan(0);
    const packageIds = new Set(packages.map((pkg) => pkg.id));
    for (const file of files) {
      expect(file.package_id).not.toBeNull();
      expect(packageIds.has(file.package_id as string)).toBe(true);
    }
    // The directory identity the workspace layer also uses (centralMaster).
    expect(packages).toContainEqual({
      id: path.resolve(projectDir),
      name: path.basename(projectDir),
      version: "",
    });
    expect(violations).toEqual([]);
  });

  it("creates package DBs and a central DB for monorepo analysis", async () => {
    const rootDir = createTempDir("nexiq-monorepo-");
    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export const Shared = () => <div>shared</div>;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      "import { Shared } from '@workspace/pkg-b'; export const App = () => <Shared />;",
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      packageDbDir,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const centralDb = new Database(centralDbPath, { readonly: true });
    const workspacePackages = centralDb
      .prepare("SELECT * FROM workspace_packages")
      .all() as { package_id: string }[];
    const packageExports = centralDb
      .prepare("SELECT * FROM package_export_index")
      .all() as { package_id: string; export_name: string }[];
    const deferredImports = centralDb
      .prepare("SELECT * FROM deferred_external_imports")
      .all() as { package_id: string; source_module: string }[];
    const packageRelations = centralDb
      .prepare("SELECT * FROM package_relations")
      .all() as {
      from_package_id: string;
      to_package_id: string;
      source_file_path: string;
      target_file_path: string;
    }[];
    centralDb.close();

    expect(workspacePackages).toHaveLength(3);
    expect(packageExports.some((row) => row.export_name === "Shared")).toBe(
      true,
    );
    expect(
      deferredImports.some((row) => row.source_module === "@workspace/pkg-b"),
    ).toBe(true);
    expect(packageRelations).toHaveLength(1);
    expect(packageRelations[0]?.from_package_id).toContain("@workspace/pkg-a");
    expect(packageRelations[0]?.to_package_id).toContain("@workspace/pkg-b");
    expect(packageRelations[0]?.source_file_path).toBe("/src/index.tsx");
    expect(packageRelations[0]?.target_file_path).toBe("/src/index.tsx");
    expect(fs.existsSync(packageDbDir)).toBe(true);
    expect(fs.readdirSync(packageDbDir).length).toBeGreaterThanOrEqual(2);
    expect(graph.edges.some((edge) => edge.label === "import")).toBe(true);
  });

  it("handles monorepo analysis with a root package ('.')", async () => {
    const rootDir = createTempDir("nexiq-monorepo-root-");
    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "@workspace/root",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-a": "1.0.0",
      },
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - '.'\n  - 'packages/*'\n",
    );

    fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "src", "App.tsx"),
      "import { Shared } from '@workspace/pkg-a'; export const App = () => <Shared />;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      "export const Shared = () => <div>shared</div>;",
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      packageDbDir,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    expect(graph.files["/src/App.tsx"]).toBeDefined();
    expect(graph.files["/packages/pkg-a/src/index.tsx"]).toBeDefined();

    // Verify cross-package edge
    const edge = graph.edges.find(
      (e) =>
        e.label === "render" &&
        e.from.includes("@workspace/pkg-a") &&
        e.to.includes("@workspace/root"),
    );
    expect(edge).toBeDefined();

    const centralDb = new Database(centralDbPath, { readonly: true });
    const workspacePackages = centralDb
      .prepare("SELECT * FROM workspace_packages")
      .all() as { package_id: string }[];
    centralDb.close();

    expect(workspacePackages).toHaveLength(2);
  });

  it("resolves default imports from workspace package exports", async () => {
    const rootDir = createTempDir("nexiq-monorepo-default-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export default function Shared(){ return <div>shared</div>; }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      "import Shared from '@workspace/pkg-b'; export const App = () => <Shared />;",
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const centralDb = new Database(centralDbPath, { readonly: true });
    const relations = centralDb
      .prepare("SELECT * FROM package_relations")
      .all() as { target_symbol: string }[];
    const errors = centralDb
      .prepare("SELECT * FROM cross_package_resolve_errors")
      .all() as unknown[];
    centralDb.close();

    expect(relations).toHaveLength(1);
    expect(relations[0]?.target_symbol).not.toBe("");
    expect(errors).toHaveLength(0);
    expect(graph.edges.some((edge) => edge.label === "import")).toBe(true);
  });

  it("records cross-package resolve errors for missing exports without creating fake edges", async () => {
    const rootDir = createTempDir("nexiq-monorepo-missing-export-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export const Existing = () => <div>shared</div>;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      "import { Missing } from '@workspace/pkg-b'; export const App = () => <Missing />;",
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const centralDb = new Database(centralDbPath, { readonly: true });
    const relations = centralDb
      .prepare("SELECT * FROM package_relations")
      .all() as unknown[];
    const errors = centralDb
      .prepare("SELECT * FROM cross_package_resolve_errors")
      .all() as { source_module: string; message: string }[];
    centralDb.close();

    expect(relations).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.source_module).toBe("@workspace/pkg-b");
    expect(errors[0]?.message).toContain("No matching export");
    expect(graph.edges.some((edge) => edge.label === "import")).toBe(false);
    expect(
      graph.resolve.some(
        (task) =>
          task.type === "crossPackageImport" &&
          "source" in task &&
          task.source === "@workspace/pkg-b",
      ),
    ).toBe(true);
  });

  it("merges monorepo files with workspace-qualified paths and collision-free ids", async () => {
    const rootDir = createTempDir("nexiq-monorepo-canonical-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export const SharedB = () => <div>b</div>;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-c", "package.json"), {
      name: "@workspace/pkg-c",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-c", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-c", "src", "index.tsx"),
      "export const SharedC = () => <div>c</div>;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
        "@workspace/pkg-c": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      [
        "import { SharedB } from '@workspace/pkg-b';",
        "import { SharedC } from '@workspace/pkg-c';",
        "export const App = () => <><SharedB /><SharedC /></>;",
      ].join(" "),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    expect(Object.keys(graph.files).sort()).toEqual([
      "/packages/pkg-a/src/index.tsx",
      "/packages/pkg-b/src/index.tsx",
      "/packages/pkg-c/src/index.tsx",
    ]);
    expect(graph.files["/packages/pkg-a/src/index.tsx"]?.path).toBe(
      "/packages/pkg-a/src/index.tsx",
    );
    expect(graph.files["/packages/pkg-b/src/index.tsx"]?.path).toBe(
      "/packages/pkg-b/src/index.tsx",
    );
    expect(graph.files["/packages/pkg-c/src/index.tsx"]?.path).toBe(
      "/packages/pkg-c/src/index.tsx",
    );

    const exportB =
      graph.files["/packages/pkg-b/src/index.tsx"]?.export.SharedB?.id;
    const exportC =
      graph.files["/packages/pkg-c/src/index.tsx"]?.export.SharedC?.id;
    expect(exportB).toBeDefined();
    expect(exportC).toBeDefined();
    expect(exportB).not.toBe(exportC);

    const importEdges = graph.edges.filter((edge) => edge.label === "import");
    expect(importEdges).toHaveLength(2);
    expect(importEdges.some((edge) => edge.from === exportB)).toBe(true);
    expect(importEdges.some((edge) => edge.from === exportC)).toBe(true);
    expect(
      importEdges.every(
        (edge) =>
          edge.to.includes("@workspace/pkg-a") &&
          edge.from.includes("workspace:"),
      ),
    ).toBe(true);
  });

  it("stores package relations per workspace run without stale current-run rows", async () => {
    const rootDir = createTempDir("nexiq-monorepo-stale-relations-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export const Shared = () => <div>shared</div>;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    const appPath = path.join(rootDir, "packages", "pkg-a", "src", "index.tsx");
    fs.writeFileSync(
      appPath,
      "import { Shared } from '@workspace/pkg-b'; export const App = () => <Shared />;",
    );

    await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    fs.writeFileSync(appPath, "export const App = () => <div>local</div>;");

    await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const centralDb = new Database(centralDbPath, { readonly: true });
    const runs = centralDb
      .prepare("SELECT id FROM workspace_runs ORDER BY started_at ASC")
      .all() as { id: string }[];
    const firstRunRelations = centralDb
      .prepare("SELECT * FROM package_relations WHERE run_id = ?")
      .all(runs[0]?.id) as unknown[];
    const secondRunRelations = centralDb
      .prepare("SELECT * FROM package_relations WHERE run_id = ?")
      .all(runs[1]?.id) as unknown[];
    centralDb.close();

    expect(runs).toHaveLength(2);
    expect(firstRunRelations).toHaveLength(1);
    expect(secondRunRelations).toHaveLength(0);
  });

  it("stitches cross-package render edges to resolved exported components", async () => {
    const rootDir = createTempDir("nexiq-monorepo-render-stitch-");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export const Shared = () => <div>shared</div>;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      "import { Shared } from '@workspace/pkg-b'; export const App = () => <Shared />;",
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const sharedExportId =
      graph.files["/packages/pkg-b/src/index.tsx"]?.export.Shared?.id;
    const appComponentId = Object.values(
      graph.files["/packages/pkg-a/src/index.tsx"]?.var || {},
    ).find(
      (value) =>
        value.kind === "component" &&
        value.name.type === "identifier" &&
        value.name.name === "App",
    )?.id;

    expect(sharedExportId).toBeDefined();
    expect(appComponentId).toBeDefined();
    expect(
      graph.edges.some(
        (edge) =>
          edge.label === "render" &&
          edge.from === sharedExportId &&
          edge.to === appComponentId,
      ),
    ).toBe(true);
  });

  it("stitches cross-package prop type refs to resolved exported types", async () => {
    const rootDir = createTempDir("nexiq-monorepo-prop-type-stitch-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.ts"),
      "export interface SharedProps { value: string }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      [
        "import type { SharedProps } from '@workspace/pkg-b';",
        "export const App: React.FC<SharedProps> = (props) => {",
        "  return <div>{props.value}</div>;",
        "};",
      ].join(" "),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const sharedPropsExportId =
      graph.files["/packages/pkg-b/src/index.ts"]?.export.SharedProps?.id;
    const appComponent = Object.values(
      graph.files["/packages/pkg-a/src/index.tsx"]?.var || {},
    ).find(
      (value) =>
        value.kind === "component" &&
        value.name.type === "identifier" &&
        value.name.name === "App",
    );

    expect(sharedPropsExportId).toBeDefined();
    expect(appComponent).toBeDefined();
    expect(
      appComponent && "propType" in appComponent
        ? appComponent.propType
        : undefined,
    ).toMatchObject({
      type: "ref",
      refType: "named",
      name: sharedPropsExportId,
      resolvedId: sharedPropsExportId,
    });

    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const packageDbPath = fs
      .readdirSync(packageDbDir)
      .map((name) => path.join(packageDbDir, name))
      .find((name) => name.includes("pkg-a"));
    const packageDb = new Database(packageDbPath!, { readonly: true });
    const resolveErrors = packageDb
      .prepare(
        "SELECT * FROM resolve_errors WHERE relation_kind IN ('tsType', 'comPropsTsType')",
      )
      .all() as unknown[];
    packageDb.close();
    expect(resolveErrors).toHaveLength(0);
  });

  it("stitches cross-package nested declared type refs to resolved exported types", async () => {
    const rootDir = createTempDir("nexiq-monorepo-declared-type-stitch-");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.ts"),
      "export interface SharedType { value: string }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.ts"),
      [
        "import type { SharedType } from '@workspace/pkg-b';",
        "export type Wrapper = {",
        "  item: SharedType;",
        "};",
      ].join(" "),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const sharedTypeExportId =
      graph.files["/packages/pkg-b/src/index.ts"]?.export.SharedType?.id;
    const wrapperType = Object.values(
      graph.files["/packages/pkg-a/src/index.ts"]?.tsTypes || {},
    ).find(
      (value) =>
        value.type === "type" &&
        value.name.type === "identifier" &&
        value.name.name === "Wrapper",
    );

    expect(sharedTypeExportId).toBeDefined();
    expect(wrapperType).toBeDefined();
    expect(JSON.stringify(wrapperType)).toContain(sharedTypeExportId);
  });

  it("stitches cross-package namespace-qualified type refs to resolved exported types", async () => {
    const rootDir = createTempDir("nexiq-monorepo-namespace-type-stitch-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.ts"),
      "export interface SharedType { value: string }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.ts"),
      [
        "import type * as Types from '@workspace/pkg-b';",
        "export type Wrapper = Types.SharedType;",
      ].join(" "),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const sharedTypeExportId =
      graph.files["/packages/pkg-b/src/index.ts"]?.export.SharedType?.id;
    const wrapperType = Object.values(
      graph.files["/packages/pkg-a/src/index.ts"]?.tsTypes || {},
    ).find(
      (value) =>
        value.type === "type" &&
        value.name.type === "identifier" &&
        value.name.name === "Wrapper",
    );

    expect(sharedTypeExportId).toBeDefined();
    expect(JSON.stringify(wrapperType)).toContain(sharedTypeExportId);

    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const packageDbPath = fs
      .readdirSync(packageDbDir)
      .map((name) => path.join(packageDbDir, name))
      .find((name) => name.includes("pkg-a"));
    const packageDb = new Database(packageDbPath!, { readonly: true });
    const resolveErrors = packageDb
      .prepare("SELECT * FROM resolve_errors WHERE relation_kind = 'tsType'")
      .all() as unknown[];
    packageDb.close();
    expect(resolveErrors).toHaveLength(0);
  });

  it("records unresolved namespace-qualified type refs through central resolve only", async () => {
    const rootDir = createTempDir("nexiq-monorepo-namespace-missing-type-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.ts"),
      "export interface ExistingType { value: string }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.ts"),
      [
        "import type * as Types from '@workspace/pkg-b';",
        "export type Wrapper = Types.MissingType;",
      ].join(" "),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const wrapperType = Object.values(
      graph.files["/packages/pkg-a/src/index.ts"]?.tsTypes || {},
    ).find(
      (value) =>
        value.type === "type" &&
        value.name.type === "identifier" &&
        value.name.name === "Wrapper",
    );
    expect(JSON.stringify(wrapperType)).not.toContain("/packages/pkg-b/");

    const centralDb = new Database(centralDbPath, { readonly: true });
    const errors = centralDb
      .prepare("SELECT * FROM cross_package_resolve_errors")
      .all() as { source_name: string; source_module: string }[];
    centralDb.close();
    expect(
      graph.resolve.some(
        (task) =>
          task.type === "crossPackageImport" &&
          "localName" in task &&
          task.localName === "MissingType",
      ),
    ).toBe(true);
    expect(errors.some((error) => error.source_name === "MissingType")).toBe(
      true,
    );

    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const packageDbPath = fs
      .readdirSync(packageDbDir)
      .map((name) => path.join(packageDbDir, name))
      .find((name) => name.includes("pkg-a"));
    const packageDb = new Database(packageDbPath!, { readonly: true });
    const resolveErrors = packageDb
      .prepare("SELECT * FROM resolve_errors WHERE relation_kind = 'tsType'")
      .all() as unknown[];
    packageDb.close();
    expect(resolveErrors).toHaveLength(0);
  });

  it("stitches direct import-type refs to resolved exported types", async () => {
    const rootDir = createTempDir("nexiq-monorepo-import-type-stitch-");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.ts"),
      "export interface SharedType { value: string }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.ts"),
      'export type Wrapper = import("@workspace/pkg-b").SharedType;',
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const sharedTypeExportId =
      graph.files["/packages/pkg-b/src/index.ts"]?.export.SharedType?.id;
    const wrapperType = Object.values(
      graph.files["/packages/pkg-a/src/index.ts"]?.tsTypes || {},
    ).find(
      (value) =>
        value.type === "type" &&
        value.name.type === "identifier" &&
        value.name.name === "Wrapper",
    );

    expect(sharedTypeExportId).toBeDefined();
    expect(JSON.stringify(wrapperType)).toContain(sharedTypeExportId);
  });

  it("stitches typeof import() refs to resolved exported values", async () => {
    const rootDir = createTempDir("nexiq-monorepo-typeof-import-stitch-");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.ts"),
      "export function useShared(){ return { value: 1 }; }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.ts"),
      'export type SharedHook = typeof import("@workspace/pkg-b").useShared;',
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const hookExportId =
      graph.files["/packages/pkg-b/src/index.ts"]?.export.useShared?.id;
    const sharedHookType = Object.values(
      graph.files["/packages/pkg-a/src/index.ts"]?.tsTypes || {},
    ).find(
      (value) =>
        value.type === "type" &&
        value.name.type === "identifier" &&
        value.name.name === "SharedHook",
    );

    expect(hookExportId).toBeDefined();
    expect(JSON.stringify(sharedHookType)).toContain(hookExportId);
  });

  it("records unresolved workspace type imports without package-local type resolve errors", async () => {
    const rootDir = createTempDir("nexiq-monorepo-missing-type-export-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.ts"),
      "export interface ExistingType { value: string }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      [
        "import type { MissingType } from '@workspace/pkg-b';",
        "export const App: React.FC<MissingType> = (props) => {",
        "  return <div>{String(props)}</div>;",
        "};",
      ].join(" "),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const appComponent = Object.values(
      graph.files["/packages/pkg-a/src/index.tsx"]?.var || {},
    ).find(
      (value) =>
        value.kind === "component" &&
        value.name.type === "identifier" &&
        value.name.name === "App",
    );
    expect(
      appComponent && "propType" in appComponent
        ? appComponent.propType
        : undefined,
    ).toMatchObject({
      type: "ref",
      refType: "named",
      unresolvedWorkspace: true,
    });

    const centralDb = new Database(centralDbPath, { readonly: true });
    const errors = centralDb
      .prepare("SELECT * FROM cross_package_resolve_errors")
      .all() as { source_name: string; source_module: string }[];
    centralDb.close();

    expect(
      graph.resolve.some(
        (task) =>
          task.type === "crossPackageImport" &&
          "localName" in task &&
          task.localName === "MissingType",
      ),
    ).toBe(true);
    expect(errors.some((error) => error.source_name === "MissingType")).toBe(
      true,
    );
    expect(JSON.stringify(appComponent)).not.toContain("/packages/pkg-b/");

    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const packageDbPath = fs
      .readdirSync(packageDbDir)
      .map((name) => path.join(packageDbDir, name))
      .find((name) => name.includes("pkg-a"));
    const packageDb = new Database(packageDbPath!, { readonly: true });
    const resolveErrors = packageDb
      .prepare(
        "SELECT * FROM resolve_errors WHERE relation_kind IN ('tsType', 'comPropsTsType')",
      )
      .all() as unknown[];
    packageDb.close();
    expect(resolveErrors).toHaveLength(0);
  });

  it("stitches cross-package hook edges to resolved exported hooks", async () => {
    const rootDir = createTempDir("nexiq-monorepo-hook-stitch-");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export function useShared(){ return { value: 1 }; }",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      [
        "import { useShared } from '@workspace/pkg-b';",
        "export const App = () => {",
        "  const data = useShared();",
        "  return <div>{data.value}</div>;",
        "};",
      ].join(" "),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const hookExportId =
      graph.files["/packages/pkg-b/src/index.tsx"]?.export.useShared?.id;

    expect(hookExportId).toBeDefined();
    expect(
      graph.edges.some(
        (edge) =>
          edge.label === "hook" &&
          edge.to === hookExportId &&
          edge.from.includes("callhook:useShared"),
      ),
    ).toBe(true);
  });

  it("records unresolved workspace hook imports without fake hook edges or retry loops", async () => {
    const rootDir = createTempDir("nexiq-monorepo-missing-hook-export-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );

    writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
      name: "@workspace/pkg-b",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
      "export const Shared = () => <div>shared</div>;",
    );

    writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
      name: "@workspace/pkg-a",
      version: "1.0.0",
      dependencies: {
        "@workspace/pkg-b": "1.0.0",
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
      [
        "import { useShared } from '@workspace/pkg-b';",
        "export const App = () => {",
        "  const data = useShared();",
        "  return <div>{String(data)}</div>;",
        "};",
      ].join(" "),
    );

    try {
      const graph = await analyzeProject(rootDir, {
        monorepo: true,
        centralSqlitePath: centralDbPath,
        fileWorkerThreads: 1,
        packageConcurrency: 1,
      });

      const centralDb = new Database(centralDbPath, { readonly: true });
      const errors = centralDb
        .prepare("SELECT * FROM cross_package_resolve_errors")
        .all() as { source_name: string; source_module: string }[];
      const packageDbDir = path.join(rootDir, ".nexiq", "packages");
      const packageDbPath = fs
        .readdirSync(packageDbDir)
        .map((name) => path.join(packageDbDir, name))
        .find((name) => name.includes("pkg-a"));
      centralDb.close();

      expect(
        graph.edges.some(
          (edge) =>
            edge.label === "hook" &&
            edge.from.includes("callhook:useShared") &&
            edge.to.includes("/packages/pkg-b/"),
        ),
      ).toBe(false);
      expect(
        graph.resolve.some(
          (task) =>
            task.type === "crossPackageImport" &&
            "localName" in task &&
            task.localName === "useShared",
        ),
      ).toBe(true);
      expect(errors.some((error) => error.source_name === "useShared")).toBe(
        true,
      );

      const packageDb = new Database(packageDbPath!, { readonly: true });
      const resolveErrors = packageDb
        .prepare(
          "SELECT * FROM resolve_errors WHERE relation_kind = 'comResolveCallHook'",
        )
        .all() as unknown[];
      packageDb.close();
      expect(resolveErrors).toHaveLength(0);
      expect(warnSpy).not.toHaveBeenCalledWith(
        "Resolution interrupted: suspected infinite loop or deep dependency chain in ComponentDB.resolve",
        expect.anything(),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps a nested workspace package's files out of its parent package", async () => {
    const projectDir = createTempDir("nexiq-nested-packages-");
    const packageDbDir = path.join(projectDir, "packages-db");

    writeJson(path.join(projectDir, "package.json"), {
      name: "nested-root",
      version: "1.0.0",
      workspaces: ["packages/*", "packages/*/examples/*"],
    });
    writeJson(path.join(projectDir, "packages", "app", "package.json"), {
      name: "@nested/app",
      version: "1.0.0",
    });
    writeJson(
      path.join(projectDir, "packages", "app", "examples", "demo", "package.json"),
      { name: "@nested/demo", version: "1.0.0" },
    );
    fs.mkdirSync(path.join(projectDir, "packages", "app", "src"), {
      recursive: true,
    });
    fs.mkdirSync(
      path.join(projectDir, "packages", "app", "examples", "demo", "src"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(projectDir, "packages", "app", "src", "App.tsx"),
      "export const App = () => <div>app</div>;",
    );
    fs.writeFileSync(
      path.join(
        projectDir,
        "packages",
        "app",
        "examples",
        "demo",
        "src",
        "Demo.tsx",
      ),
      "export const Demo = () => <div>demo</div>;",
    );

    await analyzeProject(projectDir, {
      packageDbDir,
      centralSqlitePath: path.join(projectDir, "workspace.sqlite"),
      graphOutput: "sqlite",
      persist: true,
      fileWorkerThreads: 1,
    });

    // Each file belongs to exactly one package DB. Before the fix the parent
    // package also analysed the nested package's files, so the golden dump hit
    // "duplicate canonical path" for every nested file (#209).
    const rows = fs
      .readdirSync(packageDbDir)
      .filter((file) => file.endsWith(".sqlite"))
      .map((file) => {
        const db = new SqliteDB(path.join(packageDbDir, file));
        const paths = (
          db.db.prepare("SELECT path FROM files").all() as { path: string }[]
        ).map((row) => row.path);
        db.close();
        return { file, paths };
      });

    const appOwner = rows.find((row) => row.paths.includes("/src/App.tsx"));
    expect(appOwner).toBeDefined();
    expect(
      appOwner?.paths.some((filePath) => filePath.startsWith("/examples/demo/")),
    ).toBe(false);
    expect(rows.filter((row) => row.paths.includes("/src/Demo.tsx"))).toHaveLength(
      1,
    );
  });

  it("does not queue resolve tasks for React hooks called as member expressions", async () => {
    const rootDir = createTempDir("nexiq-react-member-hook-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );
    writeJson(path.join(rootDir, "packages", "app", "package.json"), {
      name: "@workspace/app",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "app", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "app", "src", "App.tsx"),
      [
        "import React from 'react';",
        "function subscribe() { return () => {}; }",
        "function getSnapshot() { return 1; }",
        "export const App = () => {",
        "  const id = React.useId();",
        "  const value = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);",
        "  return <div id={id}>{String(value)}</div>;",
        "};",
      ].join("\n"),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    expect(
      graph.resolve.filter((task) => task.type === "comResolveCallHook"),
    ).toEqual([]);

    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const packageDbPath = fs
      .readdirSync(packageDbDir)
      .map((name) => path.join(packageDbDir, name))
      .find((name) => name.includes("packages_app"));
    const packageDb = new Database(packageDbPath!, { readonly: true });
    const resolveErrors = packageDb
      .prepare(
        "SELECT * FROM resolve_errors WHERE relation_kind = 'comResolveCallHook'",
      )
      .all() as unknown[];
    packageDb.close();
    expect(resolveErrors).toHaveLength(0);
  });

  it("keeps props typed with external references resolvable", async () => {
    const rootDir = createTempDir("nexiq-external-props-type-");
    const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

    writeJson(path.join(rootDir, "package.json"), {
      name: "workspace-root",
      version: "1.0.0",
      private: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );
    writeJson(path.join(rootDir, "packages", "app", "package.json"), {
      name: "@workspace/app",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages", "app", "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages", "app", "src", "App.tsx"),
      [
        "import React from 'react';",
        "export const App: React.FC<{ children: React.ReactNode; load: () => Promise<string> }> = ({ children, load }) => (",
        "  <div onClick={() => { void load(); }}>{children}</div>",
        ");",
      ].join("\n"),
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    expect(
      graph.resolve.filter((task) => task.type === "comPropsTsType"),
    ).toEqual([]);

    const packageDbDir = path.join(rootDir, ".nexiq", "packages");
    const packageDbPath = fs
      .readdirSync(packageDbDir)
      .map((name) => path.join(packageDbDir, name))
      .find((name) => name.includes("packages_app"));
    const packageDb = new Database(packageDbPath!, { readonly: true });
    const resolveErrors = packageDb
      .prepare(
        "SELECT * FROM resolve_errors WHERE relation_kind = 'comPropsTsType'",
      )
      .all() as unknown[];
    packageDb.close();
    expect(resolveErrors).toHaveLength(0);
  });

  it("resolves hooks bound from a dynamic import", async () => {
    const projectDir = createTempDir("nexiq-dynamic-hook-");
    const packageDbDir = path.join(projectDir, "packages-db");

    writeJson(path.join(projectDir, "package.json"), {
      name: "dynamic-hooks-root",
      version: "1.0.0",
      workspaces: ["packages/*"],
    });
    writeJson(path.join(projectDir, "packages", "app", "package.json"), {
      name: "@hooks/app",
      version: "1.0.0",
    });

    const src = path.join(projectDir, "packages", "app", "src");
    fs.mkdirSync(path.join(src, "stores"), { recursive: true });
    fs.writeFileSync(
      path.join(src, "stores", "useDyn.ts"),
      "export function useDyn() {\n  return 1;\n}\n",
    );
    fs.writeFileSync(
      path.join(src, "App.tsx"),
      [
        'const { useDyn } = await import("./stores/useDyn");',
        "",
        "export const App = () => {",
        "  const value = useDyn();",
        "  return <div>{value}</div>;",
        "};",
        "",
      ].join("\n"),
    );

    const graph = await analyzeProject(projectDir, {
      monorepo: true,
      packageDbDir,
      centralSqlitePath: path.join(projectDir, "workspace.sqlite"),
      graphOutput: "memory",
      fileWorkerThreads: 1,
    });

    // A destructured dynamic import produces no `file.import` entry, so the
    // hook call had no target and stayed unresolved on every retry.
    expect(
      graph.resolve.filter(
        (task) =>
          (task.type === "comResolveCallHook" ||
            task.type === "comPropsTsType") &&
          task.fileName === "/src/App.tsx",
      ),
    ).toEqual([]);

    const appDb = fs
      .readdirSync(packageDbDir)
      .filter((file) => file.endsWith(".sqlite"))
      .map((file) => new SqliteDB(path.join(packageDbDir, file)))
      .find((db) =>
        (
          db.db.prepare("SELECT path FROM files").all() as { path: string }[]
        ).some((row) => row.path === "/src/App.tsx"),
      );
    expect(appDb).toBeDefined();
    const hookErrors = appDb?.db
      .prepare(
        "SELECT relation_kind FROM resolve_errors WHERE relation_kind = 'comResolveCallHook'",
      )
      .all();
    expect(hookErrors).toEqual([]);
    appDb?.close();
  });

  it("resolves hooks imported through an alias dynamic import", async () => {
    const rootDir = createTempDir("nexiq-hook-alias-dyn-");
    writeJson(path.join(rootDir, "package.json"), {
      name: "hook-alias-root",
      private: true,
      workspaces: ["packages/*"],
    });
    writeJson(path.join(rootDir, "packages/app/package.json"), {
      name: "@hooks/app",
      version: "1.0.0",
    });
    writeJson(path.join(rootDir, "packages/app/tsconfig.json"), {
      compilerOptions: {
        baseUrl: ".",
        paths: { "@/*": ["./src/*"] },
      },
    });
    fs.mkdirSync(path.join(rootDir, "packages/app/src/hooks"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, "packages/app/src/hooks/useAlias.ts"),
      "export function useAlias() {\n  return 1;\n}\n",
    );
    fs.writeFileSync(
      path.join(rootDir, "packages/app/src/App.tsx"),
      [
        'import React from "react";',
        'const { useAlias } = await import("@/hooks/useAlias");',
        "export const App = () => {",
        "  const value = useAlias();",
        "  return <div>{value}</div>;",
        "};",
        "",
      ].join("\n"),
    );

    const packageDbDir = path.join(rootDir, ".cache", "packages");
    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "memory",
      packageDbDir,
      centralSqlitePath: path.join(rootDir, ".cache", "workspace.sqlite"),
    });

    expect(
      graph.resolve.filter(
        (task) =>
          (task.type === "comResolveCallHook" ||
            task.type === "comPropsTsType") &&
          task.fileName === "/src/App.tsx",
      ),
    ).toEqual([]);
  });

  it("drops hook calls bound to a local value", async () => {
    const rootDir = createTempDir("nexiq-hook-local-value-");
    writeJson(path.join(rootDir, "package.json"), {
      name: "hook-local-root",
      private: true,
      workspaces: ["packages/*"],
    });
    writeJson(path.join(rootDir, "packages/app/package.json"), {
      name: "@hooks/local",
      version: "1.0.0",
    });
    fs.mkdirSync(path.join(rootDir, "packages/app/src"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "packages/app/src/App.tsx"),
      [
        'import React from "react";',
        "type Store = (selector: (state: { value: number }) => number) => number;",
        "const StoreContext = React.createContext<{ store: Store } | null>(null);",
        "export const App = () => {",
        "  const { store: useStore } = React.useContext(StoreContext)!;",
        "  const value = useStore((state) => state.value);",
        "  return <div>{value}</div>;",
        "};",
        "",
      ].join("\n"),
    );

    const packageDbDir = path.join(rootDir, ".cache", "packages");
    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "memory",
      packageDbDir,
      centralSqlitePath: path.join(rootDir, ".cache", "workspace.sqlite"),
    });

    expect(
      graph.resolve.filter(
        (task) =>
          (task.type === "comResolveCallHook" ||
            task.type === "comPropsTsType") &&
          task.fileName === "/src/App.tsx",
      ),
    ).toEqual([]);

    const appDb = fs
      .readdirSync(packageDbDir)
      .filter((file) => file.endsWith(".sqlite"))
      .map((file) => new SqliteDB(path.join(packageDbDir, file)))
      .find((db) =>
        (
          db.db.prepare("SELECT path FROM files").all() as { path: string }[]
        ).some((row) => row.path === "/src/App.tsx"),
      );
    expect(appDb).toBeDefined();
    expect(
      appDb?.db
        .prepare(
          "SELECT relation_kind FROM resolve_errors WHERE relation_kind IN ('comResolveCallHook', 'comPropsTsType')",
        )
        .all(),
    ).toEqual([]);
    appDb?.close();
  });

  it("attributes hooks in nested function components to that component", async () => {
    const rootDir = createTempDir("hook-nested-root");
    const appDir = path.join(rootDir, "packages", "app");
    fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
    writeJson(path.join(rootDir, "package.json"), {
      name: "hook-nested-root",
      private: true,
      workspaces: ["packages/*"],
    });
    writeJson(path.join(appDir, "package.json"), {
      name: "@hooks/nested",
      version: "1.0.0",
    });
    fs.writeFileSync(
      path.join(appDir, "src", "App.tsx"),
      `import React from "react";

export function Base() {
  function Inner() {
    const value = useCounter();
    return <div>{value}</div>;
  }
  return <Inner />;
}

function withDom(fn: () => void) {
  fn();
}

withDom(() => {
  const Host: React.FC<{ needed: boolean }> = ({ needed }) => {
    return needed ? <div /> : null;
  };
  function Probe() {
    useCounter();
    return null;
  }
  void Host;
  void Probe;
});

function useCounter() {
  return 1;
}
`,
    );

    const packageDbDir = path.join(rootDir, ".cache", "packages");
    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "memory",
      packageDbDir,
      centralSqlitePath: path.join(rootDir, ".cache", "workspace.sqlite"),
    });

    expect(
      graph.resolve.filter(
        (task) =>
          (task.type === "comResolveCallHook" ||
            task.type === "comPropsTsType") &&
          task.fileName === "/src/App.tsx",
      ),
    ).toEqual([]);

    const appDb = fs
      .readdirSync(packageDbDir)
      .filter((file) => file.endsWith(".sqlite"))
      .map((file) => new SqliteDB(path.join(packageDbDir, file)))
      .find((db) =>
        (
          db.db.prepare("SELECT path FROM files").all() as { path: string }[]
        ).some((row) => row.path === "/src/App.tsx"),
      );
    expect(appDb).toBeDefined();
    expect(
      appDb?.db
        .prepare(
          "SELECT relation_kind FROM resolve_errors WHERE relation_kind IN ('comResolveCallHook', 'comPropsTsType')",
        )
        .all(),
    ).toEqual([]);
    appDb?.close();
  });

  it("links a component produced by a dynamic loader", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "dynamic-loader-"));
    const appDir = path.join(rootDir, "packages", "app");
    const srcDir = path.join(appDir, "src");
    fs.mkdirSync(path.join(srcDir, "hooks"), { recursive: true });

    fs.writeFileSync(
      path.join(rootDir, "package.json"),
      JSON.stringify({
        name: "dynamic-loader-root",
        private: true,
        workspaces: ["packages/*"],
      }),
    );
    fs.writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "@dynamic/app", version: "1.0.0" }),
    );
    fs.writeFileSync(
      path.join(srcDir, "hooks", "useOnDemandComponent.ts"),
      `import React from "react";

export function useOnDemandComponent<Props extends object>(
  needed: boolean,
  load: () => Promise<React.ComponentType<Props>>,
  onFailure: () => void,
): React.ComponentType<Props> | null {
  void needed;
  void load;
  void onFailure;
  return null;
}
`,
    );
    fs.writeFileSync(
      path.join(srcDir, "Dialog.tsx"),
      `import React from "react";

export function Dialog(props: { label: string }) {
  return <div>{props.label}</div>;
}
`,
    );
    fs.writeFileSync(
      path.join(srcDir, "components.ts"),
      `export { Dialog } from "./Dialog";
`,
    );
    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `import React from "react";
import { useOnDemandComponent } from "./hooks/useOnDemandComponent";

const loadDialog = () => import("./Dialog").then((module) => module.Dialog);
const loadViaBarrel = () => import("./components").then((module) => module.Dialog);

function loadClosure() {
  return loadDialog();
}

export function Host() {
  const Dialog = useOnDemandComponent(true, loadDialog, () => {});
  return Dialog ? <Dialog label="settings" /> : null;
}

export function BarrelHost() {
  const Dialog = useOnDemandComponent(true, loadViaBarrel, () => {});
  return Dialog ? <Dialog label="barrel" /> : null;
}

export function ClosureHost() {
  const Dialog = useOnDemandComponent(true, loadClosure, () => {});
  return Dialog ? <Dialog label="closure" /> : null;
}
`,
    );

    const graph = await analyzeProject(rootDir, {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "memory",
      packageDbDir: path.join(rootDir, ".cache", "packages"),
      centralSqlitePath: path.join(rootDir, ".cache", "workspace.sqlite"),
    });

    const fileBySuffix = (suffix: string) =>
      Object.entries(graph.files).find(([filePath]) =>
        filePath.endsWith(suffix),
      )?.[1];

    const appFile = fileBySuffix("/packages/app/src/App.tsx");
    const dialogFile = fileBySuffix("/packages/app/src/Dialog.tsx");
    const nameOf = (variable: { name?: unknown }): string | undefined => {
      const name = variable.name as { type?: string; name?: string } | undefined;
      return name?.type === "identifier" ? name.name : undefined;
    };
    const findHost = (name: string) =>
      Object.values(appFile!.var).find(
        (variable) => nameOf(variable) === name,
      );
    const host = findHost("Host");
    const barrelHost = findHost("BarrelHost");
    const closureHost = findHost("ClosureHost");
    const dialogExport = Object.values(dialogFile!.export).find(
      (exported) => exported.name === "Dialog",
    );

    expect(host).toBeDefined();
    expect(barrelHost).toBeDefined();
    expect(closureHost).toBeDefined();
    expect(dialogExport?.id).toBeTruthy();
    // Merged file vars carry canonical `workspace:<pkg>:<id>` ids while the
    // edge list keeps the package-local ids, so compare the bare ids.
    const bareId = (id: string) => id.slice(id.lastIndexOf(":") + 1);
    const renderEdges = graph.edges.filter((edge) => edge.label === "render");
    // The hook variable must not duplicate the loaded-component edge.
    expect(
      renderEdges.some(
        (edge) =>
          edge.from.includes(":callhook:") && edge.to === bareId(host!.id),
      ),
    ).toBe(false);
    expect(renderEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: bareId(dialogExport!.id),
          to: bareId(host!.id),
        }),
        // `export { Dialog } from "./Dialog"` re-exports through a module.
        expect.objectContaining({
          from: bareId(dialogExport!.id),
          to: bareId(barrelHost!.id),
        }),
      ]),
    );
    // A loader reached through a closure is not linked.
    expect(
      renderEdges.some(
        (edge) =>
          edge.from === bareId(dialogExport!.id) &&
          edge.to === bareId(closureHost!.id),
      ),
    ).toBe(false);
  });

  it("drops render edges a warm re-analysis no longer derives", async () => {
    const projectDir = createTempDir("nexiq-ghost-edges-");
    const sqlitePath = path.join(projectDir, "analysis.sqlite");
    const coldPath = path.join(projectDir, "cold.sqlite");

    writeJson(path.join(projectDir, "package.json"), {
      name: "ghost-edge-project",
      version: "1.0.0",
      dependencies: { react: "^18.0.0" },
    });
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "src", "Button.tsx"),
      "export function Button() {\n  return <span>hi</span>;\n}\n",
    );
    const appPath = path.join(projectDir, "src", "App.tsx");
    fs.writeFileSync(
      appPath,
      'import { Button } from "./Button";\n\nexport function App() {\n  return <div><Button /></div>;\n}\n',
    );

    const renderEdges = (dbPath: string) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        const rows = db
          .prepare(
            "SELECT mf.txt AS from_id, mt.txt AS to_id, r.line FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.file_id IS NULL AND r.kind = 'render' ORDER BY r.rowid",
          )
          .all() as { from_id: string; to_id: string; line: number }[];
        return rows.map((row) => `${row.from_id}:${row.to_id}:${row.line}`);
      } finally {
        db.close();
      }
    };

    await analyzeProject(projectDir, { sqlitePath, fileWorkerThreads: 1 });
    expect(renderEdges(sqlitePath).length).toBeGreaterThan(0);

    // App stops rendering Button: the old edges must not survive the warm run.
    fs.writeFileSync(
      appPath,
      "export function App() {\n  return <div>plain</div>;\n}\n",
    );
    await analyzeProject(projectDir, { sqlitePath, fileWorkerThreads: 1 });

    await analyzeProject(projectDir, {
      sqlitePath: coldPath,
      fileWorkerThreads: 1,
    });
    expect(renderEdges(sqlitePath)).toEqual(renderEdges(coldPath));
  });
});
