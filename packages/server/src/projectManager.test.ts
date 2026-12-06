import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ProjectManager,
  type ComponentHierarchyNode,
  type ProjectInfo,
} from "./projectManager.js";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import type { RouteScanContext, RouteScanner } from "@nexiq/extension-sdk";
import fs from "node:fs";
import path from "node:path";
import * as watcher from "@parcel/watcher";
import { analyzeProject } from "@nexiq/analyser";
import "@nexiq/extension-sdk";
import type { JsonData } from "@nexiq/shared";
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";

import Database from "better-sqlite3";

vi.mock("node:fs");
vi.mock("@parcel/watcher");
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: vi.fn() };
});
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
        if (sql.includes("SELECT s.*, f.path as file, e.line")) {
          s.all.mockReturnValue([{ id: "btn-id", name: "Button" }]);
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
        } else if (sql.includes("SELECT * FROM symbols WHERE id = ?")) {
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
