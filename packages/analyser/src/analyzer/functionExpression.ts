import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";
import { ComponentFileVarBaseTypeFunction } from "@nexiq/shared";
import { getAssignedCallWrapperInfo, getStateUpdaterName } from "../utils.ts";
import { getDeterministicId } from "../utils/hash.ts";

export default function FunctionExpression(
  componentDB: ComponentDB,
  fileName: string,
): TraverseNodeVisitor<t.FunctionExpression> {
  return {
    enter(nodePath) {
      if (nodePath.parentPath.isVariableDeclarator()) return;
      if (getAssignedCallWrapperInfo(nodePath)) return;
      if (nodePath.parentPath.isCallExpression()) {
        const callee = nodePath.parentPath.node.callee;
        if (
          t.isIdentifier(callee) &&
          (callee.name === "useCallback" ||
            callee.name === "useMemo" ||
            callee.name === "useEffect" ||
            callee.name === "forwardRef" ||
            callee.name === "memo")
        ) {
          return;
        }

        if (t.isMemberExpression(callee)) {
          if (
            t.isIdentifier(callee.property) &&
            (callee.property.name === "forwardRef" ||
              callee.property.name === "memo")
          ) {
            return;
          }
        }

        // Handle wrapped calls like useCallback(debounce(function() ...))
        const parentCall = nodePath.parentPath;
        if (parentCall.parentPath.isCallExpression()) {
          const grandCallee = parentCall.parentPath.node.callee;
          if (
            t.isIdentifier(grandCallee) &&
            grandCallee.name === "useCallback"
          ) {
            return;
          }
        }
      }

      const loc = {
        line: nodePath.node.loc!.start.line,
        column: nodePath.node.loc!.start.column,
      };

      const updaterName = getStateUpdaterName(
        nodePath,
        componentDB,
        fileName,
      );
      const variableName =
        updaterName ?? `anonymous@${loc.line}:${loc.column}`;

      const functionVariable: Omit<
        ComponentFileVarBaseTypeFunction<"normal">,
        "var" | "components" | "kind" | "file" | "hash" | "children" | "id"
      > = {
        name: {
          type: "identifier",
          name: variableName,
          loc: loc,
          id: updaterName
            ? getDeterministicId(
                fileName,
                `${variableName}@${loc.line}:${loc.column}`,
              )
            : getDeterministicId(`anonymous@${loc.line}:${loc.column}`),
        },
        type: "function",
        loc: loc,
        scope: {
          start: {
            line: nodePath.node.loc!.start.line,
            column: nodePath.node.loc!.start.column,
          },
          end: {
            line: nodePath.node.loc!.end.line,
            column: nodePath.node.loc!.end.column,
          },
        },
        dependencies: {},
      };

      componentDB.addVariable(fileName, functionVariable, undefined);
    },
  };
}
