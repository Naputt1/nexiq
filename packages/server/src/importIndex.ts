import path from "node:path";
import { SqliteDB } from "@nexiq/analyser/db/sqlite";
import { decodeRowPayload } from "@nexiq/shared/db";
import type { DeepenPackage } from "./deepen.js";

/**
 * One analysed file, identified by the package database that holds it and
 * the path as stored in that database (relative to the package srcDir).
 */
export interface FileRef {
  packageDbPath: string;
  filePath: string;
}

/**
 * Importer discovery across every package of a project, built from the
 * `import` entities that exist at both analysis tiers.
 *
 * The stored `source` of an import row is not directly comparable across
 * packages: it is relative to the importing package's srcDir, aliases are
 * already applied, `..` escapes out of the package are clamped at the
 * srcDir root (an import of `../../lib/src/Button` from `packages/app`
 * is stored as `/lib/src/Button`), and bare external specifiers stay
 * verbatim. Matching therefore resolves each source against candidate
 * absolute paths and looks the candidates up in the known-file universe
 * (every stored file of every package, by exact path, extensionless path,
 * and directory-index path).
 *
 * `complete` is false when a package database could not be read, and
 * `unresolvedWorkspaceImports` counts bare imports of a workspace package
 * that found no file: either gap can hide a consumer, so callers must not
 * call usage answers verified while it is non-zero.
 */
export interface ImportIndex {
  /** Every package database was scanned successfully. */
  complete: boolean;
  /** Package databases that could not be read. */
  failedPackages: number;
  /** Packages whose databases were scanned. */
  scannedPackages: number;
  /** Bare workspace-package imports that resolved to no known file. */
  unresolvedWorkspaceImports: number;
  /** Absolute file path -> the file it identifies. */
  targetByAbsPath: Map<string, FileRef>;
  /**
   * Extensionless absolute path (and directory path for `index.*` files)
   * -> files reachable under that path.
   */
  extlessTargetsByAbsPath: Map<string, FileRef[]>;
  /** Absolute target path -> files whose imports resolve to it. */
  importersByTargetAbs: Map<string, FileRef[]>;
  /** Absolute importer path -> files its imports resolve to. */
  importTargetsByImporterAbs: Map<string, FileRef[]>;
  /** `${packageDbPath}\n${storedPath}` keys of index-tier files. */
  indexFileKeys: Set<string>;
}

const MODULE_EXTENSIONS = [
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
] as const;

/** Strip a known module extension; anything else is returned unchanged. */
export function stripModuleExtension(filePath: string): string {
  const ext = path.extname(filePath);
  return (MODULE_EXTENSIONS as readonly string[]).includes(ext)
    ? filePath.slice(0, -ext.length)
    : filePath;
}

export function fileRefKey(ref: FileRef): string {
  return `${ref.packageDbPath}\n${ref.filePath}`;
}

function storedToAbs(srcDir: string, storedPath: string): string {
  const relative = storedPath.startsWith("/")
    ? `.${storedPath}`
    : storedPath;
  return path.resolve(srcDir, relative);
}

interface ImportRow {
  importer: FileRef;
  importerPackage: DeepenPackage;
  source: string;
}

/**
 * Build the import index for one project. Each package database is opened
 * read-only once; a database that cannot be read marks the index
 * incomplete instead of throwing.
 */
export function buildImportIndex(
  packages: readonly DeepenPackage[],
  workspaceRoot: string,
): ImportIndex {
  const index: ImportIndex = {
    complete: true,
    failedPackages: 0,
    scannedPackages: 0,
    unresolvedWorkspaceImports: 0,
    targetByAbsPath: new Map(),
    extlessTargetsByAbsPath: new Map(),
    importersByTargetAbs: new Map(),
    importTargetsByImporterAbs: new Map(),
    indexFileKeys: new Set(),
  };
  const importRows: ImportRow[] = [];

  for (const pkg of packages) {
    let db: SqliteDB | undefined;
    try {
      db = new SqliteDB(pkg.packageDbPath, { readonly: true });
      const tiers = db.getFileTiers();
      for (const [storedPath, tier] of tiers) {
        const ref: FileRef = {
          packageDbPath: pkg.packageDbPath,
          filePath: storedPath,
        };
        const abs = storedToAbs(pkg.srcDir, storedPath);
        index.targetByAbsPath.set(abs, ref);
        const extless = stripModuleExtension(abs);
        addExtless(index.extlessTargetsByAbsPath, extless, ref);
        if (path.basename(extless) === "index") {
          addExtless(
            index.extlessTargetsByAbsPath,
            path.dirname(extless),
            ref,
          );
        }
        if (tier === "index") index.indexFileKeys.add(fileRefKey(ref));
      }
      const rows = db.db
        .prepare(
          `SELECT DISTINCT f.path AS path, e.data_json AS data_json
           FROM entities e
           JOIN scopes s ON e.scope_id = s.id
           JOIN files f ON s.file_id = f.id
           WHERE e.kind = 'import'`,
        )
        .all() as { path: string; data_json: string | null }[];
      for (const row of rows) {
        if (!row.data_json || !row.path) continue;
        let source: unknown;
        try {
          source = (JSON.parse(decodeRowPayload(row.data_json)) as { source?: unknown }).source;
        } catch {
          continue;
        }
        if (typeof source !== "string" || source === "") continue;
        importRows.push({
          importer: { packageDbPath: pkg.packageDbPath, filePath: row.path },
          importerPackage: pkg,
          source,
        });
      }
      index.scannedPackages += 1;
    } catch {
      index.failedPackages += 1;
      index.complete = false;
    } finally {
      db?.close();
    }
  }

  const importerKeysByTarget = new Map<string, Map<string, FileRef>>();
  const targetKeysByImporter = new Map<string, Map<string, FileRef>>();
  for (const row of importRows) {
    const targets = resolveImportSource(
      index,
      packages,
      workspaceRoot,
      row,
    );
    const importerAbs = storedToAbs(
      row.importerPackage.srcDir,
      row.importer.filePath,
    );
    for (const target of targets) {
      const abs = storedToAbs(
        packageOf(packages, target.packageDbPath)?.srcDir ?? "",
        target.filePath,
      );
      if (fileRefKey(target) === fileRefKey(row.importer)) continue;
      let byKey = importerKeysByTarget.get(abs);
      if (!byKey) {
        byKey = new Map();
        importerKeysByTarget.set(abs, byKey);
      }
      byKey.set(fileRefKey(row.importer), row.importer);
      let byTargetKey = targetKeysByImporter.get(importerAbs);
      if (!byTargetKey) {
        byTargetKey = new Map();
        targetKeysByImporter.set(importerAbs, byTargetKey);
      }
      byTargetKey.set(fileRefKey(target), target);
    }
  }
  for (const [abs, byKey] of importerKeysByTarget) {
    index.importersByTargetAbs.set(abs, [...byKey.values()]);
  }
  for (const [abs, byKey] of targetKeysByImporter) {
    index.importTargetsByImporterAbs.set(abs, [...byKey.values()]);
  }
  return index;
}

function addExtless(
  map: Map<string, FileRef[]>,
  key: string,
  ref: FileRef,
): void {
  const existing = map.get(key);
  if (existing) {
    if (!existing.some((candidate) => fileRefKey(candidate) === fileRefKey(ref))) {
      existing.push(ref);
    }
  } else {
    map.set(key, [ref]);
  }
}

function packageOf(
  packages: readonly DeepenPackage[],
  packageDbPath: string,
): DeepenPackage | undefined {
  return packages.find((pkg) => pkg.packageDbPath === packageDbPath);
}

/**
 * Resolve one stored import source to the known files it can point at.
 * Strategies run most-specific first; the first that finds a file wins.
 */
function resolveImportSource(
  index: ImportIndex,
  packages: readonly DeepenPackage[],
  workspaceRoot: string,
  row: ImportRow,
): FileRef[] {
  const { source, importerPackage } = row;
  const candidates: string[] = [];
  const add = (abs: string): void => {
    candidates.push(path.resolve(abs));
  };

  if (source.startsWith("/")) {
    // In-package resolution against the importer's srcDir.
    add(path.join(importerPackage.srcDir, `.${source}`));
    // A `..` escape clamped at the srcDir root lands relative to the
    // packages' container directory (e.g. `/lib/src/Button`).
    add(path.join(path.dirname(importerPackage.srcDir), source));
    add(path.join(workspaceRoot, source));
    for (const pkg of packages) {
      if (pkg.packageDbPath !== importerPackage.packageDbPath) {
        add(path.join(pkg.srcDir, `.${source}`));
      }
    }
  } else if (source.startsWith(".")) {
    // An unresolved relative specifier (extraction left it verbatim).
    const importerAbs = storedToAbs(importerPackage.srcDir, row.importer.filePath);
    add(path.resolve(path.dirname(importerAbs), source));
  } else {
    // Bare specifier: resolve through a workspace package name, longest
    // matching name first (`@scope/pkg` before `@scope`).
    let best: { pkg: DeepenPackage; rest: string; name: string } | undefined;
    for (const pkg of packages) {
      const name = pkg.name;
      if (!name) continue;
      if (source === name) {
        if (!best || name.length > best.name.length) {
          best = { pkg, rest: "", name };
        }
      } else if (source.startsWith(`${name}/`)) {
        if (!best || name.length > best.name.length) {
          best = { pkg, rest: source.slice(name.length + 1), name };
        }
      }
    }
    if (best) {
      add(
        best.rest
          ? path.join(best.pkg.srcDir, best.rest)
          : best.pkg.srcDir,
      );
      const found = lookupCandidates(index, candidates);
      if (found.length === 0) index.unresolvedWorkspaceImports += 1;
      return found;
    }
    return [];
  }

  return lookupCandidates(index, candidates);
}

function lookupCandidates(
  index: ImportIndex,
  candidates: readonly string[],
): FileRef[] {
  for (const candidate of candidates) {
    const exact = index.targetByAbsPath.get(candidate);
    if (exact) return [exact];
    const extless = index.extlessTargetsByAbsPath.get(
      stripModuleExtension(candidate),
    );
    if (extless && extless.length > 0) return [...extless];
    const directory = index.extlessTargetsByAbsPath.get(candidate);
    if (directory && directory.length > 0) return [...directory];
  }
  return [];
}
