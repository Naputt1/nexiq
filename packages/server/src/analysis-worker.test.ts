import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Readable } from "node:stream";

vi.mock("@nexiq/analyser", () => ({ analyzeProject: vi.fn() }));

import { analyzeProject } from "@nexiq/analyser";
import {
  main,
  resolveWorkerGraphOutput,
  shouldRunAsWorker,
} from "./analysis-worker.js";

describe("resolveWorkerGraphOutput", () => {
  it("uses the central sqlite db when persistence is provided", () => {
    expect(
      resolveWorkerGraphOutput({ sqlitePath: "/ws/workspace.sqlite" }),
    ).toBe("sqlite");
  });

  it("prefers sqlite over the graph cache file when both are given", () => {
    expect(
      resolveWorkerGraphOutput({
        sqlitePath: "/ws/workspace.sqlite",
        cacheFile: "/cache/graph.json",
      }),
    ).toBe("sqlite");
  });

  it("streams the graph cache document when there is no sqlite db", () => {
    expect(
      resolveWorkerGraphOutput({ cacheFile: "/cache/graph.json" }),
    ).toBe("file");
  });

  it("falls back to memory with neither sqlite nor cache file", () => {
    expect(resolveWorkerGraphOutput({})).toBe("memory");
  });
});

describe("shouldRunAsWorker", () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches a launch path containing spaces", () => {
    const dir = makeTempDir("nexiq worker ");
    const file = path.join(dir, "analysis-worker.js");
    fs.writeFileSync(file, "");

    // Node reports a percent-encoded URL (`%20`), argv keeps the raw space.
    expect(shouldRunAsWorker(pathToFileURL(file).href, file)).toBe(true);
  });

  it("matches a launch path reached through a symlinked directory", () => {
    const dir = makeTempDir("nexiq-worker-symlink-");
    const realDir = path.join(dir, "real");
    fs.mkdirSync(realDir);
    const realFile = path.join(realDir, "analysis-worker.js");
    fs.writeFileSync(realFile, "");
    const linkDir = path.join(dir, "link");
    fs.symlinkSync(realDir, linkDir, "dir");
    const launchPath = path.join(linkDir, "analysis-worker.js");

    // import.meta.url is realpath-resolved, argv[1] keeps the symlink.
    const moduleUrl = pathToFileURL(fs.realpathSync(realFile)).href;
    expect(shouldRunAsWorker(moduleUrl, launchPath)).toBe(true);
  });

  it("does not match a different entry file", () => {
    const dir = makeTempDir("nexiq-worker-other-");
    const file = path.join(dir, "analysis-worker.js");
    const other = path.join(dir, "index.js");
    fs.writeFileSync(file, "");
    fs.writeFileSync(other, "");

    expect(shouldRunAsWorker(pathToFileURL(file).href, other)).toBe(false);
  });

  it("does not match when argv[1] is absent", () => {
    expect(shouldRunAsWorker("file:///repo/analysis-worker.js", undefined)).toBe(
      false,
    );
  });

  it("does not match when the paths cannot be resolved", () => {
    const dir = makeTempDir("nexiq-worker-missing-");
    const file = path.join(dir, "analysis-worker.js");
    fs.writeFileSync(file, "");

    expect(
      shouldRunAsWorker(
        pathToFileURL(file).href,
        path.join(dir, "missing-worker.js"),
      ),
    ).toBe(false);
    expect(shouldRunAsWorker("https://example.com/worker.js", file)).toBe(
      false,
    );
  });
});

describe("main", () => {
  const originalStdin = Object.getOwnPropertyDescriptor(
    process,
    "stdin",
  ) as PropertyDescriptor;

  beforeEach(() => {
    vi.mocked(analyzeProject).mockReset();
  });

  afterEach(() => {
    Object.defineProperty(process, "stdin", originalStdin);
    vi.restoreAllMocks();
  });

  const run = async (input: unknown): Promise<void> => {
    Object.defineProperty(process, "stdin", {
      configurable: true,
      value: Readable.from([JSON.stringify(input)]),
    });
    await main();
  };

  it("forwards all worker input fields to the analyser in file mode", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((
      _code?: number,
    ) => undefined) as never);

    await run({
      srcDir: "/repo",
      cacheFile: "/cache/graph.json",
      ignorePatterns: ["dist"],
      analysisPaths: ["packages/a"],
      monorepo: true,
    });

    expect(vi.mocked(analyzeProject)).toHaveBeenCalledWith("/repo", {
      cacheFile: "/cache/graph.json",
      ignorePatterns: ["dist"],
      analysisPaths: ["packages/a"],
      monorepo: true,
      graphOutput: "file",
      outFile: "/cache/graph.json",
    });
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("omits optional fields and uses sqlite output when a db is given", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((
      _code?: number,
    ) => undefined) as never);

    await run({ srcDir: "/repo", sqlitePath: "/repo/.nexiq/cache.db" });

    expect(vi.mocked(analyzeProject)).toHaveBeenCalledWith("/repo", {
      sqlitePath: "/repo/.nexiq/cache.db",
      graphOutput: "sqlite",
    });
    expect(exit).toHaveBeenCalledWith(0);
  });
});
