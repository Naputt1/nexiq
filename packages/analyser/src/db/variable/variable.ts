import type {
  ComponentFileVar,
  ComponentFileVarBase,
  ComponentFileVarDependency,
  VariableLoc,
  VariableName,
  VarKind,
  VarType,
  DBBatch,
  EntityRow,
} from "@nexiq/shared";
import type { File } from "../fileDB.ts";
import { getDeterministicId } from "../../utils/hash.ts";
import { Scope } from "./scope.ts";
import { getVariableNameKey } from "../../analyzer/pattern.ts";

/**
 * Serialized getData() skeletons keyed by id + location, built once per file
 * write from the already-serialized file tree. A skeleton carries every
 * non-recursive field verbatim (`var`/`children`/`render` are emptied) so the
 * row fallback can rebuild the exact tree without re-traversing nested vars.
 * The location is part of the key because the analyser can legitimately hold
 * two distinct variables with the same deterministic id in different scopes.
 */
export class PersistedVarSkeletons extends Map<string, ComponentFileVar> {
  /**
   * Variable ids that occur more than once in one file. Entity ids are derived
   * from name+location, so shadowed declarations can collide; only those
   * duplicates need a location-qualified body scope id.
   */
  public readonly duplicateIds = new Set<string>();
  private readonly idCounts = new Map<string, number>();

  public addSkeleton(key: string, skeleton: ComponentFileVar): void {
    this.set(key, skeleton);
    const count = (this.idCounts.get(skeleton.id) ?? 0) + 1;
    this.idCounts.set(skeleton.id, count);
    if (count === 2) this.duplicateIds.add(skeleton.id);
  }
}

export function getVarSkeletonKey(
  id: string,
  loc: { line: number; column: number },
): string {
  return `${id}@${loc.line}:${loc.column}`;
}

export function getBodyScopeIdForVariable(
  variable: Pick<Variable, "id" | "loc">,
  skeletons?: PersistedVarSkeletons,
): string {
  const base = `scope:block:${variable.id}`;
  return skeletons?.duplicateIds.has(variable.id)
    ? `${base}@${variable.loc.line}:${variable.loc.column}`
    : base;
}

/**
 * A variable's serialized getData() form with its recursive fields emptied:
 * nested variables become `{}`, renders become `{}`/`null`, and the root render
 * id plus child render ids are kept so render rows can be attached again.
 */
export function toVarSkeleton(v: ComponentFileVar): ComponentFileVar {
  const skeleton = { ...v } as Record<string, unknown>;
  if ("var" in skeleton) skeleton.var = {};
  if ("children" in skeleton) {
    skeleton.__childrenIds = Object.keys(
      (v as { children?: Record<string, { id: string }> }).children ?? {},
    );
    skeleton.children = {};
  }
  if ("render" in skeleton) {
    skeleton.__renderId =
      (v as { render?: { id: string } | null }).render?.id ?? null;
    skeleton.render = null;
  }
  return skeleton as unknown as ComponentFileVar;
}

export abstract class Variable<
  TType extends VarType = VarType,
  TKind extends VarKind = VarKind,
> {
  id: string;
  name: VariableName;
  file: File;
  type: TType;
  kind: ComponentFileVarBase<TType, TKind>["kind"];
  parentId?: string | undefined;
  declarationKind?:
    | "const"
    | "let"
    | "var"
    | "using"
    | "await using"
    | undefined;
  dependencies: Record<string, ComponentFileVarDependency>;
  parent?: Variable | Scope;
  loc: VariableLoc;
  scopeId?: string | undefined;
  isStatic?: boolean | undefined;
  memberKind?: string | undefined;

  constructor(
    data: Omit<ComponentFileVarBase<TType, TKind>, "file" | "hash">,
    file: File,
  ) {
    this.id = data.id;
    this.name = data.name;
    this.type = data.type;
    this.kind = data.kind;
    this.parentId = data.parentId;
    this.declarationKind = data.declarationKind;
    this.dependencies = data.dependencies;
    this.loc = data.loc;
    this.scopeId = data.scopeId;
    this.isStatic = data.isStatic;
    this.memberKind = data.memberKind;

    this.file = file;
  }

  public load(data: Partial<ComponentFileVarBase<TType, TKind>>) {
    this.type = (data.type as TType) ?? this.type;
    this.declarationKind = data.declarationKind ?? this.declarationKind;
    this.isStatic = data.isStatic ?? this.isStatic;
    this.memberKind = data.memberKind ?? this.memberKind;

    if (data.dependencies) {
      Object.assign(this.dependencies, data.dependencies);
    }

    this.loc = data.loc ?? this.loc;
    this.scopeId = data.scopeId ?? this.scopeId;
  }

  /**
   * Merge state from another Variable of the same kind.
   * Used by Scope when deduplicating variables across threads.
   */
  public merge(other: Variable<TType, TKind>) {
    this.type = other.type ?? this.type;
    this.declarationKind = other.declarationKind ?? this.declarationKind;
    this.isStatic = other.isStatic ?? this.isStatic;
    this.memberKind = other.memberKind ?? this.memberKind;
    this.dependencies = other.dependencies ?? this.dependencies;
    this.loc = other.loc ?? this.loc;
    this.scopeId = other.scopeId ?? this.scopeId;
  }

  protected getBaseData(): ComponentFileVarBase<TType, TKind> {
    const data = this.getDataInternal();
    const hash = getDeterministicId(JSON.stringify(data));

    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      type: this.type,
      file: this.file.path,
      hash,
      parentId: this.parentId,
      declarationKind: this.declarationKind,
      dependencies: this.dependencies,
      loc: this.loc,
      scopeId: this.scopeId,
      isStatic: this.isStatic,
      memberKind: this.memberKind,
    };
  }

  protected abstract getDataInternal(): unknown;

  public abstract getData(): ComponentFileVar;

  public abstract toDBRow(
    batch: DBBatch,
    scopeId: string,
    skeletons?: PersistedVarSkeletons,
  ): void;

  protected getSkeleton(
    skeletons?: PersistedVarSkeletons,
  ): ComponentFileVar | undefined {
    return skeletons?.get(getVarSkeletonKey(this.id, this.loc));
  }

  /**
   * Scope id owning a function/class body. Shadowed declarations can share a
   * variable id, so those bodies get a location suffix. Unique ids keep the
   * historical `scope:block:<id>` form that props and the server rely on.
   */
  protected getBodyScopeId(skeletons?: PersistedVarSkeletons): string {
    return getBodyScopeIdForVariable(this, skeletons);
  }

  protected getBaseRow(scopeId: string): EntityRow {
    return {
      id: this.id,
      scope_id: scopeId,
      kind: this.kind,
      name: getVariableNameKey(this.name),
      type: this.type,
      line: this.loc.line,
      column: this.loc.column,
      end_line: null,
      end_column: null,
      declaration_kind: this.declarationKind ?? null,
      data_json: null,
    };
  }
}
