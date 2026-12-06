import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteDB } from "./sqlite.ts";
import { File as AnalyserFile } from "./fileDB.ts";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { analyzeProject } from "../lib.ts";

describe("SqliteDB Recovery", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-sqlite-test-"));
    dbPath = path.join(tmpDir, "test.sqlite");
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

  it("should create a new database file", () => {
    const db = new SqliteDB(dbPath);
    expect(fs.existsSync(dbPath)).toBe(true);
    db.close();
  });

  it("should recover from a corrupted database file", () => {
    // 1. Create a "corrupted" file (just some random bytes)
    fs.writeFileSync(dbPath, "this is not a sqlite database");

    // 2. Opening it should not throw and should recreate the DB
    const db = new SqliteDB(dbPath);
    expect(fs.existsSync(dbPath)).toBe(true);

    // Verify it's a valid DB now by doing a simple operation
    const result = db.db.prepare("SELECT 1 as val").get() as { val: number };
    expect(result.val).toBe(1);

    db.close();
  });

  it("should recover from corrupted -shm and -wal files", () => {
    // 1. Create a valid DB first
    {
      const db = new SqliteDB(dbPath);
      db.db.exec("CREATE TABLE test (id INTEGER)");
      db.close();
    }

    // 2. Corrupt the -shm and -wal files (if they exist, or just create them)
    fs.writeFileSync(`${dbPath}-shm`, "corrupted shm");
    fs.writeFileSync(`${dbPath}-wal`, "corrupted wal");

    // 3. Opening it should recover
    const db = new SqliteDB(dbPath);
    const result = db.db.prepare("SELECT 1 as val").get() as { val: number };
    expect(result.val).toBe(1);
    db.close();
  });

  it("should throw error if readonly and file is missing", () => {
    expect(() => new SqliteDB(dbPath, { readonly: true })).toThrow();
  });

  it("saveFileResultsBatch writes the same rows as per-file saveFileResultsForRun", async () => {
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "batch-parity", version: "1.0.0" }),
    );
    fs.writeFileSync(
      path.join(projectDir, "src", "App.tsx"),
      `
        import { memo, useEffect } from "react";

        type Props = { label: string };

        export const App = memo(function AppInner(props: Props) {
          useEffect(() => {
            for (let i = 0; i < 1; i++) {
              const value = props.label + i;
              console.log(value);
            }
          }, [props.label]);

          return <div>{props.label}</div>;
        });
      `,
    );
    fs.writeFileSync(
      path.join(projectDir, "src", "main.tsx"),
      `
        import { App } from "./App";
        export const root = <App label="x" />;
      `,
    );

    // Produce realistic serialized file data. The live analyzeProject run
    // itself exercises the batch path (packageMaster now uses it).
    const liveDbPath = path.join(tmpDir, "live.sqlite");
    const graph = await analyzeProject(projectDir, {
      monorepo: false,
      sqlitePath: liveDbPath,
      fileWorkerThreads: 1,
    });
    const serialized = Object.values(graph.files ?? {}).map((file) => ({
      ...file,
      package_id: "batch-parity@1.0.0",
    }));
    expect(serialized.length).toBeGreaterThan(0);

    const packageRow = {
      id: "batch-parity@1.0.0",
      name: "batch-parity",
      version: "1.0.0",
      path: projectDir,
    };
    const runId = "run:parity";

    // Same File instances' data through the per-file API...
    const perFileDbPath = path.join(tmpDir, "perfile.sqlite");
    const perFileDb = new SqliteDB(perFileDbPath);
    perFileDb.insertPackage(packageRow);
    perFileDb.beginRun({
      id: runId,
      package_id: packageRow.id,
      src_dir: projectDir,
      status: "running",
      started_at: new Date().toISOString(),
    });
    for (const data of serialized) {
      const file = new AnalyserFile();
      file.load(data, true);
      perFileDb.saveFileResultsForRun(runId, file, packageRow.id);
    }
    for (const data of serialized) {
      perFileDb.markFileStatus({
        id: `${runId}:${data.path}`,
        run_id: runId,
        package_id: packageRow.id,
        file_path: data.path,
        status: "resolved",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        file_hash: data.hash,
        fingerprint: data.fingerPrint,
      });
    }

    // ...and through the batch API.
    const batchDbPath = path.join(tmpDir, "batch.sqlite");
    const batchDb = new SqliteDB(batchDbPath);
    batchDb.insertPackage(packageRow);
    batchDb.beginRun({
      id: runId,
      package_id: packageRow.id,
      src_dir: projectDir,
      status: "running",
      started_at: new Date().toISOString(),
    });
    const batchFiles = serialized.map((data) => {
      const file = new AnalyserFile();
      file.load(data, true);
      return file;
    });
    batchDb.saveFileResultsBatch(batchFiles, runId, packageRow.id);
    for (const data of serialized) {
      batchDb.markFileStatus({
        id: `${runId}:${data.path}`,
        run_id: runId,
        package_id: packageRow.id,
        file_path: data.path,
        status: "resolved",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        file_hash: data.hash,
        fingerprint: data.fingerPrint,
      });
    }

    const perFileRows = perFileDb.getAllData();
    const batchRows = batchDb.getAllData();
    perFileDb.close();
    batchDb.close();

    const keyOf = (row: Record<string, unknown>, keys: readonly string[]) =>
      keys.map((k) => JSON.stringify(row[k])).join("|");
    for (const [table, sortKeys] of [
      ["files", ["path"]],
      ["entities", ["id"]],
      ["scopes", ["id"]],
      ["symbols", ["id"]],
      ["renders", ["id"]],
      ["exports", ["id"]],
      ["relations", ["from_id", "to_id", "kind", "line", "column"]],
    ] as const) {
      const sortRows = (rows: Record<string, unknown>[]) =>
        [...rows].sort((x, y) =>
          keyOf(x, sortKeys).localeCompare(keyOf(y, sortKeys)),
        );
      expect(
        sortRows(batchRows[table] as unknown as Record<string, unknown>[]),
      ).toEqual(
        sortRows(perFileRows[table] as unknown as Record<string, unknown>[]),
      );
    }

    // file_run_status: run ids/timestamps legitimately differ; compare the
    // per-file status semantics.
    const statusByPath = (rows: typeof batchRows.file_run_status) =>
      Object.fromEntries(
        rows.map((r) => [
          r.file_path,
          {
            package_id: r.package_id,
            status: r.status,
            attempt: r.attempt,
            file_hash: r.file_hash,
            fingerprint: r.fingerprint,
          },
        ]),
      );
    expect(statusByPath(batchRows.file_run_status)).toEqual(
      statusByPath(perFileRows.file_run_status),
    );
  });

  it("persists block scopes, function scope bounds, and props for graph consumers", async () => {
    const projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "sqlite-graph", version: "1.0.0" }),
    );
    fs.writeFileSync(
      path.join(projectDir, "src", "App.tsx"),
      `
        import { memo, useEffect } from "react";

        type Props = { label: string };

        export const App = memo(function AppInner(props: Props) {
          useEffect(() => {
            for (let i = 0; i < 1; i++) {
              const value = props.label + i;
              console.log(value);
            }
          }, [props.label]);

          return <div>{props.label}</div>;
        });
      `,
    );

    await analyzeProject(projectDir, {
      monorepo: false,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
    });

    const db = new SqliteDB(dbPath, { readonly: true });

    const props = db.db
      .prepare(
        "SELECT kind, name FROM entities WHERE kind = 'prop' ORDER BY name",
      )
      .all() as Array<{ kind: string; name: string }>;
    expect(props).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "props" })]),
    );

    const functionScope = db.db
      .prepare(
        "SELECT data_json FROM scopes WHERE entity_id IN (SELECT id FROM entities WHERE name = 'App' LIMIT 1)",
      )
      .get() as { data_json: string | null } | undefined;
    expect(functionScope?.data_json).toBeTruthy();

    const blockScopes = db.db
      .prepare(
        "SELECT data_json FROM scopes WHERE entity_id IS NULL AND kind = 'block'",
      )
      .all() as Array<{ data_json: string | null }>;
    expect(blockScopes.length).toBeGreaterThan(0);

    db.close();
  });

  it("opens writable connections with WAL + synchronous=OFF, leaves readonly ones untouched", () => {
    const writable = new SqliteDB(path.join(tmpDir, "pragmas.sqlite"));
    expect(writable.db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(writable.db.pragma("synchronous", { simple: true })).toBe(0); // OFF
    writable.close();

    // Readonly connections cannot switch journal mode; they must not attempt
    // to (the file keeps whatever mode it was created with).
    new SqliteDB(path.join(tmpDir, "readonly.sqlite")).close();
    const ro = new SqliteDB(path.join(tmpDir, "readonly.sqlite"), {
      readonly: true,
    });
    // A failed journal-mode switch would throw SQLITE_READONLY here.
    expect(typeof ro.db.pragma("user_version", { simple: true })).toBe("number");
    ro.close();
  });

  it("persists and restores blocked variables alongside the file blob", async () => {
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);
    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "export const App = () => {",
        "  if (true) {",
        "    const renderLabel = () => <span>label</span>;",
        "    return <div>{renderLabel()}</div>;",
        "  }",
        "  return null;",
        "};",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "blocked-roundtrip" }),
    );

    await analyzeProject(tmpDir, { sqlitePath: dbPath, fileWorkerThreads: 1 });

    const sourceDb = new SqliteDB(dbPath, { readonly: true });
    const fileData = sourceDb.loadFileResults("/src/App.tsx");
    const blockedVars = sourceDb.loadBlockedVarsForFile("/src/App.tsx");
    sourceDb.close();
    expect(fileData).toBeDefined();
    expect(Object.keys(blockedVars ?? {}).length).toBeGreaterThan(0);

    // Rehydrate exactly like a warm cache hit, then persist through a second
    // DB: the blocked-vars payload must survive the round trip unchanged.
    const file = new AnalyserFile();
    file.load(fileData!, true);
    file.loadBlockedVars(blockedVars!);
    // The package FK exists only in the source DB; drop it for the round trip.
    file.package_id = undefined;

    const roundTripDb = new SqliteDB(path.join(tmpDir, "roundtrip.sqlite"));
    roundTripDb.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?, ?, ?, ?)",
      )
      .run("run-roundtrip", tmpDir, "running", new Date().toISOString());
    roundTripDb.saveFileResultsBatch([file], "run-roundtrip");
    expect(roundTripDb.loadBlockedVarsForFile("/src/App.tsx")).toEqual(
      blockedVars,
    );
    roundTripDb.close();

    // A file without blocked variables must clear any stale row.
    const plain = new AnalyserFile();
    plain.load(
      {
        path: "/plain.ts",
        fingerPrint: "1:1",
        hash: "plain-hash",
        package_id: undefined,
        import: {},
        export: {},
        starExports: [],
        defaultExport: null,
        tsTypes: {},
        var: {},
        relations: [],
      },
      true,
    );
    const plainDb = new SqliteDB(path.join(tmpDir, "plain.sqlite"));
    plainDb.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?, ?, ?, ?)",
      )
      .run("run-plain", tmpDir, "running", new Date().toISOString());
    plainDb.saveFileResultsBatch([plain], "run-plain");
    expect(plainDb.loadBlockedVarsForFile("/plain.ts")).toBeUndefined();
    plainDb.close();
  });

  it("backfills slim-blob relations from rows, preserving order and null line/column", async () => {
    const relations = [
      {
        from_id: "a",
        to_id: "b",
        kind: "usage-read",
        line: null,
        column: null,
        data_json: null,
      },
      {
        from_id: "b",
        to_id: "c",
        kind: "usage-call",
        line: 12,
        column: 3,
        data_json: { extra: "call" },
      },
    ];
    const file = new AnalyserFile();
    file.load(
      {
        path: "/rel.ts",
        fingerPrint: "1:1",
        hash: "rel-hash",
        package_id: undefined,
        import: {},
        export: {},
        starExports: [],
        defaultExport: null,
        tsTypes: {},
        var: {},
        relations,
      },
      true,
    );

    const relDb = new SqliteDB(path.join(tmpDir, "relations.sqlite"));
    relDb.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-rel", tmpDir, "running", new Date().toISOString());
    relDb.saveFileResultsBatch([file], "run-rel");

    // The slim blob must not carry relations...
    const blobRow = relDb.db
      .prepare("SELECT data_json FROM file_blobs WHERE path = ?")
      .get("/rel.ts") as { data_json: string };
    expect("relations" in JSON.parse(blobRow.data_json)).toBe(false);

    // ...and rehydration must rebuild them from the rows verbatim.
    const rehydrated = relDb.loadFileResults("/rel.ts");
    expect(rehydrated?.relations).toEqual(relations);
    relDb.close();
  });

  it("prunes analysis_runs older than the last 2 runs with their file rows", () => {
    const db = new SqliteDB(path.join(tmpDir, "prune.sqlite"));
    const packageRow = {
      id: "prune@1.0.0",
      name: "prune",
      version: "1.0.0",
      path: tmpDir,
    };
    db.insertPackage(packageRow);

    for (let i = 0; i < 4; i++) {
      const runId = `run-${i}`;
      const startedAt = new Date(Date.UTC(2024, 0, 1, i)).toISOString();
      db.beginRun({
        id: runId,
        package_id: packageRow.id,
        src_dir: tmpDir,
        status: "running",
        started_at: startedAt,
      });
      db.markFileStatus({
        id: `${runId}:file`,
        run_id: runId,
        package_id: packageRow.id,
        file_path: "/file.ts",
        status: "resolved",
        started_at: startedAt,
        finished_at: startedAt,
      });
      db.recordFileAnalysisError({
        id: `${runId}:error`,
        run_id: runId,
        package_id: packageRow.id,
        file_path: "/file.ts",
        stage: "parse",
        error_code: null,
        message: "boom",
        line: null,
        column: null,
        stack: null,
        parser: null,
        file_hash: null,
        fingerprint: null,
      });
    }

    const runIds = (
      db.db
        .prepare("SELECT id FROM analysis_runs ORDER BY started_at")
        .all() as { id: string }[]
    ).map((row) => row.id);
    expect(runIds).toEqual(["run-2", "run-3"]);

    const statusRunIds = (
      db.db
        .prepare("SELECT run_id FROM file_run_status ORDER BY run_id")
        .all() as { run_id: string }[]
    ).map((row) => row.run_id);
    expect(statusRunIds).toEqual(["run-2", "run-3"]);

    const errorRunIds = (
      db.db
        .prepare("SELECT run_id FROM file_analysis_errors ORDER BY run_id")
        .all() as { run_id: string }[]
    ).map((row) => row.run_id);
    expect(errorRunIds).toEqual(["run-2", "run-3"]);

    db.close();
  });

  it("keeps file results readable after older runs are pruned", () => {
    const file = new AnalyserFile();
    file.load(
      {
        path: "/survivor.ts",
        fingerPrint: "1:1",
        hash: "survivor-hash",
        package_id: undefined,
        import: {},
        export: {},
        starExports: [],
        defaultExport: null,
        tsTypes: {},
        var: {},
        relations: [
          {
            from_id: "a",
            to_id: "b",
            kind: "usage-read",
            line: 1,
            column: 1,
            data_json: null,
          },
        ],
      },
      true,
    );

    const db = new SqliteDB(path.join(tmpDir, "prune-read.sqlite"));
    for (let i = 0; i < 4; i++) {
      db.beginRun({
        id: `run-${i}`,
        package_id: null,
        src_dir: tmpDir,
        status: "running",
        started_at: new Date(Date.UTC(2024, 0, 1, i)).toISOString(),
      });
    }
    db.saveFileResultsBatch([file], "run-3");

    // Runs before run-2 are gone, but file data is keyed from files/blobs.
    const loaded = db.loadFileResults("/survivor.ts");
    expect(loaded?.path).toBe("/survivor.ts");
    expect(loaded?.relations).toEqual([
      {
        from_id: "a",
        to_id: "b",
        kind: "usage-read",
        line: 1,
        column: 1,
        data_json: null,
      },
    ]);
    expect(db.getLatestSuccessfulFileResult("/survivor.ts")?.hash).toBe(
      "survivor-hash",
    );
    db.close();
  });

  it("does not prune when fewer than 2 runs exist", () => {
    const db = new SqliteDB(path.join(tmpDir, "prune-noop.sqlite"));
    db.beginRun({
      id: "run-0",
      package_id: null,
      src_dir: tmpDir,
      status: "running",
      started_at: new Date(Date.UTC(2024, 0, 1)).toISOString(),
    });
    db.markFileStatus({
      id: "run-0:file",
      run_id: "run-0",
      package_id: null,
      file_path: "/file.ts",
      status: "resolved",
      started_at: new Date().toISOString(),
    });
    db.beginRun({
      id: "run-1",
      package_id: null,
      src_dir: tmpDir,
      status: "running",
      started_at: new Date(Date.UTC(2024, 0, 1, 1)).toISOString(),
    });

    expect(
      db.db.prepare("SELECT COUNT(*) AS count FROM analysis_runs").get(),
    ).toEqual({ count: 2 });
    expect(
      db.db
        .prepare("SELECT COUNT(*) AS count FROM file_run_status WHERE run_id = ?")
        .get("run-0"),
    ).toEqual({ count: 1 });
    db.close();
  });
});
