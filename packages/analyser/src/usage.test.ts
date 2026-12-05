import { describe, expect, it } from "vitest";
import analyzeFiles from "./analyzer/index.ts";
import { PackageJson } from "./db/packageJson.ts";
import path from "path";
import fs from "fs";
import os from "os";

describe("usage extraction", () => {
  it("normalizes setState calls back to the state node", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexiq-usage-test-1-"),
    );
    const pkgJsonPath = path.resolve(tempDir, "package.json");
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "usage-test-1", version: "1.0.0" }),
    );

    const fileName = "UsageStateTest.tsx";
    const filePath = path.resolve(tempDir, fileName);

    fs.writeFileSync(
      filePath,
      `
        import { useState } from "react";

        export function App() {
          const [count, setCount] = useState(0);
          const increment = () => setCount(count + 1);
          return <button onClick={increment}>{count}</button>;
        }
      `,
    );

    try {
      const packageJson = new PackageJson(tempDir);
      const graph = await analyzeFiles(tempDir, null, [fileName], packageJson);

      const file = graph.files[`/${fileName}`];
      expect(file?.relations).toBeDefined();

      const setterCall = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-call" && relation.to_id.includes(":state:"),
      );
      expect(setterCall).toBeDefined();

      const readRelation = file?.relations?.find(
        (relation) => relation.kind === "usage-read",
      );
      expect(readRelation).toBeDefined();
    } finally {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (fs.existsSync(pkgJsonPath)) fs.unlinkSync(pkgJsonPath);
      if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    }
  });

  it("captures effect reads and JSX prop usages with the correct owners", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexiq-usage-test-2-"),
    );
    const pkgJsonPath = path.resolve(tempDir, "package.json");
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "usage-test-2", version: "1.0.0" }),
    );

    const fileName = "UsageEffectAndJsxTest.tsx";
    const filePath = path.resolve(tempDir, fileName);

    fs.writeFileSync(
      filePath,
      `
        import { useEffect } from "react";

        function Child({ value }: { value: string }) {
          return <div>{value}</div>;
        }

        export function App() {
          const name = "Ada";

          useEffect(() => {
            console.log(name);
          }, [name]);

          return <Child value={name} />;
        }
      `,
    );

    try {
      const packageJson = new PackageJson(tempDir);
      const graph = await analyzeFiles(tempDir, null, [fileName], packageJson);

      const file = graph.files[`/${fileName}`];
      expect(file?.relations).toBeDefined();

      const effectRead = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "ownerKind" in relation.data_json &&
          relation.data_json.ownerKind === "effect" &&
          relation.data_json.displayLabel === "name",
      );
      expect(effectRead).toBeDefined();

      const jsxPropRead = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "ownerKind" in relation.data_json &&
          relation.data_json.ownerKind === "normal" &&
          relation.data_json.displayLabel === "name",
      );
      expect(jsxPropRead).toBeDefined();

      const jsxRenderCall = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-render-call" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "ownerKind" in relation.data_json &&
          relation.data_json.ownerKind === "normal" &&
          relation.data_json.displayLabel === "Child",
      );
      expect(jsxRenderCall).toBeDefined();
    } finally {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (fs.existsSync(pkgJsonPath)) fs.unlinkSync(pkgJsonPath);
      if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    }
  });

  it("records module-level calls of imported bindings as usages", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexiq-usage-test-3-"),
    );
    const pkgJsonPath = path.resolve(tempDir, "package.json");
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "usage-test-3", version: "1.0.0" }),
    );

    const fileName = "UsageHocTest.jsx";
    const filePath = path.resolve(tempDir, fileName);

    const source = [
      'import { connect } from "react-redux";',
      "",
      "function Comp() {",
      "  return <div />;",
      "}",
      "",
      "export default connect()(Comp);",
    ].join("\n");
    fs.writeFileSync(filePath, source);

    try {
      const packageJson = new PackageJson(tempDir);
      const graph = await analyzeFiles(tempDir, null, [fileName], packageJson);

      const file = graph.files[`/${fileName}`];
      expect(file?.relations).toBeDefined();

      const connectCall = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-call" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "displayLabel" in relation.data_json &&
          relation.data_json.displayLabel === "connect",
      );
      expect(connectCall).toBeDefined();
      expect(connectCall?.line).toBe(7);
      expect(connectCall?.to_id).toBe(`symbol:import:/${fileName}:connect`);
      expect(connectCall?.data_json).toMatchObject({
        displayLabel: "connect",
        ownerKind: "module",
        filePath: `/${fileName}`,
        line: 7,
      });
    } finally {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (fs.existsSync(pkgJsonPath)) fs.unlinkSync(pkgJsonPath);
      if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    }
  });

  it("records expression-position and module-level imports with exported labels", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexiq-usage-test-4-"),
    );
    const pkgJsonPath = path.resolve(tempDir, "package.json");
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "usage-test-4", version: "1.0.0" }),
    );

    const fileName = "UsageExpressionTest.jsx";
    const filePath = path.resolve(tempDir, fileName);

    const source = [
      'import ConfirmModal from "./confirm_modal";',
      'import { ExternalLink as ExtLink } from "./external_link";',
      'import { Parent } from "./parent";',
      "",
      "const dialogType = ConfirmModal;",
      "",
      "export function Wrapper() {",
      "  const options = { dialogType };",
      "  return <Parent content={<ExtLink />} />;",
      "}",
      "",
      "export default ExtLink;",
    ].join("\n");
    fs.writeFileSync(filePath, source);

    try {
      const packageJson = new PackageJson(tempDir);
      const graph = await analyzeFiles(tempDir, null, [fileName], packageJson);

      const file = graph.files[`/${fileName}`];
      expect(file?.relations).toBeDefined();

      const expressionRead = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.from_id === `symbol:import:/${fileName}:ConfirmModal` &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "displayLabel" in relation.data_json &&
          relation.data_json.displayLabel === "ConfirmModal",
      );
      expect(expressionRead).toBeDefined();

      const barrelReExport = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.from_id === `symbol:import:/${fileName}:ExtLink` &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "ownerKind" in relation.data_json &&
          relation.data_json.ownerKind === "module" &&
          relation.data_json.displayLabel === "ExternalLink",
      );
      expect(barrelReExport).toBeDefined();

      const parentRenderCall = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-render-call" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "displayLabel" in relation.data_json &&
          relation.data_json.displayLabel === "Parent",
      );
      expect(parentRenderCall).toBeDefined();

      // A JSX value passed through a prop has a synthetic attribute owner;
      // render-call ownership must resolve to the enclosing component so the
      // server can tie the site back to a component.
      const aliasRenderCall = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-render-call" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "displayLabel" in relation.data_json &&
          relation.data_json.displayLabel === "ExternalLink",
      );
      expect(aliasRenderCall).toBeDefined();
      expect(aliasRenderCall?.data_json).toMatchObject({
        ownerKind: "normal",
      });
    } finally {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (fs.existsSync(pkgJsonPath)) fs.unlinkSync(pkgJsonPath);
      if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    }
  });

  it("records member reads on imports and module-scope constants by base name", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexiq-usage-test-5-"),
    );
    const pkgJsonPath = path.resolve(tempDir, "package.json");
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "usage-test-5", version: "1.0.0" }),
    );

    const fileName = "UsageMemberReadTest.jsx";
    const filePath = path.resolve(tempDir, fileName);

    const source = [
      'import { StackingOrder } from "./constants";',
      "",
      'export { default as StackingOrder } from "./constants";',
      "",
      "const LocalOrder = { TOP: 1 };",
      "",
      "export function Panel() {",
      "  const local = { z: 3 };",
      "  const overlay = StackingOrder.OVERLAY;",
      "  const top = LocalOrder.TOP;",
      "  return <div style={{ zIndex: overlay + top + local.z }} />;",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(filePath, source);

    try {
      const packageJson = new PackageJson(tempDir);
      const graph = await analyzeFiles(tempDir, null, [fileName], packageJson);

      const file = graph.files[`/${fileName}`];
      expect(file?.relations).toBeDefined();

      const importedMember = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.line === 9 &&
          relation.from_id ===
            `symbol:import:/${fileName}:StackingOrder` &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "displayLabel" in relation.data_json &&
          relation.data_json.displayLabel === "StackingOrder",
      );
      expect(importedMember).toBeDefined();
      expect(importedMember?.data_json).toMatchObject({
        accessPath: ["OVERLAY"],
      });

      const reExportRead = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.from_id ===
            `symbol:import:/${fileName}:StackingOrder` &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "ownerKind" in relation.data_json &&
          relation.data_json.ownerKind === "module" &&
          relation.data_json.displayLabel === "StackingOrder",
      );
      expect(reExportRead).toBeDefined();
      expect(reExportRead?.line).toBe(3);

      const moduleMember = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "displayLabel" in relation.data_json &&
          relation.data_json.displayLabel === "LocalOrder",
      );
      expect(moduleMember).toBeDefined();
      expect(moduleMember?.data_json).toMatchObject({
        accessPath: ["TOP"],
      });

      // Local object reads stay field-qualified for field-level queries.
      const localMember = file?.relations?.find(
        (relation) =>
          relation.kind === "usage-read" &&
          relation.data_json &&
          typeof relation.data_json === "object" &&
          "displayLabel" in relation.data_json &&
          relation.data_json.displayLabel === "local.z",
      );
      expect(localMember).toBeDefined();
    } finally {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (fs.existsSync(pkgJsonPath)) fs.unlinkSync(pkgJsonPath);
      if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    }
  });
});
