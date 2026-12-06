import { describe, it, expect } from "vitest";
import { classifyFile, type FileKind } from "./analyzer/fileKind.ts";

type Expectation = Partial<FileKind>;

function check(source: string, expected: Expectation) {
  const kind = classifyFile(source);
  for (const [key, value] of Object.entries(expected)) {
    expect(kind[key as keyof FileKind], `${key} for: ${source}`).toBe(value);
  }
}

describe("classifyFile truth table", () => {
  it("plain .ts utility: nothing React-specific", () => {
    check(`export function add(a: number, b: number) { return a + b; }`, {
      hasJSX: false,
      hasJSXLike: false,
      hasUseLike: false,
      hasClass: false,
      isEntryLike: false,
      mayReact: false,
    });
  });

  it("JSX component", () => {
    check(`export const App = () => <div>Hello</div>;`, {
      hasJSX: true,
      hasJSXLike: false,
      hasUseLike: false,
      mayReact: true,
    });
  });

  it("fragment-only file", () => {
    check(`const el = <></>;`, { hasJSX: true, mayReact: true });
  });

  it("hook call without JSX", () => {
    check(`const [n, setN] = useState(0);`, {
      hasUseLike: true,
      hasJSX: false,
      mayReact: true,
    });
  });

  it("hook alias keeps the original hook identifier", () => {
    check(`const myAlias = useFoo;\nmyAlias();`, {
      hasUseLike: true,
      hasJSX: false,
      mayReact: true,
    });
  });

  it("import alias still exposes the original hook name", () => {
    check(`import { useState as useS } from "react";\nuseS(0);`, {
      hasUseLike: true,
      mayReact: true,
    });
  });

  it("ported hook name by member access", () => {
    check(`React.useState(0);`, { hasUseLike: true, mayReact: true });
  });

  it("lowercase use-prefixed identifier is treated as use-like", () => {
    // The analyser's hook detection is startsWith("use"), so `useful()`
    // currently emits a comAddHook resolve task. The classifier must keep
    // the CallExpression visitor for it.
    check(`function useful() { return 1; }\nuseful();`, {
      hasUseLike: true,
      mayReact: true,
    });
  });

  it("class component with JSX", () => {
    check(
      `class Legacy extends React.Component { render() { return <div />; } }`,
      {
        hasClass: true,
        hasJSX: true,
        mayReact: true,
      },
    );
  });

  it("plain class without React features does not imply mayReact", () => {
    check(`class Store { get value() { return 1; } }`, {
      hasClass: true,
      hasJSX: false,
      hasUseLike: false,
      mayReact: false,
    });
  });

  it("createPortal without JSX", () => {
    check(
      `export const Modal = () => createPortal(child, document.body);`,
      {
        hasJSX: false,
        hasJSXLike: true,
        mayReact: true,
      },
    );
  });

  it("createRoot entry file without JSX", () => {
    check(
      `createRoot(document.getElementById("root")!).render(App);`,
      {
        hasJSX: false,
        hasUseLike: false,
        isEntryLike: true,
        mayReact: true,
      },
    );
  });

  it("JSX nested deep inside an HOC wrapper alongside classes", () => {
    check(
      `const Wrapped = connect(mapState)(memo(() => <Inner />));\n` +
        `class Legacy extends React.Component { render() { return <div />; } }`,
      {
        hasJSX: true,
        hasClass: true,
        mayReact: true,
      },
    );
  });

  it("string with a spaced comparison is not JSX", () => {
    check(`const s = "a < b";`, {
      hasJSX: false,
      mayReact: false,
    });
  });

  it("spaced comparison expression is not JSX", () => {
    check(`const r = a < b;`, { hasJSX: false, mayReact: false });
  });

  it("unspaced comparison over-approximates as JSX", () => {
    // `<b` is indistinguishable from a JSX tag at the source level.
    check(`const r = a<b;`, { hasJSX: true, mayReact: true });
  });

  it("generic type arguments over-approximate as JSX", () => {
    // A generic `<T>` is lexically identical to a JSX element named T.
    check(`type Box<T> = Array<T>;`, { hasJSX: true, mayReact: true });
  });

  it("generics with a nested closing angle over-approximate as JSX", () => {
    check(`type X = Array</* c */ string>;`, { hasJSX: true, mayReact: true });
  });

  it("JSX-looking text inside a string over-approximates as JSX", () => {
    check(`const s = "<div>";`, { hasJSX: true, mayReact: true });
  });

  it("a closing-angle sequence in a string over-approximates as JSX", () => {
    check(`const s = "x </ y";`, { hasJSX: true, mayReact: true });
  });

  it("`use` inside a comment over-approximates as use-like", () => {
    check(`// use this helper carefully\nexport const x = 1;`, {
      hasUseLike: true,
      mayReact: true,
    });
  });
});
