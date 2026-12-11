import type { ComponentLoc, VariableName } from "../component.js";
import type { TypeData, TypeDataLiteralBody } from "./primitive.js";
import type { NexiqConfig, SubProject } from "./config.js";
export * from "./primitive.js";
export * from "./object.js";
export * from "./git.js";
export * from "./config.js";
export * from "./routes.js";

export interface ProjectStatus {
  hasConfig: boolean;
  isMonorepo: boolean;
  projectType: "vite" | "next" | "unknown";
  config: NexiqConfig | null;
  subProjects: SubProject[];
  /**
   * Stored analysis tier of an already-open project ("index" when only the
   * index tier was built). Absent when the project is not open.
   */
  analysisTier?: "index" | "full";
  /** Files still stored at the index tier (open projects only). */
  indexFiles?: number;
  /** All analysed files of the open project. */
  totalFiles?: number;
  /** Files deepened on demand since the project was opened. */
  deepenedFiles?: number;
}

export type GraphViewType = "component" | "file" | "router" | "package";

export interface TypeDataParam {
  name: string;
  default?: TypeData;
  constraint?: TypeData;
}

export interface TypeDataParamFunction extends TypeDataParam {
  const?: boolean;
  in?: boolean;
  out?: boolean;
}

export interface TypeDataDeclareBase {
  id: string;
  type: "interface" | "type";
  name: VariableName;
}

export interface TypeDataDeclareInterface
  extends TypeDataDeclareBase, ComponentLoc {
  type: "interface";
  extends?: string[];
  body: TypeDataLiteralBody[];
  params?: Record<string, TypeDataParam>;
}

export interface TypeDataDeclareType extends TypeDataDeclareBase, ComponentLoc {
  type: "type";
  body: TypeData;
  params?: TypeDataParam[];
}

export type TypeDataDeclare = TypeDataDeclareInterface | TypeDataDeclareType;

export type ComponentTypeData =
  | {
      type: "name";
      name: string;
    }
  | {
      type: "inline";
      body: TypeData;
    };

export * from "./backend.js";
