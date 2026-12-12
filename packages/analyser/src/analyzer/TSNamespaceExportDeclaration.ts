import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";

export default function TSNamespaceExportDeclaration(
  componentDB: ComponentDB,
  fileName: string,
): TraverseNodeVisitor<t.TSNamespaceExportDeclaration> {
  return {
    exit(nodePath) {
      componentDB.fileAddExport(fileName, {
        name: nodePath.node.id.name,
        type: "named",
        exportKind: "value",
      });
    },
  };
}
