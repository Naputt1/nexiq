import * as fs from "node:fs";
import * as path from "node:path";
import type { StoreContract, StoreData, StoreLink } from "@nexiq/shared";
import type {
  RouteScanner,
  RouteScanContext,
} from "@nexiq/extension-sdk";
import {
  buildStoreContractId,
  collectSourceFiles,
  findFileRow,
  hasManifestDependency,
  initStoreTables,
  listTables,
  parseSource,
  refreshStoreTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  resolveRelativeImport,
  toProjectPath,
  walkAst,
} from "@nexiq/extension-sdk";
import type * as t from "@babel/types";
import { extractZustandAndJotai } from "./extract.js";
import type { RawStoreDef, RawStoreLink } from "./extract.js";
import { extractRtkAndRedux } from "./rtk.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const STORE_FRAMEWORKS = ["zustand", "rtk", "jotai", "redux"] as const;
const STORE_DEPENDENCIES = [
  "zustand",
  "@reduxjs/toolkit",
  "redux",
  "react-redux",
  "jotai",
];

const TEST_FILE_PATTERN =
  /(^|\/)(__tests__|tests?|specs?)(\/|$)|\.(test|spec)\.[tj]sx?$/;

function isTestFilePath(projectPath: string): boolean {
  return TEST_FILE_PATTERN.test(projectPath);
}

/** Local import name -> { importedName, resolved absolute file }. */
interface ImportBinding {
  importedName: string;
  file: string;
}

function importBindings(
  ast: t.File,
  fromFile: string,
): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  walkAst(ast, [], (node) => {
    if (node.type !== "ImportDeclaration" || !node.source.value.startsWith(".")) {
      return;
    }
    const resolved = resolveRelativeImport(fromFile, node.source.value);
    if (resolved === null) {
      return;
    }
    for (const specifier of node.specifiers) {
      const importedName =
        specifier.type === "ImportSpecifier"
          ? specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : null
          : "default";
      if (importedName !== null) {
        bindings.set(specifier.local.name, { importedName, file: resolved });
      }
    }
  });
  return bindings;
}

interface FileScan {
  absolute: string;
  projectPath: string;
  fileId: number | null;
  defs: RawStoreDef[];
  links: RawStoreLink[];
  bindings: Map<string, ImportBinding>;
}

export class StoreScanner implements RouteScanner {
  readonly id = "store";
  readonly framework = "store";

  supported(context: RouteScanContext): boolean {
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [context.projectRoot];
    let sawManifest = false;
    for (const root of roots) {
      const listed = hasManifestDependency(root, STORE_DEPENDENCIES);
      if (listed === true) {
        return true;
      }
      if (listed === false) {
        sawManifest = true;
      }
    }
    // No manifest anywhere: scan anyway (the react-router fallback).
    return !sawManifest;
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initStoreTables(db);
    const tables = listTables(db);
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [projectRoot];

    const projectPathFor = (absolute: string): string => {
      let bestRoot: string | null = null;
      for (const root of roots) {
        const rel = path.relative(root, absolute);
        if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
          if (bestRoot === null || root.length > bestRoot.length) {
            bestRoot = root;
          }
        }
      }
      return toProjectPath(bestRoot ?? projectRoot, absolute);
    };

    // Pass 1: extract raw defs/links per file.
    const scans: FileScan[] = [];
    const byAbsolute = new Map<string, FileScan>();
    for (const root of roots) {
      for (const file of collectSourceFiles(root)) {
        let source: string;
        try {
          if (fs.statSync(file).size > MAX_FILE_BYTES) {
            continue;
          }
          source = fs.readFileSync(file, "utf8");
        } catch {
          continue;
        }
        const ast = parseSource(source);
        if (ast === null) {
          continue;
        }
        const zustandJotai = extractZustandAndJotai(ast);
        const rtkRedux = extractRtkAndRedux(ast);
        const defs = [...zustandJotai.defs, ...rtkRedux.defs];
        const links = [...zustandJotai.links, ...rtkRedux.links];
        if (defs.length === 0 && links.length === 0) {
          continue;
        }
        const fileRow = findFileRow(db, tables, [projectPathFor(file)]);
        const scan: FileScan = {
          absolute: file,
          projectPath: fileRow?.path ?? projectPathFor(file),
          fileId: fileRow?.id ?? null,
          defs,
          links,
          bindings: importBindings(ast, file),
        };
        scans.push(scan);
        byAbsolute.set(file, scan);
      }
    }

    // Pass 2a: materialize contracts.
    const contracts: StoreContract[] = [];
    const contractByKey = new Map<string, StoreContract>();
    const defContractId = new Map<string, string>();
    for (const scan of scans) {
      for (const def of scan.defs) {
        const id = buildStoreContractId(def.framework, def.qualifiedName);
        defContractId.set(`${scan.absolute}:${def.localName}:${def.qualifiedName}`, id);
        if (contractByKey.has(id)) {
          continue;
        }
        const data: StoreData = {};
        if (def.stateKeys && def.stateKeys.length > 0) {
          data.stateKeys = def.stateKeys;
        }
        if (def.slices && def.slices.length > 0) {
          data.slices = def.slices;
        }
        if (def.reducers && def.reducers.length > 0) {
          data.reducers = def.reducers;
        }
        if (def.lifecycle && def.lifecycle.length > 0) {
          data.lifecycle = def.lifecycle;
        }
        if (def.derived === true) {
          data.derived = true;
        }
        if (def.actionKeys && def.actionKeys.length > 0) {
          data.actionKeys = def.actionKeys;
        }
        const contract: StoreContract = {
          id,
          kind: def.kind,
          framework: def.framework,
          source: "code",
          confidence: def.confidence,
          name: def.qualifiedName,
          symbolId: resolveComponentSymbol(db, tables, scan.fileId, def.localName),
          filePath: scan.projectPath,
          line: def.line,
          column: def.column,
          data: Object.keys(data).length > 0 ? data : undefined,
        };
        contractByKey.set(id, contract);
        contracts.push(contract);
      }
    }

    const contractByQualified = new Map<string, StoreContract>();
    for (const contract of contracts) {
      contractByQualified.set(
        `${contract.framework}::${contract.name ?? contract.id}`,
        contract,
      );
    }

    // Store-level index for legacy reads: state key / slice name ->
    // the store contract mounting it (deterministic: sorted ids).
    const storeByMountedKey = new Map<string, StoreContract>();
    const sortedContracts = [...contracts].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    for (const contract of sortedContracts) {
      if (contract.kind !== "store") {
        continue;
      }
      const data = contract.data;
      const keys = [
        ...(data?.stateKeys ?? []),
        ...(data?.slices ?? []),
      ];
      for (const key of keys) {
        const mapKey = `${contract.framework}::${key}`;
        if (!storeByMountedKey.has(mapKey)) {
          storeByMountedKey.set(mapKey, contract);
        }
      }
    }

    // `const counterActions = counterSlice.actions` — an exported
    // alias of a slice's actions object. Importers dispatch through
    // the alias name, which matches no def directly.
    const actionsAliasCache = new Map<string, Map<string, string>>();
    const actionsAliasTarget = (
      targetAbsolute: string,
      localName: string,
    ): string | null => {
      let aliases = actionsAliasCache.get(targetAbsolute);
      if (!aliases) {
        const created = new Map<string, string>();
        aliases = created;
        actionsAliasCache.set(targetAbsolute, created);
        let source: string | null = null;
        try {
          source = fs.readFileSync(targetAbsolute, "utf8");
        } catch {
          // Unreadable target file: no alias facts for it this scan.
        }
        const ast = source !== null ? parseSource(source) : null;
        if (ast) {
          walkAst(ast, [], (node) => {
            if (
              node.type !== "VariableDeclarator" ||
              node.id.type !== "Identifier" ||
              !node.init ||
              node.init.type !== "MemberExpression" ||
              node.init.object.type !== "Identifier" ||
              node.init.property.type !== "Identifier" ||
              node.init.property.name !== "actions"
            ) {
              return;
            }
            created.set(node.id.name, node.init.object.name);
          });
        }
      }
      return aliases.get(localName) ?? null;
    };

    const resolveDefInFile = (
      targetAbsolute: string,
      framework: string,
      importedName: string,
      subName?: string,
    ): StoreContract | null => {
      const target = byAbsolute.get(targetAbsolute);
      if (!target) {
        return null;
      }
      if (importedName === "default") {
        const stores = target.defs.filter(
          (def) => def.framework === framework && def.kind === "store",
        );
        const pool = stores.length > 0 ? stores : target.defs;
        const first = pool[0];
        if (!first) {
          return null;
        }
        const id = defContractId.get(
          `${targetAbsolute}:${first.localName}:${first.qualifiedName}`,
        );
        return id ? (contractByKey.get(id) ?? null) : null;
      }
      let def = target.defs.find(
        (candidate) =>
          candidate.framework === framework &&
          (candidate.localName === importedName ||
            candidate.qualifiedName === importedName) &&
          (subName === undefined || candidate.subName === subName),
      );
      if (!def && subName !== undefined) {
        const aliasTarget = actionsAliasTarget(targetAbsolute, importedName);
        if (aliasTarget !== null) {
          def = target.defs.find(
            (candidate) =>
              candidate.framework === framework &&
              candidate.localName === aliasTarget &&
              candidate.subName === subName,
          );
        }
      }
      if (!def) {
        return null;
      }
      const id = defContractId.get(
        `${targetAbsolute}:${def.localName}:${def.qualifiedName}`,
      );
      return id ? (contractByKey.get(id) ?? null) : null;
    };

    const resolveLink = (
      scan: FileScan,
      link: RawStoreLink,
    ): StoreContract | null => {
      if (link.targetQualifiedName) {
        const direct = contractByQualified.get(
          `${link.framework}::${link.targetQualifiedName}`,
        );
        if (direct) {
          return direct;
        }
      }
      if (link.viaName) {
        const localDef = scan.defs.find(
          (def) =>
            def.framework === link.framework &&
            def.localName === link.viaName &&
            (link.subName === undefined || def.subName === link.subName),
        );
        if (localDef) {
          const id = defContractId.get(
            `${scan.absolute}:${localDef.localName}:${localDef.qualifiedName}`,
          );
          const contract = id ? contractByKey.get(id) : undefined;
          if (contract) {
            return contract;
          }
        }
        const binding = scan.bindings.get(link.viaName);
        if (binding) {
          const contract = resolveDefInFile(
            binding.file,
            link.framework,
            binding.importedName,
            link.subName,
          );
          if (contract) {
            return contract;
          }
        }
      }
      const mountedKey =
        link.key ?? link.targetQualifiedName ?? undefined;
      if (mountedKey) {
        const viaStore =
          storeByMountedKey.get(`${link.framework}::${mountedKey}`) ??
          storeByMountedKey.get(`redux::${mountedKey}`) ??
          storeByMountedKey.get(`rtk::${mountedKey}`);
        if (viaStore) {
          return viaStore;
        }
      }
      if (link.legacyStore) {
        const stores = sortedContracts.filter(
          (contract) =>
            contract.kind === "store" &&
            (contract.framework === "redux" || contract.framework === "rtk"),
        );
        return stores[0] ?? null;
      }
      return null;
    };

    // Pass 2b: materialize links, bucketed by contract framework so
    // each scoped refresh deletes exactly its own rows.
    const linksByFramework = new Map<string, StoreLink[]>();
    for (const scan of scans) {
      const testFile = isTestFilePath(scan.projectPath);
      for (const link of scan.links) {
        if (testFile) {
          continue;
        }
        const contract = resolveLink(scan, link);
        if (contract === null) {
          continue;
        }
        const storeLink: StoreLink = {
          contractId: contract.id,
          fromEntityId:
            link.enclosingName !== null
              ? resolveEnclosingEntity(
                  db,
                  tables,
                  scan.fileId ?? -1,
                  link.enclosingName,
                  link.line,
                )
              : null,
          direction: link.direction,
          confidence: link.confidence,
          filePath: scan.projectPath,
          line: link.line,
          column: link.column,
          data:
            link.key !== undefined
              ? { key: link.key, via: link.viaName || undefined }
              : link.viaName
                ? { via: link.viaName }
                : undefined,
        };
        const bucket = linksByFramework.get(contract.framework) ?? [];
        bucket.push(storeLink);
        linksByFramework.set(contract.framework, bucket);
      }
    }

    const contractsByFramework = new Map<string, StoreContract[]>();
    for (const contract of contracts) {
      const bucket = contractsByFramework.get(contract.framework) ?? [];
      bucket.push(contract);
      contractsByFramework.set(contract.framework, bucket);
    }
    for (const framework of STORE_FRAMEWORKS) {
      refreshStoreTables(
        db,
        contractsByFramework.get(framework) ?? [],
        linksByFramework.get(framework) ?? [],
        { framework },
      );
    }
    // Adapters beyond the built-in four refresh under their own name.
    for (const [framework, bucket] of contractsByFramework) {
      if (!(STORE_FRAMEWORKS as readonly string[]).includes(framework)) {
        refreshStoreTables(db, bucket, linksByFramework.get(framework) ?? [], {
          framework,
        });
      }
    }
  }
}
