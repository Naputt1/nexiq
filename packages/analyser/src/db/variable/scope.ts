import type {
  ComponentFileBlockScope,
  ComponentFileVar,
  ComponentInfoRender,
  VariableLoc,
  VariableScope,
  VarKind,
  DBBatch,
} from "@nexiq/shared";
import {
  getBodyScopeIdForVariable,
  getVarSkeletonKey,
  toVarSkeleton,
  type PersistedVarSkeletons,
  type Variable,
} from "./variable.ts";
import {
  getRenderParentEntityId,
  insertRenderTree,
} from "./jsx.ts";
import { isBaseFunctionVariable, isClassVariable } from "./type.ts";
import {
  getVariableNameKey,
  getPatternIdentifiers,
} from "../../analyzer/pattern.ts";
import type { BaseFunctionVariable } from "./baseFunctionVariable.ts";

export class Scope {
  private variables = new Map<string, Variable>();
  private childScopes: Scope[] = [];
  private nameToVariable = new Map<string, Variable>();
  private nameToId = new Map<string, string>();
  private nameToPath = new Map<string, string[]>();
  private prevIds = new Map<string, string>();

  type = "scope";

  constructor(
    public parent?: Scope,
    public owner?: Variable,
    public blockId?: string,
    public loc?: VariableScope,
  ) {}

  public static isLocInScope(loc: VariableLoc, scope: VariableScope): boolean {
    if (loc.line < scope.start.line || loc.line > scope.end.line) return false;
    if (loc.line === scope.start.line && loc.column < scope.start.column)
      return false;
    if (loc.line === scope.end.line && loc.column > scope.end.column)
      return false;
    return true;
  }

  public findDeepestScope(loc: VariableLoc): Scope {
    for (const childScope of this.childScopes) {
      if (childScope.loc && Scope.isLocInScope(loc, childScope.loc)) {
        return childScope.findDeepestScope(loc);
      }
    }

    for (const v of this.variables.values()) {
      if (isBaseFunctionVariable(v) || isClassVariable(v)) {
        if (v.scope && Scope.isLocInScope(loc, v.scope)) {
          return v.var.findDeepestScope(loc);
        }
      }
    }
    return this;
  }

  public findDeepestVariable(
    loc: VariableLoc,
  ): BaseFunctionVariable<VarKind> | undefined {
    let deepest: BaseFunctionVariable<VarKind> | undefined;

    for (const v of this.variables.values()) {
      if (isBaseFunctionVariable(v)) {
        if (v.scope && Scope.isLocInScope(loc, v.scope)) {
          const inner = v.var.findDeepestVariable(loc);
          if (inner) return inner;

          // If no inner match, this is a candidate
          deepest = v;
        }
      } else if (isClassVariable(v)) {
        if (v.scope && Scope.isLocInScope(loc, v.scope)) {
          const inner = v.var.findDeepestVariable(loc);
          if (inner) return inner;

          deepest = v as BaseFunctionVariable<VarKind>;
        }
      }
    }

    return deepest;
  }

  public initPrevIds(vars: Record<string, ComponentFileVar>) {
    for (const v of Object.values(vars || {})) {
      if (v.name && v.id) {
        const nameKey = getVariableNameKey(v.name);
        this.prevIds.set(nameKey, v.id);
      }
    }
  }

  public getPrevId(name: string): string | undefined {
    return this.prevIds.get(name);
  }

  public add(v: Variable) {
    this.variables.set(v.id, v);
    const nameKey = getVariableNameKey(v.name);
    this.nameToVariable.set(nameKey, v);
    this.nameToId.set(nameKey, v.id);

    // Register all identifiers in the pattern
    // We want identifiers to point to their specific nested IDs anchored to the variable ID
    const identifiers = getPatternIdentifiers(v.name, v.id);

    for (const id of identifiers) {
      this.nameToVariable.set(id.name, v);
      this.nameToId.set(id.name, id.id);
      this.nameToPath.set(id.name, id.path);
    }

    if (
      this.owner &&
      (isBaseFunctionVariable(this.owner) || isClassVariable(this.owner))
    ) {
      v.parent = this.owner;
    }
    if (isBaseFunctionVariable(v) || isClassVariable(v)) {
      if (v.var) {
        v.var.parent = this;
        v.var.owner = v;
      }
    }
  }

  public addChildScope(scope: Scope) {
    const existing = this.childScopes.find(
      (child) => child.blockId && child.blockId === scope.blockId,
    );
    if (existing) {
      return existing;
    }

    this.childScopes.push(scope);
    this.childScopes.sort((a, b) => {
      const aStart = a.loc?.start.line ?? 0;
      const bStart = b.loc?.start.line ?? 0;
      if (aStart !== bStart) return aStart - bStart;
      return (a.loc?.start.column ?? 0) - (b.loc?.start.column ?? 0);
    });
    return scope;
  }

  public getChildScopes() {
    return this.childScopes.values();
  }

  public get(id: string, recursive = false): Variable | undefined {
    let v = this.variables.get(id);
    if (v) return v;
    if (recursive) {
      for (const childScope of this.childScopes) {
        v = childScope.get(id, true);
        if (v) return v;
      }

      for (const value of this.variables.values()) {
        if (
          (isBaseFunctionVariable(value) || isClassVariable(value)) &&
          value.var
        ) {
          v = value.var.get(id, true);
          if (v) return v;
        }
      }
    }
    return undefined;
  }

  public getByName(name: string): Variable | undefined {
    const v = this.nameToVariable.get(name);
    if (v) return v;
    return this.parent?.getByName(name);
  }

  public getIdByName(name: string): string | undefined {
    const id = this.nameToId.get(name);
    if (id) return id;
    return this.parent?.getIdByName(name);
  }

  public merge(other?: Scope | Record<string, ComponentFileVar>) {
    if (!other) return;

    if (!(other instanceof Scope)) {
      for (const variable of Object.values(other)) {
        const existing = this.variables.get(variable.id);
        if (existing) {
          continue;
        }

        this.prevIds.set(getVariableNameKey(variable.name), variable.id);
      }
      return;
    }

    for (const [id, v] of other.variables) {
      if (!this.variables.has(id)) {
        this.variables.set(id, v);
        v.parent = this;
      } else {
        const existing = this.variables.get(id)!;
        existing.merge(v as Parameters<typeof existing.merge>[0]);
      }
    }
  }

  public values() {
    return this.variables.values();
  }

  public getData(): Record<string, ComponentFileVar> {
    const data: Record<string, ComponentFileVar> = {};
    for (const [id, v] of this.variables) {
      data[id] = v.getData();
    }
    return data;
  }

  public getBlockScopes(): ComponentFileBlockScope[] {
    const data: ComponentFileBlockScope[] = [];

    for (const variable of this.variables.values()) {
      if (
        (isBaseFunctionVariable(variable) || isClassVariable(variable)) &&
        variable.var
      ) {
        data.push(...variable.var.getBlockScopes());
      }
    }

    for (const childScope of this.childScopes) {
      if (childScope.blockId && childScope.loc) {
        let parentId: string | undefined;
        if (childScope.parent?.blockId) {
          parentId = childScope.parent.blockId;
        } else if (childScope.parent?.owner) {
          parentId = `scope:block:${childScope.parent.owner.id}`;
        }

        data.push({
          id: childScope.blockId,
          parentId,
          scope: childScope.loc,
        });
      }

      data.push(...childScope.getBlockScopes());
    }

    return data;
  }

  /**
   * The nearest variable that owns this scope, walking up the scope chain.
   * Block scopes are created without an owner, so their variables belong to
   * the enclosing function/class variable's scope.
   */
  private getOwnerVariable(): Variable | undefined {
    let scope: Scope | undefined = this;
    while (scope) {
      if (scope.owner) return scope.owner;
      scope = scope.parent;
    }
    return undefined;
  }

  public toDBRow(
    batch: DBBatch,
    scopeId: string,
    _parentScopeId: string | null,
    skeletons?: PersistedVarSkeletons,
    positions?: Map<string, number>,
  ): void {
    // 1. Process variables in this scope. Parent-child edges are emitted for
    // relational consumers, but the canonical nesting source for rebuilding
    // the var tree is the scope graph (`entities.scope_id` + `scopes.parent_id`):
    // it also covers block-scoped variables, which have no parent entity.
    const positionByScope = positions ?? new Map<string, number>();
    const owner = this.getOwnerVariable();
    for (const v of this.variables.values()) {
      v.toDBRow(batch, scopeId, skeletons);
      // JSX variables write their own render tree (including nested renders).
      // Every other variable's `children` render map (hook calls, data-var
      // renders) is only reachable through the var tree, so persist it here.
      if (v.type !== "jsx") {
        const children = (v as { children?: Record<string, ComponentInfoRender> })
          .children;
        if (children) {
          const parentEntityId = getRenderParentEntityId(v);
          for (const render of Object.values(children)) {
            insertRenderTree(batch, render, null, parentEntityId);
          }
        }
      }
      const position = positionByScope.get(scopeId) ?? 0;
      positionByScope.set(scopeId, position + 1);
      batch.varOccurrences.add({
        file_id: 0, // Placeholder, filled in by SqliteDB
        scope_id: scopeId,
        position,
        var_id: v.id,
        data_json: JSON.stringify(
          skeletons?.get(getVarSkeletonKey(v.id, v.loc)) ??
            toVarSkeleton(v.getData()),
        ),
      });
      if (owner) {
        batch.relations.add({
          from_id: owner.id,
          to_id: v.id,
          kind: "parent-child",
          line: null,
          column: null,
          data_json: null,
        });
      }
    }

    // 2. Process symbol mappings in this scope
    for (const [name, v] of this.nameToVariable) {
      const symbolId = this.nameToId.get(name)!;
      const path = this.nameToPath.get(name);
      batch.symbols.add({
        id: symbolId,
        entity_id: v.id,
        scope_id: scopeId,
        name,
        path: path ? JSON.stringify(path) : null,
        is_alias: symbolId !== v.id ? 1 : 0,
        has_default: 0,
        data_json: null,
      });
    }

    // 3. Process child scopes (blocks)
    for (const childScope of this.childScopes) {
      if (childScope.blockId && childScope.loc) {
        // getBlockScopes() derives a block's parentId from the block's own
        // parent pointer (block id or owning function/class), which can differ
        // from where it sits in this scope's childScopes list. Persist the same
        // pointer so the row fallback reproduces getBlockScopes byte-identically.
        const parent = childScope.parent;
        let parentRef: string | undefined;
        if (parent?.blockId) {
          parentRef = parent.blockId;
        } else if (parent?.owner) {
          parentRef = getBodyScopeIdForVariable(parent.owner, skeletons);
        }
        batch.scopes.add({
          id: childScope.blockId,
          file_id: 0, // Placeholder
          parent_id: scopeId,
          parent_ref: parentRef ?? null,
          kind: "block",
          entity_id: null,
          data_json: JSON.stringify(childScope.loc),
        });
        childScope.toDBRow(
          batch,
          childScope.blockId,
          scopeId,
          skeletons,
          positionByScope,
        );
      } else {
        // Nested scope without blockId (shouldn't happen often but let's be safe)
        childScope.toDBRow(
          batch,
          scopeId,
          _parentScopeId,
          skeletons,
          positionByScope,
        );
      }
    }
  }
}
