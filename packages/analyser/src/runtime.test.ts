import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import v8 from "node:v8";
import { readMemoryBudget } from "./memory.ts";
import { ensureAnalysisRuntime } from "./runtime.ts";

vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(),
}));

vi.mock("node:v8", () => ({
  default: {
    getHeapStatistics: vi.fn(),
  },
}));

vi.mock("./memory.ts", () => ({
  readMemoryBudget: vi.fn(),
}));

const BUDGET = {
  totalMB: 8192,
  totalWorkers: 4,
  parentHeapMB: 512,
  workerHeapMB: 1024,
  gcInterval: 0,
};

describe("ensureAnalysisRuntime", () => {
  const originalArgv = process.argv;
  const originalExecArgv = process.execArgv;
  const originalReexec = process.env.NEXIQ_REEXEC;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(readMemoryBudget).mockReturnValue({ ...BUDGET });
    vi.mocked(v8.getHeapStatistics).mockReturnValue({
      heap_size_limit: 512 * 1048576,
    } as ReturnType<typeof v8.getHeapStatistics>);
    vi.mocked(spawnSync).mockReset();
    process.execArgv = [];
    process.argv = ["/usr/bin/node", "/repo/packages/analyser/cli.js"];
    delete process.env.NEXIQ_REEXEC;
    exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    process.argv = originalArgv;
    process.execArgv = originalExecArgv;
    if (originalReexec === undefined) {
      delete process.env.NEXIQ_REEXEC;
    } else {
      process.env.NEXIQ_REEXEC = originalReexec;
    }
  });

  it("does nothing when NEXIQ_REEXEC is already set", () => {
    process.env.NEXIQ_REEXEC = "1";
    vi.mocked(v8.getHeapStatistics).mockReturnValue({
      heap_size_limit: 4096 * 1048576,
    } as ReturnType<typeof v8.getHeapStatistics>);

    ensureAnalysisRuntime();

    expect(spawnSync).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("does nothing when the heap limit fits the budget and --expose-gc is present", () => {
    process.execArgv = ["--expose-gc"];
    vi.mocked(v8.getHeapStatistics).mockReturnValue({
      heap_size_limit: 512 * 1048576,
    } as ReturnType<typeof v8.getHeapStatistics>);

    ensureAnalysisRuntime();

    expect(spawnSync).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("re-executes with the capped heap, --expose-gc and the reexec marker", () => {
    process.execArgv = [
      "--max-old-space-size=256",
      "--expose-gc",
      "--inspect=0",
    ];
    process.argv = ["/usr/bin/node", "/repo/packages/analyser/cli.js", "--x"];
    vi.mocked(v8.getHeapStatistics).mockReturnValue({
      heap_size_limit: 4096 * 1048576,
    } as ReturnType<typeof v8.getHeapStatistics>);
    vi.mocked(spawnSync).mockReturnValue({ status: 7 } as ReturnType<
      typeof spawnSync
    >);

    ensureAnalysisRuntime();

    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith(
      process.execPath,
      [
        "--max-old-space-size=512",
        "--expose-gc",
        "--inspect=0",
        "/repo/packages/analyser/cli.js",
        "--x",
      ],
      {
        stdio: "inherit",
        env: expect.objectContaining({ NEXIQ_REEXEC: "1" }),
      },
    );
    expect(exitSpy).toHaveBeenCalledWith(7);
  });
});
