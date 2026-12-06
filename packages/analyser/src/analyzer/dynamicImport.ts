import * as t from "@babel/types";
import type traverse from "@babel/traverse";
import type { ComponentRelation } from "@nexiq/shared";
import type { ComponentDB } from "../db/componentDB.ts";
import { getStartLoc } from "./classDeclaration.ts";

/**
 * Persist the target of a dynamic `import("...")` as a `dynamic-import`
 * relation. Babel represents the callee of `import()` as an `Import` node, so
 * this visitor runs for every file (not only React files) and sees both
 * `const m = await import("./mod")` and `import("./lazy").then(...)`.
 *
 * The relation points at the resolved project file, not at a symbol: a dynamic
 * import has no static binding and can request the default, a named export, or
 * the whole module. Consumers (`find_unused_exports`, `get_change_impact`) use
 * the file-level edge to suppress a false unused candidate or follow impact
 * into the loaded module.
 */
export default function DynamicImport(
  componentDB: ComponentDB,
  fileName: string,
): traverse.VisitNode<traverse.Node, t.Import> {
  return (nodePath) => {
    // An `Import` node is only ever the callee of an `import()` call.
    const parentPath = nodePath.parentPath;
    const argument = parentPath?.isCallExpression()
      ? parentPath.node.arguments[0]
      : undefined;
    if (!argument || !t.isStringLiteral(argument)) return;

    const target = componentDB.resolveDynamicImportTarget(
      argument.value,
      fileName,
    );
    if (!target) return;

    const loc = getStartLoc(nodePath.node);
    const file = componentDB.getFile(fileName);
    const owner = file.var.findDeepestVariable(loc);
    const relation: ComponentRelation = {
      from_id: owner?.id ?? `scope:module:${fileName}`,
      to_id: target,
      kind: "dynamic-import",
      line: loc.line,
      column: loc.column,
      data_json: { source: argument.value },
    };

    file.addRelation(relation);
  };
}
