/**
 * M2 fidelity gate: native facts vs a golden dump.
 *
 *   pnpm --filter @nexiq/analyser golden:dump -- \
 *     --root benchmarks/projects/large --out /tmp/golden/large --output sqlite
 *   pnpm --filter @nexiq/analyser native:gate -- \
 *     --dump /tmp/golden/large --root benchmarks/projects/large
 *
 * What is compared, per file, against `<dump>/<file>.json`:
 *
 *   imports     localName, importedName, source, type, importKind   (must be 0)
 *   exports     name, type, exportKind                              (must be 0)
 *   starExports, defaultExport                                      (must be 0)
 *   flags       all six `classifyFile()` booleans                   (must be 0)
 *   diagnostics parse errors                                        (must be 0)
 *   declarations                                                    reported only (M3)
 *
 * `source` is the only field the native extractor cannot produce alone: the
 * persisted `ComponentFileImport.source` is the *resolved* project path (the
 * analyser rewrites 58% of specifiers through vite aliases, tsconfig paths and
 * extension probing). The gate therefore feeds the native RAW specifier
 * through the analyser's own `ComponentDB.getImportFileName` — the exact code
 * path the Babel analyser uses — and diffs the resolved form. Specifier
 * resolution is not part of M2; a future milestone ports it.
 *
 * Exit codes: 0 exact, 1 contract diff, 2 usage/setup error.
 */
import fs from "node:fs";
import path from "node:path";
import minimist from "minimist";
import Database from "better-sqlite3";
import { classifyFile } from "../../src/analyzer/fileKind.ts";
import { ComponentDB } from "../../src/db/componentDB.ts";
import { PackageJson } from "../../src/db/packageJson.ts";
import { TsConfigManager } from "../../src/tsconfig.ts";
import {
  getTsConfigAliases,
  getTsConfigBaseUrl,
  getViteAliases,
} from "../../src/vite.ts";
import { getViteConfig } from "../../src/analyzer/utils.ts";
import { readDumpFile, readManifest } from "../golden/format.ts";
import type { GoldenManifest } from "../golden/format.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";
import type { FileFacts } from "./index.ts";

const DIFF_GROUPS = [
  "imports",
  "exports",
  "starExports",
  "defaultExport",
  "flags",
  "diagnostics",
] as const;
type DiffGroup = (typeof DIFF_GROUPS)[number];

type Diff = {
  file: string;
  group: DiffGroup;
  /** Field name (`source`, `type`, ...) or `missing`/`extra`. */
  field: string;
  key: string;
  expected: unknown;
  actual: unknown;
};

type GroupStats = {
  /** Number of compared values (entries × fields where meaningful). */
  compared: number;
  diffs: number;
  fields: Map<string, number>;
};

type Args = {
  dump?: string;
  root?: string;
  persist?: string;
  only?: string | string[];
  limit?: number;
  "max-details"?: number;
};

type PackageResolver = {
  prefix: string;
  db: ComponentDB;
};

function usage(message?: string): never {
  if (message) console.error(`native-gate: ${message}`);
  console.error(
    "usage: native-gate --dump <golden dir> --root <project dir> " +
      "[--persist <golden cache dir>] [--only <substr>]... [--limit <n>] " +
      "[--max-details <n>]",
  );
  process.exit(2);
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function truncate(value: unknown, max = 160): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * Rebuild the per-package resolver the analyser constructs in
 * `PackageMaster` (same aliases, tsconfig manager, baseUrl and known file
 * set), so `getImportFileName` resolves exactly as it did during the dump.
 */
function buildResolvers(
  root: string,
  manifest: GoldenManifest,
  persistDir: string | null,
): PackageResolver[] {
  const filePaths = manifest.files.map((entry) => entry.path);
  const packageDirs: string[] = [""];

  if (persistDir) {
    const workspaceDb = path.join(persistDir, "workspace.sqlite");
    if (fs.existsSync(workspaceDb)) {
      const db = new Database(workspaceDb, { readonly: true });
      try {
        const rows = db
          .prepare("select path from workspace_packages")
          .all() as { path: string }[];
        for (const row of rows) {
          const relative = path.relative(root, row.path);
          if (
            relative === "" ||
            relative === "." ||
            relative.startsWith("..") ||
            path.isAbsolute(relative)
          ) {
            continue;
          }
          packageDirs.push(relative.split(path.sep).join("/"));
        }
      } finally {
        db.close();
      }
    }
  }

  packageDirs.sort((a, b) => b.length - a.length);
  const resolvers: PackageResolver[] = [];
  for (const prefix of packageDirs) {
    const dir = prefix === "" ? root : path.join(root, prefix);
    if (!fs.existsSync(dir)) continue;
    const knownFilePaths = new Set<string>();
    for (const filePath of filePaths) {
      const local = toPackagePath(filePath, prefix);
      if (local !== null) knownFilePaths.add(local);
    }
    const viteConfigPath = getViteConfig(dir);
    const viteAliases = {
      ...getViteAliases(viteConfigPath),
      ...getTsConfigAliases(dir),
    };
    resolvers.push({
      prefix,
      db: new ComponentDB({
        packageJson: new PackageJson(dir),
        viteAliases,
        dir,
        sqlite: undefined,
        tsConfigManager: new TsConfigManager(dir),
        tsConfigBaseUrl: getTsConfigBaseUrl(dir),
        knownFilePaths,
      }),
    });
  }
  return resolvers;
}

/**
 * `/packages/client/src/a.ts` -> `/src/a.ts` for prefix `packages/client`.
 * Returns null when the file does not belong to that package.
 */
function toPackagePath(filePath: string, prefix: string): string | null {
  if (prefix === "") return filePath;
  const marker = `/${prefix}/`;
  if (!filePath.startsWith(marker)) return null;
  return filePath.slice(prefix.length + 1);
}

function resolverFor(
  resolvers: PackageResolver[],
  filePath: string,
): PackageResolver {
  for (const resolver of resolvers) {
    if (toPackagePath(filePath, resolver.prefix) !== null) return resolver;
  }
  throw new Error(`no package resolver for ${filePath}`);
}

function stats(): GroupStats {
  return { compared: 0, diffs: 0, fields: new Map() };
}

function record(
  group: GroupStats,
  field: string,
  differs: boolean,
): boolean {
  group.compared++;
  if (!differs) return false;
  group.diffs++;
  group.fields.set(field, (group.fields.get(field) ?? 0) + 1);
  return true;
}

function addDiff(
  diffs: Diff[],
  maxDetails: number,
  diff: Diff,
): void {
  if (diffs.length < maxDetails) diffs.push(diff);
}

type ImportRecord = {
  localName: string;
  importedName: string | null;
  source: string;
  type: string;
  importKind: string;
};

type ExportRecord = {
  name: string;
  type: string;
  exportKind: string;
};

function compareFile(
  filePath: string,
  source: string,
  facts: FileFacts,
  golden: {
    import: Record<string, ImportRecord>;
    export: Record<string, ExportRecord>;
    starExports?: string[];
    defaultExport?: string | null;
  },
  resolver: PackageResolver,
  details: Diff[],
  maxDetails: number,
): {
  imports: GroupStats;
  exports: GroupStats;
  starExports: GroupStats;
  defaultExport: GroupStats;
  flags: GroupStats;
  diagnostics: GroupStats;
  declarations: number;
} {
  const fileStats = {
    imports: stats(),
    exports: stats(),
    starExports: stats(),
    defaultExport: stats(),
    flags: stats(),
    diagnostics: stats(),
    declarations: facts.declarations.length,
  };
  const localPath = toPackagePath(filePath, resolver.prefix);
  if (localPath === null) throw new Error(`bad local path: ${filePath}`);
  const resolve = (specifier: string) =>
    resolver.db.getImportFileName(specifier, localPath);

  // ---- imports (last write wins per localName, like File.addImport) ----
  const actualImports = new Map<string, ImportRecord>();
  for (const statement of facts.imports) {
    const resolved = resolve(statement.source);
    for (const specifier of statement.specifiers) {
      actualImports.set(specifier.localName, {
        localName: specifier.localName,
        importedName: specifier.importedName ?? null,
        source: resolved,
        type: specifier.type,
        importKind: specifier.importKind,
      });
    }
  }
  const expectedImports = golden.import ?? {};
  for (const [key, expected] of Object.entries(expectedImports)) {
    const actual = actualImports.get(key);
    if (!actual) {
      record(fileStats.imports, "missing", true);
      addDiff(details, maxDetails, {
        file: filePath,
        group: "imports",
        field: "missing",
        key,
        expected,
        actual: undefined,
      });
      continue;
    }
    for (const field of [
      "localName",
      "importedName",
      "source",
      "type",
      "importKind",
    ] as const) {
      const differs = expected[field] !== actual[field];
      if (record(fileStats.imports, field, differs)) {
        addDiff(details, maxDetails, {
          file: filePath,
          group: "imports",
          field,
          key,
          expected: expected[field],
          actual: actual[field],
        });
      }
    }
  }
  for (const key of actualImports.keys()) {
    if (!(key in expectedImports)) {
      record(fileStats.imports, "extra", true);
      addDiff(details, maxDetails, {
        file: filePath,
        group: "imports",
        field: "extra",
        key,
        expected: undefined,
        actual: actualImports.get(key),
      });
    }
  }

  // ---- exports (last write wins per name, like File.addExport) ----
  const actualExports = new Map<string, ExportRecord>();
  let actualDefault: string | null = null;
  for (const exported of facts.exports) {
    const value: ExportRecord = {
      name: exported.name,
      type: exported.type,
      exportKind: exported.exportKind,
    };
    actualExports.set(exported.name, value);
    if (exported.type === "default") actualDefault = exported.name;
  }
  const expectedExports = golden.export ?? {};
  for (const [key, expected] of Object.entries(expectedExports)) {
    const actual = actualExports.get(key);
    if (!actual) {
      record(fileStats.exports, "missing", true);
      addDiff(details, maxDetails, {
        file: filePath,
        group: "exports",
        field: "missing",
        key,
        expected,
        actual: undefined,
      });
      continue;
    }
    for (const field of ["name", "type", "exportKind"] as const) {
      const differs = expected[field] !== actual[field];
      if (record(fileStats.exports, field, differs)) {
        addDiff(details, maxDetails, {
          file: filePath,
          group: "exports",
          field,
          key,
          expected: expected[field],
          actual: actual[field],
        });
      }
    }
  }
  for (const key of actualExports.keys()) {
    if (!(key in expectedExports)) {
      record(fileStats.exports, "extra", true);
      addDiff(details, maxDetails, {
        file: filePath,
        group: "exports",
        field: "extra",
        key,
        expected: undefined,
        actual: actualExports.get(key),
      });
    }
  }

  // ---- default export ----
  const expectedDefault = golden.defaultExport ?? null;
  if (
    record(fileStats.defaultExport, "defaultExport", expectedDefault !== actualDefault)
  ) {
    addDiff(details, maxDetails, {
      file: filePath,
      group: "defaultExport",
      field: "defaultExport",
      key: "defaultExport",
      expected: expectedDefault,
      actual: actualDefault,
    });
  }

  // ---- star exports (resolved, insertion order, deduped) ----
  const actualStars: string[] = [];
  for (const star of facts.starExports) {
    const resolved = resolve(star.source);
    if (!actualStars.includes(resolved)) actualStars.push(resolved);
  }
  const expectedStars = golden.starExports ?? [];
  const starCount = Math.max(actualStars.length, expectedStars.length);
  for (let i = 0; i < starCount; i++) {
    const expected = expectedStars[i];
    const actual = actualStars[i];
    if (record(fileStats.starExports, "starExports", expected !== actual)) {
      addDiff(details, maxDetails, {
        file: filePath,
        group: "starExports",
        field: "starExports",
        key: String(i),
        expected,
        actual,
      });
    }
  }

  // ---- flags vs classifyFile ----
  const expectedFlags = classifyFile(source);
  for (const flag of [
    "hasJSX",
    "hasJSXLike",
    "hasUseLike",
    "hasClass",
    "isEntryLike",
    "mayReact",
  ] as const) {
    const differs = expectedFlags[flag] !== facts.flags[flag];
    if (record(fileStats.flags, flag, differs)) {
      addDiff(details, maxDetails, {
        file: filePath,
        group: "flags",
        field: flag,
        key: flag,
        expected: expectedFlags[flag],
        actual: facts.flags[flag],
      });
    }
  }

  // ---- diagnostics: the fixture must parse clean ----
  for (const diagnostic of facts.diagnostics) {
    record(fileStats.diagnostics, "diagnostics", true);
    addDiff(details, maxDetails, {
      file: filePath,
      group: "diagnostics",
      field: "diagnostics",
      key: `${diagnostic.loc.line}:${diagnostic.loc.column}`,
      expected: null,
      actual: diagnostic.message,
    });
  }

  return fileStats;
}

function merge(into: GroupStats, from: GroupStats): void {
  into.compared += from.compared;
  into.diffs += from.diffs;
  for (const [field, count] of from.fields) {
    into.fields.set(field, (into.fields.get(field) ?? 0) + count);
  }
}

function printGroup(label: string, group: GroupStats): void {
  const fields =
    group.fields.size === 0
      ? "no field diffs"
      : [...group.fields.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([field, count]) => `${field} ${count}`)
          .join(", ");
  console.log(
    `  ${label.padEnd(14)} ${String(group.compared).padStart(7)} values  ` +
      `${group.diffs === 0 ? "OK" : `DIFFS ${group.diffs}`}  (${fields})`,
  );
}

function main() {
  const rawArgs = process.argv.slice(2);
  // pnpm forwards a literal `--` between the script and its flags; minimist
  // treats it as end-of-options and would drop every flag.
  const argv = minimist(rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs, {
    string: ["dump", "root", "persist", "only"],
    boolean: ["help"],
    alias: { h: "help" },
  }) as Args & { help?: boolean };
  if (argv.help) usage();
  if (!argv.dump) usage("--dump is required");
  if (!argv.root) usage("--root is required");
  const dumpRoot = path.resolve(argv.dump);
  const root = path.resolve(argv.root);
  if (!fs.existsSync(path.join(dumpRoot, "manifest.json"))) {
    usage(`--dump has no manifest.json: ${dumpRoot}`);
  }
  if (!fs.existsSync(root)) usage(`--root does not exist: ${root}`);
  if (!isNativeAvailable()) {
    console.error(
      "native-gate: the native addon is not built. Run " +
        "`pnpm --filter @nexiq/analyser native:build` first.",
    );
    process.exit(2);
  }

  const maxDetails = argv["max-details"] ?? 5;
  const only = asArray(argv.only);
  const limit = argv.limit === undefined ? Infinity : Number(argv.limit);
  const persistDir = argv.persist
    ? path.resolve(argv.persist)
    : fs.existsSync(`${dumpRoot}.cache`)
      ? `${dumpRoot}.cache`
      : null;

  const manifest = readManifest(dumpRoot);
  const resolvers = buildResolvers(root, manifest, persistDir);

  let entries = manifest.files;
  if (only.length > 0) {
    entries = entries.filter((entry) =>
      only.some((needle) => entry.path.includes(needle)),
    );
  }
  if (entries.length > limit) entries = entries.slice(0, Number(limit) || 0);
  if (entries.length === 0) usage("no files matched");

  const totals = {
    imports: stats(),
    exports: stats(),
    starExports: stats(),
    defaultExport: stats(),
    flags: stats(),
    diagnostics: stats(),
  };
  const details: Diff[] = [];
  let filesCompared = 0;
  let declarations = 0;
  const started = performance.now();

  for (const entry of entries) {
    const absolute = path.join(root, entry.path);
    if (!fs.existsSync(absolute)) {
      console.error(`native-gate: source missing for ${entry.path}`);
      process.exit(2);
    }
    const source = fs.readFileSync(absolute, "utf8");
    const facts = extractFileFacts(source, absolute);
    const golden = readDumpFile(dumpRoot, entry).fileData as unknown as {
      import: Record<string, ImportRecord>;
      export: Record<string, ExportRecord>;
      starExports?: string[];
      defaultExport?: string | null;
    };
    const resolver = resolverFor(resolvers, entry.path);
    const fileStats = compareFile(
      entry.path,
      source,
      facts,
      golden,
      resolver,
      details,
      maxDetails,
    );
    for (const group of DIFF_GROUPS) merge(totals[group], fileStats[group]);
    declarations += fileStats.declarations;
    filesCompared++;
  }

  const elapsed = performance.now() - started;
  console.log(
    `native-gate: ${filesCompared}/${manifest.files.length} files, ` +
      `${elapsed.toFixed(0)} ms, ${resolvers.length} package resolver(s)`,
  );
  printGroup("imports", totals.imports);
  printGroup("exports", totals.exports);
  printGroup("starExports", totals.starExports);
  printGroup("defaultExport", totals.defaultExport);
  printGroup("flags", totals.flags);
  printGroup("diagnostics", totals.diagnostics);
  console.log(
    `  declarations   ${String(declarations).padStart(7)} facts  ` +
      "reported only (M3)",
  );

  if (details.length > 0) {
    console.log("\nFirst diffs:");
    for (const diff of details) {
      console.log(
        `  ${diff.file} ${diff.group}.${diff.field} [${diff.key}]\n` +
          `    expected ${truncate(diff.expected)}\n` +
          `    actual   ${truncate(diff.actual)}`,
      );
    }
  }

  const failures = DIFF_GROUPS.filter((group) => totals[group].diffs > 0);
  if (failures.length > 0) {
    console.log(`\nFAIL: ${failures.join(", ")} differ`);
    process.exit(1);
  }
  console.log(
    "\nOK: imports, exports, starExports, defaultExport, flags and " +
      "diagnostics are exact",
  );
}

main();
