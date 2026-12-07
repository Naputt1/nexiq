import path from "node:path";
import { fileURLToPath } from "node:url";
import minimist from "minimist";
import {
  type GoldenDumpFile,
  GoldenDumpIntegrityError,
  type GoldenManifest,
  type ManifestFile,
  matchesOnly,
  readDumpFile,
  readManifest,
  verifyManifest,
} from "./format.ts";

export const DIFF_CATEGORIES = [
  "var",
  "import",
  "export",
  "tsTypes",
  "relations",
  "blockScopes",
  "defaultExport",
  "starExports",
  "entryPoint",
  "other",
  "file",
] as const;

export type DiffCategory = (typeof DIFF_CATEGORIES)[number];

const TOP_LEVEL_CATEGORIES = new Set<string>(
  DIFF_CATEGORIES.filter((category) => category !== "other" && category !== "file"),
);

export type DiffChangeKind =
  | "changed"
  | "added"
  | "removed"
  | "missing"
  | "extra";

export type DiffChange = {
  pointer: string;
  kind: DiffChangeKind;
  expected?: unknown;
  actual?: unknown;
};

export type FileDiff = {
  path: string;
  changes: DiffChange[];
};

export type DiffSummary = {
  filesCompared: number;
  filesDiffering: number;
  missing: number;
  extra: number;
  byCategory: Record<DiffCategory, number>;
  worstFiles: { path: string; changes: number }[];
};

export type DiffResult = {
  clean: boolean;
  summary: DiffSummary;
  fileDiffs: FileDiff[];
};

export type DiffOptions = {
  only?: string[] | undefined;
};

function emptyCategoryCounts(): Record<DiffCategory, number> {
  return {
    var: 0,
    import: 0,
    export: 0,
    tsTypes: 0,
    relations: 0,
    blockScopes: 0,
    defaultExport: 0,
    starExports: 0,
    entryPoint: 0,
    other: 0,
    file: 0,
  };
}

/** Escape one JSON-pointer reference token (RFC 6901). */
export function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function jsonPointer(segments: (string | number)[]): string {
  return segments
    .map((segment) => `/${escapePointerSegment(String(segment))}`)
    .join("");
}

/** Category of a pointer, based on its first reference token. */
export function categoryForPointer(pointer: string): DiffCategory {
  if (pointer === "") return "other";
  const first = pointer.slice(1).split("/")[0] ?? "";
  const decoded = first.replace(/~1/g, "/").replace(/~0/g, "~");
  return TOP_LEVEL_CATEGORIES.has(decoded)
    ? (decoded as DiffCategory)
    : "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function diffValues(
  expected: unknown,
  actual: unknown,
  pointer: string,
  out: DiffChange[],
): void {
  if (Object.is(expected, actual)) {
    return;
  }

  const expectedIsArray = Array.isArray(expected);
  const actualIsArray = Array.isArray(actual);
  if (
    expectedIsArray !== actualIsArray ||
    (expectedIsArray && actualIsArray) ||
    !isRecord(expected) ||
    !isRecord(actual)
  ) {
    if (expectedIsArray && actualIsArray) {
      const length = Math.max(expected.length, actual.length);
      for (let index = 0; index < length; index += 1) {
        const childPointer = jsonPointer([...pointerSegments(pointer), index]);
        if (index >= actual.length) {
          out.push({ pointer: childPointer, kind: "removed", expected: expected[index] });
        } else if (index >= expected.length) {
          out.push({ pointer: childPointer, kind: "added", actual: actual[index] });
        } else {
          diffValues(expected[index], actual[index], childPointer, out);
        }
      }
      return;
    }
    out.push({ pointer, kind: "changed", expected, actual });
    return;
  }

  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of keys) {
    const childPointer = jsonPointer([...pointerSegments(pointer), key]);
    const inExpected = Object.prototype.hasOwnProperty.call(expected, key);
    const inActual = Object.prototype.hasOwnProperty.call(actual, key);
    if (!inExpected) {
      out.push({ pointer: childPointer, kind: "added", actual: actual[key] });
    } else if (!inActual) {
      out.push({
        pointer: childPointer,
        kind: "removed",
        expected: expected[key],
      });
    } else {
      diffValues(expected[key], actual[key], childPointer, out);
    }
  }
}

/** Parse a pointer back into reference tokens (used for array indices). */
function pointerSegments(pointer: string): string[] {
  if (pointer === "") return [];
  return pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function comparePaths(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function filterEntries(
  manifest: GoldenManifest,
  only: string[],
): ManifestFile[] {
  return manifest.files.filter((entry) => matchesOnly(entry.path, only));
}

function indexByPath(entries: ManifestFile[]): Map<string, ManifestFile> {
  const map = new Map<string, ManifestFile>();
  for (const entry of entries) {
    map.set(entry.path, entry);
  }
  return map;
}

function summarize(fileDiffs: FileDiff[]): DiffSummary {
  const byCategory = emptyCategoryCounts();
  for (const fileDiff of fileDiffs) {
    for (const change of fileDiff.changes) {
      if (change.kind === "missing" || change.kind === "extra") {
        byCategory.file += 1;
      } else {
        byCategory[categoryForPointer(change.pointer)] += 1;
      }
    }
  }
  const worstFiles = [...fileDiffs]
    .sort(
      (a, b) =>
        b.changes.length - a.changes.length ||
        comparePaths(a.path, b.path),
    )
    .slice(0, 10)
    .map((fileDiff) => ({
      path: fileDiff.path,
      changes: fileDiff.changes.length,
    }));

  return {
    filesCompared: 0,
    filesDiffering: fileDiffs.length,
    missing: fileDiffs.filter((diff) =>
      diff.changes.some((change) => change.kind === "missing"),
    ).length,
    extra: fileDiffs.filter((diff) =>
      diff.changes.some((change) => change.kind === "extra"),
    ).length,
    byCategory,
    worstFiles,
  };
}

/**
 * Compare two golden dump directories. Both manifests are verified before any
 * comparison, so a corrupt or hand-edited dump fails loudly instead of being
 * reported as a content diff.
 */
export function diffDumps(
  expectedDir: string,
  actualDir: string,
  options: DiffOptions = {},
): DiffResult {
  const expectedManifest = readManifest(expectedDir);
  const actualManifest = readManifest(actualDir);
  verifyManifest(expectedDir, expectedManifest);
  verifyManifest(actualDir, actualManifest);

  const only = options.only ?? [];
  const expectedEntries = filterEntries(expectedManifest, only).sort((a, b) =>
    comparePaths(a.path, b.path),
  );
  const actualEntries = filterEntries(actualManifest, only).sort((a, b) =>
    comparePaths(a.path, b.path),
  );
  const expectedByPath = indexByPath(expectedEntries);
  const actualByPath = indexByPath(actualEntries);

  const fileDiffs: FileDiff[] = [];
  for (const sourcePath of expectedByPath.keys()) {
    if (!actualByPath.has(sourcePath)) {
      fileDiffs.push({
        path: sourcePath,
        changes: [{ pointer: "", kind: "missing" }],
      });
    }
  }
  for (const sourcePath of actualByPath.keys()) {
    if (!expectedByPath.has(sourcePath)) {
      fileDiffs.push({
        path: sourcePath,
        changes: [{ pointer: "", kind: "extra" }],
      });
    }
  }

  for (const [sourcePath, expectedEntry] of expectedByPath) {
    const actualEntry = actualByPath.get(sourcePath);
    if (!actualEntry) continue;
    const expectedDump: GoldenDumpFile = readDumpFile(expectedDir, expectedEntry);
    const actualDump: GoldenDumpFile = readDumpFile(actualDir, actualEntry);
    const changes: DiffChange[] = [];
    // Pointers are relative to `fileData` so they read like the analyser graph
    // (`/var/<id>/children/<id>`). Blocked vars are compared separately and
    // surface under the `other` category.
    diffValues(expectedDump.fileData, actualDump.fileData, "", changes);
    diffValues(
      expectedDump.blockedVars,
      actualDump.blockedVars,
      "/blockedVars",
      changes,
    );
    if (changes.length > 0) {
      fileDiffs.push({ path: sourcePath, changes });
    }
  }

  fileDiffs.sort((a, b) => comparePaths(a.path, b.path));
  const summary = summarize(fileDiffs);
  // "Compared" means present on both sides; missing/extra files are reported
  // separately and still count as differing.
  summary.filesCompared = expectedByPath.size - summary.missing;
  return {
    clean: fileDiffs.length === 0,
    summary,
    fileDiffs,
  };
}

function formatValue(value: unknown): string {
  const json = JSON.stringify(value);
  const text = json === undefined ? "undefined" : json;
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export function formatDiff(
  result: DiffResult,
  expectedDir: string,
  actualDir: string,
  maxDetails = 100,
): string {
  const lines: string[] = [];
  lines.push("golden-diff");
  lines.push(`  expected: ${path.resolve(expectedDir)}`);
  lines.push(`  actual:   ${path.resolve(actualDir)}`);
  lines.push("");
  lines.push(`files compared: ${result.summary.filesCompared}`);
  lines.push(`files differing: ${result.summary.filesDiffering}`);
  lines.push(
    `missing files: ${result.summary.missing}  extra files: ${result.summary.extra}`,
  );
  lines.push("");
  lines.push("differing pointers by category:");
  for (const category of DIFF_CATEGORIES) {
    lines.push(
      `  ${category.padEnd(14)} ${String(
        result.summary.byCategory[category],
      ).padStart(7)}`,
    );
  }

  if (result.summary.worstFiles.length > 0) {
    lines.push("");
    lines.push("worst files:");
    for (const [index, file] of result.summary.worstFiles.entries()) {
      lines.push(
        `  ${String(index + 1).padStart(2)}. ${file.path} (${file.changes})`,
      );
    }
  }

  const details = result.fileDiffs
    .filter((fileDiff) => fileDiff.changes.length > 0)
    .sort((a, b) => comparePaths(a.path, b.path));
  const totalChanges = details.reduce(
    (count, fileDiff) => count + fileDiff.changes.length,
    0,
  );
  if (totalChanges > 0 && maxDetails > 0) {
    lines.push("");
    lines.push(`details (showing up to ${maxDetails} of ${totalChanges}):`);
    let remaining = maxDetails;
    for (const fileDiff of details) {
      if (remaining <= 0) break;
      lines.push(`  ${fileDiff.path}`);
      for (const change of fileDiff.changes) {
        if (remaining <= 0) break;
        if (change.kind === "missing") {
          lines.push("    missing in actual");
        } else if (change.kind === "extra") {
          lines.push("    extra in actual");
        } else if (change.kind === "added") {
          lines.push(`    ${change.pointer || "/"}  + ${formatValue(change.actual)}`);
        } else if (change.kind === "removed") {
          lines.push(
            `    ${change.pointer || "/"}  - ${formatValue(change.expected)}`,
          );
        } else {
          lines.push(
            `    ${change.pointer || "/"}  ${formatValue(
              change.expected,
            )} -> ${formatValue(change.actual)}`,
          );
        }
        remaining -= 1;
      }
    }
    if (totalChanges > maxDetails) {
      lines.push(`  ... ${totalChanges - maxDetails} more`);
    }
  }

  lines.push("");
  lines.push(result.clean ? "OK: dumps are identical" : "FAIL: dumps differ");
  return `${lines.join("\n")}\n`;
}

function parseMaxDetails(value: unknown): number {
  if (value === undefined) return 100;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--max-details must be a non-negative integer, got ${String(value)}`);
  }
  return parsed;
}

function normalizeList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

export async function runDiffCli(argv: string[]): Promise<number> {
  const args = minimist(argv[0] === "--" ? argv.slice(1) : argv);
  try {
    const expected =
      typeof args.expected === "string" ? args.expected : args._[0];
    const actual = typeof args.actual === "string" ? args.actual : args._[1];
    if (typeof expected !== "string" || typeof actual !== "string") {
      throw new Error(
        "usage: golden-diff --expected <dir> --actual <dir> [--only <substr>]... [--max-details N]",
      );
    }
    const result = diffDumps(expected, actual, {
      only: normalizeList(args.only),
    });
    process.stdout.write(
      formatDiff(result, expected, actual, parseMaxDetails(args["max-details"])),
    );
    return result.clean ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof GoldenDumpIntegrityError) {
      console.error(`golden-diff: integrity error: ${message}`);
      return 2;
    }
    console.error(`golden-diff: ${message}`);
    return 2;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runDiffCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
