import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_BATCH_BYTES,
  PackageMaster,
  buildBatches,
} from "./packageMaster.ts";
import { PackageJson } from "./db/packageJson.ts";
import { SqliteDB } from "./db/sqlite.ts";
import type { SerialFallback, WorkerPool } from "./workerPool.ts";
import type { WorkspaceWorkerPool } from "./workerPool.ts";
import type {
  AnalyzerWorkerRequest,
  AnalyzerWorkerResponse,
  WorkerSessionConfig,
} from "./types.ts";

const FILE_NAMES = [
  "src/A.tsx",
  "src/B.tsx",
  "src/C.tsx",
  "src/D.tsx",
  "src/E.tsx",
  "src/F.tsx",
];

function createProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-master-fallback-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fallback-test", version: "1.0.0" }),
  );
  FILE_NAMES.forEach((fileName, index) => {
    fs.writeFileSync(
      path.join(dir, fileName),
      `export const Component${index} = () => <div>${index}</div>;`,
    );
  });
  return dir;
}

interface FakePoolOptions {
  runTask: (task: AnalyzerWorkerRequest) => Promise<AnalyzerWorkerResponse>;
  onFallback?: (fallback: SerialFallback | undefined) => void;
}

function fakeProvider(options: FakePoolOptions): WorkspaceWorkerPool {
  const pool = {
    runTask: options.runTask,
    getStartupMs: () => ({ wall: 0, total: 0 }),
  } as unknown as WorkerPool;
  return {
    acquire: async (
      _sessionConfig: WorkerSessionConfig,
      fallback?: SerialFallback,
    ) => {
      options.onFallback?.(fallback);
      return { pool, reused: true };
    },
  } as unknown as WorkspaceWorkerPool;
}

function createMaster(
  dir: string,
  provider: WorkspaceWorkerPool,
  sqlite?: SqliteDB,
): PackageMaster {
  return new PackageMaster({
    srcDir: dir,
    viteConfigPath: null,
    files: FILE_NAMES,
    packageJson: new PackageJson(dir),
    cacheData: undefined,
    sqlite,
    threads: 2,
    workerPoolProvider: provider,
  });
}

describe("buildBatches", () => {
  const sizes = (values: Record<string, number>) => (filePath: string) =>
    values[filePath] ?? 0;

  it("caps a batch by summed bytes as well as file count", () => {
    const batches = buildBatches(
      ["a.ts", "b.ts", "c.ts", "d.ts"],
      32,
      sizes({ "a.ts": 6, "b.ts": 6, "c.ts": 2, "d.ts": 1 }),
      10,
    );

    expect(batches).toEqual([["a.ts"], ["b.ts", "c.ts", "d.ts"]]);
  });

  it("always keeps a single oversized file in its own batch", () => {
    const batches = buildBatches(
      ["huge.ts", "small.ts"],
      32,
      sizes({ "huge.ts": MAX_BATCH_BYTES * 2, "small.ts": 1 }),
    );

    expect(batches).toEqual([["huge.ts"], ["small.ts"]]);
  });

  it("honours the file-count limit when every file is tiny", () => {
    const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
    const batches = buildBatches(files, 2, () => 1);

    expect(batches).toEqual([["a.ts", "b.ts"], ["c.ts", "d.ts"], ["e.ts"]]);
  });

  it("returns no batches for no files", () => {
    expect(buildBatches([], 32, () => 1)).toEqual([]);
  });
});

describe("PackageMaster worker-pool fallback", () => {
  const tempDirs: string[] = [];
  let previousMinFiles: string | undefined;
  let previousMinPerWorker: string | undefined;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  beforeEach(() => {
    previousMinFiles = process.env["NEXIQ_MIN_FILES_FOR_WORKERS"];
    previousMinPerWorker = process.env["NEXIQ_MIN_FILES_PER_WORKER"];
    process.env["NEXIQ_MIN_FILES_FOR_WORKERS"] = "1";
    process.env["NEXIQ_MIN_FILES_PER_WORKER"] = "1";
    errorSpy.mockClear();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (previousMinFiles === undefined) {
      delete process.env["NEXIQ_MIN_FILES_FOR_WORKERS"];
    } else {
      process.env["NEXIQ_MIN_FILES_FOR_WORKERS"] = previousMinFiles;
    }
    if (previousMinPerWorker === undefined) {
      delete process.env["NEXIQ_MIN_FILES_PER_WORKER"];
    } else {
      process.env["NEXIQ_MIN_FILES_PER_WORKER"] = previousMinPerWorker;
    }
  });

  it("analyzes a failed batch serially instead of reporting every file crashed", async () => {
    const dir = createProject();
    tempDirs.push(dir);
    const provider = fakeProvider({
      runTask: async () => {
        throw Object.assign(new Error("worker died"), {
          code: "ERR_WORKER_OUT_OF_MEMORY",
        });
      },
    });

    const summary = await createMaster(dir, provider).analyzePackage();

    expect(summary.filesSucceeded).toBe(FILE_NAMES.length);
    expect(summary.filesFailed).toBe(0);
    expect(Object.keys(summary.graph.files)).toHaveLength(FILE_NAMES.length);
    for (const fileName of FILE_NAMES) {
      expect(summary.graph.files[`/${fileName}`]).toBeDefined();
    }
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "worker pool died (ERR_WORKER_OUT_OF_MEMORY); falling back to serial analysis for",
      ),
    );
  });

  it("reports skipped files and worker fallbacks in the summary and phases", async () => {
    const dir = createProject();
    tempDirs.push(dir);
    const phases: Array<[string, number]> = [];
    const provider = fakeProvider({
      runTask: async () => {
        throw Object.assign(new Error("worker died"), {
          code: "ERR_WORKER_OUT_OF_MEMORY",
        });
      },
    });
    const master = new PackageMaster({
      srcDir: dir,
      viteConfigPath: null,
      files: FILE_NAMES,
      filesSkippedLarge: 3,
      packageJson: new PackageJson(dir),
      cacheData: undefined,
      sqlite: undefined,
      threads: 2,
      onPhase: (phase, ms) => phases.push([phase, ms]),
      workerPoolProvider: provider,
    });

    const summary = await master.analyzePackage();

    expect(summary.filesSkippedLarge).toBe(3);
    expect(summary.workerFallbacks).toBeGreaterThan(0);
    expect(phases).toContainEqual(["filesSkippedLarge", 3]);
    expect(phases).toContainEqual(["workerFallback", summary.workerFallbacks]);
  });

  it("skips merging batches the pool already analyzed serially", async () => {
    const dir = createProject();
    tempDirs.push(dir);
    let fallback: SerialFallback | undefined;
    const provider = fakeProvider({
      onFallback: (registered) => {
        fallback = registered;
      },
      runTask: async (task) => {
        fallback?.(task.filePaths);
        return {
          type: "batch_result",
          results: [],
          serialFallback: true,
        };
      },
    });

    const summary = await createMaster(dir, provider).analyzePackage();

    expect(summary.filesSucceeded).toBe(FILE_NAMES.length);
    expect(summary.filesFailed).toBe(0);
    expect(Object.keys(summary.graph.files)).toHaveLength(FILE_NAMES.length);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("serializes files missing from a worker response (sqlite merge path)", async () => {
    const dir = createProject();
    tempDirs.push(dir);
    const sqlite = new SqliteDB(path.join(dir, "analysis.sqlite"));
    try {
      const provider = fakeProvider({
        runTask: async () => ({ type: "batch_result", results: [] }),
      });

      const summary = await createMaster(dir, provider, sqlite).analyzePackage();

      expect(summary.filesSucceeded).toBe(FILE_NAMES.length);
      expect(summary.filesFailed).toBe(0);
      expect(Object.keys(summary.graph.files)).toHaveLength(FILE_NAMES.length);
    } finally {
      sqlite.close();
    }
  });

  it("serializes files missing from a worker response (no sqlite)", async () => {
    const dir = createProject();
    tempDirs.push(dir);
    const provider = fakeProvider({
      runTask: async () => ({ type: "batch_result", results: [] }),
    });

    const summary = await createMaster(dir, provider).analyzePackage();

    expect(summary.filesSucceeded).toBe(FILE_NAMES.length);
    expect(summary.filesFailed).toBe(0);
    expect(Object.keys(summary.graph.files)).toHaveLength(FILE_NAMES.length);
  });
});
