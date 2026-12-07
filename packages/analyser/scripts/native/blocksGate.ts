/**
 * M3b fidelity gate: native block scopes + blocked variables vs a golden dump.
 *
 *   pnpm --filter @nexiq/analyser golden:dump -- \
 *     --root benchmarks/projects/large --out /tmp/golden/large --output sqlite
 *   pnpm --filter @nexiq/analyser native:blocks-gate -- \
 *     --dump /tmp/golden/large --root benchmarks/projects/large
 *
 * Gated per file:
 *
 * 1. `fileData.blockScopes` ids and spans: ids are recomputed from the
 *    analyser `sourcePath` with the analyser's own `getDeterministicId`, so a
 *    match is an id-parity proof. Parent linkage is compared against the
 *    expected `parentId` (block id or `scope:block:<varId>` target identity).
 * 2. The set of block ids (the keys of `fileData.blockedVars`) is exact.
 * 3. Per block, the multiset of `(kind, nameType, name, loc.line, loc.column)`
 *    is exact.
 *
 * Report-only: `childCount` of the blocked variables and the shape of their
 * nested children (React state/hooks/JSX need M4). Exit codes: 0 exact,
 * 1 contract diff, 2 usage/setup error.
 */
import fs from "node:fs";
import path from "node:path";
import minimist from "minimist";
import { readDumpFile, readManifest } from "../golden/format.ts";
import { getDeterministicId } from "../../src/utils/hash.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";
import type {
  NativeBlockScope,
  NativeBlockedVar,
  NativeLoc,
  NativeScopeParent,
} from "./index.ts";

type Args = {
  dump?: string;
  root?: string;
  only?: string | string[];
  limit?: number;
  "max-details"?: number;
  help?: boolean;
};

type ExpectedVar = {
  id: string;
  kind: string;
  type: string;
  nameType: string;
  name: string;
  line: number;
  column: number;
  childCount: number;
};

type ExpectedBlock = {
  id: string;
  parentId: string | null;
  start: NativeLoc;
  end: NativeLoc;
};

type ExpectedEntry = {
  kind: string;
  type: string;
  nameType: string;
  name: string;
  line: number;
  column: number;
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
  blockId: string | null;
  kind: string;
  nameType: string;
  name: string;
  loc: NativeLoc;
  side: "missing" | "extra";
};

type FileContext = {
  varsById: Map<string, ExpectedVar>;
  identityToIds: Map<string, string[]>;
};

function usage(message?: string): never {
  if (message) console.error(`native-blocks-gate: ${message}`);
  console.error(
    "usage: native-blocks-gate --dump <golden dir> --root <project dir> " +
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

function childCountOf(variable: Record<string, unknown>): number {
  return Object.keys(
    asRecord(field(variable, "var")) ??
      asRecord(field(variable, "children")) ??
      {},
  ).length;
}

function asExpectedVar(
  id: string,
  value: unknown,
): ExpectedVar | null {
  const variable = asRecord(value);
  if (!variable) return null;
  const kind = field(variable, "kind");
  const type = field(variable, "type");
  const name = asRecord(field(variable, "name"));
  const loc = asLoc(field(variable, "loc"));
  if (typeof kind !== "string" || typeof type !== "string" || !name || !loc) {
    return null;
  }
  const nameType = field(name, "type");
  const display = displayName(name);
  if (typeof nameType !== "string" || display === null) return null;
  return {
    id,
    kind,
    type,
    nameType,
    name: display,
    line: loc.line,
    column: loc.column,
    childCount: childCountOf(variable),
  };
}

function identityOf(variable: {
  kind: string;
  type: string;
  name: string;
  line: number;
  column: number;
}): string {
  return [
    variable.kind,
    variable.type,
    variable.name,
    variable.line,
    variable.column,
  ].join("\u0000");
}

function indexVars(
  scope: unknown,
  varsById: Map<string, ExpectedVar>,
  identityToIds: Map<string, string[]>,
): void {
  const record = asRecord(scope);
  if (!record) return;
  for (const [id, value] of Object.entries(record)) {
    const variable = asExpectedVar(id, value);
    if (!variable) continue;
    varsById.set(id, variable);
    const identity = identityOf(variable);
    const ids = identityToIds.get(identity);
    if (ids) ids.push(id);
    else identityToIds.set(identity, [id]);
    const raw = asRecord(value);
    if (!raw) continue;
    indexVars(field(raw, "var"), varsById, identityToIds);
    indexVars(field(raw, "children"), varsById, identityToIds);
  }
}

function expectedBlocks(fileData: Record<string, unknown>): ExpectedBlock[] {
  const raw = field(fileData, "blockScopes");
  if (!Array.isArray(raw)) return [];
  const out: ExpectedBlock[] = [];
  for (const value of raw) {
    const record = asRecord(value);
    if (!record) continue;
    const id = field(record, "id");
    const scope = asRecord(field(record, "scope"));
    const start = scope ? asLoc(field(scope, "start")) : null;
    const end = scope ? asLoc(field(scope, "end")) : null;
    if (typeof id !== "string" || !start || !end) continue;
    const parentId = field(record, "parentId");
    out.push({
      id,
      parentId: typeof parentId === "string" ? parentId : null,
      start,
      end,
    });
  }
  return out;
}

function blockedEntries(value: unknown): ExpectedEntry[] {
  const scope = asRecord(value);
  if (!scope) return [];
  const out: ExpectedEntry[] = [];
  for (const raw of Object.values(scope)) {
    const variable = asExpectedVar("", raw);
    if (!variable) continue;
    out.push({
      kind: variable.kind,
      type: variable.type,
      nameType: variable.nameType,
      name: variable.name,
      line: variable.line,
      column: variable.column,
      childCount: variable.childCount,
    });
  }
  return out;
}

function blockIdFor(
  sourcePath: string,
  start: NativeLoc,
  end: NativeLoc,
): string {
  return getDeterministicId(
    sourcePath,
    "block-scope",
    `${start.line}:${start.column}:${end.line}:${end.column}`,
  );
}

function ownerIdentity(owner: {
  kind: string;
  type: string;
  name: string;
  line: number;
  column: number;
}): string {
  return identityOf(owner);
}

function parentMatches(
  parent: NativeScopeParent | null,
  expectedParentId: string | null,
  sourcePath: string,
  context: FileContext,
): boolean {
  if (expectedParentId === null) return parent === null;
  if (parent === null) return false;
  if (expectedParentId.startsWith("scope:block:")) {
    if (parent.kind !== "variable" || !parent.owner) return false;
    const varId = expectedParentId.slice("scope:block:".length);
    const variable = context.varsById.get(varId);
    if (!variable) return false;
    return ownerIdentity(parent.owner) === identityOf(variable);
  }
  if (parent.kind !== "block" || !parent.start || !parent.end) return false;
  return (
    blockIdFor(sourcePath, parent.start, parent.end) === expectedParentId
  );
}

function parentKindOf(
  parentId: string | null,
): "root" | "block" | "variable" {
  if (parentId === null) return "root";
  return parentId.startsWith("scope:block:") ? "variable" : "block";
}

function entryKey(entry: {
  kind: string;
  nameType: string;
  name: string;
  line: number;
  column: number;
}): string {
  return [
    entry.kind,
    entry.nameType,
    entry.name,
    entry.line,
    entry.column,
  ].join("\u0000");
}

function categoryOf(kind: string, nameType: string): string {
  return `${kind}/${nameType}`;
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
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

function groupBlockedVars(
  entries: NativeBlockedVar[],
  sourcePath: string,
): Map<string, ExpectedEntry[]> {
  const out = new Map<string, ExpectedEntry[]>();
  for (const entry of entries) {
    const id = blockIdFor(sourcePath, entry.blockStart, entry.blockEnd);
    const list = out.get(id);
    const expected: ExpectedEntry = {
      kind: entry.kind,
      type: entry.type,
      nameType: entry.nameType,
      name: entry.name,
      line: entry.line,
      column: entry.column,
      childCount: entry.childCount,
    };
    if (list) list.push(expected);
    else out.set(id, [expected]);
  }
  return out;
}

type NestedStats = {
  /** Blocked variables with at least one nested child entry. */
  vars: number;
  /** Nested child entries by `kind/type` (message children included). */
  kinds: Map<string, number>;
};

/**
 * Walk the expected trees of blocked variables. The childCount gate above only
 * sees direct variable entries (`var`); this reports everything underneath,
 * including the JSX message children that native does not model (M4).
 */
function nestedBlockedStats(blocked: unknown): NestedStats {
  const stats: NestedStats = { vars: 0, kinds: new Map() };
  const root = asRecord(blocked);
  if (!root) return stats;

  const walk = (scope: unknown): number => {
    const record = asRecord(scope);
    if (!record) return 0;
    let count = 0;
    for (const value of Object.values(record)) {
      const variable = asRecord(value);
      if (!variable) continue;
      count += 1;
      const kind = field(variable, "kind");
      const type = field(variable, "type");
      const key = `${typeof kind === "string" ? kind : "?"}/${
        typeof type === "string" ? type : "undefined"
      }`;
      increment(stats.kinds, key);
      walk(field(variable, "var"));
      walk(field(variable, "children"));
    }
    return count;
  };

  for (const scope of Object.values(root)) {
    for (const value of Object.values(asRecord(scope) ?? {})) {
      const variable = asRecord(value);
      if (!variable) continue;
      if (
        walk(field(variable, "var")) + walk(field(variable, "children")) >
        0
      ) {
        stats.vars += 1;
      }
    }
  }
  return stats;
}

type FileResult = {
  issues: Issue[];
  parentMismatches: string[];
  parentKinds: Map<"root" | "block" | "variable", number>;
  missingBlocks: string[];
  extraBlocks: string[];
  missingKeys: string[];
  extraKeys: string[];
  childPairs: Array<{ kind: string; expected: number; actual: number }>;
  matchedByCategory: Map<string, number>;
  nestedChildren: Map<string, number>;
};

function compareFile(
  file: string,
  sourcePath: string,
  expectedBlocksList: ExpectedBlock[],
  nativeBlocks: NativeBlockScope[],
  expectedBlocked: Map<string, ExpectedEntry[]>,
  nativeBlocked: Map<string, ExpectedEntry[]>,
  context: FileContext,
): FileResult {
  const expectedById = new Map(expectedBlocksList.map((b) => [b.id, b]));
  const nativeById = new Map<string, NativeBlockScope>();
  for (const scope of nativeBlocks) {
    nativeById.set(blockIdFor(sourcePath, scope.start, scope.end), scope);
  }

  const missingBlocks: string[] = [];
  const extraBlocks: string[] = [];
  const parentMismatches: string[] = [];
  const parentKinds = new Map<"root" | "block" | "variable", number>();

  for (const [id, expected] of expectedById) {
    const native = nativeById.get(id);
    if (!native) {
      missingBlocks.push(id);
      continue;
    }
    increment(parentKinds, parentKindOf(expected.parentId));
    if (
      !parentMatches(
        native.parent,
        expected.parentId,
        sourcePath,
        context,
      )
    ) {
      parentMismatches.push(id);
    }
  }
  for (const id of nativeById.keys()) {
    if (!expectedById.has(id)) extraBlocks.push(id);
  }

  const expectedKeys = new Set(expectedBlocked.keys());
  const nativeKeys = new Set(nativeById.keys());
  const missingKeys = [...expectedKeys].filter((id) => !nativeKeys.has(id));
  const extraKeys = [...nativeKeys].filter((id) => !expectedKeys.has(id));

  const issues: Issue[] = [];
  const childPairs: FileResult["childPairs"] = [];
  const matchedByCategory = new Map<string, number>();
  const nestedChildren = new Map<string, number>();
  const allBlocks = new Set([
    ...expectedKeys,
    ...nativeKeys,
    ...nativeBlocked.keys(),
  ]);

  for (const blockId of allBlocks) {
    const expectedList = expectedBlocked.get(blockId) ?? [];
    const actualList = nativeBlocked.get(blockId) ?? [];

    const remaining = new Map<string, ExpectedEntry[]>();
    for (const entry of expectedList) {
      const key = entryKey(entry);
      const bucket = remaining.get(key);
      if (bucket) bucket.push(entry);
      else remaining.set(key, [entry]);
    }

    for (const entry of actualList) {
      const key = entryKey(entry);
      const bucket = remaining.get(key);
      if (bucket && bucket.length > 0) {
        const matched = bucket.shift() as ExpectedEntry;
        increment(
          matchedByCategory,
          categoryOf(entry.kind, entry.nameType),
        );
        childPairs.push({
          kind: `${entry.kind}/${entry.type}`,
          expected: matched.childCount,
          actual: entry.childCount,
        });
      } else {
        issues.push({
          file,
          blockId,
          kind: entry.kind,
          nameType: entry.nameType,
          name: entry.name,
          loc: { line: entry.line, column: entry.column },
          side: "extra",
        });
      }
    }
    for (const bucket of remaining.values()) {
      for (const entry of bucket) {
        issues.push({
          file,
          blockId,
          kind: entry.kind,
          nameType: entry.nameType,
          name: entry.name,
          loc: { line: entry.line, column: entry.column },
          side: "missing",
        });
      }
    }
  }

  // Report the nested children M4 has to supply, by kind/type.
  for (const list of expectedBlocked.values()) {
    for (const entry of list) {
      if (entry.childCount === 0) continue;
      increment(nestedChildren, `${entry.kind}/${entry.type}`);
    }
  }

  return {
    issues,
    parentMismatches,
    parentKinds,
    missingBlocks,
    extraBlocks,
    missingKeys,
    extraKeys,
    childPairs,
    matchedByCategory,
    nestedChildren,
  };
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
          `block ${issue.blockId ?? "?"} ${issue.kind}/${issue.nameType} ` +
          truncate(JSON.stringify(issue.name)),
      );
    }
  }
}

function printChildReport(childStats: Map<string, ChildStats>): void {
  console.log("blocked childCount (report only, not gated):");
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
    "  (state/memo/ref/call-hook/JSX children of blocked variables are M4)",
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
  const parentMismatches: string[] = [];
  const missingBlocks: string[] = [];
  const extraBlocks: string[] = [];
  const missingKeys: string[] = [];
  const extraKeys: string[] = [];
  const parentKinds = new Map<"root" | "block" | "variable", number>();
  const nestedChildren = new Map<string, number>();
  const nestedKinds = new Map<string, number>();
  let nestedVars = 0;

  let files = 0;
  let blocksExpected = 0;
  let blocksActual = 0;
  let keysExpected = 0;
  let keysActual = 0;
  let entriesExpected = 0;
  let entriesActual = 0;
  let readMs = 0;
  let extractMs = 0;
  let totalBytes = 0;

  for (const entry of manifest.files) {
    if (only.length > 0 && !only.some((needle) => entry.path.includes(needle))) {
      continue;
    }
    if (limit > 0 && files >= limit) break;

    const dump = readDumpFile(dumpRoot, entry);
    const fileData = dump.fileData;
    const expectedBlocksList = expectedBlocks(fileData);
    const expectedBlockedRaw = asRecord(field(dump, "blockedVars")) ?? {};
    const expectedBlocked = new Map<string, ExpectedEntry[]>();
    for (const [blockId, value] of Object.entries(expectedBlockedRaw)) {
      expectedBlocked.set(blockId, blockedEntries(value));
    }

    const context: FileContext = {
      varsById: new Map(),
      identityToIds: new Map(),
    };
    indexVars(field(fileData, "var"), context.varsById, context.identityToIds);
    const blockedRoot = asRecord(field(dump, "blockedVars"));
    if (blockedRoot) {
      for (const scope of Object.values(blockedRoot)) {
        indexVars(scope, context.varsById, context.identityToIds);
      }
    }

    const sourcePath = entry.sourcePath ?? entry.path;
    const readStart = performance.now();
    const source = fs.readFileSync(path.join(root, entry.path));
    readMs += performance.now() - readStart;
    totalBytes += source.byteLength;

    const extractStart = performance.now();
    const facts = extractFileFacts(source.toString("utf8"), sourcePath);
    extractMs += performance.now() - extractStart;

    files += 1;
    blocksExpected += expectedBlocksList.length;
    blocksActual += facts.blockScopes.length;
    keysExpected += expectedBlocked.size;

    const nested = nestedBlockedStats(expectedBlockedRaw);
    nestedVars += nested.vars;
    for (const [kind, count] of nested.kinds) {
      nestedKinds.set(kind, (nestedKinds.get(kind) ?? 0) + count);
    }

    const nativeBlocked = groupBlockedVars(facts.blockedVars, sourcePath);
    const nativeKeys = new Set(
      facts.blockScopes.map((scope) =>
        blockIdFor(sourcePath, scope.start, scope.end),
      ),
    );
    keysActual += nativeKeys.size;

    const result = compareFile(
      entry.path,
      sourcePath,
      expectedBlocksList,
      facts.blockScopes,
      expectedBlocked,
      nativeBlocked,
      context,
    );

    for (const issue of result.issues) {
      const stats = category(
        categories,
        categoryOf(issue.kind, issue.nameType),
      );
      if (issue.side === "missing") stats.missing += 1;
      else stats.extra += 1;
      issues.push(issue);
    }
    for (const list of expectedBlocked.values()) {
      for (const entry of list) {
        entriesExpected += 1;
        category(categories, categoryOf(entry.kind, entry.nameType)).expected +=
          1;
      }
    }
    for (const list of nativeBlocked.values()) {
      entriesActual += list.length;
    }
    for (const [name, count] of result.matchedByCategory) {
      category(categories, name).matched += count;
    }
    for (const pair of result.childPairs) {
      const stats = child(childStats, pair.kind);
      stats.entries += 1;
      const diff = Math.abs(pair.expected - pair.actual);
      stats.absDiff += diff;
      stats.maxDiff = Math.max(stats.maxDiff, diff);
      if (diff === 0) stats.exact += 1;
    }
    for (const [kind, count] of result.nestedChildren) {
      nestedChildren.set(kind, (nestedChildren.get(kind) ?? 0) + count);
    }
    for (const [kind, count] of result.parentKinds) {
      parentKinds.set(kind, (parentKinds.get(kind) ?? 0) + count);
    }
    for (const id of result.parentMismatches) {
      parentMismatches.push(`${entry.path}:${id}`);
    }
    for (const id of result.missingBlocks) missingBlocks.push(`${entry.path}:${id}`);
    for (const id of result.extraBlocks) extraBlocks.push(`${entry.path}:${id}`);
    for (const id of result.missingKeys) missingKeys.push(`${entry.path}:${id}`);
    for (const id of result.extraKeys) extraKeys.push(`${entry.path}:${id}`);
  }

  if (files === 0) usage("no files matched");

  console.log(
    `native-blocks-gate: ${files} files, ${blocksExpected} expected blocks, ` +
      `${blocksActual} actual, ${keysExpected} expected keys, ` +
      `${keysActual} actual, ${entriesExpected} expected entries, ` +
      `${entriesActual} actual`,
  );
  console.log(
    `blockScopes: ${missingBlocks.length} missing, ${extraBlocks.length} extra, ` +
      `${parentMismatches.length} parent mismatches` +
      (missingBlocks.length + extraBlocks.length + parentMismatches.length === 0
        ? " (exact)"
        : ""),
  );
  for (const item of [...missingBlocks, ...extraBlocks, ...parentMismatches].slice(
    0,
    maxDetails,
  )) {
    console.log(`  ${item}`);
  }
  console.log(
    `block keys: ${missingKeys.length} missing, ${extraKeys.length} extra` +
      (missingKeys.length + extraKeys.length === 0 ? " (exact)" : ""),
  );
  for (const item of [...missingKeys, ...extraKeys].slice(0, maxDetails)) {
    console.log(`  ${item}`);
  }
  console.log(
    `parent kinds: ${[...parentKinds.entries()]
      .map(([kind, count]) => `${kind} ${count}`)
      .join(", ")}`,
  );

  printTable(categories);
  printIssues(issues, maxDetails);
  printChildReport(childStats);

  console.log("nested children of blocked variables (report only, M4):");
  const nestedRows = [...nestedChildren.entries()].sort((a, b) => b[1] - a[1]);
  if (nestedRows.length === 0) console.log("  none");
  for (const [kind, count] of nestedRows) {
    console.log(`  ${kind}: ${count} entries with children`);
  }
  console.log(
    `  ${nestedVars} blocked variables have nested children; all nested ` +
      `entries (report only, M4 supplies JSX/loop/attribute):`,
  );
  const nestedWidth = Math.max(20, ...nestedKinds.keys().map((k) => k.length));
  for (const [kind, count] of [...nestedKinds.entries()].sort(
    (a, b) => b[1] - a[1],
  )) {
    console.log(`    ${kind.padEnd(nestedWidth)} ${String(count).padStart(6)}`);
  }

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
    missingBlocks.length === 0 &&
    extraBlocks.length === 0 &&
    parentMismatches.length === 0 &&
    missingKeys.length === 0 &&
    extraKeys.length === 0 &&
    entriesExpected === entriesActual;
  console.log(
    exact
      ? "result: exact match (0 missing, 0 extra)"
      : `result: ${issues.length} unmatched entries, ` +
          `${missingBlocks.length + extraBlocks.length + parentMismatches.length} block issues, ` +
          `${missingKeys.length + extraKeys.length} key issues`,
  );
  process.exit(exact ? 0 : 1);
}

main();
