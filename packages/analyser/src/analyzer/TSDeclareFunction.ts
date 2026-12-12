import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";
import { getPattern } from "./pattern.ts";
import type { ComponentFileVar, DistributiveOmit } from "@nexiq/shared";

export default function TSDeclareFunction(
  componentDB: ComponentDB,
  fileName: string,
): TraverseNodeVisitor<t.TSDeclareFunction> {
  return {
    enter(nodePath) {
      const node = nodePath.node;
      if (!t.isIdentifier(node.id)) return;

      const loc = {
        line: node.id.loc!.start.line,
        column: node.id.loc!.start.column,
      };

      componentDB.addVariable(
        fileName,
        {
          name: getPattern(node.id),
          dependencies: {},
          type: "function",
          loc,
          scope: {
            start: { line: loc.line, column: loc.column },
            end: { line: loc.line, column: loc.column },
          },
        } as DistributiveOmit<
          ComponentFileVar,
          "id" | "kind" | "var" | "children" | "file" | "hash" | "components"
        >,
        "normal",
      );
    },
  };
}
