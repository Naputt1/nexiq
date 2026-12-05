import * as t from "@babel/types";

export type MemberChain = {
  base: t.Expression | t.Super;
  segments: string[];
  isOptional: boolean;
};

export type PropsAccess = {
  propName: string;
  accessPath: string[];
  isOptional: boolean;
  base: t.Expression | t.Super;
};

/**
 * Flatten `a.b?.c["d"]` into its base expression and member path. Returns null
 * for computed members that cannot be named statically.
 */
export function getMemberChain(expr: t.Expression | t.Super): MemberChain | null {
  const segments: string[] = [];
  let current: t.Expression | t.Super = expr;
  let isOptional = false;

  while (
    t.isMemberExpression(current) ||
    t.isOptionalMemberExpression(current)
  ) {
    if (t.isOptionalMemberExpression(current)) isOptional = true;
    const { property, computed } = current;
    if (computed) {
      if (t.isStringLiteral(property)) {
        segments.unshift(property.value);
      } else {
        return null;
      }
    } else if (t.isIdentifier(property)) {
      segments.unshift(property.name);
    } else {
      return null;
    }
    current = current.object;
  }

  return { base: current, segments, isOptional };
}

/**
 * Recognise `this.props.a`, `this.props.a?.b` and (for function components)
 * `props.a` where `props` is the component's props parameter name. The returned
 * access path is relative to the props object.
 */
export function getPropsAccess(
  expr: t.Expression | t.Super,
  propName: string | undefined,
): PropsAccess | null {
  const chain = getMemberChain(expr);
  if (!chain) return null;

  const { base, segments, isOptional } = chain;

  if (t.isThisExpression(base) && segments[0] === "props") {
    if (segments.length < 2) return null;
    return {
      propName: segments[1]!,
      accessPath: segments.slice(1),
      isOptional,
      base,
    };
  }

  if (
    t.isIdentifier(base) &&
    propName != null &&
    base.name === propName &&
    segments.length >= 1
  ) {
    return {
      propName: segments[0]!,
      accessPath: segments,
      isOptional,
      base,
    };
  }

  return null;
}
