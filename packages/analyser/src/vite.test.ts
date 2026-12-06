import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getViteAliases } from "./vite.ts";

describe("getViteAliases", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns no aliases without a vite config file", () => {
    expect(getViteAliases(null)).toEqual({});
    expect(getViteAliases(undefined)).toEqual({});
  });

  it("skips unsupported alias values and logs a compact message", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-vite-alias-"));
    const viteConfigPath = path.join(dir, "vite.config.ts");
    fs.writeFileSync(
      viteConfigPath,
      [
        "import { fileURLToPath } from \"node:url\";",
        "import { resolve } from \"node:path\";",
        "export default {",
        "  resolve: {",
        "    alias: {",
        "      \"@app\": resolve(__dirname, \"app\"),",
        "      \"@\": fileURLToPath(new URL(\"./src\", import.meta.url)),",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const aliases = getViteAliases(viteConfigPath);
    expect(aliases).toEqual({ "@app": "app" });

    const logged = errorSpy.mock.calls
      .map((args) => args.map(String).join(" "))
      .join("\n");
    expect(logged).toContain(
      'vite alias "@": unsupported value type, skipped',
    );
    expect(logged).not.toContain("CallExpression");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
