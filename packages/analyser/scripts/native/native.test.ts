import { describe, expect, it } from "vitest";
import { classifyFile } from "../../src/analyzer/fileKind.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";

const available = isNativeAvailable();

describe.skipIf(!available)("native analyser facts", () => {
  it("extracts import specifiers with kinds", () => {
    const source = `
      import React from "react";
      import * as path from "node:path";
      import { a, b as c } from "./mod";
      import type { T } from "./types";
      import "./side-effect";
    `;
    const facts = extractFileFacts(source, "/proj/src/a.tsx");
    expect(facts.diagnostics).toEqual([]);
    expect(facts.imports.map((statement) => statement.source)).toEqual([
      "react",
      "node:path",
      "./mod",
      "./types",
      "./side-effect",
    ]);
    expect(facts.imports[0]?.specifiers[0]).toMatchObject({
      localName: "React",
      importedName: null,
      type: "default",
      importKind: "value",
    });
    expect(facts.imports[1]?.specifiers[0]).toMatchObject({
      localName: "path",
      importedName: "*",
      type: "namespace",
    });
    expect(facts.imports[2]?.specifiers).toMatchObject([
      { localName: "a", importedName: "a", type: "named" },
      { localName: "c", importedName: "b", type: "named" },
    ]);
    expect(facts.imports[3]?.importKind).toBe("type");
    expect(facts.imports[3]?.specifiers[0]).toMatchObject({
      localName: "T",
      importKind: "type",
    });
    expect(facts.imports[4]?.specifiers).toEqual([]);
  });

  it("extracts exports and re-exports", () => {
    const source = `
      export const a = 1, { b, c: d } = obj;
      export let e;
      export function fn() { return 1; }
      export function Comp() { return <div />; }
      export class Klass {}
      export type T = string;
      export interface I { x: number }
      export enum E { A }
      export default function Main() { return <div />; }
      export { x as y } from "./other";
      export * from "./star";
      export * as ns from "./ns";
    `;
    const facts = extractFileFacts(source, "/proj/src/a.tsx");
    expect(facts.diagnostics).toEqual([]);
    const byName = new Map(facts.exports.map((e) => [e.name, e]));
    expect(byName.get("a")).toMatchObject({ type: "named", exportKind: "value" });
    expect(byName.get("b")).toMatchObject({ type: "named", exportKind: "value" });
    expect(byName.get("d")).toMatchObject({ type: "named", exportKind: "value" });
    expect(byName.get("fn")).toMatchObject({
      type: "named",
      exportKind: "function",
    });
    expect(byName.get("Comp")).toMatchObject({
      type: "named",
      exportKind: "component",
    });
    expect(byName.get("Klass")).toMatchObject({
      type: "named",
      exportKind: "class",
    });
    expect(byName.get("T")).toMatchObject({ type: "type", exportKind: "type" });
    expect(byName.get("I")).toMatchObject({ type: "type", exportKind: "type" });
    expect(byName.get("E")).toMatchObject({
      type: "named",
      exportKind: "value",
    });
    expect(byName.get("Main")).toMatchObject({
      type: "default",
      exportKind: "component",
    });
    expect(byName.get("y")).toMatchObject({
      type: "named",
      exportKind: "value",
    });
    expect(facts.starExports.map((s) => s.source)).toEqual(["./star"]);

    const reExport = facts.imports.find((statement) => statement.reExport);
    expect(reExport).toMatchObject({
      source: "./other",
      specifiers: [
        { localName: "y", importedName: "x", type: "named", importKind: "value" },
      ],
    });
    const namespace = facts.imports.find(
      (statement) => statement.source === "./ns",
    );
    expect(namespace?.specifiers[0]).toMatchObject({
      localName: "ns",
      importedName: "ns",
      type: "named",
    });
  });

  it("names default exports like the analyser", () => {
    expect(
      extractFileFacts("export default memo(forwardRef(Inner));", "/a.tsx")
        .exports[0],
    ).toMatchObject({ name: "Inner", type: "default", exportKind: "value" });
    expect(
      extractFileFacts("export default () => <div />;", "/a.tsx").exports[0],
    ).toMatchObject({ name: "anonymous", exportKind: "component" });
    expect(
      extractFileFacts("const X = 1; export { X as default };", "/a.ts").exports[0],
    ).toMatchObject({ name: "default", type: "default" });
  });

  it("reports the skeleton declarations", () => {
    const facts = extractFileFacts(
      "const a = 1; let b; var c; function f() {} class K {}",
      "/a.ts",
    );
    expect(facts.declarations.map((d) => [d.name, d.kind])).toEqual([
      ["a", "const"],
      ["b", "let"],
      ["c", "var"],
      ["f", "function"],
      ["K", "class"],
    ]);
  });

  it("matches classifyFile flags", () => {
    const sources = [
      "const x = <div />;",
      "const x = <T,>(value: T) => value;",
      "const portal = createPortal(<div />, root);",
      "function useful() {}",
      "const s = 'createPortal';",
      "class A {}",
      "const c = 'classy';",
      "createRoot(el).render(<App />);",
      "hydrateRoot(el, <App />);",
      "export const v = 1;",
      "// <not jsx> and a classy user",
      "const tpl = `<span>${x}</span>`;",
    ];
    for (const source of sources) {
      expect(extractFileFacts(source, "/a.tsx").flags).toEqual(
        classifyFile(source),
      );
    }
  });

  it("reports parse diagnostics with locations", () => {
    const facts = extractFileFacts("const a = ;", "/broken.ts");
    expect(facts.diagnostics.length).toBeGreaterThan(0);
    expect(facts.diagnostics[0]?.loc.line).toBe(1);
  });

  it("uses 1-based lines and 0-based UTF-16 columns", () => {
    const facts = extractFileFacts(
      'const emoji = "😀";\nimport { x } from "./x";',
      "/a.ts",
    );
    expect(facts.imports[0]?.loc).toEqual({ line: 2, column: 0 });
  });
});


describe.skipIf(!available)("native analyser variables", () => {
  const varsOf = (source: string) =>
    extractFileFacts(source, "/a.tsx").vars.map((variable) => ({
      loc: `${variable.loc.line}:${variable.loc.column}`,
      kind: variable.kind,
      type: variable.type,
      nameType: variable.nameType,
      name: variable.name,
      declarationKind: variable.declarationKind,
    }));

  it("emits a declarator entry and a separate element entry for JSX initializers", () => {
    // The Babel analyser never reuses the declarator variable for the element:
    // its JSX branch falls through to the data branch, which overwrites the
    // variable's runtime type, so the JSX visitor creates `jsx@line:column`.
    expect(varsOf("const title = (<span />);")).toEqual([
      {
        loc: "1:6",
        kind: "normal",
        type: "jsx",
        nameType: "identifier",
        name: "title",
        declarationKind: "const",
      },
      {
        loc: "1:15",
        kind: "normal",
        type: "jsx",
        nameType: "identifier",
        name: "jsx@1:15",
        declarationKind: null,
      },
    ]);

    expect(
      varsOf("const el = (<div><b /></div>);").map((v) => [v.loc, v.name]),
    ).toEqual([
      ["1:6", "el"],
      ["1:12", "jsx@1:12"],
      ["1:17", "jsx@1:17"],
    ]);
  });

  it("classifies top-level components, hooks and classes", () => {
    const component = varsOf(
      'import React from "react";\nexport function App() {\n  return <div><span /></div>;\n}',
    );
    expect(component).toEqual([
      {
        loc: "2:16",
        kind: "component",
        type: "function",
        nameType: "identifier",
        name: "App",
        declarationKind: null,
      },
    ]);
    expect(
      extractFileFacts(
        'import React from "react";\nexport function App() {\n  return <div><span /></div>;\n}',
        "/a.tsx",
      ).vars[0]?.childCount,
    ).toBe(2);

    expect(varsOf("export function useThing() { return 1; }")).toEqual([
      {
        loc: "1:16",
        kind: "hook",
        type: "function",
        nameType: "identifier",
        name: "useThing",
        declarationKind: null,
      },
    ]);

    const klass = varsOf(
      'import React from "react";\nclass K {\n  render() { return <div />; }\n}',
    );
    expect(klass).toEqual([
      {
        loc: "2:6",
        kind: "component",
        type: "class",
        nameType: "identifier",
        name: "K",
        declarationKind: null,
      },
    ]);
    expect(
      extractFileFacts(
        'import React from "react";\nclass K {\n  render() { return <div />; }\n}',
        "/a.tsx",
      ).vars[0]?.childCount,
    ).toBe(1);
  });

  it("names inline state updater callbacks after their setter", () => {
    const vars = varsOf(
      'import { useState } from "react";\nconst [x, setX] = useState(0);\nsetX((v) => v + 1);',
    );
    expect(vars.find((v) => v.name === "setXUpdater")).toMatchObject({
      loc: "3:5",
      kind: "normal",
      type: "function",
      declarationKind: "const",
    });
  });

  it("uses pattern display names for object and array declarators", () => {
    expect(varsOf("const { a, b: c } = obj;\nconst [d, ...rest] = arr;")).toEqual([
      {
        loc: "1:6",
        kind: "normal",
        type: "data",
        nameType: "object",
        name: "{\n  a,\n  b: c\n}",
        declarationKind: "const",
      },
      {
        loc: "2:6",
        kind: "normal",
        type: "data",
        nameType: "array",
        name: "[d, ...rest]",
        declarationKind: "const",
      },
    ]);
  });

  it("emits enum members, namespaces and declare-function entries", () => {
    expect(
      varsOf("declare function f(): void;\nenum E { A, B }\nnamespace N { export const x = 1; }").map(
        (v) => [v.loc, v.kind, v.type, v.name, v.declarationKind],
      ),
    ).toEqual([
      ["1:17", "normal", "function", "f", "const"],
      ["2:5", "normal", "data", "E", "const"],
      ["2:9", "normal", "data", "A", "const"],
      ["2:12", "normal", "data", "B", "const"],
      ["3:10", "normal", "data", "N", "const"],
      ["3:27", "normal", "data", "x", "const"],
    ]);
  });
});

if (!available) {
  describe("native analyser facts", () => {
    it.skip("skipped: run `pnpm --filter @nexiq/analyser native:build`", () => {});
  });
}
