import fs from "fs";
import path from "path";
import { Minimatch } from "minimatch";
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

const SOURCE_FILE_PATTERN = /\.(?:js|jsx|ts|tsx)$/;

/**
 * Ignore patterns split into cheap checks. A build-output directory pattern
 * only needs a basename test; a general glob keeps a compiled matcher.
 * Building the matchers once matters: running the raw pattern list through
 * minimatch for every entry is what made `glob.sync(..., {ignore})` the
 * dominant cost of the warm digest (~550 ms over 7.7k files).
 */
interface IgnoreMatchers {
  dirNames: Set<string>;
  dirMatchers: Minimatch[];
  fileNames: Set<string>;
  fileSuffixes: string[];
  fileMatchers: Minimatch[];
}

function compileIgnoreMatchers(patterns: string[]): IgnoreMatchers {
  const matchers: IgnoreMatchers = {
    dirNames: new Set(),
    dirMatchers: [],
    fileNames: new Set(),
    fileSuffixes: [],
    fileMatchers: [],
  };
  for (const pattern of patterns) {
    if (pattern.endsWith("/**")) {
      const core = pattern.slice(0, -3);
      const rest = core.startsWith("**/") ? core.slice(3) : null;
      if (rest && !rest.includes("*") && !rest.includes("/")) {
        matchers.dirNames.add(rest);
      } else {
        matchers.dirMatchers.push(new Minimatch(core));
      }
      continue;
    }
    const rest = pattern.startsWith("**/") ? pattern.slice(3) : null;
    if (rest && !rest.includes("*")) {
      matchers.fileNames.add(rest);
    } else if (rest?.startsWith("*.") && !rest.slice(2).includes("*")) {
      matchers.fileSuffixes.push(rest.slice(1));
    } else {
      matchers.fileMatchers.push(new Minimatch(pattern));
    }
  }
  return matchers;
}

function isDirIgnored(rel: string, matchers: IgnoreMatchers): boolean {
  const base = path.basename(rel);
  if (matchers.dirNames.has(base) || matchers.fileNames.has(base)) {
    return true;
  }
  for (const matcher of matchers.dirMatchers) {
    if (matcher.match(rel)) {
      return true;
    }
  }
  for (const matcher of matchers.fileMatchers) {
    if (matcher.match(rel)) {
      return true;
    }
  }
  return false;
}

function isFileIgnored(rel: string, matchers: IgnoreMatchers): boolean {
  const base = path.basename(rel);
  if (matchers.fileNames.has(base)) {
    return true;
  }
  if (matchers.fileSuffixes.some((suffix) => base.endsWith(suffix))) {
    return true;
  }
  return matchers.fileMatchers.some((m) => m.match(rel));
}

/**
 * Recursive directory walk with the same matching and traversal rules as
 * `glob.sync(pattern, { ignore, follow: false })`: hidden entries are skipped,
 * symlinked directories are not followed, and entries are emitted in glob's
 * depth-first order (each directory's files in reverse `readdir` order, then
 * its subdirectories in reverse order).
 */
function walkFiles(
  scanDir: string,
  matchers: IgnoreMatchers,
  shouldVisit: (rel: string) => boolean,
  visit: (rel: string, stat: fs.Stats) => void,
): void {
  const visitDir = (rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rel ? path.join(scanDir, rel) : scanDir, {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.name.startsWith(".")) {
        continue;
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      if (!shouldVisit(childRel) || isFileIgnored(childRel, matchers)) {
        continue;
      }
      let stat: fs.Stats;
      try {
        // Also resolves symlinks: a symlinked file is a file, a symlinked
        // directory is not descended (matching glob's `follow: false`).
        stat = fs.statSync(path.join(scanDir, childRel));
      } catch {
        continue;
      }
      if (stat.isFile()) {
        visit(childRel, stat);
      }
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.name.startsWith(".")) {
        continue;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (!isDirIgnored(childRel, matchers)) {
        visitDir(childRel);
      }
    }
  };
  visitDir("");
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
  // A project opened through a symlink must still scan its real directory.
  let scanDir = dir;
  try {
    scanDir = fs.realpathSync(dir);
  } catch {
    // Missing path: an empty result matches the previous behaviour.
  }
  const matchers = compileIgnoreMatchers([
    ...DEFAULT_IGNORE_PATTERNS,
    ...customIgnore,
  ]);

  let skippedLarge = 0;
  const files: string[] = [];
  walkFiles(
    scanDir,
    matchers,
    (rel) => SOURCE_FILE_PATTERN.test(rel),
    (rel, stat) => {
      if (stat.size > maxFileBytes) {
        skippedLarge++;
        return;
      }
      files.push(rel);
    },
  );

  return { files, skippedLarge };
}

/**
 * Relative paths of `tsconfig*.json` under `dir`, excluding `node_modules`.
 * Config discovery runs for every package on every warm digest; keep it on the
 * same pruned walk as source discovery instead of a full glob.
 */
export function discoverTsconfigFiles(dir: string): string[] {
  let scanDir = dir;
  try {
    scanDir = fs.realpathSync(dir);
  } catch {
    // Missing path: an empty result matches glob's behaviour.
  }
  const matchers = compileIgnoreMatchers(["**/node_modules/**"]);
  const files: string[] = [];
  walkFiles(
    scanDir,
    matchers,
    (rel) => {
      const base = path.basename(rel);
      return base.startsWith("tsconfig") && base.endsWith(".json");
    },
    (rel) => {
      files.push(rel);
    },
  );
  return files;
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
