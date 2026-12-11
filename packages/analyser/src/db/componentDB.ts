import assert from "assert";
import type {
  ComponentFileImport,
  DataEdge,
  ComponentFileExport,
  EntryPoint,
  JsonData,
  ComponentFileVar,
  ComponentFileVarDependency,
  ComponentInfoRenderDependency,
  VariableLoc,
  ComponentInfoRender,
  ComponentFileVarHook,
  EffectInfo,
  TypeDataDeclareInterface,
  TypeDataDeclareType,
  ComponentFile,
  Memo,
  RefData,
  VariableName,
  VarKind,
  FunctionReturn,
  ComponentDBResolve,
  ComponentRelation,
  UsageOccurrence,
  ComponentFileVarClass,
  ComponentFileVarMethod,
  ComponentFileVarBaseTypeFunction,
  ComponentFileVarProperty,
  ComponentFileVarNormal,
  ComponentFileVarState,
  ComponentFileVarFunctionComponent,
  ComponentFileVarClassComponent,
  TypeData,
  PropData,
  PropDataType,
  ComponentFileVarJSX,
  VariableScope,
  ComponentFileVarCallback,
  MemoFileVarHook,
} from "@nexiq/shared";
import { FileDB } from "./fileDB.ts";
import type { File } from "./fileDB.ts";
import type { PackageJson } from "./packageJson.ts";
import fs from "fs";
import path from "path";
import {
  ClassComponentVariable,
  FunctionComponentVariable,
} from "./variable/component.ts";
import { DataVariable } from "./variable/dataVariable.ts";
import { JSXVariable } from "./variable/jsx.ts";
import type { Variable } from "./variable/variable.ts";
import {
  isComponentVariable,
  isBaseFunctionVariable,
  isCallHookVariable,
  isJSXVariable,
  isReactFunctionVariable,
  isClassComponentVariable,
} from "./variable/type.ts";
import { HookVariable } from "./variable/hook.ts";
import { FunctionVariable } from "./variable/functionVariable.ts";
import { ClassVariable } from "./variable/classVariable.ts";
import { getDeterministicId } from "../utils/hash.ts";
import { MemoVariable } from "./variable/memo.ts";
import { CallbackVariable } from "./variable/callbackVariable.ts";
import { getVariableNameKey } from "../analyzer/pattern.ts";
import type { ReactFunctionVariable } from "./variable/reactFunctionVariable.ts";
import { SqliteDB } from "./sqlite.ts";
import { PropertyVariable } from "./variable/propertyVariable.ts";
import { MethodVariable } from "./variable/methodVariable.ts";
import { StateVariable } from "./variable/stateVariable.ts";
import { resolvePath } from "../utils/path.ts";
import { VariableRegistry } from "./variable/registry.ts";
import { TsConfigManager } from "../tsconfig.ts";

VariableRegistry.MemoVariable = MemoVariable;
VariableRegistry.CallbackVariable = CallbackVariable;

export type ComponentDBOptions = {
  packageJson: PackageJson;
  viteAliases: Record<string, string>;
  dir: string;
  sqlite: SqliteDB | undefined;
  tsConfigManager?: TsConfigManager | undefined;
  tsConfigBaseUrl?: string | undefined;
  /**
   * Every project path (`/src/App.tsx` key form) the analyser will persist.
   * Import probes are confirmed against this set so a case-insensitive
   * filesystem cannot turn `./lazy` into `/src/lazy.tsx` while the analysed
   * key is `/src/Lazy.tsx`.
   */
  knownFilePaths?: ReadonlySet<string> | undefined;
};

const IMPORT_CACHE_MAX = 200_000;

type ReExportRelationData = { name?: unknown };

function getReExportName(relation: ComponentRelation): string | null {
  const data = relation.data_json;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return null;
  }
  const name = (data as ReExportRelationData).name;
  return typeof name === "string" ? name : null;
}

export class ComponentDB {
  private edges: DataEdge[];
  private files: FileDB;
  public sqlite: SqliteDB | undefined;

  private resolveTasks: ComponentDBResolve[];
  private unresolvedResolveTasks: ComponentDBResolve[];
  private typesToResolve: Set<string>;

  private isResolve = false;

  private packageJson: PackageJson;
  private viteAliases: Record<string, string>;
  private tsConfigManager: TsConfigManager | undefined;
  private tsConfigBaseUrl: string | undefined;
  private knownFilePaths: ReadonlySet<string>;
  /** Lazily built lowercase → key lookup; null marks an ambiguous key. */
  private foldedFilePaths: Map<string, string | null> | undefined;

  private importFileNameCache = new Map<string, string>();

  private dir: string;

  private jsxStack: string[] = [];
  private renderInstanceStack: (string | undefined)[] = [];
  private jsxParamScopes: Map<string, ComponentInfoRenderDependency[]>[] = [];

  constructor(options: ComponentDBOptions) {
    this.edges = [];
    this.files = new FileDB(options.dir, options.packageJson);

    this.resolveTasks = [];
    this.unresolvedResolveTasks = [];
    this.typesToResolve = new Set();

    this.packageJson = options.packageJson;
    this.viteAliases = options.viteAliases;
    this.tsConfigManager = options.tsConfigManager;
    this.tsConfigBaseUrl = options.tsConfigBaseUrl;
    this.knownFilePaths = options.knownFilePaths ?? new Set();

    this.dir = options.dir;
    this.sqlite = options.sqlite;
  }

  public clearStack() {
    this.jsxStack = [];
    this.renderInstanceStack = [];
    this.jsxParamScopes = [];
  }

  /**
   * The `.map` visitor pushes the callback's parameter → iterated-expression
   * linkage here for the duration of the map call, so JSX inside the callback
   * can resolve parameters (including nested maps) back to prop origins.
   */
  public pushJSXParamScope(scope: Map<string, ComponentInfoRenderDependency[]>) {
    this.jsxParamScopes.push(scope);
  }

  public popJSXParamScope() {
    return this.jsxParamScopes.pop();
  }

  public getJSXParamDependency(
    name: string,
  ): ComponentInfoRenderDependency | undefined {
    for (let i = this.jsxParamScopes.length - 1; i >= 0; i--) {
      const deps = this.jsxParamScopes[i]!.get(name);
      if (deps && deps.length > 0) return deps[0];
    }
    return undefined;
  }

  public pushJSX(id: string) {
    this.jsxStack.push(id);
  }

  public popJSX() {
    return this.jsxStack.pop();
  }

  public getCurrentJSX() {
    return this.jsxStack[this.jsxStack.length - 1];
  }

  public pushRenderInstance(id: string | undefined) {
    this.renderInstanceStack.push(id);
  }

  public popRenderInstance() {
    return this.renderInstanceStack.pop();
  }

  public getCurrentRenderInstance() {
    return this.renderInstanceStack[this.renderInstanceStack.length - 1];
  }

  public getResolveTasks() {
    return [...this.resolveTasks];
  }

  public addResolveTasks(tasks: ComponentDBResolve[]) {
    this.resolveTasks.push(...tasks);
  }

  public addFunctionComponent(
    fileName: string,
    component: Omit<
      ComponentFileVarFunctionComponent,
      "id" | "kind" | "states" | "hash" | "file"
    >,
    declarationKind?:
      | "const"
      | "let"
      | "var"
      | "using"
      | "await using"
      | undefined,
  ) {
    const file = this.files.get(fileName)!;
    const nameKey = getVariableNameKey(component.name);
    const id = getDeterministicId(file.path, nameKey);

    const v = new FunctionComponentVariable(
      {
        id,
        ...component,
        states: [],
        declarationKind,
      },
      file,
    );

    const variableId = this.files.addVariable(fileName, v);

    if (component.propType) {
      this.resolveTasks.push({
        type: "comPropsTsType",
        fileName,
        id: variableId,
      });
    }

    return variableId;
  }

  public addClassComponent(
    fileName: string,
    component: Omit<
      ComponentFileVarClassComponent,
      "id" | "kind" | "states" | "hash" | "file"
    >,
    declarationKind?:
      | "const"
      | "let"
      | "var"
      | "using"
      | "await using"
      | undefined,
  ) {
    const file = this.files.get(fileName)!;
    const nameKey = getVariableNameKey(component.name);
    const id = getDeterministicId(file.path, nameKey);

    assert(
      component.name.type === "identifier",
      "Class name should be an identifier",
    );

    const existingId = file.getVariableID(component.name.name);
    if (existingId) {
      const existing = file.var.get(existingId);
      if (existing && isClassComponentVariable(existing)) {
        return existing.id;
      }
    }

    const v = new ClassComponentVariable(
      {
        id,
        ...component,
        states: [],
        declarationKind,
      },
      file,
    );

    const insertedId = file.addVariable(v);

    if (component.propType) {
      this.resolveTasks.push({
        type: "comPropsTsType",
        fileName,
        id: insertedId,
      });
    }

    if (component.stateType) {
      this.resolveTasks.push({
        type: "comClassStateTsType",
        fileName,
        id: insertedId,
      });
    }

    return insertedId;
  }

  public addStateVariable(
    fileName: string,
    componentId: string,
    stateName: string,
    loc: VariableLoc,
    stateType?: TypeData,
  ) {
    const file = this.files.get(fileName);
    file.addStateVariable(componentId, stateName, loc, stateType);
  }

  public addRefVariable(
    fileName: string,
    componentId: string,
    refName: string,
    loc: VariableLoc,
    defaultData: PropDataType,
  ) {
    const file = this.files.get(fileName);
    file.addRefVariable(componentId, refName, loc, defaultData);
  }

  public addJSXVariable(
    fileName: string,
    jsx: Omit<
      ComponentFileVarJSX,
      "id" | "kind" | "type" | "hash" | "file" | "render" | "children"
    >,
    declarationKind?:
      | "const"
      | "let"
      | "var"
      | "using"
      | "await using"
      | undefined,
  ) {
    const file = this.files.get(fileName);

    const nameKey = getVariableNameKey(jsx.name);

    const id = this.files.addVariable(
      fileName,
      new JSXVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...jsx,
          render: null,
          declarationKind,
        },
        file,
      ),
    );

    const currentJSX = this.getCurrentJSX();
    if (currentJSX) {
      this.addVariableDependency(fileName, currentJSX, {
        id,
        name: nameKey,
      });
    }

    return id;
  }

  public addHook(
    fileName: string,
    variable: Omit<
      ComponentFileVarHook,
      "id" | "kind" | "var" | "children" | "states" | "hash" | "file"
    >,
    declarationKind?:
      | "const"
      | "let"
      | "var"
      | "using"
      | "await using"
      | undefined,
  ) {
    const file = this.files.get(fileName);

    const nameKey = getVariableNameKey(variable.name);

    return this.files.addVariable(
      fileName,
      new HookVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...variable,
          states: [],
          declarationKind,
        },
        file,
      ),
    );
  }

  public addVariable(
    fileName: string,
    variable: Omit<
      ComponentFileVar,
      "id" | "kind" | "var" | "children" | "file" | "hash" | "components"
    >,
    kind: VarKind = "normal",
    declarationKind:
      | "const"
      | "let"
      | "var"
      | "using"
      | "await using" = "const",
  ) {
    const file = this.files.get(fileName);

    const nameKey = getVariableNameKey(variable.name);

    let v: Variable | undefined;
    if (kind === "class") {
      v = new ClassVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...variable,
          declarationKind,
        } as unknown as Omit<
          ComponentFileVarClass,
          "var" | "type" | "kind" | "file" | "hash"
        >,
        file,
      );
    } else if (kind === "method") {
      v = new MethodVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...variable,
          declarationKind,
        } as unknown as Omit<
          ComponentFileVarMethod,
          "var" | "components" | "type" | "kind" | "file" | "hash"
        >,
        file,
      );
    } else if (kind === "property") {
      v = new PropertyVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...variable,
          declarationKind,
        } as unknown as Omit<
          ComponentFileVarProperty,
          "kind" | "type" | "file" | "hash"
        >,
        file,
      );
    } else if (kind === "memo") {
      v = new MemoVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...(variable as Omit<MemoFileVarHook, "id">),
          reactDeps: (variable as MemoFileVarHook).reactDeps || [],
          declarationKind,
        },
        file,
      );
    } else if (kind === "callback") {
      v = new CallbackVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...(variable as Omit<ComponentFileVarCallback, "id">),
          reactDeps: (variable as ComponentFileVarCallback).reactDeps || [],
          declarationKind,
        },
        file,
      );
    } else if (variable.type === "function") {
      v = new FunctionVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...variable,
          declarationKind,
        } as unknown as Omit<
          ComponentFileVarBaseTypeFunction<"normal">,
          "var" | "components" | "file" | "hash"
        >,
        file,
      );
    } else if (variable.type === "class") {
      v = new ClassVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...variable,
          declarationKind,
        } as unknown as Omit<
          ComponentFileVarClass,
          "var" | "type" | "kind" | "file" | "hash"
        >,
        file,
      );
    } else if (kind === "state") {
      v = new StateVariable(
        {
          id: getDeterministicId(fileName, nameKey),
          ...variable,
          declarationKind,
          setter: "setState",
        } as unknown as Omit<
          ComponentFileVarState,
          "kind" | "file" | "type" | "hash"
        >,
        file,
      );
    } else if (variable.type === "data") {
      v = new DataVariable(
        {
          id: getDeterministicId(fileName, nameKey, `${variable.loc.line}:${variable.loc.column}`),
          ...variable,
          kind,
          declarationKind,
          type: "data",
        } as unknown as Omit<
          ComponentFileVarNormal,
          "kind" | "var" | "children" | "file" | "hash"
        > & { kind?: VarKind },
        file,
      );
    }

    assert(v != null, "Variable not found");

    return this.files.addVariable(fileName, v);
  }

  public addVariableDependency(
    fileName: string,
    parent: string,
    dependency: ComponentFileVarDependency,
  ) {
    this.files.addVariableDependency(fileName, parent, dependency);
  }

  public comAddState(
    name: string,
    loc: VariableLoc,
    fileName: string,
    state: Parameters<ReactFunctionVariable["addState"]>[0],
  ) {
    const component = this.files.getReactFunctionFromLoc(fileName, loc);

    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    return component.addState(state);
  }

  public comAddCallHook(
    loc: VariableLoc,
    fileName: string,
    callHook: Parameters<ReactFunctionVariable["addCallHook"]>[0],
    isReact = false,
  ) {
    const component = this.files.getReactFunctionFromLoc(fileName, loc);

    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    const id = this.files.addCallHook(fileName, loc, callHook);

    // The file-level lookup resolves the loc to the deepest function, which can
    // be a plain helper (not a component) while the loc walk above reached the
    // enclosing component. No hook variable was recorded in that case, so there
    // is nothing to resolve.
    if (id === "no-parent") return id;

    const hookName = callHook.call.name;
    const comImport = this.files.getImport(fileName, hookName);

    // A React builtin called as a member expression (`React.useId()`) has no
    // per-name import entry; the visitor already knows it is React, so there is
    // nothing in the workspace to resolve.
    if (!isReact && comImport?.source !== "react") {
      if (
        comImport &&
        this.isWorkspaceDependencyImport(comImport.source, fileName)
      ) {
        const v = component.var.get(id);
        if (v && isCallHookVariable(v)) {
          v.call.unresolvedWorkspace = true;
        }
        return id;
      }

      const resolvedTarget = this.getResolvedHookTarget(fileName, hookName);

      if (resolvedTarget?.hookId) {
        const v = component.var.get(id);
        if (v && isCallHookVariable(v)) {
          v.call.id = resolvedTarget.hookId;
          if (resolvedTarget.resolvedId) {
            v.call.resolvedId = resolvedTarget.resolvedId;
          }
          if (resolvedTarget.unresolvedWorkspace) {
            v.call.unresolvedWorkspace = true;
          }
        }
      } else {
        if (this.isResolve) return id;

        this.addResolveTask({
          type: "comResolveCallHook",
          fileName,
          loc,
          id,
          hook: hookName,
        });
      }
    }

    return id;
  }

  public comAddContext(
    loc: VariableLoc,
    fileName: string,
    context: Parameters<ReactFunctionVariable["addContext"]>[0],
  ) {
    const component = this.files.getReactFunctionFromLoc(fileName, loc);

    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    return this.files.addContext(fileName, loc, context);
  }

  public comAddProp(loc: VariableLoc, fileName: string, prop: PropData) {
    const component = this.files.getReactFunctionFromLoc(fileName, loc);

    if (component == null || !isReactFunctionVariable(component)) return;

    if (!component.props.some((p) => p.name === prop.name)) {
      component.props.push(prop);
    }
  }

  /**
   * Record an accessed prop: a `prop` entity owned by the enclosing component
   * plus a usage-read relation from that entity to the component. The relation
   * is what getFieldAccesses-style queries and render dependency resolution
   * (File#getDependenciesIds) use to connect a prop name to its entity.
   */
  public comAddPropUsage(
    fileName: string,
    loc: VariableLoc,
    prop: Omit<PropData, "id">,
    extras: {
      accessPath?: string[] | undefined;
      isOptional?: boolean | undefined;
      displayLabel?: string | undefined;
    } = {},
  ): string | undefined {
    const component = this.files.getReactFunctionFromLoc(fileName, loc);
    if (component == null || !isReactFunctionVariable(component)) {
      return undefined;
    }

    const id = `${component.id}:prop:${prop.name}`;
    this.comAddProp(loc, fileName, { ...prop, id });

    const file = this.files.get(fileName);
    if (!file) return id;

    const ownerKind = component.kind;
    const occurrence: UsageOccurrence = {
      usageId: getDeterministicId(
        fileName,
        component.id,
        id,
        "usage-read",
        `${loc.line}:${loc.column}`,
        JSON.stringify(extras),
      ),
      filePath: fileName,
      line: loc.line,
      column: loc.column,
      ownerId: component.id,
      ownerKind,
      accessPath: extras.accessPath,
      isOptional: extras.isOptional,
      isComputed: false,
      displayLabel: extras.displayLabel ?? prop.name,
    };

    const relation: ComponentRelation = {
      from_id: id,
      to_id: component.id,
      kind: "usage-read",
      line: loc.line,
      column: loc.column,
      data_json: occurrence,
    };

    const exists = file.relations.some(
      (existing) =>
        existing.from_id === relation.from_id &&
        existing.to_id === relation.to_id &&
        existing.kind === relation.kind &&
        existing.line === relation.line &&
        existing.column === relation.column,
    );
    if (!exists) {
      file.addRelation(relation);
    }

    return id;
  }

  public comAddRef(
    loc: VariableLoc,
    fileName: string,
    ref: Omit<RefData, "id"> & { name: VariableName },
  ) {
    const component = this.files.getReactFunctionFromLoc(fileName, loc);

    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    return component.addRef(ref).id;
  }

  public comAddMemo(
    loc: VariableLoc,
    fileName: string,
    memo: Omit<Memo, "id"> & { name: VariableName },
  ) {
    return this.files.addMemo(fileName, loc, memo);
  }

  public comAddCallback(
    loc: VariableLoc,
    fileName: string,
    callback: Omit<Memo, "id"> & { name: VariableName },
  ) {
    return this.files.addCallback(fileName, loc, callback);
  }

  private isWorkspaceDependencyImport(source: string, fileName: string) {
    // `ImportDeclaration` stores the resolved target, so an import of another
    // workspace package arrives as a relative path (`../sdk/src/index.ts`)
    // instead of its package name. Such a path leaves this package and can
    // only be resolved during the workspace merge.
    if (source.startsWith(".")) {
      const packageDir = path.resolve(this.dir);
      const resolvedSource = path.resolve(packageDir, source);
      return (
        resolvedSource !== packageDir &&
        !resolvedSource.startsWith(`${packageDir}${path.sep}`)
      );
    }

    const rawPackageName =
      typeof this.packageJson.rawData.name === "string"
        ? this.packageJson.rawData.name
        : undefined;
    const currentScope = rawPackageName?.startsWith("@")
      ? rawPackageName.split("/")[0]
      : undefined;
    const sourceScope = source.startsWith("@")
      ? source.split("/")[0]
      : undefined;
    const resolvedFileName = fileName.startsWith("/")
      ? path.join(this.dir, fileName)
      : resolvePath(this.dir, fileName);

    return (
      currentScope != null &&
      sourceScope === currentScope &&
      this.packageJson.isDependency(source, resolvedFileName)
    );
  }

  private getResolvedHookTarget(fileName: string, hookName: string) {
    const exportInfo = this._getExportId(fileName, hookName);
    if (exportInfo) {
      return {
        hookId: exportInfo.id,
        resolvedId: exportInfo.resolvedId,
        unresolvedWorkspace: exportInfo.unresolvedWorkspace ? true : undefined,
      };
    }

    const hookId = this.getVariableID(hookName, fileName);
    if (hookId) {
      return {
        hookId,
        resolvedId: undefined,
        unresolvedWorkspace: undefined,
      };
    }

    const comImport = this.files.getImport(fileName, hookName);
    if (
      comImport &&
      this.isWorkspaceDependencyImport(comImport.source, fileName)
    ) {
      return {
        hookId: comImport.localName,
        resolvedId: comImport.resolvedId,
        unresolvedWorkspace: comImport.unresolvedWorkspace ?? true,
      };
    }

    // A hook read from a dynamically imported module has no static import
    // entry: `const m = await import("./mod")`, a destructured binding, or an
    // object spread. The relation records the module, so resolve the name
    // against its exports when exactly one target provides it.
    const dynamicExport = this.resolveDynamicHookExport(fileName, hookName);
    if (dynamicExport) {
      return {
        hookId: dynamicExport,
        resolvedId: undefined,
        unresolvedWorkspace: undefined,
      };
    }

    return null;
  }

  private resolveDynamicHookExport(
    fileName: string,
    hookName: string,
  ): string | undefined {
    const sourceFile = this.files.get(fileName);
    const matches = new Set<string>();
    for (const relation of sourceFile.relations) {
      if (relation.kind !== "dynamic-import") continue;
      if (!this.files.has(relation.to_id)) continue;
      const id = this.files.get(relation.to_id).getExport(
        {
          localName: hookName,
          importedName: hookName,
          source: relation.to_id,
          type: "named",
          importKind: "value",
        },
        this.files,
      );
      if (id) matches.add(id);
    }
    return matches.size === 1 ? [...matches][0] : undefined;
  }

  /**
   * Whether a hook call can still resolve. Every file is fully traversed
   * before resolve() runs, so a name with no import, no binding and no
   * dynamically imported definition is a value produced by another hook and
   * will never gain a target.
   */
  private hasHookSource(fileName: string, hookName: string): boolean {
    const file = this.files.get(fileName);
    if (file.import.get(hookName)) return true;
    if (file.var.getByName(hookName)) return true;
    return this.resolveDynamicHookExport(fileName, hookName) !== undefined;
  }

  private _getExportId(
    fileName: string,
    name: string,
  ): {
    id: string;
    isDependency: boolean;
    resolvedId?: string | undefined;
    unresolvedWorkspace?: boolean | undefined;
  } | null {
    const comImport = this.files.getImport(fileName, name);
    if (!comImport) return null;

    const isDependency = this.isDependency(comImport.source, fileName);
    if (isDependency) {
      return {
        id: comImport.localName,
        isDependency: true,
        resolvedId: comImport.resolvedId,
        unresolvedWorkspace:
          comImport.unresolvedWorkspace ??
          this.isWorkspaceDependencyImport(comImport.source, fileName),
      };
    }

    // Cross-file workspace resolution only during resolve(): during traversal
    // the serial path's progressive shared DB would resolve references based on
    // which files happened to be processed earlier, while the parallel per-file
    // workers never have the target loaded. Deferring to resolve() (complete
    // DB, file-order task queue) makes both modes deterministic and identical.
    if (this.isResolve && this.files.has(comImport.source)) {
      const file = this.files.get(comImport.source);
      const id = file.getExport(comImport, this.files);
      if (id) {
        return { id, isDependency: false };
      }
    }

    return null;
  }

  public comAddHook(
    name: string,
    loc: VariableLoc,
    fileName: string,
    hook: string,
    parentId?: string,
  ) {
    const comImport = this.files.getImport(fileName, hook);
    if (comImport?.source === "react") return;

    const exportInfo = this._getExportId(fileName, hook);

    if (exportInfo == null) {
      if (this.isResolve) return;

      this.addResolveTask({
        type: "comAddHook",
        name,
        fileName,
        hook,
        loc,
        parentId,
      });
      return;
    }

    const component = this.files.getReactFunctionFromLoc(fileName, loc);
    if (component == null || !isReactFunctionVariable(component)) return;

    if (exportInfo.isDependency && exportInfo.unresolvedWorkspace) {
      return;
    }

    component.addHook(exportInfo.id);

    // Also add as a render so it's searchable as a usage
    this.comAddRender(
      fileName,
      hook,
      [],
      loc,
      "hook",
      parentId,
    );
  }

  public comAddEffect(
    fileName: string,
    loc: VariableLoc,
    effect: Omit<EffectInfo, "id">,
  ) {
    const file = this.files.get(fileName);

    file.addEffect(loc, effect);
  }

  public addBlockScope(fileName: string, scope: VariableScope) {
    const file = this.files.get(fileName);
    file.addBlockScope(scope);
  }

  public comSetReturn(
    fileName: string,
    loc: VariableLoc,
    returnId: FunctionReturn,
  ) {
    const file = this.files.get(fileName);

    file.setReturn(loc, returnId);
  }

  public getVariableID(name: string, fileName: string): string | null {
    const file = this.files.get(fileName);
    if (file == null) {
      return null;
    }

    return file.getVariableID(name);
  }

  public comAddRender(
    fileName: string,
    tag: string,
    dependency: ComponentInfoRenderDependency[],
    loc: VariableLoc,
    kind: ComponentInfoRender["kind"] = "jsx",
    parentId?: string,
    srcIdOverride?: string,
    instanceIdOverride?: string,
  ) {
    // srcId/instanceId may be precomputed by the caller (e.g. JSX attributes
    // created via File.addRender directly). When provided, skip resolution so
    // a deferred re-run attaches the exact same render.
    let srcId = srcIdOverride ?? "";
    let isDependency = false;

    if (!srcIdOverride && (tag === "Fragment" || kind === "loop")) {
      srcId = `${fileName}:${tag}:${loc.line}:${loc.column}`;
    } else {
      const v = this.files.getHookInfoFromLoc(fileName, loc);
      if (v && isBaseFunctionVariable(v)) {
        const resolvedId = v.var.getIdByName(tag);
        if (resolvedId) {
          srcId = resolvedId;
        }
      }

      if (!srcId) {
        srcId = this.getVariableID(tag, fileName) ?? "";
      }

      if (!srcId) {
        const exportInfo = this._getExportId(fileName, tag);
        if (exportInfo) {
          srcId = exportInfo.id;
          isDependency = exportInfo.isDependency;
        }
      }
    }

    const instanceId =
      instanceIdOverride ??
      getDeterministicId(
        `${fileName}-${tag}-${loc.line}-${loc.column}`,
      );

    if (!srcId) {
      if (tag && tag[0] === tag[0]?.toLowerCase()) {
        srcId = `${fileName}:${tag}:${loc.line}:${loc.column}`;
      } else if (tag && tag.includes(".")) {
        srcId = getDeterministicId(tag);
      } else {
        if (!this.isResolve) {
          this.addResolveTask({
            type: "comAddRender",
            fileName: fileName,
            tag,
            dependency,
            loc,
            parentId,
          });
          return instanceId;
        }

        // The tag looks like a component but nothing in the file, its scope or
        // its exports resolves it. Keep a stable placeholder target instead of
        // storing an empty srcId, which produced empty ids in render relations.
        if (tag) {
          srcId = `unresolved:${tag}`;
        }
      }
    }

    const renderID = this.files.addRender(
      fileName,
      srcId,
      instanceId,
      tag,
      dependency,
      isDependency,
      loc,
      kind,
      parentId,
    );

    if (!renderID) {
      if (!this.isResolve) {
        this.addResolveTask({
          type: "comAddRender",
          fileName: fileName,
          tag,
          dependency,
          loc,
          parentId,
          srcId: srcIdOverride,
          instanceId: instanceIdOverride,
        });
      }
    }

    if (renderID && tag.includes(".")) {
      const baseName = tag.split(".")[0]!;
      const baseId = this.getVariableID(baseName, fileName);
      if (baseId) {
        const file = this.files.get(fileName);
        if (file) {
          file.relations.push({
            from_id: baseId,
            to_id: srcId,
            kind: "usage-read",
            line: loc.line,
            column: loc.column,
            data_json: null,
          });
        }
      }
    }

    return instanceId;
  }

  public addFile(file: string, cache?: ComponentFile) {
    return this.files.add(file, cache);
  }

  public replaceFile(file: string, data: ComponentFile) {
    this.files.replace(file, data);
  }

  public removeFile(file: string) {
    this.files.remove(file);
  }

  public hasMatchingContent(fileName: string, hash: string) {
    return this.files.hasMatchingContent(fileName, hash);
  }

  public getBlockedVars(fileName: string) {
    return this.files.getBlockedVars(fileName);
  }

  public loadBlockedVars(
    fileName: string,
    blockedVars: Record<string, Record<string, ComponentFileVar>>,
  ) {
    this.files.loadBlockedVars(fileName, blockedVars);
  }

  public setEntryPoint(fileName: string, entryPoint: EntryPoint) {
    this.files.setEntryPoint(fileName, entryPoint);
  }

  public getFile(fileName: string) {
    return this.files.get(fileName);
  }

  public getFiles(): Iterable<File> {
    return this.files.getFiles();
  }

  public fileAddImport(fileName: string, fileImport: ComponentFileImport) {
    this.files.addImport(fileName, fileImport);
  }

  public fileAddReExport(
    fileName: string,
    data: {
      name: string;
      importedName: string;
      source: string;
      line: number;
      column: number;
    },
  ) {
    this.files.addReExport(fileName, data);
  }

  public fileAddExport(
    fileName: string,
    fileExport: Omit<ComponentFileExport, "id">,
  ) {
    this.files.addExport(fileName, fileExport);
  }

  public fileAddStarExport(fileName: string, source: string) {
    this.files.addStarExport(fileName, source);
  }

  public fileAddTsTypes(
    fileName: string,
    type:
      | Omit<TypeDataDeclareInterface, "id">
      | Omit<TypeDataDeclareType, "id">,
  ) {
    const typeDeclare = this.files.addTsTypes(fileName, type);

    const file = this.files.get(fileName);
    if (!this.files.resolveTsTypeID(typeDeclare, file)) {
      this.addResolveTask({
        type: "tsType",
        fileName,
        id: typeDeclare.id,
      });
    }
  }

  private _getValues<T>(collection: Map<string, T> | Record<string, T>) {
    if (collection instanceof Map) {
      return collection.values();
    }
    if (collection && typeof collection === "object") {
      return Object.values(collection || {});
    }
    return [];
  }

  private _resolveDependency(
    variable: Variable,
    parent?: string,
    visited: Set<string> = new Set(),
  ) {
    if (visited.has(variable.id)) return;
    visited.add(variable.id);

    const resolveRenders = (
      render: ComponentInfoRender | null,
      pId?: string,
    ) => {
      if (!render) return;
      const isTag =
        (render.tag && render.tag[0] === render.tag[0]?.toLowerCase()) ||
        render.tag === "Fragment";
      const targetId = render.srcId ?? render.id;
      if (
        targetId &&
        targetId !== "" &&
        !render.isDependency &&
        pId != null &&
        !isTag
      ) {
        this.edges.push({
          from: targetId,
          to: pId,
          label: "render",
          line: render.loc.line,
          column: render.loc.column,
        });
      }

      if (render.children) {
        for (const child of Object.values(render.children)) {
          resolveRenders(child, pId);
        }
      }
    };

    if (isComponentVariable(variable)) {
      if (variable.return) {
        let returnData = variable.return;
        if (typeof returnData === "string") {
          const v = this.files
            .get(variable.file.path)
            .var.get(returnData, true);
          if (v && isJSXVariable(v)) {
            returnData = v.getData();
          }
        }

        if (typeof returnData !== "string" && returnData.type === "jsx") {
          const returnVar = returnData;
          const isTag =
            (returnVar.render?.tag &&
              returnVar.render.tag[0] ===
                returnVar.render.tag[0]?.toLowerCase()) ||
            returnVar.render?.tag === "Fragment";
          if (returnVar.srcId && returnVar.srcId !== "" && !isTag) {
            this.edges.push({
              from: returnVar.srcId,
              to: variable.id,
              label: "render",
              line: returnVar.loc.line,
              column: returnVar.loc.column,
            });
          }
          resolveRenders(returnVar.render, variable.id);
        } else if (
          typeof returnData !== "string" &&
          returnData.type === "ref"
        ) {
          const ref = returnData;
          let refId: string | null = null;
          if (ref.refType === "named") {
            refId = this.getVariableID(ref.name, variable.file.path);
          } else if (ref.refType === "qualified" && ref.names.length > 0) {
            refId = this.getVariableID(ref.names[0]!, variable.file.path);
          }

          if (refId) {
            this.edges.push({
              from: refId,
              to: variable.id,
              label: "render",
              line: variable.loc.line,
              column: variable.loc.column,
            });

            const targetVar = this.files
              .get(variable.file.path)
              .var.get(refId, true);
            if (targetVar && isJSXVariable(targetVar)) {
              for (const child of Object.values(targetVar.children || {})) {
                resolveRenders(child, variable.id);
              }
            }
          }
        }
      }
    } else if (isBaseFunctionVariable(variable) && variable.kind === "normal") {
      if (variable.return) {
        let returnData = variable.return;
        if (typeof returnData === "string") {
          const v = this.files
            .get(variable.file.path)
            .var.get(returnData, true);
          if (v && isJSXVariable(v)) {
            returnData = v.getData();
          }
        }

        if (typeof returnData !== "string" && returnData.type === "jsx") {
          const returnVar = returnData;
          if (parent != null && parent !== "") {
            this.edges.push({
              from: parent,
              to: returnVar.id,
              label: "render",
              line: returnVar.loc.line,
              column: returnVar.loc.column,
            });
          }
        }
      }
    } else if (isJSXVariable(variable)) {
      if (parent != null && parent !== "") {
        this.edges.push({
          from: parent,
          to: variable.id,
          label: "render",
          line: variable.loc.line,
          column: variable.loc.column,
        });
        // Walk the render tree (identical across modes via serialized data)
        // rather than variable.children, which is only populated when render is
        // set at construction time (reconstruction) and stays empty when it is
        // assigned later during traversal (serial).
        if (variable.render) {
          resolveRenders(variable.render, parent);
        }
      }
    }

    // Handle nested var iteration (Map or Record)
    if (isBaseFunctionVariable(variable)) {
      if (!variable.var || typeof variable.var.values !== "function") {
        return;
      }

      for (const innerVar of variable.var.values()) {
        this._resolveDependency(
          innerVar,
          variable.kind == "component" ? variable.id : parent,
          visited,
        );
      }
    }
  }

  public resolveDependency() {
    for (const file of this.files.getFiles()) {
      for (const variable of file.getVariables()) {
        this._resolveDependency(variable);
      }
    }
  }

  public getEdges(): DataEdge[] {
    const seen = new Set<string>();
    const edges: DataEdge[] = [];
    const push = (edge: DataEdge) => {
      const key = `${edge.label}:${edge.from}:${edge.to}:${edge.line ?? 0}:${edge.column ?? 0}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push(edge);
      }
    };

    for (const edge of this.edges) {
      push(edge);
    }
    for (const file of this.files.getFiles()) {
      for (const edge of file.getEdges()) {
        push(edge);
      }
    }

    // A component loaded through `import()` renders through the hook value, so
    // the hook-variable edge and the loaded-component edge target the same
    // component. Keep one: drop the hook edge only when the component edge
    // exists, so no information is lost.
    const variablesById = new Map<string, Variable>();
    const indexScope = (scope: { values(): Iterable<Variable> }) => {
      for (const v of scope.values()) {
        variablesById.set(v.id, v);
        if (isBaseFunctionVariable(v)) indexScope(v.var);
      }
    };
    for (const file of this.files.getFiles()) {
      indexScope(file.var);
    }
    const renderTargets = new Set(
      edges
        .filter((edge) => edge.label === "render")
        .map((edge) => `${edge.from}@${edge.to}`),
    );

    return edges.filter((edge) => {
      if (edge.label !== "render") return true;
      const source = variablesById.get(edge.from);
      if (!source || !isCallHookVariable(source)) return true;
      const componentId = source.call.componentId;
      return (
        componentId == null ||
        !renderTargets.has(`${componentId}@${edge.to}`)
      );
    });
  }

  public getData(): JsonData {
    return {
      src: resolvePath(this.dir),
      files: this.files.getData(),
      edges: this.getEdges(),
      resolve: this.resolveTasks,
    };
  }

  /** The live FileDB, for streaming per-file serialization without building the files Record. */
  public getFileDB(): FileDB {
    return this.files;
  }

  public addResolveTask(task: ComponentDBResolve) {
    this.resolveTasks.push(task);
  }

  private static RESOLVE_HANDLERS: {
    [K in ComponentDBResolve["type"]]: (
      db: ComponentDB,
      task: Extract<ComponentDBResolve, { type: K }>,
    ) => void | boolean;
  } = {
    comAddRender: (db, task) => {
      db.comAddRender(
        task.fileName,
        task.tag,
        task.dependency,
        task.loc,
        task.kind,
        task.parentId,
        task.srcId,
        task.instanceId,
      );
    },
    comAddHook: (db, task) => {
      db.comAddHook(
        task.name,
        task.loc,
        task.fileName,
        task.hook,
        task.parentId,
      );
    },
    comResolveCallHook: (db, task) => {
      const comImport = db.files.getImport(task.fileName, task.hook);
      if (
        comImport &&
        db.isWorkspaceDependencyImport(comImport.source, task.fileName)
      ) {
        return true;
      }

      const component = db.files.getHookInfoFromLoc(task.fileName, task.loc);
      const resolvedTarget = db.getResolvedHookTarget(task.fileName, task.hook);

      if (resolvedTarget?.unresolvedWorkspace && !resolvedTarget.resolvedId) {
        return true;
      }

      if (component && isReactFunctionVariable(component)) {
        if (resolvedTarget?.hookId) {
          const v = component.var.get(task.id);
          if (v && isCallHookVariable(v)) {
            v.call.id = resolvedTarget.hookId;
            if (resolvedTarget.resolvedId) {
              v.call.resolvedId = resolvedTarget.resolvedId;
            }
            if (resolvedTarget.unresolvedWorkspace) {
              v.call.unresolvedWorkspace = true;
            }
          }
          return true;
        }
      }
      return false;
    },
    tsType: (db, task) => {
      const file = db.files.get(task.fileName);
      const typeDeclare = file.getTypeFromName(task.id);
      if (typeDeclare) {
        if (!db.files.resolveTsTypeID(typeDeclare, file)) {
          return false;
        }
      }
      return true;
    },
    comPropsTsType: (db, task) => {
      return db.files.resolveComPropsTsTypeID(task.id, task.fileName);
    },
    comClassStateTsType: (db, task) => {
      return db.files.resolveComClassStateTsTypeID(task.id, task.fileName);
    },
    crossPackageImport: (_db, _task) => {
      return false;
    },
  };

  public resolve() {
    this.isResolve = true;
    this.files.setResolving(true);
    this.unresolvedResolveTasks = [];

    // Re-exports (and `export default ImportedName`) start as phantom
    // deterministic ids because the target file may not be loaded yet. Every
    // file is loaded before resolve() runs, so redirect them before dependency
    // tasks capture export ids — otherwise render targets keep the phantom id.
    this.resolveExports();
    this.resolveDynamicComponents();

    const maxRetries = 1000;
    let retries = 0;

    while (this.resolveTasks.length > 0 && retries < maxRetries) {
      const prevSize = this.resolveTasks.length;
      const currentTasks = [...this.resolveTasks];
      this.resolveTasks = [];

      for (const task of currentTasks) {
        // Skip workspace-dependency hook tasks immediately — they are
        // unresolvable within this package and should not re-queue.
        if (task.type === "comResolveCallHook") {
          const comImport = this.files.getImport(task.fileName, task.hook);
          if (
            comImport &&
            this.isWorkspaceDependencyImport(comImport.source, task.fileName)
          ) {
            continue;
          }
        }

        const handler = ComponentDB.RESOLVE_HANDLERS[task.type] as (
          db: ComponentDB,
          task: ComponentDBResolve,
        ) => void | boolean;
        if (handler) {
          const result = handler(this, task);
          if (result === false) {
            // A hook read from a local value (`const { store: useX } =
            // React.useContext(...)`, a hook returning a hook) can never
            // resolve; nothing can appear after traversal is complete.
            if (
              task.type === "comResolveCallHook" &&
              !this.hasHookSource(task.fileName, task.hook)
            ) {
              continue;
            }
            this.addResolveTask(task);
          }
        }
      }

      // Stagnation check: if no task was resolved this round, further
      // iterations cannot help — exit early to avoid the 1000-retry spin.
      if (this.resolveTasks.length >= prevSize) {
        break;
      }

      retries++;
    }

    // Any tasks still queued are genuinely unresolvable.
    this.unresolvedResolveTasks = [...this.resolveTasks];

    if (this.unresolvedResolveTasks.length > 0) {
      // Only warn if we actually exhausted retries (a true deep chain),
      // not for the common case where tasks simply cannot be resolved locally.
      if (retries >= maxRetries) {
        console.warn(
          "Resolution interrupted: suspected infinite loop or deep dependency chain in ComponentDB.resolve",
          {
            remainingTasks: this.unresolvedResolveTasks.length,
            taskTypes: [
              ...new Set(this.unresolvedResolveTasks.map((t) => t.type)),
            ],
          },
        );
      }
    }

    this.resolveTasks = [];
    this.isResolve = false;
    this.files.setResolving(false);
    return [...this.unresolvedResolveTasks];
  }

  /**
   * Resolve a file export name to the entity that ultimately defines it,
   * following `export {X} from "./y"` chains and `export default Imported`.
   * Falls back to the file's current (deterministic) export id when the target
   * is outside the analyser's visible file set.
   */
  private resolveExportId(
    file: File,
    name: string,
    visited: Set<string>,
  ): string | null {
    const cacheKey = `${file.path}\u0001${name}`;
    if (visited.has(cacheKey)) return null;
    visited.add(cacheKey);

    const localId = file.getVariableID(name);
    if (localId) return localId;

    const imported = file.import.get(name);
    if (imported) {
      if (this.files.has(imported.source)) {
        const target = this.files.get(imported.source);
        const targetName =
          imported.type === "default"
            ? target.defaultExport
            : imported.importedName;
        if (targetName) {
          const resolved = this.resolveExportId(target, targetName, visited);
          if (resolved) return resolved;
        }

        const viaExport = target.getExport(imported, this.files);
        if (viaExport) return viaExport;
      }

      // Cross-package links are filled in by the workspace phase when
      // available; keep the best id we have.
      if (imported.resolvedId) return imported.resolvedId;
    }

    return file.export[name]?.id ?? null;
  }

  /**
   * A hook that loads a component (`useOnDemandComponent`) records its loader
   * in `call.dynamicComponent` during traversal. Export ids only exist after
   * `resolveExports`, so the target is resolved here, once, before the task
   * loop.
   */
  private resolveDynamicComponents() {
    // `resolveExports` rewrites a re-exported id to the declaring file's id,
    // so the loaded component is not necessarily in the imported file (a
    // barrel re-export). Index every variable once, then resolve against it.
    const ownerPathByVarId = new Map<string, string>();
    for (const file of this.files.getFiles()) {
      this.indexDynamicComponentVars(
        file.path,
        file.var.values(),
        ownerPathByVarId,
      );
    }
    for (const file of this.files.getFiles()) {
      this.resolveDynamicComponentVars(file.var.values(), ownerPathByVarId);
    }
  }

  private indexDynamicComponentVars(
    filePath: string,
    vars: Iterable<Variable>,
    owners: Map<string, string>,
  ) {
    for (const v of vars) {
      owners.set(v.id, filePath);
      if (isBaseFunctionVariable(v)) {
        this.indexDynamicComponentVars(filePath, v.var.values(), owners);
      }
    }
  }

  private resolveDynamicComponentVars(
    vars: Iterable<Variable>,
    owners: Map<string, string>,
  ) {
    for (const v of vars) {
      if (isCallHookVariable(v)) {
        // Recompute on every run: the persisted id goes stale when the loaded
        // export is renamed, moved or removed while the host file is cached.
        v.call.componentId = undefined;
        const spec = v.call.dynamicComponent;
        if (spec && this.files.has(spec.filePath)) {
          const target = this.files.get(spec.filePath);
          const exportName = spec.exportName ?? target.defaultExport;
          const exported = exportName ? target.export[exportName] : undefined;
          const resolvedId = exported?.id;
          const ownerPath =
            resolvedId != null ? owners.get(resolvedId) : undefined;
          const ownerFile = ownerPath ? this.files.get(ownerPath) : undefined;
          const targetVar =
            ownerFile && resolvedId != null
              ? ownerFile.var.get(resolvedId, true)
              : undefined;
          if (resolvedId && targetVar && isComponentVariable(targetVar)) {
            v.call.componentId = resolvedId;
          }
        }
      }

      if (isBaseFunctionVariable(v)) {
        this.resolveDynamicComponentVars(v.var.values(), owners);
      }
    }
  }

  private resolveExports() {
    for (const file of this.files.getFiles()) {
      const resolvedIds = new Map<string, string | null>();

      for (const exported of Object.values(file.export)) {
        const id = this.resolveExportId(file, exported.name, new Set());
        resolvedIds.set(exported.name, id);
        if (id) {
          exported.id = id;
        }
      }

      // Point every re-export edge at the entity that ultimately declares the
      // symbol. The edge is recorded during traversal with a placeholder id
      // because the source file may not have been loaded yet.
      for (const relation of file.relations) {
        if (relation.kind !== "re-export") continue;
        const name = getReExportName(relation);
        if (name === null) continue;
        const resolved = resolvedIds.get(name);
        if (resolved) {
          relation.to_id = resolved;
        }
      }
    }
  }

  public getUnresolvedResolveTasks() {
    return [...this.unresolvedResolveTasks];
  }

  public isDependency(name: string, fileName?: string): boolean {
    return this.packageJson.isDependency(
      name,
      fileName ? resolvePath(this.dir, fileName) : undefined,
    );
  }

  /**
   * Resolve a dynamic `import()` specifier to a project file. Aliases and
   * workspace packages resolve like static imports; a bare external package
   * name is returned unchanged by `getImportFileName` and stays unresolved
   * rather than being guessed into a bogus project path. The result must exist
   * on disk (as an exact file, known extension, or directory index), which
   * keeps the relation pointed at a module the analyser can actually see.
   */
  public resolveDynamicImportTarget(
    name: string,
    fileName: string,
  ): string | undefined {
    const resolved = this.getImportFileName(name, fileName);
    if (!resolved.startsWith("/") || resolved === name) return undefined;
    return this.projectPathExists(resolved) ? resolved : undefined;
  }

  public getImportFileName(name: string, fileName: string) {
    const cacheKey = `${name}\u0001${path.dirname(fileName)}\u0001${
      this.tsConfigManager?.getAllowImportingTsExtensions(fileName) ?? false
    }`;
    const cached = this.importFileNameCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const resolved = this.resolveImportFileName(name, fileName);
    if (this.importFileNameCache.size >= IMPORT_CACHE_MAX) {
      this.importFileNameCache.clear();
    }
    this.importFileNameCache.set(cacheKey, resolved);
    return resolved;
  }

  /**
   * Normalize a project-relative path to the leading-slash form used as the
   * file key (e.g. "components/x" -> "/components/x"). Returns the input
   * unchanged when it points outside the analysed directory.
   */
  private toProjectPath(source: string): string {
    const absolute = path.isAbsolute(source)
      ? path.normalize(source)
      : path.normalize(path.join(this.dir, source));
    const relative = path.relative(this.dir, absolute);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      return source;
    }
    return "/" + relative.split(path.sep).join("/");
  }

  private projectPathExists(source: string): boolean {
    const absBase = path.join(
      this.dir,
      source.startsWith("/") ? "." + source : source,
    );
    if (fs.existsSync(absBase)) return true;

    const sourceExt = path.extname(absBase);
    const stripped = sourceExt ? absBase.slice(0, -sourceExt.length) : absBase;
    const knownExts = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"];
    for (const ext of knownExts) {
      if (fs.existsSync(`${stripped}${ext}`)) return true;
    }
    return false;
  }

  private applyAliases(source: string): string | undefined {
    let matched: string | undefined;
    for (const alias of Object.keys(this.viteAliases)) {
      if (alias === "") continue;
      if (source === alias || source.startsWith(alias + "/")) {
        if (matched === undefined || alias.length > matched.length) {
          matched = alias;
        }
      }
    }
    if (matched === undefined) return undefined;

    const target = this.viteAliases[matched] ?? "";
    const rest = source.slice(matched.length).replace(/^\//, "");
    return this.toProjectPath(rest ? path.join(target, rest) : target);
  }

  private resolveImportFileName(name: string, fileName: string): string {
    let source = name;
    if (source.startsWith(".") || source.startsWith("..")) {
      const fileDir = path.dirname(fileName);
      source = path.join(fileDir, source);
      source = path.normalize(source);
    } else {
      // Explicit aliases (vite `resolve.alias` and tsconfig `paths`) win,
      // including for workspace package names that map to local sources.
      const aliased = this.applyAliases(source);
      if (aliased !== undefined) {
        source = aliased;
      } else if (!this.isDependency(source, fileName)) {
        // tsconfig `baseUrl`: non-relative imports are resolved from it.
        // Only adopt the mapped path when it points at a real project file,
        // otherwise a bare package name (e.g. "react" in a fixture without a
        // package.json dependency entry) would turn into a bogus "/react".
        const candidate =
          this.tsConfigBaseUrl && this.tsConfigBaseUrl !== "."
            ? this.toProjectPath(path.join(this.tsConfigBaseUrl, source))
            : this.toProjectPath(source);
        if (this.projectPathExists(candidate)) {
          source = candidate;
        }
      }
    }

    // Resolve to absolute path for filesystem checks
    const absPath = source.startsWith("/")
      ? path.join(this.dir, "." + source)
      : path.join(this.dir, source);

    // 1. Exact match exists as a file -> return as-is
    if (fs.existsSync(absPath)) {
      if (fs.statSync(absPath).isDirectory()) {
        // Directory: look for index files
        const indexExts = ["tsx", "ts", "jsx", "js"];
        const baseSource = source.replace(/\/?$/, "");
        const known = this.resolveKnownCandidates(
          indexExts.map((ext) => `${baseSource}/index.${ext}`),
        );
        if (known) return known;
        for (const ext of indexExts) {
          const indexPath = path.join(absPath, `index.${ext}`);
          if (fs.existsSync(indexPath)) {
            return `${baseSource}/index.${ext}`;
          }
        }
      } else {
        const known = this.matchKnownFile(source);
        if (known) return known;
        return source;
      }
    }

    // 2. Strip a module extension and try all known extensions. A specifier
    // like `./descriptor.fixture` has an extension-looking suffix that is part
    // of the file name, so only real module extensions are stripped.
    const knownExts = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs"];
    const sourceExt = path.extname(source);
    const isModuleExt = knownExts.includes(sourceExt) || sourceExt === ".json";
    const sourceBase = isModuleExt ? source.slice(0, -sourceExt.length) : source;

    // If allowImportingTsExtensions is true and the source already has
    // a .ts/.tsx extension, don't strip it — the user intended the exact path.
    const isTsExt = sourceExt === ".ts" || sourceExt === ".tsx" || sourceExt === ".mts" || sourceExt === ".cts";
    const allowTs = this.tsConfigManager?.getAllowImportingTsExtensions(fileName) ?? false;
    if (isTsExt && allowTs) {
      return this.matchKnownFile(source) ?? source;
    }

    const absBase = path.join(
      this.dir,
      sourceBase.startsWith("/") ? "." + sourceBase : sourceBase,
    );

    // Check if base path is a directory. Analysed keys decide the answer
    // first, so a differently-cased directory on a case-insensitive volume
    // still resolves to the key the analyser persists.
    const indexExts = ["tsx", "ts", "jsx", "js"];
    const knownIndex = this.resolveKnownCandidates(
      indexExts.map((ext) => `${sourceBase}/index.${ext}`),
    );
    if (knownIndex) return knownIndex;
    if (fs.existsSync(absBase) && fs.statSync(absBase).isDirectory()) {
      for (const ext of indexExts) {
        const indexPath = path.join(absBase, `index.${ext}`);
        if (fs.existsSync(indexPath)) {
          return `${sourceBase}/index.${ext}`;
        }
      }
    }

    // Analysed files win, in the normal extension order: an exact key is
    // preferred across the whole probe sequence before any case-insensitive
    // match, so `./lazy` with both `lazy.ts` and `Lazy.tsx` picks `lazy.ts`
    // regardless of how the filesystem compares names.
    const known = this.resolveKnownCandidates(
      knownExts.map((ext) => `${sourceBase}${ext}`),
    );
    if (known) return known;

    // Files outside the analysed set keep the previous on-disk probe.
    for (const ext of knownExts) {
      const testFile = `${absBase}${ext}`;
      if (fs.existsSync(testFile)) {
        return `${sourceBase}${ext}`;
      }
    }

    return source;
  }

  /**
   * Resolve a set of probe candidates against the analysed file keys, in
   * normal extension order. Exact keys are checked for every candidate before
   * any case-insensitive match, so a same-case file always wins over a
   * differently-cased one. Returns undefined when the analyser does not know
   * any of the candidates.
   */
  private resolveKnownCandidates(
    candidates: readonly string[],
  ): string | undefined {
    if (this.knownFilePaths.size === 0) return undefined;
    for (const candidate of candidates) {
      if (this.knownFilePaths.has(candidate)) return candidate;
    }
    for (const candidate of candidates) {
      const match = this.matchKnownFile(candidate);
      if (match !== undefined) return match;
    }
    return undefined;
  }

  /**
   * Map a probed path onto an analysed key, ignoring case as a last resort,
   * as long as the match is unambiguous: a case-insensitive volume cannot
   * hold both variants, so two analysed keys that differ only in case mean
   * the filesystem path is not authoritative.
   */
  private matchKnownFile(candidate: string): string | undefined {
    // Bare package specifiers are never project file keys; skipping them also
    // keeps the case-fold lookup off the dependency-heavy import path.
    if (this.knownFilePaths.size === 0 || !candidate.startsWith("/")) {
      return undefined;
    }
    if (this.knownFilePaths.has(candidate)) return candidate;

    if (this.foldedFilePaths === undefined) {
      this.foldedFilePaths = new Map();
      for (const known of this.knownFilePaths) {
        const folded = known.toLowerCase();
        this.foldedFilePaths.set(
          folded,
          this.foldedFilePaths.has(folded) ? null : known,
        );
      }
    }
    return this.foldedFilePaths.get(candidate.toLowerCase()) ?? undefined;
  }

  public getVariableFromLoc(fileName: string, loc: VariableLoc) {
    return this.files.getVariableFromLoc(fileName, loc);
  }

  public getVariableIDFromLoc(fileName: string, loc: VariableLoc) {
    const v = this.getVariableFromLoc(fileName, loc);
    return v?.id;
  }

  public getHookInfoFromLoc(fileName: string, loc: VariableLoc) {
    return this.files.getHookInfoFromLoc(fileName, loc);
  }
}
