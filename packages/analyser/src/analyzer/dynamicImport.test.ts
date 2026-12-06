import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import analyzeFiles from "../analyzer/index.ts";
import { PackageJson } from "../db/packageJson.ts";
import type { ComponentRelation } from "@nexiq/shared";

async function analyzeFixture(files: Record<string, string>) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-dyn-import-"));
  const srcDir = path.join(tmpDir, "src");
  fs.mkdirSync(srcDir);

  try {
    for (const [name, code] of Object.entries(files)) {
      fs.writeFileSync(path.join(srcDir, name), code);
    }
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "dyn-import-test" }),
    );

    return await analyzeFiles(
      tmpDir,
      null,
      Object.keys(files).map((name) => `src/${name}`),
      new PackageJson(tmpDir),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function dynamicImports(relations: ComponentRelation[]): ComponentRelation[] {
  return relations.filter((relation) => relation.kind === "dynamic-import");
}

describe("dynamic import relations", () => {
  it("records a module-scope import() from a variable declarator", async () => {
    const graph = await analyzeFixture({
      "App.ts": `const mod = import("./mod");\nexport const value = mod;\n`,
      "mod.ts": `export const value = 42;\n`,
    });

    const relations = dynamicImports(
      graph.files["/src/App.ts"]!.relations ?? [],
    );
    expect(relations).toHaveLength(1);
    expect(relations[0]).toMatchObject({
      from_id: "scope:module:/src/App.ts",
      to_id: "/src/mod.ts",
      kind: "dynamic-import",
      line: 1,
      column: 12,
      data_json: { source: "./mod" },
    });
    expect(relations[0]!.column).not.toBeNull();
  });

  it("attributes an import() inside a function to that function", async () => {
    const graph = await analyzeFixture({
      "App.tsx": `
        export function App() {
          import("./Lazy");
          return <div />;
        }
      `,
      "Lazy.tsx": `export default function Lazy() { return <div />; }\n`,
    });

    const file = graph.files["/src/App.tsx"]!;
    const relations = dynamicImports(file.relations ?? []);
    expect(relations).toHaveLength(1);
    expect(relations[0]!.to_id).toBe("/src/Lazy.tsx");

    const appId = Object.values(file.var).find(
      (variable) =>
        variable.kind === "component" &&
        variable.name.type === "identifier" &&
        variable.name.name === "App",
    )?.id;
    expect(relations[0]!.from_id).toBe(appId);
  });

  it("records import() in a non-React file", async () => {
    const graph = await analyzeFixture({
      "loader.ts": `
        export async function load() {
          const mod = await import("./mod");
          return mod.value;
        }
      `,
      "mod.ts": `export const value = 1;\n`,
    });

    const file = graph.files["/src/loader.ts"]!;
    const relations = dynamicImports(file.relations ?? []);
    expect(relations).toHaveLength(1);
    expect(relations[0]!.to_id).toBe("/src/mod.ts");
    expect(relations[0]!.from_id).not.toBe("scope:module:/src/loader.ts");
  });

  it("skips external, unresolved, and non-literal specifiers", async () => {
    const graph = await analyzeFixture({
      "App.ts": `
        import("some-pkg");
        import("./missing");
        const name = "./mod";
        import(name);
      `,
      "mod.ts": `export const value = 1;\n`,
    });

    expect(
      dynamicImports(graph.files["/src/App.ts"]!.relations ?? []),
    ).toEqual([]);
  });
});
