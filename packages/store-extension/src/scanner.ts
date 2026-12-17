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
  nodePosition,
  parseSource,
  refreshStoreTables,
  resolveComponentSymbol,
  resolveEnclosingEntity,
  resolveImportToFile,
  toProjectPath,
  walkAst,
} from "@nexiq/extension-sdk";
import type * as t from "@babel/types";
import { extractZustandAndJotai } from "./extract.js";
import type { RawStoreDef, RawStoreLink } from "./extract.js";
import {
  extractRtkAndRedux,
  type LegacyCreatorCandidate,
  type WrapperInfo,
} from "./rtk.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;

const STORE_DEPENDENCIES = [
  "zustand",
  "@reduxjs/toolkit",
  "redux",
  "react-redux",
  "jotai",
];

// Deliberately narrower than the core analyser's isTestFile: a
// `counter.test-utils.ts` helper or a `test/` directory of fixtures
// can legitimately define stores; only `*.test.*`/`*.spec.*` files
// and `__tests__/` directories are excluded from contract minting.
const TEST_FILE_PATTERN = /(^|\/)__tests__(\/|$)|\.(test|spec)\.[tj]sx?$/;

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
  roots: string[],
): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  walkAst(ast, [], (node) => {
    if (node.type !== "ImportDeclaration") {
      return;
    }
    const resolved = resolveImportToFile(fromFile, node.source.value, roots);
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
  creatorCandidates?: LegacyCreatorCandidate[];
  literalCounts?: ReadonlyMap<string, number>;
  hasSignal?: boolean;
  wrappers?: ReadonlyMap<string, WrapperInfo>;
  factoryCalls?: FactoryCall[];
}

/** `const store = someFactory(...)` call site (wrapper resolution
 * happens in pass 2a; most collected calls resolve to nothing). */
interface FactoryCall {
  localName: string;
  calleeLocal: string;
  line: number;
  column: number;
}

export class StoreScanner implements RouteScanner {
  readonly id = "store";
  readonly framework = "store";

  supported(context: RouteScanContext): boolean {
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [context.projectRoot];
    let sawFalse = false;
    for (const root of roots) {
      const listed = hasManifestDependency(root, STORE_DEPENDENCIES);
      if (listed === true) {
        return true;
      }
      if (listed === null) {
        // No manifest evidence at this root: scan anyway (the
        // react-router fallback) rather than letting another root
        // without the dependency veto the whole scan.
        return true;
      }
      sawFalse = true;
    }
    // Every root has a manifest and none lists a store dependency.
    return !sawFalse;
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
        // Wrapper-factory call sites: declarator calls whose callee
        // may be a store-building wrapper function (local or imported).
        // Calls inside a wrapper's own body are its implementation,
        // not store definitions.
        const factoryCalls: FactoryCall[] = [];
        walkAst(ast, [], (node, ancestors) => {
          if (
            node.type !== "VariableDeclarator" ||
            node.id.type !== "Identifier" ||
            !node.init ||
            node.init.type !== "CallExpression" ||
            node.init.callee.type !== "Identifier"
          ) {
            return;
          }
          const insideWrapper = ancestors.some(
            (a) =>
              (a.type === "FunctionDeclaration" &&
                a.id != null &&
                a.id.type === "Identifier" &&
                rtkRedux.wrappers.has(a.id.name)) ||
              (a.type === "VariableDeclarator" &&
                a.id.type === "Identifier" &&
                rtkRedux.wrappers.has(a.id.name)),
          );
          if (insideWrapper) {
            return;
          }
          const pos = nodePosition(node);
          factoryCalls.push({
            localName: node.id.name,
            calleeLocal: node.init.callee.name,
            line: pos.line,
            column: pos.column,
          });
        });
        if (
          defs.length === 0 &&
          links.length === 0 &&
          (rtkRedux.creatorCandidates?.length ?? 0) === 0 &&
          factoryCalls.length === 0 &&
          rtkRedux.wrappers.size === 0
        ) {
          continue;
        }
        const fileRow = findFileRow(db, tables, [projectPathFor(file)]);
        const scan: FileScan = {
          absolute: file,
          projectPath: fileRow?.path ?? projectPathFor(file),
          fileId: fileRow?.id ?? null,
          defs,
          links,
          bindings: importBindings(ast, file, roots),
          creatorCandidates: rtkRedux.creatorCandidates,
          literalCounts: rtkRedux.literalCounts,
          hasSignal: rtkRedux.hasSignal,
          wrappers: rtkRedux.wrappers,
          factoryCalls,
        };
        scans.push(scan);
        byAbsolute.set(file, scan);
      }
    }

    // Hand-written legacy creators: corroboration is project-wide.
    // A candidate mints when some file shows a redux signal and
    // either its type string is referenced at least twice across
    // files (creator + reducer comparison) or the creator is
    // dispatched somewhere; it must also be exported or dispatched.
    const globalLiteralCounts = new Map<string, number>();
    let globalSignal = false;
    const dispatchedGlobal = new Set<string>();
    for (const scan of scans) {
      if (scan.hasSignal) {
        globalSignal = true;
      }
      if (scan.literalCounts) {
        for (const [lit, n] of scan.literalCounts) {
          globalLiteralCounts.set(lit, (globalLiteralCounts.get(lit) ?? 0) + n);
        }
      }
      for (const link of scan.links) {
        if (link.direction === "write") {
          dispatchedGlobal.add(link.viaName);
          if (link.targetQualifiedName) {
            dispatchedGlobal.add(link.targetQualifiedName);
          }
        }
      }
    }
    const candidateCountByType = new Map<string, number>();
    for (const scan of scans) {
      for (const cand of scan.creatorCandidates ?? []) {
        candidateCountByType.set(
          cand.type,
          (candidateCountByType.get(cand.type) ?? 0) + 1,
        );
      }
    }
    if (globalSignal) {
      for (const scan of scans) {
        for (const cand of scan.creatorCandidates ?? []) {
          const dispatched = dispatchedGlobal.has(cand.localName);
          if (!cand.exported && !dispatched) {
            continue;
          }
          // At least one non-candidate reference to the type, and
          // no competing same-type candidates (two exported
          // helpers returning {type:"INC"} would otherwise
          // corroborate each other into phantom contracts).
          const nonCandidateRefs =
            (globalLiteralCounts.get(cand.type) ?? 0) -
            (candidateCountByType.get(cand.type) ?? 0);
          if (
            !dispatched &&
            (nonCandidateRefs < 1 ||
              (candidateCountByType.get(cand.type) ?? 0) !== 1)
          ) {
            continue;
          }
          scan.defs.push({
            framework: "redux",
            kind: "action",
            localName: cand.localName,
            qualifiedName: cand.type,
            confidence: 0.85,
            line: cand.line,
            column: cand.column,
          });
        }
      }
    }

    // Pass 2a: materialize contracts.
    const contracts: StoreContract[] = [];
    const contractByKey = new Map<string, StoreContract>();
    const defContractId = new Map<string, string>();
    for (const scan of scans) {
      if (isTestFilePath(scan.projectPath)) {
        // Test files consume stores; they don't define the contracts
        // other files link to.
        continue;
      }
      for (const def of scan.defs) {
        const key = `${scan.absolute}:${def.localName}:${def.qualifiedName}`;
        if (defContractId.has(key)) {
          continue;
        }
        // File-qualified canonical ids: same-named stores in
        // different files are different contracts.
        const id = buildStoreContractId(
          def.framework,
          def.qualifiedName,
          scan.projectPath,
        );
        defContractId.set(key, id);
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
        if (def.reducersMap === true) {
          data.reducersMap = true;
        }
        // Definition-site local name: legacy action creators are
        // referenced by variable name at connect() sites, while
        // their contract name is the action type string.
        data.localName = def.localName;
        const contract: StoreContract = {
          id,
          kind: def.kind,
          framework: def.framework,
          source: "code",
          confidence: def.confidence,
          name: def.qualifiedName,
          symbolId:
            def.kind === "action"
              ? null
              : resolveComponentSymbol(db, tables, scan.fileId, def.localName),
          filePath: scan.projectPath,
          line: def.line,
          column: def.column,
          data: Object.keys(data).length > 0 ? data : undefined,
        };
        contractByKey.set(id, contract);
        contracts.push(contract);
      }
    }

    // Wrapper-factory stores: call sites of functions that build a
    // store internally. Keys come from the wrapper's reducer map
    // when resolvable; a consumed map leaves the mounted-key index
    // so the factory store is the unique owner of its keys.
    const consumedMapIds = new Set<string>();
    const findReducersMap = (scan: FileScan): StoreContract | null =>
      contracts.find(
        (c) =>
          c.filePath === scan.projectPath &&
          c.data?.reducersMap === true,
      ) ?? null;
    for (const scan of scans) {
      if (isTestFilePath(scan.projectPath)) {
        continue;
      }
      for (const fc of scan.factoryCalls ?? []) {
        let wrapper: WrapperInfo | null = null;
        let wrapperScan: FileScan = scan;
        const local = scan.wrappers?.get(fc.calleeLocal);
        if (local) {
          wrapper = local;
        } else {
          const binding = scan.bindings.get(fc.calleeLocal);
          const importedName = binding?.importedName;
          const target = binding ? byAbsolute.get(binding.file) : undefined;
          if (target && importedName !== undefined) {
            wrapper =
              [...(target.wrappers?.values() ?? [])].find(
                (w) => w.exportedName === importedName,
              ) ?? null;
            if (wrapper) {
              wrapperScan = target;
            }
          }
        }
        if (!wrapper) {
          continue;
        }
        let keys = wrapper.stateKeys;
        if (wrapper.mapLocal) {
          const sameFileStore = contracts.find(
            (c) =>
              c.filePath === wrapperScan.projectPath &&
              c.kind === "store" &&
              c.data?.reducersMap !== true &&
              c.data?.localName === wrapper.mapLocal,
          );
          if (sameFileStore) {
            // The wrapped contract already owns the mounted keys.
            continue;
          }
          const mapBinding = wrapperScan.bindings.get(wrapper.mapLocal);
          const mapScan = mapBinding
            ? byAbsolute.get(mapBinding.file)
            : undefined;
          const map = mapScan ? findReducersMap(mapScan) : null;
          if (map) {
            const mk = map.data?.stateKeys;
            if (Array.isArray(mk) && mk.length > 0) {
              keys = mk as string[];
            }
            consumedMapIds.add(map.id);
          }
        }
        const id = buildStoreContractId("redux", fc.localName, scan.projectPath);
        if (contractByKey.has(id)) {
          continue;
        }
        const data: StoreData = { localName: fc.localName };
        if (keys.length > 0) {
          data.stateKeys = keys;
        }
        const contract: StoreContract = {
          id,
          kind: "store",
          framework: "redux",
          source: "code",
          confidence: 0.85,
          name: fc.localName,
          symbolId: resolveComponentSymbol(
            db,
            tables,
            scan.fileId,
            fc.localName,
          ),
          filePath: scan.projectPath,
          line: fc.line,
          column: fc.column,
          data,
        };
        contractByKey.set(id, contract);
        contracts.push(contract);
      }
    }
    // Consumed reducer maps are represented by their factory store;
    // drop the map contracts so they don't double-count as defs.
    for (let i = contracts.length - 1; i >= 0; i--) {
      const c = contracts[i] as StoreContract;
      if (consumedMapIds.has(c.id)) {
        contractByKey.delete(c.id);
        contracts.splice(i, 1);
      }
    }

    // Name index keeps every contract sharing a framework::name;
    // ambiguous names resolve to nothing instead of first-wins.
    const contractByQualified = new Map<string, StoreContract[]>();
    const indexContract = (mapKey: string, contract: StoreContract): void => {
      const bucket = contractByQualified.get(mapKey) ?? [];
      bucket.push(contract);
      contractByQualified.set(mapKey, bucket);
    };
    for (const contract of contracts) {
      const name = contract.name ?? contract.id;
      indexContract(`${contract.framework}::${name}`, contract);
      const localName =
        typeof contract.data?.localName === "string"
          ? contract.data.localName
          : null;
      if (localName !== null && localName !== name) {
        indexContract(`${contract.framework}::${localName}`, contract);
      }
    }
    const uniqueByName = (
      framework: string,
      name: string,
    ): StoreContract | null => {
      const bucket = contractByQualified.get(`${framework}::${name}`);
      return bucket && bucket.length === 1 ? (bucket[0] as StoreContract) : null;
    };

    // Store-level index for legacy root-key reads: state key / slice
    // name -> every store contract mounting it. Resolution requires
    // exactly one owner; shared keys stay unresolved.
    const storeByMountedKey = new Map<string, StoreContract[]>();
    for (const contract of contracts) {
      if (contract.kind !== "store") {
        continue;
      }
      if (consumedMapIds.has(contract.id)) {
        continue;
      }
      const data = contract.data;
      const keys = [
        ...(data?.stateKeys ?? []),
        ...(data?.slices ?? []),
      ];
      for (const key of keys) {
        const mapKey = `${contract.framework}::${key}`;
        const bucket = storeByMountedKey.get(mapKey) ?? [];
        bucket.push(contract);
        storeByMountedKey.set(mapKey, bucket);
      }
    }
    const uniqueMountedOwner = (
      frameworks: readonly string[],
      key: string,
    ): StoreContract | null => {
      const owners: StoreContract[] = [];
      for (const framework of new Set(frameworks)) {
        owners.push(...(storeByMountedKey.get(`${framework}::${key}`) ?? []));
      }
      return owners.length === 1 ? (owners[0] as StoreContract) : null;
    };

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

    // A link's `subName` matches a def when it is the def's reducer
    // name, or a thunk lifecycle step (`fetchUser.pending()` dispatches
    // the thunk contract, whose reducers are its lifecycle names).
    const defMatchesSub = (
      def: RawStoreDef,
      subName: string | undefined,
    ): boolean => {
      if (subName === undefined) {
        return true;
      }
      return (
        def.subName === subName ||
        (def.lifecycle?.includes(subName) ?? false)
      );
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
          defMatchesSub(candidate, subName),
      );
      if (!def && subName !== undefined) {
        const aliasTarget = actionsAliasTarget(targetAbsolute, importedName);
        if (aliasTarget !== null) {
          def = target.defs.find(
            (candidate) =>
              candidate.framework === framework &&
              candidate.localName === aliasTarget &&
              defMatchesSub(candidate, subName),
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
      if (link.viaName) {
        const localDef = scan.defs.find(
          (def) =>
            def.framework === link.framework &&
            def.localName === link.viaName &&
            defMatchesSub(def, link.subName),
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
          // Bare creator dispatches may be emitted under either
          // framework spelling (legacy creator vs thunk); retry the
          // alternate redux/rtk namespace when the first misses.
          const contract =
            resolveDefInFile(
              binding.file,
              link.framework,
              binding.importedName,
              link.subName,
            ) ??
            (link.framework === "rtk" || link.framework === "redux"
              ? resolveDefInFile(
                  binding.file,
                  link.framework === "rtk" ? "redux" : "rtk",
                  binding.importedName,
                  link.subName,
                )
              : null);
          if (contract) {
            return contract;
          }
        }
      }
      if (link.targetQualifiedName) {
        // Exact contract name (legacy action creators, slice-qualified
        // action names): unique contracts only — same-named contracts
        // in several files must not collapse onto an arbitrary one.
        // Cross-framework alternates are tried only for redux links:
        // an RTK read whose root key happens to match a legacy action
        // contract's localName must not land on an action contract.
        const direct =
          uniqueByName(link.framework, link.targetQualifiedName) ??
          (link.framework === "redux"
            ? (uniqueByName("redux", link.targetQualifiedName) ??
              uniqueByName("rtk", link.targetQualifiedName))
            : undefined);
        if (direct) {
          return direct;
        }
        // Root-key reads (`useSelector((s) => s.<root>...)`): resolve
        // to the unique store mounting that root. Prop/key-named
        // reads never use this path — they carry no root key.
        if (link.framework === "redux" || link.framework === "rtk") {
          const owner = uniqueMountedOwner(
            [link.framework, "redux", "rtk"],
            link.targetQualifiedName,
          );
          if (owner) {
            return owner;
          }
        }
      }
      // Unresolved links are dropped rather than guessed onto an
      // arbitrary store (the old legacy first-store fallback).
      return null;
    };

    // Pass 2b: materialize links. One unscoped refresh keeps
    // contracts and links atomic — no window with new contracts
    // missing their links (or vice versa).
    const storeLinks: StoreLink[] = [];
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
        };
        const linkData: Record<string, string> = {};
        if (link.key !== undefined) {
          linkData.key = link.key;
        }
        if (link.viaName) {
          linkData.via = link.viaName;
        }
        if (link.subName !== undefined) {
          linkData.subName = link.subName;
        }
        storeLink.data =
          Object.keys(linkData).length > 0 ? linkData : undefined;
        storeLinks.push(storeLink);
      }
    }

    refreshStoreTables(db, contracts, storeLinks);
  }
}
