/**
 * Lazy loader and TypeScript surface for the optional native analyser addon.
 *
 * The addon (`native/nexiq-analyser-native.node`) is built from
 * `packages/analyser/native` with `pnpm --filter @nexiq/analyser native:build`.
 * It is NOT required at runtime: every entry point here throws a clear,
 * actionable error when the binary is missing, and callers that care
 * (`scripts/native/gate.ts`, the vitest suite) check `isNativeAvailable()`
 * first. CI has no Rust toolchain and never loads it.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const ADDON_CANDIDATES = [
  path.resolve(here, "../../native/nexiq-analyser-native.node"),
  path.resolve(here, "../native/nexiq-analyser-native.node"),
  path.resolve(here, "native/nexiq-analyser-native.node"),
  path.resolve(process.cwd(), "native/nexiq-analyser-native.node"),
  path.resolve(process.cwd(), "packages/analyser/native/nexiq-analyser-native.node"),
];

export const DEFAULT_ADDON_PATH =
  ADDON_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ??
  ADDON_CANDIDATES[0]!;

export type NativeLoc = {
  /** 1-based line. */
  line: number;
  /** 0-based UTF-16 column, same convention as Babel's `loc.start.column`. */
  column: number;
};

export type NativeImportSpecifier = {
  localName: string;
  importedName: string | null;
  /** `default` | `named` | `namespace` — the persisted `ComponentFileImport.type`. */
  type: "default" | "named" | "namespace";
  importKind: "value" | "type";
  loc: NativeLoc;
};

export type NativeImport = {
  /** Raw module specifier as written, not resolved. */
  source: string;
  importKind: "value" | "type";
  /** True when the statement is `export ... from` rather than `import`. */
  reExport: boolean;
  specifiers: NativeImportSpecifier[];
  loc: NativeLoc;
};

export type NativeExport = {
  name: string;
  /** `named` | `default` | `type` — the persisted `ComponentFileExport.type`. */
  type: "named" | "default" | "type";
  /** `value` | `type` | `component` | `function` | `class`. */
  exportKind: "value" | "type" | "component" | "function" | "class";
  loc: NativeLoc;
};

export type NativeStarExport = {
  /** Raw module specifier as written, not resolved. */
  source: string;
  loc: NativeLoc;
};

export type NativeDeclaration = {
  name: string;
  /** `const` | `let` | `var` | `function` | `class`. */
  kind: string;
  loc: NativeLoc;
};

export type NativeFlags = {
  hasJSX: boolean;
  hasJSXLike: boolean;
  hasUseLike: boolean;
  hasClass: boolean;
  isEntryLike: boolean;
  mayReact: boolean;
};

export type NativeDiagnostic = {
  message: string;
  loc: NativeLoc;
};

/** One `ComponentInfoRenderDependency`. */
export type NativeRenderDependency = {
  id: string;
  name: string;
  value: unknown;
  valueId?: string;
  valuePath?: string[];
};

/** One node of the render tree (`ComponentInfoRender`). */
export type NativeRender = {
  id: string;
  srcId: string;
  instanceId: string;
  tag: string;
  dependencies: NativeRenderDependency[];
  isDependency: boolean;
  loc: NativeLoc;
  parentId: string | null;
  renderIndex: number;
  kind: string;
  children: NativeRender[];
};

export type NativeEffect = {
  id: string;
  name: string;
  scope: NativeScopeSpan;
  loc: NativeLoc;
  reactDeps: Array<{ id: string; name: string }>;
};

export type NativeVar = {
  /** Deterministic analyser id (`getDeterministicId(path, nameKey, ...)`). */
  id: string;
  /** Full `VariableName` (`getPattern` shape, ids included). */
  nameObject: unknown;
  /** `normal` | `component` | `hook` | `class`. */
  kind: string;
  /** `identifier` | `object` | `array`. */
  nameType: string;
  /** Display name, including `anonymous@line:column` / `jsx@line:column`. */
  name: string;
  /** `function` | `data` | `jsx` | `class`. */
  type: string;
  loc: NativeLoc;
  /** Direct children the native walk can derive (M3b/M4 may add more). */
  childCount: number;
  parentId?: string | null;
  declarationKind: string | null;
  /** `ComponentFileVarDependency` map, keyed by id. */
  dependencies: Record<string, { id: string; name: string }>;
  /** `ReactFunctionVariable.states` / `refs` / `hooks`. */
  states?: string[] | undefined;
  refs?: string[] | undefined;
  hooks?: string[] | undefined;
  /** `ReactFunctionVariable.effects`, keyed by effect id. */
  effects?: Record<string, NativeEffect> | undefined;
  /** `ReactWithCallbackVariable.reactDeps`. */
  reactDeps?: Array<{ id: string; name: string }> | undefined;
  /** `CallHookVariable.call`. */
  call?: { id: string; name: string } | undefined;
  /** `RefVariable.defaultData`. */
  defaultData?: unknown | undefined;
  /** `ContextVariable.context`. */
  context?: string | undefined;
  /** `BaseFunctionVariable.async` when the analyser serializes it. */
  async?: boolean | undefined;
  /** `BaseFunctionVariable.return`. */
  return?: unknown | undefined;
  /** `BaseFunctionVariable.scope`. */
  scope?: NativeScopeSpan | undefined;
  /** `ReactFunctionVariable.propName`. */
  propName?: string | undefined;
  /** `ReactFunctionVariable.props`. */
  props?: unknown[] | undefined;
  /** `ComponentVariable.propType` / `ClassComponentVariable.stateType`. */
  propType?: unknown | undefined;
  stateType?: unknown | undefined;
  setter?: string | null | undefined;
  /** `BaseFunctionVariable.superClass`. */
  superClass?: { name: string } | undefined;
  /** `Variable.isStatic` / `memberKind` for class members. */
  isStatic?: boolean | undefined;
  memberKind?: string | undefined;
  /** `ComponentVariable.componentType` / `contexts`. */
  componentType?: string | undefined;
  contexts?: string[] | undefined;
  forwardRef?: boolean | undefined;
  memo?: boolean | undefined;
  /** `JSXVariable.srcId`. */
  srcId?: string | undefined;
  /** Root render tree (`ComponentFileVarJSX.render`). */
  render: NativeRender | null;
  /** Renders attached to the variable's `children` map (components). */
  children: NativeRender[];
  /** Nested variables (the variable's own `var` scope). */
  var: NativeVar[];
};

/** Source span shared by `fileData.blockScopes` entries. */
export type NativeScopeSpan = {
  start: NativeLoc;
  end: NativeLoc;
};

/** Identity of the variable whose scope owns a block scope. */
export type NativeScopeOwner = {
  kind: string;
  /** `function` | `data` | `jsx` | `class`. */
  type: string;
  name: string;
  line: number;
  column: number;
};

export type NativeScopeParent = {
  /** `block` when the parent is a block scope, `variable` otherwise. */
  kind: "block" | "variable";
  start: NativeLoc | null;
  end: NativeLoc | null;
  owner: NativeScopeOwner | null;
};

export type NativeBlockScope = NativeScopeSpan & {
  /** `null` when the block sits directly in the file scope. */
  parent: NativeScopeParent | null;
};

/** A variable attached to a block scope (an entry of `fileData.blockedVars`). */
export type NativeBlockedVar = {
  blockStart: NativeLoc;
  blockEnd: NativeLoc;
  kind: string;
  nameType: string;
  name: string;
  type: string;
  line: number;
  column: number;
  childCount: number;
  /** The variable's full serialized tree (`File.getBlockedVars` value). */
  variable?: NativeVar | null;
};

export type NativeDynamicImport = {
  /** Raw module specifier as written, not resolved. */
  source: string;
  /** Id of the variable deepest at the call, or `scope:module:<path>`. */
  owner: string;
  loc: NativeLoc;
};

/** A type declaration name, before the analyser derives its id. */
export type NativeTsTypeName = {
  type: "identifier";
  name: string;
  loc: NativeLoc;
};

/**
 * One `TypeDataDeclare` without the analyser-derived `id` / `name.id`.
 * `body` and the optional fields are the `TypeData` tree from
 * `src/analyzer/type/helper.ts`; the gate deep-compares them.
 */
export type NativeTsType = {
  type: "type" | "interface";
  name: NativeTsTypeName;
  loc: NativeLoc;
  body?: unknown;
  extends?: string[];
  params?: unknown;
};

/** `ComponentFile.entryPoint`, without the analyser resolving imports. */
export type NativeEntryPoint = {
  kind: "createRoot" | "hydrateRoot";
  loc: NativeLoc;
  component?: string;
};

export type NativeRelation = {
  from_id: string;
  to_id: string;
  kind: string;
  line: number;
  column: number;
  data_json: Record<string, unknown> | null;
};

export type RawRelation = {
  fromId: string;
  toId: string;
  kind: string;
  line: number;
  column: number;
  dataJson: string;
};

export type FileFacts = {
  path: string;
  imports: NativeImport[];
  exports: NativeExport[];
  starExports: NativeStarExport[];
  declarations: NativeDeclaration[];
  flags: NativeFlags;
  diagnostics: NativeDiagnostic[];
  vars: NativeVar[];
  blockScopes: NativeBlockScope[];
  blockedVars: NativeBlockedVar[];
  tsTypes: NativeTsType[];
  entryPoint: NativeEntryPoint | null;
  relations: NativeRelation[];
  dynamicImports: NativeDynamicImport[];
};

/** Wire shape: JSON payloads are parsed by `extractFileFacts`. */
/** Wire render node: dependencies arrive as a JSON string. */
type RawRender = Omit<NativeRender, "dependencies" | "children"> & {
  dependenciesJson: string;
  children: RawRender[];
};

type RawVar = Omit<
  NativeVar,
  | "render"
  | "children"
  | "var"
  | "dependencies"
  | "effects"
  | "return"
  | "defaultData"
  | "call"
  | "reactDeps"
  | "props"
  | "propType"
  | "stateType"
  | "superClass"
> & {
  nameJson: string;
  dependenciesJson: string;
  effectsJson?: string;
  returnJson?: string;
  defaultDataJson?: string;
  callJson?: string;
  reactDepsJson?: string;
  propsJson?: string;
  propTypeJson?: string;
  stateTypeJson?: string;
  setter?: string | null;
  superClassJson?: string;
  render: RawRender | null | undefined;
  children: RawRender[];
  var: RawVar[];
};

type RawBlockedVar = Omit<NativeBlockedVar, "variable"> & {
  variable?: RawVar | null;
};

type RawFileFacts = Omit<
  FileFacts,
  "tsTypes" | "entryPoint" | "vars" | "relations" | "blockedVars"
> & {
  tsTypesJson: string;
  entryPointJson: string | null | undefined;
  vars: RawVar[];
  relations: RawRelation[];
  blockedVars: RawBlockedVar[];
};

type Addon = {
  extractFileFacts(
    source: string,
    path: string,
    workspaceImports?: string[],
    workspaceExportsJson?: string,
  ): RawFileFacts;
};

let addon: Addon | null | undefined;

function addonPath(): string {
  const override = process.env.NEXIQ_NATIVE_ADDON;
  if (override) return override;
  return (
    ADDON_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ??
    DEFAULT_ADDON_PATH
  );
}

/** True when the addon binary exists; cheap, does not load it. */
export function isNativeAvailable(): boolean {
  return fs.existsSync(addonPath());
}

/**
 * Load the addon once. Throws with build instructions when the binary is
 * absent or was built for a different platform.
 */
export function loadNative(): Addon {
  if (addon !== undefined) {
    if (addon === null) throw missingAddonError();
    return addon;
  }
  const target = addonPath();
  if (!fs.existsSync(target)) {
    addon = null;
    throw missingAddonError();
  }
  const require = createRequire(import.meta.url);
  try {
    addon = require(target) as Addon;
  } catch (error) {
    addon = null;
    throw new Error(
      `Failed to load the native analyser addon at ${target}. Rebuild it with ` +
        `\`pnpm --filter @nexiq/analyser native:build\`.`,
      { cause: error },
    );
  }
  return addon;
}

/** Extract facts for one file. The addon is loaded on first use. */
export function extractFileFacts(
  source: string,
  filePath: string,
  workspaceImports?: string[],
  workspaceExports?: Record<string, string>,
): FileFacts {
  const { tsTypesJson, entryPointJson, ...raw } = loadNative().extractFileFacts(
    source,
    filePath,
    workspaceImports,
    workspaceExports ? JSON.stringify(workspaceExports) : undefined,
  );
  const facts: FileFacts = {
    ...raw,
    vars: raw.vars.map(toNativeVar),
    blockedVars: raw.blockedVars.map((blocked) => ({
      ...blocked,
      variable: blocked.variable ? toNativeVar(blocked.variable) : null,
    })),
    relations: raw.relations.map((relation) => ({
      from_id: relation.fromId,
      to_id: relation.toId,
      kind: relation.kind,
      line: relation.line,
      column: relation.column,
      data_json: relation.dataJson
        ? (JSON.parse(relation.dataJson) as Record<string, unknown>)
        : null,
    })),
    tsTypes: JSON.parse(tsTypesJson) as NativeTsType[],
    entryPoint: entryPointJson
      ? (JSON.parse(entryPointJson) as NativeEntryPoint)
      : null,
  };
  // napi maps `Option<String>::None` to `undefined`; the persisted analyser
  // shape uses `null` for imports without an imported name.
  for (const statement of facts.imports) {
    for (const specifier of statement.specifiers) {
      specifier.importedName ??= null;
    }
  }
  for (const variable of facts.vars) {
    variable.declarationKind ??= null;
  }
  for (const scope of facts.blockScopes) {
    scope.parent ??= null;
    if (scope.parent) {
      scope.parent.start ??= null;
      scope.parent.end ??= null;
      scope.parent.owner ??= null;
    }
  }
  return facts;
}

function toNativeRender(raw: RawRender): NativeRender {
  const render: NativeRender = {
    ...raw,
    dependencies: JSON.parse(raw.dependenciesJson) as NativeRenderDependency[],
    parentId: raw.parentId ?? null,
    children: raw.children.map(toNativeRender),
  };
  if (render.dependencies.length === 0) {
    render.dependencies = [];
  }
  for (const dependency of render.dependencies) {
    if (dependency.valuePath && dependency.valuePath.length === 0) {
      delete dependency.valuePath;
    }
  }
  return render;
}

function toNativeVar(raw: RawVar): NativeVar {
  const {
    dependenciesJson,
    effectsJson,
    returnJson,
    defaultDataJson,
    callJson,
    reactDepsJson,
    propsJson,
    propTypeJson,
    stateTypeJson,
    superClassJson,
    ...rest
  } = raw;
  const variable: NativeVar = {
    ...rest,
    nameObject: JSON.parse(raw.nameJson) as unknown,
    declarationKind: raw.declarationKind ?? null,
    dependencies: JSON.parse(dependenciesJson || "{}") as NativeVar["dependencies"],
    effects: effectsJson ? (JSON.parse(effectsJson) as NativeVar["effects"]) : undefined,
    return: returnJson ? (JSON.parse(returnJson) as NativeVar["return"]) : undefined,
    defaultData: defaultDataJson
      ? (JSON.parse(defaultDataJson) as NativeVar["defaultData"])
      : undefined,
    call: callJson ? (JSON.parse(callJson) as NativeVar["call"]) : undefined,
    reactDeps: reactDepsJson
      ? (JSON.parse(reactDepsJson) as NativeVar["reactDeps"])
      : undefined,
    props: propsJson ? (JSON.parse(propsJson) as NativeVar["props"]) : undefined,
    propType: propTypeJson ? (JSON.parse(propTypeJson) as unknown) : undefined,
    stateType: stateTypeJson ? (JSON.parse(stateTypeJson) as unknown) : undefined,
    setter: raw.setter ?? undefined,
    superClass: superClassJson
      ? (JSON.parse(superClassJson) as NativeVar["superClass"])
      : undefined,
    render: raw.render ? toNativeRender(raw.render) : null,
    children: raw.children.map(toNativeRender),
    var: raw.var.map(toNativeVar),
  };
  if (variable.srcId === "") delete variable.srcId;
  return variable;
}

function missingAddonError(): Error {
  return new Error(
    `The native analyser addon is not built (expected ${addonPath()}). ` +
      `Run \`pnpm --filter @nexiq/analyser native:build\` (needs Rust) or set ` +
      `NEXIQ_NATIVE_ADDON to an existing .node file. The JS analyser does not ` +
      `need this addon.`,
  );
}
