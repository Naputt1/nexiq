import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Readable } from "node:stream";

vi.mock("@nexiq/analyser", () => ({ analyzeProject: vi.fn() }));

import { analyzeProject } from "@nexiq/analyser";
import { main, resolveWorkerGraphOutput } from "./analysis-worker.js";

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
