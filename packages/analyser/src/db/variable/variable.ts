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
 * Serialized getData() skeletons keyed by variable id, built once per file
 * write from the already-serialized file tree. A skeleton carries every
 * non-recursive field verbatim (`var`/`children`/`render` are emptied) so the
 * row fallback can rebuild the exact tree without re-traversing nested vars.
 * Variable ids are unique per declaration site, so an id is a valid key.
 */
export class PersistedVarSkeletons extends Map<string, ComponentFileVar> {}

/**
 * Entity columns that duplicate the serialized getData() base fields. They are
 * stripped from the persisted skeleton (entities.data_json) and replayed from
 * the row on rehydration, in their canonical base-field order.
 */
const SLIM_BASE_FIELDS = [
  "id",
  "kind",
  "type",
  "file",
  "declarationKind",
  "loc",
] as const;

/**
 * A variable's serialized getData() form with its recursive fields emptied:
 * nested variables become `{}`, renders become `{}`/`null`, and the root render
 * id plus child render ids are kept so render rows can be attached again.
 *
 * Base fields already carried by the entity row (`id`, `kind`, `type`, `file`,
 * `declarationKind`, `loc`) are dropped: they are replayed from columns in
 * `SqliteDB.parseVarSkeleton`, which keeps the row-fallback tree byte-identical
 * while writing ~17MB less on the mattermost fixture.
 */
export function toVarSkeleton(v: ComponentFileVar): ComponentFileVar {
  const skeleton = { ...v } as Record<string, unknown>;
  for (const field of SLIM_BASE_FIELDS) delete skeleton[field];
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

  /** The lossless serialized form of this variable, when one was collected. */
  protected getSkeleton(
    skeletons?: PersistedVarSkeletons,
  ): ComponentFileVar | undefined {
    return skeletons?.get(this.id);
  }

  /**
   * Scope id owning a function/class body. Variable ids are unique per
   * declaration site, so the historical `scope:block:<id>` form stays stable
   * and props/server queries keep relying on it.
   */
  protected getBodyScopeId(_skeletons?: PersistedVarSkeletons): string {
    return `scope:block:${this.id}`;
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
