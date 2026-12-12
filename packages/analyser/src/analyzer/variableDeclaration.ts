import * as t from "@babel/types";
import type { NodePath, Scope } from "@babel/traverse";
import type { TraverseNodeVisitor } from "./traverseTypes.ts";
import type { ComponentDB } from "../db/componentDB.ts";
import type {
  ComponentFileVarFunctionComponent,
  ComponentFileVarHook,
  ComponentFileVarNormalData,
  ComponentFileVarNormalFunction,
  ComponentFileVarDependency,
  PropDataType,
  ReactDependency,
  VariableScope,
} from "@nexiq/shared";
import {
  isHook,
  returnJSX,
  isForwardRefCall,
  isForwardRefRefUsed,
  isRefUsed,
  getReactHookInfo,
  getNestedFunctionArgumentPath,
  isMemoCall,
} from "../utils.ts";
import assert from "assert";
import { getProps } from "./propExtractor.ts";
import { getExpressionData, getType, walkExpressionDeps } from "./type/helper.ts";
import { getPattern, getVariableNameKey } from "./pattern.ts";
import { getDeterministicId } from "../utils/hash.ts";
import { getVariableComponentName } from "../variable.ts";
import { generateFn } from "../utils/babel.ts";

export default function VariableDeclarator(
  componentDB: ComponentDB,
  fileName: string,
  scanReact = true,
): TraverseNodeVisitor<t.VariableDeclarator> {
  const extractDependencies = (
    init: t.Expression | null | undefined,
  ): Record<string, ComponentFileVarDependency> => {
    const dependencies: Record<string, ComponentFileVarDependency> = {};
    const addDep = (name: string) => {
      const id = getDeterministicId(name);
      dependencies[id] = { id, name };
    };

    if (init?.type === "Identifier") {
      addDep(init.name);
    } else if (init?.type === "CallExpression") {
      if (init.callee.type === "Identifier") addDep(init.callee.name);
      walkExpressionDeps(init, addDep);
    } else if (init?.type === "OptionalCallExpression") {
      if (init.callee.type === "Identifier") addDep(init.callee.name);
    } else if (init?.type === "NewExpression") {
      if (init.callee.type === "Identifier") addDep(init.callee.name);
    } else if (init?.type === "ArrayExpression") {
      for (const element of init.elements) {
        if (t.isIdentifier(element)) {
          addDep(element.name);
        } else if (t.isSpreadElement(element) && t.isIdentifier(element.argument)) {
          addDep(element.argument.name);
        }
      }
    } else if (init?.type === "ObjectExpression") {
      for (const prop of init.properties) {
        if (t.isObjectProperty(prop) && t.isIdentifier(prop.value)) {
          addDep(prop.value.name);
        } else if (t.isSpreadElement(prop) && t.isIdentifier(prop.argument)) {
          addDep(prop.argument.name);
        }
      }
    } else {
      walkExpressionDeps(init as t.Expression, addDep);
    }
    return dependencies;
  };

  const processPattern = (
    nodePath: NodePath<t.VariableDeclarator>,
    pId: t.LVal | null,
    pParentId?: string,
    special?:
      | { type: "state"; extra: { setter: string | undefined } }
      | {
          type: "memo";
          extra: {
            scope: VariableScope;
            async?: boolean;
            reactDeps: ReactDependency[];
          };
        }
      | {
          type: "callback";
          extra: {
            scope: VariableScope;
            async?: boolean;
            reactDeps: ReactDependency[];
          };
        }
      | { type: "ref"; extra: { defaultData: PropDataType } }
      | {
          type: "context";
          extra: { context: string | undefined };
        }
      | {
          type: "hook";
          extra: {
            call: {
              id: string;
              name: string;
              dynamicComponent?: {
                filePath: string;
                exportName: string | null;
              };
            };
          };
          isReact?: boolean;
        }
      | null,
  ): string | undefined => {
    const init = nodePath.node.init;
    const declarationKind =
      nodePath.parent.type === "VariableDeclaration"
        ? nodePath.parent.kind
        : undefined;

    const loc = {
      line: nodePath.node.id.loc!.start.line,
      column: nodePath.node.id.loc!.start.column,
    };

    const pLoc = pId?.loc
      ? { line: pId.loc.start.line, column: pId.loc.start.column }
      : loc;

    const pattern = getPattern(pId || nodePath.node.id);
    const componentId = getDeterministicId(
      fileName,
      getVariableNameKey(pattern),
    );

    let currentId: string | undefined;

    if (special) {
      if (special.type === "state") {
        const name = getVariableComponentName(nodePath);

        if (name) {
          currentId = componentDB.comAddState(name.name, pLoc, fileName, {
            name: pattern,
            loc: pLoc,
            ...special.extra,
          });
        }
      } else if (special.type === "memo") {
        const parent = getVariableComponentName(nodePath);
        if (parent != null) {
          currentId = componentDB.comAddMemo(pLoc, fileName, {
            name: pattern,
            loc: pLoc,
            ...special.extra,
          });
        }
      } else if (special.type === "callback") {
        const parent = getVariableComponentName(nodePath);
        if (parent != null) {
          currentId = componentDB.comAddCallback(pLoc, fileName, {
            name: pattern,
            loc: pLoc,
            ...special.extra,
          });
        }
      } else if (special.type === "ref") {
        const parent = getVariableComponentName(nodePath);
        if (parent != null) {
          currentId = componentDB.comAddRef(pLoc, fileName, {
            name: pattern,
            loc: pLoc,
            ...special.extra,
          });
        }
      } else if (special.type === "hook") {
        const parent = getVariableComponentName(nodePath);
        if (parent != null) {
          currentId = componentDB.comAddCallHook(
            pLoc,
            fileName,
            {
              name: pattern,
              loc: pLoc,
              dependencies: {},
              ...special.extra,
            },
            special.isReact,
          );
        }
      } else if (special.type === "context") {
        const parent = getVariableComponentName(nodePath);
        if (parent != null) {
          currentId = componentDB.comAddContext(pLoc, fileName, {
            name: pattern,
            loc: pLoc,
            dependencies: {},
            ...special.extra,
          });
        }
      }
    }

    if (currentId == null && !special) {
      if (t.isIdentifier(pId)) {
        const name = pId.name;

        const isForwardRef =
          init &&
          t.isCallExpression(init) &&
          isForwardRefCall(init, componentDB, fileName);
        const initPath = nodePath.get("init") as NodePath<t.CallExpression>;
        const innerFnPath = isForwardRef
          ? (initPath.get("arguments")[0] as NodePath<
              t.ArrowFunctionExpression | t.FunctionExpression
            >)
          : (initPath as unknown as NodePath<
              t.ArrowFunctionExpression | t.FunctionExpression
            >);
        const innerFn = innerFnPath?.node;

        if (innerFn && scanReact && returnJSX(innerFn)) {
          // ... (existing JSX component handling)
          assert(innerFn.loc != null, "Function loc not found");
          const scope = {
            start: {
              line: innerFn.loc.start.line,
              column: innerFn.loc.start.column,
            },
            end: {
              line: innerFn.loc.end.line,
              column: innerFn.loc.end.column,
            },
          };

          const { props, propName } = getProps(innerFnPath, pId, componentId);
          const component: Omit<
            ComponentFileVarFunctionComponent,
            "id" | "kind" | "states" | "hash" | "file"
          > = {
            name: pattern,
            type: "function",
            componentType: "Function",
            hooks: [],
            props,
            propName,
            contexts: [],
            dependencies: {},
            var: {},
            effects: {},
            refs: [],
            loc,
            scope,
            async: innerFn.async,
            parentId: pParentId,
            forwardRef: isForwardRef
              ? isForwardRefRefUsed(innerFnPath)
              : isRefUsed(innerFnPath),
            ...(init && t.isCallExpression(init) && isMemoCall(init, componentDB, fileName)
              ? { memo: true }
              : {}),
          };

          if (pId.typeAnnotation?.type === "TSTypeAnnotation") {
            const propType = getType(pId.typeAnnotation.typeAnnotation);

            if (
              propType.type === "ref" &&
              propType.refType === "qualified" &&
              propType.names?.length == 2 &&
              propType.names[0] == "React" &&
              propType.names[1] == "FC" &&
              propType.params?.length == 1
            ) {
              component.propType = propType.params[0]!;
            }
          }

          if (component.propType == null) {
            if (
              init?.type === "ArrowFunctionExpression" ||
              init?.type === "FunctionExpression"
            ) {
              if (init.typeParameters) {
                component.typeParams = [];
                for (const param of init.typeParameters.params) {
                  component.typeParams.push({
                    name:
                      typeof param.name === "string"
                        ? param.name
                        : param.name.name,
                  });
                }
              }
            }
          }

          currentId = componentDB.addFunctionComponent(
            fileName,
            component,
            declarationKind,
          );
          return currentId;
        } else if (init && init.type === "JSXElement") {
          currentId = componentDB.addJSXVariable(
            fileName,
            {
              name: pattern,
              loc,
              dependencies: {},
            },
            declarationKind,
          );
        } else if (innerFn && isHook(name)) {
          // ... (existing Hook handling)
          assert(innerFn.loc != null, "Function loc not found");
          const scope = {
            start: {
              line: innerFn.loc.start.line,
              column: innerFn.loc.start.column,
            },
            end: {
              line: innerFn.loc.end.line,
              column: innerFn.loc.end.column,
            },
          };

          const { props, propName } = getProps(innerFnPath, pId, componentId);
          const hook: Omit<
            ComponentFileVarHook,
            "kind" | "id" | "var" | "components" | "states" | "hash" | "file"
          > = {
            name: pattern,
            type: "function",
            dependencies: {},
            loc,
            scope,
            async: innerFn.async,
            props,
            propName,
            effects: {},
            refs: [],
            hooks: [],
            parentId: pParentId,
          };

          currentId = componentDB.addHook(fileName, hook, declarationKind);
          return currentId;
        }

        if (init?.type === "CallExpression") {
          const wrappedFnPath = getNestedFunctionArgumentPath(
            nodePath.get("init") as NodePath<t.CallExpression>,
          );

          if (wrappedFnPath) {
            const wrappedFn = wrappedFnPath.node;
            const scopeTarget =
              wrappedFn.body.type === "BlockStatement"
                ? wrappedFn.body
                : wrappedFn;
            assert(scopeTarget.loc != null, "Function body loc not found");

            const scope = {
              start: {
                line: scopeTarget.loc.start.line,
                column: scopeTarget.loc.start.column,
              },
              end: {
                line: scopeTarget.loc.end.line,
                column: scopeTarget.loc.end.column,
              },
            };

            if (scanReact && returnJSX(wrappedFn)) {
              const { props, propName } = getProps(
                wrappedFnPath,
                pId,
                componentId,
              );
              currentId = componentDB.addFunctionComponent(
                fileName,
                {
                  name: pattern,
                  type: "function",
                  componentType: "Function",
                  hooks: [],
                  refs: [],
                  props,
                  propName,
                  contexts: [],
                  dependencies: extractDependencies(init),
                  var: {},
                  children: {},
                  loc,
                  scope,
                  async: wrappedFn.async,
                  effects: {},
                  forwardRef: isForwardRefCall(init, componentDB, fileName)
                    ? isForwardRefRefUsed(wrappedFnPath)
                    : isRefUsed(wrappedFnPath),
                  memo: isMemoCall(init, componentDB, fileName),
                  parentId: pParentId,
                } as Omit<
                  ComponentFileVarFunctionComponent,
                  "id" | "kind" | "states" | "hash" | "file"
                >,
                declarationKind,
              );
              return currentId;
            }

            if (isHook(name)) {
              const { props, propName } = getProps(
                wrappedFnPath,
                pId,
                componentId,
              );
              currentId = componentDB.addHook(
                fileName,
                {
                  name: pattern,
                  dependencies: extractDependencies(init),
                  type: "function",
                  loc,
                  scope,
                  async: wrappedFn.async,
                  props,
                  propName,
                  effects: {},
                  hooks: [],
                  refs: [],
                  children: {},
                  var: {},
                  parentId: pParentId,
                } as Omit<
                  ComponentFileVarHook,
                  "kind" | "id" | "var" | "states" | "hash" | "file"
                >,
                declarationKind,
              );
              return currentId;
            }

            currentId = componentDB.addVariable(
              fileName,
              {
                name: pattern,
                dependencies: extractDependencies(init),
                type: "function",
                loc,
                scope,
                async: wrappedFn.async,
                children: {},
                var: {},
                parentId: pParentId,
              } as Omit<
                ComponentFileVarNormalFunction,
                "kind" | "file" | "id" | "var" | "hash"
              >,
              undefined,
              declarationKind,
            );
            return currentId;
          }
        }

        if (nodePath.scope.block.type === "Program") {
          if (
            init?.type === "ArrowFunctionExpression" ||
            init?.type === "FunctionExpression"
          ) {
            assert(init.body.loc != null, "Function body loc not found");

            const scope = {
              start: {
                line: init.body.loc.start.line,
                column: init.body.loc.start.column,
              },
              end: {
                line: init.body.loc.end.line,
                column: init.body.loc.end.column,
              },
            };

            if (scanReact && returnJSX(init)) {
              const { props, propName } = getProps(
                nodePath.get("init") as NodePath<
                  t.ArrowFunctionExpression | t.FunctionExpression
                >,
                pId,
                componentId,
              );
              currentId = componentDB.addFunctionComponent(
                fileName,
                {
                  name: pattern,
                  type: "function",
                  componentType: "Function",
                  hooks: [],
                  refs: [],
                  props,
                  propName,
                  contexts: [],
                  dependencies: {},
                  var: {},
                  children: {},
                  loc,
                  scope,
                  async: init.async,
                  effects: {},
                  forwardRef: isRefUsed(
                    nodePath.get("init") as NodePath<
                      | t.FunctionDeclaration
                      | t.ArrowFunctionExpression
                      | t.FunctionExpression
                    >,
                  ),
                  memo: false,
                  parentId: pParentId,
                } as Omit<
                  ComponentFileVarFunctionComponent,
                  "id" | "kind" | "states" | "hash" | "file"
                >,
                declarationKind,
              );
            } else if (
              isHook(pattern.type === "identifier" ? pattern.name : "")
            ) {
              const { props, propName } = getProps(
                nodePath.get("init") as NodePath<
                  t.ArrowFunctionExpression | t.FunctionExpression
                >,
                pId,
                componentId,
              );
              currentId = componentDB.addHook(
                fileName,
                {
                  name: pattern,
                  dependencies: {},
                  type: "function",
                  loc,
                  scope,
                  async: init.async,
                  props,
                  propName,
                  effects: {},
                  hooks: [],
                  refs: [],
                  children: {},
                  var: {},
                  parentId: pParentId,
                } as Omit<
                  ComponentFileVarHook,
                  "kind" | "id" | "var" | "states" | "hash" | "file"
                >,
                declarationKind,
              );
            } else {
              currentId = componentDB.addVariable(
                fileName,
                {
                  name: pattern,
                  type: "function",
                  dependencies: {},
                  loc,
                  scope,
                  async: init.async,
                  children: {},
                  var: {},
                  parentId: pParentId,
                } as Omit<
                  ComponentFileVarNormalFunction,
                  "kind" | "file" | "id" | "var" | "hash"
                >,
                undefined,
                declarationKind,
              );
            }
          } else {
            const dependencies = extractDependencies(init);

            currentId = componentDB.addVariable(
              fileName,
              {
                name: pattern,
                type: "data",
                dependencies,
                loc,
                parentId: pParentId,
              } as Omit<
                ComponentFileVarNormalData,
                "kind" | "file" | "id" | "var" | "hash"
              >,
              "normal",
              declarationKind,
            );
          }
        } else if (init?.type === "CallExpression") {
          const wrappedFnPath = getNestedFunctionArgumentPath(
            nodePath.get("init") as NodePath<t.CallExpression>,
          );

          if (wrappedFnPath) {
            const scopeTarget =
              wrappedFnPath.node.body.type === "BlockStatement"
                ? wrappedFnPath.node.body
                : wrappedFnPath.node;
            assert(scopeTarget.loc != null, "Function body loc not found");

            currentId = componentDB.addVariable(
              fileName,
              {
                name: pattern,
                dependencies: extractDependencies(init),
                type: "function",
                loc,
                scope: {
                  start: {
                    line: scopeTarget.loc.start.line,
                    column: scopeTarget.loc.start.column,
                  },
                  end: {
                    line: scopeTarget.loc.end.line,
                    column: scopeTarget.loc.end.column,
                  },
                },
                async: wrappedFnPath.node.async,
                children: {},
                var: {},
                parentId: pParentId,
              } as Omit<
                ComponentFileVarNormalFunction,
                "kind" | "file" | "id" | "var" | "hash"
              >,
              undefined,
              declarationKind,
            );
          } else {
            const dependencies = extractDependencies(init);
            currentId = componentDB.addVariable(
              fileName,
              {
                name: pattern,
                dependencies,
                type: "data",
                loc,
                parentId: pParentId,
              } as Omit<
                ComponentFileVarNormalData,
                "kind" | "file" | "id" | "var" | "hash"
              >,
              "normal",
              declarationKind,
            );
          }
        } else if (init?.type === "ArrowFunctionExpression") {
          if (
            nodePath.scope.block.type === "FunctionDeclaration" &&
            nodePath.scope.block.id?.type === "Identifier"
          ) {
            assert(init.loc != null, "Function loc not found");
            const scope = {
              start: {
                line: init.loc.start.line,
                column: init.loc.start.column,
              },
              end: {
                line: init.loc.end.line,
                column: init.loc.end.column,
              },
            };

            currentId = componentDB.addVariable(
              fileName,
              {
                name: pattern,
                dependencies: {},
                type: "function",
                loc,
                scope,
                async: init.async,
                children: {},
                var: {},
                parentId: pParentId,
              } as Omit<
                ComponentFileVarNormalFunction,
                "kind" | "file" | "id" | "var" | "hash"
              >,
              undefined,
              declarationKind,
            );
          } else if (nodePath.scope.block.type === "ArrowFunctionExpression") {
            assert(init.loc != null, "Function loc not found");
            const scope = {
              start: {
                line: init.loc.start.line,
                column: init.loc.start.column,
              },
              end: {
                line: init.loc.end.line,
                column: init.loc.end.column,
              },
            };

            currentId = componentDB.addVariable(
              fileName,
              {
                name: pattern,
                dependencies: {},
                type: "function",
                loc,
                scope,
                async: init.async,
                children: {},
                var: {},
                parentId: pParentId,
              } as Omit<
                ComponentFileVarNormalFunction,
                "kind" | "file" | "id" | "var" | "hash"
              >,
              undefined,
              declarationKind,
            );
          }
          } else {
            // Normal data variable not in Program block
            const dependencies = extractDependencies(init);
            currentId = componentDB.addVariable(
              fileName,
              {
                name: pattern,
                dependencies,
                type: "data",
                loc,
                parentId: pParentId,
              } as Omit<
                ComponentFileVarNormalData,
                "kind" | "file" | "id" | "var" | "hash"
              >,
              "normal",
              declarationKind,
            );
          }
      } else if (t.isObjectPattern(pId) || t.isArrayPattern(pId)) {
        const dependencies = extractDependencies(init);

        currentId = componentDB.addVariable(
          fileName,
          {
            name: pattern,
            type: "data",
            dependencies,
            loc: pLoc,
            parentId: pParentId,
          },
          "normal",
        );
      }
    }

    return currentId;
  };

  const getThenExportedName = (
    callback: t.Node | null | undefined,
  ): string | null | undefined => {
    if (
      !callback ||
      !(
        t.isArrowFunctionExpression(callback) ||
        t.isFunctionExpression(callback)
      )
    ) {
      return undefined;
    }

    const param = callback.params[0];
    let body: t.Node | null | undefined = callback.body;
    if (t.isBlockStatement(body)) {
      const returned = body.body.find((statement) =>
        t.isReturnStatement(statement),
      ) as t.ReturnStatement | undefined;
      body = returned?.argument;
    }
    if (!body) return undefined;

    if (t.isMemberExpression(body) && !body.computed) {
      if (
        t.isIdentifier(param) &&
        t.isIdentifier(body.object, { name: param.name }) &&
        t.isIdentifier(body.property)
      ) {
        return body.property.name === "default" ? null : body.property.name;
      }
      return undefined;
    }

    if (t.isIdentifier(body) && t.isObjectPattern(param)) {
      for (const property of param.properties) {
        if (
          t.isObjectProperty(property) &&
          !property.computed &&
          t.isIdentifier(property.value) &&
          property.value.name === body.name
        ) {
          if (!t.isIdentifier(property.key)) return null;
          return property.key.name === "default" ? null : property.key.name;
        }
      }
    }

    return undefined;
  };

  /**
   * Resolve a loader argument to the component it imports. Handles
   * `() => import("x")`, `() => import("x").then((m) => m.Y)` and the same
   * function reached through a same-file binding, for `useOnDemandComponent`
   * and any other hook that takes a component loader.
   */
  const getDynamicComponentLoader = (
    scope: Scope,
    argument: t.Node | undefined,
  ): { filePath: string; exportName: string | null } | undefined => {
    let fnNode: t.Node | undefined = argument;
    if (argument && t.isIdentifier(argument)) {
      const binding = scope.getBinding(argument.name);
      const declarator = binding?.path.node;
      fnNode =
        declarator && t.isVariableDeclarator(declarator)
          ? (declarator.init ?? undefined)
          : declarator && t.isFunctionDeclaration(declarator)
            ? declarator
            : undefined;
    }

    if (
      !fnNode ||
      !(
        t.isArrowFunctionExpression(fnNode) ||
        t.isFunctionExpression(fnNode) ||
        t.isFunctionDeclaration(fnNode)
      )
    ) {
      return undefined;
    }

    let body: t.Node | null | undefined = fnNode.body;
    if (t.isBlockStatement(body)) {
      const returned = body.body.find((statement) =>
        t.isReturnStatement(statement),
      ) as t.ReturnStatement | undefined;
      body = returned?.argument;
    }
    if (!body) return undefined;

    while (
      t.isParenthesizedExpression(body) ||
      t.isTSAsExpression(body) ||
      t.isTSNonNullExpression(body) ||
      t.isTSSatisfiesExpression(body)
    ) {
      body = body.expression;
    }

    let importCall: t.ImportExpression | undefined;
    let exportName: string | null | undefined;

    if (t.isImportExpression(body)) {
      importCall = body;
      exportName = null;
    } else if (
      t.isCallExpression(body) &&
      t.isMemberExpression(body.callee) &&
      !body.callee.computed &&
      t.isIdentifier(body.callee.property, { name: "then" }) &&
      t.isImportExpression(body.callee.object)
    ) {
      importCall = body.callee.object;
      exportName = getThenExportedName(body.arguments[0]);
    }

    if (!importCall || exportName === undefined) return undefined;

    const specifier = importCall.source;
    if (!specifier || !t.isStringLiteral(specifier)) return undefined;

    const filePath = componentDB.getImportFileName(specifier.value, fileName);
    if (!filePath.startsWith("/")) return undefined;

    return { filePath, exportName };
  };

  return {
    enter(nodePath) {
      const id = nodePath.node.id;
      if (id.type === "VoidPattern") return;
      const init = nodePath.node.init;
      assert(nodePath.node.id?.loc?.start != null);

      if (t.isCallExpression(init)) {
        const initPath = nodePath.get("init") as NodePath<t.CallExpression>;
        const firstArgPath = initPath.get("arguments")[0] as unknown as NodePath<t.Node>;
        const hookInfo = getReactHookInfo(init, componentDB, fileName);

        if (
          hookInfo?.isReact &&
          (hookInfo.name === "useState" || hookInfo.name === "useReducer")
        ) {
          processPattern(nodePath, id, undefined, {
            type: "state",
            extra: { setter: undefined },
          });
        } else if (
          hookInfo?.isReact &&
          (hookInfo.name === "useMemo" || hookInfo.name === "useCallback")
        ) {
          let targetFnPath:
            | NodePath<
                t.ArrowFunctionExpression | t.FunctionExpression
              >
            | undefined;

          if (
            firstArgPath &&
            (firstArgPath.isArrowFunctionExpression() ||
              firstArgPath.isFunctionExpression())
          ) {
            targetFnPath = firstArgPath as NodePath<
              t.ArrowFunctionExpression | t.FunctionExpression
            >;
          } else if (firstArgPath && firstArgPath.isCallExpression()) {
            const args = firstArgPath.get("arguments");
            for (const arg of args) {
              if (
                arg.isArrowFunctionExpression() ||
                arg.isFunctionExpression()
              ) {
                targetFnPath = arg as NodePath<
                  t.ArrowFunctionExpression | t.FunctionExpression
                >;
                break;
              }
            }
          }

          if (targetFnPath) {
            const body = targetFnPath.node.body;
            assert(body.loc != null, "Function body loc not found");

            const scope = {
              start: {
                line: body.loc.start.line,
                column: body.loc.start.column,
              },
              end: {
                line: body.loc.end.line,
                column: body.loc.end.column,
              },
            };

            const dependencies = init.arguments[1];
            const reactDeps: ReactDependency[] = [];
            if (dependencies && dependencies.type == "ArrayExpression") {
              for (const element of dependencies.elements) {
                if (element == null || !t.isExpression(element)) continue;

                const name = t.isIdentifier(element)
                  ? element.name
                  : generateFn(element).code;
                reactDeps.push({ id: "", name });
              }
            }

            const currentId = processPattern(nodePath, id, undefined, {
              type: hookInfo.name === "useMemo" ? "memo" : "callback",
              extra: { scope, reactDeps, async: targetFnPath.node.async },
            });

            if (currentId && firstArgPath && firstArgPath.isCallExpression()) {
              const extraDeps = extractDependencies(firstArgPath.node);
              for (const dep of Object.values(extraDeps)) {
                componentDB.addVariableDependency(fileName, currentId, dep);
              }
            }
          } else if (hookInfo.name === "useCallback") {
            // It's still a callback, even if we don't find a function implementation
            const dependencies = init.arguments[1];
            const reactDeps: ReactDependency[] = [];
            if (dependencies && dependencies.type == "ArrayExpression") {
              for (const element of dependencies.elements) {
                if (element == null || !t.isExpression(element)) continue;

                const name = t.isIdentifier(element)
                  ? element.name
                  : generateFn(element).code;
                reactDeps.push({ id: "", name });
              }
            }

            processPattern(nodePath, id, undefined, {
              type: "callback",
              extra: {
                scope: {
                  start: { line: 0, column: 0 },
                  end: { line: 0, column: 0 },
                },
                reactDeps,
              },
            });
          }
        } else if (hookInfo?.isReact && hookInfo.name === "useRef") {
          const defaultData: PropDataType = (init.arguments[0] &&
            t.isExpression(init.arguments[0]) &&
            getExpressionData(init.arguments[0])) || { type: "null" };

          processPattern(nodePath, id, undefined, {
            type: "ref",
            extra: { defaultData },
          });
        } else if (hookInfo?.isReact && hookInfo.name === "useContext") {
          const firstArg = init.arguments[0];
          let contextName: string | undefined;
          if (firstArg && t.isExpression(firstArg)) {
            contextName = t.isIdentifier(firstArg)
              ? firstArg.name
              : generateFn(firstArg).code;
          }

          processPattern(nodePath, id, undefined, {
            type: "context",
            extra: { context: contextName },
          });
        } else if (hookInfo) {
          const dynamicComponent = init.arguments
            .map((argument) =>
              getDynamicComponentLoader(nodePath.scope, argument),
            )
            .find((target) => target != null);

          processPattern(nodePath, id, undefined, {
            type: "hook",
            isReact: hookInfo.isReact,
            extra: {
              call: {
                id: getDeterministicId(hookInfo.name),
                name: hookInfo.name,
                ...(dynamicComponent ? { dynamicComponent } : {}),
              },
            },
          });
        } else {
          processPattern(nodePath, id);
        }
      } else {
        processPattern(nodePath, id);
      }
    },
  };
}
