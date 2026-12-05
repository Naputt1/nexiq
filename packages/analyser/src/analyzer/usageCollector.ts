import * as t from "@babel/types";
import type traverse from "@babel/traverse";
import type { File } from "@babel/types";
import type {
  ComponentRelation,
  UsageOccurrence,
  UsageRelationKind,
  VariableLoc,
} from "@nexiq/shared";
import type { ComponentDB } from "../db/componentDB.ts";
import type { Variable } from "../db/variable/variable.ts";
import { getDeterministicId } from "../utils/hash.ts";
import {
  isClassVariable,
  isComponentVariable,
  isHookVariable,
  isReactFunctionVariable,
  isStateVariable,
  isJSXVariable,
  isScope,
} from "../db/variable/type.ts";
import { traverseFn } from "../utils/babel.ts";
import { Scope } from "../db/variable/scope.ts";

function getStartLoc(node: t.Node): VariableLoc | null {
  if (!node.loc?.start) return null;
  return {
    line: node.loc.start.line,
    column: node.loc.start.column,
  };
}

function getOwnerVariable(
  path: traverse.NodePath,
  fileDb: import("../db/fileDB.ts").File,
): Variable | undefined {
  // Compute the ancestor chain once and scan it for the different node types
  // below. @babel/traverse's findParent() rebuilds the full ancestry array on
  // every call, and this runs for every referenced identifier, so a single
  // getAncestry() + linear scans is a large win in hot files.
  const ancestry = path.getAncestry();
  const ancestors = ancestry.slice(1);

  const fnExprPath = ancestors.find(
    (candidate) =>
      candidate.isArrowFunctionExpression() || candidate.isFunctionExpression(),
  );

  if (fnExprPath) {
    const loc = getStartLoc(fnExprPath.node);

    if (loc) {
      const jsxAttrPath = ancestry
        .slice(ancestry.indexOf(fnExprPath) + 1)
        .find((candidate) => candidate.isJSXAttribute());

      if (jsxAttrPath?.isJSXAttribute()) {
        const attrName = jsxAttrPath.node.name;

        if (t.isJSXIdentifier(attrName) && attrName.loc?.start) {
          const attrId = getDeterministicId(
            fileDb.path,
            `${attrName.name}@${attrName.loc.start.line}:${attrName.loc.start.column}`,
          );
          return { id: attrId, kind: "attribute" } as unknown as Variable;
        }
      }

      const fnOwner = fileDb.getVariable(loc);
      if (fnOwner) {
        return fnOwner;
      }
    }
  }

  const jsxPath = ancestors.find(
    (candidate) => candidate.isJSXElement() || candidate.isJSXFragment(),
  );
  if (jsxPath?.node.loc?.start) {
    const jsxOwner = fileDb.getVariable({
      line: jsxPath.node.loc.start.line,
      column: jsxPath.node.loc.start.column,
    });
    if (jsxOwner && isJSXVariable(jsxOwner)) {
      return jsxOwner;
    }
  }

  const containingFn = fileDb.getHookInfoFromLoc(
    getStartLoc(path.node) || { line: 0, column: 0 },
  );
  if (
    containingFn &&
    (isComponentVariable(containingFn) || isHookVariable(containingFn))
  ) {
    for (const effect of Object.values(containingFn.effects || {})) {
      if (
        effect.scope &&
        path.node.loc?.start &&
        path.node.loc.start.line >= effect.scope.start.line &&
        path.node.loc.end &&
        path.node.loc.end.line <= effect.scope.end.line
      ) {
        return {
          id: effect.id,
          kind: "effect",
          parent: containingFn,
        } as unknown as Variable;
      }
    }
  }

  const ownerPath = ancestors.find((candidate) => {
    return (
      candidate.isVariableDeclarator() ||
      candidate.isFunctionDeclaration() ||
      candidate.isClassMethod() ||
      candidate.isClassPrivateMethod() ||
      candidate.isClassProperty() ||
      candidate.isClassPrivateProperty() ||
      candidate.isClassDeclaration()
    );
  });

  if (ownerPath) {
    let loc: VariableLoc | null = null;
    if (ownerPath.isVariableDeclarator()) {
      loc = getStartLoc(ownerPath.node.id);
    } else if (ownerPath.isFunctionDeclaration()) {
      if (ownerPath.node.id) {
        loc = getStartLoc(ownerPath.node.id);
      }
    } else if (
      ownerPath.isClassMethod() ||
      ownerPath.isClassPrivateMethod() ||
      ownerPath.isClassProperty() ||
      ownerPath.isClassPrivateProperty()
    ) {
      loc = getStartLoc(ownerPath.node.key);
    } else if (ownerPath.isClassDeclaration() && ownerPath.node.id) {
      loc = getStartLoc(ownerPath.node.id);
    }

    if (loc) {
      const owner = fileDb.getVariable(loc);
      if (owner) {
        return owner;
      }
    }
  }

  const fallbackLoc = getStartLoc(path.node);
  if (!fallbackLoc) return undefined;
  return fileDb.getHookInfoFromLoc(fallbackLoc);
}

/**
 * `getOwnerVariable` returns a synthetic `attribute` owner for JSX passed
 * through a prop (`label={<Child />}`, `values={{link: () => <Child />}}`).
 * That id is never persisted as an entity, so a render relation written
 * against it cannot be tied back to the component. Resolve the nearest
 * component/hook declaration instead for render-call ownership.
 */
function getEnclosingReactOwner(
  path: traverse.NodePath,
  fileDb: import("../db/fileDB.ts").File,
): Variable | undefined {
  for (const candidate of path.getAncestry()) {
    let loc: VariableLoc | null = null;
    if (candidate.isVariableDeclarator()) {
      loc = getStartLoc(candidate.node.id);
    } else if (candidate.isFunctionDeclaration() && candidate.node.id) {
      loc = getStartLoc(candidate.node.id);
    } else if (
      candidate.isClassMethod() ||
      candidate.isClassPrivateMethod() ||
      candidate.isClassProperty() ||
      candidate.isClassPrivateProperty()
    ) {
      loc = getStartLoc(candidate.node.key);
    } else if (candidate.isClassDeclaration() && candidate.node.id) {
      loc = getStartLoc(candidate.node.id);
    }
    if (!loc) continue;
    const owner = fileDb.getVariable(loc);
    if (owner && (isComponentVariable(owner) || isHookVariable(owner))) {
      return owner;
    }
  }
  return undefined;
}

function findReactStateTarget(owner: Variable | undefined, name: string) {
  let current: Variable | Scope | undefined = owner;
  while (current) {
    if (!isScope(current) && isReactFunctionVariable(current)) {
      for (const stateId of current.states) {
        const state = current.var.get(stateId);
        if (state && isStateVariable(state)) {
          const stateName =
            state.name.type === "identifier" ? state.name.name : undefined;
          if (state.setter === name || stateName === name) {
            return {
              id: state.id,
              hiddenIntermediate:
                state.setter === name ? "state-setter" : undefined,
            };
          }
        }
      }
    }
    current = current.parent;
  }

  return null;
}

function findClassMemberTarget(
  path: traverse.NodePath,
  fileDb: import("../db/fileDB.ts").File,
  propertyName: string,
) {
  const classPath = path.findParent(
    (candidate) =>
      candidate.isClassDeclaration() || candidate.isClassExpression(),
  );
  if (!classPath) return null;

  let classLoc: VariableLoc | null = null;
  if (classPath.isClassDeclaration() && classPath.node.id) {
    classLoc = getStartLoc(classPath.node.id);
  } else if (classPath.isClassExpression()) {
    const parent = classPath.parentPath;
    if (parent.isVariableDeclarator()) {
      classLoc = getStartLoc(parent.node.id);
    }
  }

  if (!classLoc) return null;

  const classVar = fileDb.getVariable(classLoc);
  if (!classVar || !isClassVariable(classVar)) {
    return null;
  }

  const targetId = classVar.var.getIdByName(propertyName);
  if (targetId) {
    return { id: targetId, hiddenIntermediate: undefined };
  }

  if (propertyName === "props") {
    return { id: classVar.id, hiddenIntermediate: undefined };
  }

  if (propertyName === "state") {
    return { id: classVar.id, hiddenIntermediate: undefined };
  }

  if (propertyName === "setState") {
    const stateId = classVar.var.getIdByName("state");
    if (stateId) {
      return {
        id: stateId,
        hiddenIntermediate: "state-setter",
      };
    }
    // Fallback if no state property is explicitly defined
    return {
      id: classVar.id,
      hiddenIntermediate: "state-setter",
    };
  }

  return null;
}

function resolveIdentifierTarget(
  fileDb: import("../db/fileDB.ts").File,
  owner: Variable | undefined,
  name: string,
  loc: VariableLoc,
) {
  if (owner) {
    // If it's props or state in a class method or constructor
    if (name === "props" || name === "state") {
      let current: Variable | Scope | undefined = owner;
      while (current) {
        if (!isScope(current) && isComponentVariable(current)) {
          return { id: current.id, hiddenIntermediate: undefined };
        }
        current = current.parent;
      }
    }
  }

  const reactState = findReactStateTarget(owner, name);
  if (reactState) {
    return reactState;
  }

  const id = fileDb.getReferenceId(name, loc);
  if (!id) return null;
  return { id, hiddenIntermediate: undefined };
}

/**
 * `get_symbol_info` matches usages by their displayLabel, so a named import
 * that is aliased locally (`import {ExternalLink as ExtLink}`) must keep the
 * exported name: the JSX tag and the expression reference both use `ExtLink`,
 * but the component is indexed as `ExternalLink`. Default imports carry no
 * separate imported name, so the local name is already the exported name.
 */
function getDisplayLabel(
  fileDb: import("../db/fileDB.ts").File,
  localName: string,
  targetId: string,
): string {
  if (!targetId.startsWith("symbol:import:")) return localName;
  const importInfo = fileDb.import.get(localName);
  if (importInfo?.type === "named" && importInfo.importedName) {
    return importInfo.importedName;
  }
  return localName;
}

/**
 * `get_symbol_info` matches usages by displayLabel, so a member read on a
 * module-scope symbol (`StackingOrder.FOCUSED`) must carry the base name
 * rather than `StackingOrder.FOCUSED`. Prop and local-object reads keep the
 * full path, which is what field-level queries depend on.
 */
function getMemberReadLabel(
  fileDb: import("../db/fileDB.ts").File,
  localName: string,
  targetId: string,
): string | null {
  if (targetId.startsWith("symbol:import:")) {
    return getDisplayLabel(fileDb, localName, targetId);
  }
  if (fileDb.getVariableID(localName) === targetId) {
    return localName;
  }
  return null;
}

function resolveMemberTarget(
  member: t.MemberExpression | t.OptionalMemberExpression,
  path: traverse.NodePath,
  fileDb: import("../db/fileDB.ts").File,
) {
  const accessPath: string[] = [];
  let current: t.Expression = member;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    const property = current.property;
    if (!current.computed && t.isIdentifier(property)) {
      accessPath.unshift(property.name);
    } else if (current.computed && t.isStringLiteral(property)) {
      accessPath.unshift(property.value);
    } else {
      break;
    }
    current = current.object as t.Expression;
  }

  const propertyName = accessPath.at(-1);
  if (!propertyName) return null;

  if (t.isThisExpression(current)) {
    const classTarget = findClassMemberTarget(path, fileDb, propertyName);
    if (!classTarget) return null;
    return {
      ...classTarget,
      accessPath,
      isComputed: member.computed,
      isOptional: "optional" in member ? !!member.optional : false,
    };
  }

  return null;
}

function getMemberAccessPath(
  member: t.MemberExpression | t.OptionalMemberExpression,
) {
  const accessPath: string[] = [];
  let current: t.Expression = member;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    const property = current.property;
    if (!current.computed && t.isIdentifier(property)) {
      accessPath.unshift(property.name);
    } else if (current.computed && t.isStringLiteral(property)) {
      accessPath.unshift(property.value);
    } else {
      break;
    }
    current = current.object as t.Expression;
  }

  return {
    base: current,
    accessPath,
    isOptional: "optional" in member ? !!member.optional : false,
    isComputed: member.computed,
  };
}

function shouldSkipReferencedIdentifier(path: traverse.NodePath<t.Identifier>) {
  const parent = path.parentPath;

  if (
    (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
    parent.get("callee") === path
  ) {
    return true;
  }

  if (parent.isNewExpression() && parent.get("callee") === path) {
    return true;
  }

  if (parent.isJSXOpeningElement() || parent.isJSXClosingElement()) {
    return true;
  }

  if (
    parent.isMemberExpression() &&
    parent.get("property") === path &&
    !parent.node.computed
  ) {
    return true;
  }

  if (
    parent.isOptionalMemberExpression() &&
    parent.get("property") === path &&
    !parent.node.computed
  ) {
    return true;
  }

  if (parent.isAssignmentExpression() && parent.get("left") === path) {
    return true;
  }

  if (parent.isUpdateExpression() && parent.get("argument") === path) {
    return true;
  }

  return false;
}

export function createUsageCollector(
  componentDB: ComponentDB,
  fileName: string,
): {
  visitors: Record<string, (path: traverse.NodePath) => void>;
  flush: () => void;
} {
  const fileDb = componentDB.getFile(fileName);
  const seen = new Set<string>();

  // Module-level call sites (e.g. `export default connect()(App)`) have no
  // enclosing component/variable to own the usage. They still carry the
  // cross-file signal `get_symbol_info` needs, so attribute them to the
  // file's module scope instead of dropping them.
  const moduleOwner = {
    id: `scope:module:${fileName}`,
    kind: "module",
  } as unknown as Variable;

  const emitRelation = (
    kind: UsageRelationKind,
    fromId: string,
    toId: string,
    loc: VariableLoc,
    owner: Variable,
    extras: Partial<UsageOccurrence> = {},
  ) => {
    const usage: UsageOccurrence = {
      usageId: getDeterministicId(
        fileName,
        owner.id,
        fromId,
        toId,
        kind,
        `${loc.line}:${loc.column}`,
        JSON.stringify(extras),
      ),
      filePath: fileName,
      line: loc.line,
      column: loc.column,
      ownerId: owner.id,
      ownerKind: owner.kind,
      accessPath: extras.accessPath,
      isOptional: extras.isOptional,
      isComputed: extras.isComputed,
      hiddenIntermediate: extras.hiddenIntermediate,
      displayLabel: extras.displayLabel,
    };

    const dedupeKey = `${usage.usageId}:${kind}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    const relation: ComponentRelation = {
      from_id: fromId,
      to_id: toId,
      kind,
      line: loc.line,
      column: loc.column,
      data_json: usage,
    };

    fileDb.addRelation(relation);
  };

  const processCallLike = (
    path: traverse.NodePath<t.CallExpression | t.OptionalCallExpression>,
  ) => {
    const loc = getStartLoc(path.node);
    if (!loc) return;

    const owner = getOwnerVariable(path, fileDb);

    const callee = path.node.callee;

    if (!owner) {
      // Only module-level calls of imported bindings are recorded here (e.g. a
      // HOC applied at export time). Recording every top-level call would add
      // noise to `get_symbol_info` without cross-file meaning.
      if (!t.isIdentifier(callee) || !fileDb.import.has(callee.name)) return;
      const target = resolveIdentifierTarget(
        fileDb,
        undefined,
        callee.name,
        loc,
      );
      if (!target || !target.id.startsWith("symbol:import:")) return;
      emitRelation("usage-call", moduleOwner.id, target.id, loc, moduleOwner, {
        hiddenIntermediate: target.hiddenIntermediate,
        displayLabel: getDisplayLabel(fileDb, callee.name, target.id),
      });
      return;
    }

    if (t.isIdentifier(callee)) {
      const target = resolveIdentifierTarget(fileDb, owner, callee.name, loc);
      if (!target || target.id === owner.id) return;
      emitRelation("usage-call", owner.id, target.id, loc, owner, {
        hiddenIntermediate: target.hiddenIntermediate,
        displayLabel: getDisplayLabel(fileDb, callee.name, target.id),
      });
      return;
    }

    if (
      t.isMemberExpression(callee) ||
      t.isOptionalMemberExpression(callee)
    ) {
      const target = resolveMemberTarget(callee, path, fileDb);
      if (!target || target.id === owner.id) return;

      // Special handling for setState functional update parameters
      if (target.hiddenIntermediate === "state-setter") {
        const firstArg = path.get("arguments")[0];
        if (
          firstArg &&
          (firstArg.isArrowFunctionExpression() ||
            firstArg.isFunctionExpression())
        ) {
          const params = firstArg.get("params");

          if (Array.isArray(params)) {
            // First parameter is 'state'
            if (params.length >= 1 && params[0]?.isIdentifier()) {
              const paramName = params[0].node.name;
              const paramLoc = getStartLoc(params[0].node);
              if (paramLoc) {
                const paramVar = fileDb.getVariable(paramLoc);
                if (paramVar) {
                  componentDB.addVariableDependency(fileName, paramVar.id, {
                    id: target.id,
                    name: paramName,
                  });
                }
              }
            }
            // Second parameter is 'props'
            if (params.length >= 2 && params[1]?.isIdentifier()) {
              const paramName = params[1].node.name;
              const paramLoc = getStartLoc(params[1].node);
              if (paramLoc) {
                const paramVar = fileDb.getVariable(paramLoc);
                if (paramVar) {
                  // Link props parameter to the component itself (since component ID is also used for this.props)
                  let current: Variable | Scope | undefined = owner;
                  while (current) {
                    if (!isScope(current) && isComponentVariable(current)) {
                      componentDB.addVariableDependency(
                        fileName,
                        paramVar.id,
                        {
                          id: current.id,
                          name: paramName,
                        },
                      );
                      break;
                    }
                    current = current.parent;
                  }
                }
              }
            }
          }
        }

        // Emit usage-write for each key in the setState argument
        if (firstArg) {
          let stateNode: t.Node | null = firstArg.node;
          if (
            t.isArrowFunctionExpression(stateNode) ||
            t.isFunctionExpression(stateNode)
          ) {
            if (t.isObjectExpression(stateNode.body)) {
              stateNode = stateNode.body;
            } else if (t.isBlockStatement(stateNode.body)) {
              const lastStatement = stateNode.body.body.at(-1);
              if (
                t.isReturnStatement(lastStatement) &&
                lastStatement.argument
              ) {
                stateNode = lastStatement.argument;
              }
            }
          }

          if (t.isObjectExpression(stateNode)) {
            for (const prop of stateNode.properties) {
              if (
                t.isObjectProperty(prop) &&
                !prop.computed &&
                t.isIdentifier(prop.key)
              ) {
                const stateName = prop.key.name;
                // Resolve stateName to individual state variable
                let current: Variable | Scope | undefined = owner;
                while (current) {
                  if (!isScope(current) && isComponentVariable(current)) {
                    const stateId = current.var.getIdByName(stateName);
                    if (stateId) {
                      emitRelation(
                        "usage-write",
                        owner.id,
                        stateId,
                        getStartLoc(prop.key)!,
                        owner,
                        {
                          displayLabel: stateName,
                          hiddenIntermediate: "state-setter",
                        },
                      );
                    }
                    break;
                  }
                  current = current.parent;
                }
              }
            }
          }
        }
      }

      emitRelation("usage-call", owner.id, target.id, loc, owner, {
        accessPath: target.accessPath,
        isOptional: target.isOptional,
        isComputed: target.isComputed,
        hiddenIntermediate: target.hiddenIntermediate,
        displayLabel: target.accessPath?.join("."),
      });
    }
  };

  // NodePaths are buffered during the (single) traversal and processed at
  // Program exit, once every variable/scope is registered — matching the old
  // two-pass behavior while eliminating the second full Babel traversal.
  const pending: traverse.NodePath[] = [];

  const handleIdentifier = (path: traverse.NodePath<t.Identifier>) => {
      // Compute before isReferencedIdentifier narrows the type
      const isShorthandProp =
        path.parentPath.isObjectProperty() && path.parentPath.node.shorthand;
      if (!path.isReferencedIdentifier() && !isShorthandProp) {
        return;
      }
      if (shouldSkipReferencedIdentifier(path)) return;

      const loc = getStartLoc(path.node);
      if (!loc) return;

      const owner = getOwnerVariable(path, fileDb);
      const isModuleLevelImport =
        !owner && fileDb.import.has(path.node.name);
      if (!owner && !isModuleLevelImport) return;

      // Module-level references (`export default ImportedName`) have no
      // enclosing variable; attribute them to the module scope so re-export
      // files still count as usages of the imported binding.
      const effectiveOwner = owner ?? moduleOwner;
      const target = resolveIdentifierTarget(
        fileDb,
        effectiveOwner,
        path.node.name,
        loc,
      );
      if (!target || target.id === effectiveOwner.id) return;
      if (!owner && !target.id.startsWith("symbol:import:")) return;

      const ownerTargetId = isJSXVariable(effectiveOwner)
        ? effectiveOwner.srcId || effectiveOwner.id
        : effectiveOwner.id;
      const displayLabel = getDisplayLabel(
        fileDb,
        path.node.name,
        target.id,
      );

      const parent = path.parentPath;
      if (parent.isMemberExpression() && parent.get("object") === path) {
        // Walk up through chained MemberExpressions (e.g., user.data.role)
        let topMember: typeof parent = parent;
        while (
          topMember.parentPath.isMemberExpression() &&
          topMember.parentPath.get("object") === topMember
        ) {
          topMember = topMember.parentPath;
        }
        const memberData = getMemberAccessPath(topMember.node);
        emitRelation("usage-read", target.id, ownerTargetId, loc, effectiveOwner, {
          accessPath: memberData.accessPath,
          isOptional: memberData.isOptional,
          isComputed: memberData.isComputed,
          hiddenIntermediate: target.hiddenIntermediate,
          displayLabel:
            getMemberReadLabel(fileDb, path.node.name, target.id) ??
            [displayLabel, ...memberData.accessPath].join("."),
        });
        return;
      }

      if (
        parent.isOptionalMemberExpression() &&
        parent.get("object") === path
      ) {
        // Walk up through chained OptionalMemberExpressions (e.g., user?.data?.role)
        let topMember: typeof parent = parent;
        while (
          topMember.parentPath.isOptionalMemberExpression() &&
          topMember.parentPath.get("object") === topMember
        ) {
          topMember = topMember.parentPath;
        }
        const memberData = getMemberAccessPath(topMember.node);
        emitRelation("usage-read", target.id, ownerTargetId, loc, effectiveOwner, {
          accessPath: memberData.accessPath,
          isOptional: memberData.isOptional,
          isComputed: memberData.isComputed,
          hiddenIntermediate: target.hiddenIntermediate,
          displayLabel:
            getMemberReadLabel(fileDb, path.node.name, target.id) ??
            [displayLabel, ...memberData.accessPath].join("."),
        });
        return;
      }

      emitRelation("usage-read", target.id, ownerTargetId, loc, effectiveOwner, {
        hiddenIntermediate: target.hiddenIntermediate,
        displayLabel,
      });
  };

  const handleJSXOpeningElement = (
    path: traverse.NodePath<t.JSXOpeningElement>,
  ) => {
      const nameNode = path.node.name;
      if (!t.isJSXIdentifier(nameNode)) return;
      if (!/^[A-Z]/.test(nameNode.name)) return;

      const loc = getStartLoc(nameNode);
      if (!loc) return;

      const owner = getOwnerVariable(path, fileDb);
      if (!owner) return;

      const target = resolveIdentifierTarget(fileDb, owner, nameNode.name, loc);
      if (!target) return;

      const renderOwner =
        owner.kind === "attribute"
          ? (getEnclosingReactOwner(path, fileDb) ?? owner)
          : owner;
      if (target.id === renderOwner.id) return;

      emitRelation(
        "usage-render-call",
        renderOwner.id,
        target.id,
        loc,
        renderOwner,
        {
          hiddenIntermediate: target.hiddenIntermediate,
          displayLabel: getDisplayLabel(fileDb, nameNode.name, target.id),
        },
      );
  };

  const handleNewExpression = (path: traverse.NodePath<t.NewExpression>) => {
      const loc = getStartLoc(path.node);
      if (!loc) return;

      const owner = getOwnerVariable(path, fileDb);
      if (!owner) return;

      const callee = path.node.callee;
      if (!t.isIdentifier(callee)) return;

      const target = resolveIdentifierTarget(fileDb, owner, callee.name, loc);
      if (!target || target.id === owner.id) return;
      emitRelation("usage-call", owner.id, target.id, loc, owner, {
        hiddenIntermediate: target.hiddenIntermediate,
        displayLabel: callee.name,
      });
  };

  // `export { Foo } from "./foo"` has no referenced identifier, but the barrel
  // file does reference the imported binding: `get_symbol_info` impact sets
  // must include re-export files (e.g. a constants/ barrel).
  const handleReExport = (
    path: traverse.NodePath<t.ExportNamedDeclaration>,
  ) => {
    if (!path.node.source) return;

    for (const spec of path.node.specifiers) {
      if (!t.isExportSpecifier(spec)) continue;
      const exported = spec.exported;
      if (!t.isIdentifier(exported)) continue;

      // A renamed default export is the definition of the public name
      // (`export { default as Foo }`); a named pass-through (`export { Foo }`)
      // is ordinary barrel plumbing and would add the root index as a usage.
      if (!t.isIdentifier(spec.local) || spec.local.name !== "default") continue;

      const localName = exported.name;
      if (!fileDb.import.has(localName)) continue;

      const loc = getStartLoc(exported);
      if (!loc) continue;

      const targetId = `symbol:import:${fileName}:${localName}`;
      emitRelation("usage-read", targetId, moduleOwner.id, loc, moduleOwner, {
        displayLabel: getDisplayLabel(fileDb, localName, targetId),
      });
    }
  };

  const handleAssignment = (
    path: traverse.NodePath<t.AssignmentExpression>,
  ) => {
      const loc = getStartLoc(path.node.left);
      if (!loc) return;

      const owner = getOwnerVariable(path, fileDb);
      if (!owner) return;

      let target: {
        id: string;
        accessPath?: string[];
        isOptional?: boolean;
        isComputed?: boolean;
        hiddenIntermediate?: string | undefined;
      } | null = null;

      if (t.isIdentifier(path.node.left)) {
        target = resolveIdentifierTarget(
          fileDb,
          owner,
          path.node.left.name,
          loc,
        );
      } else if (
        t.isMemberExpression(path.node.left) ||
        t.isOptionalMemberExpression(path.node.left)
      ) {
        target = resolveMemberTarget(path.node.left, path, fileDb);
      }

      if (!target || target.id === owner.id) return;

      emitRelation("usage-write", owner.id, target.id, loc, owner, {
        accessPath: target.accessPath,
        isOptional: target.isOptional,
        isComputed: target.isComputed,
        hiddenIntermediate: target.hiddenIntermediate,
        displayLabel:
          target.accessPath?.join(".") ||
          (t.isIdentifier(path.node.left) ? path.node.left.name : undefined),
      });
  };

  const handleUpdate = (path: traverse.NodePath<t.UpdateExpression>) => {
      const loc = getStartLoc(path.node.argument);
      if (!loc || !t.isIdentifier(path.node.argument)) return;

      const owner = getOwnerVariable(path, fileDb);
      if (!owner) return;

      const target = resolveIdentifierTarget(
        fileDb,
        owner,
        path.node.argument.name,
        loc,
      );
      if (!target || target.id === owner.id) return;

      emitRelation("usage-write", owner.id, target.id, loc, owner, {
        hiddenIntermediate: target.hiddenIntermediate,
        displayLabel: path.node.argument.name,
      });
  };

  const visitors = {
    Identifier(path: traverse.NodePath) {
      pending.push(path);
    },
    JSXOpeningElement(path: traverse.NodePath) {
      pending.push(path);
    },
    CallExpression(path: traverse.NodePath) {
      pending.push(path);
    },
    OptionalCallExpression(path: traverse.NodePath) {
      pending.push(path);
    },
    NewExpression(path: traverse.NodePath) {
      pending.push(path);
    },
    AssignmentExpression(path: traverse.NodePath) {
      pending.push(path);
    },
    UpdateExpression(path: traverse.NodePath) {
      pending.push(path);
    },
    ExportNamedDeclaration(path: traverse.NodePath) {
      pending.push(path);
    },
  };

  const flush = () => {
    for (const path of pending) {
      if (path.isIdentifier()) {
        handleIdentifier(path);
      } else if (path.isJSXOpeningElement()) {
        handleJSXOpeningElement(path);
      } else if (path.isCallExpression() || path.isOptionalCallExpression()) {
        processCallLike(path as traverse.NodePath<
          t.CallExpression | t.OptionalCallExpression
        >);
      } else if (path.isNewExpression()) {
        handleNewExpression(path);
      } else if (path.isAssignmentExpression()) {
        handleAssignment(path);
      } else if (path.isUpdateExpression()) {
        handleUpdate(path);
      } else if (path.isExportNamedDeclaration()) {
        handleReExport(path);
      }
    }
    pending.length = 0;
  };

  return { visitors, flush };
}

// Backward-compatible standalone traversal (used by any external callers).
export function extractFileUsages(
  ast: File,
  componentDB: ComponentDB,
  fileName: string,
) {
  const collector = createUsageCollector(componentDB, fileName);
  traverseFn(ast, {
    ...collector.visitors,
    Program: {
      exit() {
        collector.flush();
      },
    },
  });
}
