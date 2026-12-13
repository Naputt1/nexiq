import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { decodeBlobPayload } from "@nexiq/shared/db";
import { analyzeProject } from "./lib.ts";
import { PackageMaster } from "./packageMaster.ts";
import type { AnalyzeProjectResult } from "./types.ts";

const tempDirs: string[] = [];
// Workspace discovery includes the workspace root, so the fixture has four
// packages (root + a + b + c).
const PACKAGE_COUNT = 4;
let savedMode: string | undefined;
let savedSkipSwitch: string | undefined;

beforeEach(() => {
  // Vitest sets MODE=test, which disables the skip path and remap test mode.
  // These tests exercise the production shape (sqlite output, no test remap).
  savedMode = process.env.MODE;
  savedSkipSwitch = process.env.NEXIQ_DISABLE_PACKAGE_SKIP;
  delete process.env.MODE;
  delete process.env.NEXIQ_DISABLE_PACKAGE_SKIP;
});

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function writeJson(filePath: string, data: unknown) {
  writeFile(filePath, JSON.stringify(data, null, 2));
}

function createWorkspace() {
  const root = makeTempDir("nexiq-workspace-skip-");
  writeJson(path.join(root, "package.json"), {
    name: "skip-root",
    private: true,
    workspaces: ["packages/*"],
  });
  for (const name of ["a", "b", "c"]) {
    writeJson(path.join(root, "packages", name, "package.json"), {
      name: `@skip/${name}`,
      version: "1.0.0",
    });
  }
  writeFile(
    path.join(root, "packages", "a", "src", "index.ts"),
    "export const alpha = 1;\nexport type Alpha = { value: number };\n",
  );
  writeFile(
    path.join(root, "packages", "b", "src", "index.ts"),
    'import { alpha } from "@skip/a";\nexport const beta = alpha + 1;\n',
  );
  writeFile(
    path.join(root, "packages", "c", "src", "index.ts"),
    'import { beta } from "@skip/b";\nexport const gamma = beta + 1;\n',
  );
  return root;
}

function analyze(root: string, graphOutput: "sqlite" | "memory" | "file") {
  const cacheDir = path.join(root, ".cache");
  const outFile = path.join(cacheDir, "graph.json");
  return analyzeProject(root, {
    persist: true,
    fileWorkerThreads: 1,
    packageConcurrency: 1,
    graphOutput,
    packageDbDir: path.join(cacheDir, "packages"),
    centralSqlitePath: path.join(cacheDir, "workspace.sqlite"),
    ...(graphOutput === "file" ? { outFile } : {}),
  });
}

function normalize(result: AnalyzeProjectResult) {
  // Run ids are per-run by design; compare the analysis output itself.
  return JSON.parse(JSON.stringify(result)) as AnalyzeProjectResult;
}

function workspacePath(root: string) {
  return path.join(root, ".cache", "workspace.sqlite");
}

function readArtifactRows(root: string) {
  const db = new Database(workspacePath(root), { readonly: true });
  try {
    return db
      .prepare(
        "SELECT workspace_run_id, package_id, digest, deps_json FROM package_run_artifacts ORDER BY workspace_run_id, package_id",
      )
      .all() as {
      workspace_run_id: string;
      package_id: string;
      digest: string;
      deps_json: string;
    }[];
  } finally {
    db.close();
  }
}

function updateArtifacts(
  root: string,
  sql: string,
  params: (string | number)[] = [],
) {
  const db = new Database(workspacePath(root));
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function deleteArtifacts(root: string) {
  const db = new Database(workspacePath(root));
  try {
    db.prepare("DELETE FROM package_run_artifacts").run();
  } finally {
    db.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  if (savedMode === undefined) {
    delete process.env.MODE;
  } else {
    process.env.MODE = savedMode;
  }
  if (savedSkipSwitch === undefined) {
    delete process.env.NEXIQ_DISABLE_PACKAGE_SKIP;
  } else {
    process.env.NEXIQ_DISABLE_PACKAGE_SKIP = savedSkipSwitch;
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("package-level no-change skip", () => {
  it("skips every package on a fully warm sqlite run", async () => {
    const root = createWorkspace();
    const first = await analyze(root, "sqlite");
    expect(readArtifactRows(root)).toHaveLength(PACKAGE_COUNT);

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const second = await analyze(root, "sqlite");
    expect(spy).not.toHaveBeenCalled();
    expect(normalize(second)).toEqual(normalize(first));
  });

  it("re-analyzes a touched package and its dependents only", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    writeFile(
      path.join(root, "packages", "a", "src", "index.ts"),
      "export const alpha = 2;\nexport type Alpha = { value: number };\n",
    );

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const changed = await analyze(root, "sqlite");
    // a changed, b imports a and c imports b, so both dependents re-run
    // transitively (b may re-export a's symbols). Root imports nothing and
    // stays skipped.
    const analyzedSrcDirs = spy.mock.instances.map((instance) =>
      path.relative(root, (instance as unknown as { srcDir: string }).srcDir),
    );
    expect(analyzedSrcDirs.sort()).toEqual([
      "packages/a",
      "packages/b",
      "packages/c",
    ]);

    // Skipped path must match the full path byte-for-byte.
    deleteArtifacts(root);
    const full = await analyze(root, "sqlite");
    expect(normalize(changed)).toEqual(normalize(full));
  });

  it("invalidates on a package.json change and on a revert", async () => {
    const root = createWorkspace();
    const baseline = await analyze(root, "sqlite");
    writeJson(path.join(root, "packages", "a", "package.json"), {
      name: "@skip/a",
      version: "1.0.1",
    });

    const versionSpy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const versionChanged = await analyze(root, "sqlite");
    expect(versionSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    versionSpy.mockRestore();
    deleteArtifacts(root);
    const versionFull = await analyze(root, "sqlite");
    expect(normalize(versionChanged)).toEqual(normalize(versionFull));

    // Revert the version: the previous run's digest no longer matches, so
    // this run pays full cost once...
    writeJson(path.join(root, "packages", "a", "package.json"), {
      name: "@skip/a",
      version: "1.0.0",
    });
    const reverted = await analyze(root, "sqlite");
    deleteArtifacts(root);
    const revertedFull = await analyze(root, "sqlite");
    expect(normalize(reverted)).toEqual(normalize(revertedFull));
    expect(normalize(reverted)).toEqual(normalize(baseline));

    // ...and the run after that skips again with the corrected data.
    const spy2 = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const warm = await analyze(root, "sqlite");
    expect(spy2).not.toHaveBeenCalled();
    expect(normalize(warm)).toEqual(normalize(baseline));
  });

  it("keeps a partially changed workspace identical to a full run", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    writeFile(
      path.join(root, "packages", "b", "src", "index.ts"),
      'import { alpha } from "@skip/a";\nexport const beta = alpha * 10;\n',
    );

    const partial = await analyze(root, "sqlite");
    deleteArtifacts(root);
    const full = await analyze(root, "sqlite");
    expect(normalize(partial)).toEqual(normalize(full));

    const rows = readArtifactRows(root);
    const runIds = new Set(rows.map((row) => row.workspace_run_id));
    expect(runIds.size).toBe(1);
    expect(rows).toHaveLength(PACKAGE_COUNT);
  });

  it("prunes artifacts with their run and keeps the current skip inputs", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    await analyze(root, "sqlite");
    await analyze(root, "sqlite");
    const rows = readArtifactRows(root);
    const runIds = Array.from(
      new Set(rows.map((row) => row.workspace_run_id)),
    );
    // KEEP_RUNS = 2, so only the two latest runs retain artifacts.
    expect(runIds).toHaveLength(2);
    expect(rows).toHaveLength(PACKAGE_COUNT * 2);

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    await analyze(root, "sqlite");
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not treat a shared scope's external package as a dependency", async () => {
    const root = createWorkspace();
    // The root imports @skip/vendor, which shares the workspace scope but is
    // not a workspace package. Treating it as one made the root digest's
    // dependency set unstable across runs, so the root never skipped.
    writeFile(
      path.join(root, "src", "index.ts"),
      'import "@skip/vendor";\nexport const root = 1;\n',
    );
    const first = await analyze(root, "sqlite");
    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const second = await analyze(root, "sqlite");
    expect(spy).not.toHaveBeenCalled();
    expect(normalize(second)).toEqual(normalize(first));
  });

  it("rebuilds a package whose artifact payload is corrupt", async () => {
    const root = createWorkspace();
    const baseline = await analyze(root, "sqlite");
    updateArtifacts(
      root,
      "UPDATE package_run_artifacts SET payload_json = ? WHERE package_id = ?",
      ["not-json", "@skip/a@1.0.0"],
    );

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const rebuilt = await analyze(root, "sqlite");
    // a plus its transitive dependents b and c.
    expect(spy).toHaveBeenCalledTimes(3);
    expect(normalize(rebuilt)).toEqual(normalize(baseline));

    deleteArtifacts(root);
    const full = await analyze(root, "sqlite");
    expect(normalize(rebuilt)).toEqual(normalize(full));
  });

  it("rebuilds a package whose recorded dependencies do not match its handoff", async () => {
    const root = createWorkspace();
    const baseline = await analyze(root, "sqlite");
    updateArtifacts(
      root,
      "UPDATE package_run_artifacts SET deps_json = ? WHERE package_id = ?",
      ['["@skip/nonexistent"]', "@skip/b@1.0.0"],
    );

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const rebuilt = await analyze(root, "sqlite");
    // b plus its dependent c.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(normalize(rebuilt)).toEqual(normalize(baseline));
  });

  it("rebuilds a package whose stored digest does not match", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    updateArtifacts(
      root,
      "UPDATE package_run_artifacts SET digest = ? WHERE package_id = ?",
      ["stale-digest", "@skip/c@1.0.0"],
    );

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    await analyze(root, "sqlite");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("re-hashes a touched file but still skips when its content is unchanged", async () => {
    const root = createWorkspace();
    const baseline = await analyze(root, "sqlite");
    const file = path.join(root, "packages", "a", "src", "index.ts");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(file, past, past);

    const readSpy = vi.spyOn(fs, "readFileSync");
    const analyzeSpy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const touched = await analyze(root, "sqlite");

    // The stored `size:mtime` stamp no longer matches, so the digest must
    // recompute that file's content hash instead of trusting the DB row.
    const sourceReads = readSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((readPath) => readPath === file);
    expect(sourceReads.length).toBeGreaterThan(0);
    // Content is identical, so the digest is unchanged and the package still
    // reuses its artifact.
    expect(analyzeSpy).not.toHaveBeenCalled();
    expect(normalize(touched)).toEqual(normalize(baseline));
  });

  it("invalidates a same-size content edit", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    const baselineDigest = readArtifactRows(root)
      .filter((row) => row.package_id === "@skip/a@1.0.0")
      .at(-1)!.digest;
    // Same byte length as the original: only the digit changes.
    writeFile(
      path.join(root, "packages", "a", "src", "index.ts"),
      "export const alpha = 2;\nexport type Alpha = { value: number };\n",
    );

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const changed = await analyze(root, "sqlite");
    const changedDigest = readArtifactRows(root)
      .filter((row) => row.package_id === "@skip/a@1.0.0")
      .at(-1)!.digest;
    expect(changedDigest).not.toBe(baselineDigest);
    const analyzedSrcDirs = spy.mock.instances.map((instance) =>
      path.relative(root, (instance as unknown as { srcDir: string }).srcDir),
    );
    expect(analyzedSrcDirs.sort()).toEqual([
      "packages/a",
      "packages/b",
      "packages/c",
    ]);

    deleteArtifacts(root);
    const full = await analyze(root, "sqlite");
    expect(normalize(changed)).toEqual(normalize(full));
  });

  it("invalidates on a nested tsconfig change and on a new file", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    writeJson(path.join(root, "packages", "a", "tsconfig.json"), {
      compilerOptions: { strict: true },
    });

    const configSpy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    await analyze(root, "sqlite");
    expect(
      configSpy.mock.instances.map((instance) =>
        path.relative(root, (instance as unknown as { srcDir: string }).srcDir),
      ),
    ).toContain("packages/a");
    configSpy.mockRestore();

    writeFile(
      path.join(root, "packages", "c", "src", "extra.ts"),
      "export const extra = 1;\n",
    );
    const newFileSpy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const withNewFile = await analyze(root, "sqlite");
    expect(
      newFileSpy.mock.instances.map((instance) =>
        path.relative(root, (instance as unknown as { srcDir: string }).srcDir),
      ),
    ).toContain("packages/c");

    deleteArtifacts(root);
    const full = await analyze(root, "sqlite");
    expect(normalize(withNewFile)).toEqual(normalize(full));
  });

  it("invalidates a package when a file is deleted", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    fs.rmSync(path.join(root, "packages", "c", "src", "index.ts"));

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const changed = await analyze(root, "sqlite");
    expect(spy).toHaveBeenCalledTimes(1);

    deleteArtifacts(root);
    const full = await analyze(root, "sqlite");
    expect(normalize(changed)).toEqual(normalize(full));
  });

  it("does not reuse packages in a dependency cycle", async () => {
    const root = createWorkspace();
    writeFile(
      path.join(root, "packages", "a", "src", "index.ts"),
      'import { beta } from "@skip/b";\nexport const alpha = beta + 1;\n',
    );
    const baseline = await analyze(root, "sqlite");

    const spy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const second = await analyze(root, "sqlite");
    // a <-> b cycle and c depends on b; none may be reused. Root is a leaf
    // and still skips.
    expect(spy).toHaveBeenCalledTimes(3);
    expect(normalize(second)).toEqual(normalize(baseline));
  });

  it("carries rehydrated analysis state so a forced full run matches a skip", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");
    const fakeTask = {
      type: "tsType",
      fileName: "/packages/a/src/index.ts",
      name: "Unresolved",
      sourceModule: "@missing/type",
      resolverStage: "package_local",
      message: "unresolved type",
      retryCount: 0,
    };
    const db = new Database(workspacePath(root));
    try {
      const rows = db
        .prepare(
          "SELECT workspace_run_id, package_id, payload_json FROM package_run_artifacts",
        )
        .all() as {
        workspace_run_id: string;
        package_id: string;
        payload_json: string | Buffer;
      }[];
      const update = db.prepare(
        "UPDATE package_run_artifacts SET payload_json = ? WHERE workspace_run_id = ? AND package_id = ?",
      );
      for (const row of rows) {
        const payload = JSON.parse(decodeBlobPayload(row.payload_json)) as {
          resolveErrors: number;
          localResolve: unknown[];
        };
        payload.resolveErrors = 1;
        payload.localResolve = [fakeTask];
        update.run(
          JSON.stringify(payload),
          row.workspace_run_id,
          row.package_id,
        );
      }
    } finally {
      db.close();
    }

    process.env.NEXIQ_DISABLE_PACKAGE_SKIP = "1";
    const fullSpy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const full = await analyze(root, "sqlite");
    // Forced full: every package rehydrates, then carries the artifact state.
    expect(fullSpy).toHaveBeenCalledTimes(PACKAGE_COUNT);
    expect(fullSpy.mock.instances.length).toBe(PACKAGE_COUNT);
    fullSpy.mockRestore();
    delete process.env.NEXIQ_DISABLE_PACKAGE_SKIP;

    const warm = await analyze(root, "sqlite");
    expect(normalize(warm)).toEqual(normalize(full));
    expect(
      (warm.resolve ?? []).some(
        (task) =>
          (task as { sourceModule?: string }).sourceModule ===
          "@missing/type",
      ),
    ).toBe(true);
  });

  it("never skips in memory or file output mode", async () => {
    const root = createWorkspace();
    await analyze(root, "sqlite");

    const memorySpy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const memory = await analyze(root, "memory");
    expect(memorySpy).toHaveBeenCalledTimes(PACKAGE_COUNT);
    expect(memory.files).toBeDefined();
    memorySpy.mockRestore();

    const fileSpy = vi.spyOn(PackageMaster.prototype, "analyzePackage");
    const file = await analyze(root, "file");
    expect(fileSpy).toHaveBeenCalledTimes(PACKAGE_COUNT);
    expect(file.outFile).toBeDefined();

    // Memory/file runs write no skip rows, and the third run pruned the
    // original sqlite run's artifacts with it.
    expect(readArtifactRows(root)).toHaveLength(0);
  });
});
