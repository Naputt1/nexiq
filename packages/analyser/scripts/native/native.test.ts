import { describe, expect, it } from "vitest";
import { classifyFile } from "../../src/analyzer/fileKind.ts";
import { getDeterministicId } from "../../src/utils/hash.ts";
import {
  extractFileFacts,
  extractFileFactsBatch,
  extractFileSignaturesBatch,
  isNativeAvailable,
} from "./index.ts";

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

describe.skipIf(!available)("native analyser block scopes", () => {
  const factsOf = (source: string) => extractFileFacts(source, "/a.tsx");
  const blockParent = (
    scope: ReturnType<typeof factsOf>["blockScopes"][number],
  ) => {
    const parent = scope.parent;
    if (!parent) return "root";
    if (parent.kind === "block" && parent.start && parent.end) {
      return `block ${parent.start.line}:${parent.start.column}`;
    }
    if (parent.kind === "variable" && parent.owner) {
      const owner = parent.owner;
      return `variable ${owner.kind}/${owner.type} ${owner.name}`;
    }
    return "root";
  };

  it("emits every analyser block scope with its variable or block parent", () => {
    const facts = factsOf(`function outer(a) {
  if (a) {
    for (const item of a) {
      consume(item);
    }
  }
  switch (a) {
    case 1: break;
  }
  try { return 1; } catch ({ message }) { const msg = message; }
}
`);

    expect(
      facts.blockScopes.map((scope) => ({
        span: `${scope.start.line}:${scope.start.column}-${scope.end.line}:${scope.end.column}`,
        parent: blockParent(scope),
      })),
    ).toEqual([
      { span: "2:9-6:3", parent: "variable normal/function outer" },
      { span: "3:4-5:5", parent: "block 2:9" },
      { span: "3:26-5:5", parent: "block 3:4" },
      { span: "7:2-9:3", parent: "variable normal/function outer" },
      { span: "10:6-10:19", parent: "variable normal/function outer" },
      { span: "10:20-10:64", parent: "variable normal/function outer" },
      { span: "10:40-10:64", parent: "block 10:20" },
    ]);
  });

  it("places catch parameters and entries in the catch block", () => {
    const facts = factsOf(`function outer() {
  try { run(); } catch (err) { const msg = err; }
  try { run(); } catch ({ message, code = 1, ...rest }) { const copy = message; }
}
`);

    expect(
      facts.blockedVars.map((entry) => [
        `${entry.blockStart.line}:${entry.blockStart.column}`,
        entry.kind,
        entry.type,
        entry.name,
        `${entry.line}:${entry.column}`,
      ]),
    ).toEqual([
      ["2:17", "normal", "data", "err", "2:24"],
      ["2:29", "normal", "data", "msg", "2:37"],
      ["3:17", "normal", "data", "message", "3:26"],
      ["3:17", "normal", "data", "rest", "3:48"],
      ["3:56", "normal", "data", "copy", "3:64"],
    ]);
  });

  it("parents blocks inside a memo callback to the memo variable", () => {
    const facts = factsOf(`import { useMemo } from "react";
function C() {
  const value = useMemo(() => {
    if (ok) {
      const inner = 1;
    }
    return inner;
  }, []);
  return <div>{value}</div>;
}
`);

    expect(facts.blockScopes).toHaveLength(1);
    expect(facts.blockScopes[0]).toMatchObject({
      start: { line: 4, column: 12 },
      end: { line: 6, column: 5 },
      parent: {
        kind: "variable",
        owner: {
          kind: "memo",
          type: "function",
          name: "value",
          line: 3,
          column: 8,
        },
      },
    });
    expect(facts.blockedVars.map((entry) => entry.name)).toEqual(["inner"]);
  });

  it("does not create arrow variables inside a block scope", () => {
    const facts = factsOf(`function outer() {
  if (ok) {
    const helper = () => 1;
    const data = helper();
  }
}
`);

    expect(facts.vars.map((variable) => variable.name)).toEqual(["outer"]);
    expect(facts.blockedVars.map((entry) => [entry.kind, entry.type, entry.name])).toEqual([
      ["normal", "data", "data"],
    ]);
  });
});

describe.skipIf(!available)("native analyser types", () => {
  const typesOf = (source: string) => extractFileFacts(source, "/proj/src/types.ts").tsTypes;

  it("extracts type aliases with unions, refs and literal bodies", () => {
    const declarations = typesOf(`
      type Id = string;
      type Box<T> = T | null;
      type Props = { a: string; b?: number; [key: string]: unknown };
      type Fn = (a: string, ...rest: number[]) => void;
      type WithThis = (this: Window, event: Event) => void;
    `);

    expect(declarations.map((declaration) => declaration.name.name)).toEqual([
      "Id",
      "Box",
      "Props",
      "Fn",
      "WithThis",
    ]);
    expect(declarations[0]?.body).toEqual({ type: "string" });
    expect(declarations[1]?.body).toEqual({
      type: "union",
      members: [
        { type: "ref", refType: "named", name: "T" },
        { type: "null" },
      ],
    });
    expect(declarations[2]?.body).toEqual({
      type: "type-literal",
      members: [
        {
          signatureType: "property",
          name: "a",
          type: { type: "string" },
          loc: { line: 4, column: 21 },
        },
        {
          signatureType: "property",
          name: "b",
          type: { type: "number" },
          optional: true,
          loc: { line: 4, column: 32 },
        },
        {
          signatureType: "index",
          type: { type: "unknown" },
          parameter: { name: "key", type: { type: "string" } },
        },
      ],
    });
    expect(declarations[3]?.body).toMatchObject({
      type: "function",
      parameters: [
        {
          param: { type: "named", name: "a" },
          typeData: { type: "string" },
        },
        {
          param: { type: "rest-element", name: "rest" },
          typeData: { type: "array", element: { type: "number" } },
        },
      ],
      return: { type: "void" },
    });
    expect(declarations[4]?.body).toMatchObject({
      type: "function",
      parameters: [
        {
          param: { type: "named", name: "this" },
          typeData: { type: "ref", refType: "named", name: "Window" },
        },
        {
          param: { type: "named", name: "event" },
          typeData: { type: "ref", refType: "named", name: "Event" },
        },
      ],
    });
  });

  it("extracts interfaces with extends, params and method signatures", () => {
    const declarations = typesOf(`
      interface Base<T> extends A.B, C {
        x: T;
        m?(y?: string): void;
      }
    `);

    expect(declarations).toHaveLength(1);
    expect(declarations[0]).toMatchObject({
      type: "interface",
      name: { type: "identifier", name: "Base" },
      extends: ["A.B", "C"],
      params: { T: { name: "T" } },
    });
    expect(declarations[0]?.body).toEqual([
      {
        signatureType: "property",
        name: "x",
        type: { type: "ref", refType: "named", name: "T" },
        loc: { line: 3, column: 8 },
      },
      {
        signatureType: "method",
        name: "m",
        params: [],
        parameters: [
          {
            param: { type: "named", name: "y" },
            typeData: { type: "string" },
            optional: true,
          },
        ],
        return: { type: "void" },
        optional: true,
        loc: { line: 4, column: 8 },
      },
    ]);
  });

  it("preserves explicit type parentheses", () => {
    const declarations = typesOf("type P = (string | null);");

    expect(declarations[0]?.body).toEqual({
      type: "parenthesis",
      members: {
        type: "union",
        members: [{ type: "string" }, { type: "null" }],
      },
    });
  });

  it("supports object and array pattern parameters", () => {    const declarations = typesOf(`
      type P = ({ a, b: [c] }: { a: string; b: number[] }) => void;
    `);

    expect(declarations[0]?.body).toMatchObject({
      type: "function",
      parameters: [
        {
          param: {
            type: "object-pattern",
            property: [
              { type: "object-property", shorthand: true, key: "a" },
              {
                type: "object-property",
                shorthand: false,
                key: "b",
                value: {
                  type: "array-pattern",
                  elements: [{ type: "named", name: "c" }],
                },
              },
            ],
          },
        },
      ],
    });
  });

  it("parses JSX inside a .ts file without dropping facts", () => {
    const facts = extractFileFacts(
      `type A = string;
export function App() {
  return <div>ok</div>;
}`,
      "/proj/src/App.ts",
    );

    expect(facts.diagnostics).toEqual([]);
    expect(facts.tsTypes.map((declaration) => declaration.name.name)).toEqual([
      "A",
    ]);
    expect(facts.exports.map((entry) => entry.name)).toEqual(["App"]);
  });

  it("still parses angle-bracket type assertions in .ts", () => {
    const facts = extractFileFacts(
      "const value = <Foo>input; type A = string;",
      "/proj/src/assert.ts",
    );

    expect(facts.diagnostics).toEqual([]);
    expect(facts.tsTypes.map((declaration) => declaration.name.name)).toEqual([
      "A",
    ]);
  });
});

describe.skipIf(!available)("native analyser entry points", () => {
  it("detects createRoot().render() and hydrateRoot()", () => {
    const source = `
      import { createRoot } from "react-dom/client";
      import * as ReactDOM from "react-dom/client";
      const root = createRoot(container);
      root.render(<App />);
      ReactDOM.hydrateRoot(container, <Root />);
    `;

    const facts = extractFileFacts(source, "/proj/src/main.tsx");
    expect(facts.entryPoint).toMatchObject({
      kind: "hydrateRoot",
      component: "Root",
    });
  });

  it("detects a namespace createRoot().render() call", () => {
    const source = `
      import * as ReactDOM from "react-dom/client";
      ReactDOM.createRoot(container).render(<App />);
    `;

    const facts = extractFileFacts(source, "/proj/src/main.tsx");
    expect(facts.entryPoint).toMatchObject({
      kind: "createRoot",
      component: "App",
    });
  });

  it("stays absent without a React root call", () => {
    const facts = extractFileFacts(
      "import { createRoot } from 'other'; createRoot(el);",
      "/proj/src/main.tsx",
    );

    expect(facts.entryPoint).toBeNull();
  });
});

describe.skipIf(!available)("native analyser render tree", () => {
  it("emits the JSX, loop, conditional and attribute nodes", () => {
    const source = `
      const go = () => {};
      const view = (
        <div title="hello">
          {items.map((item) => (
            <span key={item.id} onClick={() => go(item)}>
              {item.ok ? <A /> : <B />}
            </span>
          ))}
        </div>
      );
    `;

    const facts = extractFileFacts(source, "/proj/src/view.tsx");
    const root = facts.vars.find((variable) => variable.render)?.render;
    expect(root?.tag).toBe("div");
    expect(root?.dependencies).toMatchObject([
      { name: "title", value: { type: "literal-type" } },
    ]);

    const loop = root?.children.find((render) => render.tag === "Loop");
    expect(loop?.dependencies).toEqual([]);

    const span = loop?.children.find((render) => render.tag === "span");
    expect(span?.dependencies[0]).toMatchObject({
      name: "key",
      value: { type: "ref", refType: "named", name: "item" },
      valuePath: ["id"],
    });

    const attribute = span?.children.find(
      (render) => render.kind === "attribute",
    );
    expect(attribute?.tag).toBe("onClick");

    const conditional = span?.children.find(
      (render) => render.tag === "Ternary",
    );
    expect(conditional?.children.map((render) => render.tag)).toEqual([
      "A",
      "B",
    ]);
  });

  it("attaches component roots and workspace dependency targets", () => {
    const source = `
      import { FormattedMessage } from "react-intl";
      import { Banner } from "./banner";
      const Card = () => <div />;
      const Widget = () => {
        const title = <FormattedMessage id="title" />;
        return <><Card /><Banner />{title}</>;
      };
    `;

    const facts = extractFileFacts(
      source,
      "/proj/src/widget.tsx",
      ["Banner"],
      { Banner: "banner-export-id" },
    );
    const widget = facts.vars.find((variable) => variable.name === "Widget");
    const fragment = widget?.children.find(
      (render) => render.tag === "Fragment",
    );
    expect(fragment?.children.map((render) => render.tag)).toEqual([
      "Card",
      "Banner",
    ]);

    const banner = fragment?.children.find(
      (render) => render.tag === "Banner",
    );
    expect(banner?.srcId).toBe("banner-export-id");
    expect(banner?.isDependency).toBe(false);

    const title = widget?.var.find(
      (variable) => variable.name.startsWith("jsx@") && variable.render,
    );
    expect(title?.render?.tag).toBe("FormattedMessage");
    expect(title?.render?.srcId).toBe("FormattedMessage");
    expect(title?.render?.isDependency).toBe(true);
  });

  it("leaves unresolved workspace render targets explicit", () => {
    const source = `
      import { Wrapped } from "./local";
      const App = () => <Wrapped />;
    `;

    const facts = extractFileFacts(source, "/proj/src/app.tsx", [
      "Wrapped",
    ]);
    const app = facts.vars.find((variable) => variable.name === "App");
    expect(app?.children[0]).toMatchObject({
      tag: "Wrapped",
      srcId: "unresolved:Wrapped",
      isDependency: false,
    });
  });
});

describe.skipIf(!available)("native analyser batch", () => {
  const files = [
    {
      path: "/proj/src/app.tsx",
      source: `
        import { Widget } from "./widget";
        import { helper } from "./helper";
        export const App = () => <Widget label={helper()} />;
        export default App;
        export { value as renamed } from "./values";
        export * from "./barrel";
        export type Props = { x: string };
      `,
      workspaceImports: ["Widget"],
      workspaceExports: { Widget: "widget-export-id" } as Record<string, string>,
    },
    {
      path: "/proj/src/widget.tsx",
      source: `
        export function Widget({ label }: { label: string }) {
          return <span>{label}</span>;
        }
      `,
    },
    {
      path: "/proj/src/parse-error.tsx",
      source: `
        export const App = () => <div />;
        const broken = ;
      `,
    },
  ];

  const inputs = files.map((file) => ({
    path: file.path,
    source: file.source,
    workspaceImports: file.workspaceImports,
    workspaceExportsJson: file.workspaceExports
      ? JSON.stringify(file.workspaceExports)
      : undefined,
  }));

  it("returns the same facts as the single-file entry, in input order", () => {
    const batch = extractFileFactsBatch(inputs, 4);
    expect(batch.map((entry) => entry.index)).toEqual([0, 1, 2]);
    for (const [index, file] of files.entries()) {
      const entry = batch[index]!;
      expect(entry.error).toBeNull();
      expect(entry.facts).toEqual(
        extractFileFacts(
          file.source,
          file.path,
          file.workspaceImports,
          file.workspaceExports,
        ),
      );
    }
  });

  it("accumulates identically for every thread count", () => {
    const serial = JSON.stringify(extractFileFactsBatch(inputs, 1));
    for (const threads of [2, 4, 8]) {
      expect(JSON.stringify(extractFileFactsBatch(inputs, threads))).toBe(
        serial,
      );
    }
  });

  it("produces export signatures matching the extracted facts", () => {
    const signatures = extractFileSignaturesBatch(inputs, 4);
    const batch = extractFileFactsBatch(inputs, 4);
    for (const [index, file] of files.entries()) {
      const signature = signatures[index]!;
      const facts = batch[index]!.facts;
      expect(signature.error).toBeNull();
      expect(signature.signature).not.toBeNull();
      if (!facts || !signature.signature) continue;
      const variableIds = new Map<string, string>();
      const visit = (vars: typeof facts.vars) => {
        for (const variable of vars) {
          variableIds.set(variable.name, variable.id);
          visit(variable.var);
        }
      };
      visit(facts.vars);
      const typeIds = new Map(
        facts.tsTypes
          .filter((type) => type.name?.name)
          .map((type) => [
            type.name.name,
            getDeterministicId(file.path, type.name.name),
          ]),
      );
      let defaultName: string | null = null;
      const expected = facts.exports.map((exported) => {
        if (exported.type === "default") defaultName = exported.name;
        return {
          name: exported.name,
          localId:
            variableIds.get(exported.name) ??
            typeIds.get(exported.name) ??
            null,
          fallbackId: getDeterministicId(file.path, exported.name),
        };
      });
      expect(signature.signature.exports).toEqual(expected);
      expect(signature.signature.defaultName).toBe(defaultName);
      expect(signature.signature.stars).toEqual(
        facts.starExports.map((star) => star.source),
      );
      expect(signature.signature.imports).toEqual(
        facts.imports.flatMap((declaration) =>
          declaration.specifiers.map((specifier) => ({
            localName: specifier.localName,
            source: declaration.source,
            importedName: specifier.importedName,
            type: specifier.type,
          })),
        ),
      );
    }
  });
});

if (!available) {
  describe("native analyser facts", () => {
    it.skip("skipped: run `pnpm --filter @nexiq/analyser native:build`", () => {});
  });
}
