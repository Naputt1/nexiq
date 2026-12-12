import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "../traverseTypes.ts";
import type { TypeDataDeclareInterface, TypeDataParam } from "@nexiq/shared";
import assert from "assert";
import type { ComponentDB } from "../../db/componentDB.ts";
import type { TypeDataLiteralBody } from "@nexiq/shared";
import { getType, getMember } from "./helper.ts";
import { getPattern } from "../pattern.ts";

export default function TSInterfaceDeclaration(
  componentDB: ComponentDB,
  fileName: string,
): TraverseNodeVisitor<t.TSInterfaceDeclaration> {
  return (nodePath) => {
    const pattern = getPattern(nodePath.node.id);
    assert(nodePath.node.id.loc != null);

    const loc = {
      line: nodePath.node.id.loc.start.line,
      column: nodePath.node.id.loc.start.column,
    };

    const bodies: TypeDataLiteralBody[] = [];

    for (const b of nodePath.node.body.body) {
      const result = getMember(b);
      if (result) {
        bodies.push(result);
      }
    }

    const typeData: Omit<TypeDataDeclareInterface, "id"> = {
      type: "interface",
      name: pattern,
      body: bodies,
      loc,
    };

    if (nodePath.node.extends) {
      typeData.extends = [];
      for (const ex of nodePath.node.extends) {
        const expr: t.TSEntityName | t.Expression = ex.expression;
        if (expr.type === "Identifier") {
          typeData.extends.push(expr.name);
        } else if (t.isTSQualifiedName(expr)) {
          const names: string[] = [];
          let current: t.TSEntityName = expr;
          while (current.type === "TSQualifiedName") {
            names.unshift(current.right.name);
            current = current.left;
          }
          if (current.type === "Identifier") {
            names.unshift(current.name);
          }
          typeData.extends.push(names.join("."));
        }
      }
    }

    if (nodePath.node.typeParameters) {
      typeData.params = {};
      for (const param of nodePath.node.typeParameters.params) {
        const dataParam: TypeDataParam = {
          name: param.name.name,
        };

        if (param.constraint) {
          dataParam.constraint = getType(param.constraint);
        }

        if (param.default) {
          dataParam.default = getType(param.default);
        }

        typeData.params[dataParam.name] = dataParam;
      }
    }

    componentDB.fileAddTsTypes(fileName, typeData);
  };
}
