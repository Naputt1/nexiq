import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "./lib.ts";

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

function writeJson(filePath: string, data: unknown) {
  writeFile(filePath, JSON.stringify(data, null, 2));
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cache file loading", () => {
  it("does not read the cache file in monorepo mode", async () => {
    const root = makeTempDir("nexiq-cache-skip-mono-");
    writeJson(path.join(root, "package.json"), {
      name: "cache-skip-monorepo",
      private: true,
      workspaces: ["packages/*"],
    });
    writeJson(path.join(root, "packages", "a", "package.json"), {
      name: "fixture-a",
      version: "1.0.0",
    });
    writeFile(
      path.join(root, "packages", "a", "src", "index.ts"),
      "export const value = 1;\n",
    );

    const cachePath = path.join(root, "analysis-cache.json");
    writeJson(cachePath, { files: {}, edges: [], resolve: [] });

    const readSpy = vi.spyOn(fs, "readFileSync");
    const existsSpy = vi.spyOn(fs, "existsSync");

    const graph = await analyzeProject(root, {
      cacheFile: cachePath,
      persist: false,
      fileWorkerThreads: 1,
    });

    const readPaths = readSpy.mock.calls.map((call) => String(call[0]));
    const existsPaths = existsSpy.mock.calls.map((call) => String(call[0]));

    expect(graph.files).toBeDefined();
    expect(readPaths).not.toContain(cachePath);
    expect(existsPaths).not.toContain(cachePath);
  });

  it("reads the cache file in single-package mode", async () => {
    const root = makeTempDir("nexiq-cache-read-single-");
    writeJson(path.join(root, "package.json"), {
      name: "cache-read-single",
      version: "1.0.0",
    });
    writeFile(
      path.join(root, "src", "index.ts"),
      "export const value = 1;\n",
    );

    const cachePath = path.join(root, "analysis-cache.json");
    writeJson(cachePath, { files: {}, edges: [], resolve: [] });

    const readSpy = vi.spyOn(fs, "readFileSync");

    const graph = await analyzeProject(root, {
      cacheFile: cachePath,
      persist: false,
      fileWorkerThreads: 1,
    });

    const readPaths = readSpy.mock.calls.map((call) => String(call[0]));

    expect(graph.files).toBeDefined();
    expect(readPaths).toContain(cachePath);
  });
});
