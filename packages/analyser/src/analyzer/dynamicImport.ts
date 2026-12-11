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

    // `const { useX } = await import("./mod")` creates a real binding but no
    // static import entry, so every consumer that resolves through
    // `file.import` (hook targets, props types, …) misses it. Record the
    // destructured names as synthetic named imports; the relation below keeps
    // the file-level edge for impact analysis.
    let declarator = parentPath?.parentPath ?? null;
    while (
      declarator &&
      (declarator.isAwaitExpression() || declarator.isParenthesizedExpression())
    ) {
      declarator = declarator.parentPath;
    }
    if (declarator?.isVariableDeclarator() && t.isObjectPattern(declarator.node.id)) {
      for (const prop of declarator.node.id.properties) {
        if (!t.isObjectProperty(prop) || prop.computed) continue;
        if (!t.isIdentifier(prop.value)) continue;
        const importedName = t.isIdentifier(prop.key)
          ? prop.key.name
          : t.isStringLiteral(prop.key)
            ? prop.key.value
            : undefined;
        if (!importedName) continue;
        if (file.import.has(prop.value.name)) continue;

        componentDB.fileAddImport(fileName, {
          localName: prop.value.name,
          importedName: importedName === "default" ? null : importedName,
          source: target,
          type: importedName === "default" ? "default" : "named",
          importKind: "value",
        });
      }
    }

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
