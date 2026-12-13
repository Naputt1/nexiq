import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "../lib.ts";
import { SqliteDB } from "./sqlite.ts";
import { decodeBlobPayload } from "@nexiq/shared/db";
import { File as AnalyserFile } from "./fileDB.ts";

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
  const dir = makeTempDir("nexiq-warm-reuse-");
  writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "warm-reuse", version: "1.0.0" }),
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

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("warm file-result reuse", () => {
  it("returns the same object to the warm follow-up read, then re-parses", async () => {
    const dir = await makeProject();
    const dbPath = path.join(dir, ".nexiq", "cache.sqlite");
    await analyze(dir, dbPath);

    const db = new SqliteDB(dbPath, { readonly: true });
    try {
      const target = "/src/a.ts";
      // Drain the entry the analysis run itself may have left behind.
      db.loadFileResults(target);
      db.loadFileResults(target);

      const first = db.loadFileResults(target, true);
      const second = db.loadFileResults(target);
      expect(first).toBeDefined();
      expect(second).toBe(first);

      // The follow-up read was the last expected consumer; a further read
      // re-parses from the blob instead of handing out a mutated object.
      const third = db.loadFileResults(target);
      expect(third).not.toBe(first);
      expect(third).toEqual(first);
    } finally {
      db.close();
    }
  });

  it("does not retain results that were not marked for reuse", async () => {
    const dir = await makeProject();
    const dbPath = path.join(dir, ".nexiq", "cache.sqlite");
    await analyze(dir, dbPath);

    const db = new SqliteDB(dbPath, { readonly: true });
    try {
      const target = "/src/a.ts";
      db.loadFileResults(target);
      db.loadFileResults(target);

      const first = db.loadFileResults(target);
      const second = db.loadFileResults(target);
      expect(second).not.toBe(first);
      expect(second).toEqual(first);
    } finally {
      db.close();
    }
  });

  it("invalidates the reuse entry when the file is written again", async () => {
    const dir = await makeProject();
    const dbPath = path.join(dir, ".nexiq", "cache.sqlite");
    await analyze(dir, dbPath);

    const db = new SqliteDB(dbPath);
    try {
      const target = "/src/a.ts";
      db.loadFileResults(target);
      db.loadFileResults(target);

      const first = db.loadFileResults(target, true);
      expect(first).toBeDefined();

      // Re-persisting the identical payload must still drop the cached result:
      // the blob is rewritten by another writer and the next read has to see
      // whatever that writer stored.
      const file = new AnalyserFile();
      file.load(first!, true);
      db.saveFileResults(file);

      const afterWrite = db.loadFileResults(target);
      expect(afterWrite).not.toBe(first);
      expect(afterWrite).toEqual(first);
    } finally {
      db.close();
    }
  });

  it("detects an out-of-band blob rewrite", async () => {
    const dir = await makeProject();
    const dbPath = path.join(dir, ".nexiq", "cache.sqlite");
    await analyze(dir, dbPath);

    const db = new SqliteDB(dbPath);
    try {
      const target = "/src/a.ts";
      db.loadFileResults(target);
      db.loadFileResults(target);
      const first = db.loadFileResults(target, true);
      expect(first).toBeDefined();

      const blob = db.db
        .prepare("SELECT data_json FROM file_blobs WHERE path = ?")
        .get(target) as { data_json: string | Buffer };
      const parsed = JSON.parse(decodeBlobPayload(blob.data_json)) as Record<string, unknown>;
      parsed["defaultExport"] = "rewritten";
      db.db
        .prepare("UPDATE file_blobs SET data_json = ? WHERE path = ?")
        .run(JSON.stringify(parsed), target);

      const afterRewrite = db.loadFileResults(target);
      expect(afterRewrite).not.toBe(first);
      expect(afterRewrite?.defaultExport).toBe("rewritten");
    } finally {
      db.close();
    }
  });

  it("bounds the reuse cache by evicting the oldest entry", async () => {
    const dir = makeTempDir("nexiq-warm-limit-");
    const dbPath = path.join(dir, "limit.sqlite");
    const db = new SqliteDB(dbPath);
    try {
      const insert = db.db.prepare(
        "INSERT INTO file_blobs (path, data_json) VALUES (?, ?)",
      );
      const blobFor = (index: number) =>
        JSON.stringify({
          path: `/f${index}.ts`,
          fingerPrint: "1:1",
          hash: "h",
          package_id: null,
          import: {},
          export: {},
          starExports: [],
          defaultExport: null,
          tsTypes: {},
          var: {},
          relations: [],
        });

      insert.run("/f0.ts", blobFor(0));
      const first = db.loadFileResults("/f0.ts", true);
      expect(first).toBeDefined();

      // The limit is 5000; 5000 more entries push the oldest one out.
      for (let index = 1; index <= 5000; index++) {
        insert.run(`/f${index}.ts`, blobFor(index));
        expect(db.loadFileResults(`/f${index}.ts`, true)).toBeDefined();
      }

      expect(db.loadFileResults("/f0.ts")).not.toBe(first);
    } finally {
      db.close();
    }
  });

});
