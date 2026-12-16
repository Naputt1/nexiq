import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { analyzeProject } from "@nexiq/analyser";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import { ProjectDeepener, DEEPEN_CHUNK_SIZE } from "./deepen.js";
import {
  getDeepenProgressContext,
  reportDeepenProgress,
  runWithDeepenProgress,
  type DeepenProgressEvent,
} from "./deepenProgress.js";
import {
  buildImportIndex,
  fileRefKey,
  stripModuleExtension,
  type FileRef,
} from "./importIndex.js";
import { deepenClosure } from "./closureDeepen.js";
import { ProjectManager } from "./projectManager.js";

/**
 * The lazy tier is a server-side contract: a project stored at the index tier
 * answers definition questions from its rows and deepens the files a query is
 * about, instead of paying for a full analysis of every file up front.
 */

function createProject(root: string): void {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "lazy-deepen-app",
        version: "1.0.0",
        dependencies: { react: "^18.0.0" },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(root, "src", "Button.tsx"),
    `interface ButtonProps {
  label: string;
  primary?: boolean;
}

export function Button({ label, primary }: ButtonProps) {
  return <button className={primary ? "primary" : ""}>{label}</button>;
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "App.tsx"),
    `import { Button } from "./Button";

export function App() {
  return (
    <div>
      <Button label="hi" primary />
    </div>
  );
}
`,
  );
}

/** Render chain Top -> Mid -> Leaf, plus an unrelated file nothing imports. */
function createChainProject(root: string): void {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "lazy-chain-app",
        version: "1.0.0",
        dependencies: { react: "^18.0.0" },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(root, "src", "Leaf.tsx"),
    `export function Leaf() {
  return <span>leaf</span>;
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "Mid.tsx"),
    `import { Leaf } from "./Leaf";

export function Mid() {
  return <Leaf />;
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "Top.tsx"),
    `import { Mid } from "./Mid";

export function Top() {
  return <Mid />;
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "Other.tsx"),
    `export function Other() {
  return <p>other</p>;
}
`,
  );
}

/** Two-package workspace: app imports lib's Button by relative path and by name. */
function createMonorepo(root: string): void {
  const writeJson = (file: string, data: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  };
  writeJson(path.join(root, "package.json"), {
    name: "lazy-mono-root",
    version: "1.0.0",
    private: true,
  });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "pnpm-workspace.yaml"),
    "packages:\n  - 'packages/*'\n",
  );
  writeJson(path.join(root, "packages", "lib", "package.json"), {
    name: "@lazy/lib",
    version: "1.0.0",
    dependencies: { react: "^18.0.0" },
  });
  writeJson(path.join(root, "packages", "app", "package.json"), {
    name: "@lazy/app",
    version: "1.0.0",
    dependencies: { react: "^18.0.0", "@lazy/lib": "workspace:*" },
  });
  fs.mkdirSync(path.join(root, "packages", "lib", "src"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(root, "packages", "app", "src"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(root, "packages", "lib", "src", "Button.tsx"),
    `interface ButtonProps { label: string; }
export function Button({ label }: ButtonProps) {
  return <button>{label}</button>;
}
`,
  );
  fs.writeFileSync(
    path.join(root, "packages", "app", "src", "App.tsx"),
    `import { Button } from "../../lib/src/Button";
export function App() {
  return <Button label="hi" />;
}
`,
  );
  fs.writeFileSync(
    path.join(root, "packages", "app", "src", "AppBare.tsx"),
    `import { Button } from "@lazy/lib/src/Button";
export function AppBare() {
  return <Button label="bare" />;
}
`,
  );
}

/** Same cache location the manager derives for a project root. */
function projectDbPath(root: string): string {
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

function tierSummary(dbPath: string): { total: number; index: number; full: number } {
  const db = new SqliteDB(dbPath, { readonly: true });
  try {
    return db.getAnalysisTierSummary();
  } finally {
    db.close();
  }
}

describe("ProjectDeepener", () => {
  let tmpRoot: string;
  let dbPath: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-project-deepener-"));
    const root = path.join(tmpRoot, "app");
    createProject(root);
    dbPath = projectDbPath(root);
    // The deepener only ever sees an index-tier package database.
    return analyzeProject(root, {
      persist: true,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
      tier: "index",
    }).then(() => {
      tmpRoot = root;
    });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("deepens one file and leaves the rest indexed", async () => {
    expect(tierSummary(dbPath).index).toBeGreaterThan(0);
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    try {
      const outcome = await deepener.ensureDeepened(["/src/Button.tsx"]);
      expect(outcome.filesDeepened).toBe(1);
      expect(outcome.filesFailed).toBe(0);

      const after = tierSummary(dbPath);
      expect(after.full).toBe(1);
      expect(after.index).toBe(after.total - 1);
    } finally {
      deepener.dispose();
    }
  });

  it("deepens every remaining index file once and tracks stats", async () => {
    const total = tierSummary(dbPath).total;
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    try {
      const outcome = await deepener.ensureAllDeepened();
      expect(outcome.filesDeepened).toBe(total);
      expect(outcome.filesFailed).toBe(0);
      const summary = tierSummary(dbPath);
      expect(summary.index).toBe(0);
      expect(summary.full).toBe(summary.total);

      // Idempotent: nothing left to do, and the counters do not move.
      const second = await deepener.ensureAllDeepened();
      expect(second.filesDeepened).toBe(0);
      expect(deepener.getStats()).toEqual({
        filesDeepened: total,
        calls: 1,
      });
    } finally {
      deepener.dispose();
    }
  });

  it("does not deepen a file twice", async () => {
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    try {
      await deepener.ensureDeepened(["/src/Button.tsx"]);
      const second = await deepener.ensureDeepened(["/src/Button.tsx"]);
      expect(second.filesDeepened).toBe(0);
      expect(second.packages).toBe(0);
    } finally {
      deepener.dispose();
    }
  });

  it("ignores files the package never contained", async () => {
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    try {
      const outcome = await deepener.ensureDeepened(["/src/Missing.tsx"]);
      expect(outcome.filesDeepened).toBe(0);
      expect(outcome.packages).toBe(0);
    } finally {
      deepener.dispose();
    }
  });

  it("accepts paths without a leading slash and refuses after dispose", async () => {
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    const outcome = await deepener.ensureDeepened(["src/Button.tsx"]);
    expect(outcome.filesDeepened).toBe(1);
    deepener.dispose();
    await expect(deepener.ensureDeepened(["/src/App.tsx"])).rejects.toThrow(
      "disposed",
    );
    // Disposing twice is harmless.
    deepener.dispose();
  });

  it("skips a package whose rows are all full", async () => {
    // A full package has nothing to deepen; the resolutions must not even try.
    const fullPath = path.join(tmpRoot, ".nexiq", "full.sqlite");
    await analyzeProject(tmpRoot, {
      persist: true,
      sqlitePath: fullPath,
      fileWorkerThreads: 1,
    });
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: fullPath },
    ]);
    try {
      const outcome = await deepener.ensureDeepened(["/src/Button.tsx"]);
      expect(outcome.filesDeepened).toBe(0);
      expect(outcome.packages).toBe(0);
    } finally {
      deepener.dispose();
    }
  });

  it("skips an unreadable package database", async () => {
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: path.join(tmpRoot, "missing.sqlite") },
    ]);
    try {
      const outcome = await deepener.ensureDeepened(["/src/Button.tsx"]);
      expect(outcome.filesDeepened).toBe(0);
    } finally {
      deepener.dispose();
    }
  });

  it("deepens in a named package and is idempotent", async () => {
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    try {
      const outcome = await deepener.ensureDeepenedInPackage(dbPath, [
        "/src/Button.tsx",
      ]);
      expect(outcome.filesDeepened).toBe(1);
      expect(outcome.filesFailed).toBe(0);
      expect(tierSummary(dbPath).full).toBe(1);

      const second = await deepener.ensureDeepenedInPackage(dbPath, [
        "/src/Button.tsx",
      ]);
      expect(second.filesDeepened).toBe(0);
      expect(second.packages).toBe(0);
      expect(deepener.getStats()).toEqual({ filesDeepened: 1, calls: 1 });
    } finally {
      deepener.dispose();
    }
  });

  it("counts an unreadable package database as failed, not deepened", async () => {
    const missing = path.join(tmpRoot, "missing.sqlite");
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: missing },
    ]);
    try {
      const outcome = await deepener.ensureDeepenedInPackage(missing, [
        "/src/Button.tsx",
        "/src/App.tsx",
      ]);
      expect(outcome.filesDeepened).toBe(0);
      expect(outcome.filesFailed).toBe(2);
      expect(outcome.packages).toBe(0);
    } finally {
      deepener.dispose();
    }
  });

  it("ignores an unknown package database", async () => {
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    try {
      const outcome = await deepener.ensureDeepenedInPackage(
        path.join(tmpRoot, "nope.sqlite"),
        ["/src/Button.tsx"],
      );
      expect(outcome).toEqual({ filesDeepened: 0, filesFailed: 0, packages: 0 });
    } finally {
      deepener.dispose();
    }
  });

  it("refuses ensureDeepenedInPackage after dispose", async () => {
    const deepener = new ProjectDeepener([
      { srcDir: tmpRoot, packageDbPath: dbPath },
    ]);
    deepener.dispose();
    await expect(
      deepener.ensureDeepenedInPackage(dbPath, ["/src/Button.tsx"]),
    ).rejects.toThrow("disposed");
  });
});

describe("persisted deepen stats sidecar", () => {
  let tmpRoot: string;
  let dbPath: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-stats-"));
    const root = path.join(parent, "app");
    createProject(root);
    dbPath = projectDbPath(root);
    return analyzeProject(root, {
      persist: true,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
      tier: "index",
    }).then(() => {
      tmpRoot = root;
    });
  });

  afterEach(() => {
    fs.rmSync(path.dirname(tmpRoot), { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("loads persisted totals and writes session increments back", async () => {
    const statsPath = path.join(tmpRoot, "deepen-stats.json");
    fs.writeFileSync(
      statsPath,
      JSON.stringify({ filesDeepened: 7, calls: 2 }),
    );
    const deepener = new ProjectDeepener(
      [{ srcDir: tmpRoot, packageDbPath: dbPath }],
      { statsPath },
    );
    try {
      expect(deepener.getStats()).toEqual({ filesDeepened: 7, calls: 2 });
      const outcome = await deepener.ensureDeepenedInPackage(dbPath, [
        "/src/Button.tsx",
      ]);
      expect(outcome.filesDeepened).toBe(1);
      expect(deepener.getStats()).toEqual({ filesDeepened: 8, calls: 3 });
      const persisted = JSON.parse(fs.readFileSync(statsPath, "utf-8")) as {
        filesDeepened: number;
        calls: number;
        updatedAt: string;
      };
      expect(persisted.filesDeepened).toBe(8);
      expect(persisted.calls).toBe(3);
      expect(typeof persisted.updatedAt).toBe("string");
    } finally {
      deepener.dispose();
    }
    // A fresh deepener (next server session) sees the persisted totals.
    const restarted = new ProjectDeepener(
      [{ srcDir: tmpRoot, packageDbPath: dbPath }],
      { statsPath },
    );
    try {
      expect(restarted.getStats()).toEqual({ filesDeepened: 8, calls: 3 });
    } finally {
      restarted.dispose();
    }
  });

  it("starts from zero on a corrupt sidecar and rewrites it", async () => {
    const statsPath = path.join(tmpRoot, "deepen-stats.json");
    fs.writeFileSync(statsPath, "not json");
    const deepener = new ProjectDeepener(
      [{ srcDir: tmpRoot, packageDbPath: dbPath }],
      { statsPath },
    );
    try {
      expect(deepener.getStats()).toEqual({ filesDeepened: 0, calls: 0 });
      await deepener.ensureDeepenedInPackage(dbPath, ["/src/Button.tsx"]);
      const persisted = JSON.parse(fs.readFileSync(statsPath, "utf-8")) as {
        filesDeepened: number;
      };
      expect(persisted.filesDeepened).toBe(1);
    } finally {
      deepener.dispose();
    }
  });

  it("deepens normally when the sidecar cannot be written", async () => {
    const statsPath = path.join(tmpRoot, "missing-dir", "deepen-stats.json");
    const deepener = new ProjectDeepener(
      [{ srcDir: tmpRoot, packageDbPath: dbPath }],
      { statsPath },
    );
    try {
      const outcome = await deepener.ensureDeepenedInPackage(dbPath, [
        "/src/Button.tsx",
      ]);
      expect(outcome.filesDeepened).toBe(1);
      expect(deepener.getStats()).toEqual({ filesDeepened: 1, calls: 1 });
    } finally {
      deepener.dispose();
    }
  });
});

describe("buildImportIndex", () => {
  let tmpRoot: string;
  let dbPath: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-import-index-"));
    const root = path.join(tmpRoot, "app");
    createProject(root);
    dbPath = projectDbPath(root);
    return analyzeProject(root, {
      persist: true,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
      tier: "index",
    }).then(() => {
      tmpRoot = root;
    });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("indexes the importers of a file in a single-package project", () => {
    const index = buildImportIndex(
      [{ srcDir: tmpRoot, packageDbPath: dbPath }],
      tmpRoot,
    );
    expect(index.complete).toBe(true);
    expect(index.scannedPackages).toBe(1);
    expect(index.failedPackages).toBe(0);
    expect(index.unresolvedWorkspaceImports).toBe(0);

    const buttonAbs = path.join(tmpRoot, "src", "Button.tsx");
    expect(index.targetByAbsPath.get(buttonAbs)).toEqual({
      packageDbPath: dbPath,
      filePath: "/src/Button.tsx",
    });
    const importers = index.importersByTargetAbs.get(buttonAbs) ?? [];
    expect(importers).toEqual([
      expect.objectContaining({ filePath: "/src/App.tsx" }),
    ]);
    expect(
      index.indexFileKeys.has(
        fileRefKey({ packageDbPath: dbPath, filePath: "/src/App.tsx" }),
      ),
    ).toBe(true);
    expect(
      index.extlessTargetsByAbsPath.get(path.join(tmpRoot, "src", "Button"))
        ?.length,
    ).toBeGreaterThan(0);
  });

  it("marks the index incomplete when a package database is unreadable", () => {
    const index = buildImportIndex(
      [
        {
          srcDir: tmpRoot,
          packageDbPath: path.join(tmpRoot, "missing.sqlite"),
        },
      ],
      tmpRoot,
    );
    expect(index.complete).toBe(false);
    expect(index.failedPackages).toBe(1);
    expect(index.scannedPackages).toBe(0);
  });

  it("strips only known module extensions", () => {
    expect(stripModuleExtension("/a/Button.tsx")).toBe("/a/Button");
    expect(stripModuleExtension("/a/Button.mts")).toBe("/a/Button");
    expect(stripModuleExtension("/a/styles.css")).toBe("/a/styles.css");
    expect(stripModuleExtension("/a/Button")).toBe("/a/Button");
    expect(stripModuleExtension("/a/data.json")).toBe("/a/data.json");
  });
});

describe("deepenClosure", () => {
  const ref = (filePath: string): FileRef => ({
    packageDbPath: "/pkg/db.sqlite",
    filePath,
  });

  interface FakeOptions {
    indexFiles: string[];
    edges: Record<string, string[]>;
    deepenThrows?: boolean;
    neighborsThrows?: boolean;
  }

  function fakeDeps(options: FakeOptions): {
    batches: string[][];
    deps: Parameters<typeof deepenClosure>[1];
  } {
    const batches: string[][] = [];
    const indexSet = new Set(options.indexFiles);
    return {
      batches,
      deps: {
        deepen: async (batch) => {
          batches.push(batch.map((r) => r.filePath));
          if (options.deepenThrows) throw new Error("deepen failed");
          return {
            filesDeepened: batch.length,
            filesFailed: 0,
            packages: 1,
          };
        },
        neighbors: async (batch) => {
          if (options.neighborsThrows) throw new Error("read failed");
          const out: FileRef[] = [];
          for (const r of batch) {
            for (const next of options.edges[r.filePath] ?? []) {
              out.push(ref(next));
            }
          }
          return out;
        },
        isIndexFile: (r) => indexSet.has(r.filePath),
      },
    };
  }

  it("walks a chain batch by batch and completes", async () => {
    const { batches, deps } = fakeDeps({
      indexFiles: ["/A.tsx", "/B.tsx", "/C.tsx"],
      edges: { "/A.tsx": ["/B.tsx"], "/B.tsx": ["/C.tsx"], "/C.tsx": [] },
    });
    const outcome = await deepenClosure([ref("/A.tsx")], deps, 500);
    expect(batches).toEqual([["/A.tsx"], ["/B.tsx"], ["/C.tsx"]]);
    expect(outcome).toMatchObject({
      filesDeepened: 3,
      filesFailed: 0,
      filesAttempted: 3,
      budgetHit: false,
      readFailed: false,
      completed: true,
    });
  });

  it("stops at the budget with index files still queued", async () => {
    const { batches, deps } = fakeDeps({
      indexFiles: ["/A.tsx", "/B.tsx", "/C.tsx", "/D.tsx"],
      edges: {
        "/A.tsx": ["/B.tsx"],
        "/B.tsx": ["/C.tsx"],
        "/C.tsx": ["/D.tsx"],
        "/D.tsx": [],
      },
    });
    const outcome = await deepenClosure([ref("/A.tsx")], deps, 2);
    expect(batches).toEqual([["/A.tsx"], ["/B.tsx"]]);
    expect(outcome.budgetHit).toBe(true);
    expect(outcome.completed).toBe(false);
    expect(outcome.filesAttempted).toBe(2);
  });

  it("reports a failed adjacency read instead of throwing", async () => {
    const { deps } = fakeDeps({
      indexFiles: ["/A.tsx"],
      edges: {},
      neighborsThrows: true,
    });
    const outcome = await deepenClosure([ref("/A.tsx")], deps, 500);
    expect(outcome.readFailed).toBe(true);
    expect(outcome.completed).toBe(false);
  });

  it("counts a throwing batch as failed files", async () => {
    const { deps } = fakeDeps({
      indexFiles: ["/A.tsx"],
      edges: { "/A.tsx": [] },
      deepenThrows: true,
    });
    const outcome = await deepenClosure([ref("/A.tsx")], deps, 500);
    expect(outcome.filesFailed).toBe(1);
    expect(outcome.filesDeepened).toBe(0);
    expect(outcome.completed).toBe(false);
  });

  it("expands through full-tier seeds without deepening them", async () => {
    const { batches, deps } = fakeDeps({
      indexFiles: ["/B.tsx"],
      edges: { "/A.tsx": ["/B.tsx"], "/B.tsx": [] },
    });
    const outcome = await deepenClosure([ref("/A.tsx")], deps, 500);
    expect(batches).toEqual([["/B.tsx"]]);
    expect(outcome.completed).toBe(true);
  });
});

describe("ProjectManager lazy tier", () => {
  let tmpRoot: string;
  let manager: ProjectManager;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-lazy-open-"));
    manager = new ProjectManager();
  });

  afterEach(async () => {
    await manager.closeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeConfig(root: string, tier: "index" | "full"): void {
    fs.writeFileSync(
      path.join(root, "nexiq.config.json"),
      JSON.stringify({ analysisTier: tier }),
    );
  }

  it("stores only index rows for a cold project configured that way", async () => {
    const root = path.join(tmpRoot, "app");
    createProject(root);
    writeConfig(root, "index");

    await manager.openProject(root);

    const summary = tierSummary(projectDbPath(root));
    expect(summary.index).toBe(summary.total);
    expect(summary.full).toBe(0);
  });

  it("deepens the definition file of a symbol query and reports the tier", async () => {
    const root = path.join(tmpRoot, "app");
    createProject(root);
    writeConfig(root, "index");
    await manager.openProject(root);

    const result = await manager.findSymbol(
      root,
      "Button",
      undefined,
      true,
      true,
      true,
    );

    expect(result.definitions.length).toBe(1);
    // Props live in the entity data the index tier never wrote.
    expect(result.definitions[0]!.props?.length).toBeGreaterThan(0);
    // The definition file and its importer (App.tsx, found through the
    // import entities the index tier did write) are both deepened, so the
    // usage list is complete and the answer is verified.
    expect(tierSummary(projectDbPath(root)).full).toBe(2);
    expect(result.completeness).toBe("verified");
    const usages = result.definitions[0]!.usages ?? [];
    expect(usages.length).toBeGreaterThan(0);
    expect(JSON.stringify(usages)).toContain("App.tsx");
  });

  it("surfaces the stored tier and deepen counters in the project status", async () => {
    const root = path.join(tmpRoot, "app");
    createProject(root);
    writeConfig(root, "index");
    await manager.openProject(root);

    const before = await manager.checkProjectStatus(root);
    expect(before.analysisTier).toBe("index");
    expect(before.indexFiles).toBeGreaterThan(0);
    expect(before.totalFiles).toBe(before.indexFiles);
    expect(before.deepenedFiles).toBe(0);

    await manager.findSymbol(root, "Button", undefined, true, true, true);

    const after = await manager.checkProjectStatus(root);
    expect(after.deepenedFiles).toBe(2);
    expect(after.indexFiles).toBe(after.totalFiles! - 2);
  });

  it("deepenAll deepens every remaining index file and reports counts", async () => {
    const root = path.join(tmpRoot, "app");
    createProject(root);
    writeConfig(root, "index");
    await manager.openProject(root);

    const result = await manager.deepenAll(root);
    expect(result.filesDeepened).toBe(2);
    expect(result.filesFailed).toBe(0);
    expect(result.indexFiles).toBe(0);
    expect(result.totalFiles).toBe(2);
    expect(result.analysisTier).toBe("full");
    expect(result.deepenedFiles).toBe(2);
    expect(tierSummary(projectDbPath(root)).full).toBe(2);

    const again = await manager.deepenAll(root);
    expect(again.filesDeepened).toBe(0);
    expect(again.analysisTier).toBe("full");
  });

  it("deepens the graph closure for graph-wide tools instead of answering from index rows", async () => {
    const root = path.join(tmpRoot, "app");
    createProject(root);
    writeConfig(root, "index");
    await manager.openProject(root);

    // Hierarchy: App renders Button; at the index tier the render edge does
    // not exist, so this must deepen before answering.
    const hierarchy = await manager.getComponentHierarchy(root, "App");
    expect("hierarchies" in hierarchy).toBe(true);
    if ("hierarchies" in hierarchy) {
      expect(hierarchy.completeness).toBe("verified");
      expect(JSON.stringify(hierarchy.hierarchies)).toContain("Button");
    }
    expect(tierSummary(projectDbPath(root)).index).toBe(0);

    // Relations for Button: the App -> Button render edge is incoming.
    const db = new SqliteDB(projectDbPath(root), { readonly: true });
    const symbolId = db.demapId(
      (
        db.db.prepare("SELECT id FROM symbols WHERE name = 'Button'").get() as
          | { id: string }
          | undefined
      )?.id,
    ) as string | undefined;
    db.close();
    expect(symbolId).toBeTruthy();
    const relations = await manager.getRelations(root, symbolId!);
    expect("error" in relations).toBe(false);
    if (!("error" in relations)) {
      expect(relations.completeness).toBe("verified");
      expect(
        relations.totalIncoming + relations.totalOutgoing,
      ).toBeGreaterThan(0);
    }

    // Change impact of Button includes App.
    const impact = await manager.getChangeImpact(root, {
      symbolId: symbolId!,
    });
    expect("affected" in impact).toBe(true);
    if ("affected" in impact) {
      // Change impact is partial by construction (HOC/string references), but
      // the App -> Button render edge must be present and the reason must not
      // blame the tier: deepening ran before the traversal.
      expect(JSON.stringify(impact.affected)).toContain("App.tsx");
      expect(impact.partialReason ?? "").not.toContain("index tier");
    }

    // Data-flow trace from Button reaches App.
    const trace = await manager.traceDataFlow(root, "Button", "label");
    expect(trace.completeness).toBe("verified");
    expect(JSON.stringify(trace.chain)).toContain("App");

    // Unused exports: Button is used by App, so it must not be a candidate.
    // (The result stays `partial` by construction; the candidate list is
    // what deepening fixes.)
    const unused = await manager.findUnusedExports(root);
    expect(
      unused.candidates.some((c) => c.exportName === "Button"),
    ).toBe(false);
  });

  it("deepens only the reachable closure, leaving unrelated files at the index tier", async () => {
    const root = path.join(tmpRoot, "chain");
    createChainProject(root);
    writeConfig(root, "index");
    await manager.openProject(root);

    const hierarchy = await manager.getComponentHierarchy(root, "Top");
    expect("hierarchies" in hierarchy).toBe(true);
    if ("hierarchies" in hierarchy) {
      expect(hierarchy.completeness).toBe("verified");
      const rendered = JSON.stringify(hierarchy.hierarchies);
      expect(rendered).toContain("Mid");
      expect(rendered).toContain("Leaf");
    }
    // Top, Mid and Leaf were deepened; Other.tsx is not reachable from Top
    // and must still be at the index tier.
    const summary = tierSummary(projectDbPath(root));
    expect(summary).toEqual({ total: 4, index: 1, full: 3 });
  });

  it("reports partial when a closure file can no longer be deepened", async () => {
    const root = path.join(tmpRoot, "chain");
    createChainProject(root);
    writeConfig(root, "index");
    await manager.openProject(root);
    // The file's index rows survive, but deepening re-reads it from disk.
    fs.rmSync(path.join(root, "src", "Mid.tsx"));

    const hierarchy = await manager.getComponentHierarchy(root, "Top");
    expect("hierarchies" in hierarchy).toBe(true);
    if ("hierarchies" in hierarchy) {
      expect(hierarchy.completeness).toBe("partial");
      expect(hierarchy.partialReason ?? "").toContain(
        "could not be deepened",
      );
    }
  });

  it("stays verified for a full-tier project", async () => {
    const root = path.join(tmpRoot, "app");
    createProject(root);
    writeConfig(root, "full");

    const result = await manager.findSymbol(
      root,
      "Button",
      undefined,
      true,
      true,
      true,
    );

    expect(result.definitions.length).toBe(1);
    expect(result.completeness).toBe("verified");
    expect(tierSummary(projectDbPath(root)).index).toBe(0);
  });
});

describe("ProjectManager lazy tier in a monorepo", () => {
  let tmpRoot: string;
  let manager: ProjectManager;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-lazy-mono-"));
    manager = new ProjectManager();
  });

  afterEach(async () => {
    await manager.closeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function openMonorepo(): Promise<string> {
    const root = path.join(tmpRoot, "mono");
    createMonorepo(root);
    fs.writeFileSync(
      path.join(root, "nexiq.config.json"),
      JSON.stringify({ analysisTier: "index" }),
    );
    await manager.openProject(root);
    return root;
  }

  function packageBySuffix(
    packages: readonly { srcDir: string; packageDbPath: string }[],
    suffix: string,
  ): { srcDir: string; packageDbPath: string } {
    const found = packages.find((pkg) => pkg.srcDir.endsWith(suffix));
    if (!found) throw new Error(`no package ending in ${suffix}`);
    return found;
  }

  it(
    "discovers cross-package importers through the import index",
    async () => {
      const root = await openMonorepo();
      const project = manager.getProject(root);
      const packages = project?.deepenPackages ?? [];
      expect(packages.length).toBeGreaterThanOrEqual(2);

      const index = buildImportIndex(packages, root);
      expect(index.complete).toBe(true);

      const libPkg = packageBySuffix(
        packages,
        path.join("packages", "lib"),
      );
      const buttonAbs = path.join(libPkg.srcDir, "src", "Button.tsx");
      const importers = index.importersByTargetAbs.get(buttonAbs) ?? [];
      // App.tsx imports by a relative path that escapes its package (stored
      // clamped); AppBare.tsx imports by workspace package name + subpath.
      expect(importers.map((ref) => ref.filePath).sort()).toEqual([
        "/src/App.tsx",
        "/src/AppBare.tsx",
      ]);
    },
    180_000,
  );

  it(
    "deepens one package's file without touching the sibling package",
    async () => {
      const root = await openMonorepo();
      const project = manager.getProject(root);
      const packages = project?.deepenPackages ?? [];
      const appPkg = packageBySuffix(
        packages,
        path.join("packages", "app"),
      );
      const libPkg = packageBySuffix(
        packages,
        path.join("packages", "lib"),
      );

      const deepener = new ProjectDeepener(packages);
      try {
        const outcome = await deepener.ensureDeepenedInPackage(
          appPkg.packageDbPath,
          ["/src/App.tsx"],
        );
        expect(outcome.filesDeepened).toBe(1);
        expect(outcome.filesFailed).toBe(0);
        expect(tierSummary(appPkg.packageDbPath).full).toBe(1);
        expect(tierSummary(libPkg.packageDbPath).index).toBe(1);
        expect(tierSummary(libPkg.packageDbPath).full).toBe(0);
      } finally {
        deepener.dispose();
      }
    },
    180_000,
  );

  it(
    "reports partial (not verified) for a symbol defined in another package",
    async () => {
      // findSymbol reads definitions from the root DB, which holds no
      // package symbols in a root-opened monorepo (issue #245). Until that
      // lands, the answer must stay partial rather than verified.
      const root = await openMonorepo();
      const result = await manager.findSymbol(
        root,
        "Button",
        undefined,
        true,
        true,
        true,
      );
      expect(result.completeness).toBe("partial");
    },
    180_000,
  );
});

describe("deepen progress, cancel and analysis status", () => {
  let tmpRoot: string;
  let deepener: ProjectDeepener | undefined;
  let manager: ProjectManager | undefined;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-lazy-progress-"));
  });

  afterEach(async () => {
    deepener?.dispose();
    deepener = undefined;
    await manager?.closeAll();
    manager = undefined;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function createManyFilesProject(root: string, count: number): void {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify(
        {
          name: "lazy-many-app",
          version: "1.0.0",
          dependencies: { react: "^18.0.0" },
        },
        null,
        2,
      ),
    );
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(
        path.join(root, "src", `C${i}.tsx`),
        `export function C${i}() {\n  return null;\n}\n`,
      );
    }
  }

  async function indexProject(
    root: string,
    count: number,
  ): Promise<ProjectDeepener> {
    createManyFilesProject(root, count);
    const dbPath = projectDbPath(root);
    await analyzeProject(root, {
      persist: true,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
      tier: "index",
    });
    deepener = new ProjectDeepener([{ srcDir: root, packageDbPath: dbPath }]);
    return deepener;
  }

  it("reports progress per chunk during a deepen run", async () => {
    const root = path.join(tmpRoot, "app");
    const total = DEEPEN_CHUNK_SIZE + 5;
    const d = await indexProject(root, total);

    const events: DeepenProgressEvent[] = [];
    const outcome = await runWithDeepenProgress(
      { report: (event) => events.push(event) },
      () => d.ensureAllDeepened(),
    );

    expect(outcome.filesDeepened).toBe(total);
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[events.length - 1]).toMatchObject({
      filesDone: total,
      filesTotal: total,
    });
    expect(tierSummary(projectDbPath(root)).full).toBe(total);
  }, 180_000);

  it("is a no-op outside a progress context", () => {
    expect(getDeepenProgressContext()).toBeUndefined();
    expect(() => reportDeepenProgress({ filesDone: 1, filesTotal: 2, message: "x" })).not.toThrow();
  });

  it("stops before the first chunk when the caller signal is aborted", async () => {
    const root = path.join(tmpRoot, "app");
    const total = DEEPEN_CHUNK_SIZE + 5;
    const d = await indexProject(root, total);

    const controller = new AbortController();
    controller.abort();
    const events: DeepenProgressEvent[] = [];
    const outcome = await runWithDeepenProgress(
      { report: (event) => events.push(event), signal: controller.signal },
      () => d.ensureAllDeepened(),
    );

    expect(outcome.aborted).toBe(true);
    expect(outcome.filesDeepened).toBe(0);
    expect(outcome.filesFailed).toBe(total);
    expect(events).toHaveLength(0);
    expect(tierSummary(projectDbPath(root)).index).toBe(total);
  }, 180_000);

  it("cancels an in-flight run between chunks via cancelActive", async () => {
    const root = path.join(tmpRoot, "app");
    const total = DEEPEN_CHUNK_SIZE * 2 + 20;
    const d = await indexProject(root, total);

    // Cancel from inside the first progress ping: the run is deterministically
    // between chunks, so the remaining files must be reported, not attempted.
    let cancelResult: boolean | undefined;
    let activeTotal: number | undefined;
    const outcome = await runWithDeepenProgress(
      {
        report: () => {
          if (cancelResult === undefined) {
            activeTotal = d.getActiveRun()?.filesTotal;
            cancelResult = d.cancelActive();
          }
        },
      },
      () => d.ensureAllDeepened(),
    );

    expect(cancelResult).toBe(true);
    expect(activeTotal).toBe(total);
    expect(outcome.aborted).toBe(true);
    expect(outcome.filesDeepened).toBe(DEEPEN_CHUNK_SIZE);
    expect(outcome.filesFailed).toBe(total - DEEPEN_CHUNK_SIZE);
    expect(d.getActiveRun()).toBeNull();
    expect(d.cancelActive()).toBe(false);
  }, 180_000);

  it("exposes tier counts and stats through getAnalysisStatus", async () => {
    const root = path.join(tmpRoot, "app");
    createProject(root);
    fs.writeFileSync(
      path.join(root, "nexiq.config.json"),
      JSON.stringify({ analysisTier: "index" }),
    );
    manager = new ProjectManager();
    await manager.openProject(root);

    const before = await manager.getAnalysisStatus(root);
    expect(before.analysisTier).toBe("index");
    expect(before.totalFiles).toBe(2);
    expect(before.indexFiles).toBe(2);
    expect(before.deepenedFiles).toBe(0);
    expect(before.deepenInProgress).toBe(false);
    expect(before.stats).toEqual({ filesDeepened: 0, calls: 0 });
    expect(await manager.cancelAnalysis(root)).toEqual({ cancelled: false });

    await manager.findSymbol(root, "Button", undefined, true, true, true);

    const after = await manager.getAnalysisStatus(root);
    expect(after.indexFiles).toBe(0);
    expect(after.deepenedFiles).toBe(2);
    expect(after.stats.calls).toBeGreaterThanOrEqual(1);
    expect(after.stats.filesDeepened).toBeGreaterThanOrEqual(2);
  });
});
