import * as t from "@babel/types";
import type traverse from "@babel/traverse";
import type { ComponentDB } from "../db/componentDB.ts";
import type { PropData, VariableLoc } from "@nexiq/shared";
import { isComponentVariable } from "../db/variable/type.ts";
import { getStartLoc } from "./classDeclaration.ts";
import { getMemberChain, getPropsAccess } from "./propsAccess.ts";
import { extractAccessedProps } from "./propExtractor.ts";

export default function MemberExpression(
  componentDB: ComponentDB,
  fileName: string,
): traverse.Visitor {
  const file = componentDB.getFile(fileName);

  const report = (
    loc: VariableLoc,
    propName: string,
    accessPath: string[],
    isOptional: boolean,
  ): void => {
    const component = file.getReactFunctionFromLoc(loc);
    if (!component || !isComponentVariable(component)) return;

    const prop: Omit<PropData, "id"> = {
      name: propName,
      type: "any",
      kind: "prop",
      loc,
    };
    componentDB.comAddPropUsage(fileName, loc, prop, {
      accessPath,
      isOptional,
      displayLabel: propName,
    });
  };

  const visitMember = (nodePath: traverse.NodePath<t.MemberExpression | t.OptionalMemberExpression>): void => {
    const loc = getStartLoc(nodePath.node);
    if (!loc) return;

    const component = file.getReactFunctionFromLoc(loc);
    const access = getPropsAccess(nodePath.node, component?.propName);
    if (access) {
      report(loc, access.propName, access.accessPath, access.isOptional);
      return;
    }

    // A destructured prop is a local binding (e.g. `const {user} = props` or
    // `function View({user})`). Member reads through that local are still prop
    // reads, even though the chain does not start at the props parameter.
    if (!component || !isComponentVariable(component)) return;
    const chain = getMemberChain(nodePath.node);
    if (!chain || !t.isIdentifier(chain.base)) return;
    const baseName = chain.base.name;
    const prop = component.props.find(
      (candidate) => candidate.name === baseName,
    );
    if (!prop) return;
    report(
      loc,
      prop.name,
      [prop.name, ...chain.segments],
      chain.isOptional,
    );
  };

  const visitDestructuring = (
    pattern: t.Node,
    init: t.Node | null | undefined,
  ): void => {
    if (!init || !t.isObjectPattern(pattern)) return;
    if (!t.isExpression(init) && !t.isSuper(init)) return;

    const loc = getStartLoc(pattern);
    if (!loc) return;

    const component = file.getReactFunctionFromLoc(loc);
    if (fileName.includes('system_role_users.tsx') && loc.line >= 80 && loc.line <= 84) {
    }
    if (!component) return;

    const chain = getMemberChain(init);
    const isThisProps =
      chain != null &&
      t.isThisExpression(chain.base) &&
      chain.segments.length === 1 &&
      chain.segments[0] === "props";
    const isPropsParam =
      t.isIdentifier(init) &&
      component.propName != null &&
      init.name === component.propName;

    if (!isThisProps && !isPropsParam) return;

    for (const prop of extractAccessedProps(pattern, component.id)) {
      componentDB.comAddPropUsage(fileName, prop.loc ?? loc, prop, {
        accessPath: [prop.name],
        displayLabel: prop.name,
      });
    }
  };

  return {
    MemberExpression: {
      enter: visitMember,
    },
    OptionalMemberExpression: {
      enter: visitMember,
    },
    VariableDeclarator: {
      enter(nodePath: traverse.NodePath<t.VariableDeclarator>) {
        visitDestructuring(nodePath.node.id, nodePath.node.init);
      },
    },
    AssignmentExpression: {
      enter(nodePath: traverse.NodePath<t.AssignmentExpression>) {
        visitDestructuring(nodePath.node.left, nodePath.node.right);
      },
    },
  };
}
