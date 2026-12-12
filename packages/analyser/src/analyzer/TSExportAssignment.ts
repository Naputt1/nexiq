import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";

export default function TSExportAssignment(
  componentDB: ComponentDB,
  fileName: string,
): TraverseNodeVisitor<t.TSExportAssignment> {
  return {
    exit(nodePath) {
      const node = nodePath.node;
      let name = "anonymous";
      if (t.isIdentifier(node.expression)) {
        name = node.expression.name;
      }
      componentDB.fileAddExport(fileName, {
        name,
        type: "default",
        exportKind: "value",
      });
    },
  };
}
