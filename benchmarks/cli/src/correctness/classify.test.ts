import { describe, expect, it } from "vitest";
import {
  applyGraphResolution,
  classify,
  isExternalSpecifier,
  resolveOracleSymbol,
} from "./classify.js";
import type { OracleResolution, SourceFile } from "./classify.js";

function resolution(
  symbol: string,
  sources: SourceFile[],
): OracleResolution {
  return resolveOracleSymbol(symbol, sources);
}

describe("classify", () => {
  it("scores identical file sets as MATCH", () => {
    expect(classify(["a.tsx"], ["a.tsx"]).classification).toBe("MATCH");
  });

  it("scores a graph miss and an empty oracle separately", () => {
    expect(classify([], ["a.tsx"]).classification).toBe("GRAPH-MISSING");
    expect(classify(["a.tsx"], []).classification).toBe("GRAPH-EXTRA");
  });

  it("scores overlapping but unequal sets as PARTIAL", () => {
    const result = classify(["a.tsx"], ["a.tsx", "b.tsx"]);
    expect(result.classification).toBe("PARTIAL");
    expect(result.missing).toEqual(["b.tsx"]);
  });
});

describe("resolveOracleSymbol", () => {
  it("marks a corpus function declaration as graph-resolved", () => {
    const result = resolution("Card", [
      { rel: "src/Card.tsx", content: "export function Card() {}" },
    ]);
    expect(result.resolution).toBe("graph");
    expect(result.declarationFiles).toEqual(["src/Card.tsx"]);
  });

  it("marks a wrapped const component as graph-resolved", () => {
    const result = resolution("Fancy", [
      {
        rel: "src/Fancy.tsx",
        content: "export const Fancy = memo(forwardRef(FancyImpl));",
      },
    ]);
    expect(result.resolution).toBe("graph");
  });

  it("marks a bare package import as third-party", () => {
    const result = resolution("Link", [
      {
        rel: "src/App.tsx",
        content:
          'import { Link } from "react-router-dom";\nexport const App = () => <Link />;',
      },
    ]);
    expect(result.resolution).toBe("third-party");
    expect(result.moduleSpecifiers).toEqual(["react-router-dom"]);
    expect(result.detail).toContain("react-router-dom");
  });

  it("follows a local barrel that re-exports from a package", () => {
    const result = resolution("Link", [
      {
        rel: "src/components/index.ts",
        content: 'export { Link } from "react-router-dom";',
      },
      {
        rel: "src/App.tsx",
        content: 'import { Link } from "./components";\nexport const App = () => <Link />;',
      },
    ]);
    expect(result.resolution).toBe("third-party");
  });

  it("treats a local aliased re-export as a corpus declaration", () => {
    const result = resolution("Link", [
      {
        rel: "src/index.ts",
        content: 'export { NavLink as Link } from "./nav";',
      },
    ]);
    expect(result.resolution).toBe("graph");
    expect(result.declarationFiles).toEqual(["src/index.ts"]);
  });

  it("marks a local import without a declaration as unresolved", () => {
    const result = resolution("Widget", [
      {
        rel: "src/App.tsx",
        content: 'import { Widget } from "./widget";',
      },
    ]);
    expect(result.resolution).toBe("unresolved");
  });

  it("does not treat a baseUrl import that resolves in the corpus as third-party", () => {
    const result = resolution("Icon", [
      {
        rel: "components/common/icon.tsx",
        content: 'import { Icon } from "components/common/icon";',
      },
    ]);
    expect(result.resolution).toBe("unresolved");
  });

  it("marks a symbol with no declaration or import as unresolved", () => {
    const result = resolution("Mystery", [
      { rel: "src/App.tsx", content: "export const App = () => <Mystery />;" },
    ]);
    expect(result.resolution).toBe("unresolved");
    expect(result.detail).toContain("no corpus declaration");
  });

  it("keeps a third-party symbol when the graph resolved it anyway", () => {
    const oracle = resolution("Link", [
      {
        rel: "src/App.tsx",
        content: 'import { Link } from "react-router-dom";',
      },
    ]);
    const applied = applyGraphResolution(oracle, ["src/App.tsx"], []);
    expect(applied.resolution).toBe("graph");
  });
});

describe("isExternalSpecifier", () => {
  it("separates package specifiers from local paths and aliases", () => {
    expect(isExternalSpecifier("react-router-dom")).toBe(true);
    expect(isExternalSpecifier("@scope/pkg")).toBe(true);
    expect(isExternalSpecifier("./local")).toBe(false);
    expect(isExternalSpecifier("@/local")).toBe(false);
    expect(isExternalSpecifier("~/local")).toBe(false);
  });
});
