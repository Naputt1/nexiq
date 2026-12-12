import * as t from "@babel/types";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";
import type { ComponentFileExport } from "@nexiq/shared";
import assert from "assert";
import { getPattern, getPatternIdentifiers } from "./pattern.ts";

export default function ExportNamedDeclaration(
  componentDB: ComponentDB,
  fileName: string,
  scanReact = true,
): TraverseNodeVisitor<t.ExportNamedDeclaration> {
  return {
    exit(nodePath) {
      const decl = nodePath.node.declaration;
      if (decl) {
        let name: string | undefined;

        let exportType: ComponentFileExport["type"] = "named";
        let exportKind: ComponentFileExport["exportKind"] = "value";
        if (
          decl.type === "TSTypeAliasDeclaration" ||
          decl.type === "TSInterfaceDeclaration"
        ) {
          exportKind = "type";
          exportType = "type";
          name = decl.id.name;
        } else if (decl.type === "ClassDeclaration") {
          exportKind = "class";
          name = decl.id?.name;
        } else if (decl.type === "FunctionDeclaration") {
          let isComponent = false;
          if (scanReact) {
            t.traverseFast(decl, (n) => {
              if (t.isJSXElement(n)) isComponent = true;
            });
          }

          exportKind = isComponent ? "component" : "function";
          name = decl.id?.name;
        } else if (decl.type === "TSEnumDeclaration") {
          exportKind = "value";
          name = decl.id.name;
        } else if (decl.type === "TSDeclareFunction") {
          exportKind = "function";
          name = decl.id?.name;
        } else if (decl.type === "TSModuleDeclaration") {
          exportKind = "value";
          name =
            decl.id.type === "Identifier"
              ? decl.id.name
              : decl.id.type === "StringLiteral"
                ? decl.id.value
                : decl.id.type === "ThisExpression"
                  ? "this"
                  : decl.id.right.name;
        } else if (decl.type === "VariableDeclaration") {
          decl.declarations.forEach((declarator) => {
            const pattern = getPattern(declarator.id);
            const identifiers = getPatternIdentifiers(pattern);
            for (const ident of identifiers) {
              componentDB.fileAddExport(fileName, {
                name: ident.name,
                type: "named",
                exportKind: "value",
              });
            }
          });
          return;
        }

        componentDB.fileAddExport(fileName, {
          name: name ?? "anonymous",
          type: exportType,
          exportKind,
        });
        return;
      }

      const source = nodePath.node.source?.value;
      for (const spec of nodePath.node.specifiers) {
        assert(spec.exported.type === "Identifier");

        if (source) {
          // It's a re-export
          const importedName =
            spec.type === "ExportSpecifier" && spec.local.type === "Identifier"
              ? spec.local.name
              : spec.exported.name;
          const isDefaultImport = importedName === "default";
          const resolvedSource = componentDB.getImportFileName(source, fileName);

          componentDB.fileAddImport(fileName, {
            localName: spec.exported.name,
            importedName: importedName,
            source: resolvedSource,
            type: isDefaultImport ? "default" : "named",
            importKind: "value",
          });

          const specLoc = spec.loc?.start ?? nodePath.node.loc?.start;
          componentDB.fileAddReExport(fileName, {
            name: spec.exported.name,
            importedName,
            source: resolvedSource,
            line: specLoc?.line ?? 0,
            column: specLoc?.column ?? 0,
          });
        }

        componentDB.fileAddExport(fileName, {
          name: spec.exported.name,
          type: spec.exported.name === "default" ? "default" : "named",
          exportKind: "value",
        });
      }
    },
  };
}
