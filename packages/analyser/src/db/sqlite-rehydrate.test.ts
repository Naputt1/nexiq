import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "../lib.ts";
import { SqliteDB } from "./sqlite.ts";

/**
 * Commit C fidelity gate: the per-package sqlite round-trip must be lossless.
 * JSON.stringify(loadFileResults(path)) has to be byte-identical to the file
 * object the in-memory path returns (File.getData()), because the workspace
 * merge now rehydrates files from the persisted blobs instead of holding the
 * serialized copies (sqlite as source of truth).
 */
describe("sqlite rehydration fidelity", () => {
  it("rehydrates every analyzed file byte-identically to the in-memory getData() form", async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-rehydrate-"));
    const dbPath = path.join(projectDir, ".nexiq", "cache.sqlite");

    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "rehydrate-fixture", version: "1.0.0" }),
    );
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });

    fs.writeFileSync(
      path.join(projectDir, "src", "helper.ts"),
      [
        "export interface HelperProps {",
        "  value: string;",
        "  onChange?: (next: string) => void;",
        "}",
        "",
        "export type HelperMap = Record<string, HelperProps>;",
        "",
        "export const helperConstant = 42;",
        "",
        "export function helperFn(input: string): string {",
        "  if (input.length > 2) {",
        "    const scoped = input.toUpperCase();",
        "    return scoped;",
        "  }",
        "  return input;",
        "}",
        "",
        "export default function helperDefault() {",
        "  return helperConstant;",
        "}",
        "",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(projectDir, "src", "App.tsx"),
      [
        "import { useEffect, useState, memo } from \"react\";",
        "import helperFn, { HelperProps, helperConstant } from \"./helper\";",
        "",
        "interface AppProps {",
        "  title?: HelperProps[\"value\"];",
        "}",
        "",
        "const Inner = ({ label }: { label: string }) => {",
        "  const [state, setState] = useState(0);",
        "  useEffect(() => {",
        "    setState((n) => n + 1);",
        "  }, []);",
        "  const items = [1, 2, 3];",
        "  for (const item of items) {",
        "    const blockOnly = item * 2;",
        "    void blockOnly;",
        "  }",
        "  return (",
        "    <div>",
        "      <span>{label}</span>",
        "      {items.map((n) => (<b key={n}>{n}</b>))}",
        "    </div>",
        "  );",
        "};",
        "",
        "const App = memo(({ title }: AppProps) => {",
        "  const text = helperFn(title ?? \"app\") + helperConstant;",
        "  return <Inner label={text} />;",
        "});",
        "",
        "export default App;",
        "",
      ].join("\n"),
    );

    try {
      const graph = await analyzeProject(projectDir, {
        monorepo: false,
        sqlitePath: dbPath,
        fileWorkerThreads: 1,
      });

      const db = new SqliteDB(dbPath, { readonly: true });
      try {
        const persistedPaths = db.getPackageFilePaths();
        expect(persistedPaths.length).toBeGreaterThan(0);
        expect(Object.keys(graph.files).length).toBe(persistedPaths.length);

        for (const filePath of persistedPaths) {
          const rehydrated = db.loadFileResults(filePath);
          expect(rehydrated).toBeDefined();
          // Byte-identical round-trip, not just structural equality: the
          // workspace merge relies on the blob being exactly the JSON the
          // in-memory path produces.
          expect(JSON.stringify(rehydrated)).toBe(
            JSON.stringify(graph.files[filePath]),
          );
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
