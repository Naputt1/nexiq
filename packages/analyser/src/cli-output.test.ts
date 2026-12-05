import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("./runtime.ts", () => ({
  ensureAnalysisRuntime: vi.fn(),
}));

const originalArgv = process.argv;

async function runCli(argv: string[]): Promise<void> {
  process.argv = [originalArgv[0]!, "/repo/analyze-project.ts", ...argv];
  vi.resetModules();
  const cli = await import("./analyze-project.ts");
  await cli.main();
}

describe("analyze-project CLI output", () => {
  afterEach(() => {
    process.argv = originalArgv;
  });

  it("writes compact JSON by default and pretty JSON with --pretty", async () => {
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-cli-src-"));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-cli-out-"));
    fs.writeFileSync(
      path.join(srcDir, "package.json"),
      JSON.stringify({ name: "cli-pretty-test", version: "0.0.0" }),
    );
    fs.mkdirSync(path.join(srcDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, "src", "App.tsx"),
      "export const App = () => <div>Hello</div>;",
    );

    const compactOut = path.join(outDir, "compact.json");
    const prettyOut = path.join(outDir, "pretty.json");

    try {
      await runCli([srcDir, compactOut]);
      await runCli([srcDir, prettyOut, "--pretty"]);

      const compactRaw = fs.readFileSync(compactOut, "utf-8");
      const prettyRaw = fs.readFileSync(prettyOut, "utf-8");

      expect(compactRaw).not.toContain("\n  ");
      expect(prettyRaw).toContain("\n  ");
      expect(JSON.parse(prettyRaw)).toEqual(JSON.parse(compactRaw));
      expect(JSON.parse(compactRaw).files["/src/App.tsx"]).toBeDefined();
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
