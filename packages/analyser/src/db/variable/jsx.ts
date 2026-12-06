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
      skeletons?.get(this.id) ??
        ({
          srcId: this.srcId,
        } as JSXMetadata),
    );
    batch.entities.add(row);

    if (this.render) {
      this.recursiveInsertRender(batch, this.render, null);
    }
  }

  /**
   * The component (or hook) entity that owns this JSX tree. Render rows must
   * point at the nearest enclosing React entity, not at helper functions or
   * class methods that happen to contain the JSX.
   */
  private getParentEntityId(): string {
    let parent = this.parent;
    while (parent && !isScope(parent)) {
      if (isReactFunctionVariable(parent)) return parent.id;
      parent = parent.parent;
    }
    return this.id;
  }

  private recursiveInsertRender(
    batch: DBBatch,
    render: ComponentInfoRender,
    parentRenderId: string | null,
  ) {
    batch.renders.add({
      id: render.id,
      file_id: 0,
      parent_entity_id: this.getParentEntityId(),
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
      this.recursiveInsertRender(batch, child, render.id);
    }
  }
}
