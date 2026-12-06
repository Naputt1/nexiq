import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type {
  ComponentDBResolve,
  ComponentFile,
  ComponentFileVar,
  ComponentInfoRender,
  DataEdge,
  JsonData,
  TypeData,
  TypeDataDeclare,
  WorkspacePackageRow,
} from "@nexiq/shared";
import { discoverWorkspacePackages } from "./workspace.ts";
import { getFiles, getViteConfig } from "./analyzer/utils.ts";
import { PackageJson } from "./db/packageJson.ts";
import { SqliteDB } from "./db/sqlite.ts";
import { planWorkers } from "./memory.ts";
import { PackageMaster } from "./packageMaster.ts";
import { writeGraphJson } from "./stream-output.ts";
import type {
  AnalyzeProjectOptions,
  AnalyzeProjectResult,
  GraphOutputMode,
  PackageAnalysisSummary,
  PhaseCallback,
  ResolvedCrossPackageRelation,
  WorkspaceAnalysisHandoff,
  WorkspaceExternalImport,
  WorkspacePackageExport,
} from "./types.ts";
import { WorkspaceSqliteDB } from "./workspaceSqlite.ts";
import { resolvePath } from "./utils/path.ts";

/**
 * A package summary retained between the analysis phase and the streaming
 * merge. `graph.files` is dropped after the workspace DB consumed the summary
 * (persist mode): the per-package sqlite is then the source of truth, so
 * files are optional here while the rest of the graph shape is unchanged.
 */
type WorkspaceSummaryGraph = {
  src: string;
  edges: DataEdge[];
  files?: Record<string, ComponentFile> | undefined;
  resolve: ComponentDBResolve[];
};

type WorkspaceSummary = Omit<PackageAnalysisSummary, "dbPath" | "graph"> & {
  dbPath: string;
  graph: WorkspaceSummaryGraph;
};

function getWorkspaceRunId(rootDir: string) {
  return `workspace:${rootDir.replace(/[^a-zA-Z0-9_-]/g, "_")}:${Date.now()}`;
}

function withPhase<T>(
  onPhase: PhaseCallback | undefined,
  phase: string,
  fn: () => T,
): T {
  if (!onPhase) return fn();
  const start = performance.now();
  const result = fn();
  onPhase(phase, performance.now() - start);
  return result;
}

async function withPhaseAsync<T>(
  onPhase: PhaseCallback | undefined,
  phase: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!onPhase) return fn();
  const start = performance.now();
  const result = await fn();
  onPhase(phase, performance.now() - start);
  return result;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
) {
  const queue = [...items];
  const runners = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (!item) {
        return;
      }
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function getPackageDbPath(packageDbDir: string, packagePath: string) {
  const safe = packagePath.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(packageDbDir, `${safe}.sqlite`);
}

function getWorkspaceScopes(packageNames: string[]) {
  const scopes = new Set<string>();
  for (const packageName of packageNames) {
    if (packageName.startsWith("@")) {
      const [scope] = packageName.split("/");
      if (scope) {
        scopes.add(scope);
      }
    }
  }
  return scopes;
}

function getPackageNameFromModule(sourceModule: string) {
  if (sourceModule.startsWith("@")) {
    const parts = sourceModule.split("/");
    return parts.slice(0, 2).join("/");
  }
  return sourceModule.split("/")[0] || sourceModule;
}

function stripExtension(filePath: string) {
  return filePath.replace(/\.(tsx?|jsx?|mjs|cjs)$/, "");
}

function toRootRelativePath(
  workspaceRoot: string,
  packageDir: string,
  filePath: string,
) {
  const withoutLeadingSlash = filePath.replace(/^\//, "");
  const relative = path
    .relative(workspaceRoot, path.join(packageDir, withoutLeadingSlash))
    .replaceAll(path.sep, "/");
  return relative.startsWith("/") ? relative : `/${relative}`;
}

function createCrossPackageResolveTask(
  externalImport: WorkspaceExternalImport,
  message: string,
): ComponentDBResolve {
  return {
    type: "crossPackageImport",
    fileName: externalImport.filePath,
    source: externalImport.sourceModule,
    localName: externalImport.localName,
    importedName: externalImport.importedName,
    importType: externalImport.importType,
    importKind: externalImport.importKind,
    message,
  };
}

function getImportSymbolId(filePath: string, localName: string) {
  return `symbol:import:${filePath}:${localName}`;
}

function getCrossPackageErrorId(
  runId: string,
  externalImport: WorkspaceExternalImport,
) {
  return `${runId}:${externalImport.packageId}:${externalImport.filePath}:${externalImport.localName}:${externalImport.sourceModule}`;
}

function matchesEntryCandidate(filePath: string, entryCandidates: string[]) {
  const normalized = stripExtension(filePath.replace(/^\//, ""));
  return entryCandidates.some((candidate) => {
    const candidateNoExt = stripExtension(
      candidate.replace(/^\.\//, "").replace(/^\//, ""),
    );
    return (
      normalized === candidateNoExt || normalized.endsWith(`/${candidateNoExt}`)
    );
  });
}

function matchesSubpath(filePath: string, subpath?: string) {
  if (!subpath) {
    return true;
  }

  const normalizedFile = stripExtension(filePath.replace(/^\//, ""));
  const normalizedSubpath = stripExtension(subpath.replace(/^\//, ""));
  return (
    normalizedFile.endsWith(`/${normalizedSubpath}`) ||
    normalizedFile.endsWith(`/${normalizedSubpath}/index`) ||
    normalizedFile.endsWith(`/src/${normalizedSubpath}`) ||
    normalizedFile.endsWith(`/src/${normalizedSubpath}/index`)
  );
}

function resolveImportAgainstExports(
  externalImport: WorkspaceExternalImport,
  targetExports: WorkspacePackageExport[],
  entryCandidates: string[],
): {
  relation?: ResolvedCrossPackageRelation;
  error?: string;
} {
  const scopedExports = targetExports.filter((candidate) =>
    matchesSubpath(candidate.filePath, externalImport.sourceSubpath),
  );

  let candidates = scopedExports;
  if (externalImport.importType === "default") {
    candidates = candidates.filter((candidate) => candidate.isDefault);
  } else if (
    externalImport.importType === "named" ||
    externalImport.importType === "type"
  ) {
    const importedName =
      externalImport.importedName || externalImport.localName;
    candidates = candidates.filter(
      (candidate) => candidate.exportName === importedName,
    );
  } else {
    return {
      error: `Unsupported workspace import type ${externalImport.importType}`,
    };
  }

  if (candidates.length === 0) {
    return {
      error: `No matching export found for ${externalImport.sourceModule}`,
    };
  }

  if (candidates.length > 1) {
    const preferred = candidates.filter((candidate) =>
      matchesEntryCandidate(candidate.filePath, entryCandidates),
    );
    if (preferred.length === 1) {
      candidates = preferred;
    }
  }

  if (candidates.length > 1) {
    return {
      error: `Ambiguous export match for ${externalImport.sourceModule}`,
    };
  }

  const match = candidates[0]!;
  return {
    relation: {
      fromPackageId: externalImport.packageId,
      fromPackageName: externalImport.packageName,
      toPackageId: match.packageId,
      toPackageName: match.packageName,
      sourceFilePath: externalImport.filePath,
      targetFilePath: match.filePath,
      sourceLocalName: externalImport.localName,
      targetExportName: match.exportName,
      targetExportId: match.exportId,
      sourceImportId: getImportSymbolId(
        externalImport.filePath,
        externalImport.localName,
      ),
      relationKind: "import",
    },
  };
}

type StringReplacement = {
  from: string;
  to: string;
};

type CanonicalImportResolution = {
  canonicalFilePath: string;
  localName: string;
  sourceImportId: string;
  targetExportId: string;
};

type NamespaceBinding = {
  externalImport: WorkspaceExternalImport;
  targetPackageName: string;
};

type WorkspacePackageBinding = {
  packageId: string;
  handoff: WorkspaceAnalysisHandoff;
  srcDir: string;
  remapContext?: PackageGraphRemapContext;
};

type TypeRewriteContext = {
  resolvedImportTargets: Map<string, string>;
  namespaceBindings: Map<string, NamespaceBinding>;
  packageByName: Map<string, WorkspacePackageBinding>;
  workspaceScopes: Set<string>;
  sourceFilePath: string;
  sourcePackageId: string;
  sourcePackageName: string;
  onUnresolved: (
    sourceModule: string,
    exportName: string,
    message: string,
  ) => void;
};

function qualifyGraphId(packageId: string, id: string) {
  return `workspace:${packageId}:${id}`;
}

function sortReplacements(replacements: Iterable<StringReplacement>) {
  return Array.from(replacements).sort((a, b) => b.from.length - a.from.length);
}

function applyStringReplacements(
  value: string,
  replacements: StringReplacement[],
) {
  // This is only for tests and is very slow, so we should only include it in test
  if (process.env.MODE !== "test") {
    return value;
  }
  if (replacements.length === 0) {
    return value;
  }
  const map = new Map<string, string>();
  for (const r of replacements) {
    map.set(r.from, r.to);
  }

  // Create a regex that matches any of the 'from' strings, escaped for regex
  // Sort by length descending to match longest possible string first (standard for ID remapping)
  const sortedKeys = replacements
    .map((r) => r.from)
    .sort((a, b) => b.length - a.length);
  const pattern = sortedKeys
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const regex = new RegExp(`"(${pattern})"`, "g");

  return value.replace(regex, (match, p1) => {
    const to = map.get(p1);
    return to ? JSON.stringify(to) : match;
  });
}

function remapJsonValue<T>(value: T, replacements: StringReplacement[]): T {
  if (process.env.MODE !== "test" || replacements.length === 0) {
    return value;
  }
  return JSON.parse(
    applyStringReplacements(JSON.stringify(value), replacements),
  ) as T;
}

function collectFileLocalGraphIds(file: ComponentFile) {
  const ids = new Set<string>();

  ids.add(`scope:module:${file.path}`);
  for (const fileImport of Object.values(file.import)) {
    ids.add(`entity:import:${file.path}:${fileImport.localName}`);
    ids.add(`symbol:import:${file.path}:${fileImport.localName}`);
  }

  const walk = (value: unknown, parentKey?: string) => {
    if (!value) {
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, parentKey);
      }
      return;
    }

    if (typeof value !== "object") {
      return;
    }

    const record = value as Record<string, unknown>;
    if (typeof record.id === "string") {
      ids.add(record.id);
    }
    if (typeof record.instanceId === "string") {
      ids.add(record.instanceId);
    }
    if (typeof record.parentId === "string") {
      ids.add(record.parentId);
    }

    for (const [key, child] of Object.entries(record)) {
      if (
        child &&
        typeof child === "object" &&
        !Array.isArray(child) &&
        ["var", "children", "dependencies", "effects", "tsTypes"].includes(key)
      ) {
        for (const nestedKey of Object.keys(child as Record<string, unknown>)) {
          ids.add(nestedKey);
        }
      }
      walk(child, key);
    }
  };

  walk(file);
  return ids;
}

type PackageGraphRemapContext = {
  canonicalPathByFile: Map<string, string>;
  globalIdMap: Map<string, string>;
  fileReplacementsByPath: Map<string, StringReplacement[]>;
  ambiguousGlobalIds: Set<string>;
};

function createPackageGraphRemapContext(): PackageGraphRemapContext {
  return {
    canonicalPathByFile: new Map(),
    globalIdMap: new Map(),
    fileReplacementsByPath: new Map(),
    ambiguousGlobalIds: new Set(),
  };
}

/**
 * Folds one file into a package's remap context. Incremental so the workspace
 * merge can build the context while streaming files from sqlite one at a
 * time (each file read from sqlite exactly once per run).
 */
function addFileToPackageGraphRemapContext(
  workspaceRoot: string,
  packageDir: string,
  packageId: string,
  remapContext: PackageGraphRemapContext,
  file: ComponentFile,
) {
  const {
    canonicalPathByFile,
    globalIdMap,
    fileReplacementsByPath,
    ambiguousGlobalIds,
  } = remapContext;

  const addGlobalId = (oldId: string, newId: string) => {
    if (ambiguousGlobalIds.has(oldId)) {
      return;
    }
    const existing = globalIdMap.get(oldId);
    if (!existing) {
      globalIdMap.set(oldId, newId);
      return;
    }
    if (existing !== newId) {
      globalIdMap.delete(oldId);
      ambiguousGlobalIds.add(oldId);
    }
  };

  const isTest = process.env.MODE === "test";

  const canonicalPath = toRootRelativePath(
    workspaceRoot,
    packageDir,
    file.path,
  );
  canonicalPathByFile.set(file.path, canonicalPath);

  if (isTest) {
    const fileLocalIds = collectFileLocalGraphIds(file);
    const replacements = new Map<string, string>();
    replacements.set(file.path, canonicalPath);
    addGlobalId(file.path, canonicalPath);

    for (const oldId of fileLocalIds) {
      const qualifiedId = qualifyGraphId(packageId, oldId);
      replacements.set(oldId, qualifiedId);
      addGlobalId(oldId, qualifiedId);
    }

    fileReplacementsByPath.set(
      file.path,
      sortReplacements(
        Array.from(replacements.entries()).map(([from, to]) => ({
          from,
          to,
        })),
      ),
    );
  }
}

function buildPackageGraphRemapContext(
  workspaceRoot: string,
  packageDir: string,
  packageId: string,
  files: Iterable<ComponentFile>,
): PackageGraphRemapContext {
  const remapContext = createPackageGraphRemapContext();
  for (const file of files) {
    addFileToPackageGraphRemapContext(
      workspaceRoot,
      packageDir,
      packageId,
      remapContext,
      file,
    );
  }
  return remapContext;
}

function remapResolveTask(
  task: ComponentDBResolve,
  context: PackageGraphRemapContext,
): ComponentDBResolve {
  const fileReplacements =
    context.fileReplacementsByPath.get(task.fileName) || [];
  const globalReplacements = sortReplacements(
    Array.from(context.globalIdMap.entries()).map(([from, to]) => ({
      from,
      to,
    })),
  );
  return remapJsonValue(
    task,
    sortReplacements([...fileReplacements, ...globalReplacements]),
  );
}

function edgeKey(edge: DataEdge) {
  return `${edge.label}:${edge.from}:${edge.to}`;
}

function collectCrossPackageUsageEdges(
  file: ComponentFile,
  canonicalFilePath: string,
  resolvedImportTargets: Map<string, string>,
): DataEdge[] {
  const edges: DataEdge[] = [];
  const seen = new Set<string>();

  const pushEdge = (edge: DataEdge) => {
    const key = edgeKey(edge);
    if (!seen.has(key)) {
      seen.add(key);
      edges.push(edge);
    }
  };

  const getResolvedImportId = (name?: string) => {
    if (!name) {
      return undefined;
    }
    return resolvedImportTargets.get(`${canonicalFilePath}:${name}`);
  };

  const walkRenderChildren = (
    child: ComponentInfoRender | null,
    ownerId: string,
  ) => {
    if (!child) {
      return;
    }

    const targetExportId = child.isDependency
      ? getResolvedImportId(child.tag)
      : undefined;

    if (targetExportId) {
      pushEdge({
        from: targetExportId,
        to: ownerId,
        label: "render",
      });
    }

    for (const grandChild of Object.values(child.children)) {
      walkRenderChildren(grandChild, ownerId);
    }
  };

  const walkVariable = (variable: ComponentFileVar, ownerId?: string) => {
    const currentOwnerId =
      variable.kind === "component" || variable.kind === "hook"
        ? variable.id
        : ownerId;

    if ("hooks" in variable && Array.isArray(variable.hooks)) {
      for (const hookId of variable.hooks) {
        const targetExportId = getResolvedImportId(hookId);
        if (targetExportId) {
          pushEdge({
            from: variable.id,
            to: targetExportId,
            label: "hook",
          });
        }
      }
    }

    if (
      "return" in variable &&
      variable.return &&
      typeof variable.return !== "string"
    ) {
      const returnValue = variable.return;
      if (returnValue.type === "jsx" && currentOwnerId) {
        const targetExportId = getResolvedImportId(returnValue.srcId);

        if (targetExportId) {
          pushEdge({
            from: targetExportId,
            to: currentOwnerId,
            label: "render",
          });
        }
        walkRenderChildren(returnValue.render, currentOwnerId);
      }
    }

    if ("call" in variable && variable.call) {
      const targetExportId =
        getResolvedImportId(variable.call.resolvedId || variable.call.id) ||
        getResolvedImportId(variable.call.name);
      if (targetExportId) {
        pushEdge({
          from: variable.id,
          to: targetExportId,
          label: "hook",
        });
      }
    }

    for (const dependency of Object.values(variable.dependencies || {})) {
      const targetExportId = getResolvedImportId(dependency.id);
      if (targetExportId) {
        pushEdge({
          from: variable.id,
          to: targetExportId,
          label: "hook",
        });
      }
    }

    if (currentOwnerId) {
      if ("render" in variable && variable.render) {
        walkRenderChildren(variable.render, currentOwnerId);
      } else if ("children" in variable && variable.children) {
        for (const child of Object.values(variable.children)) {
          walkRenderChildren(child, currentOwnerId);
        }
      }
    }

    if ("var" in variable && variable.var) {
      for (const nested of Object.values(variable.var)) {
        walkVariable(nested, currentOwnerId);
      }
    }
  };

  for (const variable of Object.values(file.var)) {
    walkVariable(variable);
  }

  return edges;
}

function getSourceSubpath(sourceModule: string) {
  const packageName = getPackageNameFromModule(sourceModule);
  if (!sourceModule.startsWith(packageName)) {
    return undefined;
  }
  const subpath = sourceModule.slice(packageName.length).replace(/^\//, "");
  return subpath || undefined;
}

function resolveCanonicalWorkspaceExport(
  sourceModule: string,
  exportName: string,
  context: TypeRewriteContext,
): { exportId?: string; message?: string } {
  const targetPackageName = getPackageNameFromModule(sourceModule);
  const targetPackage = context.packageByName.get(targetPackageName);
  const isWorkspaceCandidate =
    targetPackage != null ||
    (targetPackageName.startsWith("@") &&
      context.workspaceScopes.has(targetPackageName.split("/")[0] || ""));

  if (!isWorkspaceCandidate) {
    return {};
  }

  if (!targetPackage) {
    return {
      message: `Failed to resolve workspace package import ${sourceModule}`,
    };
  }

  const resolution = resolveImportAgainstExports(
    {
      packageId: context.sourcePackageId,
      packageName: context.sourcePackageName,
      filePath: context.sourceFilePath,
      sourceModule,
      sourcePackageName: targetPackageName,
      sourceSubpath: getSourceSubpath(sourceModule),
      localName: exportName,
      importedName: exportName,
      importType: "type",
      importKind: "type",
    },
    targetPackage.handoff.exports,
    targetPackage.handoff.entryCandidates,
  );

  if (!resolution.relation) {
    return {
      message: resolution.error || `Failed to resolve import ${sourceModule}`,
    };
  }

  const canonicalTargetExportId =
    targetPackage.remapContext?.globalIdMap.get(
      resolution.relation.targetExportId,
    ) || resolution.relation.targetExportId;

  return {
    exportId: canonicalTargetExportId,
  };
}

function rewriteTypeDataRefTargets(
  typeData: TypeData | undefined,
  context: TypeRewriteContext,
) {
  if (!typeData) {
    return;
  }

  const rewriteRef = (ref: Extract<TypeData, { type: "ref" }>) => {
    if (
      ref.refType === "qualified" &&
      ref.unresolvedWorkspace &&
      ref.names.length === 2
    ) {
      const [namespaceId, exportName] = ref.names;
      if (!namespaceId || !exportName) {
        return;
      }

      const namespaceBinding = context.namespaceBindings.get(namespaceId);
      if (!namespaceBinding) {
        return;
      }

      const resolution = resolveCanonicalWorkspaceExport(
        namespaceBinding.externalImport.sourceModule,
        exportName,
        context,
      );
      if (!resolution.exportId) {
        if (resolution.message) {
          context.onUnresolved(
            namespaceBinding.externalImport.sourceModule,
            exportName,
            resolution.message,
          );
        }
        return;
      }

      const namedRef = ref as unknown as Record<string, unknown>;
      namedRef.refType = "named";
      namedRef.name = resolution.exportId;
      delete namedRef.names;
      namedRef.resolvedId = resolution.exportId;
      delete namedRef.unresolvedWorkspace;
      return;
    }

    const currentRef =
      ref.resolvedId || (ref.refType === "named" ? ref.name : ref.names[0]);
    if (!currentRef) {
      return;
    }

    const targetExportId = context.resolvedImportTargets.get(currentRef);
    if (!targetExportId) {
      return;
    }

    if (ref.refType === "named") {
      ref.name = targetExportId;
    } else if (ref.names.length > 0) {
      ref.names[0] = targetExportId;
    }
    ref.resolvedId = targetExportId;
    delete ref.unresolvedWorkspace;
  };

  const rewriteImport = (importType: Extract<TypeData, { type: "import" }>) => {
    if (!importType.qualifier) {
      return;
    }

    if (importType.unresolvedWorkspace || importType.name.startsWith("@")) {
      const resolution = resolveCanonicalWorkspaceExport(
        importType.name,
        importType.qualifier,
        context,
      );
      if (!resolution.exportId) {
        if (resolution.message) {
          context.onUnresolved(
            importType.name,
            importType.qualifier,
            resolution.message,
          );
        }
        return;
      }

      importType.name = resolution.exportId;
      importType.resolvedId = resolution.exportId;
      delete importType.unresolvedWorkspace;
    }
  };

  const rewriteLiteralType = (
    literal: Extract<TypeData, { type: "literal-type" }>["literal"],
  ) => {
    if (literal.type === "template") {
      for (const expression of literal.expression) {
        rewriteTypeDataRefTargets(expression, context);
      }
      return;
    }

    if (literal.type === "unary") {
      rewriteLiteralType(literal.argument);
    }
  };

  switch (typeData.type) {
    case "ref":
      rewriteRef(typeData);
      for (const param of typeData.params || []) {
        rewriteTypeDataRefTargets(param, context);
      }
      return;
    case "import":
      rewriteImport(typeData);
      return;
    case "union":
    case "intersection":
      for (const member of typeData.members) {
        rewriteTypeDataRefTargets(member, context);
      }
      return;
    case "array":
      rewriteTypeDataRefTargets(typeData.element, context);
      return;
    case "parenthesis":
      rewriteTypeDataRefTargets(typeData.members, context);
      return;
    case "type-literal":
      for (const member of typeData.members) {
        if (member.signatureType === "method") {
          for (const parameter of member.parameters) {
            rewriteTypeDataRefTargets(parameter.typeData, context);
          }
          for (const param of member.params) {
            rewriteTypeDataRefTargets(param.constraint, context);
            rewriteTypeDataRefTargets(param.default, context);
          }
          rewriteTypeDataRefTargets(member.return, context);
        } else if (member.signatureType === "index") {
          rewriteTypeDataRefTargets(member.parameter.type, context);
          rewriteTypeDataRefTargets(member.type, context);
        } else {
          rewriteTypeDataRefTargets(member.type, context);
        }
      }
      return;
    case "literal-type":
      rewriteLiteralType(typeData.literal);
      return;
    case "function":
      for (const parameter of typeData.parameters) {
        rewriteTypeDataRefTargets(parameter.typeData, context);
      }
      for (const param of typeData.params) {
        rewriteTypeDataRefTargets(param.constraint, context);
        rewriteTypeDataRefTargets(param.default, context);
      }
      rewriteTypeDataRefTargets(typeData.return, context);
      return;
    case "tuple":
      for (const element of typeData.elements) {
        rewriteTypeDataRefTargets(element.typeData, context);
      }
      return;
    case "index-access":
      rewriteTypeDataRefTargets(typeData.indexType, context);
      rewriteTypeDataRefTargets(typeData.objectType, context);
      return;
    case "query":
      if (typeData.expr.type === "ref") {
        rewriteRef(typeData.expr);
      } else if (typeData.expr.type === "import") {
        const originalName = typeData.expr.name;
        rewriteImport(typeData.expr);
        if (typeData.expr.resolvedId) {
          typeData.expr = {
            type: "ref",
            refType: "named",
            name: typeData.expr.resolvedId,
            resolvedId: typeData.expr.resolvedId,
          };
        } else {
          typeData.expr.name = originalName;
        }
      }
      return;
    case "object":
    case "symbol":
    case "this":
    case "intrinsic":
      return;
    case "type-operator":
      rewriteTypeDataRefTargets(typeData.typeAnnotation, context);
      return;
    case "constructor":
      for (const parameter of typeData.parameters) {
        rewriteTypeDataRefTargets(parameter.typeData, context);
      }
      for (const param of typeData.params) {
        rewriteTypeDataRefTargets(param.constraint, context);
        rewriteTypeDataRefTargets(param.default, context);
      }
      rewriteTypeDataRefTargets(typeData.return, context);
      return;
    case "type-predicate":
      rewriteTypeDataRefTargets(typeData.typeAnnotation, context);
      return;
    case "conditional-type":
      rewriteTypeDataRefTargets(typeData.checkType, context);
      rewriteTypeDataRefTargets(typeData.extendsType, context);
      rewriteTypeDataRefTargets(typeData.trueType, context);
      rewriteTypeDataRefTargets(typeData.falseType, context);
      return;
    case "infer-type":
      rewriteTypeDataRefTargets(typeData.constraint, context);
      return;
    case "mapped-type":
      rewriteTypeDataRefTargets(typeData.typeParameter.constraint, context);
      rewriteTypeDataRefTargets(typeData.typeParameter.default, context);
      rewriteTypeDataRefTargets(typeData.nameType, context);
      rewriteTypeDataRefTargets(typeData.typeAnnotation, context);
      return;
    default:
      return;
  }
}

function rewriteFileEntityData(
  file: ComponentFile,
  context: TypeRewriteContext,
) {
  // 1. Remap imports
  for (const imp of Object.values(file.import || {})) {
    const targetExportId = context.resolvedImportTargets.get(
      `${context.sourceFilePath}:${imp.localName}`,
    );
    if (targetExportId) {
      imp.resolvedId = targetExportId;
    }
  }

  // 2. Recursively remap hook calls in variables
  const walk = (v: ComponentFileVar) => {
    if (v.kind === "hook" && "call" in v && v.call) {
      const targetExportId = context.resolvedImportTargets.get(
        `${context.sourceFilePath}:${v.call.name}`,
      );
      if (targetExportId) {
        v.call.resolvedId = targetExportId;
      }
    }
    if ("var" in v && v.var) {
      for (const nested of Object.values(v.var)) {
        walk(nested);
      }
    }
  };

  for (const variable of Object.values(file.var || {})) {
    walk(variable);
  }
}

function rewriteFileTypeRefTargets(
  file: ComponentFile,
  context: TypeRewriteContext,
) {
  const rewriteTypeDeclare = (typeDeclare: TypeDataDeclare) => {
    if (typeDeclare.type === "interface") {
      if (typeDeclare.extends) {
        typeDeclare.extends = typeDeclare.extends.map(
          (value) => context.resolvedImportTargets.get(value) || value,
        );
      }
      if (typeDeclare.params) {
        for (const param of Object.values(typeDeclare.params)) {
          rewriteTypeDataRefTargets(param.constraint, context);
          rewriteTypeDataRefTargets(param.default, context);
        }
      }
      rewriteTypeDataRefTargets(
        { type: "type-literal", members: typeDeclare.body },
        context,
      );
      return;
    }

    if (typeDeclare.params) {
      for (const param of typeDeclare.params) {
        rewriteTypeDataRefTargets(param.constraint, context);
        rewriteTypeDataRefTargets(param.default, context);
      }
    }
    rewriteTypeDataRefTargets(typeDeclare.body, context);
  };

  const walkVariable = (variable: ComponentFileVar) => {
    if ("propType" in variable && variable.propType) {
      rewriteTypeDataRefTargets(variable.propType, context);
    }

    if ("var" in variable && variable.var) {
      for (const nested of Object.values(variable.var)) {
        walkVariable(nested);
      }
    }
  };

  for (const typeDeclare of Object.values(file.tsTypes || {})) {
    rewriteTypeDeclare(typeDeclare);
  }

  for (const variable of Object.values(file.var || {})) {
    walkVariable(variable);
  }
}

export interface CentralMasterOptions extends AnalyzeProjectOptions {
  srcDir: string;
  cacheData?: JsonData;
}

export class CentralMaster {
  private readonly srcDir: string;
  private readonly options: CentralMasterOptions;
  private readonly onPhase: PhaseCallback | undefined;

  constructor(options: CentralMasterOptions) {
    this.srcDir = options.srcDir;
    this.options = options;
    this.onPhase = options.onPhase;
  }

  /**
   * Reads the workspace graph cache for the single-package fallback. Mirrors
   * the semantics of the single-package path in lib.ts: missing file is
   * silently skipped, malformed JSON warns and continues without a cache.
   */
  private loadFallbackCacheData(): JsonData | undefined {
    const cacheFile = this.options.cacheFile;
    if (!cacheFile || !fs.existsSync(cacheFile)) {
      return undefined;
    }
    try {
      return JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
    } catch (e) {
      console.warn("Failed to load cache", e);
      return undefined;
    }
  }

  public async analyzeWorkspace(): Promise<AnalyzeProjectResult> {
    const rootDir = resolvePath(this.srcDir).replace(/[/\\]$/, "");
    const discoveredPackages = (
      await withPhaseAsync(this.onPhase, "discoverPackages", async () =>
        discoverWorkspacePackages(rootDir),
      )
    ).sort((a, b) => (a.path || "").localeCompare(b.path || ""));

    const normalize = (p: string) => {
      if (!p) {
        console.warn("normalize called with undefined/empty path");
        return "";
      }
      try {
        // Use realpath if possible to resolve symlinks
        return fs.realpathSync(resolvePath(rootDir, p)).replace(/[/\\]$/, "");
      } catch {
        return resolvePath(rootDir, p).replace(/[/\\]$/, "");
      }
    };

    const analysisPaths = this.options.analysisPaths?.map(normalize);
    const normalizedRoot = normalize(rootDir);

    const packages = analysisPaths
      ? discoveredPackages.filter((p) => {
          const normalizedP = normalize(p.path);
          // Always include the root package
          if (normalizedP === normalizedRoot) return true;
          // Case-insensitive check for macOS/Windows
          return analysisPaths!.some(
            (ap) => ap.toLowerCase() === normalizedP.toLowerCase(),
          );
        })
      : discoveredPackages;

    if (packages.length === 0) {
      console.warn(
        `No workspace packages matching [${
          this.options.analysisPaths?.join(", ") || ""
        }] found in ${rootDir}. ` +
          `Discovered: [${discoveredPackages
            .map((p) => p.path)
            .join(", ")}]. ` +
          `Falling back to single package analysis.`,
      );
      const packageJson = new PackageJson(rootDir);
      const sqlite =
        this.options.sqlitePath && this.options.persist !== false
          ? new SqliteDB(this.options.sqlitePath)
          : undefined;
      try {
        const master = new PackageMaster({
          srcDir: rootDir,
          viteConfigPath: getViteConfig(rootDir),
          files: getFiles(rootDir, this.options.ignorePatterns || []),
          packageJson,
          // The fallback runs a real single-package analysis, so it needs the
          // workspace graph cache. lib.ts deliberately skips reading it in
          // monorepo mode (workspace packages use per-package SQLite caching),
          // so load it lazily here, only when this fallback actually runs.
          cacheData: this.loadFallbackCacheData(),
          sqlite,
          threads: this.options.fileWorkerThreads,
          onPhase: this.onPhase,
          graphOutput: this.options.graphOutput,
          outFile: this.options.outFile,
          pretty: this.options.pretty,
        });
        const summary = await master.analyzePackage();
        return summary.graph;
      } finally {
        sqlite?.close();
      }
    }

    const packageDbDir =
      this.options.packageDbDir || path.join(rootDir, ".nexiq", "packages");
    const centralDbPath =
      this.options.sqlitePath ||
      this.options.centralSqlitePath ||
      path.join(rootDir, ".nexiq", "workspace.sqlite");

    const persist = this.options.persist !== false;
    const workspaceDb = persist
      ? withPhase(
          this.onPhase,
          "workspaceDbOpen",
          () => new WorkspaceSqliteDB(centralDbPath),
        )
      : null;
    const runId = getWorkspaceRunId(rootDir);
    const summaries: WorkspaceSummary[] = [];
    const packageDirById = new Map<string, string>();
    const packageByName = new Map<
      string,
      {
        packageId: string;
        handoff: WorkspaceAnalysisHandoff;
        srcDir: string;
        remapContext?: PackageGraphRemapContext;
        /** Test mode: the package's files read once from sqlite, held until the merge pass consumes them. */
        parsedFiles?: ComponentFile[] | undefined;
        /** File paths of the package (from its per-package db, or the in-memory graph). */
        filePaths?: string[] | undefined;
        /** True when graph.files were dropped after persist and the merge pass rehydrates from sqlite. */
        rehydrated: boolean;
      }
    >();
    const workspaceScopes = getWorkspaceScopes(packages.map((pkg) => pkg.name));
    const { packageConcurrency, fileWorkerThreads } = planWorkers(
      packages.length,
      {
        packageConcurrency: this.options.packageConcurrency,
        fileWorkerThreads: this.options.fileWorkerThreads,
      },
    );

    // Build list of sub-package directories to exclude from root scanning
    const subPackageDirs = packages
      .filter((pkg) => pkg.path !== rootDir)
      .map((pkg) => path.relative(rootDir, pkg.path) + "/**");

    // Output mode. "memory" accumulates the full merged files Record and
    // returns it (the pre-graphOutput contract). "file" streams the merged
    // JSON document straight to disk from the fused pass; "sqlite" runs the
    // same pass but only feeds the workspace DB rows written incrementally
    // during it — the merged files Record is never materialized in either.
    const graphOutput: GraphOutputMode =
      this.options.graphOutput === "file" ||
      this.options.graphOutput === "sqlite"
        ? this.options.graphOutput
        : "memory";

    withPhase(this.onPhase, "workspaceRunBegin", () => {
      workspaceDb?.beginWorkspaceRun({
        id: runId,
        root_dir: rootDir,
        status: "running",
        started_at: new Date().toISOString(),
      });
    });

    try {
      await withPhaseAsync(this.onPhase, "packages", async () => {
        await runWithConcurrency(packages, packageConcurrency, async (pkg) => {
          const packageJson = new PackageJson(pkg.path);
          const dbPath = getPackageDbPath(packageDbDir, pkg.path);
          const sqlite = persist
            ? withPhase(
                this.onPhase,
                "packageDbOpen",
                () => new SqliteDB(dbPath),
              )
            : undefined;
          try {
            const extraIgnores = pkg.path === rootDir ? subPackageDirs : [];
            const files = withPhase(this.onPhase, "getFiles", () =>
              getFiles(pkg.path, [
                ...(this.options.ignorePatterns || []),
                ...extraIgnores,
              ]),
            );
            const master = new PackageMaster({
              srcDir: pkg.path,
              viteConfigPath: getViteConfig(pkg.path),
              files,
              packageJson,
              cacheData: undefined,
              sqlite,
              threads: fileWorkerThreads,
              onPhase: this.onPhase,
              // Per-package masters only skip the files Record here; the
              // merged document is streamed once, after the workspace fuse
              // pass, so no package may write the output document.
              graphOutput: this.options.graphOutput,
              pretty: this.options.pretty,
            });
            const summary = await master.analyzePackage();
            summaries.push({
              ...summary,
              dbPath,
            });
            packageDirById.set(summary.packageId, pkg.path);
            const binding = {
              packageId: summary.packageId,
              handoff: summary.workspaceHandoff,
              srcDir: pkg.path,
              rehydrated: false,
            };
            packageByName.set(summary.packageName, binding);

            // Consume the summary for the workspace DB right here, inside the
            // concurrency callback: every statement below is synchronous, so
            // concurrent callbacks cannot interleave inside the transaction.
            // This lets the serialized file graph be dropped immediately after
            // persist instead of holding all packages' graphs until a
            // sequential workspaceDb phase ran (the previous order).
            //
            // One transaction per package: the whole workspace writes ~27k
            // rows, and an implicit transaction per insert commits to the WAL
            // each time. Batching them keeps the row order identical (the
            // callback is synchronous) and cut this phase from ~0.55s to
            // ~0.14s on the 3,931-file fixture.
            const persistWorkspaceSummary = () => {
              const workspacePackage: WorkspacePackageRow = {
                package_id: summary.packageId,
                name: summary.packageName,
                path: pkg.path,
                db_path: dbPath,
                version: null,
              };
              if (pkg.version) {
                workspacePackage.version = pkg.version;
              }

              if (workspaceDb) {
                workspaceDb.upsertWorkspacePackage(workspacePackage);
                workspaceDb.clearPackageDependencies(summary.packageId);
                for (const dep of summary.workspaceHandoff.dependencies) {
                  workspaceDb.insertPackageDependency({
                    package_id: summary.packageId,
                    dependency_name: dep.name,
                    dependency_version: dep.version,
                    is_dev: dep.isDev,
                  });
                }
              }

              workspaceDb?.insertPackageRunSummary({
                id: `${runId}:${summary.packageId}`,
                workspace_run_id: runId,
                package_id: summary.packageId,
                analysis_run_id: summary.runId,
                status:
                  summary.filesFailed > 0 || summary.resolveErrors > 0
                    ? "completed_with_errors"
                    : "completed",
                files_total: summary.filesTotal,
                files_succeeded: summary.filesSucceeded,
                files_failed: summary.filesFailed,
                resolve_errors: summary.resolveErrors,
              });

              for (const pkgExport of summary.workspaceHandoff.exports) {
                workspaceDb?.insertPackageExport({
                  id: `${runId}:${pkgExport.packageId}:${pkgExport.filePath}:${pkgExport.exportName}:${pkgExport.exportType}`,
                  run_id: runId,
                  package_id: pkgExport.packageId,
                  package_name: pkgExport.packageName,
                  file_path: pkgExport.filePath,
                  export_name: pkgExport.exportName,
                  export_type: pkgExport.exportType,
                  export_kind: pkgExport.exportKind,
                  export_id: pkgExport.exportId,
                  is_default: pkgExport.isDefault,
                });
              }

              for (const externalImport of summary.workspaceHandoff.externalImports) {
                workspaceDb?.insertDeferredExternalImport({
                  id: `${runId}:${externalImport.packageId}:${externalImport.filePath}:${externalImport.localName}:${externalImport.sourceModule}`,
                  run_id: runId,
                  package_id: externalImport.packageId,
                  package_name: externalImport.packageName,
                  file_path: externalImport.filePath,
                  source_module: externalImport.sourceModule,
                  source_package_name: externalImport.sourcePackageName,
                  source_subpath: externalImport.sourceSubpath,
                  local_name: externalImport.localName,
                  imported_name: externalImport.importedName,
                  import_type: externalImport.importType,
                  import_kind: externalImport.importKind,
                });
              }
            };
            withPhase(this.onPhase, "workspaceDb", () => {
              if (!workspaceDb) {
                return;
              }
              // A failed statement aborts (and rolls back) the whole batch.
              workspaceDb.transaction(persistWorkspaceSummary);
            });

            // Drop-as-consumed: the per-package sqlite (schema v9 file_blobs)
            // is now the source of truth for this package's files, so the
            // serialized copy is fully reconstructible and must not be
            // retained. With persist=false the graph copy IS the truth and
            // stays.
            //
            // Memory output keeps the copy too: the merged files Record must
            // hold every package's files at return anyway, so re-reading and
            // re-parsing them from sqlite only to merge them costs the whole
            // tail (measured 0.8-2.3s on the large fixture) without lowering
            // peak RSS — it was in fact higher (1.27GB vs 1.10GB).
            if (persist && summary.graph.files && graphOutput !== "memory") {
              (summary.graph as WorkspaceSummary["graph"]).files = undefined;
              binding.rehydrated = true;
            }
          } finally {
            sqlite?.close();
          }
        });
      });

      // Package-local edges and resolve tasks: pushed in summaries order so
      // the merged arrays keep the same relative order as the pre-restructure
      // mergePackageGraphs (package-local content first, then cross-package
      // import edges/errors from the deferred-import pass, then per-file
      // type errors and usage edges from the streaming merge).
      const merged: JsonData = {
        src: this.srcDir,
        files: {},
        edges: [],
        resolve: [],
      };
      const isTest = process.env.MODE === "test";

      // Output mode (resolved before the packages phase, see above).
      const outFile = this.options.outFile;
      let mergedFileCount = 0;

      withPhase(this.onPhase, "merge", () => {
        for (const summary of summaries) {
          const pkg = packageByName.get(summary.packageName);
          const remapContext = pkg?.remapContext;
          if (isTest && remapContext) {
            merged.edges.push(
              ...summary.graph.edges.map((edge) => ({
                ...edge,
                from: remapContext.globalIdMap.get(edge.from) || edge.from,
                to: remapContext.globalIdMap.get(edge.to) || edge.to,
              })),
            );
            merged.resolve.push(
              ...summary.graph.resolve.map((task) =>
                remapResolveTask(task, remapContext),
              ),
            );
          } else {
            merged.edges.push(...summary.graph.edges);
            merged.resolve.push(...summary.graph.resolve);
          }
        }
      });

      // Remap contexts + merge stream sources, built from the packages'
      // per-package sqlite (the source of truth after persist) instead of the
      // dropped serialized copies. Production only needs canonical paths, so
      // it reads the cheap path column and streams the lossless file blobs
      // one at a time in the merge pass. Test mode needs each package's full
      // local-id inventory before remapping any of its files, so it parses
      // the package's blobs once here and holds exactly that one package's
      // file set (plan design rule 3) until the merge pass consumes it.
      //
      // Memory output keeps the graph copies, so it only needs the path column
      // here — both for canonical paths and to iterate the retained files in
      // the same order the blob stream would (the merged document's key order
      // is part of the output contract).
      withPhase(this.onPhase, "remap", () => {
        for (const summary of summaries) {
          const pkg = packageByName.get(summary.packageName);
          const packageDir =
            packageDirById.get(summary.packageId) || summary.srcDir;
          if (!pkg) {
            continue;
          }

          const canReadPersisted =
            persist && Boolean(summary.dbPath) && fs.existsSync(summary.dbPath);
          if (canReadPersisted && summary.dbPath) {
            const readDb = withPhase(
              this.onPhase,
              "packageDbReadOpen",
              () => new SqliteDB(summary.dbPath!, { readonly: true }),
            );
            const filePaths = readDb.getPackageFilePaths();
            const remapContext = createPackageGraphRemapContext();
            pkg.remapContext = remapContext;
            if (isTest) {
              const parsedFiles: ComponentFile[] = [];
              for (const filePath of filePaths) {
                const file = readDb.loadFileResults(filePath);
                if (!file) {
                  console.warn(
                    `Missing persisted result for ${filePath} in ${summary.dbPath}; skipping`,
                  );
                  continue;
                }
                parsedFiles.push(file);
                addFileToPackageGraphRemapContext(
                  rootDir,
                  packageDir,
                  summary.packageId,
                  remapContext,
                  file,
                );
              }
              pkg.parsedFiles = parsedFiles;
              readDb.close();
            } else {
              for (const filePath of filePaths) {
                remapContext.canonicalPathByFile.set(
                  filePath,
                  toRootRelativePath(rootDir, packageDir, filePath),
                );
              }
              // Path-only context: the handle is closed here and, when the
              // files were dropped, the blob stream below opens a fresh
              // read-only one, so at most one package read handle (and its
              // page cache) is alive at a time.
              pkg.filePaths = filePaths;
              readDb.close();
            }
          } else {
            // In-memory fallback (persist=false): the graph copy is the only
            // source of truth.
            pkg.remapContext = buildPackageGraphRemapContext(
              rootDir,
              packageDir,
              summary.packageId,
              Object.values(summary.graph.files ?? {}),
            );
          }
        }
      });
      const crossPackageResolveStart = performance.now();
      const crossPackageErrorsByPackage = new Map<string, number>();
      const canonicalImportResolutions = new Map<string, string>();
      const namespaceBindings = new Map<string, NamespaceBinding>();
      let totalCrossPackageErrors = 0;
      const totalPackageErrors = summaries.reduce(
        (count, summary) => count + summary.filesFailed + summary.resolveErrors,
        0,
      );

      for (const summary of summaries) {
        for (const externalImport of summary.workspaceHandoff.externalImports) {
          const targetPackageName = getPackageNameFromModule(
            externalImport.sourceModule,
          );
          const targetPackage = packageByName.get(targetPackageName);
          const sourceRemapContext = packageByName.get(
            summary.packageName,
          )?.remapContext;
          const isWorkspaceCandidate =
            targetPackage != null ||
            (targetPackageName.startsWith("@") &&
              workspaceScopes.has(targetPackageName.split("/")[0] || ""));
          if (!isWorkspaceCandidate) {
            continue;
          }
          if (externalImport.importType === "namespace") {
            const canonicalSourceImportId =
              sourceRemapContext?.globalIdMap.get(
                getImportSymbolId(
                  externalImport.filePath,
                  externalImport.localName,
                ),
              ) ||
              getImportSymbolId(
                externalImport.filePath,
                externalImport.localName,
              );
            namespaceBindings.set(canonicalSourceImportId, {
              externalImport,
              targetPackageName,
            });
            continue;
          }
          if (!targetPackage) {
            const message = `Failed to resolve workspace package import ${externalImport.sourceModule}`;
            workspaceDb?.insertCrossPackageResolveError({
              id: getCrossPackageErrorId(runId, externalImport),
              run_id: runId,
              from_package_id: summary.packageId,
              file_path: externalImport.filePath,
              source_name: externalImport.localName,
              source_module: externalImport.sourceModule,
              relation_kind: "import",
              message,
            });
            merged.resolve.push(
              sourceRemapContext
                ? remapResolveTask(
                    createCrossPackageResolveTask(externalImport, message),
                    sourceRemapContext,
                  )
                : createCrossPackageResolveTask(externalImport, message),
            );
            crossPackageErrorsByPackage.set(
              summary.packageId,
              (crossPackageErrorsByPackage.get(summary.packageId) || 0) + 1,
            );
            totalCrossPackageErrors++;
            continue;
          }

          const resolution = resolveImportAgainstExports(
            externalImport,
            targetPackage.handoff.exports,
            targetPackage.handoff.entryCandidates,
          );

          if (!resolution.relation) {
            const message =
              resolution.error ||
              `Failed to resolve import ${externalImport.sourceModule}`;
            workspaceDb?.insertCrossPackageResolveError({
              id: getCrossPackageErrorId(runId, externalImport),
              run_id: runId,
              from_package_id: summary.packageId,
              file_path: externalImport.filePath,
              source_name: externalImport.localName,
              source_module: externalImport.sourceModule,
              relation_kind: "import",
              message,
            });
            merged.resolve.push(
              sourceRemapContext
                ? remapResolveTask(
                    createCrossPackageResolveTask(externalImport, message),
                    sourceRemapContext,
                  )
                : createCrossPackageResolveTask(externalImport, message),
            );
            crossPackageErrorsByPackage.set(
              summary.packageId,
              (crossPackageErrorsByPackage.get(summary.packageId) || 0) + 1,
            );
            totalCrossPackageErrors++;
            continue;
          }

          const relation = resolution.relation;
          workspaceDb?.insertPackageRelation({
            from_package_id: relation.fromPackageId,
            to_package_id: relation.toPackageId,
            relation_kind: relation.relationKind,
            source_file_path: relation.sourceFilePath,
            target_file_path: relation.targetFilePath,
            source_symbol: relation.sourceLocalName,
            target_symbol: relation.targetExportName,
            run_id: runId,
          });

          const targetRemapContext =
            packageByName.get(targetPackageName)?.remapContext;
          const canonicalSourceImportId =
            sourceRemapContext?.globalIdMap.get(relation.sourceImportId) ||
            relation.sourceImportId;
          const canonicalTargetExportId =
            targetRemapContext?.globalIdMap.get(relation.targetExportId) ||
            relation.targetExportId;
          const canonicalSourceFilePath =
            sourceRemapContext?.canonicalPathByFile.get(
              relation.sourceFilePath,
            ) || relation.sourceFilePath;
          const importResolution: CanonicalImportResolution = {
            canonicalFilePath: canonicalSourceFilePath,
            localName: relation.sourceLocalName,
            sourceImportId: canonicalSourceImportId,
            targetExportId: canonicalTargetExportId,
          };
          canonicalImportResolutions.set(
            `${importResolution.canonicalFilePath}:${importResolution.localName}`,
            importResolution.targetExportId,
          );
          canonicalImportResolutions.set(
            importResolution.sourceImportId,
            importResolution.targetExportId,
          );
          merged.edges.push({
            from: canonicalTargetExportId,
            to: canonicalSourceImportId,
            label: "import",
          });
        }
      }

      const existingEdgeKeys = new Set(
        merged.edges.map((edge) => edgeKey(edge)),
      );

      // Fused streaming merge + cross-package resolve: one pass per package.
      // Each file is read from its per-package sqlite exactly once (plan rule
      // 1), remapped (test mode), rewritten against the complete
      // canonicalImportResolutions built by the deferred-import pass above,
      // harvested for cross-package usage edges, appended to the output, and
      // dropped. After this pass at most one package's file set was ever held
      // (test mode) or, in production, one file at a time.
      const streamPackageFiles = function* (
        summary: WorkspaceSummary,
        pkg: NonNullable<ReturnType<typeof packageByName.get>>,
        onPhase: PhaseCallback | undefined,
      ): Generator<{ path: string; file: ComponentFile }> {
        const remapContext = pkg.remapContext;
        if (!remapContext) {
          return;
        }
        const owner = {
          packageId: summary.packageId,
          packageName: summary.packageName,
        };

        const processFile = (
          file: ComponentFile,
        ): { path: string; file: ComponentFile } => {
          const mergedKey =
            remapContext.canonicalPathByFile.get(file.path) || file.path;
          let mergedFile = file;
          if (isTest) {
            const globalReplacements = sortReplacements(
              Array.from(remapContext.globalIdMap.entries()).map(
                ([from, to]) => ({
                  from,
                  to,
                }),
              ),
            );
            const fileReplacements =
              remapContext.fileReplacementsByPath.get(file.path) || [];
            mergedFile = remapJsonValue(file, [
              ...fileReplacements,
              ...globalReplacements,
            ]);
          }

          const seenTypeErrors = new Set<string>();
          rewriteFileEntityData(mergedFile, {
            resolvedImportTargets: canonicalImportResolutions,
            namespaceBindings,
            packageByName,
            workspaceScopes,
            sourceFilePath: mergedFile.path,
            sourcePackageId: owner.packageId,
            sourcePackageName: owner.packageName,
            onUnresolved: () => {},
          });

          rewriteFileTypeRefTargets(mergedFile, {
            resolvedImportTargets: canonicalImportResolutions,
            namespaceBindings,
            packageByName,
            workspaceScopes,
            sourceFilePath: mergedFile.path,
            sourcePackageId: owner.packageId,
            sourcePackageName: owner.packageName,
            onUnresolved: (sourceModule, exportName, message) => {
              const errorKey = `${mergedFile.path}:${sourceModule}:${exportName}`;
              if (seenTypeErrors.has(errorKey)) {
                return;
              }
              seenTypeErrors.add(errorKey);

              workspaceDb?.insertCrossPackageResolveError({
                id: `${runId}:${owner.packageId}:${mergedFile.path}:${exportName}:${sourceModule}:type`,
                run_id: runId,
                from_package_id: owner.packageId,
                file_path: mergedFile.path,
                source_name: exportName,
                source_module: sourceModule,
                relation_kind: "import",
                message,
              });
              merged.resolve.push({
                type: "crossPackageImport",
                fileName: mergedFile.path,
                source: sourceModule,
                localName: exportName,
                importedName: exportName,
                importType: "type",
                importKind: "type",
                message,
              });
              crossPackageErrorsByPackage.set(
                owner.packageId,
                (crossPackageErrorsByPackage.get(owner.packageId) || 0) + 1,
              );
              totalCrossPackageErrors++;
            },
          });

          // Usage edges: collected from the same post-rewrite, post-remap
          // file object. Equivalent to the previous second pass over the
          // pre-rewrite files: the collector resolves names through
          // canonicalImportResolutions, whose keys never collide with the
          // fields the rewrite mutates (import/hook resolvedId targets).
          for (const edge of collectCrossPackageUsageEdges(
            mergedFile,
            mergedKey,
            canonicalImportResolutions,
          )) {
            const canonicalEdge = {
              ...edge,
              from: remapContext.globalIdMap.get(edge.from) || edge.from,
              to: remapContext.globalIdMap.get(edge.to) || edge.to,
            };

            const key = edgeKey(canonicalEdge);
            if (!existingEdgeKeys.has(key)) {
              existingEdgeKeys.add(key);
              merged.edges.push(canonicalEdge);
            }
          }

          return { path: mergedKey, file: mergedFile };
        };

        if (pkg.parsedFiles) {
          // Test mode: files were parsed from the package's blobs exactly
          // once while building the remap context; consume and release them.
          for (const file of pkg.parsedFiles) {
            yield processFile(file);
          }
          pkg.parsedFiles = undefined;
          return;
        }

        if (pkg.rehydrated && summary.dbPath && pkg.filePaths) {
          // Production: stream the package's lossless blobs one at a time
          // through a short-lived read-only handle.
          const readDb = withPhase(
            onPhase,
            "packageDbReadOpen",
            () => new SqliteDB(summary.dbPath!, { readonly: true }),
          );
          try {
            for (const filePath of pkg.filePaths) {
              let file: ComponentFile | undefined;
              try {
                file = readDb.loadFileResults(filePath);
              } catch (err: unknown) {
                console.warn(
                  `Failed to rehydrate ${filePath} from ${summary.dbPath}:`,
                  err,
                );
              }
              if (!file) {
                console.warn(
                  `Missing persisted result for ${filePath} in ${summary.dbPath}; skipping`,
                );
                continue;
              }
              yield processFile(file);
            }
          } finally {
            readDb.close();
          }
          return;
        }

        // In-memory fallback (persist=false, or memory output whose graph
        // copies were retained). When the per-package DB gave us the persisted
        // path order, follow it so the merged document keeps the exact key
        // order the blob stream (file/sqlite modes) produces.
        const retainedFiles = summary.graph.files ?? {};
        if (pkg.filePaths) {
          for (const filePath of pkg.filePaths) {
            const file = retainedFiles[filePath];
            if (file) {
              yield processFile(file);
            }
          }
          return;
        }
        for (const file of Object.values(retainedFiles)) {
          yield processFile(file);
        }
      };

      const workspaceOnPhase = this.onPhase;
      const mergedFileEntries = function* (): Generator<{
        path: string;
        file: ComponentFile;
      }> {
        for (const summary of summaries) {
          const pkg = packageByName.get(summary.packageName);
          if (pkg) {
            yield* streamPackageFiles(summary, pkg, workspaceOnPhase);
          }
        }
      };

      if (graphOutput === "memory") {
        for (const entry of mergedFileEntries()) {
          merged.files[entry.path] = entry.file;
        }
      } else if (graphOutput === "file" && outFile !== undefined) {
        // Stream the merged document straight to disk: the generator is
        // pulled one file at a time by the writer, so no files Record is
        // ever built. edges/resolve are serialized after the files pass
        // completes, so cross-package edges pushed mid-iteration are
        // included.
        mergedFileCount = writeGraphJson(
          outFile,
          {
            src: this.srcDir,
            files: mergedFileEntries(),
            edges: merged.edges,
            resolve: merged.resolve,
          },
          { pretty: this.options.pretty === true },
        );
      } else {
        for (const _entry of mergedFileEntries()) {
          mergedFileCount++;
        }
      }

      withPhase(this.onPhase, "workspaceSummaryStatus", () => {
        for (const summary of summaries) {
          const summaryId = `${runId}:${summary.packageId}`;
          const hasErrors =
            summary.filesFailed > 0 ||
            summary.resolveErrors > 0 ||
            (crossPackageErrorsByPackage.get(summary.packageId) || 0) > 0;
          workspaceDb?.updatePackageRunSummaryStatus(
            summaryId,
            hasErrors ? "completed_with_errors" : "completed",
          );
        }
      });

      withPhase(this.onPhase, "workspaceRunFinish", () => {
        workspaceDb?.finishWorkspaceRun(
          runId,
          totalCrossPackageErrors > 0 || totalPackageErrors > 0
            ? "completed_with_errors"
            : "completed",
        );
      });
      this.onPhase?.(
        "crossPackageResolve",
        performance.now() - crossPackageResolveStart,
      );
      if (graphOutput === "memory") {
        return merged;
      }
      // file/sqlite mode: the merged files were never materialized — they
      // were streamed to the output document (file) or consumed into the
      // workspace DB rows (sqlite). Document the non-materialized shape.
      const result: AnalyzeProjectResult = {
        src: this.srcDir,
        files: {},
        edges: merged.edges,
        resolve: merged.resolve,
        filesOnDisk: mergedFileCount,
      };
      if (graphOutput === "file" && outFile !== undefined) {
        result.outFile = outFile;
      }
      return result;
    } catch (err: unknown) {
      workspaceDb?.finishWorkspaceRun(runId, "failed");
      throw err;
    } finally {
      workspaceDb?.close();
    }
  }
}
