import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { analyzeProject } from "@nexiq/analyser";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import { ProjectDeepener } from "./deepen.js";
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

/** Same cache location the manager derives for a project root. */
function projectDbPath(root: string): string {
  const pathHash = crypto
    .createHash("sha256")
    .update(root)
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
    expect(tierSummary(projectDbPath(root)).full).toBe(1);
    // Render usages are recorded by the consumer files, which stay indexed.
    expect(result.completeness).toBe("partial");
    expect(result.partialReason).toContain("index tier");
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
