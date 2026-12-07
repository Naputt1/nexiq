import { describe, expect, it } from "vitest";
import type { VariableLoc, VariableScope } from "@nexiq/shared";
import { Scope } from "./scope.ts";
import type { Variable } from "./variable.ts";
import { isBaseFunctionVariable, isClassVariable } from "./type.ts";

function loc(line: number, column: number): VariableLoc {
  return { line, column };
}

function span(
  startLine: number,
  startColumn: number,
  endLine: number,
  endColumn: number,
): VariableScope {
  return {
    start: loc(startLine, startColumn),
    end: loc(endLine, endColumn),
  };
}

interface FakeVarOptions {
  id: string;
  type?: "function" | "data";
  kind?: "normal" | "class";
  scope?: VariableScope | undefined;
  nested?: Scope | undefined;
}

/** Minimal structural stand-in for the fields Scope resolution reads. */
function makeVar(options: FakeVarOptions): Variable {
  const variable = {
    id: options.id,
    name: {
      type: "identifier",
      name: options.id,
      loc: options.scope?.start ?? loc(0, 0),
    },
    type: options.type ?? "function",
    kind: options.kind ?? "normal",
    scope: options.scope,
    var: options.nested ?? new Scope(),
    loc: options.scope?.start ?? loc(0, 0),
    dependencies: {},
  };
  return variable as unknown as Variable;
}

/** Pre-optimisation implementation, kept as the behavioural reference. */
function referenceDeepestScope(scope: Scope, target: VariableLoc): Scope {
  for (const child of scope.getChildScopes()) {
    if (child.loc && Scope.isLocInScope(target, child.loc)) {
      return referenceDeepestScope(child, target);
    }
  }
  for (const v of scope.values()) {
    if (isBaseFunctionVariable(v) || isClassVariable(v)) {
      if (v.scope && Scope.isLocInScope(target, v.scope)) {
        return referenceDeepestScope(v.var, target);
      }
    }
  }
  return scope;
}

function referenceDeepestVariable(
  scope: Scope,
  target: VariableLoc,
): Variable | undefined {
  let deepest: Variable | undefined;
  for (const v of scope.values()) {
    if (isBaseFunctionVariable(v)) {
      if (v.scope && Scope.isLocInScope(target, v.scope)) {
        const inner = referenceDeepestVariable(v.var, target);
        if (inner) return inner;
        deepest = v;
      }
    } else if (isClassVariable(v)) {
      if (v.scope && Scope.isLocInScope(target, v.scope)) {
        const inner = referenceDeepestVariable(v.var, target);
        if (inner) return inner;
        deepest = v;
      }
    }
  }
  return deepest;
}

/** mulberry32: deterministic, tiny PRNG for the property test. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface RandomOptions {
  nested: boolean;
}

interface BuiltTree {
  root: Scope;
  scopes: Scope[];
  locs: VariableLoc[];
}

function randomSpan(
  rng: () => number,
  parent: VariableScope | undefined,
  options: RandomOptions,
): VariableScope {
  if (parent && options.nested) {
    const startLine = Math.min(
      parent.end.line,
      parent.start.line + Math.floor(rng() * 4),
    );
    const startColumn =
      startLine === parent.start.line
        ? parent.start.column + Math.floor(rng() * 8)
        : Math.floor(rng() * 20);
    const endLine = Math.min(
      parent.end.line,
      startLine + Math.floor(rng() * 4),
    );
    const rawEndColumn = Math.floor(rng() * 30);
    const endColumn =
      endLine === parent.end.line
        ? Math.min(parent.end.column, rawEndColumn)
        : rawEndColumn;
    return span(
      startLine,
      startColumn,
      endLine,
      endLine === startLine ? Math.max(startColumn, endColumn) : endColumn,
    );
  }
  const startLine = Math.floor(rng() * 30);
  const startColumn = Math.floor(rng() * 20);
  const endLine = startLine + Math.floor(rng() * 8);
  const endColumn = Math.floor(rng() * 30);
  return span(
    startLine,
    startColumn,
    endLine,
    endLine === startLine ? Math.max(startColumn, endColumn) : endColumn,
  );
}

function buildRandomScope(
  rng: () => number,
  options: RandomOptions,
  built: BuiltTree,
  parentSpan: VariableScope | undefined,
  depth: number,
): Scope {
  const scope = new Scope(undefined, undefined, undefined, parentSpan);
  built.scopes.push(scope);

  const normalCount = Math.floor(rng() * 5);
  for (let i = 0; i < normalCount; i++) {
    scope.add(
      makeVar({
        id: `n${built.scopes.length}-${i}-${Math.floor(rng() * 1e9)}`,
        type: "data",
        scope: randomSpan(rng, parentSpan, options),
      }),
    );
  }

  const functionCount = Math.floor(rng() * 4);
  for (let i = 0; i < functionCount; i++) {
    const childSpan = randomSpan(rng, parentSpan, options);
    const nested =
      depth < 4
        ? buildRandomScope(rng, options, built, childSpan, depth + 1)
        : new Scope();
    const isClass = rng() < 0.2;
    scope.add(
      makeVar({
        id: `f${built.scopes.length}-${i}-${Math.floor(rng() * 1e9)}`,
        type: isClass ? "data" : "function",
        kind: isClass ? "class" : "normal",
        scope: childSpan,
        nested,
      }),
    );
  }

  const blockCount = Math.floor(rng() * 4);
  for (let i = 0; i < blockCount; i++) {
    const childSpan = randomSpan(rng, parentSpan, options);
    const block = new Scope(scope, undefined, `b${built.scopes.length}-${i}`, childSpan);
    scope.addChildScope(block);
    built.scopes.push(block);
    if (depth < 4 && rng() < 0.5) {
      const inner = buildRandomScope(rng, options, built, childSpan, depth + 1);
      block.addChildScope(inner);
    }
  }

  return scope;
}

function buildTree(seed: number, options: RandomOptions): BuiltTree {
  const rng = makeRng(seed);
  const built: BuiltTree = { root: new Scope(), scopes: [], locs: [] };
  const inner = buildRandomScope(rng, options, built, undefined, 0);
  for (const value of inner.values()) {
    built.root.add(value);
  }
  for (const child of inner.getChildScopes()) {
    built.root.addChildScope(child);
  }

  for (const scope of built.scopes) {
    if (!scope.loc) continue;
    const { start, end } = scope.loc;
    built.locs.push(start, end);
    built.locs.push(loc(start.line, start.column - 1));
    built.locs.push(loc(end.line, end.column + 1));
  }
  for (let i = 0; i < 40; i++) {
    built.locs.push(
      loc(Math.floor(rng() * 40), Math.floor(rng() * 30)),
    );
  }
  return built;
}

function expectMatchesReference(root: Scope, target: VariableLoc): void {
  const expectedScope = referenceDeepestScope(root, target);
  const actualScope = root.findDeepestScope(target);
  expect(actualScope).toBe(expectedScope);

  const expectedVariable = referenceDeepestVariable(root, target);
  const actualVariable = root.findDeepestVariable(target);
  expect(actualVariable?.id).toBe(expectedVariable?.id);
}

describe("Scope scope resolution index", () => {
  it("returns the scope itself when no child contains the loc", () => {
    const root = new Scope();
    root.add(
      makeVar({
        id: "fn",
        scope: span(10, 0, 20, 0),
        nested: new Scope(),
      }),
    );

    expect(root.findDeepestScope(loc(1, 0))).toBe(root);
    expect(root.findDeepestVariable(loc(1, 0))).toBeUndefined();
  });

  it("resolves nested scopes with inclusive line/column boundaries", () => {
    const fnScope = span(1, 0, 20, 0);
    const fnInner = new Scope(undefined, undefined, undefined, fnScope);
    const body = new Scope(undefined, undefined, "body", span(2, 4, 8, 2));
    const root = new Scope();
    root.addChildScope(body);
    const fn = makeVar({ id: "fn", scope: fnScope, nested: fnInner });
    root.add(fn);

    expect(root.findDeepestScope(loc(1, 0))).toBe(fnInner);
    expect(root.findDeepestScope(loc(2, 3))).toBe(fnInner);
    expect(root.findDeepestScope(loc(2, 4))).toBe(body);
    expect(root.findDeepestScope(loc(8, 2))).toBe(body);
    expect(root.findDeepestScope(loc(8, 3))).toBe(fnInner);
    expect(root.findDeepestScope(loc(21, 0))).toBe(root);
    expect(root.findDeepestVariable(loc(1, 0))).toBe(fn);
    expect(root.findDeepestVariable(loc(8, 3))).toBe(fn);
    expect(root.findDeepestVariable(loc(21, 0))).toBeUndefined();
  });

  it("matches the reference walk on randomized nested trees", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const built = buildTree(seed, { nested: true });
      for (const target of built.locs) {
        expectMatchesReference(built.root, target);
      }
    }
  });

  it("matches the reference walk on randomized overlapping trees", () => {
    for (let seed = 100; seed <= 125; seed++) {
      const built = buildTree(seed, { nested: false });
      for (const target of built.locs) {
        expectMatchesReference(built.root, target);
      }
    }
  });

  it("matches the reference after adding a function variable", () => {
    const built = buildTree(7, { nested: true });
    const target = loc(5, 5);
    const before = built.root.findDeepestVariable(target);

    const added = makeVar({
      id: "late-fn",
      scope: span(0, 0, 60, 0),
      nested: new Scope(),
    });
    built.root.add(added);

    expect(built.root.findDeepestVariable(target)?.id).not.toBe(before?.id);
    expectMatchesReference(built.root, target);

    const addedScope = new Scope(
      built.root,
      undefined,
      "late-block",
      span(0, 0, 60, 0),
    );
    built.root.addChildScope(addedScope);
    expectMatchesReference(built.root, target);
  });

  it("matches the reference after merging another scope", () => {
    const built = buildTree(11, { nested: true });
    const other = new Scope();
    other.add(
      makeVar({
        id: "merged-fn",
        scope: span(0, 0, 80, 0),
        nested: new Scope(),
      }),
    );

    built.root.merge(other);
    expectMatchesReference(built.root, loc(12, 3));
    expectMatchesReference(built.root, loc(1, 1));
  });

  it("drops a variable from the index when it is overwritten", () => {
    const root = new Scope();
    root.add(
      makeVar({
        id: "same-id",
        scope: span(1, 0, 9, 0),
        nested: new Scope(),
      }),
    );
    expect(root.findDeepestVariable(loc(4, 0))?.id).toBe("same-id");

    root.add(
      makeVar({
        id: "same-id",
        type: "data",
        scope: span(1, 0, 9, 0),
      }),
    );

    expect(root.findDeepestVariable(loc(4, 0))).toBeUndefined();
    expectMatchesReference(root, loc(4, 0));
  });

  it("ignores child scopes and variables without a loc", () => {
    const root = new Scope();
    root.addChildScope(new Scope(undefined, undefined, "no-loc"));
    root.add(makeVar({ id: "no-scope", scope: undefined }));

    expect(root.findDeepestScope(loc(3, 3))).toBe(root);
    expect(root.findDeepestVariable(loc(3, 3))).toBeUndefined();
  });

  it("ignores spans that end before they start", () => {
    const invalid = new Scope(
      undefined,
      undefined,
      "invalid",
      span(5, 10, 5, 2),
    );
    const valid = new Scope(undefined, undefined, "valid", span(1, 0, 9, 9));
    const root = new Scope();
    root.addChildScope(invalid);
    root.addChildScope(valid);

    expect(root.findDeepestScope(loc(5, 5))).toBe(valid);
    expect(root.findDeepestScope(loc(5, 11))).toBe(valid);
    expectMatchesReference(root, loc(5, 5));
    expectMatchesReference(root, loc(5, 11));
    expectMatchesReference(root, loc(3, 3));
  });

  it("resolves single-line child spans in start order", () => {
    const first = new Scope(undefined, undefined, "first", span(1, 0, 1, 5));
    const second = new Scope(undefined, undefined, "second", span(1, 10, 1, 20));
    const third = new Scope(undefined, undefined, "third", span(1, 15, 1, 17));
    const root = new Scope();
    root.addChildScope(first);
    root.addChildScope(second);
    root.addChildScope(third);

    expect(root.findDeepestScope(loc(1, 3))).toBe(first);
    expect(root.findDeepestScope(loc(1, 7))).toBe(root);
    expect(root.findDeepestScope(loc(1, 16))).toBe(second);
    expect(root.findDeepestScope(loc(1, 19))).toBe(second);
    expectMatchesReference(root, loc(1, 3));
    expectMatchesReference(root, loc(1, 7));
    expectMatchesReference(root, loc(1, 16));
    expectMatchesReference(root, loc(1, 19));
  });

  it("falls back for overlapping spans on the same line", () => {
    const first = new Scope(undefined, undefined, "first", span(1, 0, 1, 10));
    const second = new Scope(undefined, undefined, "second", span(1, 5, 1, 20));
    const root = new Scope();
    root.addChildScope(first);
    root.addChildScope(second);

    expect(root.findDeepestScope(loc(1, 12))).toBe(second);
    expect(root.findDeepestScope(loc(1, 7))).toBe(first);
    expectMatchesReference(root, loc(1, 12));
    expectMatchesReference(root, loc(1, 7));
  });

  it("keeps the index valid when a data variable is overwritten", () => {
    const root = new Scope();
    root.add(
      makeVar({
        id: "data",
        type: "data",
        scope: span(1, 0, 9, 0),
      }),
    );
    root.add(
      makeVar({
        id: "data",
        type: "data",
        scope: span(2, 0, 3, 0),
      }),
    );

    expect(root.findDeepestVariable(loc(4, 0))).toBeUndefined();
    expectMatchesReference(root, loc(4, 0));
  });

  it("drops a class variable from the index when it is overwritten", () => {
    const root = new Scope();
    root.add(
      makeVar({
        id: "class",
        type: "data",
        kind: "class",
        scope: span(1, 0, 9, 0),
      }),
    );
    expect(root.findDeepestVariable(loc(4, 0))?.id).toBe("class");

    root.add(
      makeVar({
        id: "class",
        type: "data",
        scope: span(1, 0, 9, 0),
      }),
    );

    expect(root.findDeepestVariable(loc(4, 0))).toBeUndefined();
    expectMatchesReference(root, loc(4, 0));
  });

  it("resolves equal-span duplicates in insertion order", () => {
    const shared = span(2, 0, 6, 0);
    const firstNested = new Scope();
    const first = makeVar({
      id: "first",
      scope: shared,
      nested: firstNested,
    });
    const second = makeVar({
      id: "second",
      scope: shared,
      nested: new Scope(),
    });
    const root = new Scope();
    root.add(first);
    root.add(second);

    expect(root.findDeepestScope(loc(3, 0))).toBe(firstNested);
    expect(root.findDeepestVariable(loc(3, 0))?.id).toBe("second");
    expectMatchesReference(root, loc(3, 0));
  });
});
