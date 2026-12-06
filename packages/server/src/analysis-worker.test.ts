import { describe, it, expect } from "vitest";
import { resolveWorkerGraphOutput } from "./analysis-worker.js";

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
