import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ComponentFile, ComponentFileVar } from "@nexiq/shared";
import { analyzeProject } from "./lib.ts";
import { deepenFiles } from "./deepen.ts";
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
  fs.writeFileSync(path.join(dir, "src", "index.ts"), `export { App } from "./App";\n`);
  return dir;
}

type Snapshot = Record<
  string,
  { fileData: ComponentFile; blockedVars: Record<string, Record<string, ComponentFileVar>> }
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

async function buildIndexDb(srcDir: string, dbPath: string): Promise<void> {
  const previous = process.env.NEXIQ_LAZY_INDEX;
  process.env.NEXIQ_LAZY_INDEX = "1";
  try {
    await analyzeProject(srcDir, {
      persist: true,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
    });
  } finally {
    if (previous === undefined) delete process.env.NEXIQ_LAZY_INDEX;
    else process.env.NEXIQ_LAZY_INDEX = previous;
  }
}

async function buildFullDb(srcDir: string, dbPath: string): Promise<void> {
  await analyzeProject(srcDir, {
    persist: true,
    sqlitePath: dbPath,
    fileWorkerThreads: 1,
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
    const indexDb = path.join(srcDir, ".nexiq", "index.sqlite");
    const fullDb = path.join(srcDir, ".nexiq", "full.sqlite");
    fs.mkdirSync(path.dirname(indexDb), { recursive: true });

    await buildIndexDb(srcDir, indexDb);
    await buildFullDb(srcDir, fullDb);

    const indexBefore = snapshot(indexDb);
    const appBefore = indexBefore["/src/App.tsx"]!;
    // The index tier must not have the render tree yet.
    expect(appBefore.fileData.relations).toHaveLength(0);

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

    // A second run replaces the same rows rather than appending to them.
    await deepenFiles({
      srcDir,
      packageDbPath: indexDb,
      context: "package",
      runId: "test-deepen-all-again",
    });
    expect(snapshot(indexDb)).toEqual(afterFirst);
  });

  it("deepens one file exactly with an import-closure context", async () => {
    const srcDir = createProject();
    const indexDb = path.join(srcDir, ".nexiq", "index.sqlite");
    const fullDb = path.join(srcDir, ".nexiq", "full.sqlite");
    fs.mkdirSync(path.dirname(indexDb), { recursive: true });

    await buildIndexDb(srcDir, indexDb);
    await buildFullDb(srcDir, fullDb);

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
  });

  it("rejects a file that is not in the database", async () => {
    const srcDir = createProject();
    const indexDb = path.join(srcDir, ".nexiq", "index.sqlite");
    fs.mkdirSync(path.dirname(indexDb), { recursive: true });
    await buildIndexDb(srcDir, indexDb);

    await expect(
      deepenFiles({
        srcDir,
        packageDbPath: indexDb,
        filePaths: ["src/Missing.tsx"],
      }),
    ).rejects.toThrow("file not present");
  });
});
