import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ProjectManager,
  pruneCacheDbs,
  readAnalysisTimeoutMs,
  type ComponentHierarchyNode,
  type ProjectInfo,
} from "./projectManager.js";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import type { RouteScanContext, RouteScanner } from "@nexiq/extension-sdk";
import fs from "node:fs";
import path from "node:path";
import * as watcher from "@parcel/watcher";
import { analyzeProject, getWorkspacePatterns, discoverWorkspacePackages } from "@nexiq/analyser";
import "@nexiq/extension-sdk";
import type { JsonData } from "@nexiq/shared";
import { EventEmitter } from "node:events";
import { exec, fork } from "node:child_process";
import { promisify } from "node:util";

import Database from "better-sqlite3";

const { mockGit, execPromisifiedMock, tmpDirSync } = vi.hoisted(() => ({
  mockGit: {
    status: vi.fn(),
    log: vi.fn(),
    diff: vi.fn(),
    show: vi.fn(),
    revparse: vi.fn(),
    getRemotes: vi.fn(),
  },
  execPromisifiedMock: vi.fn<() => Promise<{ stdout: string; stderr: string }>>(),
  tmpDirSync: vi.fn(),
}));

vi.mock("node:fs");
vi.mock("@parcel/watcher");
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execMock = vi.fn(
    (
      _command: string,
      _options: unknown,
      callback?: (error: Error | null) => void,
    ) => {
      if (callback) queueMicrotask(() => callback(null));
    },
  );
  Object.defineProperty(execMock, Symbol.for("nodejs.util.promisify.custom"), {
    value: execPromisifiedMock,
  });
  return { ...actual, fork: vi.fn(), exec: execMock };
});
vi.mock("simple-git", () => ({ simpleGit: vi.fn(() => mockGit) }));
vi.mock("tmp", () => ({
  default: { dirSync: tmpDirSync },
}));
vi.mock("@nexiq/test-extension", () => ({
  default: { id: "test-ext" },
}));
vi.mock("@nexiq/fallback", () => ({
  default: { id: "fallback-ext" },
}));

const createMockStmt = () => ({
  all: vi.fn<(...args: never[]) => unknown[]>(() => []),
  get: vi.fn<(...args: never[]) => unknown>(() => undefined),
  run: vi.fn((..._args: never[]) => ({ changes: 0 })),
  prepare: vi.fn(() => createMockStmt()),
});

/** Standalone DB mock for workspace package/central DBs opened by path. */
const createStandaloneDb = () => {
  const prepare = vi.fn<(sql: string) => Database.Statement>(
    () => createMockStmt() as unknown as Database.Statement,
  );
  return {
    prepare,
    close: vi.fn(),
    exec: vi.fn(),
    pragma: vi.fn(),
  };
};

const mockDb = {
  prepare: vi.fn<(sql: string) => Database.Statement>(() => createMockStmt() as unknown as Database.Statement),
  close: vi.fn(),
  exec: vi.fn(),
  pragma: vi.fn(),
};

vi.mock("@nexiq/analyser", () => ({
  analyzeProject: vi.fn(),
  getWorkspacePatterns: vi.fn(() => []),
  discoverWorkspacePackages: vi.fn(async () => []),
  readMemoryBudget: vi.fn(() => ({
    totalMB: 8192,
    totalWorkers: 4,
    parentHeapMB: 512,
    workerHeapMB: 1024,
    gcInterval: 0,
  })),
}));

vi.mock("@nexiq/analyser/db/sqlite", () => ({
  SqliteDB: vi.fn().mockImplementation(function (this: any) {
    this.db = mockDb;
    this.getAllData = vi.fn().mockReturnValue({
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
    });
    this.close = () => mockDb.close();
  }),
}));

vi.mock("better-sqlite3", () => {
  return {
    default: vi.fn(function () {
      return mockDb;
    }),
  };
});

describe("ProjectManager", () => {
  let projectManager: ProjectManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.prepare.mockReset();
    vi.mocked(fs.readFileSync).mockReset();
    vi.mocked(fs.writeFileSync).mockReset();
    vi.mocked(fs.readdirSync).mockReset();
    vi.mocked(fs.unlinkSync).mockReset();
    vi.mocked(fs.mkdirSync).mockReset();
    vi.mocked(Database).mockImplementation(function () {
      return mockDb;
    } as unknown as typeof Database);
    const labelRows: { entity_id: string; label: string }[] = [];
    mockDb.prepare.mockImplementation((sql: string) => {
      const stmt = createMockStmt();
      if (sql.includes("INSERT OR IGNORE INTO labels")) {
        stmt.run = vi.fn((id: string, label: string) => {
          if (
            !labelRows.some(
              (row) => row.entity_id === id && row.label === label,
            )
          ) {
            labelRows.push({ entity_id: id, label });
          }
          return { changes: 1 };
        }) as unknown as typeof stmt.run;
      } else if (sql.startsWith("DELETE FROM labels")) {
        stmt.run = vi.fn((id: string, label: string) => {
          const index = labelRows.findIndex(
            (row) => row.entity_id === id && row.label === label,
          );
          if (index >= 0) labelRows.splice(index, 1);
          return { changes: index >= 0 ? 1 : 0 };
        }) as unknown as typeof stmt.run;
      } else if (sql.includes("SELECT entity_id, label FROM labels")) {
        stmt.all = vi.fn(() => labelRows.map((row) => ({ ...row })));
      }
      return stmt as unknown as Database.Statement;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    projectManager = new ProjectManager();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const graph = {
      src: "/test/project",
      files: {},
      edges: [],
    } as unknown as JsonData;
    vi.mocked(analyzeProject).mockResolvedValue(graph);
  });

  it("should open a project and return project info", async () => {
    const projectPath = "/test/project";
    const info = await projectManager.openProject(projectPath);

    expect(info.projectPath).toBe(projectPath);
    expect(fs.mkdirSync).toHaveBeenCalledWith(
      expect.stringContaining(".nexiq/cache"),
      { recursive: true },
    );
    expect(analyzeProject).toHaveBeenCalledWith(
      projectPath,
      expect.objectContaining({
        cacheFile: undefined,
        sqlitePath: expect.any(String),
      }),
    );
    expect(watcher.subscribe).toHaveBeenCalled();
  });

  it("should fork the analysis worker with a capped heap and --expose-gc", async () => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    };
    child.stdin = { write: vi.fn(), end: vi.fn() };
    const stderr = new EventEmitter() as EventEmitter & {
      setEncoding: ReturnType<typeof vi.fn>;
    };
    stderr.setEncoding = vi.fn();
    child.stderr = stderr;
    vi.mocked(fork).mockImplementation((() => {
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    }) as unknown as typeof fork);

    // The worker's success now requires fresh output: this run must have
    // written the sqlite database it was asked for.
    vi.mocked(fs.statSync).mockReturnValue({
      mtimeMs: Date.now() + 60_000,
    } as unknown as fs.Stats);

    vi.stubEnv("VITEST", "");
    try {
      await projectManager.openProject("/test/fork-project");
    } finally {
      vi.unstubAllEnvs();
    }

    expect(fork).toHaveBeenCalledTimes(1);
    const [modulePath, forkArgs, forkOptions] = vi.mocked(fork).mock
      .calls[0]!;
    expect(String(modulePath)).toContain("analysis-worker");
    expect(forkArgs).toEqual([]);
    expect(forkOptions).toMatchObject({
      execArgv: ["--max-old-space-size=512", "--expose-gc"],
    });

    // graphOutput wiring: the parent never sets graphOutput itself (that
    // would leak into the VITEST direct-call path, which must keep the
    // "memory" contract). The worker derives it from sqlitePath/cacheFile,
    // which the stdin payload carries.
    const writeInput = child.stdin.write.mock.calls[0]?.[0] as string;
    expect(writeInput).toBeDefined();
    const workerInput = JSON.parse(writeInput) as {
      srcDir: string;
      sqlitePath?: string;
      graphOutput?: string;
    };
    expect(workerInput.srcDir).toBe("/test/fork-project");
    expect(workerInput.sqlitePath).toBeTruthy();
    expect(workerInput.graphOutput).toBeUndefined();
  });

  describe("runAnalysisWorker output freshness (issue #111)", () => {
    type WorkerOptions = { cacheFile?: string; sqlitePath?: string };
    type WorkerHost = {
      runAnalysisWorker(srcDir: string, options: WorkerOptions): Promise<JsonData>;
    };

    const runWorker = (srcDir: string, options: WorkerOptions) =>
      (projectManager as unknown as WorkerHost).runAnalysisWorker(
        srcDir,
        options,
      );

    /** Mock `fork` so the fake worker exits with `code` on the next tick. */
    function mockWorkerExit(code: number) {
      const child = new EventEmitter() as EventEmitter & {
        stdin: {
          write: ReturnType<typeof vi.fn>;
          end: ReturnType<typeof vi.fn>;
        };
        stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
      };
      child.stdin = { write: vi.fn(), end: vi.fn() };
      const stderr = new EventEmitter() as EventEmitter & {
        setEncoding: ReturnType<typeof vi.fn>;
      };
      stderr.setEncoding = vi.fn();
      child.stderr = stderr;
      vi.mocked(fork).mockImplementation((() => {
        queueMicrotask(() => child.emit("exit", code));
        return child;
      }) as unknown as typeof fork);
    }

    function mockMtime(mtimeMs: number) {
      vi.mocked(fs.statSync).mockReturnValue({
        mtimeMs,
      } as unknown as fs.Stats);
    }

    const graphJson = JSON.stringify({
      src: "/test/noop-fresh-cache",
      files: {},
      edges: [],
      resolve: [],
    });

    it("accepts exit 0 when this run wrote a fresh cache file", async () => {
      mockWorkerExit(0);
      mockMtime(Date.now() + 60_000);
      vi.mocked(fs.readFileSync).mockReturnValue(graphJson);

      const graph = await runWorker("/test/noop-fresh-cache", {
        cacheFile: "/test/cache/noop.json",
      });

      expect(graph.src).toBe("/test/noop-fresh-cache");
    });

    it("accepts exit 0 when this run wrote a fresh sqlite database", async () => {
      mockWorkerExit(0);
      mockMtime(Date.now() + 60_000);

      const graph = await runWorker("/test/noop-fresh-sqlite", {
        sqlitePath: "/test/cache/noop.sqlite",
      });

      expect(graph).toEqual({});
    });

    it("fails when exit 0 produced no cache file", async () => {
      mockWorkerExit(0);
      vi.mocked(fs.statSync).mockImplementation(() => {
        throw new Error("ENOENT");
      });

      const error = await runWorker("/test/noop-missing-cache", {
        cacheFile: "/test/cache/missing.json",
      }).then(
        () => undefined,
        (e: unknown) => e as Error,
      );

      expect(error).toBeInstanceOf(Error);
      // The message must name both the analysed path and the output the
      // worker was supposed to write.
      expect(error?.message).toContain("/test/noop-missing-cache");
      expect(error?.message).toContain("/test/cache/missing.json");
    });

    it("fails when exit 0 left a stale cache file", async () => {
      mockWorkerExit(0);
      mockMtime(Date.now() - 60_000);

      await expect(
        runWorker("/test/noop-stale-cache", {
          cacheFile: "/test/cache/stale.json",
        }),
      ).rejects.toThrow("/test/noop-stale-cache");
    });

    it("fails when a fresh cache file cannot be read", async () => {
      mockWorkerExit(0);
      mockMtime(Date.now() + 60_000);
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error("EIO");
      });

      await expect(
        runWorker("/test/noop-unreadable-cache", {
          cacheFile: "/test/cache/unreadable.json",
        }),
      ).rejects.toThrow("/test/noop-unreadable-cache");
    });

    it("fails when a fresh cache file is not valid JSON", async () => {
      mockWorkerExit(0);
      mockMtime(Date.now() + 60_000);
      vi.mocked(fs.readFileSync).mockReturnValue("{not json");

      await expect(
        runWorker("/test/noop-invalid-cache", {
          cacheFile: "/test/cache/invalid.json",
        }),
      ).rejects.toThrow("/test/noop-invalid-cache");
    });

    it("fails when exit 0 produced no sqlite database", async () => {
      mockWorkerExit(0);
      vi.mocked(fs.statSync).mockImplementation(() => {
        throw new Error("ENOENT");
      });

      await expect(
        runWorker("/test/noop-missing-sqlite", {
          sqlitePath: "/test/cache/missing.sqlite",
        }),
      ).rejects.toThrow("/test/noop-missing-sqlite");
    });

    it("fails when exit 0 left a stale sqlite database", async () => {
      mockWorkerExit(0);
      mockMtime(Date.now() - 60_000);

      await expect(
        runWorker("/test/noop-stale-sqlite", {
          sqlitePath: "/test/cache/stale.sqlite",
        }),
      ).rejects.toThrow("/test/noop-stale-sqlite");
    });

    it("prefers sqlite output when both outputs were requested", async () => {
      // The worker derives its output mode from sqlitePath first, so it never
      // writes cacheFile in "sqlite" mode; the check must not require it.
      mockWorkerExit(0);
      mockMtime(Date.now() + 60_000);
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error("cache file must not be read in sqlite mode");
      });

      const graph = await runWorker("/test/noop-both", {
        cacheFile: "/test/cache/both.json",
        sqlitePath: "/test/cache/both.sqlite",
      });

      expect(graph).toEqual({});
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });

    it("propagates a non-zero worker exit", async () => {
      mockWorkerExit(1);

      await expect(
        runWorker("/test/noop-crash", { sqlitePath: "/test/cache/crash.sqlite" }),
      ).rejects.toThrow("Worker exited with code 1");
    });

    it("keeps the memory-mode contract for a direct call with no output", async () => {
      mockWorkerExit(0);

      const graph = await runWorker("/test/noop-memory", {});

      expect(graph).toEqual({});
    });
  });

  describe("readAnalysisTimeoutMs (NEXIQ_ANALYSIS_TIMEOUT_S)", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("defaults to 600s when unset", () => {
      const previous = process.env.NEXIQ_ANALYSIS_TIMEOUT_S;
      delete process.env.NEXIQ_ANALYSIS_TIMEOUT_S;
      try {
        expect(readAnalysisTimeoutMs()).toBe(600_000);
      } finally {
        if (previous === undefined) {
          delete process.env.NEXIQ_ANALYSIS_TIMEOUT_S;
        } else {
          process.env.NEXIQ_ANALYSIS_TIMEOUT_S = previous;
        }
      }
    });

    it("defaults to 600s when empty", () => {
      vi.stubEnv("NEXIQ_ANALYSIS_TIMEOUT_S", "");
      expect(readAnalysisTimeoutMs()).toBe(600_000);
    });

    it("reads positive whole seconds", () => {
      vi.stubEnv("NEXIQ_ANALYSIS_TIMEOUT_S", "900");
      expect(readAnalysisTimeoutMs()).toBe(900_000);
    });

    it("treats 0 as disabled", () => {
      vi.stubEnv("NEXIQ_ANALYSIS_TIMEOUT_S", "0");
      expect(readAnalysisTimeoutMs()).toBe(0);
    });

    it.each(["abc", "-1", "1.5", "Infinity", "NaN"])(
      "falls back to 600s for %s",
      (value) => {
        vi.stubEnv("NEXIQ_ANALYSIS_TIMEOUT_S", value);
        expect(readAnalysisTimeoutMs()).toBe(600_000);
      },
    );
  });

  describe("analysis worker timeout diagnostics (issue #156)", () => {
    type WorkerHost = {
      runAnalysisWorker(
        srcDir: string,
        options: { cacheFile?: string; sqlitePath?: string },
      ): Promise<JsonData>;
    };

    const runWorker = (
      srcDir: string,
      options: { cacheFile?: string; sqlitePath?: string },
    ) =>
      (projectManager as unknown as WorkerHost).runAnalysisWorker(
        srcDir,
        options,
      );

    /** A fake worker that never exits on its own, as a hung merge would. */
    function mockHangingWorker() {
      const child = new EventEmitter() as EventEmitter & {
        stdin: {
          write: ReturnType<typeof vi.fn>;
          end: ReturnType<typeof vi.fn>;
        };
        stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdin = { write: vi.fn(), end: vi.fn() };
      const stderr = new EventEmitter() as EventEmitter & {
        setEncoding: ReturnType<typeof vi.fn>;
      };
      stderr.setEncoding = vi.fn();
      child.stderr = stderr;
      child.kill = vi.fn();
      vi.mocked(fork).mockImplementation((() => child) as unknown as typeof fork);
      return child;
    }

    const timeoutRejection = (promise: Promise<JsonData>) =>
      promise.then(
        () => undefined,
        (e: unknown) => e as Error,
      );

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it("rejects with elapsed time, limit, root and the stderr tail", async () => {
      vi.useFakeTimers();
      vi.stubEnv("NEXIQ_ANALYSIS_TIMEOUT_S", "1");
      const child = mockHangingWorker();

      const rejection = timeoutRejection(
        runWorker("/test/timeout-root", {
          sqlitePath: "/test/cache/timeout.sqlite",
        }),
      );
      child.stderr.emit("data", "workspace merge: merging package graphs…");
      await vi.advanceTimersByTimeAsync(1000);
      const error = await rejection;

      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toContain("Analysis timed out after 1.0s");
      expect(error?.message).toContain("(limit 1s)");
      expect(error?.message).toContain("/test/timeout-root");
      expect(error?.message).toContain(
        "workspace merge: merging package graphs…",
      );
    });

    it("says so when the worker printed no stderr", async () => {
      vi.useFakeTimers();
      vi.stubEnv("NEXIQ_ANALYSIS_TIMEOUT_S", "1");
      mockHangingWorker();

      const rejection = timeoutRejection(
        runWorker("/test/timeout-silent", {
          sqlitePath: "/test/cache/timeout-silent.sqlite",
        }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      const error = await rejection;

      expect(error?.message).toContain("(no stderr output)");
    });

    it("keeps waiting when the timeout is 0", async () => {
      vi.useFakeTimers();
      vi.stubEnv("NEXIQ_ANALYSIS_TIMEOUT_S", "0");
      const child = mockHangingWorker();
      vi.mocked(fs.statSync).mockReturnValue({
        mtimeMs: Date.now() + 60_000,
      } as unknown as fs.Stats);

      const promise = runWorker("/test/no-timeout", {
        sqlitePath: "/test/cache/no-timeout.sqlite",
      });
      let settled = false;
      void promise
        .finally(() => {
          settled = true;
        })
        .catch(() => {});
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(settled).toBe(false);

      child.emit("exit", 0);
      await expect(promise).resolves.toEqual({});
    });
  });

  it("should not write a JSON graph cache by default", async () => {
    const projectPath = "/test/project-prod";
    await projectManager.openProject(projectPath);

    // Should still call analyzeProject
    expect(analyzeProject).toHaveBeenCalled();

    const writeCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const jsonWriteCall = writeCalls.find(
      (call) => typeof call[0] === "string" && call[0].endsWith(".json"),
    );
    expect(jsonWriteCall).toBeUndefined();
  });

  it("should write a JSON graph cache only when NEXIQ_GRAPH_CACHE=1", async () => {
    vi.stubEnv("NEXIQ_GRAPH_CACHE", "1");
    vi.stubEnv("MODE", "development");
    try {
      const projectPath = "/test/project-dev";
      await projectManager.openProject(projectPath);

      expect(analyzeProject).toHaveBeenCalledWith(
        projectPath,
        expect.objectContaining({ cacheFile: expect.any(String) }),
      );
      const writeCalls = vi.mocked(fs.writeFileSync).mock.calls;
      const jsonWriteCall = writeCalls.find(
        (call) => typeof call[0] === "string" && call[0].endsWith(".json"),
      );
      expect(jsonWriteCall).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("should handle subprojects correctly", async () => {
    const projectPath = "/test/project";
    const subProject = "packages/app";
    const info = await projectManager.openProject(projectPath, subProject);

    expect(info.subProject).toBe(subProject);
    const expectedAnalysisPath = path.resolve(projectPath, subProject);
    expect(analyzeProject).toHaveBeenCalledWith(
      expectedAnalysisPath,
      expect.objectContaining({
        cacheFile: undefined,
        sqlitePath: expect.any(String),
      }),
    );
  });

  it("should handle subprojects starting with a slash correctly", async () => {
    const projectPath = "/test/project";
    const subProject = "/src";
    const info = await projectManager.openProject(projectPath, subProject);

    expect(info.subProject).toBe(subProject);
    const expectedAnalysisPath = path.join(projectPath, "src");
    expect(analyzeProject).toHaveBeenCalledWith(
      expectedAnalysisPath,
      expect.objectContaining({
        cacheFile: undefined,
        sqlitePath: expect.any(String),
      }),
    );
  });

  function mockWorkspacePackages(projectPath: string) {
    mockDb.prepare.mockImplementation((sql: string) => {
      const stmt = createMockStmt();
      if (sql.includes("sqlite_master")) {
        stmt.get.mockReturnValue({ name: "workspace_packages" });
      } else if (sql.includes("FROM workspace_packages")) {
        stmt.all.mockReturnValue([
          { path: path.join(projectPath, "packages/app") },
        ]);
      }
      return stmt as unknown as Database.Statement;
    });
  }

  it("ignores a subProject that is not a declared workspace package", async () => {
    const projectPath = "/test/project";
    mockWorkspacePackages(projectPath);

    await projectManager.openProject(projectPath);
    const info = await projectManager.openProject(projectPath, "test");

    expect(info.subProject).toBeUndefined();
    const analyzed = vi
      .mocked(analyzeProject)
      .mock.calls.map((call) => call[0]);
    expect(analyzed).not.toContain(path.join(projectPath, "test"));
  });

  it("keeps a subProject that is a declared workspace package", async () => {
    const projectPath = "/test/project";
    mockWorkspacePackages(projectPath);

    await projectManager.openProject(projectPath);
    const info = await projectManager.openProject(projectPath, "packages/app");

    expect(info.subProject).toBe("packages/app");
    expect(analyzeProject).toHaveBeenCalledWith(
      path.join(projectPath, "packages/app"),
      expect.objectContaining({ cacheFile: undefined }),
    );
  });

  it("should handle subProjects (plural) starting with a slash correctly", async () => {
    const projectPath = "/test/project";
    const subProjects = ["/packages/a", "packages/b"];
    await projectManager.openProject(projectPath, undefined, subProjects);

    expect(analyzeProject).toHaveBeenCalledWith(
      projectPath,
      expect.objectContaining({
        analysisPaths: [
          path.join(projectPath, "packages/a"),
          path.join(projectPath, "packages/b"),
        ],
        monorepo: true,
      }),
    );
  });

  it("should return cached project if already open", async () => {
    const projectPath = "/test/project";
    const info1 = await projectManager.openProject(projectPath);
    vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) => {
      if ((p as string).includes(info1.sqlitePath)) return true;
      return false;
    });
    const info2 = await projectManager.openProject(projectPath);

    expect(info1).toBe(info2);
    expect(analyzeProject).toHaveBeenCalledTimes(1);
  });

  it("should load config and extensions if present", async () => {
    const projectPath = "/test/project";
    const configPath = path.join(projectPath, "nexiq.config.json");

    vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) => {
      if (p === configPath) return true;
      // Do not return true for extension file path so we use module import
      return false;
    });
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        ignorePatterns: ["*.test.ts"],
        extensions: ["@nexiq/test-extension"],
      }),
    );

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await projectManager.openProject(projectPath);

    expect(analyzeProject).toHaveBeenCalledWith(
      projectPath,
      expect.objectContaining({
        cacheFile: undefined,
        sqlitePath: expect.any(String),
        ignorePatterns: ["*.test.ts"],
      }),
    );
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("Loaded extension: test-ext"),
    );
    consoleSpy.mockRestore();
  });

  it("should handle extension load failures", async () => {
    const projectPath = "/test/project";
    const configPath = path.join(projectPath, "nexiq.config.json");

    vi.mocked(fs.existsSync).mockImplementation(
      (p: string | fs.PathLike) => p === configPath,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        extensions: ["@nexiq/fail"],
      }),
    );

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await projectManager.openProject(projectPath);
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to load extension"),
    );
  });

  it("should handle extension fallback import", async () => {
    const projectPath = "/test/project";
    const configPath = path.join(projectPath, "nexiq.config.json");

    vi.mocked(fs.existsSync).mockImplementation(
      (p: string | fs.PathLike) => p === configPath,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        extensions: ["@nexiq/fallback"],
      }),
    );

    await projectManager.openProject(projectPath);
    // Should hit line 94
  });

  it("should load an extension from the project's node_modules", async () => {
    const fsActual =
      await vi.importActual<typeof import("node:fs")>("node:fs");
    const osActual = await vi.importActual<typeof import("node:os")>("node:os");
    const tmpDir = fsActual.mkdtempSync(
      path.join(osActual.tmpdir(), "nexiq-ext-"),
    );
    const extDir = path.join(
      tmpDir,
      "node_modules",
      "@nexiq",
      "local-ext",
    );
    fsActual.mkdirSync(extDir, { recursive: true });
    fsActual.writeFileSync(
      path.join(tmpDir, "nexiq.config.json"),
      JSON.stringify({ extensions: ["@nexiq/local-ext"] }),
    );
    fsActual.writeFileSync(
      path.join(extDir, "package.json"),
      JSON.stringify({
        name: "@nexiq/local-ext",
        version: "0.0.0",
        type: "module",
        main: "index.js",
      }),
    );
    fsActual.writeFileSync(
      path.join(extDir, "index.js"),
      'export default { id: "local-ext" };\n',
    );

    // Delegate to the real fs so the fixture files are actually read.
    vi.mocked(fs.existsSync).mockImplementation(
      (p: string | fs.PathLike) => fsActual.existsSync(p),
    );
    vi.mocked(fs.readFileSync).mockImplementation(
      ((p: fs.PathOrFileDescriptor, options?: never) =>
        fsActual.readFileSync(p, options)) as typeof fs.readFileSync,
    );

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await projectManager.openProject(tmpDir);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining("Loaded extension: local-ext"),
      );
    } finally {
      consoleSpy.mockRestore();
      fsActual.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should resolve the extension entry via exports", async () => {
    const fsActual =
      await vi.importActual<typeof import("node:fs")>("node:fs");
    const osActual = await vi.importActual<typeof import("node:os")>("node:os");
    const tmpDir = fsActual.mkdtempSync(
      path.join(osActual.tmpdir(), "nexiq-ext-"),
    );
    const extDir = path.join(tmpDir, "node_modules", "@nexiq", "exports-ext");
    fsActual.mkdirSync(extDir, { recursive: true });
    fsActual.writeFileSync(
      path.join(tmpDir, "nexiq.config.json"),
      JSON.stringify({ extensions: ["@nexiq/exports-ext"] }),
    );
    fsActual.writeFileSync(
      path.join(extDir, "package.json"),
      JSON.stringify({
        name: "@nexiq/exports-ext",
        version: "0.0.0",
        type: "module",
        exports: { ".": { import: "./esm.js" } },
      }),
    );
    fsActual.writeFileSync(
      path.join(extDir, "esm.js"),
      'export default { id: "exports-ext" };\n',
    );

    vi.mocked(fs.existsSync).mockImplementation(
      (p: string | fs.PathLike) => fsActual.existsSync(p),
    );
    vi.mocked(fs.readFileSync).mockImplementation(
      ((p: fs.PathOrFileDescriptor, options?: never) =>
        fsActual.readFileSync(p, options)) as typeof fs.readFileSync,
    );

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await projectManager.openProject(tmpDir);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining("Loaded extension: exports-ext"),
      );
    } finally {
      consoleSpy.mockRestore();
      fsActual.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should close all projects and unsubscribe from watchers", async () => {
    const mockSubscription = { unsubscribe: vi.fn() };
    vi.mocked(watcher.subscribe).mockResolvedValue(
      mockSubscription as unknown as watcher.AsyncSubscription,
    );

    await projectManager.openProject("/p1");
    await projectManager.openProject("/p2");

    await projectManager.closeAll();

    expect(mockSubscription.unsubscribe).toHaveBeenCalledTimes(2);
    expect(mockDb.close).toHaveBeenCalledTimes(2);
    expect(projectManager.getProject("/p1")).toBeUndefined();
  });

  it("should re-analyze when watcher detects changes", async () => {
    vi.useFakeTimers();
    try {
      let watcherCallback: (
        err: Error | null,
        events: watcher.Event[],
      ) => void;
      vi.mocked(watcher.subscribe).mockImplementation(
        (
          _path: string,
          cb: (err: Error | null, events: watcher.Event[]) => void,
        ) => {
          watcherCallback = cb;
          return Promise.resolve({
            unsubscribe: vi.fn(),
          } as unknown as watcher.AsyncSubscription);
        },
      );

      await projectManager.openProject("/test/project");

      // Trigger change
      const events = [
        { path: "/test/project/src/NewComp.tsx", type: "update" as const },
      ];
      await watcherCallback!(null, events);
      await vi.advanceTimersByTimeAsync(250);

      expect(analyzeProject).toHaveBeenCalledTimes(2);
      expect(mockDb.close).toHaveBeenCalled();
    } finally {
      await projectManager.closeAll();
      vi.useRealTimers();
    }
  });

  it("should handle watcher errors", async () => {
    let watcherCallback: (err: Error | null, events: watcher.Event[]) => void;
    vi.mocked(watcher.subscribe).mockImplementation(
      (
        _path: string,
        cb: (err: Error | null, events: watcher.Event[]) => void,
      ) => {
        watcherCallback = cb;
        return Promise.resolve({
          unsubscribe: vi.fn(),
        } as unknown as watcher.AsyncSubscription);
      },
    );

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await projectManager.openProject("/test/project");

    await watcherCallback!(new Error("Watcher failed"), []);
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("Watcher error"),
      expect.any(Error),
    );
  });

  describe("watcher hardening and freshness", () => {
    const projectPath = "/test/project";
    const graph = {
      src: projectPath,
      files: {},
      edges: [],
    } as unknown as JsonData;

    interface WatcherHarness {
      callback?: (err: Error | null, events: watcher.Event[]) => void;
      subscriptions: { unsubscribe: ReturnType<typeof vi.fn> }[];
    }

    const captureWatcher = (): WatcherHarness => {
      const harness: WatcherHarness = { subscriptions: [] };
      vi.mocked(watcher.subscribe).mockImplementation(
        (
          _path: string,
          cb: (err: Error | null, events: watcher.Event[]) => void,
        ) => {
          harness.callback = cb;
          const subscription = { unsubscribe: vi.fn() };
          harness.subscriptions.push(subscription);
          return Promise.resolve(
            subscription as unknown as watcher.AsyncSubscription,
          );
        },
      );
      return harness;
    };

    const event = (p: string): watcher.Event[] => [{ path: p, type: "update" }];

    const deferredGraph = () => {
      let resolve!: (value: JsonData) => void;
      const promise = new Promise<JsonData>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    it("reports no freshness before the project is open", async () => {
      const info = await projectManager.getWorkspaceInfo(projectPath);
      expect(info.lastRunAt).toBeNull();
      expect(info.stale).toBe(false);
    });

    it("keeps freshness when a workspace database is found", async () => {
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) =>
          String(p).endsWith("workspace.sqlite"),
      );
      const workspace = await projectManager.getWorkspaceInfo(projectPath);
      expect(workspace).toMatchObject({
        isMonorepo: false,
        packages: [],
        lastRunAt: null,
        stale: false,
      });

      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p).endsWith("central.sqlite"),
      );
      const central = await projectManager.getWorkspaceInfo(projectPath);
      expect(central).toMatchObject({
        isMonorepo: false,
        packages: [],
        lastRunAt: null,
        stale: false,
      });
    });

    it("finds freshness for a multi-package project record", async () => {
      captureWatcher();
      // A non-matching record first exercises the scan's skip branch.
      await projectManager.openProject("/other");
      await projectManager.openProject(projectPath, undefined, []);

      const root = await projectManager.getWorkspaceInfo(projectPath);
      expect(root.stale).toBe(false);
      expect(typeof root.lastRunAt).toBe("string");

      const missingSub = await projectManager.getWorkspaceInfo(
        projectPath,
        "missing",
      );
      expect(missingSub.lastRunAt).toBeNull();
      expect(missingSub.stale).toBe(false);

      await projectManager.closeAll();

      captureWatcher();
      await projectManager.openProject(projectPath, "pkg-a", ["pkg-a"]);
      const pkg = await projectManager.getWorkspaceInfo(
        projectPath,
        "pkg-a",
      );
      expect(pkg.stale).toBe(false);
      expect(typeof pkg.lastRunAt).toBe("string");

      const missingRoot = await projectManager.getWorkspaceInfo(projectPath);
      expect(missingRoot.lastRunAt).toBeNull();
      expect(missingRoot.stale).toBe(false);
    });

    it("coalesces events and runs once, trailing the last one", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);
        expect(analyzeProject).toHaveBeenCalledTimes(1);

        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        await vi.advanceTimersByTimeAsync(100);
        harness.callback!(null, event(`${projectPath}/src/B.ts`));

        await vi.advanceTimersByTimeAsync(249);
        expect(analyzeProject).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(analyzeProject).toHaveBeenCalledTimes(2);

        const info = projectManager.getProject(projectPath)!;
        expect(info.dirtyAt).toBeUndefined();
        expect(info.lastRunAt).toBeDefined();
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("tracks dirty files from events and clears them on a clean run", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);
        expect(projectManager.getDirtyFiles(projectPath)).toEqual([]);

        harness.callback!(null, [
          ...event(`${projectPath}/src/A.tsx`),
          ...event(`${projectPath}/README.md`),
        ]);
        expect(projectManager.getDirtyFiles(projectPath)).toEqual([
          `${projectPath}/src/A.tsx`,
        ]);

        await vi.advanceTimersByTimeAsync(250);
        expect(projectManager.getDirtyFiles(projectPath)).toEqual([]);
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("reports undefined dirty files before the project is open", async () => {
      expect(projectManager.getDirtyFiles("/never-opened")).toBeUndefined();
    });

    it("runs immediately when NEXIQ_WATCHER_DEBOUNCE_MS is 0", async () => {
      vi.stubEnv("NEXIQ_WATCHER_DEBOUNCE_MS", "0");
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);
        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        expect(analyzeProject).toHaveBeenCalledTimes(2);
      } finally {
        await projectManager.closeAll();
        vi.unstubAllEnvs();
      }
    });

    it.each(["", "nonsense", "-1"])(
      "falls back to the default debounce for %s",
      async (value) => {
        vi.useFakeTimers();
        vi.stubEnv("NEXIQ_WATCHER_DEBOUNCE_MS", value);
        try {
          const harness = captureWatcher();
          await projectManager.openProject(projectPath);

          harness.callback!(null, event(`${projectPath}/src/A.tsx`));
          await vi.advanceTimersByTimeAsync(249);
          expect(analyzeProject).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          expect(analyzeProject).toHaveBeenCalledTimes(2);
        } finally {
          await projectManager.closeAll();
          vi.unstubAllEnvs();
          vi.useRealTimers();
        }
      },
    );

    it("ignores events that are not source files", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        harness.callback!(null, event(`${projectPath}/README.md`));
        await vi.advanceTimersByTimeAsync(1000);

        expect(analyzeProject).toHaveBeenCalledTimes(1);
        const info = await projectManager.getWorkspaceInfo(projectPath);
        expect(info.stale).toBe(false);
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("runs one rerun when changes arrive during an in-flight analysis", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        const firstRerun = deferredGraph();
        vi.mocked(analyzeProject).mockReturnValueOnce(firstRerun.promise);

        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        await vi.advanceTimersByTimeAsync(250);
        expect(analyzeProject).toHaveBeenCalledTimes(2);

        const info = projectManager.getProject(projectPath)!;
        expect(info.watchAnalysisInFlight).toBe(true);

        // Two separate events while the run is in flight must collapse into
        // exactly one queued rerun.
        harness.callback!(null, event(`${projectPath}/src/B.ts`));
        harness.callback!(null, event(`${projectPath}/src/C.ts`));
        expect(info.watchRerunPending).toBe(true);

        firstRerun.resolve(graph);
        await vi.advanceTimersByTimeAsync(0);
        expect(analyzeProject).toHaveBeenCalledTimes(2);
        expect(info.watchAnalysisInFlight).toBe(false);

        await vi.advanceTimersByTimeAsync(250);
        expect(analyzeProject).toHaveBeenCalledTimes(3);
        expect(info.watchRerunPending).toBe(false);
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("reports stale from an event until the rerun succeeds", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        const initial = await projectManager.getWorkspaceInfo(projectPath);
        expect(initial.stale).toBe(false);
        expect(typeof initial.lastRunAt).toBe("string");

        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        const dirty = await projectManager.getWorkspaceInfo(projectPath);
        expect(dirty.stale).toBe(true);
        expect(dirty.lastRunAt).toBe(initial.lastRunAt);

        await vi.advanceTimersByTimeAsync(250);
        const fresh = await projectManager.getWorkspaceInfo(projectPath);
        expect(fresh.stale).toBe(false);
        expect(fresh.lastRunAt).not.toBe(initial.lastRunAt);

        projectManager.getProject(projectPath)!.lastRunAt = undefined;
        const unknown = await projectManager.getWorkspaceInfo(projectPath);
        expect(unknown.lastRunAt).toBeNull();
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("stays stale after a failed rerun and recovers on the next event", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        vi.mocked(analyzeProject).mockRejectedValueOnce(
          new Error("analysis failed"),
        );
        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        await vi.advanceTimersByTimeAsync(250);

        expect(
          (await projectManager.getWorkspaceInfo(projectPath)).stale,
        ).toBe(true);

        harness.callback!(null, event(`${projectPath}/src/B.ts`));
        await vi.advanceTimersByTimeAsync(250);

        expect(
          (await projectManager.getWorkspaceInfo(projectPath)).stale,
        ).toBe(false);
        expect(analyzeProject).toHaveBeenCalledTimes(3);
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("waitForWatcherIdle resolves idle immediately when clean", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);
        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        await vi.advanceTimersByTimeAsync(250);
        await expect(
          projectManager.waitForWatcherIdle(projectPath),
        ).resolves.toEqual({ idle: true });
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("waitForWatcherIdle waits out the debounce and rerun", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        const waiting = projectManager.waitForWatcherIdle(
          projectPath,
          undefined,
          5000,
        );
        await vi.advanceTimersByTimeAsync(250);
        await expect(waiting).resolves.toEqual({ idle: true });
        expect(analyzeProject).toHaveBeenCalledTimes(2);
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("waitForWatcherIdle times out non-idle while analysis is in flight", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        const pending = deferredGraph();
        vi.mocked(analyzeProject).mockReturnValueOnce(pending.promise);
        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        await vi.advanceTimersByTimeAsync(250);
        expect(
          projectManager.getProject(projectPath)!.watchAnalysisInFlight,
        ).toBe(true);

        const waiting = projectManager.waitForWatcherIdle(
          projectPath,
          undefined,
          1000,
        );
        await vi.advanceTimersByTimeAsync(1000);
        const outcome = await waiting;
        expect(outcome.idle).toBe(false);
        expect(typeof outcome.dirtyAt).toBe("number");

        pending.resolve(graph);
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("waitForWatcherIdle with a zero timeout reports dirty without waiting", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);
        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        const outcome = await projectManager.waitForWatcherIdle(
          projectPath,
          undefined,
          0,
        );
        expect(outcome.idle).toBe(false);
        expect(typeof outcome.dirtyAt).toBe("number");
      } finally {
        await projectManager.closeAll();
        vi.useRealTimers();
      }
    });

    it("clears a pending debounce timer when the project closes", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        expect(
          projectManager.getProject(projectPath)!.watchTimer,
        ).toBeDefined();

        await projectManager.closeAll();
        await vi.advanceTimersByTimeAsync(1000);
        // A late callback from the (mocked) subscription must not re-arm work.
        harness.callback!(null, event(`${projectPath}/src/B.ts`));
        await vi.advanceTimersByTimeAsync(1000);

        expect(analyzeProject).toHaveBeenCalledTimes(1);
        expect(harness.subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not apply a rerun that completes after close", async () => {
      vi.useFakeTimers();
      try {
        const harness = captureWatcher();
        await projectManager.openProject(projectPath);

        const inFlight = deferredGraph();
        vi.mocked(analyzeProject).mockReturnValueOnce(inFlight.promise);
        harness.callback!(null, event(`${projectPath}/src/A.tsx`));
        await vi.advanceTimersByTimeAsync(250);
        expect(analyzeProject).toHaveBeenCalledTimes(2);

        await projectManager.closeAll();
        const closeCallsAfterClose = mockDb.close.mock.calls.length;

        inFlight.resolve(graph);
        await vi.advanceTimersByTimeAsync(250);

        expect(mockDb.close).toHaveBeenCalledTimes(closeCallsAfterClose);
        expect(analyzeProject).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("unsubscribes the watcher when an unhealthy project is re-opened", async () => {
      const harness = captureWatcher();
      await projectManager.openProject(projectPath);
      const unhealthy = projectManager.getProject(projectPath)!;
      const closeCallsBefore = mockDb.close.mock.calls.length;
      expect(harness.subscriptions).toHaveLength(1);

      // The module-level fs mock returns false everywhere, so the health
      // check's `existsSync(project.sqlitePath)` fails → re-open path.
      await projectManager.openProject(projectPath);

      // The stale record was torn down, not silently replaced.
      expect(unhealthy.closed).toBe(true);
      expect(harness.subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);
      expect(mockDb.close).toHaveBeenCalledTimes(closeCallsBefore + 1);
      // And the re-open subscribed exactly one replacement watcher.
      expect(harness.subscriptions).toHaveLength(2);
    });
  });

  describe("getTaskContext", () => {
    const sidebar = {
      id: "txt:Sidebar",
      kind: "component",
      name: "Sidebar",
      packageName: "root",
      filePath: "/proj/src/Sidebar.tsx",
      line: 3,
      column: 1,
      isExported: true,
      exportNames: ["Sidebar"],
      matchTier: "exact" as const,
      score: 20,
    };
    const saveHandler = {
      id: "txt:handleSave",
      kind: "function",
      name: "handleSave",
      packageName: "root",
      filePath: "/proj/src/Sidebar.tsx",
      line: 9,
      column: 3,
      isExported: false,
      exportNames: [],
      matchTier: "substring" as const,
      score: 10,
    };

    function stubQueries(): void {
      vi.spyOn(projectManager, "searchEntities").mockResolvedValue({
        found: true,
        matches: [sidebar, saveHandler],
        searched: { packages: 1, entities: 2 },
      });
      vi.spyOn(projectManager, "findSymbol").mockImplementation(
        async () =>
          ({
            definitions: [],
            externalUsages: [{ file: "/proj/src/App.tsx" }],
          }) as never,
      );
      vi.spyOn(projectManager, "getRelations").mockResolvedValue({
        symbolId: "txt:Sidebar",
        symbolName: "Sidebar",
        totalOutgoing: 1,
        totalIncoming: 0,
        completeness: "verified",
        outgoing: [{ kind: "renders", toName: "Button" }],
        incoming: [],
      } as never);
      vi.spyOn(projectManager, "getComponentHierarchy").mockResolvedValue({
        component: "Sidebar",
        hierarchies: [
          { name: "Sidebar", kind: "component", children: [{ name: "Button" }] },
        ],
        renderedBy: [],
        completeness: "verified",
      } as never);
      vi.spyOn(projectManager, "getSymbolContent").mockImplementation(
        async (_p: string, q: string) =>
          ([
            {
              name: q,
              file: "/proj/src/Sidebar.tsx",
              content:
                "export function Sidebar() { return <button>Save</button>; }",
            },
          ]) as never,
      );
    }

    it("bundles the neighborhood in one call", async () => {
      stubQueries();
      const result = await projectManager.getTaskContext("/proj", {
        task: "fix the Sidebar save button",
      });

      expect(result.candidates).toHaveLength(2);
      const [first, second] = result.candidates;
      expect(first!.identity.name).toBe("Sidebar");
      expect(first!.usageCount).toBe(1);
      expect(first!.usageFiles).toContain("/proj/src/App.tsx");
      expect(first!.relationCount).toBe(1);
      expect(first!.relationKinds).toContain("renders");
      expect(first!.children).toEqual(["Button"]);
      expect(first!.source).toContain("Sidebar");
      expect(second!.identity.name).toBe("handleSave");
      expect(first!.score).toBeGreaterThan(second!.score);
      expect(result.filesToChange[0]).toBe("/proj/src/Sidebar.tsx");
      expect(result.filesToChange).toContain("/proj/src/App.tsx");
      expect(result.completeness).toBe("verified");
      expect(result.neighborhoodComplete).toBe(true);
      expect(result.truncated).toBe(false);
    });

    it("truncates source packing (not identity) at a tiny budget", async () => {
      stubQueries();
      const result = await projectManager.getTaskContext("/proj", {
        task: "Sidebar save",
        tokenBudget: 1,
      });

      expect(result.candidates.length).toBeGreaterThan(0);
      expect(result.candidates[0]!.identity.name).toBe("Sidebar");
      expect(result.candidates[0]!.source).toBeUndefined();
      expect(result.truncated).toBe(true);
      expect(result.completeness).toBe("partial");
      expect(result.partialReason).toContain("truncated");
      expect(result.neighborhoodComplete).toBe(false);
    });
  });

  describe("Labeling", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      vi.mocked(analyzeProject).mockResolvedValue({
        src: projectPath,
        files: {},
        edges: [],
        labels: {},
      } as unknown as JsonData);
      await projectManager.openProject(projectPath);
    });

    it("should add and persist labels", async () => {
      const labels = await projectManager.addLabel(
        projectPath,
        "id1",
        "important",
      );
      expect(labels).toEqual(["important"]);
      expect(mockDb.prepare).toHaveBeenCalledWith(
        expect.stringContaining("INSERT OR IGNORE INTO labels"),
      );

      const allLabels = await projectManager.getLabels(projectPath);
      expect(allLabels["id1"]).toEqual(["important"]);
    });

    it("should remove labels", async () => {
      await projectManager.addLabel(projectPath, "id1", "tag1");
      await projectManager.addLabel(projectPath, "id1", "tag2");

      const labels = await projectManager.removeLabel(
        projectPath,
        "id1",
        "tag1",
      );
      expect(labels).toEqual(["tag2"]);

      const found = await projectManager.findEntitiesByLabel(
        projectPath,
        "tag2",
      );
      expect(found).toContain("id1");
    });

    it("should find entities by label", async () => {
      await projectManager.addLabel(projectPath, "id1", "@nexiq/shared");
      await projectManager.addLabel(projectPath, "id2", "@nexiq/shared");

      const found = await projectManager.findEntitiesByLabel(
        projectPath,
        "@nexiq/shared",
      );
      expect(found).toEqual(["id1", "id2"]);
    });
  });

  describe("Enhanced Navigation", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      const mockGraph = {
        src: projectPath,
        files: {
          "/src/components/Button.tsx": {
            var: {
              "btn-id": {
                id: "btn-id",
                name: { type: "identifier" as const, name: "Button" },
                kind: "component" as const,
                type: "function" as const,
                loc: { line: 10, column: 1 },
                children: { r1: { tag: "div", loc: { line: 15, column: 5 } } },
                var: {
                  s1: {
                    id: "s1",
                    name: { type: "identifier" as const, name: "count" },
                    kind: "state" as const,
                    type: "data" as const,
                    loc: { line: 11, column: 5 },
                  },
                },
              },
            },
          },
          "/src/utils/math.ts": { var: {} },
        },
        edges: [],
      };
      vi.mocked(analyzeProject).mockResolvedValue(
        mockGraph as unknown as JsonData,
      );
      await projectManager.openProject(projectPath);
    });

    it("should list directories and files", async () => {
      vi.mocked(analyzeProject).mockResolvedValue({
        src: projectPath,
        files: {
          "/src/components/Button.tsx": {
            var: {
              "btn-id": {
                id: "btn-id",
                name: { type: "identifier" as const, name: "Button" },
                kind: "component" as const,
                type: "function" as const,
                loc: { line: 10, column: 1 },
                children: { r1: { tag: "div", loc: { line: 15, column: 5 } } },
                var: {
                  s1: {
                    id: "s1",
                    name: { type: "identifier" as const, name: "count" },
                    kind: "state" as const,
                    type: "data" as const,
                    loc: { line: 11, column: 5 },
                  },
                },
              },
            },
          },
          "/src/utils/math.ts": { var: {} },
        },
        edges: [],
      } as unknown as JsonData);
      await projectManager.openProject(projectPath);

      const result = await projectManager.listDirectory(projectPath, "src");
      expect(result.directories).toEqual(["components", "utils"]);
      expect(result.files).toEqual([]);

      const components = await projectManager.listDirectory(
        projectPath,
        "src/components",
      );
      expect(components.files).toEqual(["Button.tsx"]);
    });

    it("should get file outline", async () => {
      vi.mocked(analyzeProject).mockResolvedValue({
        src: projectPath,
        files: {
          "/src/components/Button.tsx": {
            var: {
              "btn-id": {
                id: "btn-id",
                name: { type: "identifier" as const, name: "Button" },
                kind: "component" as const,
                type: "function" as const,
                loc: { line: 10, column: 1 },
                children: { r1: { tag: "div", loc: { line: 15, column: 5 } } },
                var: {
                  s1: {
                    id: "s1",
                    name: { type: "identifier" as const, name: "count" },
                    kind: "state" as const,
                    type: "data" as const,
                    loc: { line: 11, column: 5 },
                  },
                },
              },
            },
          },
          "/src/utils/math.ts": { var: {} },
        },
        edges: [],
      } as unknown as JsonData);
      await projectManager.openProject(projectPath);
      const outline = await projectManager.getFileOutline(
        projectPath,
        "src/components/Button.tsx",
      );
      expect(outline).toHaveLength(1);
      expect(outline[0].name).toBe("Button");
    });

    it("should get component hierarchy", async () => {
      vi.mocked(analyzeProject).mockResolvedValue({
        src: projectPath,
        files: {
          "/src/components/Button.tsx": {
            var: {
              "btn-id": {
                id: "btn-id",
                name: { type: "identifier" as const, name: "Button" },
                kind: "component" as const,
                type: "function" as const,
                loc: { line: 10, column: 1 },
                children: { r1: { tag: "div", loc: { line: 15, column: 5 } } },
                var: {
                  s1: {
                    id: "s1",
                    name: { type: "identifier" as const, name: "count" },
                    kind: "state" as const,
                    type: "data" as const,
                    loc: { line: 11, column: 5 },
                  },
                },
              },
            },
          },
          "/src/utils/math.ts": { var: {} },
        },
        edges: [],
      } as unknown as JsonData);
      vi.mocked(fs.existsSync).mockImplementation((p: unknown) => {
        const path = p as string;
        return path.includes(".nexiq");
      });
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("FROM symbols s") && sql.includes("e.kind = 'component'")) {
          s.all.mockReturnValue([{ id: "btn-id", name: "Button" }]);
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "btn-id", name: "Button" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockReturnValue([{ tag: "div", symbol_id: null }]);
        } else if (sql.includes("FROM relations rel")) {
          s.all.mockReturnValue([]);
        }
        return s as unknown as Database.Statement;
      });

      const result = (await projectManager.getComponentHierarchy(
        projectPath,
        "Button",
      )) as { component: string; hierarchies: ComponentHierarchyNode[] };
      expect(result.component).toBe("Button");
      expect(result.hierarchies[0].name).toBe("Button");
      expect(result.hierarchies[0].children[0].name).toBe("div");
    });

    it("should return error if component not found for hierarchy", async () => {
      mockDb.prepare.mockImplementationOnce(
        () =>
          ({
            all: vi.fn().mockReturnValue([]),
          }) as unknown as Database.Statement,
      );
      const result = await projectManager.getComponentHierarchy(
        projectPath,
        "NonExistent",
      );
      expect((result as { error: string }).error).toBeDefined();
    });

    it("should throw error if file not found for outline", async () => {
      await expect(
        projectManager.getFileOutline(projectPath, "non-existent.tsx"),
      ).rejects.toThrow("File not found");
    });

    it("should open project automatically for listDirectory", async () => {
      const result = await projectManager.listDirectory("/new-project", "src");
      expect(result).toBeDefined();
      expect(analyzeProject).toHaveBeenCalledWith(
        "/new-project",
        expect.objectContaining({
          cacheFile: undefined,
          sqlitePath: expect.any(String),
        }),
      );
    });
  });

  describe("Efficiency Tools", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      const mockGraph = {
        src: projectPath,
        files: {
          "/src/App.tsx": {
            import: {
              useState: {
                localName: "useState",
                importedName: "useState",
                source: "react",
                type: "named",
                importKind: "value",
              },
              Button: {
                localName: "Button",
                importedName: "Button",
                source: "/src/components/Button.tsx",
                type: "named",
                importKind: "value",
              },
            },
            var: {
              "app-id": {
                id: "app-id",
                name: { type: "identifier" as const, name: "App" },
                kind: "component" as const,
                type: "function" as const,
                loc: { line: 10, column: 1 },
                hooks: ["useState"],
                children: {
                  r1: { tag: "Button", loc: { line: 15, column: 5 } },
                },
              },
            },
          },
          "/src/components/Button.tsx": {
            import: {},
            var: {
              "btn-id": {
                id: "btn-id",
                name: { type: "identifier" as const, name: "Button" },
                kind: "component" as const,
                type: "function" as const,
                loc: { line: 5, column: 1 },
              },
            },
          },
        },
        edges: [],
      };
      vi.mocked(analyzeProject).mockResolvedValue(
        mockGraph as unknown as JsonData,
      );
      await projectManager.openProject(projectPath);
    });

    it("should find files by pattern", async () => {
      const results = await projectManager.findFiles(projectPath, "App*");
      expect(results).toEqual(["/src/App.tsx"]);

      const results2 = await projectManager.findFiles(projectPath, "Button");
      expect(results2).toEqual(["/src/components/Button.tsx"]);
    });

    it("should get file imports", async () => {
      const imports = await projectManager.getFileImports(
        projectPath,
        "/src/App.tsx",
      );
      expect(imports["useState"]).toBeDefined();
      expect(imports["Button"]).toBeDefined();
    });
  });

  describe("DB-backed reads", () => {
    const projectPath = "/test/db-project";

    beforeEach(async () => {
      vi.mocked(analyzeProject).mockResolvedValue({
        src: projectPath,
        files: {},
        edges: [],
      } as unknown as JsonData);
      await projectManager.openProject(projectPath);
    });

    it("prefers persisted rows over the in-memory graph", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("FROM files WHERE path LIKE")) {
          stmt.all.mockReturnValue([
            { path: "/src/App.tsx" },
            { path: "/src/components/Button.tsx" },
          ]);
        } else if (sql.includes("SELECT path FROM files")) {
          stmt.all.mockReturnValue([
            { path: "/src/App.tsx" },
            { path: "/src/components/Button.tsx" },
          ]);
        } else if (sql.includes("SELECT e.id, e.name")) {
          stmt.all.mockReturnValue([
            { id: "e2", name: "jsx@div", kind: "component", type: "tag", line: 2 },
            { id: "e1", name: "App", kind: "component", type: "function", line: 3 },
          ]);
        } else if (sql.includes("e.kind = 'import'")) {
          stmt.all.mockReturnValue([
            { name: "Button", data_json: JSON.stringify({ importedName: "Button" }) },
            { name: "", data_json: null },
          ]);
        }
        return stmt as unknown as Database.Statement;
      });

      await expect(
        projectManager.findFiles(projectPath, "App*"),
      ).resolves.toEqual(["/src/App.tsx"]);

      await expect(
        projectManager.listDirectory(projectPath, "src"),
      ).resolves.toEqual({ directories: ["components"], files: ["App.tsx"] });

      await expect(
        projectManager.getFileOutline(projectPath, "/src/App.tsx"),
      ).resolves.toEqual([
        { id: "e1", name: "App", kind: "component", type: "function", line: 3 },
      ]);

      await expect(
        projectManager.getFileImports(projectPath, "/src/App.tsx"),
      ).resolves.toEqual({ Button: { importedName: "Button" } });
    });
  });

  describe("Symbol Location and Content", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      const mockGraph = {
        src: projectPath,
        files: {
          "/src/App.tsx": {
            var: {
              "app-id": {
                id: "app-id",
                name: { type: "identifier" as const, name: "App" },
                kind: "component" as const,
                type: "function" as const,
                loc: { line: 5, column: 1 },
                scope: {
                  start: { line: 5, column: 20 },
                  end: { line: 10, column: 1 },
                },
              },
            },
          },
        },
        edges: [],
      };
      vi.mocked(analyzeProject).mockResolvedValue(
        mockGraph as unknown as JsonData,
      );
      await projectManager.openProject(projectPath);
    });

    it("should get symbol location", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("WHERE s.name = ?")) {
          s.all.mockReturnValue([{
            id: "app-id",
            name: "App",
            file: "/src/App.tsx",
            line: 1,
            column: 1,
            kind: "component",
            type: "function",
          }]);
        }
        return s as unknown as Database.Statement;
      });
      const loc = await projectManager.getSymbolLocation(projectPath, "App");
      expect(loc).toHaveLength(1);
      expect(loc[0].file).toBe("/src/App.tsx");
      expect(loc[0].loc.line).toBe(1);
    });

    it("should get symbol content", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("WHERE s.name = ?")) {
          s.all.mockReturnValue([
            {
              id: "app-id",
              name: "App",
              file: "/src/App.tsx",
              line: 1,
              column: 1,
              kind: "component",
              type: "function",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });
      const fileContent =
        "export const App = () => {\n  return <div>App</div>\n}";
      vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) => {
        const s = p as string;
        if (s.includes(".nexiq/cache")) return true;
        if (s.includes("/src/App.tsx")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockReturnValue(fileContent);

      const content = (await projectManager.getSymbolContent(
        projectPath,
        "App",
      )) as { content: string }[];
      expect(content[0].content).toContain("App");
    });

    it("should get symbol content from subproject", async () => {
      const subProject = "packages/app";
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("WHERE s.name = ?")) {
          s.all.mockReturnValue([
            {
              id: "app-id",
              name: "App",
              file: "/src/App.tsx",
              line: 1,
              column: 1,
              kind: "component",
              type: "function",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });
      await projectManager.openProject(projectPath, subProject);

      const fileContent = "export const App = () => {}";
      vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) => {
        const s = p as string;
        if (s.includes(".nexiq/cache")) return true;
        if (s.includes("/src/App.tsx")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockReturnValue(fileContent);

      const content = (await projectManager.getSymbolContent(
        projectPath,
        "App",
        subProject,
      )) as { content: string }[];
      expect(content[0].content).toContain("App");
    });

    it("should handle missing file on disk for content", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("WHERE s.name = ?")) {
          s.all.mockReturnValue([
            {
              id: "app-id",
              name: "App",
              file: "/src/App.tsx",
              line: 1,
              column: 1,
              kind: "component",
              type: "function",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });
      vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) => {
        const s = p as string;
        if (s.includes(".nexiq/cache")) return true;
        return false;
      });
      const content = (await projectManager.getSymbolContent(
        projectPath,
        "App",
      )) as { error: string }[];
      expect(content[0].error).toBeDefined();
    });

    it("should return error if symbol not found for content", async () => {
      mockDb.prepare.mockImplementationOnce(() => {
        const s = createMockStmt();
        s.all.mockReturnValue([]);
        return s as unknown as Database.Statement;
      });
      const result = (await projectManager.getSymbolContent(
        projectPath,
        "NonExistent",
      )) as { error: string };
      expect(result.error).toBeDefined();
    });

    it("should open project automatically for getSymbolLocation", async () => {
      mockDb.prepare.mockImplementationOnce(() => {
        const s = createMockStmt();
        s.all.mockReturnValue([]);
        return s as unknown as Database.Statement;
      });
      const loc = await projectManager.getSymbolLocation("/new-project", "App");
      expect(loc).toEqual([]);
      expect(analyzeProject).toHaveBeenCalledWith(
        "/new-project",
        expect.objectContaining({
          cacheFile: undefined,
          sqlitePath: expect.any(String),
        }),
      );
    });
  });

  describe("Graph State", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      vi.mocked(analyzeProject).mockResolvedValue({
        src: projectPath,
        files: {
          "/src/App.tsx": {
            var: {
              app: {
                id: "app",
                name: { type: "identifier" as const, name: "App" },
                loc: { line: 1, column: 1 },
                kind: "component" as const,
                ui: { x: 0, y: 0, children: {} },
                var: {
                  "app:v1": {
                    id: "app:v1",
                    name: { type: "identifier" as const, name: "v1" },
                    loc: { line: 2, column: 1 },
                    kind: "normal" as const,
                  },
                },
              },
            },
          },
        },
        edges: [],
      } as unknown as JsonData);
      await projectManager.openProject(projectPath);
    });

    it("should handle partial symbol matches", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("WHERE (s.name = ? OR s.name LIKE ?)")) {
          s.all.mockReturnValue([
            {
              id: "app",
              name: "App",
              file: "/src/App.tsx",
              line: 1,
              column: 1,
              kind: "component",
              type: "function",
              props_json: "[]",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });
      const results = await projectManager.findSymbol(
        projectPath,
        "Ap",
        undefined,
        false,
      ); // Matches "App"
      expect(results.definitions).toHaveLength(1);
      expect(results.definitions[0].name).toBe("App");
      expect(results.externalUsages).toHaveLength(0);
      expect(results.references).toEqual([]);
    });

    it("resolves an aliased barrel re-export to the original declaration", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("FROM symbols s")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 're-export'")) {
          s.all.mockReturnValue([
            {
              from_id: "symbol:re-export:/src/index.tsx:AliasedButton",
              to_id: "ent-button",
              line: 5,
              column: 1,
              data_json: JSON.stringify({
                name: "AliasedButton",
                importedName: "Button",
                source: "/src/button.tsx",
              }),
              barrel_file: "/src/index.tsx",
              target_name: "Button",
              target_kind: "component",
              target_line: 12,
              target_column: 3,
              target_file: "/src/button.tsx",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });

      const results = await projectManager.findSymbol(
        projectPath,
        "AliasedButton",
      );

      expect(results.definitions).toEqual([
        {
          kind: "component",
          name: "Button",
          file: "/src/button.tsx",
          loc: { line: 12, column: 3 },
        },
      ]);
      expect(results.completeness).toBe("partial");
      expect(results.partialReason).toContain("may be incomplete");
      expect(results.partialReason).toContain("re-export");
    });

    it("uses the barrel location when the re-export target is not indexed", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("FROM symbols s")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 're-export'")) {
          s.all.mockReturnValue([
            {
              from_id: "symbol:re-export:/src/index.tsx:Button",
              to_id: "symbol:export:/src/index.tsx:Button",
              line: 7,
              column: 1,
              data_json: JSON.stringify({
                name: "Button",
                importedName: "Button",
                source: "@acme/components",
              }),
              barrel_file: "/src/index.tsx",
              target_name: null,
              target_kind: null,
              target_line: null,
              target_column: null,
              target_file: null,
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });

      const results = await projectManager.findSymbol(projectPath, "Button");

      expect(results.definitions).toEqual([
        {
          kind: "re-export",
          name: "Button",
          file: "/src/index.tsx",
          loc: { line: 7, column: 1 },
        },
      ]);
      expect(results.completeness).toBe("partial");
      expect(results.partialReason).toContain("may be incomplete");
    });

    it("returns barrel re-exports as explicit references", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("FROM symbols s")) {
          s.all.mockReturnValue([
            {
              id: "ent-stacking-order",
              entity_id: "ent-stacking-order",
              name: "StackingOrder",
              file: "/src/constants/src/StackingOrder.js",
              line: 5,
              column: 16,
              kind: "constant",
              type: "object",
            },
          ]);
        } else if (sql.includes("rel.kind = 're-export'")) {
          s.all.mockReturnValue([
            {
              from_id: "symbol:re-export:/src/constants/index.js:StackingOrder",
              to_id: "ent-stacking-order",
              line: 1,
              column: 18,
              data_json: JSON.stringify({
                name: "StackingOrder",
                importedName: "default",
                source: "/src/constants/src/StackingOrder",
              }),
              barrel_file: "/src/constants/index.js",
              target_name: "StackingOrder",
              target_kind: "constant",
              target_line: 5,
              target_column: 16,
              target_file: "/src/constants/src/StackingOrder.js",
            },
            {
              // Transitive hop: the package root re-exports the constants
              // barrel, so it is not a direct reference to the declaration.
              from_id: "symbol:re-export:/src/index.ts:StackingOrder",
              to_id: "ent-stacking-order",
              line: 12,
              column: 9,
              data_json: JSON.stringify({
                name: "StackingOrder",
                importedName: "StackingOrder",
                source: "/src/constants/index.js",
              }),
              barrel_file: "/src/index.ts",
              target_name: "StackingOrder",
              target_kind: "constant",
              target_line: 5,
              target_column: 16,
              target_file: "/src/constants/src/StackingOrder.js",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });

      const results = await projectManager.findSymbol(projectPath, "StackingOrder");

      // The local definition is found, so this is not the partial fallback;
      // the barrel is still reported as a reference, not as a usage.
      expect(results.definitions).toEqual([
        {
          kind: "constant",
          name: "StackingOrder",
          file: "/src/constants/src/StackingOrder.js",
          loc: { line: 5, column: 16 },
        },
      ]);
      expect(results.references).toEqual([
        {
          kind: "re-export",
          name: "StackingOrder",
          file: "/src/constants/index.js",
          loc: { line: 1, column: 18 },
        },
      ]);
      expect(results.externalUsages).toHaveLength(0);
      expect(results.completeness).toBe("verified");
    });

    it("collects call-shaped usages of imported symbols, deduped by file", async () => {      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("FROM symbols s")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("uc.kind = 'usage-call'")) {
          s.all.mockReturnValue([
            {
              line: 96,
              column: 15,
              data_json: JSON.stringify({
                displayLabel: "connect",
                ownerKind: "module",
                filePath: "/src/Home/MainView.js",
              }),
              file: "/src/Home/MainView.js",
            },
            {
              line: 96,
              column: 15,
              data_json: JSON.stringify({
                displayLabel: "connect",
                ownerKind: "module",
                filePath: "/src/Home/MainView.js",
              }),
              file: "/src/Home/MainView.js",
            },
            {
              line: 73,
              column: 15,
              data_json: JSON.stringify({
                displayLabel: "connect",
                ownerKind: "module",
                filePath: "/src/Home/index.js",
              }),
              file: "/src/Home/index.js",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });

      const results = await projectManager.findSymbol(
        projectPath,
        "connect",
        undefined,
        true,
        false,
        true,
      );

      expect(results.definitions).toHaveLength(0);
      expect(results.externalUsages).toEqual([
        {
          kind: "call",
          name: "connect",
          file: "/src/Home/MainView.js",
          loc: { line: 96, column: 15 },
          in: "module",
        },
        {
          kind: "call",
          name: "connect",
          file: "/src/Home/index.js",
          loc: { line: 73, column: 15 },
          in: "module",
        },
      ]);
    });

    it("collects expression-position references to imported symbols", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("FROM symbols s")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("uc.kind = 'usage-call'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("ur.kind = 'usage-read'")) {
          s.all.mockReturnValue([
            {
              line: 459,
              column: 24,
              data_json: JSON.stringify({
                displayLabel: "NotifyConfirmModal",
                ownerKind: "normal",
                filePath: "/src/comment.tsx",
              }),
              file: "/src/comment.tsx",
            },
            {
              line: 459,
              column: 24,
              data_json: JSON.stringify({
                displayLabel: "NotifyConfirmModal",
                ownerKind: "normal",
                filePath: "/src/comment.tsx",
              }),
              file: "/src/comment.tsx",
            },
            {
              line: 7,
              column: 15,
              data_json: JSON.stringify({
                displayLabel: "NotifyConfirmModal",
                ownerKind: "module",
                filePath: "/src/notify/index.ts",
              }),
              file: "/src/notify/index.ts",
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });

      const results = await projectManager.findSymbol(
        projectPath,
        "NotifyConfirmModal",
        undefined,
        true,
        false,
        true,
      );

      expect(results.definitions).toHaveLength(0);
      expect(results.externalUsages).toEqual([
        {
          kind: "reference",
          name: "NotifyConfirmModal",
          file: "/src/comment.tsx",
          loc: { line: 459, column: 24 },
          in: "normal",
        },
        {
          kind: "reference",
          name: "NotifyConfirmModal",
          file: "/src/notify/index.ts",
          loc: { line: 7, column: 15 },
          in: "module",
        },
      ]);
    });

    it("includes wrapper usages, tests and the definition in an impact set", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("usage-family")) {
          s.all.mockReturnValue([
            { name: "ConfirmModalRedux" },
            { name: "NotifyConfirmModal" },
          ]);
        } else if (sql.includes("FROM symbols s")) {
          s.all.mockReturnValue([
            {
              id: "sym-confirm",
              entity_id: "ent-confirm",
              name: "ConfirmModal",
              kind: "component",
              type: "component",
              file: "/src/confirm_modal.tsx",
              line: 10,
              column: 1,
              data_json: null,
            },
          ]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([
            {
              line: 20,
              column: 5,
              data_json: JSON.stringify({ displayLabel: "ConfirmModal" }),
              in_name: "TeamDetails",
              file: "/src/team_details.tsx",
            },
            {
              line: 30,
              column: 5,
              data_json: JSON.stringify({ displayLabel: "ConfirmModalRedux" }),
              in_name: "NotifyConfirmModal",
              file: "/src/notify_confirm_modal.tsx",
            },
            {
              line: 40,
              column: 5,
              data_json: JSON.stringify({ displayLabel: "ConfirmModal" }),
              in_name: "test",
              file: "/src/confirm_modal.test.tsx",
            },
          ]);
        } else if (sql.includes("uc.kind = 'usage-call'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("ur.kind = 'usage-read'")) {
          s.all.mockReturnValue([]);
        }
        return s as unknown as Database.Statement;
      });

      const results = await projectManager.findSymbol(
        projectPath,
        "ConfirmModal",
        undefined,
        true,
        false,
        true,
        ["**/*.test.*", "**/node_modules/**"],
      );

      expect(results.externalUsages).toEqual([
        {
          kind: "render",
          name: "ConfirmModal",
          file: "/src/team_details.tsx",
          loc: { line: 20, column: 5 },
          in: "TeamDetails",
        },
        {
          kind: "render",
          name: "ConfirmModalRedux",
          file: "/src/notify_confirm_modal.tsx",
          loc: { line: 30, column: 5 },
          in: "NotifyConfirmModal",
        },
        {
          kind: "render",
          name: "ConfirmModal",
          file: "/src/confirm_modal.test.tsx",
          loc: { line: 40, column: 5 },
          in: "test",
        },
        {
          kind: "definition",
          name: "ConfirmModal",
          file: "/src/confirm_modal.tsx",
          loc: { line: 10, column: 1 },
        },
      ]);
    });
  });

  describe("trace_data_flow", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      vi.mocked(analyzeProject).mockResolvedValue({
        src: projectPath, files: {}, edges: [],
      } as unknown as JsonData);
      await projectManager.openProject(projectPath);
    });

    // #276: two renderedBy parents both pass `articles` to ArticleList;
    // DB row order puts Profile first. `resolved` decides which parents'
    // render dependencies carry a valueId.
    const mockTwoParentTrace = (resolved: (parentId: string) => boolean) => {
      const renderDeps = (parentId: string) =>
        JSON.stringify({
          dependencies: [
            {
              name: "articles",
              value: {
                type: "ref",
                refType: "qualified",
                names: ["props", "articles"],
                ...(resolved(parentId)
                  ? { valueId: `${parentId}-dep` }
                  : {}),
              },
            },
          ],
        });
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ? AND e.kind = 'component'")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-child",
              entity_id: "ent-child",
              name: "ArticlePreview",
              file: "/src/ArticlePreview.js",
            },
          ]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockImplementation((childId: string) =>
            childId === "ent-child"
              ? [
                  {
                    parent_entity_id: "ent-profile",
                    parent_name: "Profile",
                    parent_file: "/src/Profile.js",
                    file_id: "file-profile",
                  },
                  {
                    parent_entity_id: "ent-mainview",
                    parent_name: "MainView",
                    parent_file: "/src/Home/MainView.js",
                    file_id: "file-mainview",
                  },
                ]
              : [],
          );
        } else if (sql.includes("FROM files")) {
          s.get.mockImplementation((id: string) => ({
            id,
            path:
              id === "file-profile"
                ? "/src/Profile.js"
                : "/src/Home/MainView.js",
          }));
        } else if (sql.includes("SELECT r.*")) {
          s.get.mockImplementation((parentId: string) => ({
            data_json: renderDeps(parentId),
            line: 10,
            column: 1,
          }));
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([]);
        }
        return s as unknown as Database.Statement;
      });
    };

    it("should iterate all entities and pick the one with the traceable field", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ? AND e.kind = 'component'")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-v",
              entity_id: "ent-virtual",
              name: "PostList",
              file: "/src/post_list_virtualized.tsx",
            },
            {
              id: "sym-o",
              entity_id: "ent-outer",
              name: "PostList",
              file: "/src/post_list.tsx",
            },
          ]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([{ from_id: "owner-post-list" }]);
        } else if (sql.includes("WITH RECURSIVE ancestry")) {
          s.get.mockReturnValue({
            id: "ent-parent",
            name: "PostView",
            file: "/src/post_view.tsx",
          });
        } else if (sql.includes("SELECT r.*")) {
          s.get.mockReturnValue({
            data_json: JSON.stringify({
              dependencies: [
                {
                  name: "postListIds",
                  value: {
                    type: "ref",
                    name: "formattedPostIds",
                    refType: "named",
                  },
                },
              ],
            }),
            line: 50,
            column: 10,
          });
        }
        return s as unknown as Database.Statement;
      });

      const result = await projectManager.traceDataFlow(
        projectPath,
        "PostList",
        "postListIds",
        undefined,
        3,
      );
      expect(result.chain!).toHaveLength(2);
      expect(result.chain![0].component).toBe("PostList");
      expect(result.chain![0].expression).toBeDefined();
      expect(result.chain![0].expression!.name).toBe("formattedPostIds");
      expect(result.chain![1].component).toBe("PostView");
    });

    it("should fall back to renders table when graph edges are missing", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ? AND e.kind = 'component'")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-o",
              entity_id: "ent-outer",
              name: "PostList",
              file: "/src/post_list.tsx",
            },
          ]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([{ from_id: "owner-post-list" }]);
        } else if (sql.includes("WITH RECURSIVE ancestry")) {
          s.get.mockReturnValue({
            id: "ent-parent",
            name: "PostView",
            file: "/src/post_view.tsx",
          });
        } else if (sql.includes("SELECT r.*")) {
          s.get.mockReturnValue({
            data_json: JSON.stringify({
              dependencies: [
                {
                  name: "postListIds",
                  value: {
                    type: "ref",
                    name: "formattedPostIds",
                    refType: "named",
                  },
                },
              ],
            }),
            line: 50,
            column: 10,
          });
        }
        return s as unknown as Database.Statement;
      });

      const result = await projectManager.traceDataFlow(
        projectPath,
        "PostList",
        "postListIds",
        undefined,
        3,
      );
      expect(result.chain!).toHaveLength(2);
      expect(result.chain![0].file).toBe("/src/post_list.tsx");
      expect(result.chain![1].component).toBe("PostView");
    });

    it("prefers the parent whose render passes the field with a resolved dependency (#276)", async () => {
      mockTwoParentTrace((parentId) => parentId === "ent-mainview");

      const result = await projectManager.traceDataFlow(
        projectPath,
        "ArticlePreview",
        "articles",
        undefined,
        3,
      );
      expect(result.chain!.map((c) => c.component)).toEqual([
        "ArticlePreview",
        "MainView",
      ]);
      expect(result.completeness).toBe("verified");
      expect(result.ambiguities).toBeUndefined();
    });

    it("reports tied field-passing parents as ambiguities with partial completeness (#276)", async () => {
      mockTwoParentTrace(() => true);

      const result = await projectManager.traceDataFlow(
        projectPath,
        "ArticlePreview",
        "articles",
        undefined,
        3,
      );
      // Deterministic tie-break (name order), but flagged as ambiguous.
      expect(result.chain!.map((c) => c.component)).toEqual([
        "ArticlePreview",
        "MainView",
      ]);
      expect(result.completeness).toBe("partial");
      expect(result.partialReason).toContain("Multiple render parents");
      expect(result.ambiguities?.[0]?.candidates).toEqual(
        expect.arrayContaining(["MainView", "Profile"]),
      );
    });

    it("should stop at maxDepth and protect against cycles", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ? AND e.kind = 'component'")
        ) {
          s.all.mockReturnValue([
            { id: "sym-a", entity_id: "ent-a", name: "A", file: "/src/a.tsx" },
          ]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockImplementation((name: string) => [
            { from_id: name === "A" ? "owner-a" : "owner-b" },
          ]);
        } else if (sql.includes("WITH RECURSIVE ancestry")) {
          s.get.mockImplementation((ownerId: string) =>
            ownerId === "owner-a"
              ? { id: "ent-b", name: "B", file: "/src/b.tsx" }
              : { id: "ent-a", name: "A", file: "/src/a.tsx" },
          );
        }
        return s as unknown as Database.Statement;
      });

      const result = await projectManager.traceDataFlow(
        projectPath,
        "A",
        "field",
        undefined,
        5,
      );
      expect(result.chain!.map((step) => step.component)).toEqual(["A", "B"]);
    });

    it("should flag partial completeness when the trace stops early", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ? AND e.kind = 'component'")
        ) {
          s.all.mockReturnValue([
            { id: "sym-a", entity_id: "ent-a", name: "A", file: "/src/a.tsx" },
          ]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([]);
        }
        return s as unknown as Database.Statement;
      });

      const result = await projectManager.traceDataFlow(
        projectPath,
        "A",
        "field",
        undefined,
        3,
      );
      if ("error" in result) throw new Error(result.error);
      expect(result.completeness).toBe("partial");
      expect(result.partialReason).toContain("may be incomplete");
      expect(result.partialReason).toContain("step 1");
      expect(result.chain.map((step) => step.component)).toEqual(["A"]);
    });
  });

  describe("render graph fallbacks", () => {
    const projectPath = "/test/project";

    it("should resolve renderedBy from usage-render-call owners and dedupe by file", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-app",
              entity_id: "ent-app",
              name: "App",
              file: "/src/App.tsx",
            },
          ]);
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-app", name: "App" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([
            { from_id: "o1" },
            { from_id: "o2" },
            { from_id: "o3" },
            { from_id: "o4" },
          ]);
        } else if (sql.includes("WITH RECURSIVE ancestry")) {
          s.get.mockImplementation((ownerId: string) => {
            if (ownerId === "o1" || ownerId === "o2") {
              return { id: "ent-home", name: "Home", file: "/src/Home.tsx" };
            }
            if (ownerId === "o3") {
              return { id: "ent-root", name: "Root", file: "/src/index.tsx" };
            }
            return { id: "ent-app", name: "App", file: "/src/App.tsx" };
          });
        }
        return s as unknown as Database.Statement;
      });
      await projectManager.openProject(projectPath);

      const result = (await projectManager.getComponentHierarchy(
        projectPath,
        "App",
      )) as {
        component: string;
        renderedBy: { id: string; name: string; file: string }[];
      };

      expect(result.renderedBy).toEqual([
        { id: "ent-home", name: "Home", file: "/src/Home.tsx" },
        { id: "ent-root", name: "Root", file: "/src/index.tsx" },
      ]);
    });

    it("unions render relations with usage renderers for root components", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-ext",
              entity_id: "ent-ext",
              name: "ExternalLink",
              file: "/src/external_link/index.tsx",
            },
          ]);
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-ext", name: "ExternalLink" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([
            {
              id: "ent-resolved",
              name: "ResolvedParent",
              file: "/src/resolved_parent.tsx",
            },
          ]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([
            { from_id: "o1", file: "/src/usage_parent.tsx" },
            { from_id: "o2", file: "/src/module_config.tsx" },
          ]);
        } else if (sql.includes("WITH RECURSIVE ancestry")) {
          s.get.mockImplementation((ownerId: string) => {
            if (ownerId === "o1") {
              return {
                id: "ent-usage",
                name: "UsageParent",
                file: "/src/usage_parent.tsx",
              };
            }
            return undefined;
          });
        }
        return s as unknown as Database.Statement;
      });
      await projectManager.openProject(projectPath);

      const result = (await projectManager.getComponentHierarchy(
        projectPath,
        "ExternalLink",
      )) as {
        component: string;
        renderedBy: { id: string; name: string; file: string }[];
      };

      expect(result.renderedBy).toEqual([
        {
          id: "ent-resolved",
          name: "ResolvedParent",
          file: "/src/resolved_parent.tsx",
        },
        {
          id: "ent-usage",
          name: "UsageParent",
          file: "/src/usage_parent.tsx",
        },
        {
          id: "file:/src/module_config.tsx",
          name: "module",
          file: "/src/module_config.tsx",
        },
      ]);
    });

    it("excludes test-file renderers from renderedBy (#277)", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-widget",
              entity_id: "ent-widget",
              name: "Widget",
              file: "/src/widget.tsx",
            },
          ]);
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-widget", name: "Widget" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([
            {
              id: "ent-shipped",
              name: "ShippedParent",
              file: "/src/shipped_parent.tsx",
            },
            {
              id: "ent-test",
              name: "TestParent",
              file: "/src/widget.test.tsx",
            },
          ]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([
            { from_id: "o1", file: "/src/usage_parent.tsx" },
            { from_id: "o2", file: "/src/widget.spec.tsx" },
          ]);
        } else if (sql.includes("WITH RECURSIVE ancestry")) {
          s.get.mockImplementation((ownerId: string) => {
            if (ownerId === "o1") {
              return {
                id: "ent-usage",
                name: "UsageParent",
                file: "/src/usage_parent.tsx",
              };
            }
            return undefined;
          });
        }
        return s as unknown as Database.Statement;
      });
      await projectManager.openProject(projectPath);

      const result = (await projectManager.getComponentHierarchy(
        projectPath,
        "Widget",
      )) as {
        component: string;
        renderedBy: { id: string; name: string; file: string }[];
      };

      expect(result.renderedBy).toEqual([
        {
          id: "ent-shipped",
          name: "ShippedParent",
          file: "/src/shipped_parent.tsx",
        },
        {
          id: "ent-usage",
          name: "UsageParent",
          file: "/src/usage_parent.tsx",
        },
      ]);
    });

    it("should use startComponents entity ids for renderedBy with duplicate names", async () => {
      const relationArgs: string[] = [];
      const preparedSql: string[] = [];
      mockDb.prepare.mockImplementation((sql: string) => {
        preparedSql.push(sql);
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-plain",
              entity_id: "ent-plain",
              name: "PostList",
              file: "/src/post_list.tsx",
            },
            {
              id: "sym-virtual",
              entity_id: "ent-virtual",
              name: "PostList",
              file: "/src/post_list_virtualized.tsx",
            },
          ]);
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-plain", name: "PostList" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockImplementation((entityId: string) => {
            relationArgs.push(entityId);
            return [
              {
                id: `parent-${entityId}`,
                name: `Parent ${entityId}`,
                file: `/src/${entityId}.tsx`,
              },
            ];
          });
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([]);
        }
        return s as unknown as Database.Statement;
      });
      await projectManager.openProject(projectPath);

      const result = (await projectManager.getComponentHierarchy(
        projectPath,
        "PostList",
      )) as {
        component: string;
        renderedBy: { id: string; name: string; file: string }[];
      };

      expect(relationArgs).toEqual(
        expect.arrayContaining(["ent-plain", "ent-virtual"]),
      );
      expect(result.renderedBy.map((row) => row.name)).toEqual([
        "Parent ent-plain",
        "Parent ent-virtual",
      ]);
      expect(
        preparedSql.some((sql) =>
          sql.includes(
            "SELECT entity_id FROM symbols WHERE name = ? LIMIT 1",
          ),
        ),
      ).toBe(false);
    });

    it("should find a component in a workspace package via package_export_index", async () => {
      const workspacePath = "/test/workspace";
      let startCalls = 0;
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("sqlite_master")) {
          s.get.mockReturnValue({ name: "workspace_packages" });
        } else if (sql.includes("FROM workspace_packages")) {
          s.all.mockReturnValue([
            {
              name: "@pkg/components",
              path: "/test/workspace/packages/components",
              db_path: "/test/workspace/.nexiq/packages/components.sqlite",
            },
          ]);
        } else if (sql.includes("package_export_index")) {
          s.all.mockReturnValue([{ package_name: "@pkg/components" }]);
        } else if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          startCalls++;
          s.all.mockReturnValue(
            startCalls === 1
              ? []
              : [
                  {
                    id: "sym-gm",
                    entity_id: "ent-gm",
                    name: "GenericModal",
                    file: "/src/generic_modal/generic_modal.tsx",
                  },
                ],
          );
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-gm", name: "GenericModal" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([]);
        }
        return s as unknown as Database.Statement;
      });
      vi.mocked(fs.existsSync).mockImplementation((candidate: unknown) =>
        String(candidate).includes(".nexiq"),
      );
      await projectManager.openProject(workspacePath);

      const result = (await projectManager.getComponentHierarchy(
        workspacePath,
        "GenericModal",
      )) as {
        component: string;
        hierarchies: ComponentHierarchyNode[];
        completeness: string;
        partialReason?: string;
      };

      expect(result.component).toBe("GenericModal");
      expect(result.hierarchies[0].name).toBe("GenericModal");
      // The union covers the owning package plus the root DB; nothing is left
      // unresolved, so the package origin alone is no longer a boundary.
      expect(result.completeness).toBe("verified");
      expect(result.partialReason).toBeUndefined();
      expect(vi.mocked(Database)).toHaveBeenCalledWith(
        "/test/workspace/.nexiq/packages/components.sqlite",
        { readonly: true },
      );
    });

    it("should union root-DB usage renderers for a package-local component", async () => {
      const workspacePath = "/test/workspace";
      let startCalls = 0;
      let usagePreparations = 0;
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("sqlite_master")) {
          s.get.mockReturnValue({ name: "workspace_packages" });
        } else if (sql.includes("FROM workspace_packages")) {
          s.all.mockReturnValue([
            {
              name: "@pkg/components",
              path: "/test/workspace/packages/components",
              db_path: "/test/workspace/.nexiq/packages/components.sqlite",
            },
          ]);
        } else if (sql.includes("package_export_index")) {
          s.all.mockReturnValue([{ package_name: "@pkg/components" }]);
        } else if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          startCalls++;
          s.all.mockReturnValue(
            startCalls === 1
              ? []
              : [
                  {
                    id: "sym-loading",
                    entity_id: "ent-loading",
                    name: "LoadingScreen",
                    file: "/src/loading_screen.tsx",
                  },
                ],
          );
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-loading", name: "LoadingScreen" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("usage-render-call")) {
          usagePreparations++;
          // The owning package DB has no app files; the root DB does.
          s.all.mockReturnValue(
            usagePreparations === 1 ? [] : [{ from_id: "owner-app" }],
          );
        } else if (sql.includes("WITH RECURSIVE ancestry")) {
          s.get.mockReturnValue({
            id: "ent-app",
            name: "App",
            file: "/app/src/App.tsx",
          });
        }
        return s as unknown as Database.Statement;
      });
      vi.mocked(fs.existsSync).mockImplementation((candidate: unknown) =>
        String(candidate).includes(".nexiq"),
      );
      await projectManager.openProject(workspacePath);

      const result = (await projectManager.getComponentHierarchy(
        workspacePath,
        "LoadingScreen",
      )) as {
        renderedBy: { id: string; name: string; file: string }[];
        completeness: string;
      };

      expect(result.renderedBy).toEqual([
        { id: "ent-app", name: "App", file: "/app/src/App.tsx" },
      ]);
      expect(result.completeness).toBe("verified");
    });

    it("should resolve app-local children of a package-local component across DBs", async () => {
      const workspacePath = "/test/workspace";
      const packageDbPath =
        "/test/workspace/.nexiq/packages/components.sqlite";

      const packageDb = createStandaloneDb();
      packageDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          s.all.mockImplementation((name: string) =>
            name === "Widget"
              ? [
                  {
                    id: "sym-widget",
                    entity_id: "ent-widget",
                    name: "Widget",
                    file: "/src/widget.tsx",
                  },
                ]
              : [],
          );
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-widget", name: "Widget" });
        } else if (sql.includes("FROM renders r")) {
          s.all.mockImplementation((symbolId: string) =>
            symbolId === "sym-widget"
              ? [
                  {
                    tag: "AppChild",
                    symbol_id: null,
                    kind: "component",
                    render_index: 0,
                    file: "/src/widget.tsx",
                  },
                ]
              : [],
          );
        }
        return s as unknown as Database.Statement;
      });

      const centralDb = createStandaloneDb();
      centralDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("package_export_index")) {
          s.all.mockReturnValue([{ package_name: "@pkg/components" }]);
        }
        return s as unknown as Database.Statement;
      });

      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("sqlite_master")) {
          s.get.mockReturnValue({ name: "workspace_packages" });
        } else if (sql.includes("FROM workspace_packages")) {
          s.all.mockReturnValue([
            {
              name: "@pkg/components",
              path: "/test/workspace/packages/components",
              db_path: packageDbPath,
            },
          ]);
        } else if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          // The root DB does not define Widget, but it does define AppChild.
          s.all.mockImplementation((name: string) =>
            name === "AppChild"
              ? [
                  {
                    id: "sym-app-child",
                    entity_id: "ent-app-child",
                    name: "AppChild",
                    file: "/app/src/AppChild.tsx",
                  },
                ]
              : [],
          );
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockImplementation((id: string) =>
            id === "sym-app-child"
              ? { id: "sym-app-child", name: "AppChild" }
              : undefined,
          );
        }
        return s as unknown as Database.Statement;
      });

      vi.mocked(Database).mockImplementation(function (this: unknown, dbPath: string) {
        return dbPath === packageDbPath ? packageDb : centralDb;
      } as unknown as typeof Database);
      vi.mocked(fs.existsSync).mockImplementation((candidate: unknown) =>
        String(candidate).includes(".nexiq"),
      );
      await projectManager.openProject(workspacePath);

      const result = (await projectManager.getComponentHierarchy(
        workspacePath,
        "Widget",
      )) as {
        hierarchies: ComponentHierarchyNode[];
        completeness: string;
        partialReason?: string;
      };

      const widget = result.hierarchies[0]!;
      expect(widget.name).toBe("Widget");
      expect(widget.children).toHaveLength(1);
      expect(widget.children[0]!.name).toBe("AppChild");
      expect(widget.children[0]!.status).toBeUndefined();
      // Everything rendered by Widget is defined in the package or root DB.
      expect(result.completeness).toBe("verified");
      expect(result.partialReason).toBeUndefined();
    });

    it("should reuse a cached package DB handle across hierarchy calls", async () => {
      const workspacePath = "/test/workspace";
      const packageDbPath =
        "/test/workspace/.nexiq/packages/components.sqlite";

      const packageDb = createStandaloneDb();
      packageDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-widget",
              entity_id: "ent-widget",
              name: "Widget",
              file: "/src/widget.tsx",
            },
          ]);
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-widget", name: "Widget" });
        }
        return s as unknown as Database.Statement;
      });

      const centralDb = createStandaloneDb();
      centralDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("package_export_index")) {
          s.all.mockReturnValue([{ package_name: "@pkg/components" }]);
        }
        return s as unknown as Database.Statement;
      });

      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("sqlite_master")) {
          s.get.mockReturnValue({ name: "workspace_packages" });
        } else if (sql.includes("FROM workspace_packages")) {
          s.all.mockReturnValue([
            {
              name: "@pkg/components",
              path: "/test/workspace/packages/components",
              db_path: packageDbPath,
            },
          ]);
        }
        return s as unknown as Database.Statement;
      });

      vi.mocked(Database).mockImplementation(function (this: unknown, dbPath: string) {
        return dbPath === packageDbPath ? packageDb : centralDb;
      } as unknown as typeof Database);
      vi.mocked(fs.existsSync).mockImplementation((candidate: unknown) =>
        String(candidate).includes(".nexiq"),
      );
      await projectManager.openProject(workspacePath);

      await projectManager.getComponentHierarchy(workspacePath, "Widget");
      await projectManager.getComponentHierarchy(workspacePath, "Widget");

      const packageOpens = vi
        .mocked(Database)
        .mock.calls.filter(([dbPath]) => dbPath === packageDbPath);
      expect(packageOpens).toHaveLength(1);
      expect(packageDb.close).not.toHaveBeenCalled();

      await projectManager.closeAll();
      expect(packageDb.close).toHaveBeenCalledTimes(1);
    });

    it("should trace a package-local component up to an app-local parent", async () => {
      const workspacePath = "/test/workspace";
      const packageDbPath =
        "/test/workspace/.nexiq/packages/components.sqlite";

      const packageDb = createStandaloneDb();
      packageDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (
          sql.includes("FROM symbols s") &&
          sql.includes("WHERE s.name = ?")
        ) {
          s.all.mockReturnValue([
            {
              id: "sym-widget",
              entity_id: "ent-widget",
              name: "Widget",
              file: "/src/widget.tsx",
            },
          ]);
        } else if (sql.includes("WHERE s.id = (SELECT n FROM id_map")) {
          s.get.mockReturnValue({ id: "sym-widget", name: "Widget" });
        }
        return s as unknown as Database.Statement;
      });

      const centralDb = createStandaloneDb();
      centralDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("package_export_index")) {
          s.all.mockReturnValue([{ package_name: "@pkg/components" }]);
        }
        return s as unknown as Database.Statement;
      });

      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("sqlite_master")) {
          s.get.mockReturnValue({ name: "workspace_packages" });
        } else if (sql.includes("FROM workspace_packages")) {
          s.all.mockReturnValue([
            {
              name: "@pkg/components",
              path: "/test/workspace/packages/components",
              db_path: packageDbPath,
            },
          ]);
        } else if (sql.includes("rel.kind = 'render'")) {
          s.all.mockImplementation((entityId: string) =>
            entityId === "ent-widget"
              ? [
                  {
                    parent_entity_id: "ent-app",
                    parent_name: "App",
                    parent_file: "/app/src/App.tsx",
                  },
                ]
              : [],
          );
        } else if (sql.includes("usage-render-call")) {
          s.all.mockReturnValue([]);
        } else if (sql.includes("SELECT r.*")) {
          s.get.mockReturnValue({
            data_json: JSON.stringify({
              dependencies: [
                {
                  name: "onOpen",
                  value: { type: "ref", name: "openModal", refType: "named" },
                },
              ],
            }),
            line: 12,
            column: 4,
          });
        }
        return s as unknown as Database.Statement;
      });

      vi.mocked(Database).mockImplementation(function (this: unknown, dbPath: string) {
        return dbPath === packageDbPath ? packageDb : centralDb;
      } as unknown as typeof Database);
      vi.mocked(fs.existsSync).mockImplementation((candidate: unknown) =>
        String(candidate).includes(".nexiq"),
      );
      await projectManager.openProject(workspacePath);

      const result = await projectManager.traceDataFlow(
        workspacePath,
        "Widget",
        "onOpen",
        undefined,
        3,
      );

      expect(result.chain?.map((step) => step.component)).toEqual([
        "Widget",
        "App",
      ]);
      // The app-local parent is in the root DB, so the chain is complete.
      expect(result.completeness).toBe("verified");
      expect(result.partialReason).toBeUndefined();
    });
  });

  describe("getSymbolContent backward scan", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      const mockGraph = {
        src: projectPath,
        files: {
          "/src/PostList.tsx": {
            var: {
              "postlist-id": {
                id: "postlist-id",
                name: { type: "identifier" as const, name: "PostList" },
                kind: "component" as const, type: "class" as const,
                loc: { line: 30, column: 1 },
                scope: { start: { line: 30, column: 20 }, end: { line: 50, column: 1 } },
              },
            },
          },
        },
        edges: [],
      };
      vi.mocked(analyzeProject).mockResolvedValue(mockGraph as unknown as JsonData);
      await projectManager.openProject(projectPath);
    });

    it("should scan backward to include Props interface before the component", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const s = createMockStmt();
        if (sql.includes("WHERE s.name = ?")) {
          s.all.mockReturnValue([{
            id: "sym-pl", name: "PostList", file: "/src/PostList.tsx",
            line: 13, column: 1, kind: "component", type: "class",
          }]);
        }
        return s as unknown as Database.Statement;
      });

      const fileContent = [
        'import React from "react";',
        "",
        "export interface Props {",
        "  postListIds: string[];",
        "  channelId: string;",
        "  focusedPostId?: string;",
        "}",
        "",
        "type State = {",
        "  loadingNewerPosts: boolean;",
        "};",
        "",
        "export default class PostList extends React.PureComponent<Props, State> {",
        "  render() { return <div/>; }",
        "}",
      ].join("\n");

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(fileContent);

      const result = await projectManager.getSymbolContent(projectPath, "PostList", undefined, 10);
      if (!Array.isArray(result)) throw new Error("Expected array");
      expect(result[0].content).toBeDefined();
      expect(result[0].content).toContain("interface Props");
      expect(result[0].content).toContain("postListIds");
      expect(result[0].content).toContain("PostList");
    });
  });

  describe("getNodeDetail", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      await projectManager.openProject(projectPath);
    });

    it("returns a symbol detail and caches it", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("FROM symbols s") && sql.includes("JOIN entities")) {
          stmt.get.mockReturnValue({
            id: "n1",
            name: "Button",
            pure_path: "/src/Button.tsx",
            kind: "component",
            componentType: "function",
            line: 4,
            column: 2,
            data_json: '{"extra":true}',
            fileName: "/src/Button.tsx",
          });
        }
        return stmt as unknown as Database.Statement;
      });

      const detail = await projectManager.getNodeDetail(projectPath, "n1");
      expect(detail).toEqual({
        id: "n1",
        name: "Button",
        fileName: "/src/Button.tsx",
        projectPath,
        loc: { line: 4, column: 2 },
        componentType: "function",
        raw: { extra: true },
      });

      const again = await projectManager.getNodeDetail(projectPath, "n1");
      expect(again).toBe(detail);
      const symbolQueries = mockDb.prepare.mock.calls.filter(([sql]) =>
        String(sql).includes("FROM symbols s"),
      );
      expect(symbolQueries).toHaveLength(1);
    });

    it("evicts the oldest detail when the cache is full", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("FROM symbols s") && sql.includes("JOIN entities")) {
          stmt.get.mockReturnValue({
            id: "n",
            name: "Button",
            pure_path: "/src/Button.tsx",
            kind: "component",
            componentType: "function",
            line: 4,
            column: 2,
            data_json: '{"extra":true}',
            fileName: "/src/Button.tsx",
          });
        }
        return stmt as unknown as Database.Statement;
      });

      const project = await projectManager.openProject(projectPath);
      for (let i = 0; i < 300; i++) {
        await projectManager.getNodeDetail(projectPath, `n${i}`);
      }

      expect(project.nodeDetailCache.size).toBe(256);
      expect(project.nodeDetailCache.has("n0")).toBe(false);
      expect(project.nodeDetailCache.has("n43")).toBe(false);
      expect(project.nodeDetailCache.has("n44")).toBe(true);
      expect(project.nodeDetailCache.has("n299")).toBe(true);
    });

    it("falls back to a render detail without raw data", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("FROM renders r")) {
          stmt.get.mockReturnValue({
            id: "r1",
            name: "Button",
            line: 0,
            column: -1,
            data_json: null,
            fileName: "/src/App.tsx",
          });
        }
        return stmt as unknown as Database.Statement;
      });

      const detail = await projectManager.getNodeDetail(projectPath, "r1");
      expect(detail).toEqual({
        id: "r1",
        name: "Button",
        fileName: "/src/App.tsx",
        projectPath,
        loc: { line: 0, column: -1 },
        raw: undefined,
      });
    });

    it("returns null for an unknown node", async () => {
      expect(await projectManager.getNodeDetail(projectPath, "missing")).toBeNull();
    });
  });

  describe("project metadata helpers", () => {
    it("lists open project paths and database data", async () => {
      await projectManager.openProject("/p1");
      await projectManager.openProject("/p2");

      expect(projectManager.getOpenProjectPaths()).toEqual(["/p1", "/p2"]);
      const data = await projectManager.getDatabaseData("/p1");
      expect(data).toEqual({
        files: [],
        entities: [],
        scopes: [],
        symbols: [],
        renders: [],
        exports: [],
        relations: [],
      });
    });

    it("indexes a subproject open separately from its root", async () => {
      await projectManager.openProject("/root", "packages/app");
      expect(projectManager.getProject("/root", "packages/app")).toBeDefined();
      expect(projectManager.getProject("/root")).toBeUndefined();
    });

    it("deduplicates extensions across open projects", async () => {
      const configs = new Map([
        ["/a/nexiq.config.json", "/a"],
        ["/b/nexiq.config.json", "/b"],
      ]);
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => configs.has(String(p)),
      );
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ extensions: ["@nexiq/test-extension"] }),
      );

      await projectManager.openProject("/a");
      await projectManager.openProject("/b");

      expect(projectManager.getAllExtensions().map((e) => e.id)).toEqual([
        "test-ext",
      ]);
    });
  });

  describe("idle eviction and health checks", () => {
    it("evicts the least recently used project past the limit", async () => {
      await projectManager.openProject("/p1");
      await projectManager.openProject("/p2");
      await projectManager.openProject("/p3");
      projectManager.getProject("/p1")!.lastUsedAt = 100;
      projectManager.getProject("/p2")!.lastUsedAt = 200;
      projectManager.getProject("/p3")!.lastUsedAt = 300;

      await projectManager.openProject("/p4");

      expect(projectManager.getProject("/p1")).toBeUndefined();
      expect(projectManager.getProject("/p2")).toBeDefined();
      expect(projectManager.getProject("/p3")).toBeDefined();
      expect(projectManager.getProject("/p4")).toBeDefined();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Closing idle project /p1"),
      );
    });

    it("re-opens a project whose database handle is broken", async () => {
      const subscription = { unsubscribe: vi.fn() };
      vi.mocked(watcher.subscribe).mockResolvedValue(
        subscription as unknown as watcher.AsyncSubscription,
      );
      const first = await projectManager.openProject("/broken");
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p) === first.sqlitePath,
      );
      let probeSkipped = false;
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql === "SELECT 1" && !probeSkipped) {
          probeSkipped = true;
          stmt.get.mockImplementation(() => {
            throw new Error("database is locked");
          });
        }
        return stmt as unknown as Database.Statement;
      });

      const reopened = await projectManager.openProject("/broken");

      expect(reopened).not.toBe(first);
      expect(subscription.unsubscribe).toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Database handle broken"),
        expect.any(Error),
      );
    });
  });

  describe("getRelations", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      await projectManager.openProject(projectPath);
    });

    const relationRow = {
      kind: "render",
      line: null,
      column: null,
      data_json: null,
      other_id: "other-1",
      other_name: null,
      file: "/src/App.tsx",
      other_kind: "component",
      other_type: "function",
    };

    const primeRelations = (symbol: unknown) => {
      const alls: { args: unknown[]; sql: string }[] = [];
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("FROM symbols s") && sql.includes("WHERE s.id =")) {
          stmt.get.mockReturnValue(symbol);
        } else if (sql.includes("FROM relations r")) {
          stmt.all = vi.fn((...args: unknown[]) => {
            alls.push({ args, sql });
            return [relationRow];
          }) as unknown as typeof stmt.all;
        }
        return stmt as unknown as Database.Statement;
      });
      return alls;
    };

    it("maps outgoing and incoming relations in both directions", async () => {
      primeRelations({ id: "sym-1", name: "Button", entity_id: "entity-1" });

      const result = (await projectManager.getRelations(
        projectPath,
        "sym-1",
      )) as unknown as {
        totalOutgoing: number;
        totalIncoming: number;
        outgoing?: Record<string, unknown>[];
        incoming?: Record<string, unknown>[];
      };

      expect(result.totalOutgoing).toBe(1);
      expect(result.totalIncoming).toBe(1);
      if ("outgoing" in result && result.outgoing) {
        expect(result.outgoing[0]).toMatchObject({
          kind: "render",
          toId: "other-1",
          toName: "anonymous",
        });
      }
      if ("incoming" in result && result.incoming) {
        expect(result.incoming[0]).toMatchObject({
          fromId: "other-1",
          fromName: "anonymous",
        });
      }
    });

    it("filters by direction and kind", async () => {
      const alls = primeRelations({
        id: "sym-1",
        name: "Button",
        entity_id: "entity-1",
      });

      const result = (await projectManager.getRelations(
        projectPath,
        "sym-1",
        undefined,
        "import",
        "outgoing",
      )) as unknown as { totalIncoming: number };

      expect(result.totalIncoming).toBe(0);
      expect("incoming" in result).toBe(false);
      expect(alls).toHaveLength(1);
      expect(alls[0]!.sql).toContain("AND r.kind = ?");
      expect(alls[0]!.args).toEqual(["entity-1", "import"]);
    });

    it("returns an error when the symbol is missing", async () => {
      primeRelations(undefined);
      const result = await projectManager.getRelations(projectPath, "nope");
      expect(result).toEqual({ error: 'Symbol "nope" not found.' });
    });
  });

  describe("searchWorkspaceSymbol", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      await projectManager.openProject(projectPath);
    });

    it("reports when no workspace database exists", async () => {
      const result = await projectManager.searchWorkspaceSymbol(
        projectPath,
        "Button",
      );
      expect(result).toMatchObject({ found: false, matches: [] });
      if ("note" in result) expect(result.note).toContain("No workspace database");
    });

    it("maps export-index matches and forwards the package filter", async () => {
      vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) =>
        String(p).includes(".nexiq/workspace.sqlite"),
      );
      const allCalls: unknown[][] = [];
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("FROM package_export_index")) {
          stmt.all = vi.fn((...args: unknown[]) => {
            allCalls.push(args);
            return [
              {
                export_name: "Button",
                export_type: "function",
                export_kind: "component",
                package_name: "@nexiq/ui",
                file_path: "packages/ui/src/Button.tsx",
                is_default: 1,
              },
            ];
          }) as unknown as typeof stmt.all;
        } else if (sql.includes("COUNT(*) as cnt")) {
          stmt.get.mockReturnValue({ cnt: 2 });
        }
        return stmt as unknown as Database.Statement;
      });

      const result = (await projectManager.searchWorkspaceSymbol(
        projectPath,
        "Button",
        undefined,
        "@nexiq/ui",
      )) as unknown as {
        found: boolean;
        totalPackagesSearched: { cnt: number };
        matches: Array<Record<string, unknown>>;
      };

      expect(result.found).toBe(true);
      expect(result.totalPackagesSearched).toEqual({ cnt: 2 });
      expect(result.matches[0]).toMatchObject({
        exportName: "Button",
        packageName: "@nexiq/ui",
        isDefault: true,
      });
      expect(allCalls[0]).toEqual(["Button", "%Button%", "@nexiq/ui"]);
    });
  });

  describe("getPackageImports", () => {
    const projectPath = "/test/project";

    beforeEach(async () => {
      await projectManager.openProject(projectPath);
    });

    it("maps local imports, including rows without metadata", async () => {
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("e.kind = 'import'")) {
          stmt.all.mockReturnValue([
            {
              name: "Button",
              data_json: JSON.stringify({
                importedName: "Button",
                source: "./Button",
                type: "named",
              }),
              line: 3,
              column: 10,
            },
            { name: "React", data_json: null, line: 1, column: 1 },
          ]);
        }
        return stmt as unknown as Database.Statement;
      });

      const result = await projectManager.getPackageImports(
        projectPath,
        "/src/App.tsx",
      );

      expect(result.totalImports).toBe(2);
      expect(result.imports[0]).toMatchObject({
        localName: "Button",
        importedName: "Button",
        sourceModule: "./Button",
        importType: "named",
      });
      expect(result.imports[1]).toMatchObject({
        localName: "React",
        importedName: null,
        sourceModule: null,
        importType: "named",
      });
    });

    it("enriches imports from the workspace deferred-import table", async () => {
      vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) =>
        String(p).includes(".nexiq/workspace.sqlite"),
      );
      mockDb.prepare.mockImplementation((sql: string) => {
        const stmt = createMockStmt();
        if (sql.includes("e.kind = 'import'")) {
          stmt.all.mockReturnValue([
            { name: "Button", data_json: null, line: 3, column: 10 },
          ]);
        } else if (sql.includes("FROM deferred_external_imports")) {
          stmt.all.mockReturnValue([
            {
              source_module: "@nexiq/ui",
              source_package_name: "@nexiq/ui",
              source_subpath: "src/Button",
              imported_name: "Button",
              import_type: "named",
              local_name: "Button",
            },
          ]);
        }
        return stmt as unknown as Database.Statement;
      });

      const result = await projectManager.getPackageImports(
        projectPath,
        "/src/App.tsx",
      );
      expect(result.imports[0]).toMatchObject({
        resolvedToPackage: "@nexiq/ui",
        sourceSubpath: "src/Button",
      });
    });
  });

  describe("checkProjectStatus", () => {
    const noWorkspacePatterns = () => {
      vi.mocked(getWorkspacePatterns).mockReturnValue([]);
    };

    it("returns defaults when no project markers exist", async () => {
      noWorkspacePatterns();
      expect(await projectManager.checkProjectStatus("/empty")).toEqual({
        hasConfig: false,
        isMonorepo: false,
        projectType: "unknown",
        config: null,
        subProjects: [],
      });
    });

    it("reads config, workspace globs and the vite marker", async () => {
      noWorkspacePatterns();
      vi.mocked(getWorkspacePatterns).mockReturnValue(["packages/*"]);
      vi.mocked(discoverWorkspacePackages).mockResolvedValue([
        {
          name: "@nexiq/ui",
          path: "/mono/packages/ui",
          packageJsonPath: "/mono/packages/ui/package.json",
        },
      ]);
      vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) =>
        ["/mono/nexiq.config.json", "/mono/vite.config.ts"].includes(String(p)),
      );
      vi.mocked(fs.readFileSync).mockReturnValue('{"ignorePatterns":["dist"]}');

      const status = await projectManager.checkProjectStatus("/mono");

      expect(status.hasConfig).toBe(true);
      expect(status.config).toEqual({ ignorePatterns: ["dist"] });
      expect(status.isMonorepo).toBe(true);
      expect(status.projectType).toBe("vite");
      expect(status.subProjects).toEqual([
        { name: "@nexiq/ui", path: "/mono/packages/ui" },
      ]);
      expect(discoverWorkspacePackages).toHaveBeenCalledWith("/mono");
    });

    it("detects npm workspaces and the next marker", async () => {
      noWorkspacePatterns();
      vi.mocked(fs.existsSync).mockImplementation((p: string | fs.PathLike) =>
        ["/mono/package.json", "/mono/next.config.js"].includes(String(p)),
      );
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ workspaces: ["packages/*"] }),
      );

      const status = await projectManager.checkProjectStatus("/mono");
      expect(status.isMonorepo).toBe(true);
      expect(status.projectType).toBe("next");
      expect(discoverWorkspacePackages).not.toHaveBeenCalled();
    });

    it("keeps going when the config cannot be parsed", async () => {
      noWorkspacePatterns();
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p) === "/mono/nexiq.config.json",
      );
      vi.mocked(fs.readFileSync).mockReturnValue("{not json");

      const status = await projectManager.checkProjectStatus("/mono");
      expect(status.hasConfig).toBe(true);
      expect(status.config).toBeNull();
      expect(console.error).toHaveBeenCalledWith(
        "Error reading config",
        expect.any(Error),
      );
    });
  });

  describe("saveProjectConfig", () => {
    it("writes a new config file", async () => {
      const saved = await projectManager.saveProjectConfig("/p", {
        ignorePatterns: ["dist"],
      });
      expect(saved).toBe(true);
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        "/p/nexiq.config.json",
        JSON.stringify({ ignorePatterns: ["dist"] }, null, 2),
      );
    });

    it("clears cached json when ignore patterns change", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ ignorePatterns: ["dist"] }),
      );
      vi.mocked(fs.readdirSync).mockReturnValue([
        "a.json",
        "b.sqlite",
      ] as unknown as ReturnType<typeof fs.readdirSync>);

      await projectManager.saveProjectConfig("/p", {
        ignorePatterns: ["build"],
      });

      expect(fs.unlinkSync).toHaveBeenCalledWith(
        path.join("/p", ".nexiq", "cache", "a.json"),
      );
      expect(fs.unlinkSync).toHaveBeenCalledTimes(1);
    });

    it("returns false when the cache directory cannot be read", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue("{}");
      vi.mocked(fs.readdirSync).mockImplementation(() => {
        throw new Error("EACCES");
      });

      expect(
        await projectManager.saveProjectConfig("/p", { ignorePatterns: [] }),
      ).toBe(false);
      expect(console.error).toHaveBeenCalledWith(
        "Error saving config:",
        expect.any(Error),
      );
    });

    it("tolerates an unreadable previous config", async () => {
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p) === "/p/nexiq.config.json",
      );
      vi.mocked(fs.readFileSync).mockReturnValue("{broken");

      expect(
        await projectManager.saveProjectConfig("/p", { ignorePatterns: [] }),
      ).toBe(true);
      expect(console.error).toHaveBeenCalledWith(
        "Failed to read old config",
        expect.any(Error),
      );
    });
  });

  describe("git tools", () => {
    it("maps git status", async () => {
      mockGit.status.mockResolvedValue({
        current: "main",
        tracking: "origin/main",
        detached: false,
        files: [{ path: "a.ts", index: "M", working_dir: " " }],
        staged: ["a.ts"],
      });

      expect(await projectManager.gitStatus("/repo")).toEqual({
        current: "main",
        tracking: "origin/main",
        detached: false,
        files: [{ path: "a.ts", index: "M", working_dir: " " }],
        staged: ["a.ts"],
      });
    });

    it("maps git log with a numeric limit", async () => {
      const commit = {
        hash: "abc",
        date: "2026-01-01",
        message: "feat: x",
        author_name: "Ada",
        author_email: "ada@example.com",
      };
      mockGit.log.mockResolvedValue({ all: [commit] });

      expect(await projectManager.gitLog("/repo", 5)).toEqual([commit]);
      expect(mockGit.log).toHaveBeenCalledWith({ maxCount: 5 });
    });

    it("maps git log with a path filter and default limit", async () => {
      mockGit.log.mockResolvedValue({ all: [] });
      await projectManager.gitLog("/repo", { path: "src/a.ts" });
      expect(mockGit.log).toHaveBeenCalledWith({
        maxCount: 50,
        file: "src/a.ts",
      });
    });

    it("routes git diff variants to diff and show", async () => {
      mockGit.diff.mockResolvedValue("");
      mockGit.show.mockResolvedValue("");

      await projectManager.gitDiff("/repo", {
        baseCommit: "base",
        commit: "head",
        file: "/a.ts",
      });
      expect(mockGit.diff).toHaveBeenCalledWith(["base", "head", "--", "a.ts"]);

      await projectManager.gitDiff("/repo", { commit: "head", file: "a.ts" });
      expect(mockGit.show).toHaveBeenCalledWith(["head", "--", "a.ts"]);

      await projectManager.gitDiff("/repo", { staged: true, file: "a.ts" });
      expect(mockGit.diff).toHaveBeenCalledWith(["--staged", "--", "a.ts"]);

      await projectManager.gitDiff("/repo", {});
      expect(mockGit.diff).toHaveBeenCalledWith([]);
    });

    it("returns a cached commit analysis without re-analysing", async () => {
      mockGit.revparse.mockResolvedValue("abc123");
      vi.mocked(fs.existsSync).mockReturnValue(true);

      const result = await projectManager.gitAnalyzeCommit("/repo", "HEAD");
      expect(result).toEqual({
        sqlitePath: path.join(
          "/repo",
          ".nexiq",
          "cache",
          "commits",
          "abc123.sqlite",
        ),
      });
      expect(analyzeProject).not.toHaveBeenCalled();
    });

    it("analyses an uncached commit with config ignore patterns", async () => {
      mockGit.revparse.mockResolvedValue("abc123");
      const removeCallback = vi.fn();
      tmpDirSync.mockReturnValue({ name: "/tmp/nexiq-commit", removeCallback });
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p) === "/repo/nexiq.config.json",
      );
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ ignorePatterns: ["dist"] }),
      );

      const result = await projectManager.gitAnalyzeCommit("/repo", "HEAD");

      expect(result.sqlitePath).toContain("abc123.sqlite");
      expect(analyzeProject).toHaveBeenCalledWith(
        "/tmp/nexiq-commit",
        undefined,
        ["dist"],
        result.sqlitePath,
      );
      expect(removeCallback).toHaveBeenCalled();
    });

    it("prunes commit caches beyond the newest entries", async () => {
      mockGit.revparse.mockResolvedValue("abc123");
      tmpDirSync.mockReturnValue({
        name: "/tmp/nexiq-commit",
        removeCallback: vi.fn(),
      });
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const mtimes: Record<string, number> = {
        "a.sqlite": 500,
        "b.sqlite": 400,
        "c.sqlite": 300,
        "d.sqlite": 200,
        "e.sqlite": 100,
      };
      vi.mocked(fs.readdirSync).mockImplementation((() => [
        "a.sqlite",
        "b.sqlite",
        "c.sqlite",
        "d.sqlite",
        "e.sqlite",
        "notes.txt",
      ]) as never);
      vi.mocked(fs.statSync).mockImplementation(
        ((p: string) => ({
          mtimeMs: mtimes[path.basename(p)] ?? 0,
        })) as never,
      );
      vi.stubEnv("NEXIQ_COMMIT_CACHE_KEEP", "3");
      try {
        await projectManager.gitAnalyzeCommit("/repo", "HEAD");
      } finally {
        vi.unstubAllEnvs();
      }

      const commitsDir = path.join("/repo", ".nexiq", "cache", "commits");
      const removed = vi
        .mocked(fs.rmSync)
        .mock.calls.map(([target]) => String(target));
      expect(removed).toContain(path.join(commitsDir, "d.sqlite"));
      expect(removed).toContain(path.join(commitsDir, "d.sqlite-wal"));
      expect(removed).toContain(path.join(commitsDir, "e.sqlite"));
      expect(removed).toContain(path.join(commitsDir, "e.sqlite-shm"));
      expect(removed).not.toContain(path.join(commitsDir, "a.sqlite"));
      expect(removed).not.toContain(path.join(commitsDir, "c.sqlite"));
    });

    it("prunes cache DBs beyond the newest entries per basename, preserving the open DB (#307)", () => {
      const cacheDir = "/repo/.nexiq/cache";
      const mtimes: Record<string, number> = {
        "large-aaaaaaaa.sqlite": 500,
        "large-bbbbbbbb.sqlite": 400,
        "large-cccccccc.sqlite": 300,
        "large-dddddddd.sqlite": 200,
        // Oldest, but it is the DB being preserved: must survive.
        "large-eeeeeeee.sqlite": 100,
        "mid-11111111.sqlite": 600,
        "mid-22222222.sqlite": 50,
        "central.sqlite": 1000,
      };
      vi.mocked(fs.readdirSync).mockImplementation((() => [
        ...Object.keys(mtimes),
        "notes.txt",
      ]) as never);
      vi.mocked(fs.statSync).mockImplementation(
        ((p: string) => ({
          mtimeMs: mtimes[path.basename(p)] ?? 0,
        })) as never,
      );
      vi.mocked(fs.rmSync).mockClear();

      pruneCacheDbs(cacheDir, path.join(cacheDir, "large-eeeeeeee.sqlite"));

      const removed = vi
        .mocked(fs.rmSync)
        .mock.calls.map(([target]) => String(target));
      // large group keeps newest 2 (aaaaaaaa, bbbbbbbb) + preserved eeeeeeee.
      expect(removed).toContain(path.join(cacheDir, "large-cccccccc.sqlite"));
      expect(removed).toContain(
        path.join(cacheDir, "large-cccccccc.sqlite-wal"),
      );
      expect(removed).toContain(path.join(cacheDir, "large-dddddddd.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "large-aaaaaaaa.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "large-bbbbbbbb.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "large-eeeeeeee.sqlite"));
      // Other basename group unaffected (both within keep=2).
      expect(removed).not.toContain(path.join(cacheDir, "mid-11111111.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "mid-22222222.sqlite"));
      // Non-matching names are never touched.
      expect(removed).not.toContain(path.join(cacheDir, "central.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "notes.txt"));
    });

    it("pruneCacheDbs never throws on an unreadable cache dir (#307)", () => {
      vi.mocked(fs.readdirSync).mockImplementation((() => {
        throw new Error("boom");
      }) as never);
      expect(() => pruneCacheDbs("/repo/.nexiq/cache")).not.toThrow();
    });

    it("keeps preserved entries outside the keep budget including additional live DBs (#309)", () => {
      const cacheDir = "/repo/.nexiq/cache";
      const mtimes: Record<string, number> = {
        "large-aaaaaaaa.sqlite": 500, // preserved, among newest
        "large-bbbbbbbb.sqlite": 400,
        "large-cccccccc.sqlite": 300,
        "large-dddddddd.sqlite": 200,
        "large-eeeeeeee.sqlite": 100, // preserved via additional paths
      };
      vi.mocked(fs.readdirSync).mockImplementation((() => [
        ...Object.keys(mtimes),
      ]) as never);
      vi.mocked(fs.statSync).mockImplementation(
        ((p: string) => ({
          mtimeMs: mtimes[path.basename(p)] ?? 0,
        })) as never,
      );
      vi.mocked(fs.rmSync).mockClear();

      pruneCacheDbs(cacheDir, path.join(cacheDir, "large-aaaaaaaa.sqlite"), [
        path.join("/other/cache/large-eeeeeeee.sqlite"),
      ]);

      const removed = vi
        .mocked(fs.rmSync)
        .mock.calls.map(([target]) => String(target));
      // Preserved entries do not consume keep slots: newest 2 non-preserved
      // (bbbbbbbb, cccccccc) plus both preserved entries survive.
      expect(removed).toContain(path.join(cacheDir, "large-dddddddd.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "large-aaaaaaaa.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "large-bbbbbbbb.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "large-cccccccc.sqlite"));
      expect(removed).not.toContain(path.join(cacheDir, "large-eeeeeeee.sqlite"));
    });

    it("skips eviction when a candidate has a recent -wal, and evicts on an old one (#309)", () => {
      const cacheDir = "/repo/.nexiq/cache";
      const now = Date.now();
      const mtimes: Record<string, number> = {
        "large-aaaaaaaa.sqlite": 500,
        "large-bbbbbbbb.sqlite": 400,
        "large-cccccccc.sqlite": 300,
        "large-dddddddd.sqlite": 200,
        "large-eeeeeeee.sqlite": 100,
        "large-cccccccc.sqlite-wal": now,
        "large-dddddddd.sqlite-wal": now - 120_000,
      };
      vi.mocked(fs.readdirSync).mockImplementation((() => [
        ...Object.keys(mtimes).filter((name) => !name.endsWith("-wal")),
      ]) as never);
      vi.mocked(fs.statSync).mockImplementation(
        ((p: string) => {
          const name = path.basename(p);
          if (name === "large-eeeeeeee.sqlite-wal") {
            throw new Error("ENOENT");
          }
          return { mtimeMs: mtimes[name] ?? 0 };
        }) as never,
      );
      vi.mocked(fs.rmSync).mockClear();

      pruneCacheDbs(cacheDir);

      const removed = vi
        .mocked(fs.rmSync)
        .mock.calls.map(([target]) => String(target));
      // Recent WAL looks live: cccccccc survives despite being beyond keep.
      expect(removed).not.toContain(path.join(cacheDir, "large-cccccccc.sqlite"));
      // Old WAL does not block eviction.
      expect(removed).toContain(path.join(cacheDir, "large-dddddddd.sqlite"));
      // Missing WAL is treated as inactive.
      expect(removed).toContain(path.join(cacheDir, "large-eeeeeeee.sqlite"));
    });

    it("skips entries whose stat fails and continues sweeping after an rm failure (#309)", () => {
      const cacheDir = "/repo/.nexiq/cache";
      const mtimes: Record<string, number> = {
        "large-aaaaaaaa.sqlite": 500,
        "large-bbbbbbbb.sqlite": 400,
        "large-cccccccc.sqlite": 300,
        "large-dddddddd.sqlite": 200,
      };
      vi.mocked(fs.readdirSync).mockImplementation((() => [
        "bad-11111111.sqlite",
        ...Object.keys(mtimes),
      ]) as never);
      vi.mocked(fs.statSync).mockImplementation(
        ((p: string) => {
          if (path.basename(p) === "bad-11111111.sqlite") {
            throw new Error("EACCES");
          }
          return { mtimeMs: mtimes[path.basename(p)] ?? 0 };
        }) as never,
      );
      vi.mocked(fs.rmSync).mockClear();
      vi.mocked(fs.rmSync).mockImplementation(((target: string) => {
        if (String(target).includes("large-cccccccc.sqlite")) {
          throw new Error("EISDIR");
        }
      }) as never);
      try {
        expect(() => pruneCacheDbs(cacheDir)).not.toThrow();
        const removed = vi
          .mocked(fs.rmSync)
          .mock.calls.map(([target]) => String(target));
        expect(removed).not.toContain(path.join(cacheDir, "bad-11111111.sqlite"));
        expect(removed).toContain(path.join(cacheDir, "large-cccccccc.sqlite"));
        // Sweep continues to later entries after the cccccccc rm failure.
        expect(removed).toContain(path.join(cacheDir, "large-dddddddd.sqlite"));
        expect(removed).not.toContain(path.join(cacheDir, "large-aaaaaaaa.sqlite"));
        expect(removed).not.toContain(path.join(cacheDir, "large-bbbbbbbb.sqlite"));
      } finally {
        vi.mocked(fs.rmSync).mockReset();
      }
    });

    it("scopes a subproject commit analysis to its subdirectory", async () => {
      mockGit.revparse.mockResolvedValue("abc123");
      const removeCallback = vi.fn();
      tmpDirSync.mockReturnValue({ name: "/tmp/nexiq-commit", removeCallback });
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await projectManager.gitAnalyzeCommit(
        "/repo",
        "HEAD",
        "packages/app",
      );

      expect(result.sqlitePath).toContain("abc123-packages_app.sqlite");
      expect(analyzeProject).toHaveBeenCalledWith(
        path.join("/tmp/nexiq-commit", "packages/app"),
        undefined,
        undefined,
        result.sqlitePath,
      );
      expect(removeCallback).toHaveBeenCalled();
    });
  });

  describe("getProjectIcon", () => {
    it("inlines a local icon with the right mime type", async () => {
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p) === "/repo/logo.svg",
      );
      vi.mocked(fs.readFileSync).mockReturnValue(Buffer.from("svg"));

      expect(await projectManager.getProjectIcon("/repo")).toBe(
        `data:image/svg+xml;base64,${Buffer.from("svg").toString("base64")}`,
      );
    });

    it("falls back to the GitHub owner avatar from the git remote", async () => {
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p) === "/repo/.git",
      );
      mockGit.getRemotes.mockResolvedValue([
        { name: "origin", refs: { fetch: "https://github.com/acme/repo.git" } },
      ]);

      expect(await projectManager.getProjectIcon("/repo")).toBe(
        "https://github.com/acme.png",
      );
    });

    it("returns null without a local icon or remote", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(await projectManager.getProjectIcon("/repo")).toBeNull();
    });

    it("returns null when the icon cannot be read", async () => {
      vi.mocked(fs.existsSync).mockImplementation(
        (p: string | fs.PathLike) => String(p) === "/repo/favicon.ico",
      );
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error("EACCES");
      });

      expect(await projectManager.getProjectIcon("/repo")).toBeNull();
      expect(console.error).toHaveBeenCalledWith(
        "Failed to get project icon",
        expect.any(Error),
      );
    });
  });

  describe("file mutation tools", () => {
    it("writes a file relative to the project root", async () => {
      expect(
        await projectManager.writeFile("/repo", "/src/a.ts", "content"),
      ).toBe(true);
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        "/repo/src/a.ts",
        "content",
        "utf-8",
      );
    });

    it("rejects paths outside the project root", async () => {
      await expect(
        projectManager.writeFile("/repo", "../outside.ts", "x"),
      ).rejects.toThrow("Path is outside of project root");
      await expect(
        projectManager.replaceFileContent("/repo", "../a.ts", "a", "b"),
      ).rejects.toThrow("Path is outside of project root");
      await expect(
        projectManager.multiReplaceFileContent("/repo", "../a.ts", []),
      ).rejects.toThrow("Path is outside of project root");
    });

    it("returns false when writing fails", async () => {
      vi.mocked(fs.writeFileSync).mockImplementation(() => {
        throw new Error("EACCES");
      });
      expect(await projectManager.writeFile("/repo", "a.ts", "x")).toBe(false);
    });

    it("replaces one occurrence in an existing file", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue("const a = 1;\nconst b = 1;");

      expect(
        await projectManager.replaceFileContent("/repo", "a.ts", "= 1", "= 2"),
      ).toBe(true);
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        "/repo/a.ts",
        "const a = 2;\nconst b = 1;",
        "utf-8",
      );
    });

    it("fails replacement when the file or old string is missing", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      await expect(
        projectManager.replaceFileContent("/repo", "a.ts", "a", "b"),
      ).rejects.toThrow("File not found");

      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue("content");
      await expect(
        projectManager.replaceFileContent("/repo", "a.ts", "missing", "b"),
      ).rejects.toThrow("Old string not found");
    });

    it("applies every multi-replacement", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue("a b c");

      expect(
        await projectManager.multiReplaceFileContent("/repo", "a.ts", [
          { oldString: "a", newString: "A" },
          { oldString: "c", newString: "C" },
        ]),
      ).toBe(true);
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        "/repo/a.ts",
        "A b C",
        "utf-8",
      );
    });

    it("aborts multi-replacement when a pattern is missing", async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue("a");

      await expect(
        projectManager.multiReplaceFileContent("/repo", "a.ts", [
          { oldString: "a", newString: "A" },
          { oldString: "missing", newString: "B" },
        ]),
      ).rejects.toThrow("Old string not found");
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });
  });

  describe("runShellCommand", () => {
    it("rejects restricted commands", async () => {
      await expect(
        projectManager.runShellCommand("/repo", "rm -rf /"),
      ).rejects.toThrow("restricted");
    });

    it("returns stdout and stderr on success", async () => {
      execPromisifiedMock.mockResolvedValueOnce({ stdout: "hi", stderr: "" });
      await expect(
        projectManager.runShellCommand("/repo", "echo hi"),
      ).resolves.toEqual({ stdout: "hi", stderr: "", exitCode: 0 });
    });

    it("captures the failure output and exit code", async () => {
      execPromisifiedMock.mockRejectedValueOnce({
        message: "command failed",
        stdout: "out",
        stderr: "err",
        code: 2,
      });
      await expect(
        projectManager.runShellCommand("/repo", "false"),
      ).resolves.toEqual({
        error: "command failed",
        stdout: "out",
        stderr: "err",
        exitCode: 2,
      });
    });
  });

  it("kills active analysis children on closeAll", async () => {
    const kill = vi.fn();
    (
      projectManager as unknown as {
        activeChildren: Set<{ kill: (signal: string) => void }>;
      }
    ).activeChildren.add({ kill });
    await projectManager.closeAll();
    expect(kill).toHaveBeenCalledWith("SIGTERM");
  });
});

describe("ProjectManager.runRouteScanners (workspace mode)", () => {
  it("scans each workspace package DB plus the root DB, once each", async () => {
    const fsActual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const osActual = await vi.importActual<typeof import("node:os")>("node:os");
    const mod = await vi.importActual<Record<string, unknown>>(
      "better-sqlite3",
    );
    const DatabaseActual = mod["default"] as unknown as typeof Database;
    const tmpDir = fsActual.mkdtempSync(
      path.join(osActual.tmpdir(), "nexiq-routes-"),
    );
    const pkgAPath = path.join(tmpDir, "pkg-a.sqlite");
    const pkgBPath = path.join(tmpDir, "pkg-b.sqlite");
    fsActual.writeFileSync(pkgAPath, "");
    fsActual.writeFileSync(pkgBPath, "");

    const scannedRoots: string[] = [];
    const contextDbs: Database.Database[] = [];
    const scanner: RouteScanner = {
      id: "fake-scanner",
      framework: "react-router",
      async scan(ctx: RouteScanContext) {
        scannedRoots.push(ctx.projectRoot);
        contextDbs.push(ctx.db);
        ctx.db.exec(
          "CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, path TEXT)",
        );
        ctx.db
          .prepare("INSERT INTO routes (id, path) VALUES (?, ?)")
          .run(`r:${ctx.projectRoot}`, ctx.projectRoot);
      },
    };

    const rootDb = new DatabaseActual(":memory:");
    // ProjectInfo.db is a SqliteDB wrapper; runRouteScanners only touches .db.
    const rootSqlite = { db: rootDb } as unknown as SqliteDB;
    const project = {
      projectPath: tmpDir,
      db: rootSqlite,
      sqlitePath: ":memory:",
      workspacePackageRows: [
        { name: "pkg-a", path: path.join(tmpDir, "pkg-a"), db_path: pkgAPath },
        { name: "pkg-b", path: path.join(tmpDir, "pkg-b"), db_path: pkgBPath },
        // Same file as an earlier row and as the root DB: deduplicated.
        { name: "dup", path: tmpDir, db_path: pkgAPath },
        // Nonexistent file: skipped without crashing.
        {
          name: "missing",
          path: path.join(tmpDir, "missing"),
          db_path: path.join(tmpDir, "missing.sqlite"),
        },
      ],
      extensions: [{ id: "fake-ext", routeScanner: scanner }],
    } as unknown as ProjectInfo;

    // Delegate to the real fs: the beforeEach mock reports every path as
    // existing, which would make better-sqlite3 create the "missing" file.
    vi.mocked(fs.existsSync).mockImplementation(
      (p: string | fs.PathLike) => fsActual.existsSync(p),
    );

    // projectManager.ts also sees the module-mocked better-sqlite3, so hand
    // it real handles for the two package DBs via mockImplementationOnce.
    vi.mocked(Database)
      .mockImplementationOnce(
        function () {
          return new DatabaseActual(pkgAPath) as unknown as Database.Database;
        },
      )
      .mockImplementationOnce(
        function () {
          return new DatabaseActual(pkgBPath) as unknown as Database.Database;
        },
      );

    const projectManager = new ProjectManager();
    const host = projectManager as unknown as {
      runRouteScanners(
        project: ProjectInfo,
        options: { projectRoot: string; analysisPaths?: string[] },
      ): Promise<void>;
    };
    const errs: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errs.push(a);
    });
    try {
      await host.runRouteScanners(project, { projectRoot: tmpDir });
      spy.mockRestore();

      expect(scannedRoots).toEqual([tmpDir, path.join(tmpDir, "pkg-a"), path.join(tmpDir, "pkg-b")]);
      // Rows were written to each package DB (writable handles, not the
      // read-only ones from packageDbHandle).
      const expectedByDbPath = new Map<string, string>([
        [pkgAPath, path.join(tmpDir, "pkg-a")],
        [pkgBPath, path.join(tmpDir, "pkg-b")],
      ]);
      for (const [dbPath, expectedRoot] of expectedByDbPath) {
        const db = new DatabaseActual(dbPath);
        const row = db.prepare("SELECT path FROM routes LIMIT 1").get() as {
          path: string;
        };
        expect(row.path).toBe(expectedRoot);
        db.close();
      }

      // The package DB handles opened for scanning were closed afterwards.
      for (const ctxDb of contextDbs) {
        if (ctxDb === rootDb) continue;
        expect(ctxDb.open).toBe(false);
      }
    } finally {
      spy.mockRestore();
      rootDb.close();
      fsActual.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
