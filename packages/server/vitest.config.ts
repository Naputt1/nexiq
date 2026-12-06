import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@nexiq/shared/db": path.resolve(__dirname, "../shared/src/db/sqlite.ts"),
      "@nexiq/shared": path.resolve(__dirname, "../shared/src/index.ts"),
      "@nexiq/analyser/db/sqlite": path.resolve(__dirname, "../analyser/src/db/sqlite.ts"),
      "@nexiq/analyser": path.resolve(__dirname, "../analyser/src/index.ts"),
    },
  },
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      thresholds: {
        // Re-baselined to the measured floor after #93: the remaining gaps are
        // forked-worker/lock code (unreachable under VITEST) and defensive
        // branches. Raise these numbers as the debt in plan/coverage-debt.md
        // is paid down.
        lines: 95,
        functions: 95,
        branches: 80,
        statements: 93,
      },
      exclude: [
        "node_modules",
        "dist",
        "src/index.ts",
        "**/*.test.ts",
        "eslint.config.js",
        "vitest.config.ts",
      ],
    },
  },
});
