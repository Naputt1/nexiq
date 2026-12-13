import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearCacheEntries, getCacheEntries } from "./server-process.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("getCacheEntries", () => {
  it("finds the in-project .nexiq cache the server actually writes", () => {
    const projectDir = makeTempDir("nexiq-cli-cache-");
    const cacheDir = path.join(projectDir, ".nexiq", "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "proj.sqlite"), "x".repeat(2048));

    const entries = getCacheEntries(projectDir);
    const local = entries.find((e) => e.cachePath === path.join(projectDir, ".nexiq"));
    expect(local).toBeDefined();
    expect(local?.label).toBe(projectDir);
    expect(local?.sizeBytes).toBeGreaterThanOrEqual(2048);
  });

  it("returns no in-project entry when the project has no cache", () => {
    const projectDir = makeTempDir("nexiq-cli-cache-empty-");
    const entries = getCacheEntries(projectDir);
    expect(
      entries.some((e) => e.cachePath === path.join(projectDir, ".nexiq")),
    ).toBe(false);
  });

  it("clearCacheEntries removes the in-project cache dir", () => {
    const projectDir = makeTempDir("nexiq-cli-cache-clear-");
    const cacheDir = path.join(projectDir, ".nexiq", "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "proj.sqlite"), "data");

    const entries = getCacheEntries(projectDir).filter((e) =>
      e.cachePath.startsWith(projectDir),
    );
    expect(entries.length).toBeGreaterThan(0);
    clearCacheEntries(entries);
    expect(fs.existsSync(path.join(projectDir, ".nexiq"))).toBe(false);
  });
});
