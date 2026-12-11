import assert from "assert";
import type {
  ComponentFile,
  ComponentFileBlockScope,
  ComponentFileExport,
  ComponentFileImport,
  ComponentFileVar,
  ComponentFileVarComponent,
  ComponentFileVarDependency,
  ComponentInfoRenderDependency,
  ComponentInfoRender,
  DataEdge,
  EffectInfo,
  EntryPoint,
  JsonData,
  Memo,
  TypeData,
  TypeDataArray,
  TypeDataConditional,
  TypeDataConstructor,
  TypeDataDeclare,
  TypeDataFunction,
  TypeDataImport,
  TypeDataIndexAccess,
  TypeDataInfer,
  TypeDataIntrinsic,
  TypeDataLiteralType,
  TypeDataLiteralTypeLiteral,
  TypeDataMapped,
  TypeDataObject,
  TypeDataPredicate,
  TypeDataQuery,
  TypeDataRef,
  TypeDataSymbol,
  TypeDataThis,
  TypeDataTuple,
  TypeDataTypeBodyIntersection,
  TypeDataTypeBodyLiteral,
  TypeDataTypeBodyParathesis,
  TypeDataTypeBodyUnion,
  TypeDataTypeOperator,
  VariableLoc,
  VariableName,
  ComponentFileVarHook,
  FunctionReturn,
  VarKind,
  TypeDataDeclareInterface,
  TypeDataDeclareType,
  ReactFunctionVar,
  ComponentFileVarClass,
  ComponentFileVarMethod,
  ComponentFileVarProperty,
  ComponentRelation,
  ComponentFileVarState,
  TypeDataLiteralBodyProperty,
  PropDataType,
  ComponentFileVarRef,
  VariableScope,
  DBBatch,
} from "@nexiq/shared";
import type { PersistedVarSkeletons, Variable } from "./variable/variable.ts";
import {
  ComponentVariable,
  ClassComponentVariable,
  FunctionComponentVariable,
} from "./variable/component.ts";
import { JSXVariable } from "./variable/jsx.ts";
import {
  isHookVariable,
  isComponentVariable,
  isClassComponentVariable,
  isNormalVariable,
  isBaseFunctionVariable,
  isCallHookVariable,
  isJSXVariable,
  isReactFunctionVariable,
  isClassVariable,
  isScope,
} from "./variable/type.ts";
import { HookVariable } from "./variable/hook.ts";
import { ClassVariable } from "./variable/classVariable.ts";
import { MethodVariable } from "./variable/methodVariable.ts";
import { PropertyVariable } from "./variable/propertyVariable.ts";
import fs from "fs";
import path from "path";
import { getDeterministicId } from "../utils/hash.ts";
import { DataVariable } from "./variable/dataVariable.ts";
import { FunctionVariable } from "./variable/functionVariable.ts";
import type { ReactFunctionVariable } from "./variable/reactFunctionVariable.ts";
import { StateVariable } from "./variable/stateVariable.ts";
import { RefVariable } from "./variable/refVariable.ts";
import { MemoVariable } from "./variable/memo.ts";
import { CallbackVariable } from "./variable/callbackVariable.ts";
import { getVariableNameKey } from "../analyzer/pattern.ts";
import type { PackageJson } from "./packageJson.ts";

import { Scope } from "./variable/scope.ts";
import { CallHookVariable } from "./variable/callHookVariable.ts";
import { ContextVariable } from "./variable/contextVariable.ts";
import { BaseFunctionVariable } from "./variable/baseFunctionVariable.ts";
import { resolvePath } from "../utils/path.ts";

type TypeDataHandlerMap = {
  ref: TypeDataRef;
  import: TypeDataImport;
  query: TypeDataQuery;
  union: TypeDataTypeBodyUnion;
  intersection: TypeDataTypeBodyIntersection;
  array: TypeDataArray;
  parenthesis: TypeDataTypeBodyParathesis;
  "type-literal": TypeDataTypeBodyLiteral;
  "literal-type": TypeDataLiteralType;
  function: TypeDataFunction;
  tuple: TypeDataTuple;
  "index-access": TypeDataIndexAccess;
  object: TypeDataObject;
  symbol: TypeDataSymbol;
  this: TypeDataThis;
  intrinsic: TypeDataIntrinsic;
  "type-operator": TypeDataTypeOperator;
  constructor: TypeDataConstructor;
  "type-predicate": TypeDataPredicate;
  "conditional-type": TypeDataConditional;
  "infer-type": TypeDataInfer;
  "mapped-type": TypeDataMapped;
};

type TypeDataHandler<T> = (
  db: FileDB,
  td: T,
  file: File,
  params: Set<string>,
) => boolean;

const FILE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

const STRUCTURAL_RENDER_TAGS = new Set([
  "Fragment",
  "Loop",
  "Ternary",
  "ShortCircuit",
  "Logical",
]);

/**
 * A component render targets the child entity, so graph relations point at it.
 * Host tags and structural nodes are their own target (the render site), which
 * lets two sites in one file stay distinct without inventing entities.
 */
function isComponentRenderTarget(
  tag: string,
  kind: ComponentInfoRender["kind"],
): boolean {
  if (kind !== "jsx" || !tag || STRUCTURAL_RENDER_TAGS.has(tag)) return false;
  return /^[A-Z]/.test(tag) || tag.includes(".");
}


export type ReExportData = {
  name: string;
  importedName: string;
  source: string;
  line: number;
  column: number;
};

/**
 * Usage relations duplicate the occurrence location in three places: the
 * `relations` row (`file_id`, `line`, `column`) and the occurrence JSON
 * (`filePath`, `line`, `column`). Keep the canonical occurrence fields in the
 * row and strip the copies here; `SqliteDB.loadUsageRelations` replays them in
 * their original order for the rehydrated graph.
 */
function slimRelationData(data: object): object {
  const {
    filePath: _filePath,
    line: _line,
    column: _column,
    ...rest
  } = data as Record<string, unknown>;
  return rest;
}

export class File {
  path: string;
  fingerPrint: string;
  hash: string;
  package_id?: string | undefined;
  import: Map<string, ComponentFileImport>;
  export: Record<string, ComponentFileExport>;
  starExports: string[];
  defaultExport: string | null;
  tsTypes: Map<string, TypeDataDeclare>;
  var: Scope;
  relations: ComponentRelation[];
  entryPoint?: EntryPoint | undefined;

  public init: boolean = true;

  // key = loc.line + @ + loc.column val = variable
  private locIdsMap = new Map<string, Variable>();

  // key = variable id val = declaration local id. Same-name declarations in
  // different scopes can derive the same deterministic id; the later one gets
  // a location-qualified id so entity rows stay one-per-declaration.
  private idLocations = new Map<string, string>();

  // key = instanceId val = ComponentInfoRender
  private renderInstanceMap = new Map<string, ComponentInfoRender>();

  // key = name val = typeData
  private tsTypesID = new Map<string, TypeDataDeclare>();

  constructor() {
    this.path = "";
    this.fingerPrint = "";
    this.hash = "";
    this.import = new Map();
    this.export = {};
    this.starExports = [];
    this.defaultExport = null;
    this.tsTypes = new Map();
    this.var = new Scope();
    this.relations = [];
  }

  public toDBRow(
    batch: DBBatch,
    skeletons?: PersistedVarSkeletons,
  ): void {
    const moduleScopeId = `scope:module:${this.path}`;

    // 1. Module scope
    batch.scopes.add({
      id: moduleScopeId,
      file_id: 0,
      parent_id: null,
      kind: "module",
      entity_id: null,
      data_json: null,
    });

    // 2. Variables and child scopes
    this.var.toDBRow(batch, moduleScopeId, null, skeletons);

    // 3. Exports
    for (const ex of Object.values(this.export)) {
      batch.exports.add({
        id: ex.id,
        scope_id: moduleScopeId,
        symbol_id: null,
        entity_id: ex.id,
        name: ex.name,
        is_default: ex.type === "default" ? 1 : 0,
        export_kind: ex.exportKind ?? null,
      });
    }

    // 4. Imports and type declarations. These are file-level records whose
    // map keys are Record order, so they are written as entities in iteration
    // order (rowid preserves it). The ids are namespaced by kind so they can
    // never collide with variable/export entity ids. The blob omits both maps
    // and loadFileResults backfills them from these rows (issue #43).
    for (const [name, importData] of this.import) {
      batch.entities.add({
        id: getDeterministicId(this.path, "import", name),
        scope_id: moduleScopeId,
        kind: "import",
        name,
        data_json: JSON.stringify(importData),
      });
    }
    for (const [name, typeData] of this.tsTypes) {
      batch.entities.add({
        id: getDeterministicId(this.path, "type", name),
        scope_id: moduleScopeId,
        kind: "type",
        name,
        data_json: JSON.stringify(typeData),
      });
    }

    // 5. Relations
    for (const rel of this.relations) {
      batch.relations.add({
        from_id: rel.from_id,
        to_id: rel.to_id,
        kind: rel.kind,
        line: rel.line ?? null,
        column: rel.column ?? null,
        data_json: rel.data_json
          ? JSON.stringify(slimRelationData(rel.data_json))
          : null,
      });
    }
  }

  private loadRender(render: ComponentInfoRender) {
    this.renderInstanceMap.set(render.instanceId, render);
    for (const child of Object.values(render.children || {})) {
      this.loadRender(child);
    }
  }

  private loadVariable(variable: ComponentFileVar, scope: Scope = this.var) {
    let v: Variable | undefined;
    if (variable.type === "jsx") {
      v = new JSXVariable(variable, this);
      if (variable.render) {
        this.loadRender(variable.render);
      }
    } else if (variable.kind === "normal") {
      if (variable.type === "function") {
        v = new FunctionVariable(variable, this);
      } else {
        v = new DataVariable(variable, this);
        for (const render of Object.values(variable.children || {})) {
          this.loadRender(render);
        }
      }
    } else if (variable.kind === "component") {
      v =
        variable.componentType === "Class"
          ? new ClassComponentVariable(variable, this)
          : new FunctionComponentVariable(variable, this);
    } else if (variable.kind === "hook") {
      if (variable.type === "function") {
        v = new HookVariable(variable, this);
      } else {
        v = new CallHookVariable(variable, this);
      }
    } else if (variable.kind === "context") {
      v = new ContextVariable(variable, this);
    } else if (variable.kind === "state") {
      v = new StateVariable(variable, this);
    } else if (variable.kind === "memo") {
      v = new MemoVariable(variable, this);
    } else if (variable.kind === "class") {
      v = new ClassVariable(variable as ComponentFileVarClass, this);
    } else if (variable.kind === "method") {
      v = new MethodVariable(variable as ComponentFileVarMethod, this);
    } else if (variable.kind === "property") {
      v = new PropertyVariable(variable as ComponentFileVarProperty, this);
    } else if (variable.kind === "callback") {
      v = new CallbackVariable(variable, this);
    } else if (variable.kind === "ref") {
      v = new RefVariable(variable, this);
    }

    assert(v != null, `Variable not found: ${variable.kind}`);

    // Match addVariable: only merge against a variable in the SAME scope, not a
    // recursive search. A recursive lookup would find a same-id variable in a
    // nested scope (e.g. same-named locals in different scopes) and wrongly
    // merge this one into it instead of adding it here.
    let existing = scope.get(v.id);
    if (!existing || existing.kind !== v.kind) {
      scope.add(v);
      existing = undefined;
    }

    this.locIdsMap.set(this.getLocalId(v), v);

    if (
      (variable.type === "function" ||
        variable.type === "class" ||
        variable.kind === "class") &&
      (isBaseFunctionVariable(v) || isClassVariable(v))
    ) {
      const scopedVar = v as unknown as {
        var: Scope;
        syncSets?: () => void;
        states?: Set<string>;
      };
      scopedVar.var.initPrevIds(variable.var || {});
      for (const childVar of Object.values(variable.var || {})) {
        this.loadVariable(childVar, scopedVar.var);
      }

      if (isHookVariable(v) || isComponentVariable(v)) {
        scopedVar.syncSets?.();
        // syncSets rebuilds `states` from all state-typed members, which can
        // differ from the traversal-built set (the `state = {...}` container is
        // a state member but is not itself a state). Restore the serialized
        // set so reconstruction matches the serial/in-place output exactly.
        if ("states" in variable && Array.isArray(variable.states)) {
          scopedVar.states = new Set(variable.states);
        }
      }
    }

    if (existing) {
      existing.merge(v as Parameters<typeof existing.merge>[0]);
      v = existing;
    }

    return v;
  }

  private rawData: ComponentFile | null = null;
  // Block scopes reconstructed in load(), keyed by blockId. Used to re-attach
  // block-scoped variables (serialized separately from ComponentFile.var).
  private blockScopesById = new Map<string, Scope>();
  public load(data: ComponentFile, changed: boolean) {
    this.init = changed;
    this.path = data.path;
    this.fingerPrint = data.fingerPrint;
    this.hash = data.hash;
    this.package_id = data.package_id;
    this.rawData = data;
    this.starExports = data.starExports || [];
    this.relations = [...(data.relations || [])];
    this.locIdsMap.clear();
    this.renderInstanceMap.clear();
    this.blockScopesById.clear();
    this.var = new Scope();

    if (data.var) {
      this.var.initPrevIds(data.var);
    }

    for (const variable of Object.values(data.var || {})) {
      this.loadVariable(variable);
    }

    // Reconstruct block scopes deterministically from their serialized parentId.
    // The old span-sorted + findDeepestScope fallback was order-dependent: it
    // could wire a block under the wrong ancestor because findDeepestScope
    // descends into block childScopes before function-variable scopes, and in
    // the reconstructed tree those function variables may not be attached where
    // the original traversal placed them. parentId already encodes the exact
    // parent (a block id, "scope:block:<varId>" for a function-variable scope,
    // or absent for the file root), so wiring directly from it is exact and
    // order-independent.
    //
    // One parentId case can't be wired from the var tree: a function variable
    // that was declared inside a block scope is attached to that block in the
    // in-place tree and is therefore not part of ComponentFile.var (only root
    // and function-nested variables are serialized). Such variables survive only
    // as "scope:block:<varId>" parentId references. For those we synthesize a
    // placeholder scope owned by a minimal variable with that id, attached to
    // the deepest block whose span contains the referenced block's start (the
    // block the variable was declared inside), so getBlockScopes() output and
    // name resolution match the in-place tree.
    const blockScopes = [...(data.blockScopes || [])];
    const blockScopeNodes = new Map<string, Scope>();
    for (const blockScope of blockScopes) {
      blockScopeNodes.set(
        blockScope.id,
        new Scope(undefined, undefined, blockScope.id, blockScope.scope),
      );
    }
    for (const [id, scope] of blockScopeNodes) {
      this.blockScopesById.set(id, scope);
    }
    const synthesizedVarScopes = new Map<string, Scope>();
    const blockSpan = (bs: ComponentFileBlockScope) =>
      (bs.scope.end.line - bs.scope.start.line) * 10_000 +
      (bs.scope.end.column - bs.scope.start.column);
    for (const blockScope of blockScopes) {
      const scope = blockScopeNodes.get(blockScope.id)!;
      let parentScope: Scope | undefined;
      if (blockScope.parentId) {
        if (blockScope.parentId.startsWith("scope:block:")) {
          const varId = blockScope.parentId.slice("scope:block:".length);
          const v = this.var.get(varId, true);
          parentScope =
            v && (isBaseFunctionVariable(v) || isClassVariable(v))
              ? v.var
              : undefined;
          if (!parentScope) {
            let synth = synthesizedVarScopes.get(varId);
            if (!synth) {
              synth = new Scope(undefined, { id: varId } as Variable);
              synthesizedVarScopes.set(varId, synth);
              let deepest: ComponentFileBlockScope | undefined;
              for (const other of blockScopes) {
                if (other.id === blockScope.id) continue;
                if (Scope.isLocInScope(blockScope.scope.start, other.scope)) {
                  if (!deepest || blockSpan(other) < blockSpan(deepest)) {
                    deepest = other;
                  }
                }
              }
              const parent = deepest
                ? blockScopeNodes.get(deepest.id)
                : undefined;
              synth.parent = parent ?? this.var;
              (parent ?? this.var).addChildScope(synth);
            }
            parentScope = synth;
          }
        } else {
          parentScope = blockScopeNodes.get(blockScope.parentId);
        }
      }
      parentScope ??= this.var;
      scope.parent = parentScope;
      parentScope.addChildScope(scope);
    }

    for (const importData of Object.values(data.import || {})) {
      this.import.set(importData.localName, {
        localName: importData.localName,
        importedName: importData.importedName,
        source: importData.source,
        type: importData.type,
        importKind: importData.importKind,
        resolvedId: importData.resolvedId,
        unresolvedWorkspace: importData.unresolvedWorkspace,
      });
    }

    for (const exportData of Object.values(data.export || {})) {
      this.export[exportData.name] = {
        id: exportData.id,
        name: exportData.name,
        type: exportData.type,
        exportKind: exportData.exportKind,
      };
    }
    // Prefer the serialized defaultExport: traversal sets it via a separate
    // path that doesn't always produce a type === "default" export record
    // (e.g. `export default class Foo` records a "named" export), so deriving
    // it purely from export types loses it on reconstruction.
    this.defaultExport =
      data.defaultExport ??
      Object.values(this.export).find((e) => e.type === "default")?.name ??
      null;

    for (const typeData of Object.values(data.tsTypes || {})) {
      this.tsTypes.set(typeData.id, typeData);
      this.tsTypesID.set(getVariableNameKey(typeData.name), typeData);
    }

    this.entryPoint = data.entryPoint;
  }

  public addImport(fileImport: ComponentFileImport) {
    // if (this.import.get(fileImport.localName) != null) {
    //   if (!this.init) {
    //     return;
    //   }

    //   assert(false, "Import already exists");
    // }

    this.import.set(fileImport.localName, {
      localName: fileImport.localName,
      importedName: fileImport.importedName,
      source: fileImport.source,
      type: fileImport.type,
      importKind: fileImport.importKind,
      resolvedId: fileImport.resolvedId,
      unresolvedWorkspace: fileImport.unresolvedWorkspace,
    });
  }

  public setEntryPoint(entryPoint: EntryPoint) {
    this.entryPoint = entryPoint;
  }

  public addRelation(relation: ComponentRelation) {
    this.relations.push(relation);
  }

  /**
   * Records a barrel/re-export statement as a dedicated `re-export` edge.
   * The target (`to_id`) starts as a placeholder because the exported entity
   * may live in a file that has not been loaded yet; `resolveExports` rewrites
   * it to the resolved original entity once every file is available.
   */
  public addReExport(data: ReExportData) {
    const fromId = `symbol:re-export:${this.path}:${data.name}`;
    const exists = this.relations.some(
      (relation) =>
        relation.kind === "re-export" &&
        relation.from_id === fromId &&
        relation.line === data.line &&
        relation.column === data.column,
    );
    if (exists) return;

    this.relations.push({
      from_id: fromId,
      to_id: fromId,
      kind: "re-export",
      line: data.line,
      column: data.column,
      data_json: {
        name: data.name,
        importedName: data.importedName,
        source: data.source,
      },
    });
  }

  public getDeepestScope(loc: VariableLoc): Scope {
    return this.var.findDeepestScope(loc);
  }

  public getReferenceId(name: string, loc: VariableLoc): string | null {
    const scope = this.getDeepestScope(loc);
    const scopedId = scope.getIdByName(name);
    if (scopedId) {
      return scopedId;
    }

    if (this.import.has(name)) {
      return `symbol:import:${this.path}:${name}`;
    }

    return this.getVariableID(name);
  }

  public addExport(exportData: Omit<ComponentFileExport, "id">) {
    let id = this.getVariableID(exportData.name);
    if (!id) {
      // Fallback to deterministic ID based on file and name
      id = getDeterministicId(this.path, exportData.name);
    }

    this.export[exportData.name] = { ...exportData, id };
    if (exportData.type === "default") {
      this.defaultExport = exportData.name;
    }

    return id;
  }

  public getType(id: string) {
    return this.tsTypes.get(id);
  }

  public getExport(
    varImport: ComponentFileImport,
    db: FileDB,
    visited: Set<string> = new Set(),
  ): string | undefined {
    if (visited.has(this.path)) return undefined;
    visited.add(this.path);

    const targetName =
      varImport.type === "default"
        ? (this.defaultExport ?? "default")
        : varImport.importedName;

    // A named re-export (`export { useX } from "./store"`) has an export entry
    // but no variable of its own, so its `id` is only a deterministic
    // placeholder. Follow the recorded re-export edge to the file that
    // declares the name before falling back to the local entry. Each branch
    // gets its own `visited` copy so one failed branch cannot hide a later one.
    for (const relation of this.relations) {
      if (relation.kind !== "re-export") continue;
      const data = relation.data_json as
        | { name?: unknown; importedName?: unknown; source?: unknown }
        | undefined;
      if (data?.name !== targetName) continue;
      if (typeof data.source !== "string" || !db.has(data.source)) continue;
      const importedName =
        typeof data.importedName === "string"
          ? data.importedName
          : varImport.importedName;
      const id = db.get(data.source).getExport(
        {
          ...varImport,
          importedName,
          source: data.source,
          type: importedName === "default" ? "default" : "named",
        },
        db,
        new Set(visited),
      );
      if (id) return id;
    }

    if (varImport.type === "default") {
      if (this.defaultExport != null) {
        return this.export[this.defaultExport]?.id;
      }
    }

    for (const ex of Object.values(this.export || {})) {
      if (ex.name === varImport.importedName) {
        return ex.id;
      }
    }

    // Recursively check star exports
    for (const source of this.starExports || []) {
      if (db.has(source)) {
        const file = db.get(source);
        const id = file.getExport(varImport, db, new Set(visited));
        if (id) return id;
      }
    }

    return undefined;
  }

  public getNewVarID(name: VariableName, scope: Scope): string {
    const nameKey = getVariableNameKey(name);
    for (const ex of Object.values(this.export || {})) {
      if (ex.name === nameKey) {
        return ex.id;
      }
    }

    const prevId = scope.getPrevId(nameKey);
    if (prevId) {
      return prevId;
    }

    // Fallback to deterministic ID based on file and name if no cache
    return getDeterministicId(this.path, nameKey);
  }

  public getLocalId(variable: Variable): string {
    return `${variable.loc.line}@${variable.loc.column}`;
  }

  public addVariable(variable: Variable): string {
    const existing = this.getVariable(variable.loc);
    if (existing && existing.kind === variable.kind) {
      existing.merge(variable as Parameters<typeof existing.merge>[0]);
      return existing.id;
    }

    const scope = this.var.findDeepestScope(variable.loc);
    const nameKey = getVariableNameKey(variable.name);
    const prevId = scope.getPrevId(nameKey);

    // If we have a cached ID, we must use it for stability
    if (prevId) {
      variable.id = prevId;
    }
    // Otherwise, we respect the ID already set on the variable (e.g. deterministic state IDs)
    // and only fallback to generating a generic one if no ID is present.
    else if (!variable.id) {
      variable.id = getDeterministicId(
        this.path,
        nameKey,
        `${variable.loc.line}:${variable.loc.column}`,
      );
    }

    const localId = this.getLocalId(variable);
    const idOwner = this.idLocations.get(variable.id);
    if (idOwner !== undefined && idOwner !== localId) {
      variable.id = getDeterministicId(
        this.path,
        nameKey,
        `${variable.loc.line}:${variable.loc.column}`,
      );
    }
    this.idLocations.set(variable.id, localId);

    const id = variable.id;
    const oldVar = scope.get(id);
    if (oldVar && oldVar.kind === variable.kind) {
      oldVar.merge(variable as Parameters<typeof oldVar.merge>[0]);
      variable = oldVar;
    }

    this.locIdsMap.set(this.getLocalId(variable), variable);

    // Set the scope ID for faster DB insertion later
    if (scope.blockId) {
      variable.scopeId = scope.blockId;
    }

    scope.add(variable);

    return variable.id;
  }

  public addMemo(
    loc: VariableLoc,
    memo: Omit<Memo, "id"> & { name: VariableName },
  ) {
    const component = this.getHookInfoFromLoc(loc);
    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    const variable = component.addMemo(memo);
    this.locIdsMap.set(this.getLocalId(variable), variable);

    return variable.id;
  }

  public addCallback(
    loc: VariableLoc,
    callback: Omit<Memo, "id"> & { name: VariableName },
  ) {
    const component = this.getHookInfoFromLoc(loc);
    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    const variable = component.addCallback(callback);
    this.locIdsMap.set(this.getLocalId(variable), variable);

    return variable.id;
  }

  public addCallHook(
    loc: VariableLoc,
    callHook: Parameters<ReactFunctionVariable["addCallHook"]>[0],
  ) {
    const component = this.getHookInfoFromLoc(loc);
    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    const id = component.addCallHook(callHook);
    const variable = component.var.get(id);
    if (variable) {
      this.locIdsMap.set(this.getLocalId(variable), variable);
    }

    return id;
  }

  public addContext(
    loc: VariableLoc,
    context: Parameters<ReactFunctionVariable["addContext"]>[0],
  ) {
    const component = this.getHookInfoFromLoc(loc);
    if (component == null || !isReactFunctionVariable(component))
      return "no-parent";

    const id = component.addContext(context);
    const variable = component.var.get(id);
    if (variable) {
      this.locIdsMap.set(this.getLocalId(variable), variable);
    }

    return id;
  }

  private __getEdgesRaw(
    variable: ComponentFileVarComponent | ComponentFileVarHook,
  ): DataEdge[] {
    const edges: DataEdge[] = [];

    // A component loaded through `import()` is rendered through the hook
    // value, so point that render edge at the component itself.
    const renderSourceId = (id: string): string => {
      const source = this.var.get(id, true);
      if (source && isCallHookVariable(source) && source.call.componentId) {
        return source.call.componentId;
      }
      return id;
    };

    const resolveRenders = (
      children: Record<string, ComponentInfoRender>,
      toId: string,
    ) => {
      for (const render of Object.values(children || {})) {
        if (!render) continue;
        edges.push({
          from: renderSourceId(render.srcId ?? render.id),
          to: toId,
          label: "render",
          line: render.loc.line,
          column: render.loc.column,
        });
        if (render.children) {
          resolveRenders(render.children, toId);
        }
      }
    };

    const collectInnerEdgesRaw = (v: ComponentFileVar) => {
      if (v.type === "jsx") {
        const jsx = v;
        if (variable.kind === "component") {
          if (jsx.render) {
            resolveRenders(
              { [jsx.render.instanceId]: jsx.render },
              variable.id,
            );
          }
        }
      }

      if (v.kind === "hook" && v.type === "data") {
        const hookCall = v;
        if (
          hookCall.call.id &&
          !hookCall.call.unresolvedWorkspace &&
          !hookCall.call.resolvedId
        ) {
          edges.push({
            from: hookCall.id,
            to: hookCall.call.id,
            label: "hook",
          });
        }
      }
      if (v.dependencies) {
        for (const dep of Object.values(v.dependencies || {})) {
          edges.push({
            from: v.id,
            to: dep.id,
            label: "hook",
          });
        }
      }

      if (
        v.type === "function" &&
        v.kind !== "component" &&
        v.kind !== "hook" &&
        v.var
      ) {
        for (const child of Object.values(v.var || {})) {
          collectInnerEdgesRaw(child);
        }
      }
    };

    if (variable.var) {
      for (const v of Object.values(variable.var || {})) {
        if (
          v.type === "function" &&
          (v.kind === "component" || v.kind === "hook")
        ) {
          edges.push(...this.__getEdgesRaw(v));
        } else {
          collectInnerEdgesRaw(v);
        }
      }
    }

    return edges;
  }

  private __getEdges(
    variable: ReactFunctionVariable<ReactFunctionVar, "function" | "class">,
  ): DataEdge[] {
    const edges: DataEdge[] = [];

    // A component loaded through `import()` is rendered through the hook
    // value, so point that render edge at the component itself.
    const renderSourceId = (id: string): string => {
      const source = this.var.get(id, true);
      if (source && isCallHookVariable(source) && source.call.componentId) {
        return source.call.componentId;
      }
      return id;
    };

    const resolveRenders = (
      children: Record<string, ComponentInfoRender>,
      toId: string,
    ) => {
      for (const render of Object.values(children || {})) {
        if (!render) continue;
        const isTag =
          (render.tag && render.tag[0] === render.tag[0]?.toLowerCase()) ||
          render.tag === "Fragment";
        if (!isTag) {
          edges.push({
            from: renderSourceId(render.srcId ?? render.id),
            to: toId,
            label: "render",
            line: render.loc.line,
            column: render.loc.column,
          });
        }
        if (render.children) {
          resolveRenders(render.children, toId);
        }
      }
    };

    const collectInnerEdges = (v: Variable) => {
      if (isJSXVariable(v)) {
        const jsx = v;
        if (isComponentVariable(variable)) {
          if (jsx.render) {
            resolveRenders(
              { [jsx.render.instanceId]: jsx.render },
              variable.id,
            );
          } else if (jsx.children) {
            resolveRenders(jsx.children, variable.id);
          }
        }
      }

      if (v && isCallHookVariable(v)) {
        if (!v.call.unresolvedWorkspace && !v.call.resolvedId) {
          edges.push({
            from: v.id,
            to: v.call.id,
            label: "hook",
          });
        }
      }
      for (const dep of Object.values(v.dependencies || {})) {
        edges.push({
          from: v.id,
          to: dep.id,
          label: "hook",
        });
      }

      if (
        isBaseFunctionVariable(v) &&
        !isComponentVariable(v) &&
        !isHookVariable(v) &&
        v.var
      ) {
        for (const child of v.var.values()) {
          collectInnerEdges(child);
        }
      }
    };

    for (const v of variable.var.values()) {
      if (isComponentVariable(v) || isHookVariable(v)) {
        edges.push(...this.__getEdges(v));
      } else {
        collectInnerEdges(v);
      }
    }

    return edges;
  }

  public getEdges(): DataEdge[] {
    const edges: DataEdge[] = [];
    // if (!this.init && this.rawData) {
    //   for (const variable of Object.values(this.rawData.var || {})) {
    //     if (
    //       variable.type === "function" &&
    //       (variable.kind === "component" || variable.kind === "hook")
    //     ) {
    //       edges.push(...this.__getEdgesRaw(variable));
    //     }
    //   }
    // } else {
    // }
    for (const variable of this.var.values()) {
      if (isComponentVariable(variable) || isHookVariable(variable)) {
        edges.push(...this.__getEdges(variable));
      }
    }

    return edges;
  }

  public getVariables() {
    // if (!this.init && this.rawData) {
    //   return Object.values(this.rawData.var);
    // }
    return this.var.values();
  }

  public getVariable(loc: VariableLoc): Variable | undefined {
    return this.locIdsMap.get(`${loc.line}@${loc.column}`);
  }

  public getHookInfoFromLoc(
    loc: VariableLoc,
  ): BaseFunctionVariable<VarKind> | undefined {
    const exact = this.getVariable(loc);
    if (exact && isBaseFunctionVariable(exact)) {
      return exact;
    }

    return this.var.findDeepestVariable(loc);
  }

  // Block-scoped variables (attached to block scopes in-place) are not part of
  // ComponentFile.var. They are serialized separately so the reconstructed
  // live tree can restore them; getData() intentionally excludes them so the
  // graph output stays identical to the serial path.
  public getBlockedVars(): Record<string, Record<string, ComponentFileVar>> {
    const out: Record<string, Record<string, ComponentFileVar>> = {};
    const walk = (scope: Scope) => {
      for (const variable of scope.values()) {
        if (
          (isBaseFunctionVariable(variable) || isClassVariable(variable)) &&
          variable.var
        ) {
          walk(variable.var);
        }
      }
      for (const child of scope.getChildScopes()) {
        if (child.blockId && child.loc) {
          out[child.blockId] = child.getData();
        }
        walk(child);
      }
    };
    walk(this.var);
    return out;
  }

  public loadBlockedVars(
    blockedVars: Record<string, Record<string, ComponentFileVar>>,
  ) {
    for (const [blockId, vars] of Object.entries(blockedVars || {})) {
      const scope = this.blockScopesById.get(blockId);
      if (!scope) continue;
      for (const variable of Object.values(vars || {})) {
        this.loadVariable(variable, scope);
      }
    }
  }

  public getData(): ComponentFile {
    const blockScopes = this.var.getBlockScopes();
    return {
      path: this.path,
      fingerPrint: this.fingerPrint,
      hash: this.hash,
      package_id: this.package_id,
      import: Object.fromEntries(this.import),
      export: this.export,
      starExports: this.starExports,
      defaultExport: this.defaultExport,
      tsTypes: Object.fromEntries(this.tsTypes),
      var: this.var.getData(),
      ...(blockScopes.length > 0 ? { blockScopes } : {}),
      relations: this.relations,
      ...(this.entryPoint ? { entryPoint: this.entryPoint } : {}),
    };
  }

  public addBlockScope(scope: VariableScope) {
    const parentScope = this.var.findDeepestScope(scope.start);
    const id = getDeterministicId(
      this.path,
      "block-scope",
      `${scope.start.line}:${scope.start.column}:${scope.end.line}:${scope.end.column}`,
    );
    return parentScope.addChildScope(
      new Scope(parentScope, undefined, id, scope),
    );
  }

  public addVariableDependency(
    parent: string,
    dependency: ComponentFileVarDependency,
  ) {
    let v = this.var.getByName(parent);
    if (!v) {
      v = this.var.get(parent, true);
    }

    if (v == null) return;
    if (v.kind === "component") return;
    assert(v != null, "Parent variable not found");

    const existing = v.dependencies[dependency.id];
    const valuePath = dependency.valuePath ?? existing?.valuePath;
    v.dependencies[dependency.id] = {
      id: dependency.id,
      name: dependency.name,
      ...(valuePath != null ? { valuePath } : {}),
    };
  }

  private _getDependenciesIds(
    dependencies: ComponentInfoRenderDependency[],
    depMap: Record<string, number[]>,
    parent: Variable | Scope | undefined,
  ) {
    if (parent == null) return;

    if (!isScope(parent) && isBaseFunctionVariable(parent)) {
      for (const name of Object.keys(depMap)) {
        const id = parent.var.getIdByName(name);
        if (id) {
          const depIndices = depMap[name];
          if (depIndices) {
            for (const depI of depIndices) {
              const dep = dependencies[depI];
              if (dep) {
                dep.valueId = id;
              }
            }
          }
          delete depMap[name];
        }
      }

      if (Object.keys(depMap).length === 0) {
        return;
      }
    }

    if (Object.keys(depMap).length > 0) {
      if (parent.parent == null) {
        for (const name of Object.keys(depMap)) {
          const id = this.var.getIdByName(name);
          if (id) {
            const depIndices = depMap[name];
            if (depIndices) {
              for (const depI of depIndices) {
                const dep = dependencies[depI];
                if (dep) {
                  dep.valueId = id;
                }
              }
            }
            delete depMap[name];
          }
        }
        return;
      }
      this._getDependenciesIds(dependencies, depMap, parent.parent);
    }
  }

  private getDependenciesIds(
    id: string,
    dependencies: ComponentInfoRenderDependency[],
  ) {
    if (!dependencies) return;
    const relationMap = new Map<string, string>();
    for (const relation of this.relations) {
      if (
        relation.to_id !== id ||
        typeof relation.kind !== "string" ||
        !relation.kind.startsWith("usage-") ||
        !relation.data_json ||
        typeof relation.data_json !== "object"
      ) {
        continue;
      }

      const usage = relation.data_json as {
        displayLabel?: string;
        accessPath?: string[];
      };

      const labels = new Set<string>();
      if (usage.displayLabel) {
        labels.add(usage.displayLabel);
        labels.add(usage.displayLabel.split(/[.[?]/)[0]!);
      }
      if (usage.accessPath && usage.accessPath.length > 0) {
        labels.add(usage.accessPath.join("."));
        labels.add(usage.accessPath[usage.accessPath.length - 1]!);
      }

      for (const label of labels) {
        if (!relationMap.has(label)) {
          relationMap.set(label, relation.from_id);
        }
      }
    }

    const depMap: Record<string, number[]> = {};
    for (const [i, dep] of dependencies.entries()) {
      // Already linked by the producer (e.g. a .map callback parameter linked
      // to the iterated expression). Do not clobber that with a name lookup.
      if (dep.valueId) continue;

      let valueName: string | null = null;
      if (typeof dep.value === "string") {
        valueName = dep.value;
      } else if (dep.value && dep.value.type === "ref") {
        if (dep.value.refType === "named") {
          valueName = dep.value.name;
        } else if (dep.value.names.length > 0) {
          valueName = dep.value.names[0]!;
        }
      }

      if (valueName) {
        const directRelationId =
          relationMap.get(valueName) ||
          relationMap.get(valueName.split(/[.[?]/)[0]!);
        if (directRelationId) {
          dep.valueId = directRelationId;
          continue;
        }
        if (!depMap[valueName]) {
          depMap[valueName] = [];
        }
        depMap[valueName]!.push(i);
      }
    }

    const parent = this.var.get(id, true);

    if (parent == null) {
      this._getDependenciesIds(dependencies, depMap, this.var.get(id));
    } else {
      this._getDependenciesIds(dependencies, depMap, parent);
    }
  }

  public getVariableID(name: string): string | null {
    if (name.includes(".")) {
      const parts = name.split(".");
      let current: Variable | undefined = this.var.getByName(parts[0]!);
      for (let i = 1; i < parts.length; i++) {
        if (!current) break;
        if (isBaseFunctionVariable(current) || isClassVariable(current)) {
          current = current.var.getByName(parts[i]!);
        } else {
          current = undefined;
        }
      }
      if (current) return current.id;
    }

    const v = this.var.getByName(name);
    if (v) return v.id;

    const t = this.tsTypesID.get(name);
    if (t) return t.id;

    return null;
  }

  public getTypeFromName(name: string) {
    return this.tsTypesID.get(name);
  }

  public getTypeByID(id: string) {
    return this.tsTypes.get(id);
  }

  public addTsTypes(loc: VariableLoc, type: TypeDataDeclare) {
    const nameKey = getVariableNameKey(type.name);

    this.tsTypes.set(type.id, type);
    this.tsTypesID.set(nameKey, type);
  }

  public addStateVariable(
    componentId: string,
    stateName: string,
    loc: VariableLoc,
    stateType?: TypeData,
  ) {
    const component = this.var.get(componentId);
    if (!component || !isReactFunctionVariable(component)) return;

    const id = getDeterministicId(this.path, componentId, "state", stateName);
    if (!component.states.has(id)) {
      component.states.add(id);
    }

    if (!this.var.get(id, true)) {
      const stateVar = new StateVariable(
        {
          id,
          name: {
            type: "identifier",
            name: stateName,
            loc,
            id: getDeterministicId(
              this.path,
              componentId,
              "state-name",
              stateName,
            ),
          },
          loc,
          setter: "this.setState",
          dependencies: {},
          stateType: stateType,
        } as Omit<ComponentFileVarState, "kind" | "type" | "file">,
        this,
      );

      const nameKey = getVariableNameKey(stateVar.name);
      const prevId = component.var.getPrevId(nameKey);
      // Only reuse a cached id when it refers to an existing state variable —
      // reusing a member's id (e.g. a property of the same name) for a
      // type-derived state collides with it and displaces the member. The
      // deterministic id above is stable on its own.
      if (prevId && prevId !== id && this.var.get(prevId, true)?.kind === "state") {
        stateVar.id = prevId;
      }

      component.var.add(stateVar);
    }
  }

  public addRefVariable(
    componentId: string,
    refName: string,
    loc: VariableLoc,
    defaultData: PropDataType,
  ) {
    const component = this.var.get(componentId);
    if (!component || !isReactFunctionVariable(component)) return;

    const id = getDeterministicId(this.path, componentId, "ref", refName);
    if (!component.refs.has(id)) {
      component.refs.add(id);
    }

    if (!this.var.get(id, true)) {
      const refVar = new RefVariable(
        {
          id,
          name: {
            type: "identifier",
            name: refName,
            loc,
            id: getDeterministicId(this.path, componentId, "ref-name", refName),
          },
          loc,
          dependencies: {},
          defaultData,
        } as Omit<ComponentFileVarRef, "kind" | "type" | "file">,
        this,
      );

      const nameKey = getVariableNameKey(refVar.name);
      const prevId = component.var.getPrevId(nameKey);
      if (prevId) {
        refVar.id = prevId;
      }

      component.var.add(refVar);
    }
  }

  public addRender(
    srcId: string,
    instanceId: string,
    tag: string,
    dependencies: ComponentInfoRenderDependency[],
    isDependency: boolean,
    loc: VariableLoc,
    kind: ComponentInfoRender["kind"],
    parentId?: string,
  ): string | null {
    const hookVariable = this.getHookInfoFromLoc(loc);
    const exactVariable = this.getVariable(loc);
    const variable =
      exactVariable && isJSXVariable(exactVariable)
        ? exactVariable
        : hookVariable;

    if (variable == null && parentId) {
      // For child renders with a parent (e.g. JSX inside createRoot(...).render(...)),
      // resolve variable from the parent render's location
      const parent = this.renderInstanceMap.get(parentId);
      if (parent && parent.loc) {
        const parentVar = this.getVariable(parent.loc);
        if (parentVar) {
          // Use parent variable as fallback for dependency resolution
          let targetComponent: Variable | Scope = parentVar;
          while (
            targetComponent &&
            !isScope(targetComponent) &&
            !isComponentVariable(targetComponent) &&
            targetComponent.parent
          ) {
            targetComponent = targetComponent.parent;
          }
          this.getDependenciesIds(parentVar.id, dependencies);

          const existing = this.renderInstanceMap.get(instanceId);
          let effectiveKind = kind;
          if (existing && existing.kind !== "jsx" && kind === "jsx") {
            effectiveKind = existing.kind;
          }

          let targetMap: Record<string, ComponentInfoRender> | undefined;
          let renderIndex = existing?.renderIndex ?? 0;

          if (!existing && parentId) {
            const p = this.renderInstanceMap.get(parentId);
            if (p) {
              targetMap = p.children;
              renderIndex = Object.keys(p.children).length;
            }
          }

          const newRender: ComponentInfoRender = {
            id: instanceId,
            srcId: isComponentRenderTarget(tag, effectiveKind)
              ? srcId || existing?.srcId || ""
              : instanceId,
            instanceId,
            tag,
            dependencies,
            isDependency: isDependency || (existing?.isDependency ?? false),
            loc,
            parentId,
            renderIndex,
            kind: effectiveKind,
            children: existing?.children ?? {},
          };

          this.renderInstanceMap.set(instanceId, newRender);

          if (targetMap) {
            targetMap[instanceId] = newRender;
          }

          return parentVar.id;
        }
      }
    }
    if (variable == null) return null;

    let targetComponent: Variable | Scope = variable;
    while (
      targetComponent &&
      !isScope(targetComponent) &&
      !isComponentVariable(targetComponent) &&
      targetComponent.parent
    ) {
      targetComponent = targetComponent.parent;
    }
    this.getDependenciesIds(variable.id, dependencies);

    if (loc && srcId) {
      const jsxVar = this.getVariable(loc);
      if (jsxVar && isJSXVariable(jsxVar)) {
        jsxVar.srcId = srcId;
      }
    }

    const existing = this.renderInstanceMap.get(instanceId);
    let effectiveKind = kind;
    if (existing && existing.kind !== "jsx" && kind === "jsx") {
      effectiveKind = existing.kind;
    }

    let targetMap: Record<string, ComponentInfoRender> | undefined;
    let renderIndex = existing?.renderIndex ?? 0;

    if (!existing) {
      if (parentId) {
        const parent = this.renderInstanceMap.get(parentId);
        if (parent) {
          targetMap = parent.children;
          renderIndex = Object.keys(parent.children).length;
        } else {
          return null;
        }
      } else if (
        !isScope(targetComponent) &&
        (isComponentVariable(targetComponent) ||
          isHookVariable(targetComponent))
      ) {
        targetMap = targetComponent.children;
        renderIndex = Object.keys(targetComponent.children).length;
      }

      if (!targetMap) {
        if (
          isJSXVariable(variable) ||
          isNormalVariable(variable) ||
          isBaseFunctionVariable(variable)
        ) {
          targetMap = variable.children;
          renderIndex = Object.keys(variable.children || {}).length;
        }
      }
    } else {
      // If it exists, we still want to find its targetMap to ensure it's up to date
      const effectiveParentId = parentId ?? existing.parentId;
      if (effectiveParentId) {
        const parent = this.renderInstanceMap.get(effectiveParentId);
        if (parent) targetMap = parent.children;
      } else if (
        !isScope(targetComponent) &&
        (isComponentVariable(targetComponent) ||
          isHookVariable(targetComponent))
      ) {
        targetMap = targetComponent.children;
      }

      if (!targetMap) {
        if (
          isJSXVariable(variable) ||
          isNormalVariable(variable) ||
          isBaseFunctionVariable(variable)
        ) {
          targetMap = variable.children;
        }
      }
    }

    const newRender: ComponentInfoRender = {
      id: instanceId,
      srcId: isComponentRenderTarget(tag, effectiveKind)
        ? srcId || existing?.srcId || ""
        : instanceId,
      instanceId,
      tag,
      dependencies,
      isDependency: isDependency || (existing?.isDependency ?? false),
      loc,
      parentId: parentId ?? existing?.parentId,
      renderIndex,
      kind: effectiveKind,
      children: existing?.children ?? {},
    };

    this.renderInstanceMap.set(instanceId, newRender);
    // if (instanceId == "77ef60a2bfe6ac5a") debugger;
    // if (instanceId == "feb679a1fc1ff92") debugger;
    // if (instanceId == "3dae6ab5a27c881f") debugger;

    // if (instanceId == "bb9ce3377a9a0a19") debugger;

    if (isJSXVariable(variable) && !variable.render && !parentId) {
      variable.render = newRender;
    }

    if (targetMap) {
      targetMap[instanceId] = newRender;

      if (parentId) {
        const parent = this.renderInstanceMap.get(parentId);
        if (parent && parent.loc) {
          const parentVar = this.getVariable(parent.loc);
          if (
            parentVar &&
            (isJSXVariable(parentVar) ||
              isNormalVariable(parentVar) ||
              isBaseFunctionVariable(parentVar))
          ) {
            parentVar.children[instanceId] = newRender;
            return variable.id;
          }
        }

        return null;
      }
    }

    return variable.id;
  }

  public getReactFunctionFromLoc(
    loc: VariableLoc,
  ): ReactFunctionVariable | undefined {
    const exact = this.getVariable(loc);
    let current: Variable | Scope | undefined =
      exact || this.var.findDeepestVariable(loc);

    while (current) {
      if (!isScope(current) && isReactFunctionVariable(current)) {
        return current;
      }
      current = current.parent;
    }

    return undefined;
  }

  public addEffect(loc: VariableLoc, effect: Omit<EffectInfo, "id">) {
    const variable = this.getReactFunctionFromLoc(loc);

    if (variable == null) return;

    if (isHookVariable(variable) || isComponentVariable(variable)) {
      variable.addEffect(effect);
    }
  }

  public setReturn(loc: VariableLoc, returnId: FunctionReturn) {
    const variable = this.getHookInfoFromLoc(loc);

    if (variable && isBaseFunctionVariable(variable)) {
      variable.return = returnId;
    }
  }
}

export class FileDB {
  src_dir: string;

  private files: Map<string, File>;
  private readonly packageJson: PackageJson;
  // Mirrors ComponentDB.isResolve: cross-file workspace lookups are only
  // performed during resolve() so serial and parallel resolve against the
  // complete DB rather than traversal-order-dependent partial state.
  private isResolving = false;

  constructor(src_dir: string, packageJson: PackageJson) {
    this.files = new Map();
    this.src_dir = src_dir;
    this.packageJson = packageJson;
  }

  public getFiles() {
    return this.files.values();
  }

  // can throw error
  private isFileChanged(filename: string, file: File, cache?: ComponentFile) {
    const stat = fs.statSync(resolvePath(this.src_dir, filename));
    file.fingerPrint = `${stat.size}:${stat.mtimeMs}`;

    if (cache) {
      if (cache.fingerPrint == file.fingerPrint) {
        file.hash = cache.hash;
        return false;
      }
    }

    file.hash = getDeterministicId(
      fs.readFileSync(resolvePath(this.src_dir, filename)),
    );

    if (cache) {
      const res = file.hash !== cache.hash;
      return res;
    }

    return true;
  }

  public add(filename: string, cache?: ComponentFile) {
    const file = new File();
    file.path = filename;

    const changed = this.isFileChanged(filename, file, cache);
    if (!changed) {
      assert(cache != null, "Cache must be defined");

      file.load(cache, changed);
      this.files.set(filename, file);
      return false; // Unchanged
    }

    // Content changed: start from a clean file. Hydrating the stale cache
    // here leaked its data into the rebuilt file — stale relations survived
    // re-analysis, and the stale fingerprint/hash overwritten by load()
    // masked later edits from detection.
    this.files.set(filename, file);
    return true; // Changed
  }

  /**
   * Installs an already-serialized file result (a worker response, or the
   * serial path's serialize -> reconstruct round trip) as the live file,
   * bypassing change detection. Unlike add(), this always replaces the file
   * wholesale, so no traversal state from a stale cache can leak into the
   * reconstructed tree.
   */
  public replace(filename: string, data: ComponentFile) {
    const file = new File();
    file.path = filename;
    file.load(data, true);
    this.files.set(filename, file);
  }

  /**
   * Drops a file from the live set. Used after a failed traversal: the empty
   * File `add()` installed must not stay behind for later resolution passes.
   */
  public remove(filename: string) {
    this.files.delete(filename);
  }

  public getBlockedVars(fileName: string) {
    const file = this.files.get(fileName);
    return file?.getBlockedVars();
  }

  /**
   * True when the file on disk still hashes to `hash`. Used by warm discovery
   * to keep a cached blob for a file whose stat fingerprint moved but whose
   * content did not (touch, rebuild with identical bytes).
   */
  public hasMatchingContent(fileName: string, hash: string) {
    try {
      return (
        getDeterministicId(
          fs.readFileSync(resolvePath(this.src_dir, fileName)),
        ) === hash
      );
    } catch {
      return false;
    }
  }

  public loadBlockedVars(
    fileName: string,
    blockedVars: Record<string, Record<string, ComponentFileVar>>,
  ) {
    const file = this.files.get(fileName);
    file?.loadBlockedVars(blockedVars);
  }

  public addImport(fileName: string, fileImport: ComponentFileImport) {
    const file = this.files.get(fileName);
    assert(file != null, "File not found");

    file.addImport(fileImport);
  }

  public addReExport(fileName: string, data: ReExportData) {
    const file = this.files.get(fileName);
    assert(file != null, "File not found");

    file.addReExport(data);
  }

  public setEntryPoint(fileName: string, entryPoint: EntryPoint) {
    const file = this.files.get(fileName);
    assert(file != null, "File not found");

    file.setEntryPoint(entryPoint);
  }

  public has(fileName: string) {
    return this.files.has(fileName);
  }

  public setResolving(value: boolean) {
    this.isResolving = value;
  }

  public get(fileName: string) {
    const file = this.files.get(fileName);
    assert(file != null, `File not found: ${fileName}`);
    return file;
  }

  public getImport(fileName: string, localName: string) {
    // Resolve tasks can name a file that this package does not own (nested
    // workspace packages keep their files out of the parent DB). A missing file
    // means "no import recorded here" and must not abort the whole analysis.
    const file = this.files.get(fileName);
    if (!file) return undefined;
    return file.import.get(localName);
  }

  public getComId(fileName: string, localName: string) {
    const file = this.get(fileName);

    if (Object.hasOwn(file.export, localName)) {
      return (
        file.export[localName]?.id ??
        this.getVariableID(fileName, localName) ??
        getDeterministicId(fileName, localName)
      );
    }

    return (
      this.getVariableID(fileName, localName) ??
      getDeterministicId(fileName, localName)
    );
  }

  public getVariableID(fileName: string, name: string): string | null {
    const file = this.files.get(fileName);
    if (file == null) {
      return null;
    }

    return file.getVariableID(name);
  }

  public getData(): JsonData["files"] {
    return Object.fromEntries(
      Array.from(this.files.entries()).map(([k, value]) => [
        k,
        value.getData(),
      ]),
    );
  }

  // Per-file serialization: stringifies one file at a time so the whole files
  // Record never materializes. Companion to getData() (kept unchanged for
  // compatibility), used by the streaming JSON output path. Passing `pretty`
  // yields JSON.stringify(file.getData(), null, 2) per file, which re-indented
  // by the caller is byte-identical to pretty-printing the whole Record.
  public forEachFileJson(
    callback: (entry: { path: string; json: string }) => void,
    pretty?: boolean,
  ): void {
    for (const [path, file] of this.files.entries()) {
      callback({
        path,
        json: pretty
          ? JSON.stringify(file.getData(), null, 2)
          : JSON.stringify(file.getData()),
      });
    }
  }

  public addExport(
    fileName: string,
    exportData: Omit<ComponentFileExport, "id">,
  ) {
    const file = this.get(fileName);

    return file.addExport(exportData);
  }

  public addStarExport(fileName: string, source: string) {
    const file = this.get(fileName);
    if (!file.starExports.includes(source)) {
      file.starExports.push(source);
    }
  }

  public getDefaultExport(fileName: string) {
    const file = this.get(fileName);
    return file.defaultExport;
  }

  public addVariable(fileName: string, variable: Variable) {
    // resolve propType
    const file = this.get(fileName);

    return file.addVariable(variable);
  }

  public addMemo(
    fileName: string,
    loc: VariableLoc,
    memo: Omit<Memo, "id"> & { name: VariableName },
  ) {
    const file = this.get(fileName);

    return file.addMemo(loc, {
      ...memo,
    });
  }

  public addCallback(
    fileName: string,
    loc: VariableLoc,
    callback: Omit<Memo, "id"> & { name: VariableName },
  ) {
    const file = this.get(fileName);

    return file.addCallback(loc, {
      ...callback,
    });
  }

  public addCallHook(
    fileName: string,
    loc: VariableLoc,
    callHook: Parameters<File["addCallHook"]>[1],
  ) {
    const file = this.get(fileName);

    return file.addCallHook(loc, callHook);
  }

  public addContext(
    fileName: string,
    loc: VariableLoc,
    context: Parameters<File["addContext"]>[1],
  ) {
    const file = this.get(fileName);

    return file.addContext(loc, context);
  }

  public getComponent(
    fileName: string,
    id: string,
  ): ComponentVariable | undefined {
    const file = this.get(fileName);
    const variable = file.var.get(id);
    if (variable && isComponentVariable(variable)) {
      return variable;
    }
    return undefined;
  }

  public getVariableFromLoc(
    fileName: string,
    loc: VariableLoc,
  ): Variable | undefined {
    const file = this.get(fileName);
    return file.getVariable(loc);
  }

  public getHookInfoFromLoc(
    fileName: string,
    loc: VariableLoc,
  ): BaseFunctionVariable<VarKind> | undefined {
    const file = this.get(fileName);
    const v = file.getHookInfoFromLoc(loc);
    if (v && isBaseFunctionVariable(v)) {
      return v;
    }
    return undefined;
  }

  public getReactFunctionFromLoc(
    fileName: string,
    loc: VariableLoc,
  ): ReactFunctionVariable | undefined {
    const file = this.get(fileName);

    return file?.getReactFunctionFromLoc(loc);
  }

  public getComponentFromLoc(
    fileName: string,
    loc: VariableLoc,
  ): ComponentVariable | undefined {
    const file = this.get(fileName);
    const variable = file.getVariable(loc);
    if (variable && isComponentVariable(variable)) {
      return variable;
    }

    return undefined;
  }

  public getHookFromLoc(
    fileName: string,
    loc: VariableLoc,
  ): HookVariable | undefined {
    const file = this.get(fileName);
    const variable = file.getVariable(loc);
    if (variable && isHookVariable(variable)) {
      return variable;
    }

    return undefined;
  }

  public addVariableDependency(
    fileName: string,
    parent: string,
    dependency: ComponentFileVarDependency,
  ) {
    const file = this.get(fileName);

    file.addVariableDependency(parent, dependency);
  }

  private isWorkspaceDependencyImport(source: string, filePath: string) {
    // `ImportDeclaration` stores the resolved target, so an import of another
    // workspace package arrives as a relative path (`../sdk/src/index.ts`)
    // instead of its package name. Such a path leaves this package and can
    // only be resolved during the workspace merge.
    if (source.startsWith(".")) {
      const packageDir = path.resolve(this.src_dir);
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
    const resolvedFileName = filePath.startsWith("/")
      ? path.join(this.src_dir, filePath)
      : resolvePath(this.src_dir, filePath);

    return (
      currentScope != null &&
      sourceScope === currentScope &&
      this.packageJson.isDependency(source, resolvedFileName)
    );
  }

  private getImportSymbolId(filePath: string, localName: string) {
    return `symbol:import:${filePath}:${localName}`;
  }

  private resolveSourceFileFromModule(
    currentFilePath: string,
    source: string,
  ): string | null {
    let normalizedSource: string;
    if (source.startsWith(".") || source.startsWith("/")) {
      const currentDir = path.posix.dirname(currentFilePath);
      normalizedSource = source.startsWith("/")
        ? path.posix.normalize(source)
        : path.posix.normalize(path.posix.join(currentDir, source));
    } else {
      return this.has(source) ? source : null;
    }

    if (this.has(normalizedSource)) {
      return normalizedSource;
    }

    for (const extension of FILE_EXTENSIONS) {
      if (this.has(`${normalizedSource}${extension}`)) {
        return `${normalizedSource}${extension}`;
      }
      if (this.has(path.posix.join(normalizedSource, `index${extension}`))) {
        return path.posix.join(normalizedSource, `index${extension}`);
      }
    }

    return null;
  }

  private getExportIdFromImportSource(
    currentFilePath: string,
    source: string,
    exportName: string,
    importKind: ComponentFileImport["importKind"] = "type",
  ) {
    const resolvedSource = this.resolveSourceFileFromModule(
      currentFilePath,
      source,
    );
    if (!this.isResolving || !resolvedSource || !this.has(resolvedSource)) {
      return undefined;
    }

    const sourceFile = this.get(resolvedSource);
    return sourceFile.getExport(
      {
        localName: exportName,
        importedName: exportName,
        source: resolvedSource,
        type: "named",
        importKind,
      },
      this,
    );
  }

  private getRefTypeResolution(
    name: string,
    file: File,
  ): {
    id: string;
    resolvedId?: string | undefined;
    unresolvedWorkspace?: boolean | undefined;
  } | null {
    const varId = file.getVariableID(name);
    if (varId) return { id: varId };

    const type = file.getTypeFromName(name);
    if (type) return { id: type.id };

    if (file.getTypeByID(name)) return { id: name };

    if (file.import?.has(name)) {
      const importData = file.import.get(name);
      if (importData) {
        if (this.isResolving && this.has(importData.source)) {
          const sourceFile = this.get(importData.source);
          if (sourceFile) {
            const exportId = sourceFile.getExport(importData, this);
            if (exportId) {
              return { id: exportId };
            }
          }
        }

        if (this.isWorkspaceDependencyImport(importData.source, file.path)) {
          return {
            id: this.getImportSymbolId(file.path, importData.localName),
            resolvedId: importData.resolvedId,
            unresolvedWorkspace: importData.unresolvedWorkspace ?? true,
          };
        }
      }
    }

    return null;
  }

  public getRefTypeId(name: string, file: File): string | undefined {
    return this.getRefTypeResolution(name, file)?.id;
  }

  private updateTypeDataLiteral(
    typeData: TypeDataLiteralTypeLiteral,
    file: File,
    params: Set<string>,
  ): boolean {
    if (typeData.type === "template") {
      for (const expr of typeData.expression) {
        return this.updateTypeDataID(expr, file, params);
      }
    } else if (typeData.type === "unary") {
      return this.updateTypeDataLiteral(typeData.argument, file, params);
    }

    return true;
  }

  private getTypeDataRefName(typeData: TypeDataRef): string {
    if (typeData.refType === "named") {
      return typeData.name;
    } else {
      assert(typeData.names?.length > 0);
      return typeData.names[0]!;
    }
  }

  private applyTypeResolution(
    typeData: TypeDataRef | TypeDataImport,
    resolution: {
      id: string;
      resolvedId?: string | undefined;
      unresolvedWorkspace?: boolean | undefined;
    },
    options?: {
      keepQualified?: boolean;
      qualifiedMember?: string;
    },
  ) {
    if ("refType" in typeData) {
      if (options?.keepQualified) {
        if (typeData.refType === "qualified" && typeData.names.length > 0) {
          typeData.names[0] = resolution.id;
          if (options.qualifiedMember) {
            typeData.names[1] = options.qualifiedMember;
          }
        }
      } else if (typeData.refType === "named") {
        typeData.name = resolution.id;
      } else {
        const ref = typeData as unknown as Record<string, unknown>;
        ref.refType = "named";
        ref.name = resolution.id;
        delete ref.names;
      }
    } else {
      typeData.name = resolution.id;
    }

    if (resolution.resolvedId) {
      typeData.resolvedId = resolution.resolvedId;
    }
    if (resolution.unresolvedWorkspace) {
      typeData.unresolvedWorkspace = true;
    } else {
      delete typeData.unresolvedWorkspace;
    }
  }

  private getQualifiedRefTypeResolution(
    typeData: TypeDataRef,
    file: File,
  ): {
    id: string;
    resolvedId?: string | undefined;
    unresolvedWorkspace?: boolean | undefined;
  } | null {
    if (typeData.refType !== "qualified" || typeData.names.length !== 2) {
      return null;
    }

    const [namespaceName, exportName] = typeData.names;
    if (!namespaceName || !exportName) {
      return null;
    }

    const importData = file.import.get(namespaceName);
    if (!importData || importData.type !== "namespace") {
      return null;
    }

    const localExportId = this.getExportIdFromImportSource(
      file.path,
      importData.source,
      exportName,
      importData.importKind,
    );
    if (localExportId) {
      return { id: localExportId };
    }

    if (this.isWorkspaceDependencyImport(importData.source, file.path)) {
      return {
        id: this.getImportSymbolId(file.path, importData.localName),
        resolvedId: importData.resolvedId,
        unresolvedWorkspace: importData.unresolvedWorkspace ?? true,
      };
    }

    return null;
  }

  private getImportTypeResolution(
    typeData: TypeDataImport,
    file: File,
  ): {
    id: string;
    resolvedId?: string | undefined;
    unresolvedWorkspace?: boolean | undefined;
  } | null {
    if (typeData.qualifier) {
      const localExportId = this.getExportIdFromImportSource(
        file.path,
        typeData.name,
        typeData.qualifier,
      );
      if (localExportId) {
        return { id: localExportId };
      }
    }

    if (this.isWorkspaceDependencyImport(typeData.name, file.path)) {
      return {
        id: typeData.name,
        resolvedId: typeData.resolvedId,
        unresolvedWorkspace: typeData.unresolvedWorkspace ?? true,
      };
    }

    return null;
  }

  private _resolveTypeRef(
    typeData: TypeDataRef,
    file: File,
    params: Set<string>,
  ): boolean {
    const name = this.getTypeDataRefName(typeData);
    if (params.has(name)) return true;

    if (typeData.unresolvedWorkspace) {
      if (typeData.params) {
        for (const param of typeData.params) {
          if (!this.updateTypeDataID(param, file, params)) return false;
        }
      }
      return true;
    }

    const resolution =
      (typeData.refType === "qualified"
        ? this.getQualifiedRefTypeResolution(typeData, file)
        : null) || this.getRefTypeResolution(name, file);
    if (resolution != null) {
      const resolutionOptions =
        typeData.refType === "qualified"
          ? typeData.names[1]
            ? {
                keepQualified: !!resolution.unresolvedWorkspace,
                qualifiedMember: typeData.names[1],
              }
            : {
                keepQualified: !!resolution.unresolvedWorkspace,
              }
          : undefined;
      this.applyTypeResolution(typeData, resolution, {
        ...resolutionOptions,
      });
    } else if (this.isExternalTypeRef(typeData, file)) {
      // External types keep their generic arguments untouched: resolving them
      // would rewrite local aliases (e.g. `Parameters<func>`) into ids.
      return true;
    } else {
      return false;
    }

    if (typeData.params) {
      for (const param of typeData.params) {
        if (!this.updateTypeDataID(param, file, params)) return false;
      }
    }

    return true;
  }

  /**
   * A type reference rooted in an external import (`React.ReactNode`,
   * `@tanstack/react-query`) can never resolve inside this workspace. Treat it
   * as external rather than failing the whole type, which would drop every
   * property of a props or state type that mentions it.
   */
  private isExternalTypeRef(typeData: TypeDataRef, file: File): boolean {
    const rootName =
      typeData.refType === "qualified" ? typeData.names[0] : typeData.name;
    if (!rootName) return false;

    const importData = file.import.get(rootName);
    if (!importData) return true;

    return (
      !importData.source.startsWith(".") &&
      importData.resolvedId == null &&
      !this.isWorkspaceDependencyImport(importData.source, file.path)
    );
  }

  private static TYPE_DATA_HANDLERS: {
    [K in keyof TypeDataHandlerMap]: TypeDataHandler<TypeDataHandlerMap[K]>;
  } = {
    ref: (db, td: TypeDataRef, file, params) =>
      db._resolveTypeRef(td, file, params),
    import: (db, td: TypeDataImport, file, _params) => {
      if (td.unresolvedWorkspace) {
        return true;
      }

      const resolution = db.getImportTypeResolution(td, file);
      if (!resolution) {
        return false;
      }

      db.applyTypeResolution(td, resolution);
      return true;
    },
    query: (db, td: TypeDataQuery, file, params) => {
      if (td.expr.type === "import") {
        return FileDB.TYPE_DATA_HANDLERS.import(db, td.expr, file, params);
      }
      return true;
    },
    union: (db, td: TypeDataTypeBodyUnion, file, params) =>
      td.members.every((m) => db.updateTypeDataID(m, file, params)),
    intersection: (db, td: TypeDataTypeBodyIntersection, file, params) =>
      td.members.every((m) => db.updateTypeDataID(m, file, params)),
    array: (db, td: TypeDataArray, file, params) =>
      db.updateTypeDataID(td.element, file, params),
    parenthesis: (db, td: TypeDataTypeBodyParathesis, file, params) =>
      db.updateTypeDataID(td.members, file, params),
    "type-literal": (db, td: TypeDataTypeBodyLiteral, file, params) =>
      td.members.every((m) => {
        if (m.signatureType === "method") {
          for (const p of m.parameters) {
            if (p.typeData && !db.updateTypeDataID(p.typeData, file, params)) {
              return false;
            }
          }

          for (const param of m.params) {
            if (
              param.constraint &&
              !db.updateTypeDataID(param.constraint, file, params)
            ) {
              return false;
            }
            if (
              param.default &&
              !db.updateTypeDataID(param.default, file, params)
            ) {
              return false;
            }
          }

          return db.updateTypeDataID(m.return, file, params);
        }

        return db.updateTypeDataID(m.type, file, params);
      }),
    "literal-type": (
      db,
      td: { literal: TypeDataLiteralTypeLiteral },
      file,
      params,
    ) => db.updateTypeDataLiteral(td.literal, file, params),
    function: (db, td: TypeDataFunction, file, params) => {
      for (const p of td.parameters) {
        if (p.typeData && !db.updateTypeDataID(p.typeData, file, params))
          return false;
      }

      for (const param of td.params) {
        if (
          param.constraint &&
          !db.updateTypeDataID(param.constraint, file, params)
        )
          return false;
        if (param.default && !db.updateTypeDataID(param.default, file, params))
          return false;
      }

      return db.updateTypeDataID(td.return, file, params);
    },
    tuple: (db, td: TypeDataTuple, file, params) =>
      td.elements.every((e) => db.updateTypeDataID(e.typeData, file, params)),
    "index-access": (db, td: TypeDataIndexAccess, file, params) =>
      db.updateTypeDataID(td.indexType, file, params) &&
      db.updateTypeDataID(td.objectType, file, params),
    object: (_db, _td, _file, _params) => true,
    symbol: (_db, _td, _file, _params) => true,
    this: (_db, _td, _file, _params) => true,
    intrinsic: (_db, _td, _file, _params) => true,
    "type-operator": (db, td: TypeDataTypeOperator, file, params) =>
      db.updateTypeDataID(td.typeAnnotation, file, params),
    constructor: (db, td: TypeDataConstructor, file, params) => {
      for (const p of td.parameters) {
        if (p.typeData && !db.updateTypeDataID(p.typeData, file, params))
          return false;
      }
      for (const param of td.params) {
        if (
          param.constraint &&
          !db.updateTypeDataID(param.constraint, file, params)
        )
          return false;
        if (param.default && !db.updateTypeDataID(param.default, file, params))
          return false;
      }
      return db.updateTypeDataID(td.return, file, params);
    },
    "type-predicate": (db, td: TypeDataPredicate, file, params) => {
      if (td.typeAnnotation && !db.updateTypeDataID(td.typeAnnotation, file, params))
        return false;
      return true;
    },
    "conditional-type": (db, td: TypeDataConditional, file, params) =>
      db.updateTypeDataID(td.checkType, file, params) &&
      db.updateTypeDataID(td.extendsType, file, params) &&
      db.updateTypeDataID(td.trueType, file, params) &&
      db.updateTypeDataID(td.falseType, file, params),
    "infer-type": (db, td: TypeDataInfer, file, params) => {
      if (td.constraint && !db.updateTypeDataID(td.constraint, file, params))
        return false;
      return true;
    },
    "mapped-type": (db, td: TypeDataMapped, file, params) => {
      if (
        td.typeParameter.constraint &&
        !db.updateTypeDataID(td.typeParameter.constraint, file, params)
      )
        return false;
      if (
        td.typeParameter.default &&
        !db.updateTypeDataID(td.typeParameter.default, file, params)
      )
        return false;
      if (td.nameType && !db.updateTypeDataID(td.nameType, file, params))
        return false;
      if (td.typeAnnotation && !db.updateTypeDataID(td.typeAnnotation, file, params))
        return false;
      return true;
    },
  };

  private hasTypeDataHandler(
    kind: string,
  ): kind is keyof typeof FileDB.TYPE_DATA_HANDLERS {
    return kind in FileDB.TYPE_DATA_HANDLERS;
  }

  public updateTypeDataID(
    typeData: TypeData,
    file: File,
    params: Set<string>,
  ): boolean {
    if (typeData.type === "ref") {
      return FileDB.TYPE_DATA_HANDLERS.ref(this, typeData, file, params);
    } else if (typeData.type === "import") {
      return FileDB.TYPE_DATA_HANDLERS.import(this, typeData, file, params);
    } else if (typeData.type === "query") {
      return FileDB.TYPE_DATA_HANDLERS.query(this, typeData, file, params);
    } else if (typeData.type === "union") {
      return FileDB.TYPE_DATA_HANDLERS.union(this, typeData, file, params);
    } else if (typeData.type === "intersection") {
      return FileDB.TYPE_DATA_HANDLERS.intersection(
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "array") {
      return FileDB.TYPE_DATA_HANDLERS.array(this, typeData, file, params);
    } else if (typeData.type === "parenthesis") {
      return FileDB.TYPE_DATA_HANDLERS.parenthesis(
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "type-literal") {
      return FileDB.TYPE_DATA_HANDLERS["type-literal"](
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "literal-type") {
      return FileDB.TYPE_DATA_HANDLERS["literal-type"](
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "function") {
      return FileDB.TYPE_DATA_HANDLERS.function(this, typeData, file, params);
    } else if (typeData.type === "tuple") {
      return FileDB.TYPE_DATA_HANDLERS.tuple(this, typeData, file, params);
    } else if (typeData.type === "index-access") {
      return FileDB.TYPE_DATA_HANDLERS["index-access"](
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "object") {
      return FileDB.TYPE_DATA_HANDLERS.object(this, typeData, file, params);
    } else if (typeData.type === "symbol") {
      return FileDB.TYPE_DATA_HANDLERS.symbol(this, typeData, file, params);
    } else if (typeData.type === "this") {
      return FileDB.TYPE_DATA_HANDLERS.this(this, typeData, file, params);
    } else if (typeData.type === "intrinsic") {
      return FileDB.TYPE_DATA_HANDLERS.intrinsic(this, typeData, file, params);
    } else if (typeData.type === "type-operator") {
      return FileDB.TYPE_DATA_HANDLERS["type-operator"](
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "constructor") {
      return FileDB.TYPE_DATA_HANDLERS.constructor(this, typeData, file, params);
    } else if (typeData.type === "type-predicate") {
      return FileDB.TYPE_DATA_HANDLERS["type-predicate"](
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "conditional-type") {
      return FileDB.TYPE_DATA_HANDLERS["conditional-type"](
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "infer-type") {
      return FileDB.TYPE_DATA_HANDLERS["infer-type"](
        this,
        typeData,
        file,
        params,
      );
    } else if (typeData.type === "mapped-type") {
      return FileDB.TYPE_DATA_HANDLERS["mapped-type"](
        this,
        typeData,
        file,
        params,
      );
    }
    return true;
  }

  public resolveComPropsTsTypeID(id: string, fileName: string): boolean {
    const file = this.get(fileName);

    // Components declared inside another function (a helper or a test
    // callback) live in that function's scope, not at the module level, so the
    // id has to be looked up through the nested scopes as well.
    const com = file.var.get(id, true);
    if (com == null) return false;

    if (!isComponentVariable(com)) return true;
    if (com.propType == null) return true;

    if (!this.updateTypeDataID(com.propType, file, new Set<string>())) {
      return false;
    }

    const properties = this.extractPropertiesFromType(com.propType, file);
    const existingPropNames = new Set(com.props.map((p) => p.name));
    const newProps = properties
      .filter((prop) => !existingPropNames.has(prop.name))
      .map((prop) => {
        const propBase = {
          name: prop.name,
          type: prop.type,
          kind: "prop" as const,
          loc: prop.loc,
        };
        return {
          id: `${com.id}:prop:${prop.name}`,
          ...propBase,
          hash: getDeterministicId(JSON.stringify(propBase)),
        };
      });

    com.props = [...com.props, ...newProps];

    return true;
  }

  public resolveComClassStateTsTypeID(id: string, fileName: string): boolean {
    const file = this.get(fileName);

    const com = file.var.get(id);
    if (com == null) return false;

    if (!isClassComponentVariable(com)) return true;
    if (com.stateType == null) return true;

    if (!this.updateTypeDataID(com.stateType, file, new Set<string>())) {
      return false;
    }

    const properties = this.extractPropertiesFromType(com.stateType, file);
    for (const prop of properties) {
      const stateId = getDeterministicId(file.path, id, "state", prop.name);
      if (!com.states.has(stateId)) {
        file.addStateVariable(id, prop.name, prop.loc, prop.type ? { type: prop.type } as TypeData : undefined);
      }
    }

    return true;
  }

  private extractPropertiesFromType(
    type: TypeData,
    file: File,
    visited: Set<string> = new Set(),
  ): { name: string; type: string; loc: VariableLoc }[] {
    if (type.type === "ref") {
      const name = type.refType === "named" ? type.name : type.names[0];
      if (!name || visited.has(name)) return [];
      visited.add(name);

      let typeDeclare = file.getTypeByID(name);
      if (!typeDeclare) {
        typeDeclare = file.getTypeFromName(name);
      }
      if (typeDeclare) {
        if (typeDeclare.type === "interface") {
          const props: { name: string; type: string; loc: VariableLoc }[] =
            typeDeclare.body
            .filter(
              (b): b is TypeDataLiteralBodyProperty =>
                b.signatureType === "property",
            )
            .map((b) => ({
              name: b.name,
              type: b.type.type,
              loc: b.loc || { line: 0, column: 0 },
            }));

          if (typeDeclare.extends) {
            for (const ext of typeDeclare.extends) {
              const extFile = this.getRefTypeFile(ext, file);
              const extType = this.getRefType(ext, file);
              if (extFile && extType) {
                props.push(
                  ...this.extractPropertiesFromType(extType, extFile, visited),
                );
              }
            }
          }
          return props;
        } else if (typeDeclare.type === "type") {
          return this.extractPropertiesFromType(
            typeDeclare.body,
            file,
            visited,
          );
        }
      }
    } else if (type.type === "type-literal") {
      return type.members
        .filter(
          (b): b is TypeDataLiteralBodyProperty =>
            b.signatureType === "property",
        )
        .map((b) => ({
          name: b.name,
          type: b.type.type,
          loc: b.loc || { line: 0, column: 0 },
        }));
    } else if (type.type === "intersection") {
      return type.members.flatMap((t) =>
        this.extractPropertiesFromType(t, file, visited),
      );
    }

    return [];
  }

  private getRefType(ref: string, file: File): TypeData | undefined {
    const id = this.getRefTypeId(ref, file);
    if (!id) return undefined;

    const targetFile = this.getRefTypeFile(ref, file) || file;
    const typeDeclare = targetFile.getType(id);
    if (!typeDeclare) return undefined;

    if (typeDeclare.type === "type") {
      return typeDeclare.body;
    }
    return {
      type: "ref",
      refType: "named",
      name: typeDeclare.name as unknown as string,
    } as TypeData;
  }

  private getRefTypeFile(ref: string, file: File): File | undefined {
    const importData = file.import.get(ref);
    if (importData && importData.resolvedId) {
      const parts = importData.resolvedId.split(":");
      const filePath = parts[2];
      if (filePath) {
        return this.get(filePath);
      }
    }
    return undefined;
  }

  public resolveTsTypeID(typeDeclare: TypeDataDeclare, file: File): boolean {
    const params = new Set<string>();
    let allResolved = true;

    if (typeDeclare.params) {
      for (const param of Object.values(typeDeclare.params || {})) {
        params.add(param.name);

        if (param.constraint && param.constraint.type === "ref") {
          if (!this._resolveTypeRef(param.constraint, file, params)) {
            allResolved = false;
          }
        }

        if (param.default && param.default.type === "ref") {
          if (!this._resolveTypeRef(param.default, file, params)) {
            allResolved = false;
          }
        }
      }
    }

    if (typeDeclare.type === "interface") {
      if (typeDeclare.extends) {
        for (const [i, ex] of typeDeclare.extends.entries()) {
          const id = this.getRefTypeId(ex, file);
          if (id != null) {
            typeDeclare.extends[i] = id;
          } else {
            allResolved = false;
          }
        }
      }

      for (const body of typeDeclare.body) {
        if (body.signatureType === "method") {
          for (const p of body.parameters) {
            if (
              p.typeData &&
              !this.updateTypeDataID(p.typeData, file, params)
            ) {
              allResolved = false;
            }
          }

          for (const param of body.params) {
            if (
              param.constraint &&
              !this.updateTypeDataID(param.constraint, file, params)
            ) {
              allResolved = false;
            }
            if (
              param.default &&
              !this.updateTypeDataID(param.default, file, params)
            ) {
              allResolved = false;
            }
          }

          if (!this.updateTypeDataID(body.return, file, params)) {
            allResolved = false;
          }
        } else {
          if (!this.updateTypeDataID(body.type, file, params)) {
            allResolved = false;
          }
        }
      }
    } else if (typeDeclare.type === "type") {
      if (!this.updateTypeDataID(typeDeclare.body, file, params)) {
        allResolved = false;
      }
    }

    return allResolved;
  }

  public addTsTypes(
    fileName: string,
    type:
      | Omit<TypeDataDeclareInterface, "id">
      | Omit<TypeDataDeclareType, "id">,
  ) {
    const file = this.get(fileName);

    const id = file.getNewVarID(type.name, file.var);
    const typeDeclare: TypeDataDeclare =
      type.type === "interface" ? { ...type, id } : { ...type, id };

    this.resolveTsTypeID(typeDeclare, file);

    file.addTsTypes(type.loc, typeDeclare);

    return typeDeclare;
  }

  public addRender(
    fileName: string,
    srcId: string,
    instanceId: string,
    tag: string,
    dependencies: ComponentInfoRenderDependency[],
    isDependency: boolean,
    loc: VariableLoc,
    kind: ComponentInfoRender["kind"],
    parentId?: string,
  ) {
    const file = this.get(fileName);

    return file.addRender(
      srcId,
      instanceId,
      tag,
      dependencies,
      isDependency,
      loc,
      kind,
      parentId,
    );
  }
}
