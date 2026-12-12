import type * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";

export default function TSDeclareMethod(
  _componentDB: ComponentDB,
  _fileName: string,
): TraverseNodeVisitor<t.TSDeclareMethod> {
  return {};
}
