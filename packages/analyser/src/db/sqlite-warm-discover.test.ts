import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "../lib.ts";
import { SqliteDB } from "./sqlite.ts";
import { ComponentDB } from "./componentDB.ts";
import { FileDB } from "./fileDB.ts";
import { PackageJson } from "./packageJson.ts";
import { getDeterministicId } from "../utils/hash.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

async function makeProject() {
  const dir = makeTempDir("nexiq-warm-discover-");
  writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "warm-discover", version: "1.0.0" }),
  );
  writeFile(
    path.join(dir, "src", "a.ts"),
    "export const a = 1;\nexport function useA() { return a; }\n",
  );
  writeFile(
    path.join(dir, "src", "b.ts"),
    "export const b = 2;\nexport const bb = b + 1;\n",
  );
  writeFile(
    path.join(dir, "src", "c.ts"),
    "export const c = 3;\nexport default c;\n",
  );
  return dir;
}

async function analyze(dir: string, dbPath: string) {
  return analyzeProject(dir, {
    monorepo: false,
    sqlitePath: dbPath,
    fileWorkerThreads: 1,
  });
}

function stripFingerprints<T>(graph: T): T {
  const copy = JSON.parse(JSON.stringify(graph)) as {
    files?: Record<string, { fingerPrint?: string }>;
  };
  for (const file of Object.values(copy.files ?? {})) {
    delete file.fingerPrint;
  }
  return copy as T;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("persisted change stamps", () => {
  it("exposes them for the discover prefilter", async () => {
    const dir = await makeProject();
    const dbPath = path.join(dir, ".nexiq", "cache.sqlite");
    await analyze(dir, dbPath);

    const db = new SqliteDB(dbPath, { readonly: true });
    try {
      const stamps = db.getFileCacheStamps();
      expect(stamps.size).toBe(3);
      const stamp = stamps.get("/src/a.ts");
      const row = db.db
        .prepare(
          "SELECT fingerprint, hash, analysis_tier FROM files WHERE path = ?",
        )
        .get("/src/a.ts") as {
        fingerprint: string;
        hash: string;
        analysis_tier: string;
      };
      expect(stamp).toEqual({
        fingerprint: row.fingerprint,
        hash: row.hash,
        tier: row.analysis_tier,
      });
    } finally {
      db.close();
    }
  });
});

describe("FileDB.hasMatchingContent", () => {
  it("matches identical content, rejects other content, and misses safely", async () => {
    const dir = await makeProject();
    const fileDB = new FileDB(dir, new PackageJson(dir));
    const content = fs.readFileSync(path.join(dir, "src", "a.ts"));

    expect(
      fileDB.hasMatchingContent("/src/a.ts", getDeterministicId(content)),
    ).toBe(true);
    expect(fileDB.hasMatchingContent("/src/a.ts", "definitely-not")).toBe(
      false,
    );
    expect(fileDB.hasMatchingContent("/src/missing.ts", "definitely-not")).toBe(
      false,
    );
  });
});

describe("warm discovery prefilter", () => {
  it("parses blobs only for unchanged files, keeps touched files cached, and purges deleted ones", async () => {
    const dir = await makeProject();
    const dbPath = path.join(dir, ".nexiq", "cache.sqlite");

    const cold = await analyze(dir, dbPath);
    const sourcePaths = Object.keys(
      (cold as { files?: Record<string, unknown> }).files ?? {},
    ).sort();
    expect(sourcePaths).toEqual(["/src/a.ts", "/src/b.ts", "/src/c.ts"]);

    // Fully warm: every file takes the blob path and nothing is re-analyzed.
    const warmSpy = vi.spyOn(
      SqliteDB.prototype,
      "getLatestSuccessfulFileResult",
    );
    const replaceSpy = vi.spyOn(ComponentDB.prototype, "replaceFile");
    await analyze(dir, dbPath);
    expect(warmSpy.mock.calls.map((call) => call[0]).sort()).toEqual(
      sourcePaths,
    );
    expect(replaceSpy).not.toHaveBeenCalled();
    warmSpy.mockRestore();
    replaceSpy.mockRestore();

    // One file's content changed: only that file skips the blob parse and is
    // re-analyzed; the other blobs are still rehydrated.
    writeFile(
      path.join(dir, "src", "b.ts"),
      "export const b = 22;\nexport const bb = b + 1;\n",
    );
    const changedSpy = vi.spyOn(
      SqliteDB.prototype,
      "getLatestSuccessfulFileResult",
    );
    const changedReplaceSpy = vi.spyOn(ComponentDB.prototype, "replaceFile");
    const afterChange = await analyze(dir, dbPath);
    expect(changedSpy.mock.calls.map((call) => call[0]).sort()).toEqual([
      "/src/a.ts",
      "/src/c.ts",
    ]);
    expect(changedReplaceSpy).toHaveBeenCalledTimes(1);
    expect(changedReplaceSpy).toHaveBeenCalledWith(
      "/src/b.ts",
      expect.anything(),
    );
    changedSpy.mockRestore();
    changedReplaceSpy.mockRestore();

    // A stat-only change (touch) does not re-analyze: the content hash still
    // matches, so the cached blob is reused.
    const touchedPath = path.join(dir, "src", "a.ts");
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(touchedPath, future, future);
    const touchedSpy = vi.spyOn(
      SqliteDB.prototype,
      "getLatestSuccessfulFileResult",
    );
    const touchedReplaceSpy = vi.spyOn(ComponentDB.prototype, "replaceFile");
    const afterTouch = await analyze(dir, dbPath);
    expect(touchedSpy.mock.calls.map((call) => call[0]).sort()).toEqual([
      "/src/a.ts",
      "/src/b.ts",
      "/src/c.ts",
    ]);
    expect(touchedReplaceSpy).not.toHaveBeenCalled();
    expect(stripFingerprints(afterTouch)).toEqual(
      stripFingerprints(afterChange),
    );
    touchedSpy.mockRestore();
    touchedReplaceSpy.mockRestore();

    // A deleted file is purged from the blob store instead of rehydrated.
    fs.rmSync(path.join(dir, "src", "c.ts"));
    const deletedSpy = vi.spyOn(
      SqliteDB.prototype,
      "getLatestSuccessfulFileResult",
    );
    const afterDelete = await analyze(dir, dbPath);
    expect(deletedSpy.mock.calls.map((call) => call[0]).sort()).toEqual([
      "/src/a.ts",
      "/src/b.ts",
    ]);
    expect(
      Object.keys(
        (afterDelete as { files?: Record<string, unknown> }).files ?? {},
      ).sort(),
    ).toEqual(["/src/a.ts", "/src/b.ts"]);
    deletedSpy.mockRestore();

    const db = new SqliteDB(dbPath, { readonly: true });
    try {
      expect(db.getPackageFilePaths().sort()).toEqual([
        "/src/a.ts",
        "/src/b.ts",
      ]);
    } finally {
      db.close();
    }
  }, 20000);
});
