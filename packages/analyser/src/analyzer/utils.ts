import fs from "fs";
import path from "path";
import { glob } from "glob";
import * as parser from "@babel/parser";
import type { File } from "@babel/types";

const VITE_CONFIG_FILE = "vite.config.ts";

export function getViteConfig(dir: string): string | null {
  const configPath = path.join(dir, VITE_CONFIG_FILE);
  if (fs.existsSync(configPath)) {
    return configPath;
  }

  return null;
}

/** Same 2 MB ceiling the grep search applies to a single source file. */
export const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;

export const DEFAULT_IGNORE_PATTERNS = [
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/out/**",
  "**/coverage/**",
  "**/public/**",
  "**/web-dist/**",
  "**/resources/**",
  "**/assets/**",
  "**/storybook-static/**",
  "**/.turbo/**",
  "**/.output/**",
  "**/out-tsc/**",
  "**/vite.config.ts",
  "**/*.d.ts",
] as const;

export interface FileDiscovery {
  files: string[];
  /** Source files above `MAX_SOURCE_FILE_BYTES` that were excluded. */
  skippedLarge: number;
}

/**
 * Discover analyzable source files, refusing build outputs and single files
 * large enough to be minified/generated bundles (issue #198).
 */
export function discoverFiles(
  dir: string,
  customIgnore: string[] = [],
  maxFileBytes = MAX_SOURCE_FILE_BYTES,
): FileDiscovery {
  // fast-glob does not expand a symlinked `cwd`: opening a project through a
  // symlink (common for benchmarks and shared checkouts) silently yields zero
  // files. Scan the resolved directory; the returned paths stay relative.
  let scanDir = dir;
  try {
    scanDir = fs.realpathSync(dir);
  } catch {
    // Missing path: let glob return an empty list as before.
  }
  const allFiles = glob.sync("**/*.{js,jsx,ts,tsx}", {
    cwd: scanDir,
    absolute: false,
    ignore: [...DEFAULT_IGNORE_PATTERNS, ...customIgnore],
  });

  // Safety filter: only return actual files, not directories that matched by
  // name. Files over the size guard are counted, never silently dropped.
  let skippedLarge = 0;
  const files = allFiles.filter((f) => {
    const fullPath = path.join(scanDir, f);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) {
        return false;
      }
      if (stat.size > maxFileBytes) {
        skippedLarge++;
        return false;
      }
      return true;
    } catch {
      return false;
    }
  });

  return { files, skippedLarge };
}

export function getFiles(dir: string, customIgnore: string[] = []): string[] {
  return discoverFiles(dir, customIgnore).files;
}

export function parseCode(code: string): File {
  return parser.parse(code, {
    sourceType: "module",
    plugins: ["jsx", "typescript", "classProperties", "decorators", "importAttributes"],
  });
}
