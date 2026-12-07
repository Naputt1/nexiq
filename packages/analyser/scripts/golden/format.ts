import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ComponentFile, ComponentFileVar } from "@nexiq/shared";

/** Bumped whenever the dump layout or manifest shape changes. */
export const DUMP_FORMAT_VERSION = 2;

export type GoldenOutputMode = "sqlite" | "memory";

export type BlockedVars = Record<string, Record<string, ComponentFileVar>>;

/**
 * One file in a golden dump. `fileData` is `File.getData()` with only the
 * documented volatile fields removed (see STRIPPED_FIELDS); `blockedVars` is
 * `File.getBlockedVars()` unchanged. Object key order is part of the contract.
 */
export type GoldenDumpFile = {
  fileData: Record<string, unknown>;
  blockedVars: BlockedVars;
};

export type ManifestFile = {
  /** Source path as the analyser reports it (root-relative, leading slash). */
  path: string;
  /**
   * `fileName` the analyser used for this file (package-local for files in
   * nested workspace packages). Deterministic ids hash this string, so gates
   * that recompute ids need it; `path` is a canonical cross-package path.
   */
  sourcePath: string;
  /** Dump file path relative to the dump root. */
  dump: string;
  /** Content hash from `fileData.hash`, or null when absent. */
  hash: string | null;
  /** SHA-256 of the exact bytes of the dump file. */
  dumpChecksum: string;
};

export type RunHeader = {
  formatVersion: number;
  gitRev: string;
  node: string;
  threads: number;
  output: GoldenOutputMode;
  filesAnalysed: number;
  filesWritten: number;
  totalBytes: number;
  /** Fields removed from `fileData` before writing. */
  stripped: string[];
};

export type GoldenManifest = {
  run: RunHeader;
  files: ManifestFile[];
};

/**
 * Fields removed from `File.getData()` before writing a dump.
 *
 * - `fingerPrint` is `stat.size:stat.mtimeMs`, so it changes on every checkout
 *   or touch without a content change.
 * - `package_id` is workspace identity (`name@version`, or the package path
 *   when a package has no name/version). It is not produced by file analysis
 *   and would make dumps depend on the workspace layout.
 *
 * Nothing else is stripped. `hash` is content-derived and stays.
 */
export const STRIPPED_FIELDS = [
  "fileData.fingerPrint",
  "fileData.package_id",
] as const;

export class GoldenDumpIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoldenDumpIntegrityError";
  }
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Remove the documented volatile fields without reordering the rest. */
export function stripVolatileFields(
  fileData: ComponentFile,
): Record<string, unknown> {
  const out = { ...fileData } as Record<string, unknown>;
  delete out.fingerPrint;
  delete out.package_id;
  return out;
}

const SAFE_SEGMENT_CHAR = /[A-Za-z0-9._-]/;

function percentEncode(segment: string): string {
  let out = "";
  for (const char of segment) {
    if (SAFE_SEGMENT_CHAR.test(char)) {
      out += char;
      continue;
    }
    for (const byte of Buffer.from(char, "utf8")) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/**
 * Encode one source path segment for the dump tree.
 *
 * The 16-hex digest prefix makes the name injective even on a case-insensitive
 * filesystem (`A.tsx` and `a.tsx` get different prefixes) and keeps distinct
 * long segments apart after truncation. Only `[A-Za-z0-9._%-]` is used, so
 * unicode, spaces, and reserved characters cannot leak into the filesystem.
 */
export function encodePathSegment(segment: string): string {
  const digest = sha256(segment).slice(0, 16);
  const encoded = percentEncode(segment);
  const readable = encoded.length > 140 ? encoded.slice(0, 140) : encoded;
  return `${digest}-${readable || "_"}`;
}

/** Map a source path to its dump file path (relative, posix separators). */
export function encodeSourcePath(sourcePath: string): string {
  const normalized = sourcePath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  const segments = normalized
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(encodePathSegment);
  if (segments.length === 0) {
    segments.push(encodePathSegment("_root"));
  }
  return `${segments.join("/")}.json`;
}

/** Canonical source path from a package prefix and a package-local path. */
export function canonicalSourcePath(
  packagePrefix: string,
  filePath: string,
): string {
  const prefix = packagePrefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const local = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const joined = path.posix.normalize(
    prefix.length > 0 ? `${prefix}/${local}` : local,
  );
  return `/${joined.replace(/^\/+/, "")}`;
}

export function matchesOnly(sourcePath: string, only: string[]): boolean {
  return only.length === 0 || only.some((needle) => sourcePath.includes(needle));
}

function ensureDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function writeDumpFile(
  dumpRoot: string,
  sourcePath: string,
  dump: GoldenDumpFile,
  analyserSourcePath: string = sourcePath,
): ManifestFile {
  const relativePath = encodeSourcePath(sourcePath);
  const absolutePath = path.join(dumpRoot, relativePath);
  ensureDirectory(path.dirname(absolutePath));
  // Compact JSON keeps the dumps small; key order is exactly the object order
  // produced by File.getData() / File.getBlockedVars().
  const bytes = `${JSON.stringify(dump)}\n`;
  fs.writeFileSync(absolutePath, bytes);
  const hash = dump.fileData.hash;
  return {
    path: sourcePath,
    sourcePath: analyserSourcePath,
    dump: relativePath,
    hash: typeof hash === "string" ? hash : null,
    dumpChecksum: sha256(bytes),
  };
}

export function compareManifestPaths(a: ManifestFile, b: ManifestFile): number {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

export function writeManifest(dumpRoot: string, manifest: GoldenManifest): void {
  ensureDirectory(dumpRoot);
  fs.writeFileSync(
    path.join(dumpRoot, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

export function readManifest(dumpRoot: string): GoldenManifest {
  const manifestPath = path.join(dumpRoot, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new GoldenDumpIntegrityError(
      `missing manifest.json in dump directory: ${dumpRoot}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new GoldenDumpIntegrityError(
      `invalid manifest.json in ${dumpRoot}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { files?: unknown }).files)
  ) {
    throw new GoldenDumpIntegrityError(
      `invalid manifest.json shape in ${dumpRoot}`,
    );
  }
  const manifest = parsed as GoldenManifest;
  if (manifest.run?.formatVersion !== DUMP_FORMAT_VERSION) {
    throw new GoldenDumpIntegrityError(
      `unsupported dump format version ${String(
        manifest.run?.formatVersion,
      )} in ${dumpRoot} (expected ${DUMP_FORMAT_VERSION})`,
    );
  }
  return manifest;
}

/** Read one dump file and verify it against its manifest checksum. */
export function readDumpFile(
  dumpRoot: string,
  entry: ManifestFile,
): GoldenDumpFile {
  const absolutePath = path.join(dumpRoot, entry.dump);
  if (!fs.existsSync(absolutePath)) {
    throw new GoldenDumpIntegrityError(
      `dump file missing for ${entry.path}: ${entry.dump}`,
    );
  }
  const bytes = fs.readFileSync(absolutePath);
  const checksum = sha256(bytes);
  if (checksum !== entry.dumpChecksum) {
    throw new GoldenDumpIntegrityError(
      `checksum mismatch for ${entry.path} (${entry.dump}): manifest ${entry.dumpChecksum}, file ${checksum}`,
    );
  }
  try {
    return JSON.parse(bytes.toString("utf8")) as GoldenDumpFile;
  } catch (error) {
    throw new GoldenDumpIntegrityError(
      `invalid dump JSON for ${entry.path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function verifyManifest(dumpRoot: string, manifest: GoldenManifest): void {
  for (const entry of manifest.files) {
    readDumpFile(dumpRoot, entry);
  }
}

/**
 * Remove a previous dump directory, but only when it is empty or clearly a
 * golden dump. This keeps `--out .` from deleting an unrelated directory.
 */
export function prepareDumpDirectory(dumpRoot: string): void {
  if (fs.existsSync(dumpRoot)) {
    const entries = fs.readdirSync(dumpRoot);
    const looksLikeDump = fs.existsSync(path.join(dumpRoot, "manifest.json"));
    if (entries.length > 0 && !looksLikeDump) {
      throw new Error(
        `refusing to clean ${dumpRoot}: it is not empty and has no manifest.json`,
      );
    }
    fs.rmSync(dumpRoot, { recursive: true, force: true });
  }
  ensureDirectory(dumpRoot);
}
