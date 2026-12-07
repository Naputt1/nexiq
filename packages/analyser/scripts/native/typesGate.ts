/**
 * M3c fidelity gate: native `fileData.tsTypes` + `fileData.entryPoint` vs a
 * golden dump.
 *
 *   pnpm --filter @nexiq/analyser golden:dump -- \
 *     --root benchmarks/projects/large --out /tmp/golden/large --output sqlite
 *   pnpm --filter @nexiq/analyser native:types-gate -- \
 *     --dump /tmp/golden/large --root benchmarks/projects/large
 *
 * The analyser derives ids and rewrites local type references
 * (`FileDB.resolveTsTypeID` / `addTsTypes`), so the gate compares the *facts*
 * and reconstructs the derived ids with the analyser's own hash:
 *
 * 1. key set — a declaration id is the matching export id when the type is
 *    exported (`getNewVarID` returns the export id), otherwise
 *    `getDeterministicId(sourcePath, name)`; `name.id` is always the hash of
 *    the name. Duplicate ids (declaration merging) collapse last-wins, as the
 *    persisted map does.
 * 2. `TypeDataDeclare` deep equality after mapping expected ref ids and
 *    `extends` ids back to source names (variables first, then types, exactly
 *    like `getRefTypeResolution`).
 * 3. `entryPoint`: presence/absence and exact value.
 *
 * Exit codes: 0 exact, 1 contract diff, 2 usage/setup error.
 */
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import minimist from "minimist";
import { readDumpFile, readManifest } from "../golden/format.ts";
import type { ManifestFile } from "../golden/format.ts";
import { getDeterministicId } from "../../src/utils/hash.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";
import type { NativeEntryPoint, NativeTsType } from "./index.ts";

type Args = {
  dump?: string;
  root?: string;
  only?: string | string[];
  limit?: number;
  "max-details"?: number;
  help?: boolean;
};

type JsonRecord = Record<string, unknown>;

type DerivedDecl = NativeTsType & {
  id: string;
  name: NativeTsType["name"] & { id: string };
};

type DeclarationDiff = {
  file: string;
  key: string;
  expected: unknown;
  actual: unknown;
};

type FileResult = {
  expectedKeys: string[];
  nativeKeys: string[];
  missing: string[];
  extra: string[];
  diffs: DeclarationDiff[];
  duplicateIds: number;
  entryExpected: boolean;
  entryActual: boolean;
  entryMismatch: unknown | null;
};

function usage(message?: string): never {
  if (message) console.error(`native-types-gate: ${message}`);
  console.error(
    "usage: native-types-gate --dump <golden dir> --root <project dir> " +
      "[--only <substr>]... [--limit <n>] [--max-details <n>]",
  );
  process.exit(2);
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function truncate(value: string, max = 200): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function field(record: JsonRecord, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function asRecord(value: unknown): JsonRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as JsonRecord;
}

/** `getVariableNameKey()`: identifier name or the pattern's generated code. */
function displayName(value: unknown): string | null {
  const name = asRecord(value);
  if (!name) return null;
  const type = field(name, "type");
  if (type === "identifier") {
    const text = field(name, "name");
    return typeof text === "string" ? text : null;
  }
  if (typeof type === "string") {
    const raw = field(name, "raw");
    return typeof raw === "string" ? raw : null;
  }
  return null;
}

/**
 * `getRefTypeResolution` checks variables before types. Both maps are built
 * from the expected dump: ids are analyser output, not a fact native derives.
 */
function buildNameMap(fileData: JsonRecord): (id: string) => string {
  const names = new Map<string, string>();
  const variables = asRecord(field(fileData, "var")) ?? {};
  for (const [key, value] of Object.entries(variables)) {
    const variable = asRecord(value);
    if (!variable) continue;
    const id = field(variable, "id");
    const name = displayName(field(variable, "name"));
    if (typeof id === "string" && name !== null) names.set(id, name);
    else if (name !== null) names.set(key, name);
  }
  // `blockedVars` is `Record<blockId, Record<varId, var>>`.
  const blocked = asRecord(field(fileData, "blockedVars")) ?? {};
  for (const bucket of Object.values(blocked)) {
    const entries = asRecord(bucket);
    if (!entries) continue;
    for (const [key, value] of Object.entries(entries)) {
      const variable = asRecord(value);
      if (!variable) continue;
      const id = field(variable, "id");
      const name = displayName(field(variable, "name"));
      if (typeof id === "string" && name !== null) names.set(id, name);
      else if (name !== null) names.set(key, name);
    }
  }

  const types = asRecord(field(fileData, "tsTypes")) ?? {};
  for (const [key, value] of Object.entries(types)) {
    const declaration = asRecord(value);
    const name = declaration ? displayName(field(declaration, "name")) : null;
    if (name !== null) names.set(key, name);
  }

  // Import symbol ids are not persisted on the debug dump; a localName key is
  // still the best inverse when the dump happens to carry the id.
  const imports = asRecord(field(fileData, "import")) ?? {};
  for (const [localName, value] of Object.entries(imports)) {
    const statement = asRecord(value);
    const id = statement ? field(statement, "id") : undefined;
    if (typeof id === "string") names.set(id, localName);
  }

  return (id) => names.get(id) ?? id;
}

/** Replaces resolved ids with source names; clones so the dump stays intact. */
function normalizeExpected(value: unknown, resolve: (id: string) => string): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeExpected(entry, resolve));
  }
  const record = asRecord(value);
  if (!record) return value;

  const output: JsonRecord = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === "extends" && Array.isArray(entry)) {
      output[key] = entry.map((name) =>
        typeof name === "string" ? resolve(name) : normalizeExpected(name, resolve),
      );
    } else {
      output[key] = normalizeExpected(entry, resolve);
    }
  }
  if (record.type === "ref") {
    if (output.refType === "named" && typeof output.name === "string") {
      output.name = resolve(output.name);
    } else if (output.refType === "qualified") {
      const names = output.names;
      if (Array.isArray(names) && typeof names[0] === "string") {
        output.names = [resolve(names[0]), ...names.slice(1)];
      }
    }
  }
  return output;
}

/** `ex.name === nameKey` in `getNewVarID`; keyed by local or exported name. */
function exportIds(fileData: JsonRecord): Map<string, string> {
  const result = new Map<string, string>();
  const exports = asRecord(field(fileData, "export")) ?? {};
  for (const [exportedName, value] of Object.entries(exports)) {
    const entry = asRecord(value);
    if (!entry) continue;
    const id = field(entry, "id");
    if (typeof id !== "string") continue;
    result.set(exportedName, id);
    const localName = field(entry, "name");
    if (typeof localName === "string") result.set(localName, id);
  }
  return result;
}

function expectedTypes(fileData: JsonRecord): Map<string, JsonRecord> {
  const result = new Map<string, JsonRecord>();
  const types = asRecord(field(fileData, "tsTypes")) ?? {};
  for (const [key, value] of Object.entries(types)) {
    const declaration = asRecord(value);
    if (declaration) result.set(key, declaration);
  }
  return result;
}

function deriveDeclarations(
  entry: ManifestFile,
  facts: NativeTsType[],
  exported: Map<string, string>,
): { byId: Map<string, DerivedDecl>; duplicateIds: number } {
  const byId = new Map<string, DerivedDecl>();
  let duplicateIds = 0;
  for (const declaration of facts) {
    const nameKey = declaration.name.name;
    const id =
      exported.get(nameKey) ?? getDeterministicId(entry.sourcePath, nameKey);
    if (byId.has(id)) duplicateIds += 1;
    byId.set(id, {
      ...declaration,
      id,
      name: { ...declaration.name, id: getDeterministicId(nameKey) },
    });
  }
  return { byId, duplicateIds };
}

function compareOne(
  entry: ManifestFile,
  fileData: JsonRecord,
  facts: { tsTypes: NativeTsType[]; entryPoint: NativeEntryPoint | null },
): FileResult {
  const expected = expectedTypes(fileData);
  const resolve = buildNameMap(fileData);
  const { byId, duplicateIds } = deriveDeclarations(
    entry,
    facts.tsTypes,
    exportIds(fileData),
  );

  const missing: string[] = [];
  const extra: string[] = [];
  const diffs: DeclarationDiff[] = [];
  for (const key of expected.keys()) {
    if (!byId.has(key)) missing.push(key);
  }
  for (const key of byId.keys()) {
    if (!expected.has(key)) extra.push(key);
  }
  for (const [key, declaration] of expected) {
    const actual = byId.get(key);
    if (!actual) continue;
    const normalized = normalizeExpected(declaration, resolve);
    if (!isDeepStrictEqual(normalized, actual)) {
      diffs.push({ file: entry.path, key, expected: normalized, actual });
    }
  }

  const expectedEntry = field(fileData, "entryPoint");
  const actualEntry = facts.entryPoint;
  const expectedPresent = expectedEntry !== undefined;
  const actualPresent = actualEntry !== null;
  let entryMismatch: unknown | null = null;
  if (expectedPresent !== actualPresent) {
    entryMismatch = {
      expected: expectedPresent ? expectedEntry : "<absent>",
      actual: actualPresent ? actualEntry : "<absent>",
    };
  } else if (
    expectedPresent &&
    actualPresent &&
    !isDeepStrictEqual(expectedEntry, actualEntry)
  ) {
    entryMismatch = { expected: expectedEntry, actual: actualEntry };
  }

  return {
    expectedKeys: [...expected.keys()],
    nativeKeys: [...byId.keys()],
    missing,
    extra,
    diffs,
    duplicateIds,
    entryExpected: expectedPresent,
    entryActual: actualPresent,
    entryMismatch,
  };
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

  let files = 0;
  let filesWithTypes = 0;
  let expectedDeclarations = 0;
  let actualDeclarations = 0;
  let missingKeys = 0;
  let extraKeys = 0;
  let differingDeclarations = 0;
  let differingFiles = 0;
  let duplicateIds = 0;
  let expectedEntryPoints = 0;
  let actualEntryPoints = 0;
  let entryMismatches = 0;
  let readMs = 0;
  let extractMs = 0;
  let totalBytes = 0;
  const declarationDiffs: DeclarationDiff[] = [];
  const entryExamples: Array<{ file: string; detail: unknown }> = [];
  const fileExamples: string[] = [];

  for (const entry of manifest.files) {
    if (only.length > 0 && !only.some((needle) => entry.path.includes(needle))) {
      continue;
    }
    if (limit > 0 && files >= limit) break;

    const dump = readDumpFile(dumpRoot, entry);
    const sourcePath = path.join(root, entry.path);
    const readStart = performance.now();
    const source = fs.readFileSync(sourcePath);
    readMs += performance.now() - readStart;
    totalBytes += source.byteLength;

    const extractStart = performance.now();
    const facts = extractFileFacts(source.toString("utf8"), entry.path);
    extractMs += performance.now() - extractStart;

    files += 1;
    const result = compareOne(entry, dump.fileData, facts);
    expectedDeclarations += result.expectedKeys.length;
    actualDeclarations += result.nativeKeys.length;
    if (result.expectedKeys.length > 0) filesWithTypes += 1;
    missingKeys += result.missing.length;
    extraKeys += result.extra.length;
    differingDeclarations += result.diffs.length;
    duplicateIds += result.duplicateIds;
    if (result.entryExpected) expectedEntryPoints += 1;
    if (result.entryActual) actualEntryPoints += 1;
    if (result.entryMismatch !== null) {
      entryMismatches += 1;
      entryExamples.push({ file: entry.path, detail: result.entryMismatch });
    }

    const fileDiffers =
      result.missing.length > 0 ||
      result.extra.length > 0 ||
      result.diffs.length > 0 ||
      result.entryMismatch !== null;
    if (fileDiffers) {
      differingFiles += 1;
      if (fileExamples.length < maxDetails) fileExamples.push(entry.path);
    }
    declarationDiffs.push(...result.diffs);
  }

  if (files === 0) usage("no files matched");

  console.log(
    `native-types-gate: ${files} files, ${expectedDeclarations} expected ` +
      `declarations, ${actualDeclarations} actual`,
  );
  console.log(
    `tsTypes: ${filesWithTypes} files with declarations, ` +
      `${differingFiles} differing files ` +
      `(${missingKeys} missing keys, ${extraKeys} extra keys, ` +
      `${differingDeclarations} differing declarations` +
      (duplicateIds > 0 ? `, ${duplicateIds} duplicate ids collapsed` : "") +
      (differingFiles === 0 ? "; exact)" : ")"),
  );
  console.log(
    `entryPoint: ${files} files, ${expectedEntryPoints} expected, ` +
      `${actualEntryPoints} actual, ${entryMismatches} mismatches` +
      (entryMismatches === 0 ? " (exact)" : ""),
  );

  if (differingFiles > 0) {
    console.log(`differing files (up to ${maxDetails}):`);
    for (const file of fileExamples) console.log(`  ${file}`);
    if (differingFiles > fileExamples.length) {
      console.log(`  … ${differingFiles - fileExamples.length} more`);
    }
  }

  if (declarationDiffs.length > 0) {
    console.log(`declaration diff examples (up to ${maxDetails}):`);
    for (const diff of declarationDiffs.slice(0, maxDetails)) {
      console.log(`  ${diff.file} [${diff.key}]`);
      console.log(`    expected ${truncate(JSON.stringify(diff.expected))}`);
      console.log(`    actual   ${truncate(JSON.stringify(diff.actual))}`);
    }
    if (declarationDiffs.length > maxDetails) {
      console.log(`  … ${declarationDiffs.length - maxDetails} more`);
    }
  }

  if (entryExamples.length > 0) {
    console.log(`entryPoint mismatch examples (up to ${maxDetails}):`);
    for (const example of entryExamples.slice(0, maxDetails)) {
      console.log(
        `  ${example.file}: ${truncate(JSON.stringify(example.detail))}`,
      );
    }
    if (entryExamples.length > maxDetails) {
      console.log(`  … ${entryExamples.length - maxDetails} more`);
    }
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
    missingKeys === 0 &&
    extraKeys === 0 &&
    differingDeclarations === 0 &&
    entryMismatches === 0;
  console.log(
    exact
      ? "result: exact match (0 missing, 0 extra, 0 entryPoint mismatches)"
      : `result: ${differingFiles} files differ, ${entryMismatches} ` +
          "entryPoint mismatches",
  );
  process.exit(exact ? 0 : 1);
}

main();
