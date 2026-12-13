import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkspaceSqliteDB } from "./workspaceSqlite.ts";

describe("WorkspaceSqliteDB run pruning", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-workspace-sqlite-"));
    dbPath = path.join(tmpDir, "workspace.sqlite");
  });

  afterEach(() => {
    try {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  });

  function beginRun(db: WorkspaceSqliteDB, runId: string, hour: number) {
    db.beginWorkspaceRun({
      id: runId,
      root_dir: tmpDir,
      status: "running",
      started_at: new Date(Date.UTC(2024, 0, 1, hour)).toISOString(),
    });
  }

  function seedRunScopedRows(db: WorkspaceSqliteDB, runId: string) {
    db.insertPackageRunSummary({
      id: `${runId}:summary`,
      workspace_run_id: runId,
      package_id: "pkg@1.0.0",
      analysis_run_id: `${runId}:analysis`,
      status: "completed",
      files_total: 1,
      files_succeeded: 1,
      files_failed: 0,
      resolve_errors: 0,
    });
    db.insertPackageExport({
      id: `${runId}:export`,
      run_id: runId,
      package_id: "pkg@1.0.0",
      package_name: "pkg",
      file_path: "/pkg/index.ts",
      export_name: "Thing",
      export_type: "value",
      export_kind: "const",
      export_id: `export-${runId}`,
      is_default: false,
    });
    db.insertDeferredExternalImport({
      id: `${runId}:external`,
      run_id: runId,
      package_id: "pkg@1.0.0",
      package_name: "pkg",
      file_path: "/pkg/index.ts",
      source_module: "external-lib",
      source_package_name: "external-lib",
      local_name: "thing",
      imported_name: "thing",
      import_type: "named",
      import_kind: "value",
    });
    db.insertPackageRelation({
      from_package_id: "pkg@1.0.0",
      to_package_id: "other@1.0.0",
      relation_kind: "import",
      run_id: runId,
    });
    db.insertCrossPackageResolveError({
      id: `${runId}:error`,
      run_id: runId,
      from_package_id: "pkg@1.0.0",
      file_path: "/pkg/index.ts",
      source_name: "thing",
      source_module: "@workspace/missing",
      relation_kind: "import",
      message: "missing package",
    });
  }

  it("keeps only the last 2 runs and their run-scoped rows", () => {
    const db = new WorkspaceSqliteDB(dbPath);
    db.upsertWorkspacePackage({
      package_id: "pkg@1.0.0",
      name: "pkg",
      version: "1.0.0",
      path: path.join(tmpDir, "pkg"),
      db_path: path.join(tmpDir, "pkg.sqlite"),
    });

    for (let i = 0; i < 4; i++) {
      beginRun(db, `run-${i}`, i);
      seedRunScopedRows(db, `run-${i}`);
    }

    const runIds = (
      db.db
        .prepare("SELECT id FROM workspace_runs ORDER BY started_at")
        .all() as { id: string }[]
    ).map((row) => row.id);
    expect(runIds).toEqual(["run-2", "run-3"]);

    for (const table of [
      "package_export_index",
      "deferred_external_imports",
      "package_relations",
      "cross_package_resolve_errors",
    ]) {
      const runIdsForTable = (
        db.db
          .prepare(`SELECT run_id FROM ${table} ORDER BY run_id`)
          .all() as { run_id: string }[]
      ).map((row) => row.run_id);
      expect(runIdsForTable).toEqual(["run-2", "run-3"]);
    }
    expect(
      (
        db.db
          .prepare(
            "SELECT workspace_run_id FROM package_run_summaries ORDER BY workspace_run_id",
          )
          .all() as { workspace_run_id: string }[]
      ).map((row) => row.workspace_run_id),
    ).toEqual(["run-2", "run-3"]);

    // workspace_packages and its dependencies are not run-scoped.
    expect(
      db.db.prepare("SELECT COUNT(*) AS count FROM workspace_packages").get(),
    ).toEqual({ count: 1 });

    db.close();
  });

  it("prunes package DB files no longer in the workspace registry", () => {
    const pkgDir = path.join(tmpDir, "packages");
    fs.mkdirSync(pkgDir, { recursive: true });
    const keepPath = path.join(pkgDir, "keep.sqlite");
    const stalePath = path.join(pkgDir, "stale.sqlite");
    fs.writeFileSync(keepPath, "keep");
    fs.writeFileSync(stalePath, "stale");
    fs.writeFileSync(`${stalePath}-wal`, "wal");

    const db = new WorkspaceSqliteDB(dbPath);
    db.upsertWorkspacePackage({
      package_id: "pkg@1.0.0",
      name: "pkg",
      version: "1.0.0",
      path: path.join(tmpDir, "pkg"),
      db_path: keepPath,
    });
    db.pruneStalePackageDbs();
    db.close();

    expect(fs.existsSync(keepPath)).toBe(true);
    expect(fs.existsSync(stalePath)).toBe(false);
    expect(fs.existsSync(`${stalePath}-wal`)).toBe(false);
  });

  it("keeps retained runs readable after older runs are pruned", () => {
    const db = new WorkspaceSqliteDB(dbPath);
    for (let i = 0; i < 4; i++) {
      beginRun(db, `run-${i}`, i);
      seedRunScopedRows(db, `run-${i}`);
    }

    const exported = db.db
      .prepare("SELECT export_name FROM package_export_index WHERE run_id = ?")
      .all("run-3") as { export_name: string }[];
    expect(exported).toEqual([{ export_name: "Thing" }]);

    const relations = db.db
      .prepare("SELECT to_package_id FROM package_relations WHERE run_id = ?")
      .all("run-3") as { to_package_id: string }[];
    expect(relations).toEqual([{ to_package_id: "other@1.0.0" }]);

    const summaries = db.db
      .prepare(
        "SELECT status FROM package_run_summaries WHERE workspace_run_id = ?",
      )
      .all("run-3") as { status: string }[];
    expect(summaries).toEqual([{ status: "completed" }]);

    db.close();
  });

  it("does not prune when fewer than 2 runs exist", () => {
    const db = new WorkspaceSqliteDB(dbPath);
    beginRun(db, "run-0", 0);
    seedRunScopedRows(db, "run-0");

    beginRun(db, "run-1", 1);
    seedRunScopedRows(db, "run-1");

    expect(
      db.db.prepare("SELECT COUNT(*) AS count FROM workspace_runs").get(),
    ).toEqual({ count: 2 });
    expect(
      db.db
        .prepare(
          "SELECT COUNT(*) AS count FROM package_export_index WHERE run_id = ?",
        )
        .get("run-0"),
    ).toEqual({ count: 1 });

    db.close();
  });

  it("transaction batches writes atomically and rolls back on failure", () => {
    const db = new WorkspaceSqliteDB(dbPath);
    beginRun(db, "run-0", 0);

    db.transaction(() => {
      seedRunScopedRows(db, "run-0");
      // Nested transaction: upsertWorkspacePackage opens its own one, which
      // becomes a savepoint instead of a separate commit.
      db.upsertWorkspacePackage({
        package_id: "pkg@1.0.0",
        name: "pkg",
        version: "1.0.0",
        path: path.join(tmpDir, "pkg"),
        db_path: path.join(tmpDir, "pkg.sqlite"),
      });
    });

    expect(
      db.db.prepare("SELECT COUNT(*) AS count FROM package_export_index").get(),
    ).toEqual({ count: 1 });
    expect(
      db.db.prepare("SELECT COUNT(*) AS count FROM workspace_packages").get(),
    ).toEqual({ count: 1 });

    expect(() =>
      db.transaction(() => {
        db.insertPackageExport({
          id: "rollback-export",
          run_id: "run-0",
          package_id: "pkg@1.0.0",
          package_name: "pkg",
          file_path: "/pkg/rollback.ts",
          export_name: "Rollback",
          export_type: "value",
          export_kind: "const",
          export_id: "rollback-id",
          is_default: false,
        });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    // Nothing from the failed batch survived, including the nested savepoint.
    expect(
      db.db.prepare("SELECT COUNT(*) AS count FROM package_export_index").get(),
    ).toEqual({ count: 1 });
    expect(
      db.db
        .prepare("SELECT export_name FROM package_export_index WHERE id = ?")
        .get("rollback-export"),
    ).toBeUndefined();

    db.close();
  });
});

describe("WorkspaceSqliteDB package artifacts", () => {
  let tmpDir: string;
  let db: WorkspaceSqliteDB;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-workspace-artifacts-"));
    db = new WorkspaceSqliteDB(path.join(tmpDir, "workspace.sqlite"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function beginRun(runId: string, hour: number, status = "running") {
    db.beginWorkspaceRun({
      id: runId,
      root_dir: tmpDir,
      status,
      started_at: new Date(Date.UTC(2024, 0, 1, hour)).toISOString(),
    });
  }

  function seedArtifact(
    runId: string,
    packageId: string,
    depsJson = '["@skip/a"]',
    payloadJson = JSON.stringify({ packageId }),
  ) {
    db.upsertPackageArtifact({
      id: `${runId}:${packageId}`,
      workspace_run_id: runId,
      package_id: packageId,
      digest: `digest-${packageId}`,
      deps_json: depsJson,
      payload_json: payloadJson,
    });
  }

  it("round-trips artifacts and reads dependency names", () => {
    beginRun("run-1", 0);
    seedArtifact("run-1", "pkg-a@1.0.0");
    seedArtifact("run-1", "pkg-b@1.0.0", "not-json");

    expect(db.getPackageArtifactMetas("run-1")).toEqual(
      new Map([
        ["pkg-a@1.0.0", { digest: "digest-pkg-a@1.0.0", deps: ["@skip/a"] }],
        ["pkg-b@1.0.0", { digest: "digest-pkg-b@1.0.0", deps: [] }],
      ]),
    );
    expect(db.getPackageArtifact("run-1", "pkg-a@1.0.0")).toEqual({
      digest: "digest-pkg-a@1.0.0",
      deps: ["@skip/a"],
      payload: { packageId: "pkg-a@1.0.0" },
    });
    expect(db.getPackageArtifact("run-1", "missing@1.0.0")).toBeUndefined();
    expect(db.getPackageArtifactMetas("run-2").size).toBe(0);

    seedArtifact("run-1", "pkg-c@1.0.0", "[]", "not-json");
    expect(db.getPackageArtifact("run-1", "pkg-c@1.0.0")).toBeUndefined();
  });

  it("returns only the latest completed run", () => {
    beginRun("run-1", 0);
    db.finishWorkspaceRun("run-1", "completed");
    beginRun("run-2", 1);
    // A running run is not a valid skip source.
    expect(db.getLatestCompletedRunId()).toBe("run-1");
    db.finishWorkspaceRun("run-2", "failed");
    expect(db.getLatestCompletedRunId()).toBe("run-1");
    db.finishWorkspaceRun("run-2", "completed_with_errors");
    expect(db.getLatestCompletedRunId()).toBe("run-2");
  });

  it("prunes artifacts together with their run", () => {
    for (let hour = 0; hour < 3; hour++) {
      beginRun(`run-${hour}`, hour);
      seedArtifact(`run-${hour}`, "pkg-a@1.0.0");
      db.finishWorkspaceRun(`run-${hour}`, "completed");
    }
    expect(db.getPackageArtifactMetas("run-0").size).toBe(0);
    expect(db.getPackageArtifactMetas("run-1").size).toBe(1);
    expect(db.getPackageArtifactMetas("run-2").size).toBe(1);
  });
});
