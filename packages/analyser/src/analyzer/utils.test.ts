import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_SOURCE_FILE_BYTES,
  discoverFiles,
  discoverTsconfigFiles,
  getFiles,
} from "./utils.ts";

const tempDirs: string[] = [];

function createProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-utils-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/App.tsx"), "export const App = 1;");
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("discoverFiles build-output ignores", () => {
  it.each([
    "web-dist",
    "dist",
    "resources",
    "assets",
    "storybook-static",
    ".turbo",
    ".output",
    "out-tsc",
  ])("skips generated output under %s", (directory) => {
    const dir = createProject();
    const generated = path.join(dir, directory, "assets");
    fs.mkdirSync(generated, { recursive: true });
    fs.writeFileSync(
      path.join(generated, "bundle.js"),
      "export const bundle = 1;",
    );

    const discovery = discoverFiles(dir);

    expect(discovery.files).toEqual(["src/App.tsx"]);
    expect(discovery.skippedLarge).toBe(0);
    expect(getFiles(dir)).toEqual(["src/App.tsx"]);
  });

  it("keeps an explicit custom ignore alongside the defaults", () => {
    const dir = createProject();
    fs.writeFileSync(path.join(dir, "src/Ignored.ts"), "export const x = 1;");

    const discovery = discoverFiles(dir, ["**/Ignored.ts"]);

    expect(discovery.files).toEqual(["src/App.tsx"]);
  });
});

describe("discoverFiles default file ignores", () => {
  it("excludes vite configs, declaration files and hidden directories", () => {
    const dir = createProject();
    fs.writeFileSync(path.join(dir, "vite.config.ts"), "export default {};");
    fs.writeFileSync(path.join(dir, "src/types.d.ts"), "export type T = 1;");
    fs.mkdirSync(path.join(dir, ".hidden"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".hidden/secret.ts"), "export const s = 1;");

    const discovery = discoverFiles(dir);

    expect(discovery.files).toEqual(["src/App.tsx"]);
  });
});

describe("discoverTsconfigFiles", () => {
  it("finds nested tsconfigs but not ones in node_modules", () => {
    const dir = createProject();
    fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(dir, "src/tsconfig.build.json"), "{}");
    fs.mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules/pkg/tsconfig.json"), "{}");

    expect(discoverTsconfigFiles(dir).sort()).toEqual([
      "src/tsconfig.build.json",
      "tsconfig.json",
    ]);
  });
});

describe("discoverFiles size guard", () => {
  it("skips and counts source files above 2 MB", () => {
    const dir = createProject();
    const largePath = path.join(dir, "src/Large.ts");
    fs.writeFileSync(
      largePath,
      Buffer.alloc(MAX_SOURCE_FILE_BYTES + 1, "a"),
    );

    const discovery = discoverFiles(dir);

    expect(discovery.files).toEqual(["src/App.tsx"]);
    expect(discovery.skippedLarge).toBe(1);
    // The compatibility wrapper reports the same filtered set.
    expect(getFiles(dir)).toEqual(["src/App.tsx"]);
  });

  it("keeps a file exactly at the limit", () => {
    const dir = createProject();
    fs.writeFileSync(
      path.join(dir, "src/AtLimit.ts"),
      Buffer.alloc(MAX_SOURCE_FILE_BYTES, "a"),
    );

    const discovery = discoverFiles(dir);

    expect(discovery.files).toContain("src/AtLimit.ts");
    expect(discovery.skippedLarge).toBe(0);
  });
});
