import * as t from "@babel/types";
import type traverse from "@babel/traverse";
import type { ComponentDB } from "../db/componentDB.ts";
import type { ReactFunctionVariable } from "../db/variable/reactFunctionVariable.ts";
import type {
  ComponentInfoRenderDependency,
  PropData,
  PropDataType,
  VariableName,
} from "@nexiq/shared";
import assert from "assert";
import generate from "@babel/generator";
import { getDeterministicId } from "../utils/hash.ts";
import { getExpressionData, walkExpressionDeps } from "./type/helper.ts";
import { getMemberChain, getPropsAccess } from "./propsAccess.ts";
import {
  isJSXVariable,
  isComponentVariable,
  isBaseFunctionVariable,
} from "../db/variable/type.ts";

const generateFn: typeof generate.default = generate.default || generate;

function findProp(
  props: PropData[],
  name: string,
): PropData | undefined {
  for (const prop of props) {
    if (prop.name === name) return prop;
    if (prop.props) {
      const found = findProp(prop.props, name);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Resolve the iterated expression of a `.map` call to a dataflow origin:
 * the prop entity for `props.items`/`this.props.items`, the linked callback
 * parameter for nested maps (`article.comments`), or a local/state variable.
 */
function resolveOrigin(
  componentDB: ComponentDB,
  fileName: string,
  expr: t.Expression,
  component: ReactFunctionVariable,
): ComponentInfoRenderDependency | null {
  // Unwrap intermediate `.filter(...)`, `.sort(...)`, etc. so
  // `items.filter(f).sort().map(cb)` resolves to the same origin as
  // `items.map(cb)`: the receiver of the final call chain.
  let target = expr;
  while (t.isCallExpression(target)) {
    const callee = target.callee;
    if (!t.isMemberExpression(callee) || callee.computed) return null;
    const receiver = callee.object;
    if (!t.isExpression(receiver)) return null;
    target = receiver;
  }

  const access = getPropsAccess(target, component.propName);
  if (access) {
    const loc = target.loc
      ? { line: target.loc.start.line, column: target.loc.start.column }
      : null;
    let id = findProp(component.props, access.propName)?.id;
    if (loc) {
      id =
        componentDB.comAddPropUsage(
          fileName,
          loc,
          { name: access.propName, type: "any", kind: "prop", loc },
          {
            accessPath: access.accessPath,
            isOptional: access.isOptional,
            displayLabel: access.propName,
          },
        ) ?? id;
    }
    if (!id) return null;
    return {
      id: getDeterministicId(access.propName),
      name: access.propName,
      value: { type: "ref", refType: "named", name: access.propName },
      valueId: id,
      valuePath: access.accessPath,
    };
  }

  const chain = getMemberChain(target);
  if (!chain || !t.isIdentifier(chain.base)) return null;
  const baseName = chain.base.name;

  const param = componentDB.getJSXParamDependency(baseName);
  if (param?.valueId) {
    return {
      ...param,
      valuePath: [...(param.valuePath ?? []), ...chain.segments],
    };
  }

  const prop = findProp(component.props, baseName);
  if (prop) {
    return {
      id: getDeterministicId(baseName),
      name: baseName,
      value: { type: "ref", refType: "named", name: baseName },
      valueId: prop.id,
      valuePath: [baseName, ...chain.segments],
    };
  }

  const id = componentDB.getVariableID(baseName, fileName);
  if (!id) return null;
  return {
    id: getDeterministicId(baseName),
    name: baseName,
    value: { type: "ref", refType: "named", name: baseName },
    valueId: id,
    ...(chain.segments.length > 0 ? { valuePath: chain.segments } : {}),
  };
}

/**
 * Bind the first callback parameter of a `.map` to the iterated expression so
 * JSX inside the callback can link `item` back to (e.g.) `props.items`.
 */
function bindMapParams(
  callback: t.ArrowFunctionExpression | t.FunctionExpression,
  origin: ComponentInfoRenderDependency | null,
): Map<string, ComponentInfoRenderDependency[]> {
  const scope = new Map<string, ComponentInfoRenderDependency[]>();
  const first = callback.params[0];

  if (first) {
    bindMapPattern(scope, first, origin, []);
  }

  return scope;
}

/**
 * Bind one callback parameter (identifier, object/array pattern, or default)
 * to the iterated origin. Destructured keys extend the origin's `valuePath`,
 * e.g. `({ id }) => ...` over `items` yields `["items", "id"]`.
 */
function bindMapPattern(
  scope: Map<string, ComponentInfoRenderDependency[]>,
  pattern: t.Node,
  origin: ComponentInfoRenderDependency | null,
  path: string[],
): void {
  if (t.isAssignmentPattern(pattern)) {
    bindMapPattern(scope, pattern.left, origin, path);
    return;
  }

  if (t.isRestElement(pattern)) {
    bindMapPattern(scope, pattern.argument, origin, path);
    return;
  }

  if (t.isIdentifier(pattern)) {
    const dependency: ComponentInfoRenderDependency = {
      id: getDeterministicId(pattern.name),
      name: pattern.name,
      value: { type: "ref", refType: "named", name: pattern.name },
    };
    if (origin?.valueId) {
      dependency.valueId = origin.valueId;
      const valuePath = [...(origin.valuePath ?? []), ...path];
      if (valuePath.length > 0) {
        dependency.valuePath = valuePath;
      }
    }
    scope.set(pattern.name, [dependency]);
    return;
  }

  if (t.isObjectPattern(pattern)) {
    for (const property of pattern.properties) {
      if (t.isObjectProperty(property) && !property.computed) {
        const key = t.isIdentifier(property.key)
          ? property.key.name
          : t.isStringLiteral(property.key)
            ? property.key.value
            : null;
        if (key != null) {
          bindMapPattern(scope, property.value, origin, [...path, key]);
        }
      } else if (t.isRestElement(property)) {
        bindMapPattern(scope, property.argument, origin, path);
      }
    }
    return;
  }

  if (t.isArrayPattern(pattern)) {
    pattern.elements.forEach((element, index) => {
      if (element) {
        bindMapPattern(scope, element, origin, [...path, String(index)]);
      }
    });
  }
}

function extractDependencies(
  componentDB: ComponentDB,
  expr: t.Expression,
  name: string,
  dependency: ComponentInfoRenderDependency[],
) {
  const chain = getMemberChain(expr);
  if (chain && t.isIdentifier(chain.base)) {
    const linked = componentDB.getJSXParamDependency(chain.base.name);
    if (linked) {
      const entry: ComponentInfoRenderDependency = {
        ...linked,
        id: getDeterministicId(name),
        name,
      };
      if (chain.segments.length > 0) {
        entry.valuePath = [...(linked.valuePath ?? []), ...chain.segments];
      }
      dependency.push(entry);
      return;
    }
  }

  const data = getExpressionData(expr);
  if (data) {
    dependency.push({
      id: getDeterministicId(name),
      name: name,
      value: data,
    });
    return;
  }

  if (t.isThisExpression(expr)) {
    dependency.push({
      id: getDeterministicId("this"),
      name: "this",
      value: { type: "this" } as unknown as PropDataType,
    });
    return;
  }

  if (t.isMetaProperty(expr)) {
    dependency.push({
      id: getDeterministicId(`${expr.meta.name}.${expr.property.name}`),
      name: `${expr.meta.name}.${expr.property.name}`,
      value: {
        type: "literal-type",
        literal: { type: "string", value: generateFn(expr).code },
      },
    });
    return;
  }

  let found = false;
  walkExpressionDeps(expr, (refName) => {
    found = true;
    const linked = componentDB.getJSXParamDependency(refName);
    if (linked) {
      // Preserve the map-parameter linkage (`item` -> `props.items`) on the
      // dependency entry while keeping the existing {id,name,value} shape.
      dependency.push({ ...linked, id: getDeterministicId(name), name });
      return;
    }
    dependency.push({
      id: getDeterministicId(name),
      name: name,
      value: { type: "ref", refType: "named", name: refName },
    });
  });

  if (!found) {
    dependency.push({
      id: getDeterministicId(name),
      name: name,
      value: {
        type: "literal-type",
        literal: { type: "string", value: generateFn(expr).code },
      },
    });
  }
}

function getJSXMemberExpressionNames(
  expr: t.JSXMemberExpression | t.JSXIdentifier,
): string[] {
  if (expr.type === "JSXIdentifier") {
    return [expr.name];
  }
  return [...getJSXMemberExpressionNames(expr.object), expr.property.name];
}

export default function JSXElement(
  componentDB: ComponentDB,
  fileName: string,
): traverse.Visitor {
  return {
    JSXElement: {
      enter(nodePath: traverse.NodePath<t.JSXElement>) {
        const opening = nodePath.node.openingElement.name;
        let tag = "";
        if (opening.type === "JSXIdentifier") {
          tag = opening.name;
        } else if (opening.type === "JSXMemberExpression") {
          tag = generateFn(opening).code;
        }

        if (!tag) return;

        assert(nodePath.node.loc?.start != null);
        const loc = {
          line: nodePath.node.loc.start.line,
          column: nodePath.node.loc.start.column,
        };

        const dependency: ComponentInfoRenderDependency[] = [];

        if (opening.type === "JSXMemberExpression") {
          const baseName = generateFn(opening.object).code;
          const baseId = componentDB.getVariableID(baseName, fileName);
          if (baseId) {
            const names = getJSXMemberExpressionNames(opening);
            dependency.push({
              id: baseId,
              name: baseName,
              value: {
                type: "ref",
                refType: "qualified",
                names,
              },
            });
          }
        }

        for (const prop of nodePath.node.openingElement.attributes) {
          if (
            prop.type === "JSXAttribute" &&
            prop.name.type === "JSXIdentifier"
          ) {
            if (prop.value?.type === "JSXExpressionContainer") {
              if (t.isExpression(prop.value.expression)) {
                extractDependencies(
                  componentDB,
                  prop.value.expression,
                  prop.name.name,
                  dependency,
                );
              }
            } else if (prop.value?.type === "StringLiteral") {
              dependency.push({
                id: getDeterministicId(prop.name.name),
                name: prop.name.name,
                value: {
                  type: "literal-type",
                  literal: { type: "string", value: prop.value.value },
                },
              });
            }
          } else if (prop.type === "JSXSpreadAttribute") {
            extractDependencies(componentDB, prop.argument, "...", dependency);
          }
        }

        let existingVar = componentDB.getVariableFromLoc(fileName, loc);
        if (!existingVar) {
          const varPath = nodePath.findParent((p) => p.isVariableDeclarator());
          if (
            varPath &&
            varPath.isVariableDeclarator() &&
            t.isIdentifier(varPath.node.id) &&
            varPath.node.init === nodePath.node
          ) {
            const varLoc = {
              line: varPath.node.id.loc!.start.line,
              column: varPath.node.id.loc!.start.column,
            };
            existingVar = componentDB.getVariableFromLoc(fileName, varLoc);
          }
        }

        const parentID = componentDB.getCurrentRenderInstance();

        let id: string | null;
        if (existingVar && isJSXVariable(existingVar)) {
          id = existingVar.id;
        } else {
          const name: VariableName = {
            type: "identifier",
            name: `jsx@${loc.line}:${loc.column}`,
            loc,
            id: getDeterministicId(`jsx@${loc.line}:${loc.column}`),
          };

          id = componentDB.addJSXVariable(fileName, {
            name,
            loc,
            dependencies: {},
          });
        }

        if (id) {
          componentDB.pushJSX(id);
        }

        const parentFunc = nodePath.getFunctionParent();
        if (parentFunc && id) {
          let funcLoc: { line: number; column: number } | undefined;
          if (parentFunc.node.type === "FunctionDeclaration") {
            if (parentFunc.node.id?.loc) {
              funcLoc = {
                line: parentFunc.node.id.loc.start.line,
                column: parentFunc.node.id.loc.start.column,
              };
            }
          } else if (
            parentFunc.node.type === "ArrowFunctionExpression" ||
            parentFunc.node.type === "FunctionExpression"
          ) {
            if (parentFunc.parentPath.isVariableDeclarator()) {
              const fid = parentFunc.parentPath.node.id;
              if (fid.loc) {
                funcLoc = {
                  line: fid.loc.start.line,
                  column: fid.loc.start.column,
                };
              }
            }
          }

          if (funcLoc) {
            const body = parentFunc.node.body;
            if (
              body === nodePath.node ||
              (body.type === "BlockStatement" &&
                nodePath.parent.type === "ReturnStatement")
            ) {
              componentDB.comSetReturn(fileName, funcLoc, id);
            }
          }
        }

        const shouldAddRender = true; // Always add to capture structure

        if (shouldAddRender) {
          const instanceId = componentDB.comAddRender(
            fileName,
            tag,
            dependency,
            loc,
            "jsx",
            parentID,
          );
          componentDB.pushRenderInstance(instanceId);
        } else {
          componentDB.pushRenderInstance(parentID);
        }
      },
      exit() {
        componentDB.popJSX();
        componentDB.popRenderInstance();
      },
    },
    JSXFragment: {
      enter(nodePath: traverse.NodePath<t.JSXFragment>) {
        assert(nodePath.node.loc?.start != null);
        const loc = {
          line: nodePath.node.loc.start.line,
          column: nodePath.node.loc.start.column,
        };

        const parentID = componentDB.getCurrentRenderInstance();

        const existingVar = componentDB.getVariableFromLoc(fileName, loc);
        let id: string | null;
        if (existingVar && isJSXVariable(existingVar)) {
          id = existingVar.id;
        } else {
          const name: VariableName = {
            type: "identifier",
            name: `jsx@${loc.line}:${loc.column}`,
            loc,
            id: getDeterministicId(`jsx@${loc.line}:${loc.column}`),
          };

          id = componentDB.addJSXVariable(fileName, {
            name,
            loc,
            dependencies: {},
          });
        }

        if (id) {
          componentDB.pushJSX(id);
        }

        const parentFunc = nodePath.getFunctionParent();
        if (parentFunc && id) {
          let funcLoc: { line: number; column: number } | undefined;
          if (parentFunc.node.type === "FunctionDeclaration") {
            if (parentFunc.node.id?.loc) {
              funcLoc = {
                line: parentFunc.node.id.loc.start.line,
                column: parentFunc.node.id.loc.start.column,
              };
            }
          } else if (
            parentFunc.node.type === "ArrowFunctionExpression" ||
            parentFunc.node.type === "FunctionExpression"
          ) {
            if (parentFunc.parentPath.isVariableDeclarator()) {
              const fid = parentFunc.parentPath.node.id;
              if (fid.loc) {
                funcLoc = {
                  line: fid.loc.start.line,
                  column: fid.loc.start.column,
                };
              }
            }
          }

          if (funcLoc) {
            const body = parentFunc.node.body;
            if (
              body === nodePath.node ||
              (body.type === "BlockStatement" &&
                nodePath.parent.type === "ReturnStatement")
            ) {
              componentDB.comSetReturn(fileName, funcLoc, id);
            }
          }
        }

        const tag = "Fragment";
        const instanceId = componentDB.comAddRender(
          fileName,
          tag,
          [],
          loc,
          "jsx",
          parentID,
        );
        componentDB.pushRenderInstance(instanceId);
      },
      exit() {
        componentDB.popJSX();
        componentDB.popRenderInstance();
      },
    },
    JSXExpressionContainer(
      nodePath: traverse.NodePath<t.JSXExpressionContainer>,
    ) {
      const currentJSX = componentDB.getCurrentJSX();
      if (!currentJSX) return;

      if (t.isExpression(nodePath.node.expression)) {
        const dependencies: ComponentInfoRenderDependency[] = [];
        extractDependencies(
          componentDB,
          nodePath.node.expression,
          "child",
          dependencies,
        );

        for (const dep of dependencies) {
          if (dep.valueId) {
            componentDB.addVariableDependency(fileName, currentJSX, {
              id: dep.valueId,
              name: dep.name,
              ...(dep.valuePath ? { valuePath: dep.valuePath } : {}),
            });
          } else if (
            dep.value.type === "ref" &&
            dep.value.refType === "named"
          ) {
            const loc = {
              line: nodePath.node.loc?.start.line || 0,
              column: nodePath.node.loc?.start.column || 0,
            };
            const v = componentDB.getHookInfoFromLoc(fileName, loc);
            let isComponent = false;
            const varId = v?.id;

            if (varId) {
              if (v && isBaseFunctionVariable(v)) {
                const targetVar = v.var.getByName(dep.value.name);
                if (
                  targetVar &&
                  (isJSXVariable(targetVar) || isComponentVariable(targetVar))
                ) {
                  isComponent = true;
                }
              }
            }

            if (!isComponent) {
              const resId = componentDB.getVariableID(dep.value.name, fileName);
              if (resId) {
                const file = componentDB.getFile(fileName);
                const v = file.var.get(resId, true);
                if (v && (isJSXVariable(v) || isComponentVariable(v))) {
                  isComponent = true;
                }
              }
            }

            if (isComponent) {
              componentDB.comAddRender(
                fileName,
                dep.value.name,
                [],
                {
                  line: loc.line,
                  column: loc.column,
                },
                "jsx",
                componentDB.getCurrentRenderInstance(),
              );
            }

            const id = getDeterministicId(dep.value.name);
            componentDB.addVariableDependency(fileName, currentJSX, {
              id,
              name: dep.value.name,
            });
          }
        }
      }
    },
    ConditionalExpression: {
      enter(nodePath: traverse.NodePath<t.ConditionalExpression>) {
        if (!nodePath.parentPath.isJSXExpressionContainer()) return;
        assert(nodePath.node.loc?.start != null);
        const loc = {
          line: nodePath.node.loc.start.line,
          column: nodePath.node.loc.start.column,
        };
        const id = componentDB.comAddRender(
          fileName,
          "Ternary",
          [],
          loc,
          "ternary",
          componentDB.getCurrentRenderInstance(),
        );
        componentDB.pushRenderInstance(id);
      },
      exit(nodePath: traverse.NodePath<t.ConditionalExpression>) {
        if (!nodePath.parentPath.isJSXExpressionContainer()) return;
        componentDB.popRenderInstance();
      },
    },
    LogicalExpression: {
      enter(nodePath: traverse.NodePath<t.LogicalExpression>) {
        if (!nodePath.parentPath.isJSXExpressionContainer()) return;
        assert(nodePath.node.loc?.start != null);
        const loc = {
          line: nodePath.node.loc.start.line,
          column: nodePath.node.loc.start.column,
        };
        const id = componentDB.comAddRender(
          fileName,
          nodePath.node.operator === "&&" ? "ShortCircuit" : "Logical",
          [],
          loc,
          "expression",
          componentDB.getCurrentRenderInstance(),
        );
        componentDB.pushRenderInstance(id);
      },
      exit(nodePath: traverse.NodePath<t.LogicalExpression>) {
        if (!nodePath.parentPath.isJSXExpressionContainer()) return;
        componentDB.popRenderInstance();
      },
    },
    CallExpression: {
      enter(nodePath: traverse.NodePath<t.CallExpression>) {
        if (!nodePath.parentPath.isJSXExpressionContainer()) return;
        if (
          !t.isMemberExpression(nodePath.node.callee) ||
          !t.isIdentifier(nodePath.node.callee.property, { name: "map" })
        ) {
          return;
        }

        assert(nodePath.node.loc?.start != null);
        const loc = {
          line: nodePath.node.loc.start.line,
          column: nodePath.node.loc.start.column,
        };

        const file = componentDB.getFile(fileName);
        const component = file.getReactFunctionFromLoc(loc);
        const origin =
          component && isComponentVariable(component)
            ? resolveOrigin(
                componentDB,
                fileName,
                nodePath.node.callee.object as t.Expression,
                component,
              )
            : null;

        const id = componentDB.comAddRender(
          fileName,
          "Loop",
          origin ? [origin] : [],
          loc,
          "loop",
          componentDB.getCurrentRenderInstance(),
        );
        componentDB.pushRenderInstance(id);

        // The callback runs inside this map, so parameters resolve to the
        // iterated expression for JSX traversed until exit().
        const callback = nodePath.node.arguments[0];
        componentDB.pushJSXParamScope(
          callback &&
            (t.isArrowFunctionExpression(callback) ||
              t.isFunctionExpression(callback))
            ? bindMapParams(callback, origin)
            : new Map(),
        );
      },
      exit(nodePath: traverse.NodePath<t.CallExpression>) {
        if (!nodePath.parentPath.isJSXExpressionContainer()) return;
        if (
          t.isMemberExpression(nodePath.node.callee) &&
          t.isIdentifier(nodePath.node.callee.property, { name: "map" })
        ) {
          componentDB.popJSXParamScope();
          componentDB.popRenderInstance();
        }
      },
    },
  };
}
