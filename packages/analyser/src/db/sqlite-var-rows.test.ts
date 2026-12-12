import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "../lib.ts";
import { SqliteDB } from "./sqlite.ts";
import {
  decodeBlobPayload,
  encodeBlobPayload,
} from "@nexiq/shared/db";

const FIXTURE: Record<string, string> = {
  "src/shapes.tsx": [
    "import { useEffect, useState } from \"react\";",
    "",
    "export interface ShapeProps { label: string }",
    "",
    "export const ShapeBadge = ({ label }: ShapeProps) => (",
    "  <span title={label}>{label}</span>",
    ");",
    "",
    "export class ShapeBox {",
    "  value = 1;",
    "  render() {",
    "    const local = this.value + 1;",
    "    return <b>{local}</b>;",
    "  }",
    "}",
    "",
    "export const Shape = ({ label }: ShapeProps) => {",
    "  const [open, setOpen] = useState(false);",
    "  useEffect(() => {",
    "    setOpen((n) => !n);",
    "  }, []);",
    "",
    "  function toggle() {",
    "    const inside = () => setOpen((n) => !n);",
    "    return inside;",
    "  }",
    "",
    "  if (open) {",
    "    function insideBlock() {",
    "      return <ShapeBadge label={`open:${label}`} />;",
    "    }",
    "    void insideBlock;",
    "    const callback = () => <ShapeBadge label={label} />;",
    "    void callback;",
    "  } else {",
    "    const callback = () => <ShapeBox />;",
    "    void callback;",
    "  }",
    "",
    "  return (",
    "    <div onClick={() => toggle()}>",
    "      <ShapeBadge label={label} />",
    "      {label ? <span>{label}</span> : null}",
    "    </div>",
    "  );",
    "};",
    "",
  ].join("\n"),
  "src/shadow.ts": [
    "export const shared = 1;",
    "",
    "export function outer() {",
    "  const shared = 2;",
    "  function inner() {",
    "    const shared = 3;",
    "    return shared;",
    "  }",
    "  return inner() + shared;",
    "}",
    "",
    "export const value = outer();",
    "",
  ].join("\n"),
  "src/index.tsx": [
    "import { Shape } from \"./shapes\";",
    "import { value } from \"./shadow\";",
    "",
    "export const App = () => <Shape label={`n=${value}`} />;",
    "export default App;",
    "",
  ].join("\n"),
};

describe("sqlite var rows fidelity", () => {
  it("rebuilds the var tree byte-identically from rows alone", async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-var-rows-"));
    const dbPath = path.join(projectDir, ".nexiq", "cache.sqlite");

    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "var-rows-fixture", version: "1.0.0" }),
    );
    for (const [name, source] of Object.entries(FIXTURE)) {
      const target = path.join(projectDir, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, source);
    }

    try {
      const graph = await analyzeProject(projectDir, {
        monorepo: false,
        sqlitePath: dbPath,
        fileWorkerThreads: 1,
      });

      const db = new SqliteDB(dbPath);
      try {
        const persistedPaths = db.getPackageFilePaths();
        expect(persistedPaths.length).toBe(Object.keys(graph.files).length);

        // #62: same-name declarations must become distinct entities, each in
        // its own scope. Nesting is carried by the scope graph, not by
        // denormalized parent-child relation rows (v15 stopped writing them).
        const sharedRows = db.db
          .prepare(
            "SELECT id, scope_id, line FROM entities WHERE name = 'shared' ORDER BY line",
          )
          .all() as Array<{ id: string; scope_id: string; line: number }>;
        expect(sharedRows).toHaveLength(3);
        expect(new Set(sharedRows.map((row) => row.id)).size).toBe(3);
        expect(new Set(sharedRows.map((row) => row.scope_id)).size).toBe(3);
        for (const row of sharedRows) {
          expect(
            db.db
              .prepare("SELECT 1 FROM scopes WHERE id = ?")
              .get(row.scope_id),
          ).toBeDefined();
        }
        const parentChildRows = db.db
          .prepare(
            "SELECT COUNT(*) AS count FROM relations WHERE kind = 'parent-child'",
          )
          .get() as { count: number };
        expect(parentChildRows.count).toBe(0);

        // Fast path: the var tree and block scopes stay in the blob.
        const blobs = db.db
          .prepare("SELECT data_json FROM file_blobs")
          .all() as Array<{ data_json: string | Buffer }>;
        for (const blob of blobs) {
          expect(decodeBlobPayload(blob.data_json)).toContain('"var":');
        }
        for (const filePath of persistedPaths) {
          const rehydrated = db.loadFileResults(filePath);
          expect(rehydrated, filePath).toBeDefined();
          expect(JSON.stringify(rehydrated), filePath).toBe(
            JSON.stringify(graph.files[filePath]),
          );
        }

        // Fallback path: strip exactly what a pre-var-rows blob would omit
        // and rebuild the same tree from rows. Blobs are stored compressed,
        // so strip via decode/edit/encode instead of SQL json_remove.
        const stripRows = db.db
          .prepare("SELECT path, data_json FROM file_blobs")
          .all() as Array<{ path: string; data_json: string | Buffer }>;
        const stripStmt = db.db.prepare(
          "UPDATE file_blobs SET data_json = ? WHERE path = ?",
        );
        for (const row of stripRows) {
          const parsed = JSON.parse(
            decodeBlobPayload(row.data_json),
          ) as Record<string, unknown>;
          delete parsed.var;
          delete parsed.blockScopes;
          stripStmt.run(encodeBlobPayload(JSON.stringify(parsed)), row.path);
        }
        for (const filePath of persistedPaths) {
          const rehydrated = db.loadFileResults(filePath);
          expect(rehydrated, filePath).toBeDefined();
          expect(JSON.stringify(rehydrated), filePath).toBe(
            JSON.stringify(graph.files[filePath]),
          );
        }

        // A warm run can read the same fallback file twice; the second read
        // reuses the row-built tree, and deleting the file invalidates it.
        const firstPath = persistedPaths[0];
        expect(firstPath).toBeDefined();
        if (!firstPath) return;
        const again = db.loadFileResults(firstPath);
        expect(JSON.stringify(again)).toBe(
          JSON.stringify(graph.files[firstPath]),
        );
        db.deleteFile(firstPath);
        expect(db.loadFileResults(firstPath)).toBeUndefined();
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  }, 30000);
});
