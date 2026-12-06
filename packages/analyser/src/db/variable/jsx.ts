import type {
  ComponentFileVarJSX,
  ComponentInfoRender,
  DBBatch,
  JSXMetadata,
} from "@nexiq/shared";
import type { PersistedVarSkeletons } from "./variable.ts";
import { Variable } from "./variable.ts";
import type { File } from "../fileDB.ts";
import { isReactFunctionVariable, isScope } from "./type.ts";

export class JSXVariable extends Variable<"jsx", "normal"> {
  render: ComponentInfoRender | null;
  children: Record<string, ComponentInfoRender>;
  srcId?: string | undefined;

  constructor(
    options: Omit<ComponentFileVarJSX, "kind" | "type" | "hash" | "file">,
    file: File,
  ) {
    super({ ...options, kind: "normal", type: "jsx" }, file);
    this.render = options.render;
    this.srcId = options.srcId;

    this.children = {};
    if (this.render) {
      this.__loadChildren(this.render);
    }
  }

  private __loadChildren(render: ComponentInfoRender) {
    this.children[render.id] = render;

    if (render.children) {
      for (const child of Object.values(render.children)) {
        this.__loadChildren(child);
      }
    }
  }

  public load(data: Partial<ComponentFileVarJSX>) {
    super.load(data);

    this.render = data.render ?? this.render;
    this.srcId = data.srcId ?? this.srcId;
  }

  public getData(): ComponentFileVarJSX {
    return {
      ...this.getBaseData(),
      type: "jsx",
      kind: "normal",
      render: this.render,
      srcId: this.srcId,
    };
  }

  protected getDataInternal() {
    return {
      render: this.render,
      srcId: this.srcId,
    };
  }

  public toDBRow(
    batch: DBBatch,
    scopeId: string,
    skeletons?: PersistedVarSkeletons,
  ): void {
    const row = this.getBaseRow(scopeId);
    row.data_json = JSON.stringify(
      this.getSkeleton(skeletons) ??
        ({
          srcId: this.srcId,
        } as JSXMetadata),
    );
    batch.entities.add(row);

    if (this.render) {
      this.recursiveInsertRender(batch, this.render, null);
    }
  }

  private getParentEntityId(): string {
    return getRenderParentEntityId(this);
  }

  private recursiveInsertRender(
    batch: DBBatch,
    render: ComponentInfoRender,
    parentRenderId: string | null,
  ) {
    insertRenderTree(batch, render, parentRenderId, this.getParentEntityId());
  }
}

/**
 * The component (or hook) entity that owns a render tree. Render rows must
 * point at the nearest enclosing React entity, not at helper functions or
 * class methods that happen to contain the JSX.
 */
export function getRenderParentEntityId(variable: Variable): string {
  let parent = variable.parent;
  while (parent && !isScope(parent)) {
    if (isReactFunctionVariable(parent)) return parent.id;
    parent = parent.parent;
  }
  return variable.id;
}

export function insertRenderTree(
  batch: DBBatch,
  render: ComponentInfoRender,
  parentRenderId: string | null,
  parentEntityId: string,
): void {
  batch.renders.add({
    id: render.id,
    file_id: 0,
    parent_entity_id: parentEntityId,
    parent_render_id: parentRenderId,
    render_index: render.renderIndex,
    tag: render.tag,
    symbol_id: null,
    line: render.loc?.line ?? null,
    column: render.loc?.column ?? null,
    kind: render.kind,
    data_json: JSON.stringify({
      instanceId: render.instanceId,
      srcId: render.srcId,
      dependencies: render.dependencies,
      isDependency: render.isDependency,
    }),
  });

  for (const child of Object.values(render.children)) {
    insertRenderTree(batch, child, render.id, parentEntityId);
  }
}
