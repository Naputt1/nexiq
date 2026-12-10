import type { TypeDataDeclare } from "./types/index.js";
import type { PropDataType, TypeData } from "./types/primitive.js";

export type ComponentFileImport = {
  localName: string;
  importedName: string | null;
  source: string;
  type: "default" | "named" | "namespace" | "type";
  importKind: "value" | "type";
  resolvedId?: string | undefined;
  unresolvedWorkspace?: boolean | undefined;
};

export type ComponentFileExport = {
  id: string;
  name: string;
  type: "default" | "named" | "namespace" | "type";
  exportKind: "value" | "type" | "component" | "function" | "class";
};

export interface State extends ComponentLoc {
  id: string;
  setter?: string | undefined;
  parentId?: string | undefined;
}

export interface RefData extends ComponentLoc {
  id: string;
  defaultData: PropDataType;
  parentId?: string | undefined;
}

export interface Memo extends ComponentLoc, ReactDependencies {
  id: string;
  scope: VariableScope;
  async?: boolean | undefined;
  parentId?: string | undefined;
}

export type ComponentInfoRenderDependency = {
  id: string;
  name: string;
  value: PropDataType;
  valueId?: string;
  /** Member path below valueId, e.g. ["comments"] for `article.comments`. */
  valuePath?: string[];
};

export interface ComponentInfoRender extends ComponentLoc {
  /** Unique render-site id (the `renders` row id). */
  id: string;
  /**
   * Rendered target identity used by graph relations: an entity/variable id
   * for component renders, or the render-site id for host tags and structural
   * nodes. Kept separate from `id` so two sites that render the same component
   * stay distinct rows without changing the child entity the edge points at.
   */
  srcId?: string | undefined;
  tag: string;
  instanceId: string;
  parentId?: string | undefined;
  dependencies: ComponentInfoRenderDependency[];
  isDependency?: boolean | undefined;
  renderIndex: number;
  kind: "jsx" | "ternary" | "loop" | "expression" | "hook" | "call" | "attribute";
  children: Record<string, ComponentInfoRender>;
}

export interface EffectInfo extends ComponentLoc, ReactDependencies {
  id: string;
  name?: string | undefined;
  scope?: VariableScope | undefined;
  file?: string | undefined;
  kind?: "effect" | undefined;
}

export interface PropData {
  id: string;
  name: string;
  /** Type discriminator from TypeData (e.g. "string", "number", "ref", "any", etc.) or "any" when unknown */
  type: string;
  kind: "prop" | "spread";
  props?: PropData[];
  hash?: string | undefined;
  gitStatus?: "added" | "modified" | "deleted";
  file?: string | undefined;
  loc?: VariableLoc | undefined;
  defaultValue?: PropDataType | undefined;
}

export interface ReactFunctionInfoBase {
  states: string[];
  refs: string[];
  hooks: string[];
  props: PropData[];
  propName?: string | undefined;
  propType?: TypeData | undefined;
  effects: Record<string, EffectInfo>;
}

export interface ReactFunctionInfo extends ReactFunctionInfoBase {
  id: string;
  name: string;
  file: string;
}

export type HookInfo = ReactFunctionInfoBase;

export interface ComponentInfoBase {
  contexts: string[];
  forwardRef?: boolean;
  memo?: boolean;
}

export interface FunctionComponentInfo
  extends ReactFunctionInfoBase, ComponentInfoBase {
  componentType: "Function";
  typeParams?: { name: string }[] | undefined;
}

export interface ClassComponentInfo
  extends ReactFunctionInfoBase, ComponentInfoBase {
  componentType: "Class";
  stateType?: TypeData | undefined;
}

export type ComponentInfo = FunctionComponentInfo | ClassComponentInfo;

export interface ComponentFileVarDependency {
  id: string;
  name: string;
  valuePath?: string[];
}

export type UsageRelationKind =
  | "usage-read"
  | "usage-call"
  | "usage-write"
  | "usage-render-call";

export type RelationKind =
  | "render"
  | "dependency"
  | "parent-child"
  | "import"
  | "re-export"
  | UsageRelationKind
  | (string & {});

export interface UsageOccurrence {
  usageId: string;
  filePath: string;
  line: number;
  column: number;
  ownerId: string;
  ownerKind: string;
  accessPath?: string[] | undefined;
  isOptional?: boolean | undefined;
  isComputed?: boolean | undefined;
  hiddenIntermediate?: string | undefined;
  displayLabel?: string | undefined;
}

export interface ComponentRelation {
  from_id: string;
  to_id: string;
  kind: RelationKind;
  line?: number | null | undefined;
  column?: number | null | undefined;
  data_json?: UsageOccurrence | Record<string, unknown> | null | undefined;
}

export interface VariableLoc {
  line: number;
  column: number;
}

export interface ComponentLoc {
  loc: VariableLoc;
}

export interface VariableScope {
  start: VariableLoc;
  end: VariableLoc;
}

export type EntryPointKind = "createRoot" | "hydrateRoot";

export interface EntryPoint {
  kind: EntryPointKind;
  loc: VariableLoc;
  component?: string;
}

export type ComponentFileBlockScope = {
  id: string;
  parentId?: string | undefined;
  scope: VariableScope;
};

export type VarType = "function" | "data" | "jsx" | "class";

export type ReactFunctionVar = "component" | "hook";
export type ReactStateVar = "state" | "ref";
export type ReactWithCallbackVar = "memo" | "callback";
export type ReactContextVar = "context";
export type ReactVarKind =
  | ReactFunctionVar
  | ReactStateVar
  | ReactWithCallbackVar
  | ReactContextVar;
export type VarKind = "normal" | "class" | "method" | "property" | "attribute" | ReactVarKind;

export type VariableNamePattern =
  | { type: "identifier"; name: string; loc: VariableLoc; id: string }
  | {
      type: "object";
      properties: VariableObjectProperty[];
      raw: string;
      loc: VariableLoc;
      id: string;
    }
  | {
      type: "array";
      elements: VariableArrayElement[];
      raw: string;
      loc: VariableLoc;
      id: string;
    }
  | {
      type: "rest";
      argument: VariableNamePattern;
      loc: VariableLoc;
      id: string;
    }
  | {
      type: "void";
      loc: VariableLoc;
      id: string;
    };

export type VariableObjectProperty = {
  key: string;
  value: VariableNamePattern;
  loc: VariableLoc;
};

export type VariableArrayElement =
  | { type: "element"; value: VariableNamePattern; loc: VariableLoc }
  | { type: "rest"; value: VariableNamePattern; loc: VariableLoc }
  | null;

export type VariableName = VariableNamePattern;

interface ComponentFileVarBaseType<TType extends VarType> {
  id: string;
  name: VariableName;
  type: TType;
  file: string;
  hash?: string | undefined;
  parentId?: string | undefined;
  scopeId?: string | undefined;
  declarationKind?:
    | "const"
    | "let"
    | "var"
    | "using"
    | "await using"
    | undefined;
  dependencies: Record<string, ComponentFileVarDependency>;
}

export interface ComponentFileVarBase<
  TType extends VarType,
  TKind extends VarKind,
>
  extends ComponentLoc, ComponentFileVarBaseType<TType> {
  kind: TKind;
  isStatic?: boolean | undefined;
  memberKind?: string | undefined;
}

export type FunctionReturn = PropDataType | ComponentFileVarJSX | string;

export interface ComponentFileVarBaseTypeFunction<
  TKind extends VarKind,
  TType extends VarType = "function",
> extends ComponentFileVarBase<TType, TKind> {
  type: TType;
  scope: VariableScope;
  async?: boolean | undefined;
  var: Record<string, ComponentFileVar>;
  return?: FunctionReturn | undefined;
  superClass?: { id?: string; name: string } | undefined;
  children?: Record<string, ComponentInfoRender>;
}

export interface ComponentFileVarBaseTypeData<
  TKind extends VarKind,
  TType extends VarType = "data",
> extends ComponentFileVarBase<TType, TKind> {
  type: TType;
  children?: Record<string, ComponentInfoRender>;
}

export type ComponentFileVarDependencyType<TKind extends VarKind> =
  | ComponentFileVarBaseTypeFunction<TKind>
  | ComponentFileVarBaseTypeData<TKind>;

export type ComponentFileVarReact<
  TType extends VarType,
  TKind extends ReactVarKind,
> = ComponentFileVarBase<TType, TKind>;

export type ComponentFileVarReactFunction<
  TKind extends ReactVarKind,
  TType extends VarType = "function",
> = ComponentFileVarBaseTypeFunction<TKind, TType> & ReactFunctionInfoBase;

export type ReactDependency = {
  id: string;
  name: string;
};

export type ReactDependencies = {
  reactDeps: ReactDependency[];
};

export type ComponentFileVarReactWithCallback<
  TKind extends ReactVarKind,
  TType extends VarType = "function",
> = ComponentFileVarBaseTypeFunction<TKind, TType> &
  ReactDependencies &
  ReactFunctionInfoBase;

export type ComponentFileVarFunctionComponent = ComponentFileVarReactFunction<
  "component",
  "function"
> &
  FunctionComponentInfo & {
    kind: "component";
  };

export type ComponentFileVarClassComponent = ComponentFileVarReactFunction<
  "component",
  "class"
> &
  ClassComponentInfo & {
    kind: "component";
  };

export type ComponentFileVarComponent =
  | ComponentFileVarFunctionComponent
  | ComponentFileVarClassComponent;

export type ComponentFileVarState = ComponentFileVarReact<"data", "state"> & {
  setter?: string | undefined;
  stateType?: TypeData | undefined;
};

export type DynamicComponentTarget = {
  filePath: string;
  exportName: string | null;
};

export type ComponentFileVarCallHook = ComponentFileVarReact<"data", "hook"> & {
  call: {
    id: string;
    name: string;
    resolvedId?: string | undefined;
    unresolvedWorkspace?: boolean | undefined;
    /**
     * Entity id of the component this hook returns, when the hook is a loader
     * whose `import()` target is statically visible (`useOnDemandComponent`).
     */
    componentId?: string | undefined;
    /** Loader target recorded during traversal, resolved once exports exist. */
    dynamicComponent?: DynamicComponentTarget | undefined;
  };
};

export type ComponentFileVarRef = ComponentFileVarReact<"data", "ref"> & {
  defaultData: PropDataType;
};

/**
 * A variable initialized from `useContext(SomeContext)`. `context` is the name
 * of the context argument when it can be resolved, e.g. "MyContext".
 */
export type ComponentFileVarContext = ComponentFileVarReact<
  "data",
  "context"
> & {
  context?: string | undefined;
};

export type ComponentFileVarHook = ComponentFileVarReactFunction<
  "hook",
  "function"
> &
  HookInfo & {
    kind: "hook";
  };

export type ComponentFileVarCallback =
  ComponentFileVarReactWithCallback<"callback"> & ReactDependencies;

export type MemoFileVarHook = ComponentFileVarReactWithCallback<"memo"> &
  ReactDependencies;

export type ComponentFileVarNormalBase<TType extends VarType> = ComponentLoc &
  ComponentFileVarBase<TType, "normal"> & {
    kind: "normal";
  };

export type ComponentFileVarNormalFunction = ComponentFileVarNormalBase<
  "function" | "class"
> &
  ComponentFileVarBaseTypeFunction<"normal">;
export type ComponentFileVarNormalData = ComponentFileVarNormalBase<"data"> &
  ComponentFileVarBaseTypeData<"normal">;

export type ComponentFileVarNormal =
  | ComponentFileVarNormalFunction
  | ComponentFileVarNormalData;

export interface ComponentFileVarJSX extends ComponentFileVarBase<
  "jsx",
  "normal"
> {
  type: "jsx";
  render: ComponentInfoRender | null;
  srcId?: string | undefined;
}

export type ComponentFileVarClass = ComponentFileVarBaseTypeData<
  "class",
  "data"
> & {
  var: Record<string, ComponentFileVar>;
  scope: VariableScope;
  superClass?: { id?: string; name: string } | undefined;
};

export type ComponentFileVarMethod = ComponentFileVarBaseTypeFunction<
  "method",
  "function"
>;

export type ComponentFileVarProperty = ComponentFileVarBaseTypeData<
  "property",
  "data"
>;

export type ComponentFileVarFunction =
  ComponentFileVarBaseTypeFunction<"normal"> & {
    kind: "normal";
  };

export type ComponentFileVar =
  | ComponentFileVarComponent
  | ComponentFileVarState
  | ComponentFileVarCallHook
  | ComponentFileVarRef
  | ComponentFileVarContext
  | ComponentFileVarNormal
  | ComponentFileVarHook
  | ComponentFileVarCallback
  | MemoFileVarHook
  | ComponentFileVarFunction
  | ComponentFileVarJSX
  | ComponentFileVarClass
  | ComponentFileVarMethod
  | ComponentFileVarProperty;

export type IResolveAddRender = {
  type: "comAddRender";
  fileName: string;
  tag: string;
  dependency: ComponentInfoRenderDependency[];
  loc: VariableLoc;
  kind?: ComponentInfoRender["kind"] | undefined;
  parentId?: string | undefined;
  srcId?: string | undefined;
  instanceId?: string | undefined;
};
export type IResolveAddHook = {
  type: "comAddHook";
  name: string;
  fileName: string;
  hook: string;
  loc: VariableLoc;
  parentId?: string | undefined;
};

export type IResolveCallHook = {
  type: "comResolveCallHook";
  fileName: string;
  loc: VariableLoc;
  id: string;
  hook: string;
};

export type IResolveTsType = {
  type: "tsType";
  fileName: string;
  id: string;
};

export type IResolveComPropsTsType = {
  type: "comPropsTsType";
  fileName: string;
  id: string;
};

export type IResolveComClassStateTsType = {
  type: "comClassStateTsType";
  fileName: string;
  id: string;
};

export type IResolveCrossPackageImport = {
  type: "crossPackageImport";
  fileName: string;
  source: string;
  localName: string;
  importedName: string | null;
  importType: ComponentFileImport["type"];
  importKind: ComponentFileImport["importKind"];
  message?: string | undefined;
};

export interface StateMetadata {
  setter?: string;
  stateType?: TypeData;
}

export interface CallHookMetadata {
  call: {
    id: string;
    name: string;
    resolvedId?: string;
    unresolvedWorkspace?: boolean;
    componentId?: string;
    dynamicComponent?: DynamicComponentTarget;
  };
}

export interface RefMetadata {
  defaultData: PropDataType;
}

export interface ContextMetadata {
  context?: string | undefined;
}

export interface HookMetadata extends HookInfo, FunctionMetadata {}

export interface CallbackMetadata extends ReactDependencies, HookMetadata {
  scope: VariableScope;
  async?: boolean;
}

export interface MemoMetadata extends ReactDependencies, HookMetadata {
  scope: VariableScope;
  async?: boolean;
}

export interface FunctionMetadata {
  params: PropData[];
  returnType?: TypeData;
  async?: boolean;
  generator?: boolean;
}

export interface ClassMetadata {
  superClass?: { id?: string; name: string };
}

export interface JSXMetadata {
  srcId?: string;
}

export interface ComponentMetadata extends ComponentInfoBase, HookMetadata {
  componentType: "Function" | "Class";
  propType?: TypeData;
  stateType?: TypeData; // For class components
}

export type EntityMetadata =
  | StateMetadata
  | CallHookMetadata
  | RefMetadata
  | ContextMetadata
  | HookMetadata
  | CallbackMetadata
  | MemoMetadata
  | FunctionMetadata
  | ClassMetadata
  | JSXMetadata
  | ComponentMetadata
  | Record<string, unknown>;


export type ComponentDBResolve =
  | IResolveAddRender
  | IResolveAddHook
  | IResolveCallHook
  | IResolveTsType
  | IResolveComPropsTsType
  | IResolveComClassStateTsType
  | IResolveCrossPackageImport;

export type ComponentFile = {
  path: string;
  fingerPrint: string;
  hash: string;
  import: Record<string, ComponentFileImport>;
  export: Record<string, ComponentFileExport>;
  starExports: string[];
  defaultExport: string | null;
  tsTypes: Record<string, TypeDataDeclare>;
  var: Record<string, ComponentFileVar>;
  blockScopes?: ComponentFileBlockScope[] | undefined;
  relations?: ComponentRelation[] | undefined;
  package_id?: string | undefined;
  entryPoint?: EntryPoint | undefined;
};
