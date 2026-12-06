import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "../lib.ts";
import { SqliteDB } from "./sqlite.ts";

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

        // The blob must not carry the var tree anymore; the test then strips
        // it defensively so it also covers blobs written before the slimming.
        const blobs = db.db
          .prepare("SELECT data_json FROM file_blobs")
          .all() as Array<{ data_json: string }>;
        for (const blob of blobs) {
          expect(blob.data_json).not.toContain('"var":');
        }
        db.db
          .prepare(
            "UPDATE file_blobs SET data_json = json_remove(data_json, '$.var', '$.blockScopes')",
          )
          .run();

        for (const filePath of persistedPaths) {
          const rehydrated = db.loadFileResults(filePath);
          expect(rehydrated, filePath).toBeDefined();
          expect(JSON.stringify(rehydrated), filePath).toBe(
            JSON.stringify(graph.files[filePath]),
          );
        }

        // A warm run reads the same file twice; the second read reuses the
        // row-built tree, and deleting the file invalidates that memo.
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
