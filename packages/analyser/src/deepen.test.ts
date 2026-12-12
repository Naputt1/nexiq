import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ComponentFile, ComponentFileVar } from "@nexiq/shared";
import { analyzeProject } from "./lib.ts";
import { deepenFiles, disposeDeepenResident } from "./deepen.ts";
import type { DeepenReuse } from "./deepen.ts";
import { SqliteDB } from "./db/sqlite.ts";

const tempDirs: string[] = [];

function createProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-deepen-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "deepen-fixture",
      version: "1.0.0",
      dependencies: { react: "^18.0.0" },
    }),
  );
  fs.writeFileSync(
    path.join(dir, "src", "types.ts"),
    `export interface ButtonProps {
  label: string;
  onClick: () => void;
}
`,
  );
  fs.writeFileSync(
    path.join(dir, "src", "Button.tsx"),
    `import type { ButtonProps } from "./types";
export const Button = ({ label, onClick }: ButtonProps) => (
  <button onClick={onClick}>{label}</button>
);
`,
  );
  fs.writeFileSync(
    path.join(dir, "src", "reexport.ts"),
    `export { Button } from "./Button";
export type { ButtonProps } from "./types";
`,
  );
  fs.writeFileSync(
    path.join(dir, "src", "App.tsx"),
    `import { useState } from "react";
import { Button } from "./reexport";
export const App = () => {
  const [count, setCount] = useState(0);
  return (
    <div>
      <Button label={String(count)} onClick={() => setCount(count + 1)} />
    </div>
  );
};
`,
  );
  fs.writeFileSync(
    path.join(dir, "src", "index.ts"),
    `export { App } from "./App";\n`,
  );
  return dir;
}

type Snapshot = Record<
  string,
  {
    fileData: ComponentFile;
    blockedVars: Record<string, Record<string, ComponentFileVar>>;
  }
>;

function snapshot(dbPath: string): Snapshot {
  const db = new SqliteDB(dbPath, { readonly: true });
  try {
    const result: Snapshot = {};
    for (const filePath of db.getPackageFilePaths()) {
      const fileData = db.loadFileResults(filePath);
      if (!fileData) continue;
      result[filePath] = {
        fileData,
        blockedVars: db.loadBlockedVarsForFile(filePath) ?? {},
      };
    }
    return result;
  } finally {
    db.close();
  }
}

function tierSummary(dbPath: string) {
  const db = new SqliteDB(dbPath, { readonly: true });
  try {
    return {
      ...db.getAnalysisTierSummary(),
      tiers: [...db.getFileTiers().values()],
    };
  } finally {
    db.close();
  }
}

function renderEdges(dbPath: string) {
  const db = new SqliteDB(dbPath, { readonly: true });
  try {
    return db.db
      .prepare(
        `SELECT mf.txt AS "from", mt.txt AS "to", r.kind AS label, r.line, r."column"
         FROM relations r
         JOIN id_map mf ON mf.n = r.from_id
         JOIN id_map mt ON mt.n = r.to_id
         WHERE r.file_id IS NULL AND r.kind = 'render'
         ORDER BY r.rowid`,
      )
      .all() as {
      from: string;
      to: string;
      label: string;
      line: number;
      column: number;
    }[];
  } finally {
    db.close();
  }
}

function dbDir(srcDir: string): string {
  const dir = path.join(srcDir, ".nexiq");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function buildDb(
  srcDir: string,
  dbPath: string,
  tier: "index" | "full",
): Promise<void> {
  await analyzeProject(srcDir, {
    persist: true,
    sqlitePath: dbPath,
    fileWorkerThreads: 1,
    tier,
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("deepenFiles", () => {
  it("refills an index-tier database to the full-run output, idempotently", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    const fullDb = path.join(dbDir(srcDir), "full.sqlite");

    await buildDb(srcDir, indexDb, "index");
    await buildDb(srcDir, fullDb, "full");

    const indexBefore = snapshot(indexDb);
    const appBefore = indexBefore["/src/App.tsx"]!;
    // The index tier must not have the render tree yet.
    expect(appBefore.fileData.relations).toHaveLength(0);
    expect(tierSummary(indexDb).index).toBe(5);
    expect(tierSummary(indexDb).full).toBe(0);

    const result = await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      context: "package",
      runId: "test-deepen-all",
    });
    expect(result.filesFailed).toBe(0);
    expect(result.filesDeepened).toBe(result.filesTotal);

    const afterFirst = snapshot(indexDb);
    const full = snapshot(fullDb);
    expect(afterFirst).toEqual(full);
    // Deepened rows are marked complete, and their edges are not duplicated.
    expect(tierSummary(indexDb).full).toBe(result.filesTotal);
    expect(tierSummary(indexDb).index).toBe(0);

    // A second run replaces the same rows rather than appending to them.
    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      context: "package",
      runId: "test-deepen-all-again",
    });
    expect(snapshot(indexDb)).toEqual(afterFirst);
  });

  it("re-analyses index-tier files when asked for a full run", async () => {
    const srcDir = createProject();
    const warmDb = path.join(dbDir(srcDir), "warm.sqlite");
    const fullDb = path.join(dbDir(srcDir), "full.sqlite");

    await buildDb(srcDir, warmDb, "index");
    await buildDb(srcDir, fullDb, "full");
    // A full run must not trust an index-only blob, or the warm database would
    // keep index-tier rows while claiming to be complete.
    await buildDb(srcDir, warmDb, "full");

    expect(tierSummary(warmDb).full).toBe(5);
    expect(snapshot(warmDb)).toEqual(snapshot(fullDb));
  });

  it("deepens one file exactly with an import-closure context", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    const fullDb = path.join(dbDir(srcDir), "full.sqlite");

    await buildDb(srcDir, indexDb, "index");
    await buildDb(srcDir, fullDb, "full");

    const result = await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/App.tsx"],
      context: "imports",
      runId: "test-deepen-app",
    });
    expect(result.filesDeepened).toBe(1);
    expect(result.contextFiles).toBeGreaterThan(1);
    expect(result.contextFiles).toBeLessThan(result.filesTotal);

    const deepened = snapshot(indexDb)["/src/App.tsx"]!;
    const full = snapshot(fullDb)["/src/App.tsx"]!;
    expect(deepened).toEqual(full);
    expect(tierSummary(indexDb).index).toBe(4);
  });

  it("drops a render edge the new traversal no longer produces", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    await buildDb(srcDir, indexDb, "index");

    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/App.tsx"],
      context: "imports",
      runId: "test-edge-before",
    });
    const before = renderEdges(indexDb);
    expect(before.length).toBeGreaterThan(0);

    // The Button is gone from the render tree; saveEdges only upserts, so
    // without a per-file delete the old render edge would survive as a ghost.
    fs.writeFileSync(
      path.join(srcDir, "src", "App.tsx"),
      `import { useState } from "react";
export const App = () => {
  const [count] = useState(0);
  return <div>{count}</div>;
};
`,
    );
    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/App.tsx"],
      context: "imports",
      runId: "test-edge-after",
    });
    const after = renderEdges(indexDb);
    const key = (edge: (typeof before)[number]) =>
      [edge.from, edge.to, edge.label, edge.line, edge.column].join("|");
    const removed = before.filter(
      (edge) => !after.some((kept) => key(kept) === key(edge)),
    );
    const added = after.filter(
      (edge) => !before.some((old) => key(old) === key(edge)),
    );
    // Every old edge was removed and every surviving edge is new: the graph is
    // replaced, not accumulated, so no ghost can survive the edit.
    expect(removed).toHaveLength(before.length);
    expect(added).toHaveLength(after.length);
  });

  it("rejects a file that is not in the database", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    await buildDb(srcDir, indexDb, "index");

    await expect(
      deepenFiles({
        srcDir,
        packageDbPath: indexDb,
        filePaths: ["src/Missing.tsx"],
      }),
    ).rejects.toThrow("file not present");
  });

  it("returns an empty result for an empty file list", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    await buildDb(srcDir, indexDb, "index");

    const result = await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: [],
      runId: "test-empty",
    });
    expect(result.filesDeepened).toBe(0);
    expect(result.filesFailed).toBe(0);
    expect(result.analyzeMs).toBe(0);
  });

  it("reuses a resident across calls and refreshes the file set", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    const fullDb = path.join(dbDir(srcDir), "full.sqlite");
    await buildDb(srcDir, indexDb, "index");
    await buildDb(srcDir, fullDb, "full");

    const reuse: DeepenReuse = {};
    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/App.tsx"],
      context: "imports",
      reuse,
      runId: "test-resident-1",
    });
    expect(reuse.resident).toBeDefined();

    // A file that appears after the resident was built must be deepenable too.
    fs.writeFileSync(
      path.join(srcDir, "src", "Extra.tsx"),
      `import { Button } from "./Button";
export const Extra = () => <Button label="x" onClick={() => {}} />;
`,
    );
    await buildDb(srcDir, indexDb, "index");
    const result = await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/Extra.tsx"],
      context: "imports",
      reuse,
      runId: "test-resident-2",
    });
    expect(result.filesFailed).toBe(0);
    expect(result.filesDeepened).toBe(1);
    expect(reuse.resident!.loaded.has("/src/Extra.tsx")).toBe(true);

    // A path that dropped out of the package no longer owns edges.
    reuse.resident!.loaded.set("/src/Gone.tsx", "1:1");
    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/App.tsx"],
      context: "imports",
      reuse,
      runId: "test-resident-3",
    });
    expect(reuse.resident!.loaded.has("/src/Gone.tsx")).toBe(false);

    disposeDeepenResident(reuse);
    expect(reuse.resident).toBeUndefined();
    // Disposing twice is a no-op, and a later call starts a fresh resident.
    disposeDeepenResident(reuse);
    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/index.ts"],
      context: "imports",
      reuse,
      runId: "test-resident-4",
    });
    expect(reuse.resident).toBeDefined();
    disposeDeepenResident(reuse);
  });

  it("refuses a busy or mismatched resident", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    await buildDb(srcDir, indexDb, "index");

    const reuse: DeepenReuse = {};
    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/index.ts"],
      reuse,
      runId: "test-refuse",
    });

    reuse.resident!.busy = true;
    await expect(
      deepenFiles({ srcDir, packageDbPath: indexDb, reuse }),
    ).rejects.toThrow("resident is busy");
    reuse.resident!.busy = false;

    await expect(
      deepenFiles({
        srcDir: path.join(srcDir, "src"),
        packageDbPath: indexDb,
        reuse,
      }),
    ).rejects.toThrow("srcDir mismatch");
    await expect(
      deepenFiles({
        srcDir,
        packageDbPath: path.join(dbDir(srcDir), "other.sqlite"),
        reuse,
      }),
    ).rejects.toThrow("packageDbPath mismatch");
    disposeDeepenResident(reuse);
  });

  it("counts a target that cannot be read as failed and keeps its rows", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    await buildDb(srcDir, indexDb, "index");

    fs.rmSync(path.join(srcDir, "src", "Button.tsx"));
    const result = await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/Button.tsx"],
      context: "imports",
      runId: "test-unreadable",
    });
    expect(result.filesFailed).toBe(1);
    expect(result.filesDeepened).toBe(0);
    // The index rows are still the best copy available for that path.
    expect(tierSummary(indexDb).tiers).toContain("index");
  });

  it("skips context rows that changed on disk since analysis", async () => {
    const srcDir = createProject();
    const indexDb = path.join(dbDir(srcDir), "index.sqlite");
    await buildDb(srcDir, indexDb, "index");

    // The row in the database now describes an older version of the file.
    fs.appendFileSync(
      path.join(srcDir, "src", "types.ts"),
      "\nexport type Extra = string;\n",
    );

    const reuse: DeepenReuse = {};
    const result = await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      filePaths: ["src/App.tsx"],
      context: "imports",
      reuse,
      runId: "test-stale-context",
    });
    expect(result.filesFailed).toBe(0);
    expect(result.filesDeepened).toBe(1);
    expect(reuse.resident!.loaded.has("/src/types.ts")).toBe(false);
    disposeDeepenResident(reuse);
  });
});
