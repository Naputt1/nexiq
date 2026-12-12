import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";
import { isJSXVariable } from "../db/variable/type.ts";
import { getExpressionData } from "./type/helper.ts";
import type { ComponentFileVarBaseTypeFunction } from "@nexiq/shared";
import { getAssignedCallWrapperInfo, getStateUpdaterName } from "../utils.ts";
import { getDeterministicId } from "../utils/hash.ts";

export default function ArrowFunctionExpression(
  componentDB: ComponentDB,
  fileName: string,
): TraverseNodeVisitor<t.ArrowFunctionExpression> {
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

        // Handle wrapped calls like useCallback(debounce(() => ...))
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

      if (
        nodePath.parentPath.isJSXExpressionContainer() &&
        nodePath.parentPath.parentPath?.isJSXAttribute()
      ) {
        const jsxAttrPath = nodePath.parentPath.parentPath;
        const attrName = jsxAttrPath.node.name;
        if (t.isJSXIdentifier(attrName) && attrName.loc?.start) {
          const attrLoc = {
            line: attrName.loc.start.line,
            column: attrName.loc.start.column,
          };
          const attrId = getDeterministicId(
            fileName,
            `${attrName.name}@${attrLoc.line}:${attrLoc.column}`,
          );

          const parentRenderId = componentDB.getCurrentRenderInstance();
          if (parentRenderId) {
            const file = componentDB.getFile(fileName);
            const instanceId = getDeterministicId(
              `${fileName}-${attrName.name}-${attrLoc.line}-${attrLoc.column}`,
            );
            const renderID = file.addRender(
              attrId,
              instanceId,
              attrName.name,
              [],
              false,
              attrLoc,
              "attribute",
              parentRenderId,
            );
            if (!renderID) {
              // The parent render instance isn't attached yet (it was deferred
              // to resolve()), so defer this attribute render too — resolve()
              // will re-run it after its parent has been attached.
              componentDB.addResolveTask({
                type: "comAddRender",
                fileName,
                tag: attrName.name,
                dependency: [],
                loc: attrLoc,
                kind: "attribute",
                parentId: parentRenderId,
                srcId: attrId,
                instanceId,
              });
            }
          }
        }
        return;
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
    exit(nodePath) {
      if (
        nodePath.parentPath.isJSXExpressionContainer() &&
        nodePath.parentPath.parentPath?.isJSXAttribute()
      ) {
        return;
      }
      const body = nodePath.node.body;
      if (body.type === "BlockStatement") return;

      const loc = {
        line: body.loc!.start.line,
        column: body.loc!.start.column,
      };

      if (t.isJSXElement(body) || t.isJSXFragment(body)) {
        if (body.loc) {
          const jsxVar = componentDB.getVariableFromLoc(fileName, {
            line: body.loc.start.line,
            column: body.loc.start.column,
          });
          if (jsxVar && isJSXVariable(jsxVar)) {
            componentDB.comSetReturn(fileName, loc, jsxVar.id);
          }
        }
      } else if (
        t.isArrowFunctionExpression(body) ||
        t.isFunctionExpression(body)
      ) {
        const innerLoc = {
          line: body.loc!.start.line,
          column: body.loc!.start.column,
        };

        const functionVariable: Omit<
          ComponentFileVarBaseTypeFunction<"normal">,
          "var" | "components" | "kind" | "file" | "hash" | "children" | "id"
        > = {
          name: {
            type: "identifier",
            name: `anonymous@${innerLoc.line}:${innerLoc.column}`,
            loc: innerLoc,
            id: getDeterministicId(
              `anonymous@${innerLoc.line}:${innerLoc.column}`,
            ),
          },
          type: "function",
          loc: innerLoc,
          scope: {
            start: {
              line: body.loc!.start.line,
              column: body.loc!.start.column,
            },
            end: {
              line: body.loc!.end.line,
              column: body.loc!.end.column,
            },
          },
          dependencies: {},
        };

        const id = componentDB.addVariable(
          fileName,
          functionVariable,
          undefined,
        );
        componentDB.comSetReturn(fileName, loc, id);
      } else if (t.isExpression(body)) {
        const data = getExpressionData(body);
        if (data) {
          // Use a location strictly inside the function to find the right parent
          const bodyLoc = {
            line: body.loc!.start.line,
            column: body.loc!.start.column,
          };
          componentDB.comSetReturn(fileName, bodyLoc, data);
        }
      }
    },
  };
}
