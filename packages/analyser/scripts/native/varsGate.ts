/**
 * M3a fidelity gate: native top-level variables vs a golden dump.
 *
 *   pnpm --filter @nexiq/analyser golden:dump -- \
 *     --root benchmarks/projects/large --out /tmp/golden/large --output sqlite
 *   pnpm --filter @nexiq/analyser native:vars-gate -- \
 *     --dump /tmp/golden/large --root benchmarks/projects/large
 *
 * Per file, every entry of `fileData.var` (the module scope) is compared with
 * the native `vars` records:
 *
 * 1. count equality;
 * 2. multiset equality of `(kind, nameType, name, loc.line, loc.column)` —
 *    each expected entry matched exactly once;
 * 3. `childCount` and ids are reported, never gated (nested variables are
 *    M3b; ids need the analyser hash).
 *
 * The native walk stops at top-level entries but it classifies descendants
 * well enough to assign direct children, so the childCount report shows where
 * M3b/M4 has to add nested react variables.
 *
 * Exit codes: 0 exact, 1 contract diff, 2 usage/setup error.
 */
import fs from "node:fs";
import path from "node:path";
import minimist from "minimist";
import { readDumpFile, readManifest } from "../golden/format.ts";
import type { ManifestFile } from "../golden/format.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";
import type { NativeLoc, NativeVar } from "./index.ts";

type Args = {
  dump?: string;
  root?: string;
  only?: string | string[];
  limit?: number;
  "max-details"?: number;
  help?: boolean;
};

type ExpectedVar = {
  kind: string;
  nameType: string;
  name: string;
  loc: NativeLoc;
  childCount: number;
};

type CategoryStats = {
  expected: number;
  matched: number;
  missing: number;
  extra: number;
};

type ChildStats = {
  entries: number;
  exact: number;
  absDiff: number;
  maxDiff: number;
};

type Issue = {
  file: string;
  kind: string;
  nameType: string;
  name: string;
  loc: NativeLoc;
  side: "missing" | "extra";
};

type FileResult = {
  expectedByCategory: Map<string, number>;
  matchedByCategory: Map<string, number>;
  issues: Issue[];
  countDiff: number | null;
  childPairs: Array<{ kind: string; expected: number; actual: number }>;
};

function usage(message?: string): never {
  if (message) console.error(`native-vars-gate: ${message}`);
  console.error(
    "usage: native-vars-gate --dump <golden dir> --root <project dir> " +
      "[--only <substr>]... [--limit <n>] [--max-details <n>]",
  );
  process.exit(2);
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function truncate(value: string, max = 120): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asLoc(value: unknown): NativeLoc | null {
  const record = asRecord(value);
  if (!record) return null;
  const line = field(record, "line");
  const column = field(record, "column");
  if (typeof line !== "number" || typeof column !== "number") return null;
  return { line, column };
}

/** `getVariableNameKey()`: identifier name or the pattern's generated code. */
function displayName(name: Record<string, unknown>): string | null {
  const type = field(name, "type");
  if (type === "identifier") {
    const value = field(name, "name");
    return typeof value === "string" ? value : null;
  }
  if (typeof type === "string") {
    const raw = field(name, "raw");
    if (typeof raw === "string") return raw;
  }
  return null;
}

function expectedVars(fileData: Record<string, unknown>): ExpectedVar[] {
  const scope = asRecord(field(fileData, "var"));
  if (!scope) return [];
  const out: ExpectedVar[] = [];
  for (const value of Object.values(scope)) {
    const variable = asRecord(value);
    if (!variable) continue;
    const kind = field(variable, "kind");
    const name = asRecord(field(variable, "name"));
    const loc = asLoc(field(variable, "loc"));
    if (typeof kind !== "string" || !name || !loc) continue;
    const nameType = field(name, "type");
    const display = displayName(name);
    if (typeof nameType !== "string" || display === null) continue;
    const childCount = Object.keys(
      asRecord(field(variable, "var")) ??
        asRecord(field(variable, "children")) ??
        {},
    ).length;
    out.push({ kind, nameType, name: display, loc, childCount });
  }
  return out;
}

function matchKey(entry: {
  kind: string;
  nameType: string;
  name: string;
  loc: NativeLoc;
}): string {
  return [
    entry.kind,
    entry.nameType,
    entry.name,
    entry.loc.line,
    entry.loc.column,
  ].join("\u0000");
}

function categoryOf(kind: string, nameType: string): string {
  return `${kind}/${nameType}`;
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function compareOne(
  entry: ManifestFile,
  expected: ExpectedVar[],
  actual: NativeVar[],
): FileResult {
  const expectedByCategory = new Map<string, number>();
  const matchedByCategory = new Map<string, number>();
  const issues: Issue[] = [];

  const remaining = new Map<string, ExpectedVar[]>();
  for (const variable of expected) {
    increment(
      expectedByCategory,
      categoryOf(variable.kind, variable.nameType),
    );
    const key = matchKey(variable);
    const bucket = remaining.get(key);
    if (bucket) bucket.push(variable);
    else remaining.set(key, [variable]);
  }

  const childPairs: FileResult["childPairs"] = [];
  for (const variable of actual) {
    const key = matchKey(variable);
    const bucket = remaining.get(key);
    if (bucket && bucket.length > 0) {
      const matched = bucket.shift() as ExpectedVar;
      increment(matchedByCategory, categoryOf(variable.kind, variable.nameType));
      childPairs.push({
        kind: variable.kind,
        expected: matched.childCount,
        actual: variable.childCount,
      });
    } else {
      issues.push({
        file: entry.path,
        kind: variable.kind,
        nameType: variable.nameType,
        name: variable.name,
        loc: variable.loc,
        side: "extra",
      });
    }
  }

  for (const bucket of remaining.values()) {
    for (const variable of bucket) {
      issues.push({
        file: entry.path,
        kind: variable.kind,
        nameType: variable.nameType,
        name: variable.name,
        loc: variable.loc,
        side: "missing",
      });
    }
  }

  return {
    expectedByCategory,
    matchedByCategory,
    issues,
    countDiff:
      expected.length === actual.length
        ? null
        : actual.length - expected.length,
    childPairs,
  };
}

function category(map: Map<string, CategoryStats>, key: string): CategoryStats {
  const existing = map.get(key);
  if (existing) return existing;
  const created: CategoryStats = {
    expected: 0,
    matched: 0,
    missing: 0,
    extra: 0,
  };
  map.set(key, created);
  return created;
}

function child(map: Map<string, ChildStats>, key: string): ChildStats {
  const existing = map.get(key);
  if (existing) return existing;
  const created: ChildStats = { entries: 0, exact: 0, absDiff: 0, maxDiff: 0 };
  map.set(key, created);
  return created;
}

function printTable(categories: Map<string, CategoryStats>): void {
  const rows = [...categories.entries()].sort(
    (a, b) => b[1].expected - a[1].expected,
  );
  const width = Math.max(24, ...rows.map(([name]) => name.length));
  console.log(
    `${"category".padEnd(width)}  ${"expected".padStart(9)}  ` +
      `${"matched".padStart(9)}  ${"missing".padStart(9)}  ` +
      `${"extra".padStart(9)}`,
  );
  for (const [name, stats] of rows) {
    console.log(
      `${name.padEnd(width)}  ${String(stats.expected).padStart(9)}  ` +
        `${String(stats.matched).padStart(9)}  ` +
        `${String(stats.missing).padStart(9)}  ` +
        `${String(stats.extra).padStart(9)}`,
    );
  }
}

function printIssues(issues: Issue[], maxDetails: number): void {
  if (issues.length === 0) {
    console.log("mismatch examples: none");
    return;
  }
  const byCategory = new Map<string, Issue[]>();
  for (const issue of issues) {
    const key = categoryOf(issue.kind, issue.nameType);
    const bucket = byCategory.get(key);
    if (bucket) bucket.push(issue);
    else byCategory.set(key, [issue]);
  }
  console.log(`mismatch examples (up to ${maxDetails} per category):`);
  for (const [name, bucket] of [...byCategory.entries()].sort()) {
    console.log(`  ${name}: ${bucket.length} unmatched entries`);
    for (const issue of bucket.slice(0, maxDetails)) {
      console.log(
        `    ${issue.side} ${issue.file}:${issue.loc.line}:${issue.loc.column} ` +
          `${issue.kind}/${issue.nameType} ` +
          truncate(JSON.stringify(issue.name)),
      );
    }
  }
}

function printChildReport(childStats: Map<string, ChildStats>): void {
  console.log("childCount (report only, not gated):");
  const rows = [...childStats.entries()].sort(
    (a, b) => b[1].entries - a[1].entries,
  );
  const width = Math.max(20, ...rows.map(([kind]) => kind.length));
  console.log(
    `${"kind".padEnd(width)}  ${"entries".padStart(9)}  ` +
      `${"exact".padStart(7)}  ${"rate".padStart(7)}  ${"MAE".padStart(6)}  ` +
      `${"max".padStart(5)}`,
  );
  for (const [kind, stats] of rows) {
    const rate = stats.entries === 0 ? 0 : stats.exact / stats.entries;
    const mae = stats.entries === 0 ? 0 : stats.absDiff / stats.entries;
    console.log(
      `${kind.padEnd(width)}  ${String(stats.entries).padStart(9)}  ` +
        `${String(stats.exact).padStart(7)}  ` +
        `${`${(rate * 100).toFixed(1)}%`.padStart(7)}  ` +
        `${mae.toFixed(2).padStart(6)}  ${String(stats.maxDiff).padStart(5)}`,
    );
  }
  console.log(
    "  (nested state/memo/ref/call-hook/method children need M3b/M4; " +
      "ids are intentionally not derived in M3a)",
  );
}

function main(): void {
  const rawArgs = process.argv.slice(2);
  const argv = minimist(rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs, {
    string: ["dump", "root", "only"],
    boolean: ["help"],
    alias: { h: "help" },
    default: { "max-details": 5 },
  }) as Args;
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
    usage(
      "native addon is not built; run `pnpm --filter @nexiq/analyser native:build`",
    );
  }

  const manifest = readManifest(dumpRoot);
  const only = asArray(argv.only);
  const limit = typeof argv.limit === "number" ? argv.limit : 0;
  const maxDetails =
    typeof argv["max-details"] === "number" && argv["max-details"] >= 0
      ? argv["max-details"]
      : 5;

  const categories = new Map<string, CategoryStats>();
  const childStats = new Map<string, ChildStats>();
  const issues: Issue[] = [];
  const countMismatches: Array<{
    file: string;
    expected: number;
    actual: number;
  }> = [];
  let files = 0;
  let expectedTotal = 0;
  let actualTotal = 0;
  let readMs = 0;
  let extractMs = 0;
  let totalBytes = 0;

  for (const entry of manifest.files) {
    if (only.length > 0 && !only.some((needle) => entry.path.includes(needle))) {
      continue;
    }
    if (limit > 0 && files >= limit) break;

    const dump = readDumpFile(dumpRoot, entry);
    const expected = expectedVars(dump.fileData);

    const sourcePath = path.join(root, entry.path);
    const readStart = performance.now();
    const source = fs.readFileSync(sourcePath);
    readMs += performance.now() - readStart;
    totalBytes += source.byteLength;

    const extractStart = performance.now();
    const actual = extractFileFacts(source.toString("utf8"), entry.path).vars;
    extractMs += performance.now() - extractStart;

    files += 1;
    expectedTotal += expected.length;
    actualTotal += actual.length;

    const result = compareOne(entry, expected, actual);
    for (const [name, count] of result.expectedByCategory) {
      category(categories, name).expected += count;
    }
    for (const [name, count] of result.matchedByCategory) {
      category(categories, name).matched += count;
    }
    for (const issue of result.issues) {
      const stats = category(
        categories,
        categoryOf(issue.kind, issue.nameType),
      );
      if (issue.side === "missing") stats.missing += 1;
      else stats.extra += 1;
      issues.push(issue);
    }
    for (const pair of result.childPairs) {
      const stats = child(childStats, pair.kind);
      stats.entries += 1;
      const diff = Math.abs(pair.expected - pair.actual);
      stats.absDiff += diff;
      stats.maxDiff = Math.max(stats.maxDiff, diff);
      if (diff === 0) stats.exact += 1;
    }
    if (result.countDiff !== null) {
      countMismatches.push({
        file: entry.path,
        expected: expected.length,
        actual: actual.length,
      });
    }
  }

  if (files === 0) usage("no files matched");

  console.log(
    `native-vars-gate: ${files} files, ${expectedTotal} expected, ` +
      `${actualTotal} actual`,
  );
  console.log(
    `count mismatches: ${countMismatches.length}/${files} files` +
      (countMismatches.length > 0 ? "" : " (exact)"),
  );
  for (const mismatch of countMismatches.slice(0, maxDetails)) {
    console.log(
      `  ${mismatch.file}: expected ${mismatch.expected}, ` +
        `actual ${mismatch.actual}`,
    );
  }
  if (countMismatches.length > maxDetails) {
    console.log(`  … ${countMismatches.length - maxDetails} more`);
  }

  printTable(categories);
  printIssues(issues, maxDetails);
  printChildReport(childStats);

  const seconds = Math.max((readMs + extractMs) / 1000, 0.000001);
  const mib = totalBytes / (1024 * 1024);
  console.log(
    `throughput: read ${(readMs / 1000).toFixed(2)}s, extract ` +
      `${(extractMs / 1000).toFixed(2)}s, ` +
      `${(files / seconds).toFixed(0)} files/s, ` +
      `${(mib / seconds).toFixed(1)} MiB/s`,
  );

  const exact =
    issues.length === 0 &&
    countMismatches.length === 0 &&
    expectedTotal === actualTotal;
  console.log(
    exact
      ? "result: exact match (0 missing, 0 extra)"
      : `result: ${issues.length} unmatched entries`,
  );
  process.exit(exact ? 0 : 1);
}

main();
