import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SqliteDB } from "./sqlite.ts";
import { decodeBlobPayload, decodeRowPayload } from "@nexiq/shared/db";
import { File as AnalyserFile } from "./fileDB.ts";
import {
  assertAnalysisSourceSchema,
  type ComponentFile,
  type ComponentFileImport,
  type TypeDataDeclare,
} from "@nexiq/shared";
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

  it("should satisfy the shared analysis source schema contract", () => {
    const db = new SqliteDB(dbPath);
    expect(() => assertAnalysisSourceSchema(db.db)).not.toThrow();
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

  it("re-writing an edited file leaves no orphan rows (vs cold DB)", async () => {
    const projectDir = path.join(tmpDir, "orphan-project");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "orphan-probe", version: "1.0.0" }),
    );
    const srcPath = path.join(projectDir, "src", "App.tsx");
    fs.writeFileSync(
      srcPath,
      `
        import { useState } from "react";
        export function Alpha() { const [n] = useState(0); return <div>{n}<Beta /><Gamma /></div>; }
        export function Beta() { return <span>b</span>; }
        export function Gamma() { return <span>g</span>; }
      `,
    );
    const dbPath = path.join(tmpDir, "orphan.sqlite");
    await analyzeProject(projectDir, {
      monorepo: false,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
    });

    const countRows = (dbFile: string) => {
      const db = new SqliteDB(dbFile, { readonly: true });
      try {
        const counts: Record<string, number> = {};
        for (const t of ["entities", "scopes", "symbols", "renders", "relations"]) {
          counts[t] = (
            db.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }
          ).n;
        }
        return counts;
      } finally {
        db.close();
      }
    };
    expect(countRows(dbPath).renders).toBeGreaterThan(0);

    // Delete Gamma, rename Beta, drop a render: every table owned by the
    // file must shrink back to cold-DB counts, not accumulate orphans.
    fs.writeFileSync(
      srcPath,
      `
        import { useState } from "react";
        export function Alpha() { const [n] = useState(0); return <div>{n}<BetaRenamed /></div>; }
        export function BetaRenamed() { return <span>b</span>; }
      `,
    );
    await analyzeProject(projectDir, {
      monorepo: false,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
    });
    const coldPath = path.join(tmpDir, "orphan-cold.sqlite");
    await analyzeProject(projectDir, {
      monorepo: false,
      sqlitePath: coldPath,
      fileWorkerThreads: 1,
    });
    expect(countRows(dbPath)).toEqual(countRows(coldPath));

    const db = new SqliteDB(dbPath, { readonly: true });
    try {
      const row = db.db
        .prepare("SELECT typeof(data_json) AS t FROM file_blobs LIMIT 1")
        .get() as { t: string };
      expect(row.t).toBe("blob");
      expect(db.db.pragma("auto_vacuum")).toEqual([{ auto_vacuum: 2 }]);
      const [filePath] = db.getPackageFilePaths();
      expect(filePath).toBeDefined();
      expect(db.loadFileResults(filePath!)).toBeDefined();
    } finally {
      db.close();
    }
  });

  it("deleteStaleFiles returns freed pages via incremental vacuum", () => {
    const relations = Array.from({ length: 300 }, (_, i) => ({
      from_id: `from-${i}`,
      to_id: `to-${i}`,
      kind: "usage-read",
      line: i,
      column: 0,
      data_json: null,
    }));
    const file = new AnalyserFile();
    file.load(
      {
        path: "/vacuum.ts",
        fingerPrint: "1:1",
        hash: "vacuum-hash",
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
    const db = new SqliteDB(path.join(tmpDir, "vacuum.sqlite"));
    db.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?, ?, ?, ?)",
      )
      .run("run-vacuum", tmpDir, "running", new Date().toISOString());
    db.saveFileResultsBatch([file], "run-vacuum");
    expect(db.db.pragma("auto_vacuum", { simple: true })).toBe(2);

    db.deleteStaleFiles(new Set());
    const freelist = db.db.pragma("freelist_count", { simple: true }) as number;
    expect(freelist).toBe(0);
    db.close();
  });

  it("stores relations endpoints as id_map integers and reads text back", () => {
    const file = new AnalyserFile();
    file.load(
      {
        path: "/intern.ts",
        fingerPrint: "1:1",
        hash: "intern-hash",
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
            column: 2,
            data_json: null,
          },
        ],
      },
      true,
    );
    const db = new SqliteDB(path.join(tmpDir, "intern.sqlite"));
    db.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?, ?, ?, ?)",
      )
      .run("run-intern", tmpDir, "running", new Date().toISOString());
    db.saveFileResultsBatch([file], "run-intern");

    const row = db.db
      .prepare("SELECT from_id, to_id FROM relations")
      .get() as { from_id: number; to_id: number };
    expect(Number.isInteger(row.from_id)).toBe(true);
    expect(
      (
        db.db
          .prepare("SELECT txt FROM id_map WHERE n = ?")
          .get(row.from_id) as { txt: string }
      ).txt,
    ).toBe("a");
    expect(db.loadFileResults("/intern.ts")?.relations?.[0]?.from_id).toBe("a");

    // Dictionary rows with no remaining references are pruned.
    db.deleteStaleFiles(new Set());
    expect(
      db.db.prepare("SELECT COUNT(*) AS n FROM id_map").get() as { n: number },
    ).toEqual({ n: 0 });
    db.close();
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
      .get("/rel.ts") as { data_json: string | Buffer };
    expect("relations" in JSON.parse(decodeBlobPayload(blobRow.data_json))).toBe(false);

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

  it("round-trips imports, tsTypes, starExports, and defaultExport through slim blobs", () => {
    // Record keys are insertion order; include names that are not valid
    // identifiers to prove the maps are keyed by raw import/type strings.
    const imports: Record<string, ComponentFileImport> = {
      react: {
        localName: "react",
        importedName: null,
        source: "react",
        type: "namespace",
        importKind: "value",
      },
      useState: {
        localName: "useState",
        importedName: "useState",
        source: "react",
        type: "named",
        importKind: "value",
      },
      "helper-alias": {
        localName: "helper-alias",
        importedName: "helperFn",
        source: "./helper",
        type: "named",
        importKind: "value",
        resolvedId: "export:helper",
      },
      "type-only": {
        localName: "type-only",
        importedName: "HelperProps",
        source: "./helper",
        type: "type",
        importKind: "type",
      },
    };
    const tsTypes: Record<string, TypeDataDeclare> = {
      "type-helper-props": {
        id: "type-helper-props",
        type: "interface",
        name: {
          type: "identifier",
          name: "HelperProps",
          id: "name-helper-props",
          loc: { line: 1, column: 10 },
        },
        loc: { line: 1, column: 0 },
        body: [],
      },
      "type-helper-map": {
        id: "type-helper-map",
        type: "interface",
        name: {
          type: "identifier",
          name: "HelperMap",
          id: "name-helper-map",
          loc: { line: 5, column: 10 },
        },
        loc: { line: 5, column: 0 },
        body: [],
      },
    };
    const file = new AnalyserFile();
    file.load(
      {
        path: "/slim.ts",
        fingerPrint: "2:2",
        hash: "slim-hash",
        package_id: undefined,
        import: imports,
        export: {
          helperFn: {
            id: "export:helper",
            name: "helperFn",
            type: "named",
            exportKind: "function",
          },
        },
        starExports: ["./barrel-a", "./barrel-b"],
        defaultExport: "helperFn",
        tsTypes,
        var: {},
        relations: [],
      },
      true,
    );
    const expected = file.getData();

    const slimDb = new SqliteDB(path.join(tmpDir, "slim.sqlite"));
    slimDb.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-slim", tmpDir, "running", new Date().toISOString());
    slimDb.saveFileResultsBatch([file], "run-slim");

    // File blobs omit all five relational/column-backed keys.
    const blob = JSON.parse(
      decodeBlobPayload(
        (
          slimDb.db
            .prepare("SELECT data_json FROM file_blobs WHERE path = ?")
            .get("/slim.ts") as { data_json: string | Buffer }
        ).data_json,
      ),
    ) as Record<string, unknown>;
    for (const key of [
      "relations",
      "import",
      "tsTypes",
      "starExports",
      "defaultExport",
    ]) {
      expect(key in blob).toBe(false);
    }

    // Imports and types are file-level entities on the module scope, written
    // in Record key order.
    const importRows = (
      slimDb.db
        .prepare(
          "SELECT name, data_json, scope_id FROM entities WHERE kind = 'import' ORDER BY rowid",
        )
        .all() as { name: string; data_json: string; scope_id: string }[]
    ).map((row) => slimDb.demapRowIds(row, ["scope_id"]));
    expect(importRows.map((row) => row.name)).toEqual(Object.keys(imports));
    expect(importRows.map((row) => JSON.parse(decodeRowPayload(row.data_json)))).toEqual(
      Object.values(imports),
    );
    expect(importRows.every((row) => row.scope_id === "scope:module:/slim.ts")).
      toBe(true);

    const typeRows = slimDb.db
      .prepare(
        "SELECT name, data_json FROM entities WHERE kind = 'type' ORDER BY rowid",
      )
      .all() as { name: string; data_json: string }[];
    expect(typeRows.map((row) => row.name)).toEqual(Object.keys(tsTypes));
    expect(typeRows.map((row) => JSON.parse(decodeRowPayload(row.data_json)))).toEqual(
      Object.values(tsTypes),
    );

    // Rehydration restores the maps/columns and keeps getData() key order:
    // deep equality plus byte identity.
    const rehydrated = slimDb.loadFileResults("/slim.ts");
    expect(rehydrated).toEqual(expected);
    expect(JSON.stringify(rehydrated)).toBe(JSON.stringify(expected));
    slimDb.close();
  });

  it("round-trips empty import/type maps through slim blobs", () => {
    const file = new AnalyserFile();
    file.load(
      {
        path: "/empty.ts",
        fingerPrint: "3:3",
        hash: "empty-hash",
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
    const expected = file.getData();

    const emptyDb = new SqliteDB(path.join(tmpDir, "empty.sqlite"));
    emptyDb.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-empty", tmpDir, "running", new Date().toISOString());
    emptyDb.saveFileResultsBatch([file], "run-empty");

    const entityKinds = emptyDb.db
      .prepare(
        "SELECT kind, COUNT(*) AS count FROM entities WHERE kind IN ('import','type') GROUP BY kind",
      )
      .all();
    expect(entityKinds).toEqual([]);

    const rehydrated = emptyDb.loadFileResults("/empty.ts");
    expect(rehydrated).toEqual(expected);
    expect(JSON.stringify(rehydrated)).toBe(JSON.stringify(expected));
    emptyDb.close();
  });

  it("loads complete (pre-slim) blobs unchanged", () => {
    const complete = {
      path: "/legacy.ts",
      fingerPrint: "4:4",
      hash: "legacy-hash",
      package_id: undefined,
      import: {
        legacyImport: {
          localName: "legacyImport",
          importedName: "value",
          source: "./legacy",
          type: "named" as const,
          importKind: "value" as const,
        },
      },
      export: {
        legacyExport: {
          id: "export:legacy",
          name: "legacyExport",
          type: "named" as const,
          exportKind: "value" as const,
        },
      },
      starExports: ["./legacy-barrel"],
      defaultExport: "legacyExport",
      tsTypes: {},
      var: {},
      relations: [],
    };

    const legacyDb = new SqliteDB(path.join(tmpDir, "legacy.sqlite"));
    legacyDb.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-legacy", tmpDir, "running", new Date().toISOString());
    // Plain objects are persisted verbatim: the blob keeps every key.
    legacyDb.saveFileResultsBatch([complete], "run-legacy");

    const blob = JSON.parse(
      decodeBlobPayload(
        (
          legacyDb.db
            .prepare("SELECT data_json FROM file_blobs WHERE path = ?")
            .get("/legacy.ts") as { data_json: string | Buffer }
        ).data_json,
      ),
    ) as Record<string, unknown>;
    expect(blob.import).toEqual(complete.import);
    expect(blob.tsTypes).toEqual({});
    expect(blob.starExports).toEqual(complete.starExports);
    expect(blob.defaultExport).toBe("legacyExport");

    const rehydrated = legacyDb.loadFileResults("/legacy.ts");
    expect(rehydrated).toEqual(complete);
    expect(JSON.stringify(rehydrated)).toBe(JSON.stringify(complete));
    legacyDb.close();
  });

  it("backfills only the keys a partial blob omits", () => {
    const file = new AnalyserFile();
    file.load(
      {
        path: "/partial.ts",
        fingerPrint: "5:5",
        hash: "partial-hash",
        package_id: undefined,
        import: {
          partialImport: {
            localName: "partialImport",
            importedName: "partialImport",
            source: "./partial",
            type: "named",
            importKind: "value",
          },
        },
        export: {},
        starExports: ["./partial-barrel"],
        defaultExport: null,
        tsTypes: {},
        var: {},
        relations: [],
      },
      true,
    );
    const expected = file.getData();

    const partialDb = new SqliteDB(path.join(tmpDir, "partial.sqlite"));
    partialDb.db
      .prepare(
        "INSERT INTO analysis_runs (id, src_dir, status, started_at) VALUES (?,?,?,?)",
      )
      .run("run-partial", tmpDir, "running", new Date().toISOString());
    partialDb.saveFileResultsBatch([file], "run-partial");

    // Drop only `import` from a blob that still caches the other keys: they
    // must be preserved while the import map is rebuilt from the rows.
    const cached = { ...expected } as Record<string, unknown>;
    delete cached.import;
    partialDb.db
      .prepare("UPDATE file_blobs SET data_json = ? WHERE path = ?")
      .run(JSON.stringify(cached), "/partial.ts");

    const rehydrated = partialDb.loadFileResults("/partial.ts");
    expect(rehydrated).toEqual(expected);
    expect(JSON.stringify(rehydrated)).toBe(JSON.stringify(expected));

    // Omit only `tsTypes`: the cached import map must be kept while tsTypes is
    // rebuilt from its rows.
    const cachedTypes = { ...expected } as Record<string, unknown>;
    delete cachedTypes.tsTypes;
    partialDb.db
      .prepare("UPDATE file_blobs SET data_json = ? WHERE path = ?")
      .run(JSON.stringify(cachedTypes), "/partial.ts");

    const rehydratedTypes = partialDb.loadFileResults("/partial.ts");
    expect(rehydratedTypes).toEqual(expected);
    expect(JSON.stringify(rehydratedTypes)).toBe(JSON.stringify(expected));

    // Now omit only the files-column backed keys from a blob that still caches
    // import/tsTypes (and relations): those cached values must survive the
    // rebuild.
    const cachedColumns = {
      ...expected,
      relations: [] as ComponentFile["relations"],
    } as Record<string, unknown>;
    delete cachedColumns.starExports;
    delete cachedColumns.defaultExport;
    partialDb.db
      .prepare("UPDATE file_blobs SET data_json = ? WHERE path = ?")
      .run(JSON.stringify(cachedColumns), "/partial.ts");

    const rehydratedColumns = partialDb.loadFileResults("/partial.ts");
    expect(rehydratedColumns).toEqual(expected);
    expect(JSON.stringify(rehydratedColumns)).toBe(JSON.stringify(expected));
    partialDb.close();
  });

  it("backfills from defaults when a slim blob has no files row", () => {
    const orphanDb = new SqliteDB(path.join(tmpDir, "orphan.sqlite"));
    orphanDb.db
      .prepare("INSERT INTO file_blobs (path, data_json) VALUES (?, ?)")
      .run(
        "/orphan.ts",
        JSON.stringify({
          path: "/orphan.ts",
          fingerPrint: "6:6",
          hash: "orphan-hash",
          export: {},
          var: {},
        }),
      );

    const rehydrated = orphanDb.loadFileResults("/orphan.ts");
    expect(rehydrated).toEqual({
      path: "/orphan.ts",
      fingerPrint: "6:6",
      hash: "orphan-hash",
      package_id: undefined,
      import: {},
      export: {},
      starExports: [],
      defaultExport: null,
      tsTypes: {},
      var: {},
      relations: [],
    });
    orphanDb.close();
  });

  it("ignores nameless import and type rows when backfilling", () => {
    const db = new SqliteDB(path.join(tmpDir, "nameless.sqlite"));
    db.db
      .prepare("INSERT INTO file_blobs (path, data_json) VALUES (?, ?)")
      .run(
        "/nameless.ts",
        JSON.stringify({
          path: "/nameless.ts",
          fingerPrint: "6:6",
          hash: "nameless-hash",
          export: {},
          var: {},
        }),
      );
    db.db
      .prepare(
        `INSERT INTO files (path, package_id, hash, fingerprint, default_export, star_exports_json, entry_point)
         VALUES (?, NULL, ?, ?, NULL, '[]', NULL)`,
      )
      .run("/nameless.ts", "nameless-hash", "6:6");
    const fileId = (
      db.db.prepare("SELECT id FROM files WHERE path = ?").get("/nameless.ts") as {
        id: number;
      }
    ).id;
    const intern = (txt: string): number => {
      db.db
        .prepare("INSERT OR IGNORE INTO id_map (txt) VALUES (?)")
        .run(txt);
      return (
        db.db.prepare("SELECT n FROM id_map WHERE txt = ?").get(txt) as {
          n: number;
        }
      ).n;
    };
    const scopeId = intern("scope:module:/nameless.ts");
    db.db
      .prepare(
        "INSERT INTO scopes (id, file_id, parent_id, kind, entity_id, data_json) VALUES (?, ?, NULL, 'module', NULL, NULL)",
      )
      .run(scopeId, fileId);
    const insertEntity = db.db.prepare(
      "INSERT INTO entities (id, scope_id, kind, name, data_json) VALUES (?, ?, ?, NULL, '{}')",
    );
    insertEntity.run(intern("nameless-import"), scopeId, "import");
    insertEntity.run(intern("nameless-type"), scopeId, "type");
    const insertNullData = db.db.prepare(
      "INSERT INTO entities (id, scope_id, kind, name, data_json) VALUES (?, ?, ?, ?, NULL)",
    );
    insertNullData.run(intern("null-import"), scopeId, "import", "ghost-import");
    insertNullData.run(intern("null-type"), scopeId, "type", "ghost-type");

    const rehydrated = db.loadFileResults("/nameless.ts");
    expect(rehydrated?.import).toEqual({ "ghost-import": {} });
    expect(rehydrated?.tsTypes).toEqual({ "ghost-type": {} });
    db.close();
  });
});
