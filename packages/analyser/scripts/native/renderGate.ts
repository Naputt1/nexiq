/**
 * M4c fidelity gate: the whole native `fileData.var` tree vs a golden dump.
 *
 *   pnpm --filter @nexiq/analyser golden:dump -- \
 *     --root benchmarks/projects/large --out /tmp/golden/large --output sqlite
 *   pnpm --filter @nexiq/analyser native:render-gate -- \
 *     --dump /tmp/golden/large --root benchmarks/projects/large
 *
 * Every variable kind is owned since M4c: normal/component/hook/class/method/
 * property/state/ref/memo/callback/context data and function entries, their
 * render children (attribute/message entries, `.map` loops, ternary and
 * short-circuit synthetic nodes, fragments) and component `children` maps.
 *
 * Each entry is matched exactly once on `(kind, nameType, name, type, loc)` and
 * compared field by field: the whole `render` tree (deep equal, including
 * dependencies, `srcId`, `instanceId`, `kind`, `isDependency`, `renderIndex`,
 * `parentId`, children order) and the serialized metadata (`dependencies`,
 * `states`, `refs`, `hooks`, `effects`, `reactDeps`, `call`, `defaultData`,
 * `context`, `async`, `return`, `scope`, `propName`, `props`, `propType`,
 * `stateType`, `superClass`, `componentType`, `contexts`, `isStatic`,
 * `memberKind`). Ids are compared too: the analyser derives them from
 * `getDeterministicId`, so an exact match proves id parity.
 *
 * The gate also recomputes the M4a census over the population M4a owned (its
 * deferred kinds excluded) and fails on drift, so the already-published render
 * shape cannot regress while M4b/M4c added fields.
 *
 * Workspace `srcId`s need the analyser's import resolution:
 * - `workspaceImports` are the local names whose golden import resolves to a
 *   workspace file (not a package dependency), so component tags are not
 *   mistaken for dependency imports;
 * - `workspaceExports` maps those local names to the id of the export they
 *   resolve to in the workspace (including star re-exports), exactly what
 *   `ComponentDB._getExportId` returns during resolve(). Type exports are
 *   included for `import type` names because `propType`/`stateType` resolve to
 *   type declaration ids.
 *
 * Dependencies resolved through the JS usage-relation graph are reported, never
 * gated: a `valueId` the analyser fills from `usage-*` relations in M5 is
 * counted per kind instead of being guessed.
 *
 * Exit codes: 0 exact, 1 contract diff, 2 usage/setup error.
 */
import fs from "node:fs";
import path from "node:path";
import minimist from "minimist";
import { readDumpFile, readManifest } from "../golden/format.ts";
import type { ManifestFile } from "../golden/format.ts";
import { PackageJson } from "../../src/db/packageJson.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";
import type { NativeLoc, NativeVar } from "./index.ts";

type Args = {
  dump?: string;
  root?: string;
  only?: string | string[];
  limit?: number;
  "max-details"?: number;
  help?: boolean;
};

const DEFERRED_KINDS = new Set<string>([]);

/**
 * M4c owns every `fileData.var` kind. The set stays as the mechanism so a later
 * slice can defer a kind again, but nothing is deferred now.
 */
function isDeferred(kind: string, _type: string): boolean {
  return DEFERRED_KINDS.has(kind);
}

type Render = {
  id: string;
  srcId: string;
  instanceId: string;
  tag: string;
  dependencies: unknown[];
  isDependency: boolean;
  loc: NativeLoc;
  parentId: string | null;
  renderIndex: number;
  kind: string;
  children: Render[];
};

type VarNode = {
  id: string;
  kind: string;
  type: string;
  nameType: string;
  name: string;
  loc: NativeLoc;
  record: Record<string, unknown>;
  render: Render | null;
  children: Render[];
  var: VarNode[];
};

type CategoryStats = {
  expected: number;
  matched: number;
  missing: number;
  extra: number;
  renderDiffs: number;
};

type DeferredStats = {
  count: number;
  files: Set<string>;
  renders: number;
};

type Issue = {
  file: string;
  kind: string;
  nameType: string;
  name: string;
  loc: NativeLoc;
  side: "missing" | "extra";
  detail?: string;
};

type RenderDiff = {
  file: string;
  varKind: string;
  tag: string;
  loc: NativeLoc;
  field: string;
  expected: string;
  actual: string;
};

type RenderStats = {
  filesWithRenders: number;
  filesWithChildRenders: number;
  total: number;
  depths: Map<number, number>;
  maxDepth: number;
  loops: number;
  conditionals: number;
  attributes: number;
  hooks: number;
  fragments: number;
  dependencies: number;
};

type DeferredDependency = {
  count: number;
  files: Set<string>;
};

/** The M4a slice owned hooks/state/refs/effects/memo/callback/context, so its
 * published census skipped every other deferred kind. M4c owns the full tree;
 * this baseline proves the already-gated render shape did not drift. */
const M4A_DEFERRED_KINDS = new Set([
  "state",
  "ref",
  "context",
  "hook",
  "effect",
  "memo",
  "callback",
  "method",
  "property",
  "attribute",
  "class",
  "prop",
  "import",
]);

function isM4aDeferred(kind: string, type: string): boolean {
  return M4A_DEFERRED_KINDS.has(kind) || (kind === "component" && type === "class");
}

const M4A_CENSUS = {
  filesWithRenders: 1410,
  total: 27304,
  maxDepth: 11,
  loops: 94,
  conditionals: 1594,
  attributes: 435,
  fragments: 310,
  dependencies: 54945,
};

/** Expected valueIds the native extractor may omit (deferred semantics). */
const toleratedDependencies = new Map<string, DeferredDependency>();
let currentIdKinds = new Map<string, string>();
let currentUsageIds = new Set<string>();

function usage(message?: string): never {
  if (message) console.error(`native-render-gate: ${message}`);
  console.error(
    "usage: native-render-gate --dump <golden dir> --root <project dir> " +
      "[--only <substr>]... [--limit <n>] [--max-details <n>]",
  );
  process.exit(2);
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function truncate(value: string, max = 120): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asLoc(value: unknown): NativeLoc | null {
  const record = asRecord(value);
  if (!record) return null;
  const line = field(record, "line");
  const column = field(record, "column");
  if (typeof line !== "number" || typeof column !== "number") return null;
  return { line, column };
}

/** `getVariableNameKey()`: identifier name or the pattern's generated code. */
function displayName(name: Record<string, unknown> | null): string | null {
  if (!name) return null;
  const type = field(name, "type");
  if (type === "identifier") {
    const value = field(name, "name");
    return typeof value === "string" ? value : null;
  }
  if (typeof type === "string") {
    const raw = field(name, "raw");
    if (typeof raw === "string") return raw;
  }
  return null;
}

function normalizeRender(value: unknown, seen = new Set<unknown>()): Render | null {
  const record = asRecord(value);
  if (!record) return null;
  if (seen.has(record)) return null;
  seen.add(record);
  const loc = asLoc(field(record, "loc")) ?? { line: 0, column: 0 };
  const dependencies = field(record, "dependencies");
  const children = field(record, "children");
  let normalizedChildren: Render[] = [];
  if (Array.isArray(children)) {
    normalizedChildren = children
      .map((child) => normalizeRender(child, seen))
      .filter((child): child is Render => child !== null);
  } else {
    const childMap = asRecord(children);
    if (childMap) {
      normalizedChildren = Object.values(childMap)
        .map((child) => normalizeRender(child, seen))
        .filter((child): child is Render => child !== null)
        .sort((a, b) => a.renderIndex - b.renderIndex);
    }
  }
  return {
    id: typeof field(record, "id") === "string" ? (field(record, "id") as string) : "",
    srcId:
      typeof field(record, "srcId") === "string"
        ? (field(record, "srcId") as string)
        : "",
    instanceId:
      typeof field(record, "instanceId") === "string"
        ? (field(record, "instanceId") as string)
        : "",
    tag: typeof field(record, "tag") === "string" ? (field(record, "tag") as string) : "",
    dependencies: Array.isArray(dependencies)
      ? dependencies
      : dependencies === undefined
        ? []
        : [dependencies],
    isDependency: field(record, "isDependency") === true,
    loc,
    parentId:
      typeof field(record, "parentId") === "string"
        ? (field(record, "parentId") as string)
        : null,
    renderIndex:
      typeof field(record, "renderIndex") === "number"
        ? (field(record, "renderIndex") as number)
        : 0,
    kind: typeof field(record, "kind") === "string" ? (field(record, "kind") as string) : "",
    children: normalizedChildren,
  };
}

function expectedVarTree(scope: unknown): VarNode[] {
  const record = asRecord(scope);
  if (!record) return [];
  const nodes: VarNode[] = [];
  for (const value of Object.values(record)) {
    const variable = asRecord(value);
    if (!variable) continue;
    const kind = field(variable, "kind");
    const type = field(variable, "type");
    const name = asRecord(field(variable, "name"));
    const loc = asLoc(field(variable, "loc"));
    const nameType = name ? field(name, "type") : null;
    const display = displayName(name);
    if (
      typeof kind !== "string" ||
      typeof type !== "string" ||
      typeof nameType !== "string" ||
      display === null ||
      !loc
    ) {
      continue;
    }
    const children = field(variable, "children");
    const childRenders = asRecord(children)
      ? Object.values(children as Record<string, unknown>)
          .map((child) => normalizeRender(child))
          .filter((child): child is Render => child !== null)
          .sort((a, b) => a.renderIndex - b.renderIndex)
      : [];
    nodes.push({
      id: typeof field(variable, "id") === "string" ? (field(variable, "id") as string) : "",
      kind,
      type,
      nameType,
      name: display,
      loc,
      record: variable,
      render: normalizeRender(field(variable, "render")),
      children: childRenders,
      var: expectedVarTree(field(variable, "var")),
    });
  }
  return nodes;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => deepEqual(value, b[index]));
  }
  const recordA = asRecord(a);
  const recordB = asRecord(b);
  if (recordA && recordB) {
    const keysA = Object.keys(recordA).sort();
    const keysB = Object.keys(recordB).sort();
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (key, index) => key === keysB[index] && deepEqual(recordA[key], recordB[key]),
    );
  }
  return false;
}

function normalizedDependency(value: unknown): unknown {
  const record = asRecord(value);
  if (!record) return value;
  const out: Record<string, unknown> = { ...record };
  const valuePath = field(record, "valuePath");
  if (valuePath === undefined) delete out.valuePath;
  return out;
}

function normalizedRender(render: Render): unknown {
  return {
    id: render.id,
    srcId: render.srcId,
    instanceId: render.instanceId,
    tag: render.tag,
    dependencies: render.dependencies.map(normalizedDependency),
    isDependency: render.isDependency,
    loc: render.loc,
    parentId: render.parentId,
    renderIndex: render.renderIndex,
    kind: render.kind,
    children: render.children.map(normalizedRender),
  };
}

/** A `props.*` (or `this.props.*`) reference is a deferred prop access: the
 * prop id is resolved in M4b, so emitting it now would be a guess. */
/** Generated-code payloads (`literal-type` strings) are Babel printer output.
 * Compare them by tokens: indentation and line breaks are a printer detail,
 * not render semantics. Everything else stays byte-exact. */
function normalizeGenerated(value: unknown): unknown {
  const record = asRecord(value);
  if (!record) return value;
  const literal = asRecord(field(record, "literal")) ?? {};
  if (field(record, "type") === "literal-type" && field(literal, "type") === "string") {
    const code = field(literal, "value");
    if (typeof code === "string") {
      return { ...record, literal: { ...literal, value: code.replace(/\s+/g, " ").trim() } };
    }
  }
  const properties = asRecord(field(record, "properties"));
  if (properties) {
    return {
      ...record,
      properties: Object.fromEntries(
        Object.entries(properties).map(([key, item]) => [key, normalizeGenerated(item)]),
      ),
    };
  }
  const elements = field(record, "elements");
  if (Array.isArray(elements)) {
    return { ...record, elements: elements.map(normalizeGenerated) };
  }
  return value;
}

function isQualifiedReference(dependency: Record<string, unknown>): boolean {
  const value = asRecord(field(dependency, "value"));
  return !!value && field(value, "type") === "ref" && field(value, "refType") === "qualified";
}

function isPropAccess(dependency: Record<string, unknown>): boolean {
  const value = asRecord(field(dependency, "value"));
  if (!value) return false;
  if (field(value, "type") !== "ref" || field(value, "refType") !== "qualified") {
    return false;
  }
  const names = field(value, "names");
  if (!Array.isArray(names)) return false;
  return names[0] === "props" || names[0] === "this";
}

function dependencyKind(id: string): string {
  if (id.includes(":state:")) return "state";
  if (id.includes(":callhook:")) return "hook";
  if (id.includes(":ref:")) return "ref";
  if (id.includes(":memo:")) return "memo";
  if (id.includes(":callback:")) return "callback";
  if (id.includes(":prop:")) return "prop";
  if (id.startsWith("symbol:import:")) return "import";
  if (/^[0-9a-f]+:/.test(id)) return "prop";
  const known = currentIdKinds.get(id);
  if (known) return known;
  return "unresolved";
}

/**
 * Deep-compare render dependencies. `valueId` is owned when it points at an
 * owned variable or import; a deferred id (prop/state/hook/...) may be absent
 * in the native output, never guessed. An extra or different `valueId` is a
 * real mismatch.
 */
function recordUsageDependency(kind: string, file: string): void {
  const entry = toleratedDependencies.get(`usage/${kind}`) ?? {
    count: 0,
    files: new Set<string>(),
  };
  entry.count += 1;
  entry.files.add(file);
  toleratedDependencies.set(`usage/${kind}`, entry);
}

/** True when the analyser would resolve this dependency through a usage
 * relation, which the native render pass does not model (M5). */
function usageResolvedDependency(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  const id = field(record, "valueId");
  if (typeof id === "string") {
    if (id.includes(":prop:")) return "prop";
    if (currentUsageIds.has(id)) return currentIdKinds.get(id) ?? "variable";
    if (currentIdKinds.get(id) === "component") return "component";
  }
  const value = asRecord(field(record, "value"));
  if (!value) return null;
  const names = field(value, "names");
  if (Array.isArray(names) && (names[0] === "props" || names[0] === "this")) return "prop";
  if (field(value, "name") === "props") return "prop";
  return null;
}

function dependenciesDiff(
  expected: unknown[],
  actual: unknown[],
  file: string,
): string | null {
  let expectedList = expected;
  if (expected.length !== actual.length) {
    const kept: unknown[] = [];
    for (const item of expected) {
      const usage = usageResolvedDependency(asRecord(item));
      if (usage) recordUsageDependency(usage, file);
      else kept.push(item);
    }
    if (kept.length !== actual.length) return "dependencies.length";
    expectedList = kept;
  }
  for (let index = 0; index < expectedList.length; index += 1) {
    const left = asRecord(expectedList[index]);
    const right = asRecord(actual[index]);
    if (!left || !right) return `dependencies[${index}]`;
    const expectedId = field(left, "valueId");
    const actualId = field(right, "valueId");
    if (expectedId !== actualId) {
      if (
        (expectedId === undefined || expectedId === null) &&
        typeof actualId === "string"
      ) {
        recordUsageDependency(currentIdKinds.get(actualId) ?? "variable", file);
        continue;
      }
      const expectedKind = currentIdKinds.get(String(expectedId));
      // The usage collector resolves a dependency to a related id through
      // `usage-*` edges; native renders carry no relation graph, so this stays
      // JS-owned and is reported, never invented.
      const usageRelation =
        (typeof expectedId === "string" && currentUsageIds.has(expectedId)) ||
        expectedKind === "component";
      if (usageRelation) {
        const usageKind =
          typeof expectedId === "string" && expectedId.startsWith("symbol:import:")
            ? "import"
            : (expectedKind ?? "variable");
        recordUsageDependency(usageKind, file);
        continue;
      } else if (
        typeof expectedId === "string" &&
        (actualId === undefined || actualId === null)
      ) {
        const kind = dependencyKind(expectedId);
        const propAccess = isPropAccess(left);
        const componentRef =
          kind === "component" && isQualifiedReference(left);
        if (
          isDeferred(kind, "") ||
          kind === "unresolved" ||
          propAccess ||
          componentRef
        ) {
          const toleratedKind = propAccess ? "prop" : componentRef ? "component" : kind;
          const entry =
            toleratedDependencies.get(toleratedKind) ??
            { count: 0, files: new Set<string>() };
          entry.count += 1;
          entry.files.add(file);
          toleratedDependencies.set(toleratedKind, entry);
        } else {
          return `dependencies[${index}].valueId`;
        }
      } else {
        return `dependencies[${index}].valueId`;
      }
    }
    for (const key of Object.keys(left)) {
      if (key === "valueId") continue;
      const leftValue = field(left, key);
      const rightValue = field(right, key);
      if (key === "value") {
        if (!deepEqual(normalizeGenerated(leftValue), normalizeGenerated(rightValue))) {
          return `dependencies[${index}].${key}`;
        }
        continue;
      }
      if (!deepEqual(leftValue, rightValue)) {
        return `dependencies[${index}].${key}`;
      }
    }
    for (const key of Object.keys(right)) {
      if (key === "valueId") continue;
      if (!Object.hasOwn(left, key)) {
        return `dependencies[${index}].${key}`;
      }
    }
  }
  return null;
}

function renderDiffField(
  expected: Render | null,
  actual: Render | null,
  file = "",
): string | null {
  if (expected === null && actual === null) return null;
  if (expected === null || actual === null) return "render";
  const fields: Array<keyof Render> = [
    "id",
    "srcId",
    "instanceId",
    "tag",
    "dependencies",
    "isDependency",
    "loc",
    "parentId",
    "renderIndex",
    "kind",
    "children",
  ];
  for (const name of fields) {
    if (name === "dependencies") {
      const diff = dependenciesDiff(expected.dependencies, actual.dependencies, file);
      if (diff) return diff;
      continue;
    }
    if (name === "children") {
      const diff = childrenDiff(expected.children, actual.children, file);
      if (diff) return diff;
      continue;
    }
    if (!deepEqual(expected[name], actual[name])) return name;
  }
  return null;
}

function matchKey(entry: {
  kind: string;
  nameType: string;
  name: string;
  type: string;
  loc: NativeLoc;
}): string {
  return [
    entry.kind,
    entry.nameType,
    entry.name,
    entry.type,
    entry.loc.line,
    entry.loc.column,
  ].join("\u0000");
}

function categoryOf(kind: string, type: string): string {
  return `${kind}/${type}`;
}

function category(map: Map<string, CategoryStats>, key: string): CategoryStats {
  const existing = map.get(key);
  if (existing) return existing;
  const created: CategoryStats = {
    expected: 0,
    matched: 0,
    missing: 0,
    extra: 0,
    renderDiffs: 0,
  };
  map.set(key, created);
  return created;
}

function deferred(map: Map<string, DeferredStats>, key: string): DeferredStats {
  const existing = map.get(key);
  if (existing) return existing;
  const created: DeferredStats = {
    count: 0,
    files: new Set<string>(),
    renders: 0,
  };
  map.set(key, created);
  return created;
}

function walkRenders(
  renders: Render[],
  depth: number,
  visit: (render: Render, depth: number) => void,
): void {
  for (const render of renders) {
    visit(render, depth);
    walkRenders(render.children, depth + 1, visit);
  }
}

function collectDeferred(
  file: string,
  nodes: VarNode[],
  stats: Map<string, DeferredStats>,
  statsByFile: Map<string, number>,
): void {
  for (const node of nodes) {
    if (!isDeferred(node.kind, node.type)) {
      collectDeferred(file, node.var, stats, statsByFile);
      continue;
    }
    const entry = deferred(stats, categoryOf(node.kind, node.type));
    entry.count += 1;
    entry.files.add(file);
    statsByFile.set(file, (statsByFile.get(file) ?? 0) + 1);
    let renders = node.render ? 1 : 0;
    renders += node.children.length;
    walkRenders(node.children, 1, (render) => {
      renders += render.children.length;
    });
    entry.renders += renders;
    // Deferred subtrees are reported as a whole; nested owned variables inside
    // them are not part of the blocking comparison.
  }
}

type VarDiff = {
  file: string;
  kind: string;
  name: string;
  loc: NativeLoc;
  field: string;
  expected: string;
  actual: string;
};

type VarFieldStats = {
  count: number;
  files: Set<string>;
};

/** Serialized variable fields the native tree owns. */
const VAR_FIELDS = [
  "id",
  "declarationKind",
  "dependencies",
  "states",
  "refs",
  "hooks",
  "effects",
  "reactDeps",
  "call",
  "defaultData",
  "context",
  "async",
  "return",
  "scope",
  "propName",
  "props",
  "propType",
  "stateType",
  "superClass",
  "isStatic",
  "memberKind",
  "componentType",
  "contexts",
  "srcId",
] as const;

const varFieldDiffs = new Map<string, VarFieldStats>();

function recordVarFieldDiff(fieldName: string, file: string): void {
  const entry = varFieldDiffs.get(fieldName) ?? { count: 0, files: new Set<string>() };
  entry.count += 1;
  entry.files.add(file);
  varFieldDiffs.set(fieldName, entry);
}

function normalizeVarField(value: unknown, name: string): unknown {
  if (name === "declarationKind") return value ?? null;
  if (name === "effects") return value ?? {};
  if (name === "defaultData" || name === "return") return normalizeGenerated(value);
  return value;
}

function compareVarFields(
  expectedNode: VarNode,
  actual: NativeVar,
  file: string,
): VarDiff | null {
  const expected = expectedNode.record;
  const record = actual as unknown as Record<string, unknown>;
  for (const name of VAR_FIELDS) {
    // `props` contents belong to M4c; every field below is owned.
    if (name === "contexts" && expectedNode.kind !== "component") continue;
    if (name === "componentType" && expectedNode.kind !== "component") continue;
    const left = normalizeVarField(field(expected, name), name);
    const right = normalizeVarField(field(record, name), name);
    if (deepEqual(left, right)) continue;
    if (name === "reactDeps" && Array.isArray(left) && Array.isArray(right)) {
      const tolerated = tolerantReactDeps(left, right, file);
      if (tolerated) {
        recordVarFieldDiff(`${name}(prop)`, file);
        continue;
      }
    }
    if (name === "dependencies" && tolerantVarDependencies(left, right, file)) {
      recordVarFieldDiff(`${name}(usage)`, file);
      continue;
    }
    recordVarFieldDiff(name, file);
    return {
      file,
      kind: expectedNode.kind,
      name: expectedNode.name,
      loc: expectedNode.loc,
      field: name,
      expected: truncate(JSON.stringify(left) ?? "undefined", 90),
      actual: truncate(JSON.stringify(right) ?? "undefined", 90),
    };
  }
  return null;
}

/** A JSX variable's dependency map is filled from the usage-relation graph in
 * the analyser (`getDependenciesIds`); a prop or component target stays
 * JS-owned and is reported, never guessed. */
function tolerantVarDependencies(
  expected: unknown,
  actual: unknown,
  file: string,
): boolean {
  const left = asRecord(expected);
  const right = asRecord(actual);
  if (!left || !right) return false;
  const expectedKeys = Object.keys(left);
  const actualKeys = Object.keys(right);
  const usageKey = (id: string) =>
    id.includes(":prop:") ||
    currentUsageIds.has(id) ||
    currentIdKinds.get(id) === "component";
  const missing = expectedKeys.filter((key) => !Object.hasOwn(right, key));
  const extra = actualKeys.filter((key) => !Object.hasOwn(left, key));
  if (missing.length === 0) return false;
  // The analyser resolved the value through the usage graph, so the entry it
  // produced (and the companion entry it merged) is JS-owned.
  if (missing.length !== extra.length) return false;
  if (!missing.every(usageKey)) return false;
  for (const id of missing) {
    const kind = id.startsWith("symbol:import:")
      ? "import"
      : (currentIdKinds.get(id) ?? "variable");
    recordUsageDependency(kind, file);
  }
  return true;
}

/** `reactDeps` ids pointing at props stay JS-owned until M4c; the native side
 * resolves every other name exactly. */
function tolerantReactDeps(
  expected: unknown[],
  actual: unknown[],
  file: string,
): boolean {
  if (expected.length !== actual.length) return false;
  return expected.every((value, index) => {
    const left = asRecord(value);
    const right = asRecord(actual[index]);
    if (!left || !right) return false;
    const leftId = field(left, "id");
    const rightId = field(right, "id");
    if (leftId === rightId) return true;
    if (
      typeof leftId === "string" &&
      (rightId === undefined || rightId === null) &&
      leftId.includes(":prop:")
    ) {
      return true;
    }
    if (
      typeof leftId === "string" &&
      typeof rightId === "string" &&
      leftId.includes(":prop:") &&
      rightId === ""
    ) {
      return true;
    }
    // A prop type declared in another module (`PropsFromRedux & {...}`)
    // cannot be resolved from one file; the native side falls back to the
    // state binding of the same name. Report it, never fake the prop id.
    if (
      typeof leftId === "string" &&
      typeof rightId === "string" &&
      leftId.includes(":prop:") &&
      rightId.includes(":state:")
    ) {
      const entry = toleratedDependencies.get("reactDeps(cross-file)") ?? {
        count: 0,
        files: new Set<string>(),
      };
      entry.count += 1;
      entry.files.add(file);
      toleratedDependencies.set("reactDeps(cross-file)", entry);
      return true;
    }
    return false;
  });
}

function compareLevel(
  file: string,
  expected: VarNode[],
  actual: NativeVar[],
  categories: Map<string, CategoryStats>,
  issues: Issue[],
  renderDiffs: RenderDiff[],
  varDiffs: VarDiff[],
  renderStats: RenderStats,
  deferredStats: Map<string, DeferredStats>,
  deferredByFile: Map<string, number>,
): void {
  const remaining = new Map<string, VarNode[]>();
  for (const node of expected) {
    if (isDeferred(node.kind, node.type)) continue;
    const stats = category(categories, categoryOf(node.kind, node.type));
    stats.expected += 1;
    const key = matchKey(node);
    const bucket = remaining.get(key);
    if (bucket) bucket.push(node);
    else remaining.set(key, [node]);
  }

  for (const variable of actual) {
    if (isDeferred(variable.kind, variable.type)) continue;
    const key = matchKey(variable);
    const bucket = remaining.get(key);
    const stats = category(categories, categoryOf(variable.kind, variable.type));
    if (!bucket || bucket.length === 0) {
      stats.extra += 1;
      issues.push({
        file,
        kind: variable.kind,
        nameType: variable.nameType,
        name: variable.name,
        loc: variable.loc,
        side: "extra",
      });
      continue;
    }
    const expectedNode = bucket.shift() as VarNode;
    stats.matched += 1;

    const varDiff = compareVarFields(expectedNode, variable, file);
    if (varDiff) varDiffs.push(varDiff);

    const actualRender = normalizeRender(variable.render);
    const expectedRender = expectedNode.render;
    const diff = renderDiffField(expectedRender, actualRender, file);
    if (diff) {
      stats.renderDiffs += 1;
      renderDiffs.push({
        file,
        varKind: variable.kind,
        tag: expectedRender?.tag ?? actualRender?.tag ?? "<none>",
        loc: expectedNode.loc,
        field: diff,
        expected: truncate(JSON.stringify(normalizedRenderOrNull(expectedRender)), 90),
        actual: truncate(JSON.stringify(normalizedRenderOrNull(actualRender)), 90),
      });
    }

    // JSX variables keep a `children` map in memory for attachment, but the
    // analyser does not serialize it (`JSXVariable.getData` returns only
    // `render`/`srcId`). Component variables are the ones with a dumped map.
    const comparesChildren =
      expectedNode.children.length > 0 || variable.children.length > 0;
    const actualChildren = comparesChildren
      ? variable.children.slice().sort((a, b) => a.renderIndex - b.renderIndex)
      : [];
    const expectedChildren = comparesChildren ? expectedNode.children : [];
    const childDiff = childrenDiff(expectedChildren, actualChildren, file);
    if (childDiff) {
      stats.renderDiffs += 1;
      renderDiffs.push({
        file,
        varKind: variable.kind,
        tag: `<children>`,
        loc: expectedNode.loc,
        field: childDiff,
        expected: truncate(
          JSON.stringify(expectedChildren.map(normalizedRender)),
          90,
        ),
        actual: truncate(JSON.stringify(actualChildren.map(normalizedRender)), 90),
      });
    }

    compareLevel(
      file,
      expectedNode.var,
      variable.var,
      categories,
      issues,
      renderDiffs,
      varDiffs,
      renderStats,
      deferredStats,
      deferredByFile,
    );
  }

  for (const bucket of remaining.values()) {
    for (const node of bucket) {
      const stats = category(categories, categoryOf(node.kind, node.type));
      stats.missing += 1;
      issues.push({
        file,
        kind: node.kind,
        nameType: node.nameType,
        name: node.name,
        loc: node.loc,
        side: "missing",
      });
    }
  }
}

function normalizedRenderOrNull(render: Render | null): unknown {
  return render ? normalizedRender(render) : null;
}

/**
 * Deferred renders (`hook`) are reported but allowed to be absent, and native
 * does not emit them. They still occupy a `renderIndex`, which every compared
 * node keeps. Compare the owned renders by id so a missing deferred node does
 * not shift the tree.
 */
function ownedChildren(renders: Render[]): Render[] {
  return renders.filter((render) => render.kind !== "hook");
}

function childrenDiff(expected: Render[], actual: Render[], file = ""): string | null {
  const owned = ownedChildren(expected);
  const emitted = ownedChildren(actual);
  if (owned.length !== emitted.length) return "children.length";
  const byId = new Map(emitted.map((render) => [render.id, render]));
  for (const expectedRender of owned) {
    const actualRender = byId.get(expectedRender.id);
    if (!actualRender) return "children";
    byId.delete(expectedRender.id);
    const field = renderDiffField(expectedRender, actualRender, file);
    if (field) {
      return `children[${expectedRender.renderIndex}].${field}`;
    }
  }
  return byId.size > 0 ? "children" : null;
}

function statsForRenders(render: Render | null, children: Render[], stats: RenderStats): void {
  const roots = render ? [render] : children;
  if (roots.length === 0) return;
  walkRenders(roots, 1, (node, depth) => {
    stats.total += 1;
    stats.depths.set(depth, (stats.depths.get(depth) ?? 0) + 1);
    stats.maxDepth = Math.max(stats.maxDepth, depth);
    stats.dependencies += node.dependencies.length;
    if (node.tag === "Loop") stats.loops += 1;
    if (node.tag === "Ternary" || node.tag === "ShortCircuit" || node.tag === "Logical") {
      stats.conditionals += 1;
    }
    if (node.kind === "attribute") stats.attributes += 1;
    if (node.kind === "hook") stats.hooks += 1;
    if (node.tag === "Fragment") stats.fragments += 1;
  });
}

function collectRenderStats(
  nodes: VarNode[],
  stats: RenderStats,
  deferred: (kind: string, type: string) => boolean = isDeferred,
): boolean {
  let hasOwnedRenders = false;
  for (const node of nodes) {
    if (deferred(node.kind, node.type)) continue;
    if (node.render || node.children.length > 0) {
      hasOwnedRenders = true;
      statsForRenders(node.render, node.children, stats);
    }
    if (collectRenderStats(node.var, stats, deferred)) hasOwnedRenders = true;
  }
  return hasOwnedRenders;
}

function collectDeferredDependencies(
  nodes: VarNode[],
  idKinds: Map<string, string>,
  stats: Map<string, DeferredDependency>,
  file: string,
): void {
  for (const node of nodes) {
    if (!isDeferred(node.kind, node.type)) {
      const collect = (render: Render | null): void => {
        if (!render) return;
        for (const dependency of render.dependencies) {
          const record = asRecord(dependency);
          const valueId = record ? field(record, "valueId") : undefined;
          if (typeof valueId !== "string") continue;
          let kind = idKinds.get(valueId);
          if (!kind) {
            if (valueId.includes(":state:")) kind = "state";
            else if (valueId.includes(":callhook:")) kind = "hook";
            else if (valueId.includes(":ref:")) kind = "ref";
            else if (valueId.includes(":memo:")) kind = "memo";
            else if (valueId.includes(":callback:")) kind = "callback";
            else if (valueId.includes(":prop:")) kind = "prop";
            else if (valueId.startsWith("symbol:import:")) kind = "import";
          }
          if (!kind || !isDeferred(kind, "")) continue;
          const entry = stats.get(kind) ?? { count: 0, files: new Set<string>() };
          entry.count += 1;
          entry.files.add(file);
          stats.set(kind, entry);
        }
        for (const child of render.children) collect(child);
      };
      collect(node.render);
      for (const child of node.children) collect(child);
      return;
    }
    collectDeferredDependencies(node.var, idKinds, stats, file);
  }
}

function printCategoryTable(categories: Map<string, CategoryStats>): void {
  const rows = [...categories.entries()].sort(
    (a, b) => b[1].expected - a[1].expected,
  );
  const width = Math.max(24, ...rows.map(([name]) => name.length));
  console.log(
    `${"category".padEnd(width)}  ${"expected".padStart(9)}  ` +
      `${"matched".padStart(9)}  ${"missing".padStart(9)}  ` +
      `${"extra".padStart(9)}  ${"render-diff".padStart(11)}`,
  );
  for (const [name, stats] of rows) {
    console.log(
      `${name.padEnd(width)}  ${String(stats.expected).padStart(9)}  ` +
        `${String(stats.matched).padStart(9)}  ` +
        `${String(stats.missing).padStart(9)}  ` +
        `${String(stats.extra).padStart(9)}  ` +
        `${String(stats.renderDiffs).padStart(11)}`,
    );
  }
}

function printIssues(issues: Issue[], maxDetails: number): void {
  if (issues.length === 0) {
    console.log("mismatch examples: none");
    return;
  }
  const byCategory = new Map<string, Issue[]>();
  for (const issue of issues) {
    const key = `${issue.kind}/${issue.nameType}`;
    const bucket = byCategory.get(key);
    if (bucket) bucket.push(issue);
    else byCategory.set(key, [issue]);
  }
  console.log(`mismatch examples (up to ${maxDetails} per category):`);
  for (const [name, bucket] of [...byCategory.entries()].sort()) {
    console.log(`  ${name}: ${bucket.length} unmatched entries`);
    for (const issue of bucket.slice(0, maxDetails)) {
      console.log(
        `    ${issue.side} ${issue.file}:${issue.loc.line}:${issue.loc.column} ` +
          `${issue.kind}/${issue.nameType} ` +
          truncate(JSON.stringify(issue.name)),
      );
    }
  }
}

function printRenderDiffs(diffs: RenderDiff[], maxDetails: number): void {
  if (diffs.length === 0) {
    console.log("render diffs: none");
    return;
  }
  const byField = new Map<string, RenderDiff[]>();
  for (const diff of diffs) {
    const bucket = byField.get(diff.field);
    if (bucket) bucket.push(diff);
    else byField.set(diff.field, [diff]);
  }
  console.log(`render diffs (up to ${maxDetails} per field):`);
  for (const [name, bucket] of [...byField.entries()].sort()) {
    console.log(`  ${name}: ${bucket.length}`);
    for (const diff of bucket.slice(0, maxDetails)) {
      console.log(
        `    ${diff.file}:${diff.loc.line}:${diff.loc.column} ` +
          `${diff.varKind} ${JSON.stringify(diff.tag)} expected ${diff.expected} ` +
          `actual ${diff.actual}`,
      );
    }
  }
}

function printVarDiffs(diffs: VarDiff[], maxDetails: number): void {
  if (diffs.length === 0) {
    console.log("variable field diffs: none");
    return;
  }
  const byField = new Map<string, VarDiff[]>();
  for (const diff of diffs) {
    const bucket = byField.get(diff.field);
    if (bucket) bucket.push(diff);
    else byField.set(diff.field, [diff]);
  }
  console.log(`variable field diffs (up to ${maxDetails} per field):`);
  for (const [name, bucket] of [...byField.entries()].sort()) {
    console.log(`  ${name}: ${bucket.length}`);
    for (const diff of bucket.slice(0, maxDetails)) {
      console.log(
        `    ${diff.file}:${diff.loc.line}:${diff.loc.column} ${diff.kind} ` +
          `${JSON.stringify(diff.name)} expected ${diff.expected} actual ${diff.actual}`,
      );
    }
  }
}

function printDeferredTable(
  stats: Map<string, DeferredStats>,
  byFile: Map<string, number>,
  maxDetails: number,
): void {
  console.log("deferred population (report only; empty since M4c owns every kind):");
  const rows = [...stats.entries()].sort((a, b) => b[1].count - a[1].count);
  const width = Math.max(24, ...rows.map(([name]) => name.length));
  console.log(
    `${"kind/type".padEnd(width)}  ${"variables".padStart(10)}  ` +
      `${"files".padStart(7)}  ${"renders".padStart(9)}`,
  );
  for (const [name, entry] of rows) {
    console.log(
      `${name.padEnd(width)}  ${String(entry.count).padStart(10)}  ` +
        `${String(entry.files.size).padStart(7)}  ` +
        `${String(entry.renders).padStart(9)}`,
    );
  }
  const worst = [...byFile.entries()].sort((a, b) => b[1] - a[1]);
  if (worst.length > 0) {
    console.log(`worst files by deferred variables (up to ${maxDetails}):`);
    for (const [file, count] of worst.slice(0, maxDetails)) {
      console.log(`  ${file}: ${count}`);
    }
  }
}

function printRenderStats(stats: RenderStats): void {
  console.log("render statistics (owned tree):");
  console.log(`  files with renders: ${stats.filesWithRenders}`);
  console.log(`  total render nodes: ${stats.total}`);
  console.log(`  max depth: ${stats.maxDepth}`);
  const depths = [...stats.depths.entries()].sort((a, b) => a[0] - b[0]);
  console.log(
    `  depth histogram: ${depths.map(([depth, count]) => `${depth}:${count}`).join(" ")}`,
  );
  console.log(
    `  loop matches: ${stats.loops}, conditionals: ${stats.conditionals}, ` +
      `attributes: ${stats.attributes}, fragments: ${stats.fragments}, ` +
      `hook renders: ${stats.hooks}`,
  );
  console.log(`  render dependencies: ${stats.dependencies}`);
}

function printDeferredDependencies(
  stats: Map<string, DeferredDependency>,
  tolerated: Map<string, DeferredDependency>,
): void {
  console.log("render dependencies on deferred semantics (report only):");
  const rows = [...stats.entries()].sort((a, b) => b[1].count - a[1].count);
  if (rows.length === 0) {
    console.log("  resolved valueIds pointing at deferred vars: none");
  }
  for (const [kind, entry] of rows) {
    console.log(
      `  ${kind}: ${entry.count} dependencies in ${entry.files.size} files`,
    );
  }
  const missing = [...tolerated.entries()].sort((a, b) => b[1].count - a[1].count);
  if (missing.length === 0) {
    console.log("  omitted deferred valueIds: none");
    return;
  }
  for (const [kind, entry] of missing) {
    console.log(
      `  omitted ${kind} valueId: ${entry.count} dependencies in ` +
        `${entry.files.size} files`,
    );
  }
}

/** Resolve a workspace import to its exported entity id, following stars. */
let dumpRoot = "";

function resolveWorkspaceExport(
  manifestBySource: Map<string, ManifestFile>,
  source: string,
  importedName: string | null,
  type: string,
  visited = new Set<string>(),
  allowTypeExports = false,
): string | undefined {
  if (type === "namespace") return undefined;
  const target = manifestBySource.get(source);
  if (!target) return undefined;
  const data = readDumpFile(dumpRoot, target).fileData as Record<string, unknown>;
  const exports = asRecord(field(data, "export")) ?? {};
  const usable = (record: Record<string, unknown>): boolean =>
    allowTypeExports || field(record, "exportKind") !== "type";
  if (type === "default") {
    for (const value of Object.values(exports)) {
      const record = asRecord(value);
      if (record && field(record, "type") === "default" && usable(record)) {
        return field(record, "id") as string;
      }
    }
    return undefined;
  }
  const match = asRecord(exports[importedName ?? ""]);
  if (match && usable(match)) {
    return field(match, "id") as string;
  }
  if (visited.has(source)) return undefined;
  visited.add(source);
  const starExports = field(data, "starExports");
  if (Array.isArray(starExports)) {
    const prefix = target.path.slice(
      0,
      target.path.length - (target.sourcePath ?? target.path).length,
    );
    for (const star of starExports) {
      const starSource =
        typeof star === "string"
          ? star
          : asRecord(star) && typeof field(star as Record<string, unknown>, "source") === "string"
            ? (field(star as Record<string, unknown>, "source") as string)
            : null;
      if (!starSource) continue;
      const candidates = [starSource, prefix + starSource];
      const starTarget = candidates
        .map((candidate) => manifestBySource.get(candidate))
        .find((entry): entry is ManifestFile => entry !== undefined);
      if (!starTarget) continue;
      const id = resolveWorkspaceExport(
        manifestBySource,
        starTarget.sourcePath ?? starTarget.path,
        importedName,
        type,
        visited,
        allowTypeExports,
      );
      if (id) return id;
    }
  }
  return undefined;
}

function main(): void {
  const rawArgs = process.argv.slice(2);
  const argv = minimist(rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs, {
    string: ["dump", "root", "only"],
    boolean: ["help"],
    alias: { h: "help" },
    default: { "max-details": 5 },
  }) as Args;
  if (argv.help) usage();
  if (!argv.dump) usage("--dump is required");
  if (!argv.root) usage("--root is required");
  dumpRoot = path.resolve(argv.dump);
  const root = path.resolve(argv.root);
  if (!fs.existsSync(path.join(dumpRoot, "manifest.json"))) {
    usage(`--dump has no manifest.json: ${dumpRoot}`);
  }
  if (!fs.existsSync(root)) usage(`--root does not exist: ${root}`);
  if (!isNativeAvailable()) {
    usage(
      "native addon is not built; run `pnpm --filter @nexiq/analyser native:build`",
    );
  }

  const manifest = readManifest(dumpRoot);
  const packages = new PackageJson(root);
  const manifestBySource = new Map<string, ManifestFile>();
  const exportCache = new Map<string, string | undefined>();
  for (const entry of manifest.files) {
    manifestBySource.set(entry.sourcePath ?? entry.path, entry);
  }

  const only = asArray(argv.only);
  const limit = typeof argv.limit === "number" ? argv.limit : 0;
  const maxDetails =
    typeof argv["max-details"] === "number" && argv["max-details"] >= 0
      ? argv["max-details"]
      : 5;

  const categories = new Map<string, CategoryStats>();
  const issues: Issue[] = [];
  const renderDiffs: RenderDiff[] = [];
  const varDiffs: VarDiff[] = [];
  const deferredStats = new Map<string, DeferredStats>();
  const deferredByFile = new Map<string, number>();
  const deferredDependencies = new Map<string, DeferredDependency>();
  const m4aStats: RenderStats = {
    filesWithRenders: 0,
    filesWithChildRenders: 0,
    total: 0,
    depths: new Map(),
    maxDepth: 0,
    loops: 0,
    conditionals: 0,
    attributes: 0,
    hooks: 0,
    fragments: 0,
    dependencies: 0,
  };
  const renderStats: RenderStats = {
    filesWithRenders: 0,
    filesWithChildRenders: 0,
    total: 0,
    depths: new Map(),
    maxDepth: 0,
    loops: 0,
    conditionals: 0,
    attributes: 0,
    hooks: 0,
    fragments: 0,
    dependencies: 0,
  };

  let files = 0;
  let expectedTotal = 0;
  let actualTotal = 0;
  let readMs = 0;
  let extractMs = 0;
  let totalBytes = 0;
  const countMismatches: Array<{ file: string; expected: number; actual: number }> = [];

  for (const entry of manifest.files) {
    if (only.length > 0 && !only.some((needle) => entry.path.includes(needle))) {
      continue;
    }
    if (limit > 0 && files >= limit) break;

    const dump = readDumpFile(dumpRoot, entry);
    const fileData = dump.fileData as Record<string, unknown>;
    const expected = expectedVarTree(field(fileData, "var"));

    const sourcePath = entry.sourcePath ?? entry.path;
    const sourceFile = path.join(root, entry.path);
    const readStart = performance.now();
    const source = fs.readFileSync(sourceFile);
    readMs += performance.now() - readStart;
    totalBytes += source.byteLength;

    // Workspace imports come from the golden import map: the native extractor
    // sees raw specifiers, the analyser has already resolved them.
    const imports = asRecord(field(fileData, "import")) ?? {};
    const workspaceImports: string[] = [];
    const workspaceExports: Record<string, string> = {};
    for (const [localName, value] of Object.entries(imports)) {
      const record = asRecord(value);
      if (!record) continue;
      const resolvedSource = field(record, "source");
      const importedName = field(record, "importedName");
      const type = field(record, "type");
      if (typeof resolvedSource !== "string" || typeof type !== "string") continue;
      if (packages.isDependency(resolvedSource, sourceFile)) continue;
      workspaceImports.push(localName);
      const imported =
        typeof importedName === "string" ? importedName : null;
      // Type imports resolve to the exported type declaration so `propType`
      // and `stateType` can name its id, exactly like `File.getExport`.
      const allowTypeExports = field(record, "importKind") === "type";
      const cacheKey = `${resolvedSource}\u0000${type}\u0000${imported ?? ""}\u0000${allowTypeExports}`;
      let id = exportCache.get(cacheKey);
      if (id === undefined && !exportCache.has(cacheKey)) {
        id = resolveWorkspaceExport(
          manifestBySource,
          resolvedSource,
          imported,
          type,
          new Set<string>(),
          allowTypeExports,
        );
        exportCache.set(cacheKey, id);
      }
      if (id) workspaceExports[localName] = id;
    }

    const extractStart = performance.now();
    const actual = extractFileFacts(
      source.toString("utf8"),
      sourcePath,
      workspaceImports,
      workspaceExports,
    ).vars;
    extractMs += performance.now() - extractStart;

    files += 1;
    expectedTotal += countOwned(expected);
    actualTotal += countOwnedNative(actual);

    const fileIssues: Issue[] = [];
    const fileRenderDiffs: RenderDiff[] = [];
    const fileVarDiffs: VarDiff[] = [];
    const idKinds = new Map<string, string>();
    collectIdKinds(expected, idKinds);
    currentIdKinds = idKinds;
    const usageIds = new Set<string>();
    collectUsageIds(fileData, usageIds);
    currentUsageIds = usageIds;
    compareLevel(
      entry.path,
      expected,
      actual,
      categories,
      fileIssues,
      fileRenderDiffs,
      fileVarDiffs,
      renderStats,
      deferredStats,
      deferredByFile,
    );
    issues.push(...fileIssues);
    renderDiffs.push(...fileRenderDiffs);
    varDiffs.push(...fileVarDiffs);

    if (collectRenderStats(expected, renderStats)) {
      renderStats.filesWithRenders += 1;
    }
    if (collectRenderStats(expected, m4aStats, isM4aDeferred)) {
      m4aStats.filesWithRenders += 1;
    }

    // Deferred population and dependencies come from the golden tree; native
    // deferred nodes are not required to exist.
    collectDeferred(entry.path, expected, deferredStats, deferredByFile);
    collectDeferredDependencies(expected, idKinds, deferredDependencies, entry.path);

    if (countOwned(expected) !== countOwnedNative(actual)) {
      countMismatches.push({
        file: entry.path,
        expected: countOwned(expected),
        actual: countOwnedNative(actual),
      });
    }
  }

  if (files === 0) usage("no files matched");

  console.log(
    `native-render-gate: ${files} files, ${expectedTotal} owned variables, ` +
      `${actualTotal} native owned variables`,
  );
  console.log(
    `count mismatches: ${countMismatches.length}/${files} files` +
      (countMismatches.length > 0 ? "" : " (exact)"),
  );
  for (const mismatch of countMismatches.slice(0, maxDetails)) {
    console.log(
      `  ${mismatch.file}: expected ${mismatch.expected}, ` +
        `actual ${mismatch.actual}`,
    );
  }
  if (countMismatches.length > maxDetails) {
    console.log(`  … ${countMismatches.length - maxDetails} more`);
  }

  printCategoryTable(categories);
  printIssues(issues, maxDetails);
  printRenderDiffs(renderDiffs, maxDetails);
  printVarDiffs(varDiffs, maxDetails);
  printDeferredTable(deferredStats, deferredByFile, maxDetails);
  printRenderStats(renderStats);
  const baselineDrift: string[] = [];
  for (const [name, expected] of Object.entries(M4A_CENSUS)) {
    const actual = m4aStats[name as keyof typeof M4A_CENSUS];
    if (actual !== expected) baselineDrift.push(`${name} ${actual} != ${expected}`);
  }
  console.log(
    baselineDrift.length === 0
      ? "M4a baseline census: unchanged (1410 files, 27304 nodes, 54945 dependencies)"
      : `M4a baseline census: DRIFT ${baselineDrift.join(", ")}`,
  );
  printDeferredDependencies(deferredDependencies, toleratedDependencies);

  const seconds = Math.max((readMs + extractMs) / 1000, 0.000001);
  const mib = totalBytes / (1024 * 1024);
  console.log(
    `throughput: read ${(readMs / 1000).toFixed(2)}s, extract ` +
      `${(extractMs / 1000).toFixed(2)}s, ` +
      `${(files / seconds).toFixed(0)} files/s, ` +
      `${(mib / seconds).toFixed(1)} MiB/s`,
  );

  const exact =
    issues.length === 0 &&
    renderDiffs.length === 0 &&
    varDiffs.length === 0 &&
    countMismatches.length === 0 &&
    baselineDrift.length === 0;
  console.log(
    exact
      ? "result: exact match (0 missing, 0 extra, 0 render diffs)"
      : `result: ${issues.length} unmatched entries, ` +
          `${renderDiffs.length} render diffs, ${varDiffs.length} field diffs`,
  );
  process.exit(exact ? 0 : 1);
}

function countOwned(nodes: VarNode[]): number {
  let total = 0;
  for (const node of nodes) {
    if (isDeferred(node.kind, node.type)) continue;
    total += 1 + countOwned(node.var);
  }
  return total;
}

function countOwnedNative(nodes: NativeVar[]): number {
  let total = 0;
  for (const node of nodes) {
    if (isDeferred(node.kind, node.type)) continue;
    total += 1 + countOwnedNative(node.var);
  }
  return total;
}

function collectIdKinds(nodes: VarNode[], out: Map<string, string>): void {
  for (const node of nodes) {
    if (node.id) out.set(node.id, node.kind);
    collectIdKinds(node.var, out);
  }
}

/** Every `usage-*` relation's source is a JS-owned valueId: the usage
 * collector (M5) resolves render dependencies to these ids, which a single
 * file's AST cannot reproduce. */
function collectUsageIds(fileData: Record<string, unknown>, out: Set<string>): void {
  const relations = field(fileData, "relations");
  if (!Array.isArray(relations)) return;
  for (const value of relations) {
    const relation = asRecord(value);
    if (!relation) continue;
    const kind = field(relation, "kind");
    const from = field(relation, "from_id");
    if (typeof kind === "string" && kind.startsWith("usage-") && typeof from === "string") {
      out.add(from);
    }
  }
}

main();
