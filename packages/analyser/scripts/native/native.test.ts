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

if (!available) {
  describe("native analyser facts", () => {
    it.skip("skipped: run `pnpm --filter @nexiq/analyser native:build`", () => {});
  });
}
