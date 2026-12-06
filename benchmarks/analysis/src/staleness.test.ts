import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkAnalyserBuild,
  ensureAnalyserBuild,
  type EnsureAnalyserBuildOptions,
} from "./staleness";

function writeFile(filePath: string, mtimeMs: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "// fixture\n");
  fs.utimesSync(filePath, mtimeMs / 1000, mtimeMs / 1000);
}

describe("checkAnalyserBuild", () => {
  let root: string;
  let srcDir: string;
  let distDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-staleness-"));
    srcDir = path.join(root, "src");
    distDir = path.join(root, "dist");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports fresh when every dist file is newer than every source file", () => {
    writeFile(path.join(srcDir, "index.ts"), 1_000);
    writeFile(path.join(srcDir, "nested", "deep.ts"), 2_000);
    writeFile(path.join(distDir, "index.js"), 3_000);

    expect(checkAnalyserBuild(srcDir, distDir)).toEqual({
      stale: false,
      newestSrcMs: 2_000,
      newestDistMs: 3_000,
    });
  });

  it("reports stale when a nested source file is newer than dist", () => {
    writeFile(path.join(srcDir, "index.ts"), 1_000);
    writeFile(path.join(srcDir, "nested", "deep.ts"), 4_000);
    writeFile(path.join(distDir, "index.js"), 3_000);

    expect(checkAnalyserBuild(srcDir, distDir)).toEqual({
      stale: true,
      newestSrcMs: 4_000,
      newestDistMs: 3_000,
    });
  });

  it("ignores non-.ts sources and non-.js dist files", () => {
    writeFile(path.join(srcDir, "notes.md"), 9_000);
    writeFile(path.join(srcDir, "index.ts"), 1_000);
    writeFile(path.join(distDir, "index.d.ts"), 500);
    writeFile(path.join(distDir, "index.js"), 3_000);

    expect(checkAnalyserBuild(srcDir, distDir).stale).toBe(false);
  });

  it("reports stale when dist is missing", () => {
    writeFile(path.join(srcDir, "index.ts"), 1_000);

    expect(checkAnalyserBuild(srcDir, distDir)).toEqual({
      stale: true,
      newestSrcMs: 1_000,
      newestDistMs: null,
    });
  });

  it("throws when no source files exist", () => {
    fs.mkdirSync(srcDir, { recursive: true });
    expect(() => checkAnalyserBuild(srcDir, distDir)).toThrow(
      /No analyser source files/,
    );
  });
});

describe("ensureAnalyserBuild", () => {
  let root: string;
  let srcDir: string;
  let distDir: string;
  let options: EnsureAnalyserBuildOptions;
  let log: Mock<(message: string) => void>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-ensure-"));
    srcDir = path.join(root, "src");
    distDir = path.join(root, "dist");
    log = vi.fn<(message: string) => void>();
    options = {
      srcDir,
      distDir,
      rebuild: false,
      runBuild: vi.fn(),
      log,
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("passes without building when dist is fresh", () => {
    writeFile(path.join(srcDir, "index.ts"), 1_000);
    writeFile(path.join(distDir, "index.js"), 2_000);

    expect(ensureAnalyserBuild(options)).toBe(true);
    expect(options.runBuild).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("dist is fresh"));
  });

  it("aborts with a warning naming both timestamps when stale without --rebuild", () => {
    writeFile(path.join(srcDir, "index.ts"), 2_000);
    writeFile(path.join(distDir, "index.js"), 1_000);

    expect(ensureAnalyserBuild(options)).toBe(false);
    expect(options.runBuild).not.toHaveBeenCalled();
    const output = log.mock.calls.map((call) => call[0]).join("\n");
    expect(output).toContain("dist is stale");
    expect(output).toContain(new Date(2_000).toISOString());
    expect(output).toContain(new Date(1_000).toISOString());
    expect(output).toContain("ABORTING");
    expect(output).toContain("--rebuild");
  });

  it("names a missing dist in the warning", () => {
    writeFile(path.join(srcDir, "index.ts"), 2_000);

    expect(ensureAnalyserBuild(options)).toBe(false);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("newest dist missing"),
    );
  });

  it("builds and continues when stale with --rebuild", () => {
    writeFile(path.join(srcDir, "index.ts"), 2_000);
    writeFile(path.join(distDir, "index.js"), 1_000);
    options.rebuild = true;
    options.runBuild = vi.fn(() => {
      writeFile(path.join(distDir, "index.js"), 3_000);
    });

    expect(ensureAnalyserBuild(options)).toBe(true);
    expect(options.runBuild).toHaveBeenCalledTimes(1);
    const output = log.mock.calls.map((call) => call[0]).join("\n");
    expect(output).toContain("Rebuilding @nexiq/analyser");
    expect(output).toContain("fresh after rebuild");
  });

  it("aborts when dist is still stale after --rebuild", () => {
    writeFile(path.join(srcDir, "index.ts"), 2_000);
    writeFile(path.join(distDir, "index.js"), 1_000);
    options.rebuild = true;

    expect(ensureAnalyserBuild(options)).toBe(false);
    expect(options.runBuild).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenLastCalledWith(
      expect.stringContaining("still stale after rebuild"),
    );
  });
});
