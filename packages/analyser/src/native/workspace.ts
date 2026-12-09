import {
  extractFileSignaturesBatch,
  type NativeFileSignature,
} from "../../scripts/native/index.ts";

type ExportTable = {
  /** Export name -> id for variables/types declared in this file. */
  ids: Record<string, string>;
  /** Deterministic placeholders for exports with no local declaration. */
  fallback: Record<string, string>;
  /** Leaf name of the `default` export (`null` when there is none). */
  defaultName: string | null;
  imports: Record<
    string,
    { source: string; importedName: string | null; type: string }
  >;
  stars: string[];
  importSources: string[];
  dynamicSources: string[];
};

export type NativeWorkspace = {
  importsByFile: Map<string, string[]>;
  exportsByFile: Map<string, Record<string, string>>;
  /** Raw specifier -> resolved path, for the payload batch. */
  importResolutionsByFile: Map<string, Record<string, string>>;
  /** Raw dynamic specifier -> resolved project path (absent when unresolved). */
  dynamicResolutionsByFile: Map<string, Record<string, string>>;
};

function exportTableFromSignature(signature: NativeFileSignature): ExportTable {
  const ids: Record<string, string> = {};
  const fallback: Record<string, string> = {};
  for (const exported of signature.exports) {
    // Only real declarations are local ids. A re-export is resolved through
    // its import first, exactly like `ComponentDB.resolveExportId`.
    if (exported.localId) ids[exported.name] = exported.localId;
    fallback[exported.name] = exported.fallbackId;
  }
  const imports: ExportTable["imports"] = {};
  for (const specifier of signature.imports) {
    imports[specifier.localName] = {
      source: specifier.source,
      importedName: specifier.importedName,
      type: specifier.type,
    };
  }
  return {
    ids,
    fallback,
    defaultName: signature.defaultName,
    imports,
    stars: signature.stars,
    importSources: signature.importSources,
    dynamicSources: signature.dynamicSources,
  };
}

/**
 * Resolve imported re-export/star barrels the way `ComponentDB.resolveExportId`
 * does, but from native export signatures so the result is available before a
 * source file is traversed.
 */
function resolveExportId(
  filePath: string,
  name: string,
  tables: Map<string, ExportTable>,
  resolveImport: (filePath: string, source: string) => string,
  visited: Set<string>,
): string | null {
  const key = `${filePath}\u0001${name}`;
  if (visited.has(key)) return null;
  visited.add(key);
  const table = tables.get(filePath);
  if (!table) return null;

  const local = table.ids[name];
  if (local) return local;

  const imported = table.imports[name];
  if (imported) {
    const targetPath = resolveImport(filePath, imported.source);
    const target = tables.get(targetPath);
    if (target) {
      const targetName =
        imported.type === "default" ? target.defaultName : imported.importedName;
      if (targetName) {
        const resolved = resolveExportId(
          targetPath,
          targetName,
          tables,
          resolveImport,
          visited,
        );
        if (resolved) return resolved;
        const direct = target.ids[targetName];
        if (direct) return direct;
      }
      if (imported.type === "default" && target.defaultName) {
        const direct = target.ids[target.defaultName];
        if (direct) return direct;
      }
      if (imported.importedName) {
        const direct = target.ids[imported.importedName];
        if (direct) return direct;
      }
    }
  }

  const own = table.ids[name] ?? table.fallback[name];
  if (own) return own;
  for (const source of table.stars) {
    const resolved = resolveExportId(
      resolveImport(filePath, source),
      name,
      tables,
      resolveImport,
      visited,
    );
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Build the per-file workspace import/export maps native extraction receives.
 *
 * The crate resolves imported component tags, hooks and prop types during
 * extraction; the JS analyser resolves them later from loaded files. These
 * maps give the crate the same information up front so its serialized render
 * and variable trees already carry the final ids.
 *
 * The signature pass is the crate's parallel batch entry: every file is parsed
 * exactly once here (only its export/import signature crosses the boundary),
 * then the extraction batch parses it once more with the maps applied. Reading
 * the sources and merging the tables stay in JS.
 */
export function buildNativeWorkspace(
  filePaths: string[],
  readFile: (filePath: string) => string,
  resolveImport: (filePath: string, source: string) => string,
  isDependency: (filePath: string, source: string) => boolean = () => false,
  threads?: number,
  resolveDynamicImport?: (
    filePath: string,
    source: string,
  ) => string | undefined,
): NativeWorkspace {
  const sources = filePaths.map((filePath) => ({
    path: filePath,
    source: readFile(filePath),
  }));
  const signatures = extractFileSignaturesBatch(sources, threads);
  const tables = new Map<string, ExportTable>();
  for (const entry of signatures) {
    const filePath = sources[entry.index]?.path;
    if (entry.error !== null || !entry.signature || filePath === undefined) {
      throw new Error(
        `[native-analyser] signature extraction failed for ${
          filePath ?? `<index ${entry.index}>`
        }: ${entry.error ?? "missing signature"}`,
      );
    }
    tables.set(filePath, exportTableFromSignature(entry.signature));
  }

  const importsByFile = new Map<string, string[]>();
  const exportsByFile = new Map<string, Record<string, string>>();
  const importResolutionsByFile = new Map<string, Record<string, string>>();
  const dynamicResolutionsByFile = new Map<string, Record<string, string>>();
  for (const [filePath, table] of tables) {
    const imports: string[] = [];
    const exports: Record<string, string> = {};
    for (const [localName, imported] of Object.entries(table.imports)) {
      const targetPath = resolveImport(filePath, imported.source);
      // Anything this package does not declare as a dependency is queued by
      // the JS analyser for resolution, even when it is a bare package name
      // (workspace peer dependencies often are). Native must treat those as
      // workspace imports with an unknown export so they become `unresolved:`
      // placeholders rather than external dependencies.
      if (isDependency(filePath, imported.source)) continue;
      imports.push(localName);
      const target = tables.get(targetPath);
      if (!target) continue;
      const targetName =
        imported.type === "default" ? target.defaultName : imported.importedName;
      if (!targetName) continue;
      const id = resolveExportId(
        targetPath,
        targetName,
        tables,
        resolveImport,
        new Set(),
      );
      if (id) exports[localName] = id;
    }
    importsByFile.set(filePath, imports);
    exportsByFile.set(filePath, exports);

    const importResolutions: Record<string, string> = {};
    for (const source of table.importSources) {
      importResolutions[source] = resolveImport(filePath, source);
    }
    importResolutionsByFile.set(filePath, importResolutions);

    const dynamicResolutions: Record<string, string> = {};
    if (resolveDynamicImport) {
      for (const source of table.dynamicSources) {
        const target = resolveDynamicImport(filePath, source);
        if (target !== undefined) dynamicResolutions[source] = target;
      }
    }
    dynamicResolutionsByFile.set(filePath, dynamicResolutions);
  }
  return {
    importsByFile,
    exportsByFile,
    importResolutionsByFile,
    dynamicResolutionsByFile,
  };
}
