import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";

export default function ExportAllDeclaration(
  componentDB: ComponentDB,
  fileName: string,
): TraverseNodeVisitor<t.ExportAllDeclaration> {
  return (nodePath) => {
    const source = componentDB.getImportFileName(
      nodePath.node.source.value,
      fileName,
    );

    componentDB.fileAddStarExport(fileName, source);
  };
}
