import { decodeRowPayload } from "@nexiq/shared/db";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { analyzeProject } from "./lib.ts";
import { SqliteDB } from "./db/sqlite.ts";

type ReExportRow = {
  file_id: string;
  from_id: string;
  to_id: string;
  kind: string;
  line: number | null;
  column: number | null;
  data_json: string | null;
};

type FileRow = { id: string; path: string };
type EntityRow = { id: string; name: string; kind: string };

describe("re-export relations", () => {
  let tmpDir: string;
  let projectDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-reexport-"));
    projectDir = path.join(tmpDir, "project");
    dbPath = path.join(tmpDir, "graph.sqlite");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "reexport", version: "1.0.0" }),
    );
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

  function write(relative: string, code: string): void {
    const filePath = path.join(projectDir, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, code);
  }

  async function analyze(): Promise<SqliteDB> {
    await analyzeProject(projectDir, {
      monorepo: false,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
    });
    return new SqliteDB(dbPath, { readonly: true });
  }

  function fileByPath(db: SqliteDB, suffix: string): FileRow {
    const row = db.db
      .prepare("SELECT id, path FROM files WHERE path LIKE ?")
      .get(`%${suffix}`) as FileRow | undefined;
    expect(row).toBeDefined();
    return row!;
  }

  function entityByName(
    db: SqliteDB,
    name: string,
    kind = "component",
  ): EntityRow {
    const row = db.db
      .prepare(
        "SELECT id, name, kind FROM entities WHERE name = ? AND kind = ? LIMIT 1",
      )
      .get(name, kind) as EntityRow | undefined;
    expect(row).toBeDefined();
    return db.demapRowIds(row!, ["id"]);
  }

  function reExports(db: SqliteDB): ReExportRow[] {
    return db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 're-export'",
      )
      .all() as ReExportRow[];
  }

  it("records a single-hop named re-export with its source location", async () => {
    write("src/real.tsx", `export const Real = () => <div />;\n`);
    write("src/barrel.ts", `export { Real } from "./real";\n`);

    const db = await analyze();
    const real = entityByName(db, "Real");
    const barrel = fileByPath(db, "/src/barrel.ts");

    const rows = reExports(db);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row!.file_id).toBe(barrel.id);
    expect(row!.from_id).toBe(`symbol:re-export:${barrel.path}:Real`);
    expect(row!.to_id).toBe(real.id);
    expect(row!.line).toBe(1);
    expect(row!.column).toBeGreaterThanOrEqual(0);

    const data = JSON.parse(decodeRowPayload(row!.data_json ?? "{}")) as {
      name?: string;
      importedName?: string;
      source?: string;
    };
    expect(data.name).toBe("Real");
    expect(data.importedName).toBe("Real");
    expect(data.source).toBe("/src/real.tsx");

    db.close();
  });

  it("resolves `export { default } from` to the default export's entity", async () => {
    write(
      "src/real.tsx",
      `export default function DefaultThing() {\n  return <div />;\n}\n`,
    );
    write("src/barrel.ts", `export { default } from "./real";\n`);

    const db = await analyze();
    const target = entityByName(db, "DefaultThing");
    const barrel = fileByPath(db, "/src/barrel.ts");

    const rows = reExports(db);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row!.file_id).toBe(barrel.id);
    expect(row!.to_id).toBe(target.id);

    const data = JSON.parse(decodeRowPayload(row!.data_json ?? "{}")) as {
      name?: string;
      importedName?: string;
    };
    expect(data.name).toBe("default");
    expect(data.importedName).toBe("default");

    db.close();
  });

  it("follows a chained two-hop barrel down to the original declaration", async () => {
    write("src/real.tsx", `export const Deep = () => <div />;\n`);
    write("src/middle.ts", `export { Deep } from "./real";\n`);
    write("src/barrel.ts", `export { Deep as Aliased } from "./middle";\n`);

    const db = await analyze();
    const real = entityByName(db, "Deep");
    const middle = fileByPath(db, "/src/middle.ts");
    const barrel = fileByPath(db, "/src/barrel.ts");

    const rows = reExports(db);
    expect(rows).toHaveLength(2);

    const middleEdge = rows.find((row) => row.file_id === middle.id);
    const barrelEdge = rows.find((row) => row.file_id === barrel.id);
    expect(middleEdge?.to_id).toBe(real.id);
    expect(barrelEdge?.to_id).toBe(real.id);

    const barrelData = JSON.parse(decodeRowPayload(barrelEdge?.data_json ?? "{}")) as {
      name?: string;
      importedName?: string;
    };
    expect(barrelData.name).toBe("Aliased");
    expect(barrelData.importedName).toBe("Deep");

    db.close();
  });

  it("restores re-export relations from the persisted file results", async () => {
    write("src/real.tsx", `export const Real = () => <div />;\n`);
    write("src/barrel.ts", `export { Real } from "./real";\n`);

    const db = await analyze();
    const barrel = fileByPath(db, "/src/barrel.ts");
    const real = entityByName(db, "Real");

    const restored = db.loadFileResults(barrel.path);
    expect(restored).toBeDefined();
    const edge = restored!.relations?.find(
      (relation) => relation.kind === "re-export",
    );
    expect(edge).toBeDefined();
    expect(edge!.to_id).toBe(real.id);
    expect(edge!.line).toBe(1);

    db.close();
  });
});
