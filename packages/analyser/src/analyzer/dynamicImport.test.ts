import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import analyzeFiles from "../analyzer/index.ts";
import { PackageJson } from "../db/packageJson.ts";
import type { ComponentRelation } from "@nexiq/shared";

async function analyzeFixture(files: Record<string, string>, threads?: number) {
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
      undefined,
      undefined,
      threads,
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

  it("records destructured dynamic imports as named imports", async () => {
    const graph = await analyzeFixture({
      "loader.ts": `
        export async function loadState() {
          const { useCounter, default: fallback } = await import("./store");
          return [useCounter, fallback];
        }
      `,
      "store.ts": `export const useCounter = () => 1;\nexport default 2;\n`,
    });

    const imports = graph.files["/src/loader.ts"]!.import;
    expect(imports["useCounter"]).toMatchObject({
      localName: "useCounter",
      importedName: "useCounter",
      source: "/src/store.ts",
      type: "named",
      importKind: "value",
    });
    expect(imports["fallback"]).toMatchObject({
      localName: "fallback",
      importedName: null,
      source: "/src/store.ts",
      type: "default",
      importKind: "value",
    });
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

// Issue #98: `existsSync` answers true for a differently-cased name on a
// case-insensitive volume (macOS APFS), so extension probing used to persist
// `/src/lazy.tsx` even though the analysed file key is `/src/Lazy.tsx`.
describe("import target case matches analysed file keys", () => {
  it("keeps dynamic import targets equal to the analysed keys", async () => {
    const graph = await analyzeFixture({
      "App.ts": `
        export async function load() {
          const lower = await import("./lazy");
          const upper = await import("./Lazy");
          return [lower.label, upper.LazyThing];
        }
      `,
      "lazy.ts": `export const label = "lazy";\n`,
      "Lazy.tsx": `export function LazyThing() { return <div />; }\nexport default LazyThing;\n`,
    });

    // Both files coexist as distinct analysed keys.
    expect(graph.files["/src/lazy.ts"]).toBeDefined();
    expect(graph.files["/src/Lazy.tsx"]).toBeDefined();

    const targets = dynamicImports(
      graph.files["/src/App.ts"]!.relations ?? [],
    ).map((relation) => relation.to_id);
    expect(targets).toEqual(["/src/lazy.ts", "/src/Lazy.tsx"]);
    for (const target of targets) {
      expect(graph.files[target]).toBeDefined();
    }
  });

  it("keeps static import sources equal to the analysed keys", async () => {
    const graph = await analyzeFixture({
      "App.tsx": `
        import { modalValue } from "./modal";
        import { Modal } from "./Modal";
        import { chosen } from "./prefer";
        export function App() {
          return <Modal>{modalValue}{chosen}</Modal>;
        }
      `,
      "modal.ts": `export const modalValue = "modal";\n`,
      "Modal.tsx": `export function Modal(props: { children?: unknown }) { return <div>{props.children}</div>; }\n`,
      // Same-case extension order still decides: `.tsx` wins over `.ts`.
      "prefer.ts": `export const chosen = "ts";\n`,
      "prefer.tsx": `export const chosen = "tsx";\n`,
    });

    const imports = graph.files["/src/App.tsx"]!.import;
    expect(imports["modalValue"]?.source).toBe("/src/modal.ts");
    expect(imports["Modal"]?.source).toBe("/src/Modal.tsx");
    expect(graph.files["/src/Modal.tsx"]).toBeDefined();
    expect(graph.files["/src/modal.ts"]).toBeDefined();

    // Unambiguous probe: the normal known-extension order is unchanged.
    expect(imports["chosen"]?.source).toBe("/src/prefer.tsx");
  });

  // Worker-local ComponentDBs receive the analysed keys through the worker
  // session config; the fix must hold on that path too, not only serially.
  it("keeps import targets equal to analysed keys in the worker pool", async () => {
    const prevMinFiles = process.env["NEXIQ_MIN_FILES_FOR_WORKERS"];
    const prevMinPerWorker = process.env["NEXIQ_MIN_FILES_PER_WORKER"];
    process.env["NEXIQ_MIN_FILES_FOR_WORKERS"] = "1";
    process.env["NEXIQ_MIN_FILES_PER_WORKER"] = "1";
    try {
      const graph = await analyzeFixture(
        {
          "App.ts": `
            import { modalValue } from "./modal";
            export async function load() {
              const lazy = await import("./lazy");
              return [modalValue, lazy.label];
            }
          `,
          "lazy.ts": `export const label = "lazy";\n`,
          "Lazy.tsx": `export function LazyThing() { return <div />; }\n`,
          "modal.ts": `export const modalValue = "modal";\n`,
          "Modal.tsx": `export function Modal() { return <div />; }\n`,
        },
        2,
      );

      const imports = graph.files["/src/App.ts"]!.import;
      expect(imports["modalValue"]?.source).toBe("/src/modal.ts");
      const targets = dynamicImports(
        graph.files["/src/App.ts"]!.relations ?? [],
      ).map((relation) => relation.to_id);
      expect(targets).toEqual(["/src/lazy.ts"]);
    } finally {
      if (prevMinFiles === undefined) {
        delete process.env["NEXIQ_MIN_FILES_FOR_WORKERS"];
      } else {
        process.env["NEXIQ_MIN_FILES_FOR_WORKERS"] = prevMinFiles;
      }
      if (prevMinPerWorker === undefined) {
        delete process.env["NEXIQ_MIN_FILES_PER_WORKER"];
      } else {
        process.env["NEXIQ_MIN_FILES_PER_WORKER"] = prevMinPerWorker;
      }
    }
  }, 30000);
});
