import type { NodePath } from "@babel/traverse";
import type { Node } from "@babel/types";
import * as t from "@babel/types";
import type { ComponentDB } from "./db/componentDB.ts";

export function isHook(name: string) {
  return name.startsWith("use");
}

export function getReactHookInfo(
  call: t.CallExpression,
  componentDB: ComponentDB,
  fileName: string,
): { name: string; isReact: boolean } | null {
  const callee = call.callee;
  const file = componentDB.getFile(fileName);
  if (!file) return null;

  if (t.isIdentifier(callee)) {
    const localName = callee.name;
    const comImport = file.import.get(localName);

    if (comImport?.source === "react") {
      const importedName =
        comImport.type === "named" ? comImport.importedName : localName;
      if (importedName?.startsWith("use") || localName.startsWith("use")) {
        return {
          name: importedName || localName,
          isReact: true,
        };
      }
    }

    if (localName.startsWith("use")) {
      return { name: localName, isReact: false };
    }
  } else if (t.isMemberExpression(callee)) {
    if (t.isIdentifier(callee.property)) {
      const propName = callee.property.name;

      if (t.isIdentifier(callee.object)) {
        const objName = callee.object.name;
        const comImport = file.import.get(objName);

        if (comImport?.source === "react") {
          if (
            (comImport.type === "default" || comImport.type === "namespace") &&
            propName.startsWith("use")
          ) {
            return { name: propName, isReact: true };
          }
        }

        if (objName === "React" && propName.startsWith("use")) {
          return { name: propName, isReact: true };
        }
      }

      if (propName.startsWith("use")) {
        return { name: propName, isReact: false };
      }
    }
  }

  return null;
}

/**
 * Detects `setX((value) => ...)` state updater callbacks. The callback is the
 * first argument of a useState/useReducer setter, which upstream would register
 * as an anonymous function. Return the name the callback should get instead.
 */
export function getStateUpdaterName(
  path: NodePath<t.ArrowFunctionExpression | t.FunctionExpression>,
  componentDB: ComponentDB,
  fileName: string,
): string | undefined {
  const parentPath = path.parentPath;
  if (!parentPath?.isCallExpression()) return undefined;
  if (parentPath.node.arguments[0] !== path.node) return undefined;

  const callee = parentPath.node.callee;
  if (!t.isIdentifier(callee)) return undefined;

  const binding = path.scope.getBinding(callee.name);
  if (!binding || !binding.path.isVariableDeclarator()) return undefined;

  const { id, init } = binding.path.node;
  if (!t.isArrayPattern(id) || !init || !t.isCallExpression(init)) {
    return undefined;
  }

  const elementIndex = id.elements.findIndex(
    (element) => t.isIdentifier(element, { name: callee.name }),
  );
  // `const [count, setCount] = useState(0)`: index 1 is the setter.
  if (elementIndex !== 1) return undefined;

  const hookInfo = getReactHookInfo(init, componentDB, fileName);
  if (
    !hookInfo?.isReact ||
    (hookInfo.name !== "useState" && hookInfo.name !== "useReducer")
  ) {
    return undefined;
  }

  return `${callee.name}Updater`;
}

export function getCalleeName(
  callee: t.CallExpression["callee"],
): string | undefined {
  if (t.isIdentifier(callee)) {
    return callee.name;
  }

  if (t.isMemberExpression(callee) && t.isIdentifier(callee.property)) {
    return callee.property.name;
  }

  return undefined;
}

export function getAssignedCallWrapperInfo(
  path: NodePath<t.ArrowFunctionExpression | t.FunctionExpression>,
): { calleeName?: string } | null {
  if (path.isFunctionExpression() && path.node.id) {
    return null;
  }

  let current: NodePath = path;
  let currentCallPath: NodePath<t.CallExpression> | null = null;

  while (current.parentPath?.isCallExpression()) {
    const parentCallPath = current.parentPath as NodePath<t.CallExpression>;
    const argPaths = parentCallPath.get("arguments");
    const isArgument = Array.isArray(argPaths)
      ? argPaths.some((argPath) => argPath === current)
      : false;

    if (!isArgument) break;

    currentCallPath = parentCallPath;
    current = parentCallPath;
  }

  if (!currentCallPath || !current.parentPath?.isVariableDeclarator()) {
    return null;
  }

  const calleeName = getCalleeName(currentCallPath.node.callee);
  if (
    calleeName == null ||
    (calleeName !== "debounce" && !calleeName.startsWith("use"))
  ) {
    return null;
  }

  return {
    calleeName,
  };
}

export function getNestedFunctionArgumentPath(
  callPath: NodePath<t.CallExpression>,
):
  | NodePath<t.ArrowFunctionExpression | t.FunctionExpression>
  | undefined {
  for (const argPath of callPath.get("arguments")) {
    if (
      argPath.isArrowFunctionExpression() ||
      argPath.isFunctionExpression()
    ) {
      return argPath as NodePath<
        t.ArrowFunctionExpression | t.FunctionExpression
      >;
    }

    if (argPath.isCallExpression()) {
      const nested = getNestedFunctionArgumentPath(
        argPath as NodePath<t.CallExpression>,
      );
      if (nested) return nested;
    }
  }

  return undefined;
}

export function returnJSX(node: Node): boolean {
  if (
    node.type != "FunctionDeclaration" &&
    node.type != "ArrowFunctionExpression" &&
    node.type != "FunctionExpression" &&
    node.type != "ClassMethod" &&
    node.type != "ObjectMethod"
  ) {
    return false;
  }

  const isJSX = (n: Node | null | undefined): boolean => {
    if (!n) return false;
    if (n.type === "JSXElement" || n.type === "JSXFragment") {
      return true;
    }
    if (n.type === "ParenthesizedExpression") {
      return isJSX(n.expression);
    }
    if (n.type === "ConditionalExpression") {
      return isJSX(n.consequent) || isJSX(n.alternate);
    }
    if (n.type === "LogicalExpression") {
      return isJSX(n.right);
    }
    // A component that renders through a portal still returns a React node;
    // `createPortal(children, node)` is the JSX-equivalent final expression.
    if (n.type === "CallExpression") {
      const callee = n.callee;
      if (t.isIdentifier(callee)) {
        return callee.name === "createPortal";
      }
      if (t.isMemberExpression(callee)) {
        return t.isIdentifier(callee.property) &&
          callee.property.name === "createPortal";
      }
    }
    return false;
  };

  if (isJSX(node.body as Node)) {
    return true;
  }

  if (node.body.type !== "BlockStatement") {
    return false;
  }

  let hasJSX = false;
  // Use a simple local visitor or recursive check
  const check = (n: Node) => {
    if (hasJSX) return;
    if (n.type === "ReturnStatement") {
      if (isJSX(n.argument)) {
        hasJSX = true;
      }
    }

    // Recurse into blocks, if statements, etc.
    if ("body" in n && n.body && typeof n.body === "object") {
      if (Array.isArray(n.body)) {
        n.body.forEach(check);
      } else {
        check(n.body as Node);
      }
    }
    if ("consequent" in n && n.consequent) {
      if (Array.isArray(n.consequent)) {
        n.consequent.forEach(check);
      } else {
        check(n.consequent as Node);
      }
    }
    if ("cases" in n && Array.isArray(n.cases)) {
      n.cases.forEach(check);
    }
    if ("alternate" in n && n.alternate) check(n.alternate as Node);
  };

  node.body.body.forEach(check);

  const res = hasJSX;
  return res;
}

export function isRefUsed(
  nodePath: NodePath<
    t.FunctionDeclaration | t.ArrowFunctionExpression | t.FunctionExpression
  >,
): boolean {
  const params = nodePath.node.params;
  if (params.length === 0) return false;

  const firstParam = params[0];
  if (t.isObjectPattern(firstParam)) {
    for (const prop of firstParam.properties) {
      if (
        t.isObjectProperty(prop) &&
        t.isIdentifier(prop.key) &&
        prop.key.name === "ref"
      ) {
        if (t.isIdentifier(prop.value)) {
          const binding = nodePath.scope.getBinding(prop.value.name);
          if (binding && binding.referenced) return true;
        }
      }
    }
  } else if (t.isIdentifier(firstParam)) {
    const propsName = firstParam.name;
    let found = false;
    // Manual walk instead of a nested Babel traversal (no NodePath/scope).
    t.traverseFast(nodePath.node, (n) => {
      if (found) return;
      if (
        t.isMemberExpression(n) &&
        t.isIdentifier(n.object) &&
        n.object.name === propsName &&
        t.isIdentifier(n.property) &&
        n.property.name === "ref"
      ) {
        found = true;
      }
    });
    return found;
  }
  return false;
}

export function isForwardRefRefUsed(
  nodePath: NodePath<
    t.FunctionDeclaration | t.ArrowFunctionExpression | t.FunctionExpression
  >,
): boolean {
  const params = nodePath.node.params;
  if (params.length < 2) return false;

  const secondParam = params[1];
  if (t.isIdentifier(secondParam)) {
    const binding = nodePath.scope.getBinding(secondParam.name);
    return !!(binding && binding.referenced);
  }
  return false;
}

export function isForwardRefCall(
  call: t.CallExpression,
  componentDB: ComponentDB,
  fileName: string,
): boolean {
  const callee = call.callee;
  const file = componentDB.getFile(fileName);
  if (!file) return false;

  const res = (function () {
    if (t.isIdentifier(callee)) {
      const comImport = file.import.get(callee.name);
      if (comImport?.source === "react") {
        if (
          comImport.type === "named" &&
          comImport.importedName === "forwardRef"
        ) {
          return true;
        }
        if (comImport.type === "default") {
          // This would be strange for forwardRef, but possible if someone does `import forwardRef from 'react'`
          return true;
        }
      }
      // Handle aliased forwardRef via import tracking
      for (const imp of file.import.values()) {
        if (
          imp.source === "react" &&
          imp.importedName === "forwardRef" &&
          imp.localName === callee.name
        ) {
          return true;
        }
      }
    } else if (t.isMemberExpression(callee)) {
      if (
        t.isIdentifier(callee.property) &&
        callee.property.name === "forwardRef"
      ) {
        if (t.isIdentifier(callee.object)) {
          const objName = callee.object.name;
          const comImport = file.import.get(objName);

          if (comImport?.source === "react") {
            if (
              comImport.type === "default" ||
              comImport.type === "namespace"
            ) {
              return true;
            }
          }

          if (objName === "React") {
            return true;
          }
        }
      }
    }
    return false;
  })();

  return res;
}

export function isMemoCall(
  call: t.CallExpression,
  componentDB: ComponentDB,
  fileName: string,
): boolean {
  const callee = call.callee;
  const file = componentDB.getFile(fileName);
  if (!file) return false;

  const res = (function () {
    if (t.isIdentifier(callee)) {
      const comImport = file.import.get(callee.name);
      if (comImport?.source === "react") {
        if (comImport.type === "named" && comImport.importedName === "memo") {
          return true;
        }
      }
      // Handle aliased memo via import tracking
      for (const imp of file.import.values()) {
        if (
          imp.source === "react" &&
          imp.importedName === "memo" &&
          imp.localName === callee.name
        ) {
          return true;
        }
      }
    } else if (t.isMemberExpression(callee)) {
      if (t.isIdentifier(callee.property) && callee.property.name === "memo") {
        if (t.isIdentifier(callee.object)) {
          const objName = callee.object.name;
          const comImport = file.import.get(objName);

          if (comImport?.source === "react") {
            if (
              comImport.type === "default" ||
              comImport.type === "namespace"
            ) {
              return true;
            }
          }

          if (objName === "React") {
            return true;
          }
        }
      }
    }
    return false;
  })();

  return res;
}

export function containsJSX(nodePath: NodePath): boolean {
  let found = false;

  const initPath =
    nodePath.get && nodePath.get("init") ? nodePath.get("init") : null;

  const startPaths: NodePath[] = [];
  if (initPath && initPath.node) {
    startPaths.push(initPath as NodePath);
  } else {
    startPaths.push(nodePath);
  }

  const expandCallArgs = (p: NodePath) => {
    if (p.isCallExpression()) {
      for (const argPath of p.get("arguments")) {
        if (
          argPath.isFunction() ||
          argPath.isArrowFunctionExpression() ||
          argPath.isFunctionExpression()
        ) {
          startPaths.push(argPath as NodePath);
        } else {
          startPaths.push(argPath as NodePath);
        }
      }
    }
  };

  for (const sp of [...startPaths]) expandCallArgs(sp);

  for (const sp of startPaths) {
    try {
      sp.traverse({
        JSXElement(path) {
          found = true;
          path.stop();
        },
        JSXFragment(path) {
          found = true;
          path.stop();
        },
      });
    } catch (_e) {
      /* empty */
    }
    if (found) break;
  }

  return found;
}
