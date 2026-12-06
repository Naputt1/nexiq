import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "./index.ts";

function createTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

/**
 * Two-package workspace with a cross-package import + render, the smallest
 * shape that exercises the deferred-import pass and the fused streaming
 * merge of centralMaster.
 */
function createMonorepoFixture(prefix: string) {
  const rootDir = createTempDir(prefix);
  const packageDbDir = path.join(rootDir, ".nexiq", "packages");
  const centralDbPath = path.join(rootDir, ".nexiq", "workspace.sqlite");

  writeJson(path.join(rootDir, "package.json"), {
    name: "workspace-root",
    version: "1.0.0",
    private: true,
  });
  fs.writeFileSync(
    path.join(rootDir, "pnpm-workspace.yaml"),
    "packages:\n  - packages/*\n",
  );

  writeJson(path.join(rootDir, "packages", "pkg-b", "package.json"), {
    name: "@workspace/pkg-b",
    version: "1.0.0",
  });
  fs.mkdirSync(path.join(rootDir, "packages", "pkg-b", "src"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(rootDir, "packages", "pkg-b", "src", "index.tsx"),
    "export const Shared = () => <div>shared</div>;",
  );

  writeJson(path.join(rootDir, "packages", "pkg-a", "package.json"), {
    name: "@workspace/pkg-a",
    version: "1.0.0",
    dependencies: {
      "@workspace/pkg-b": "1.0.0",
    },
  });
  fs.mkdirSync(path.join(rootDir, "packages", "pkg-a", "src"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(rootDir, "packages", "pkg-a", "src", "index.tsx"),
    "import { Shared } from '@workspace/pkg-b'; export const App = () => <Shared />;",
  );

  return { rootDir, packageDbDir, centralDbPath };
}

describe("analyzeProject graphOutput modes", () => {
  // fingerPrint embeds a per-run timestamp, so two independent analysis runs
  // of identical sources can never be byte-equal; it is normalized away.
  const stripVolatile = (value: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === "fingerPrint") {
        out[key] = "x";
      } else if (Array.isArray(v)) {
        out[key] = v.map((item) =>
          item && typeof item === "object"
            ? stripVolatile(item as Record<string, unknown>)
            : item,
        );
      } else if (v && typeof v === "object") {
        out[key] = stripVolatile(v as Record<string, unknown>);
      } else {
        out[key] = v;
      }
    }
    return out;
  };

  it("file mode streams a document that deep-equals the memory-mode graph", async () => {
    const memoryRun = createMonorepoFixture("nexiq-graphoutput-mem-");
    const fileRun = createMonorepoFixture("nexiq-graphoutput-file-");
    const outFile = path.join(fileRun.rootDir, "out", "graph.json");

    const memoryGraph = await analyzeProject(memoryRun.rootDir, {
      monorepo: true,
      packageDbDir: memoryRun.packageDbDir,
      centralSqlitePath: memoryRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const fileResult = await analyzeProject(fileRun.rootDir, {
      monorepo: true,
      packageDbDir: fileRun.packageDbDir,
      centralSqlitePath: fileRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "file",
      outFile,
    });

    // The returned shape: no materialized files, count + path reported.
    expect(fileResult.filesOnDisk).toBe(
      Object.keys(memoryGraph.files ?? {}).length,
    );
    expect(fileResult.outFile).toBe(outFile);
    expect(fileResult.files).toEqual({});
    expect(fileResult.edges).toEqual(memoryGraph.edges);
    expect(fileResult.resolve).toEqual(memoryGraph.resolve);

    // The on-disk document is byte-identical to JSON.stringify of the
    // memory-mode graph (modulo src: the two fixture dirs differ by design;
    // and fingerPrint embeds a per-run timestamp, normalized here).
    const onDisk = JSON.parse(fs.readFileSync(outFile, "utf-8"));
    expect(onDisk.src).toBe(fileRun.rootDir);
    expect({
      ...stripVolatile(onDisk as Record<string, unknown>),
      src: memoryGraph.src,
    }).toEqual(stripVolatile(memoryGraph as Record<string, unknown>));
    const normalize = (s: string) =>
      s
        .replace(/"fingerPrint":\s*"[^"]*"/g, '"fingerPrint":"x"')
        .replace(JSON.stringify(fileRun.rootDir), JSON.stringify(memoryRun.rootDir));
    expect(normalize(fs.readFileSync(outFile, "utf-8"))).toBe(
      normalize(JSON.stringify(memoryGraph)),
    );

    // The streamed file count matches the document's files.
    expect(Object.keys(onDisk.files)).toHaveLength(fileResult.filesOnDisk!);
  });

  const extraFiles: Array<[string, string]> = [
    ["pkg-b", "zeta.tsx"],
    ["pkg-b", "alpha.ts"],
    ["pkg-b", "mid.tsx"],
    ["pkg-a", "zzz.ts"],
    ["pkg-a", "mid.ts"],
  ];

  /** Adds several files per package so per-package file order is observable. */
  function addMultiFilePackages(run: {
    rootDir: string;
  }): void {
    for (const [pkg, name] of extraFiles) {
      const identifier = `${pkg}_${name}`.replace(/[^a-zA-Z0-9]/g, "_");
      fs.writeFileSync(
        path.join(run.rootDir, "packages", pkg, "src", name),
        `export const ${identifier} = 1;`,
      );
    }
  }

  /** Runs `fn` with MODE unset, i.e. the non-test (production) remap path. */
  async function withoutTestMode<T>(fn: () => Promise<T>): Promise<T> {
    const prevMode = process.env.MODE;
    process.env.MODE = "production";
    try {
      return await fn();
    } finally {
      if (prevMode === undefined) {
        delete process.env.MODE;
      } else {
        process.env.MODE = prevMode;
      }
    }
  }

  it("memory mode with persist keeps the file-mode key order for multi-file packages", async () => {
    const memoryRun = createMonorepoFixture("nexiq-graphoutput-mem3-");
    const fileRun = createMonorepoFixture("nexiq-graphoutput-file3-");
    addMultiFilePackages(memoryRun);
    addMultiFilePackages(fileRun);

    const outFile = path.join(fileRun.rootDir, "out", "graph.json");
    const memoryGraph = await analyzeProject(memoryRun.rootDir, {
      monorepo: true,
      packageDbDir: memoryRun.packageDbDir,
      centralSqlitePath: memoryRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });
    await analyzeProject(fileRun.rootDir, {
      monorepo: true,
      packageDbDir: fileRun.packageDbDir,
      centralSqlitePath: fileRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "file",
      outFile,
    });

    const normalize = (s: string) =>
      s
        .replace(/"fingerPrint":\s*"[^"]*"/g, '"fingerPrint":"x"')
        .replace(
          JSON.stringify(fileRun.rootDir),
          JSON.stringify(memoryRun.rootDir),
        );
    expect(Object.keys(memoryGraph.files ?? {})).toHaveLength(
      2 + extraFiles.length,
    );
    expect(normalize(fs.readFileSync(outFile, "utf-8"))).toBe(
      normalize(JSON.stringify(memoryGraph)),
    );
  });

  it("production memory mode keeps files without a sqlite round-trip", async () => {
    // Outside MODE=test centralMaster drops nothing for memory output: it
    // keeps each package's graph copy, reads only the persisted path order,
    // and still produces the exact document file mode streams from blobs.
    const memoryRun = createMonorepoFixture("nexiq-graphoutput-prodmem-");
    const fileRun = createMonorepoFixture("nexiq-graphoutput-prodfile-");
    addMultiFilePackages(memoryRun);
    addMultiFilePackages(fileRun);
    const outFile = path.join(fileRun.rootDir, "out", "graph.json");

    const [memoryGraph] = await withoutTestMode(async () => {
      const graph = await analyzeProject(memoryRun.rootDir, {
        monorepo: true,
        packageDbDir: memoryRun.packageDbDir,
        centralSqlitePath: memoryRun.centralDbPath,
        fileWorkerThreads: 1,
        packageConcurrency: 1,
      });
      await analyzeProject(fileRun.rootDir, {
        monorepo: true,
        packageDbDir: fileRun.packageDbDir,
        centralSqlitePath: fileRun.centralDbPath,
        fileWorkerThreads: 1,
        packageConcurrency: 1,
        graphOutput: "file",
        outFile,
      });
      return [graph] as const;
    });

    expect(Object.keys(memoryGraph.files ?? {})).toHaveLength(
      2 + extraFiles.length,
    );
    const normalize = (s: string) =>
      s
        .replace(/"fingerPrint":\s*"[^"]*"/g, '"fingerPrint":"x"')
        .replace(
          JSON.stringify(fileRun.rootDir),
          JSON.stringify(memoryRun.rootDir),
        );
    expect(normalize(fs.readFileSync(outFile, "utf-8"))).toBe(
      normalize(JSON.stringify(memoryGraph)),
    );
  });

  it("file mode pretty output deep-equals the memory-mode graph", async () => {
    const memoryRun = createMonorepoFixture("nexiq-graphoutput-mem2-");
    const fileRun = createMonorepoFixture("nexiq-graphoutput-file2-");
    const outFile = path.join(fileRun.rootDir, "out", "graph.json");

    const memoryGraph = await analyzeProject(memoryRun.rootDir, {
      monorepo: true,
      packageDbDir: memoryRun.packageDbDir,
      centralSqlitePath: memoryRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    await analyzeProject(fileRun.rootDir, {
      monorepo: true,
      packageDbDir: fileRun.packageDbDir,
      centralSqlitePath: fileRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "file",
      outFile,
      pretty: true,
    });

    const onDiskPretty = JSON.parse(fs.readFileSync(outFile, "utf-8"));
    expect(onDiskPretty.src).toBe(fileRun.rootDir);
    expect({
      ...stripVolatile(onDiskPretty as Record<string, unknown>),
      src: memoryGraph.src,
    }).toEqual(stripVolatile(memoryGraph as Record<string, unknown>));
  });

  it("sqlite mode returns a files-less graph backed by the workspace db", async () => {
    const sqliteRun = createMonorepoFixture("nexiq-graphoutput-sql-");
    const result = await analyzeProject(sqliteRun.rootDir, {
      monorepo: true,
      packageDbDir: sqliteRun.packageDbDir,
      centralSqlitePath: sqliteRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "sqlite",
    });

    expect(result.files).toEqual({});
    expect(result.filesOnDisk).toBeGreaterThan(0);
    expect(result.outFile).toBeUndefined();
    expect(result.edges.length).toBeGreaterThan(0);
  });

  it("file mode without an output document falls back to memory", async () => {
    const memoryRun = createMonorepoFixture("nexiq-graphoutput-fb-");
    const graph = await analyzeProject(memoryRun.rootDir, {
      monorepo: true,
      packageDbDir: memoryRun.packageDbDir,
      centralSqlitePath: memoryRun.centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "file",
    });

    expect(Object.keys(graph.files ?? {}).length).toBeGreaterThan(0);
  });
});
