import type {
  ComponentFileVarContext,
  ContextMetadata,
  DBBatch,
} from "@nexiq/shared";
import type { File } from "../fileDB.ts";
import type { PersistedVarSkeletons } from "./variable.ts";
import { ReactVariable } from "./reactVariable.ts";

export class ContextVariable extends ReactVariable<"data", "context"> {
  context: string | undefined;

  constructor(
    options: Omit<ComponentFileVarContext, "kind" | "file" | "type">,
    file: File,
  ) {
    super({ ...options, kind: "context", type: "data" }, file);

    this.context = options.context;
  }

  public load(data: Partial<ComponentFileVarContext>) {
    super.load(data);

    this.context = data.context ?? this.context;
    this.kind = "context";
  }

  public getData(): ComponentFileVarContext {
    return {
      ...super.getBaseData(),
      context: this.context,
    };
  }

  protected getDataInternal() {
    return {
      name: this.name,
      context: this.context,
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
          context: this.context,
        } as ContextMetadata),
    );
    batch.entities.add(row);
  }
}
