import * as t from "@babel/types";
import type traverse from "@babel/traverse";
import type { ComponentDB } from "../db/componentDB.ts";
import type { ComponentFileExport } from "@nexiq/shared";

const HOC_WRAPPERS = new Set(["connect", "memo", "forwardRef"]);

function getCalleeName(
  callee: t.Expression | t.V8IntrinsicIdentifier,
): string | null {
  if (t.isIdentifier(callee)) return callee.name;
  if (t.isMemberExpression(callee) && t.isIdentifier(callee.property)) {
    return callee.property.name;
  }
  return null;
}

function isHocCall(node: t.CallExpression): boolean {
  // `memo(X)` / `forwardRef(X)`
  const directName = getCalleeName(node.callee);
  if (directName !== null) return HOC_WRAPPERS.has(directName);

  // `connect(...)(X)`
  if (t.isCallExpression(node.callee)) {
    const factoryName = getCalleeName(node.callee.callee);
    return factoryName !== null && HOC_WRAPPERS.has(factoryName);
  }

  return false;
}

/**
 * Returns the inner component identifier of a known HOC wrapper call, e.g.
 * `connect(...)(Inner)`, `memo(forwardRef(Inner))`, or `memo(Inner)`.
 * Returns null when the wrapped value is not a named identifier.
 */
export function getHocWrappedComponentName(node: t.Node): string | null {
  if (!t.isCallExpression(node) || !isHocCall(node)) return null;

  for (const argument of node.arguments) {
    if (t.isIdentifier(argument)) return argument.name;
    const nested = getHocWrappedComponentName(argument);
    if (nested) return nested;
  }

  return null;
}

export default function ExportDefaultDeclaration(
  componentDB: ComponentDB,
  fileName: string,
  scanReact = true,
): traverse.VisitNode<traverse.Node, t.ExportDefaultDeclaration> {
  return {
    exit(nodePath) {
      const decl = nodePath.node.declaration;

      let exportKind: ComponentFileExport["exportKind"] = "value";
      let name: string | undefined;

      if (t.isIdentifier(decl)) {
        // export default Foo;
        name = decl.name;
        exportKind = "value";
      } else if (t.isFunctionDeclaration(decl)) {
        // export default function Foo() {} or export default function() {}
        name = decl.id?.name ?? "anonymous";

        let isComponent = false;
        if (scanReact) {
          t.traverseFast(decl, (n) => {
            if (t.isJSXElement(n)) isComponent = true;
          });
        }

        exportKind = isComponent ? "component" : "function";
      } else if (t.isClassDeclaration(decl)) {
        // export default class Foo {} or export default class {}
        name = decl.id?.name ?? "anonymous";
        exportKind = "class";
      } else if (t.isCallExpression(decl)) {
        // export default connect(...)(Inner) / memo(forwardRef(Inner)).
        // The export belongs to the wrapped component, not to an anonymous
        // phantom: reuse Inner's entity so consumers can follow the link.
        name = getHocWrappedComponentName(decl) ?? "anonymous";
        exportKind = "value";
      } else if (
        t.isArrowFunctionExpression(decl) ||
        t.isFunctionExpression(decl) ||
        t.isClassExpression(decl)
      ) {
        // export default () => {}, export default class {}
        name = "anonymous";

        // If it's an arrow/function with JSX, treat as component
        if (t.isArrowFunctionExpression(decl) || t.isFunctionExpression(decl)) {
          let isComponent = false;
          if (scanReact) {
            t.traverseFast(decl, (n) => {
              if (t.isJSXElement(n)) isComponent = true;
            });
          }
          exportKind = isComponent ? "component" : "function";
        } else if (t.isClassExpression(decl)) {
          exportKind = "class";
        }
      }

      componentDB.fileAddExport(fileName, {
        name: name ?? "anonymous",
        type: "default",
        exportKind,
      });
    },
  };
}
