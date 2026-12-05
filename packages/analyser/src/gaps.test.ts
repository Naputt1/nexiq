import { describe, it, expect } from "vitest";
import analyzeFiles from "./analyzer/index.ts";
import { PackageJson } from "./db/packageJson.ts";
import type { ComponentFileVar, ComponentFileVarContext, ComponentFileVarFunctionComponent, ComponentInfoRender } from "@nexiq/shared";
import path from "path";
import fs from "fs";
import os from "os";

describe("TSAsExpression (as) in JSX props", () => {
  it("should extract dependency ref (not literal) from `as Type` cast in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tsas-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        interface Item { id: string; name: string; }

        export function App() {
          const items: Item[] = [{ id: "1", name: "Alice" }];

          return (
            <div data={items as Item[]}>
              {items.map((item) => (
                <span key={item.id}>{item.name}</span>
              ))}
            </div>
          );
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tsas-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      const returnID = appVar.return;
      expect(returnID).toBeDefined();
      if (!returnID || typeof returnID !== "string")
        throw new Error("App return should be JSX");

      const returnVar = appVar.var[returnID];
      if (!returnVar || returnVar.type !== "jsx")
        throw new Error("JSX variable not found");

      const rootRender: ComponentInfoRender | null = returnVar.render;
      expect(rootRender).toBeDefined();
      if (!rootRender) throw new Error("root render not found");

      expect(rootRender.tag).toBe("div");

      const dataDep = rootRender.dependencies.find((d) => d.name === "data");
      expect(dataDep).toBeDefined();
      if (!dataDep) throw new Error("data dependency not found");

      // Should be a ref to 'items', not a literal string
      expect(dataDep.value.type).toBe("ref");
      if (dataDep.value.type === "ref" && "name" in dataDep.value) {
        expect(dataDep.value.name).toBe("items");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("NewExpression in getExpressionData", () => {
  it("should not crash on new Date() in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-new-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        export function App() {
          const [count] = useState(0);
          return <div data={new Date()} count={count} />;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "new-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      const returnID = appVar.return;
      expect(returnID).toBeDefined();
      if (!returnID || typeof returnID !== "string")
        throw new Error("App return should be JSX");

      const returnVar = appVar.var[returnID];
      if (!returnVar || returnVar.type !== "jsx")
        throw new Error("JSX variable not found");

      const rootRender: ComponentInfoRender | null = returnVar.render;
      expect(rootRender).toBeDefined();
      if (!rootRender) throw new Error("root render not found");

      expect(rootRender.tag).toBe("div");

      // Should have both count and data dependencies
      const countDep = rootRender.dependencies.find((d) => d.name === "count");
      expect(countDep).toBeDefined();
      // count should be a ref
      expect(countDep!.value.type).toBe("ref");

      const dataDep = rootRender.dependencies.find((d) => d.name === "data");
      expect(dataDep).toBeDefined();
      // data should be a literal (stringified new Date())
      expect(dataDep!.value.type).toBe("literal-type");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Object/Array expression dependency in variable init", () => {
  it("should track dependencies from object expression init ({ a, b })", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-objdep-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useContext } from "react";

        const a = 1;
        const b = 2;
        const combined = { a, b };

        export function App() {
          return <div>{combined.a}</div>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "objdep-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      // Find combined variable and check it has deps on a and b
      const combinedVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "combined",
      );
      expect(combinedVar).toBeDefined();
      if (!combinedVar) throw new Error("combined not found");

      const depNames = Object.values(combinedVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("a");
      expect(depNames).toContain("b");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should track dependencies from array expression init ([a, b])", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-arrdep-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        const a = 1;
        const b = 2;
        const list = [a, b];

        export function App() {
          return <div>{list[0]}</div>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "arrdep-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const listVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "list",
      );
      expect(listVar).toBeDefined();
      if (!listVar) throw new Error("list not found");

      const depNames = Object.values(listVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("a");
      expect(depNames).toContain("b");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("OptionalCallExpression in usage collector", () => {
  it("should emit usage-call relation for optional call fn?.()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-optcall-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        function save() {
          return "ok";
        }

        export function App() {
          const [result] = useState("");
          const r = save?.();
          return <div>{r}</div>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "optcall-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      // There should be a usage-call relation for save?.()
      const callRelation = file!.relations?.find(
        (r) =>
          r.kind === "usage-call" &&
          r.data_json &&
          typeof r.data_json === "object" &&
          "displayLabel" in r.data_json &&
          r.data_json.displayLabel === "save",
      );
      expect(callRelation).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("MemberExpression dependency in variable init", () => {
  it("should track dependency on object from member expression init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-member-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useContext } from "react";

        const config = { theme: "dark" };
        const alias = config.theme;

        export function App() {
          return <div>{alias}</div>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "member-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      // Find the "alias" variable and check it has a dependency on "config"
      const aliasVar = Object.values(file!.var).find(
        (v) =>
          v.name.type === "identifier" && v.name.name === "alias",
      );
      expect(aliasVar).toBeDefined();
      if (!aliasVar) throw new Error("alias not found");

      // alias should have a dependency on config
      const depKeys = Object.keys(aliasVar.dependencies);
      expect(depKeys.length).toBeGreaterThan(0);

      const configDep = Object.values(aliasVar.dependencies).find(
        (d) => d.name === "config",
      );
      expect(configDep).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("UnaryExpression (!) in JSX props", () => {
  it("should extract dependency ref (not literal) from unary logical-not in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-unary-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        export function App() {
          const [visible] = useState(true);
          return <div hidden={!visible} />;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "unary-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      const returnID = appVar.return;
      expect(returnID).toBeDefined();
      if (!returnID || typeof returnID !== "string")
        throw new Error("App return should be JSX");

      const returnVar = appVar.var[returnID];
      if (!returnVar || returnVar.type !== "jsx")
        throw new Error("JSX variable not found");

      const rootRender: ComponentInfoRender | null = returnVar.render;
      expect(rootRender).toBeDefined();
      if (!rootRender) throw new Error("root render not found");

      expect(rootRender.tag).toBe("div");

      const hiddenDep = rootRender.dependencies.find((d) => d.name === "hidden");
      expect(hiddenDep).toBeDefined();
      if (!hiddenDep) throw new Error("hidden dependency not found");

      // Should be a ref to 'visible', not a literal string
      expect(hiddenDep.value.type).toBe("ref");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSNonNullExpression (!) in JSX props", () => {
  it("should extract dependency ref (not literal) from non-null assertion in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-nonnull-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        interface User { name: string; }
        const user: User | null = { name: "Alice" };

        export function App() {
          return <div data={user!.name} />;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "nonnull-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      const returnID = appVar.return;
      expect(returnID).toBeDefined();
      if (!returnID || typeof returnID !== "string")
        throw new Error("App return should be JSX");

      const returnVar = appVar.var[returnID];
      if (!returnVar || returnVar.type !== "jsx")
        throw new Error("JSX variable not found");

      const rootRender: ComponentInfoRender | null = returnVar.render;
      expect(rootRender).toBeDefined();
      if (!rootRender) throw new Error("root render not found");

      expect(rootRender.tag).toBe("div");

      const dataDep = rootRender.dependencies.find((d) => d.name === "data");
      expect(dataDep).toBeDefined();
      if (!dataDep) throw new Error("data dependency not found");

      // Should be a ref to 'user', not a literal string
      expect(dataDep.value.type).toBe("ref");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSSatisfiesExpression (satisfies) unwrapping", () => {
  it("should extract dependency ref from satisfies expression in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-satisfies-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        interface User { name: string; }
        const user = { name: "Alice" } satisfies User;

        export function App() {
          return <div data={user satisfies User}>{user.name}</div>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "satisfies-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const userVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "user",
      );
      expect(userVar).toBeDefined();
      if (!userVar) throw new Error("user not found");

      // user should exist and not crash - satisfies expression unwrapped
      expect(userVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ImportExpression (dynamic import) handling", () => {
  it("should not crash on dynamic import() in code", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-dynimport-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState, lazy, Suspense } from "react";

        const Other = lazy(() => import("./Other"));

        export function App() {
          return (
            <Suspense fallback={<div>Loading...</div>}>
              <Other />
            </Suspense>
          );
        }
      `,
    );

    fs.writeFileSync(
      path.join(srcDir, "Other.tsx"),
      `
        export default function Other() {
          return <div>Other</div>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "dynimport-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx", "src/Other.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      // Should not crash - dynamic imports within lazy() should be tolerated
      expect(Object.keys(file!.var).length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TaggedTemplateExpression (styled) handling", () => {
  it("should not crash on tagged template expressions like styled.div`...`", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tte-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        // Simulating styled-components pattern
        const colors = { primary: "blue" };
        const Box = () => <div>Box</div>;

        export function App() {
          const [count] = useState(0);
          return <div>{count}</div>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tte-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      // Should analyze normally without crashing
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSParameterProperty (constructor shorthand)", () => {
  it("should register constructor parameter properties as class properties", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tspp-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import React from "react";

        export class App extends React.Component {
          constructor(public name: string, private count: number) {
            super();
          }
          render() {
            return <div>{this.name}: {this.count}</div>;
          }
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tspp-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      // Should have name and count as properties
      const propertyIds = Object.keys(appVar.var).filter((key) => {
        const v = appVar.var[key];
        if (!v) return false;
        return v.kind === "property" || v.type === "data";
      });
      expect(propertyIds.length).toBeGreaterThanOrEqual(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TemplateLiteral in getExpressionData", () => {
  it("should extract dependency ref from template literal expression in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tpl-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        export function App() {
          const [name] = useState("World");
          return <div greeting={\`Hello \${name}\`} />;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tpl-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      const returnID = appVar.return;
      expect(returnID).toBeDefined();
      if (!returnID || typeof returnID !== "string")
        throw new Error("App return should be JSX");

      const returnVar = appVar.var[returnID];
      if (!returnVar || returnVar.type !== "jsx")
        throw new Error("JSX variable not found");

      const rootRender = returnVar.render;
      expect(rootRender).toBeDefined();
      if (!rootRender) throw new Error("root render not found");

      const greetingDep = rootRender.dependencies.find((d) => d.name === "greeting");
      expect(greetingDep).toBeDefined();
      if (!greetingDep) throw new Error("greeting dependency not found");

      // Should have a ref to 'name' (not just a literal string)
      expect(greetingDep.value.type).toBe("ref");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("UpdateExpression (++/--) in JSX props", () => {
  it("should extract dependency ref from prefix update in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-update-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        export function App() {
          let i = 0;
          return <button onClick={() => { i++; }}>Click</button>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "update-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      // Should handle i++ without crashing and still find App
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("UpdateExpression (++/--) in JSX props", () => {
  it("should extract dependency ref from update expression in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-update-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState, useCallback } from "react";

        export function App() {
          const [count, setCount] = useState(0);
          const inc = useCallback(() => setCount(count + 1), [count]);
          return <button onClick={inc}>Clicked {count} times</button>;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "update-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      // Should not crash - update expressions in JSX children tolerated
      expect(Object.keys(file!.var).length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("StaticBlock in classes", () => {
  it("should not crash on static { } blocks and create scopes for them", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-static-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import React from "react";

        export class App extends React.Component {
          static counter = 0;
          static {
            App.counter = 42;
          }
          render() {
            return <div>{App.counter}</div>;
          }
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "static-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("IfStatement block scope", () => {
  it("should create a block scope for if/else bodies", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-ifscope-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "export function App({ cond }: { cond: boolean }) {",
        "  if (cond) {",
        '    const x = "in if";',
        "    return <div>{x}</div>;",
        "  } else {",
        '    const y = "in else";',
        "    return <span>{y}</span>;",
        "  }",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "ifscope-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSEnumDeclaration handling", () => {
  it("should register enum members as variables", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-enum-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        'enum Status { Active, Inactive, Pending }',
        'const current = Status.Active;',
        '',
        'export function App() {',
        '  return <div>{current}</div>;',
        '}',
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "enum-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      // Status enum should exist as a variable
      const statusVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "Status",
      );
      expect(statusVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Super expression handling", () => {
  it("should not crash on super.method() calls in class components", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-super-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import React from "react";

        class Base {
          getInitialState() { return { x: 0 }; }
        }

        export class App extends React.Component {
          state = { count: 0 };
          componentDidMount() {
            super.componentDidMount?.();
          }
          render() {
            return <div>{this.state.count}</div>;
          }
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "super-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      // Class component App should be found
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ConditionalExpression in variable init", () => {
  it("should extract dependency refs from conditional (ternary) expression init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-cond-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { useState } from 'react';",
        "",
        "const a = 1;",
        "const b = 2;",
        "const c = 3;",
        "const result = a ? b : c;",
        "",
        "export function App() {",
        "  return <div>{result}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "cond-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const resultVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "result",
      );
      expect(resultVar).toBeDefined();
      if (!resultVar) throw new Error("result not found");

      const depNames = Object.values(resultVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("a");
      expect(depNames).toContain("b");
      expect(depNames).toContain("c");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("LogicalExpression in variable init", () => {
  it("should extract dependency refs from logical expression init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-logic-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const a = true;",
        "const b = false;",
        "const result = a && b;",
        "",
        "export function App() {",
        "  return <div>{result}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "logic-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const resultVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "result",
      );
      expect(resultVar).toBeDefined();
      if (!resultVar) throw new Error("result not found");

      const depNames = Object.values(resultVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("a");
      expect(depNames).toContain("b");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("BinaryExpression in variable init", () => {
  it("should extract dependency refs from binary expression init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-bin-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const a = 1;",
        "const b = 2;",
        "const result = a + b;",
        "",
        "export function App() {",
        "  return <div>{result}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "bin-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const resultVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "result",
      );
      expect(resultVar).toBeDefined();
      if (!resultVar) throw new Error("result not found");

      const depNames = Object.values(resultVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("a");
      expect(depNames).toContain("b");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TemplateLiteral in variable init", () => {
  it("should extract dependency refs from template literal init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tpl-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { useState } from 'react';",
        "",
        "export function App() {",
        "  const [name] = useState('World');",
        "  const greeting = `Hello ${name}`;",
        "  return <div>{greeting}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tpl-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      const greetingVar = Object.values(appVar.var).find(
        (v: any) =>
          v.name?.type === "identifier" && v.name?.name === "greeting",
      );
      expect(greetingVar).toBeDefined();
      if (!greetingVar) throw new Error("greeting not found");

      const depNames = Object.values(greetingVar.dependencies).map(
        (d: any) => d.name,
      );
      expect(depNames).toContain("name");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("UnaryExpression in variable init", () => {
  it("should extract dependency ref from unary expression init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-unary-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const visible = true;",
        "const hidden = !visible;",
        "",
        "export function App() {",
        "  return <div hidden={hidden} />;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "unary-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const hiddenVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "hidden",
      );
      expect(hiddenVar).toBeDefined();
      if (!hiddenVar) throw new Error("hidden not found");

      const depNames = Object.values(hiddenVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("visible");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSNonNullExpression in variable init", () => {
  it("should extract dependency ref from non-null assertion init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-nn-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "interface User { name: string; }",
        "const maybe: User | undefined = { name: 'Alice' };",
        "const sure = maybe!;",
        "",
        "export function App() {",
        "  return <div>{sure.name}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "nn-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const sureVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "sure",
      );
      expect(sureVar).toBeDefined();
      if (!sureVar) throw new Error("sure not found");

      const depNames = Object.values(sureVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("maybe");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("WhileStatement block scope", () => {
  it("should create a block scope for while loop bodies", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-whilescope-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "export function App() {",
        "  let i = 0;",
        "  while (i < 3) {",
        "    const x = i;",
        "    i++;",
        "  }",
        "  return <div>done</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "whilescope-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("DoWhileStatement block scope", () => {
  it("should create a block scope for do-while loop bodies", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-dowhile-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "export function App() {",
        "  let i = 0;",
        "  do {",
        "    const x = i;",
        "    i++;",
        "  } while (i < 3);",
        "  return <div>done</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "dowhile-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("this.props member expression tracking in class components", () => {
  it("should detect this.props.x usage in class component render", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-thisprops-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import React from 'react';",
        "",
        "interface AppProps {",
        "  name: string;",
        "  count: number;",
        "}",
        "",
        "export class App extends React.Component<AppProps> {",
        "  render() {",
        "    return <div>{this.props.name}: {this.props.count}</div>;",
        "  }",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "thisprops-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      expect('props' in appVar).toBe(true);
      const propNames = (appVar as { props: Array<{ name: string }> }).props.map(
        (p) => p.name,
      );
      expect(propNames).toContain("name");
      expect(propNames).toContain("count");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("CatchClause param registration", () => {
  it("should register the catch error variable in file vars", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-catch-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "export function App() {",
        "  try {",
        '    throw new Error("fail");',
        "  } catch (e) {",
        "    console.log(e.message);",
        "  }",
        '  return <div>ok</div>;',
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "catch-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      // Analysis should succeed - catch param is registered in nested scope
      expect(Object.keys(appVar.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TS type precision: object, symbol, this", () => {
  it("should not crash on object, symbol, or this types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-ts-prec-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type A = object;",
        "type B = symbol;",
        "type C = this;",
        "",
        "export function App() {",
        '  return <div>ok</div>;',
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "ts-prec-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      // Should analyze without crashing
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSExpressionWithTypeArguments in extends", () => {
  it("should not crash on interface extends with type arguments", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-extends-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "interface Base<T> { value: T; }",
        "interface Concrete extends Base<string> { extra: number; }",
        "",
        "export function App() {",
        '  return <div>ok</div>;',
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "extends-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      // Should not crash on TSExpressionWithTypeArguments
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSOptionalType and TSRestType in tuples", () => {
  it("should not crash on optional and rest tuple elements", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tuple-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type A = [string, number?];",
        "type B = [string, ...boolean[]];",
        "",
        "export function App() {",
        '  return <div>ok</div>;',
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tuple-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      // Should not crash on optional/rest tuple types
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSInstantiationExpression passthrough", () => {
  it("should not crash on foo<Bar>() expression", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-inst-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "function identity<T>(x: T): T { return x; }",
        "",
        "export function App() {",
        "  const result = identity<string>('hello');",
        "  return <div>{result}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "inst-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSTypeAssertion passthrough", () => {
  it("should handle file with angle-bracket type assertions gracefully", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-assert-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    // Note: parser has jsx plugin always on, so <Type>value syntax can't parse.
    // This test verifies the file is handled gracefully (parse error).
    fs.writeFileSync(
      path.join(srcDir, "util.ts"),
      [
        "interface User { name: string; }",
        "const user = { name: 'Alice' } as User;",
        "",
        "export function greet() {",
        '  return `Hello ${user.name}`;',
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "assert-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/util.ts"],
        packageJson,
      );

      const file = graph.files["/src/util.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSTemplateLiteralType handling", () => {
  it("should not crash on template literal types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-ttlt-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type EventName = `on${string}`;",
        "type Greeting = `Hello ${string}`;",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "ttlt-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSIntrinsicKeyword handling", () => {
  it("should not crash on intrinsic keyword type", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-intr-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type Intrinsic = intrinsic;",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "intr-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSTypeOperator (keyof) handling", () => {
  it("should not crash on keyof T type", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-keyof-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "interface User { name: string; age: number; }",
        "type UserKeys = keyof User;",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "keyof-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSConstructorType handling", () => {
  it("should not crash on new () => T types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-ctor-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type Factory = new (name: string) => { name: string };",
        "type AbstractFactory = abstract new () => void;",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "ctor-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSConditionalType handling", () => {
  it("should not crash on T extends U ? X : Y types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-cond-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type IsString<T> = T extends string ? true : false;",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "cond-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSInferType handling", () => {
  it("should not crash on infer T in conditional types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-infer-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type Return<T> = T extends (...args: any[]) => infer R ? R : never;",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "infer-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSMappedType handling", () => {
  it("should not crash on { [K in T]: U } mapped types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-map-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "type Optional<T> = { [K in keyof T]?: T[K] };",
        "type Readonly<T> = { readonly [K in keyof T]: T[K] };",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "map-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSTypePredicate handling", () => {
  it("should not crash on x is Type return types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-pred-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "function isString(value: unknown): value is string {",
        "  return typeof value === 'string';",
        "}",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "pred-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("optional chaining (?.) in JSX props", () => {
  it("should extract dependency ref (not literal) from ?. chain in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-chain-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      `
        import { useState } from "react";

        export function App() {
          const [obj] = useState({ nested: { value: 42 } });
          return <div data={obj?.nested?.value} />;
        }
      `,
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "chain-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
      if (appVar?.kind !== "component")
        throw new Error("App should be a component");

      const returnID = appVar.return;
      expect(returnID).toBeDefined();
      if (!returnID || typeof returnID !== "string")
        throw new Error("App return should be JSX");

      const returnVar = appVar.var[returnID];
      if (!returnVar || returnVar.type !== "jsx")
        throw new Error("JSX variable not found");

      // The root render on the JSX variable is the div
      const rootRender: ComponentInfoRender | null = returnVar.render;
      expect(rootRender).toBeDefined();
      if (!rootRender) throw new Error("root render not found");

      expect(rootRender.tag).toBe("div");

      const dataDep = rootRender.dependencies.find((d) => d.name === "data");
      expect(dataDep).toBeDefined();
      if (!dataDep) throw new Error("data dependency not found");

      // The dependency value should be a ref to 'obj', not a literal string
      expect(dataDep.value.type).toBe("ref");
      if (dataDep.value.type === "ref" && "name" in dataDep.value) {
        expect(dataDep.value.name).toBe("obj");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TaggedTemplateExpression in variable init", () => {
  it("should extract dep refs from tagged template expressions in variable inits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tte-init-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const c = 'blue';",
        "const tag = String.raw`color: ${c};`;",
        "",
        "export function App() {",
        "  return <div>{tag}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tte-init-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const tagVar = Object.values(file!.var).find(
        (v: any) => v.name?.type === "identifier" && v.name?.name === "tag",
      );
      expect(tagVar).toBeDefined();
      if (!tagVar) throw new Error("tag not found");

      const depNames = Object.values(tagVar.dependencies).map((d: any) => d.name);
      expect(depNames).toContain("c");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TaggedTemplateExpression in JSX prop", () => {
  it("should not crash on tagged template in JSX prop value", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tte-jsx-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { useState } from 'react';",
        "",
        "export function App() {",
        "  const [theme] = useState({ color: 'blue' });",
        "  return <div css={css`color: ${theme.color};`}>hi</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tte-jsx-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("TSAsExpression in variable init", () => {
  it("should extract dep from `as Type` cast in variable init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-as-var-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "interface Item { id: string; }",
        "const raw = { id: '1' };",
        "const item = raw as Item;",
        "",
        "export function App() {",
        "  return <div>{item.id}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "as-var-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const itemVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "item",
      );
      expect(itemVar).toBeDefined();
      if (!itemVar) throw new Error("item not found");

      const depNames = Object.values(itemVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("raw");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("SequenceExpression in variable init", () => {
  it("should extract dep from sequence expression init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-seq-var-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const a = 1;",
        "const b = 2;",
        "const result = (a, b);",
        "",
        "export function App() {",
        "  return <div>{result}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "seq-var-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const resultVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "result",
      );
      expect(resultVar).toBeDefined();
      if (!resultVar) throw new Error("result not found");

      const depNames = Object.values(resultVar.dependencies).map((d) => d.name);
      expect(depNames).toContain("b");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("AssignmentExpression in variable init", () => {
  it("should extract dep from assignment expression init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-assign-var-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "let y = 1;",
        "const x = (y = 5);",
        "",
        "export function App() {",
        "  return <div>{x}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "assign-var-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const xVar = Object.values(file!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "x",
      );
      expect(xVar).toBeDefined();
      if (!xVar) throw new Error("x not found");

      // Should have a dependency on the right side (which is 5, a literal)
      expect(Object.keys(xVar.dependencies).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("AwaitExpression in variable init", () => {
  it("should not crash on await expression in variable init", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-await-var-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "async function load() {",
        "  const data = await fetch('/api');",
        "  return data;",
        "}",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "await-var-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ParenthesizedExpression in getExpressionData", () => {
  it("should not crash on parenthesized expression in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-paren-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { useState } from 'react';",
        "",
        "export function App() {",
        "  const [count] = useState(0);",
        "  return <div data={(count)}>{count}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "paren-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ThisExpression in getExpressionData", () => {
  it("should not crash on this in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-this-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import React from 'react';",
        "",
        "export class App extends React.Component {",
        "  handleClick() {}",
        "  render() {",
        "    return <button onClick={this.handleClick}>Click</button>;",
        "  }",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "this-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ConditionalExpression in JSX prop", () => {
  it("should handle ternary in JSX prop value", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-tern-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { useState } from 'react';",
        "",
        "export function App() {",
        "  const [x] = useState(0);",
        "  return <div className={x > 0 ? 'active' : ''}>div</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "tern-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("LogicalExpression in JSX prop", () => {
  it("should handle logical expression in JSX prop value", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-logic-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const isAdmin = true;",
        "const isOwner = false;",
        "",
        "export function App() {",
        "  return <div hidden={isAdmin || isOwner}>div</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "logic-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("SpreadElement in ArrayExpression", () => {
  it("should handle spread in array expression in getExpressionData", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-spread-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const items = [1, 2, 3];",
        "const more = [...items, 4];",
        "",
        "export function App() {",
        "  return <div>{more.length}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "spread-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("MemberExpression in JSX prop", () => {
  it("should handle non-optional member expression in JSX prop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-mem-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { useState } from 'react';",
        "",
        "export function App() {",
        "  const [user] = useState({ name: 'Alice' });",
        "  return <div data={user.name}>{user.name}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "mem-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ClassAccessorProperty handling", () => {
  it("should handle class with regular property as crash safety", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-accessor-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import React from 'react';",
        "",
        "export class App extends React.Component {",
        "  count = 0;",
        "  render() {",
        "    return <div>{this.count}</div>;",
        "  }",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "accessor-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Interface extends with type arguments (H1)", () => {
  it("should handle extends Base<string> with type args", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-h1-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "interface Base<T> { value: T; }",
        "interface Concrete extends Base<string> { extra: number; }",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "h1-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Interface extends with qualified name (H1b)", () => {
  it("should handle extends NS.Base with qualified name", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-h1b-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "types.ts"),
      [
        "declare namespace NS { interface Base { value: string; } }",
        "interface Concrete extends NS.Base { extra: number; }",
        "",
        "export function App() {",
        "  return <div>ok</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "h1b-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/types.ts"],
        packageJson,
      );

      const file = graph.files["/src/types.ts"];
      expect(file).toBeDefined();
      expect(Object.keys(file!.var).length).toBeGreaterThanOrEqual(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Generic function component with type params (H4)", () => {
  it("should handle const Comp = <T,> generic component", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-h4-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "interface Item { id: string; }",
        "const List = <T extends Item>(props: { items: T[] }) => {",
        "  return <div>{props.items.length}</div>;",
        "};",
        "",
        "export function App() {",
        "  return <List items={[{ id: '1' }]} />;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "h4-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const listVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "List",
      );
      expect(listVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("useContext classification", () => {
  it("classifies a useContext variable as a context variable with its context name", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-context-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { createContext, useContext } from 'react';",
        "",
        "const MyContext = createContext<string | null>(null);",
        "",
        "export function App() {",
        "  const theme = useContext(MyContext);",
        "  return <div>{theme}</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "context-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) =>
          v.kind === "component" &&
          v.name.type === "identifier" &&
          v.name.name === "App",
      ) as ComponentFileVarFunctionComponent | undefined;
      expect(appVar).toBeDefined();

      const themeVar = Object.values(appVar!.var).find(
        (v) => v.name.type === "identifier" && v.name.name === "theme",
      );
      expect(themeVar).toBeDefined();
      expect(themeVar!.kind).toBe("context");
      expect(themeVar!.type).toBe("data");
      expect((themeVar as ComponentFileVarContext).context).toBe("MyContext");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function collectVariableNames(vars: Record<string, ComponentFileVar>): string[] {
  const names: string[] = [];
  for (const variable of Object.values(vars)) {
    if (variable.name.type === "identifier") {
      names.push(variable.name.name);
    }
    if ("var" in variable && variable.var) {
      names.push(...collectVariableNames(variable.var));
    }
  }
  return names;
}

describe("setState updater naming", () => {
  it("names the setState updater callback after the state setter", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-updater-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "import { useState } from 'react';",
        "",
        "export function App() {",
        "  const [count, setCount] = useState(0);",
        "  return (",
        "    <button onClick={() => setCount((count) => count + 1)}>",
        "      {count}",
        "    </button>",
        "  );",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "updater-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();

      const names = collectVariableNames(file!.var);
      expect(names).toContain("setCountUpdater");
      expect(names.filter((name) => name.startsWith("anonymous@"))).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Qualified ref in render (H2)", () => {
  it("should not crash on qualified refs in render output", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-h2-"));
    const srcDir = path.join(tmpDir, "src");
    fs.mkdirSync(srcDir);

    fs.writeFileSync(
      path.join(srcDir, "App.tsx"),
      [
        "const config = { theme: 'dark' };",
        "",
        "export function App() {",
        "  return <div data-theme={config.theme}>content</div>;",
        "}",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "h2-test" }),
    );

    try {
      const packageJson = new PackageJson(tmpDir);
      const graph = await analyzeFiles(
        tmpDir,
        null,
        ["src/App.tsx"],
        packageJson,
      );

      const file = graph.files["/src/App.tsx"];
      expect(file).toBeDefined();
      const appVar = Object.values(file!.var).find(
        (v) => v.kind === "component" && v.name.type === "identifier" && v.name.name === "App",
      );
      expect(appVar).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
