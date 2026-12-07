import type {
  ComponentFileBlockScope,
  ComponentFileVar,
  ComponentInfoRender,
  VariableLoc,
  VariableScope,
  VarKind,
  DBBatch,
} from "@nexiq/shared";
import type {
  PersistedVarSkeletons,
  Variable,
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

interface IndexedScope<T> {
  value: T;
  scope: VariableScope;
}

interface ScopeIndex<T> {
  entries: IndexedScope<T>[];
  /**
   * True when two spans in this index overlap (nested or identical). The
   * sorted-start binary search is only valid for disjoint spans, so callers
   * fall back to the original insertion-order scan in that case.
   */
  overlapping: boolean;
}

interface FunctionEntry {
  variable: BaseFunctionVariable<VarKind>;
  var: Scope;
}

function compareStart(a: VariableLoc, b: VariableLoc): number {
  return a.line === b.line ? a.column - b.column : a.line - b.line;
}

function buildIndex<T>(items: IndexedScope<T>[]): ScopeIndex<T> {
  // Drop spans that end before they start: they can never contain a loc, and
  // leaving them in the sorted list would break the "ends only grow" invariant.
  const entries = items.filter(
    (entry) => compareStart(entry.scope.end, entry.scope.start) >= 0,
  );
  entries.sort((a, b) => compareStart(a.scope.start, b.scope.start));

  let overlapping = false;
  let maxEnd: VariableLoc | undefined;
  for (const entry of entries) {
    const { start, end } = entry.scope;
    // With ends non-decreasing, a start at or before the previous maximum end
    // means two spans overlap (nested or identical).
    if (maxEnd && compareStart(start, maxEnd) <= 0) {
      overlapping = true;
      break;
    }
    maxEnd = end;
  }

  return { entries, overlapping };
}

function findEntry<T>(
  index: ScopeIndex<T>,
  loc: VariableLoc,
): IndexedScope<T> | undefined {
  const { entries } = index;
  let low = 0;
  let high = entries.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = entries[mid]!.scope.start;
    if (
      start.line < loc.line ||
      (start.line === loc.line && start.column <= loc.column)
    ) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (found === -1) return undefined;
  const entry = entries[found]!;
  return Scope.isLocInScope(loc, entry.scope) ? entry : undefined;
}

export class Scope {
  private variables = new Map<string, Variable>();
  private childScopes: Scope[] = [];
  private nameToVariable = new Map<string, Variable>();
  private nameToId = new Map<string, string>();
  private nameToPath = new Map<string, string[]>();
  private prevIds = new Map<string, string>();

  private childScopeIndex: ScopeIndex<Scope> | undefined;
  private functionIndex: ScopeIndex<FunctionEntry> | undefined;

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
    const childIndex = this.getChildScopeIndex();
    if (!childIndex.overlapping) {
      const child = findEntry(childIndex, loc);
      if (child) return child.value.findDeepestScope(loc);
    } else {
      for (const childScope of this.childScopes) {
        if (childScope.loc && Scope.isLocInScope(loc, childScope.loc)) {
          return childScope.findDeepestScope(loc);
        }
      }
    }

    const functionIndex = this.getFunctionIndex();
    if (!functionIndex.overlapping) {
      const entry = findEntry(functionIndex, loc);
      if (entry) return entry.value.var.findDeepestScope(loc);
    } else {
      for (const v of this.variables.values()) {
        if (isBaseFunctionVariable(v) || isClassVariable(v)) {
          if (v.scope && Scope.isLocInScope(loc, v.scope)) {
            return v.var.findDeepestScope(loc);
          }
        }
      }
    }

    return this;
  }

  public findDeepestVariable(
    loc: VariableLoc,
  ): BaseFunctionVariable<VarKind> | undefined {
    const functionIndex = this.getFunctionIndex();
    if (!functionIndex.overlapping) {
      const entry = findEntry(functionIndex, loc);
      if (!entry) return undefined;
      return entry.value.var.findDeepestVariable(loc) ?? entry.value.variable;
    }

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

  private getChildScopeIndex(): ScopeIndex<Scope> {
    if (!this.childScopeIndex) {
      const items: IndexedScope<Scope>[] = [];
      for (const scope of this.childScopes) {
        if (scope.loc) items.push({ value: scope, scope: scope.loc });
      }
      this.childScopeIndex = buildIndex(items);
    }
    return this.childScopeIndex;
  }

  private getFunctionIndex(): ScopeIndex<FunctionEntry> {
    if (!this.functionIndex) {
      const items: IndexedScope<FunctionEntry>[] = [];
      for (const v of this.variables.values()) {
        if (!(isBaseFunctionVariable(v) || isClassVariable(v))) continue;
        if (!v.scope) continue;
        const variable = v as BaseFunctionVariable<VarKind>;
        items.push({ value: { variable, var: variable.var }, scope: v.scope });
      }
      this.functionIndex = buildIndex(items);
    }
    return this.functionIndex;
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
    const previous = this.variables.get(v.id);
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
      this.functionIndex = undefined;
      if (v.var) {
        v.var.parent = this;
        v.var.owner = v;
      }
    } else if (
      previous &&
      (isBaseFunctionVariable(previous) || isClassVariable(previous))
    ) {
      this.functionIndex = undefined;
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
    this.childScopeIndex = undefined;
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
        if (isBaseFunctionVariable(v) || isClassVariable(v)) {
          this.functionIndex = undefined;
        }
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

  public toDBRow(
    batch: DBBatch,
    scopeId: string,
    _parentScopeId: string | null,
    skeletons?: PersistedVarSkeletons,
  ): void {
    // 1. Process variables in this scope. Variable nesting is carried by the
    // scope graph (`entities.scope_id` + `scopes.parent_id`), which also covers
    // block-scoped variables that have no parent entity. No denormalized
    // parent-child relation rows are written: no consumer reads them, and they
    // could not be distinguished from scope-derived nesting on rehydration.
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
          parentRef = `scope:block:${parent.owner.id}`;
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
        );
      } else {
        // Nested scope without blockId (shouldn't happen often but let's be safe)
        childScope.toDBRow(batch, scopeId, _parentScopeId, skeletons);
      }
    }
  }
}
