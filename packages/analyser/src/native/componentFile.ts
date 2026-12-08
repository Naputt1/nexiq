/**
 * Build the analyser's serialized file shape from native extraction facts.
 *
 * The native addon reproduces traversal; this module is the bridge that
 * reproduces `File.getData()` / `File.getBlockedVars()` exactly, including
 * deterministic ids, import/export records, block scopes, relations and the
 * full variable trees. The result is loaded through the real `File` class so
 * hashes and canonical field order come from the analyser itself.
 */
import { parse } from "@babel/parser";
import type { Expression } from "@babel/types";
import { File } from "../db/fileDB.ts";
import { generateFn } from "../utils/babel.ts";
import { getDeterministicId } from "../utils/hash.ts";
import { getVariableNameKey } from "../analyzer/pattern.ts";
import {
  extractFileFacts,
  isNativeAvailable,
  type FileFacts,
  type NativeRender,
  type NativeVar,
} from "../../scripts/native/index.ts";
import type {
  ComponentFile,
  ComponentFileBlockScope,
  ComponentFileExport,
  ComponentFileImport,
  ComponentFileVar,
  VariableLoc,
  VariableName,
} from "@nexiq/shared";

export type NativeFileInput = {
  source: string;
  filePath: string;
  hash: string;
  fingerPrint: string;
  packageId?: string | undefined;
  /** Same resolution the JS visitor uses for `import`/`export-from`. */
  resolveImport: (source: string) => string;
  /** `ComponentDB.resolveDynamicImportTarget`; skips non-project imports. */
  resolveDynamicImport?: ((source: string) => string | undefined) | undefined;
  /** Local import names whose source is another file in this workspace. */
  workspaceImports?: string[] | undefined;
  /** Local import name -> resolved export id in the workspace. */
  workspaceExports?: Record<string, string> | undefined;
  /** Facts from the workspace signature pass; skips a second native parse. */
  facts?: FileFacts | undefined;
};

export type { FileFacts } from "../../scripts/native/index.ts";

export type NativeFileOutput = {
  fileData: ComponentFile;
  blockedVars: Record<string, Record<string, ComponentFileVar>>;
};

/** `NEXIQ_NATIVE_ANALYSER=1` opts the native extraction path in. */
export function nativeAnalyserEnabled(): boolean {
  const value = process.env.NEXIQ_NATIVE_ANALYSER;
  return value === "1" || value === "true";
}

/**
 * Fail loudly when the flag is on but the addon is missing: silently falling
 * back to Babel would hide a broken deployment.
 */
export function assertNativeReady(): void {
  if (!isNativeAvailable()) {
    throw new Error(
      "NEXIQ_NATIVE_ANALYSER is enabled but the native analyser addon is not " +
        "built. Run `pnpm --filter @nexiq/analyser native:build` or set " +
        "NEXIQ_NATIVE_ADDON to an existing .node file.",
    );
  }
}

export function buildNativeFile(input: NativeFileInput): NativeFileOutput {
  const facts = extractFileFacts(
    input.source,
    input.filePath,
    input.workspaceImports,
    input.workspaceExports,
  );
  return buildFromFacts(facts, input);
}

export function buildFromFacts(
  facts: FileFacts,
  input: NativeFileInput,
): NativeFileOutput {
  const { filePath, resolveImport } = input;
  regenerateGeneratedLiterals(facts);
  const rootVars = varRecord(facts.vars, filePath);
  const variableIdByName = new Map<string, string>();
  for (const variable of Object.values(rootVars)) {
    variableIdByName.set(getVariableNameKey(variable.name), variable.id);
  }

  const tsTypes: Record<string, unknown> = {};
  const typeIdByName = new Map<string, string>();
  for (const type of facts.tsTypes) {
    const name = type.name.name;
    const typeId = getDeterministicId(filePath, name);
    const nameId = getDeterministicId(name);
    typeIdByName.set(name, typeId);
    tsTypes[typeId] = {
      ...type,
      name: { ...type.name, id: nameId },
      id: typeId,
    };
  }

  const imports: Record<string, ComponentFileImport> = {};
  for (const statement of facts.imports) {
    const source = resolveImport(statement.source);
    for (const specifier of statement.specifiers) {
      imports[specifier.localName] = {
        localName: specifier.localName,
        importedName: specifier.importedName ?? null,
        source,
        type: specifier.type,
        importKind: specifier.importKind,
      };
    }
  }

  const exports: Record<string, ComponentFileExport> = {};
  let defaultExport: string | null = null;
  for (const exported of facts.exports) {
    const id =
      variableIdByName.get(exported.name) ??
      typeIdByName.get(exported.name) ??
      getDeterministicId(filePath, exported.name);
    exports[exported.name] = {
      id,
      name: exported.name,
      type: exported.type,
      exportKind: exported.exportKind,
    };
    if (exported.type === "default") defaultExport = exported.name;
  }

  const starExports: string[] = [];
  for (const star of facts.starExports) {
    const source = resolveImport(star.source);
    if (!starExports.includes(source)) starExports.push(source);
  }

  const relations: ComponentFile["relations"] = facts.relations.map(
    (relation) => ({
      from_id: relation.from_id,
      to_id: relation.to_id,
      kind: relation.kind,
      line: relation.line,
      column: relation.column,
      data_json: relation.data_json ?? undefined,
    }),
  );
  for (const statement of facts.imports) {
    if (!statement.reExport) continue;
    const source = resolveImport(statement.source);
    for (const specifier of statement.specifiers) {
      const fromId = `symbol:re-export:${filePath}:${specifier.localName}`;
      const exists = relations.some(
        (relation) =>
          relation.kind === "re-export" &&
          relation.from_id === fromId &&
          relation.line === specifier.loc.line &&
          relation.column === specifier.loc.column,
      );
      if (exists) continue;
      relations.push({
        from_id: fromId,
        to_id: fromId,
        kind: "re-export",
        line: specifier.loc.line,
        column: specifier.loc.column,
        data_json: {
          name: specifier.localName,
          importedName: specifier.importedName ?? specifier.localName,
          source,
        },
      });
    }
  }
  for (const dynamic of facts.dynamicImports) {
    // The JS visitor only records literal imports of relative specifiers that
    // resolve to an existing, different project file.
    const target = input.resolveDynamicImport
      ? input.resolveDynamicImport(dynamic.source)
      : dynamic.source.startsWith(".")
        ? resolveImport(dynamic.source)
        : undefined;
    if (!target || target === filePath) continue;
    relations.push({
      from_id: dynamic.owner,
      to_id: target,
      kind: "dynamic-import",
      line: dynamic.loc.line,
      column: dynamic.loc.column,
      data_json: { source: dynamic.source },
    });
  }
  // Babel's visitor visits same-line type annotation parameters left to right;
  // the oxc pass can emit those reads in a different order because it replays
  // them from enclosing type nodes.
  for (let start = 0; start < relations.length; ) {
    let end = start + 1;
    const first = relations[start]!;
    const plain = (relation: Relation): boolean =>
      relation.data_json === null ||
      relation.data_json === undefined ||
      (typeof relation.data_json === "object" &&
        !Array.isArray((relation.data_json as { accessPath?: unknown }).accessPath));
    if (plain(first)) {
      while (
        end < relations.length &&
        relations[end]!.line === first.line &&
        relations[end]!.kind === first.kind &&
        relations[end]!.to_id === first.to_id &&
        plain(relations[end]!)
      ) {
        end += 1;
      }
      if (end - start > 1) {
        relations
          .slice(start, end)
          .sort((left, right) => (left.column ?? 0) - (right.column ?? 0))
          .forEach((relation, index) => {
            relations[start + index] = relation;
          });
      }
    }
    start = end;
  }

  // The JS file appends relations in two passes: traversal-time relations
  // (re-exports, dynamic imports, component prop reads, dotted-tag reads)
  // first, then the buffered usage collector output at Program exit. Native
  // facts carry one source-ordered list, so restore that two-pass order.
  type Relation = NonNullable<ComponentFile["relations"]>[number];
  const byLoc = (left: Relation, right: Relation) =>
    (left.line ?? 0) - (right.line ?? 0) ||
    (left.column ?? 0) - (right.column ?? 0);
  const isTraversalRelation = (relation: Relation): boolean => {
    if (relation.kind === "re-export" || relation.kind === "dynamic-import") {
      return true;
    }
    if (relation.kind !== "usage-read") return false;
    const data = relation.data_json;
    if (data === null || data === undefined) return true;
    if (typeof data !== "object") return false;
    const occurrence = data as { ownerKind?: unknown; displayLabel?: unknown };
    return (
      occurrence.ownerKind === "component" &&
      relation.from_id.includes(":prop:")
    );
  };
  const traversalRelations = relations.filter(isTraversalRelation);
  const usageRelations = relations.filter(
    (relation) => !isTraversalRelation(relation),
  );
  relations.length = 0;
  relations.push(
    ...traversalRelations.sort(byLoc),
    // Usage relations must keep the collector's emission order: a call's
    // setState writes are emitted before the call edge itself, and Babel's
    // visitor order is not source order.
    ...usageRelations,
  );

  const blockScopes = buildBlockScopes(facts, filePath, variableIdByName);
  const blockedVars = buildBlockedVars(facts, filePath, blockScopes);

  const componentFile: ComponentFile = {
    path: filePath,
    fingerPrint: input.fingerPrint,
    hash: input.hash,
    package_id: input.packageId,
    import: imports,
    export: exports,
    starExports,
    defaultExport,
    tsTypes: tsTypes as ComponentFile["tsTypes"],
    var: rootVars,
    ...(blockScopes.length > 0
      ? { blockScopes: blockScopes as ComponentFileBlockScope[] }
      : {}),
    relations,
    ...(facts.entryPoint ? { entryPoint: facts.entryPoint } : {}),
  };

  const file = new File();
  file.load(componentFile, true);
  // Anonymous class expressions are named `anonymous` at 0:0 by the analyser,
  // but their variable hash is computed before that normalisation. Mutate the
  // reconstructed name so the hash keeps the construction-time value.
  const normaliseAnonymousClasses = (scope: {
    values: () => Iterable<{ name?: unknown; kind?: string; type?: string; var?: unknown }>;
  }) => {
    for (const variable of scope.values()) {
      const variableName =
        typeof variable.name === "object" && variable.name !== null
          ? ((variable.name as { name?: string }).name ?? "")
          : "";
      const anonymousClass =
        (variable.kind === "class" || variable.type === "class") &&
        variableName === "anonymous";
      const computedMethod =
        variable.kind === "method" && variableName === "unknown";
      if (anonymousClass) {
        variable.name = {
          type: "identifier",
          name: "anonymous",
          loc: { line: 0, column: 0 },
          id: "anonymous",
        };
      } else if (computedMethod) {
        (variable.name as { loc?: unknown }).loc = { line: 0, column: 0 };
      }
      if (variable.var && typeof variable.var === "object") {
        normaliseAnonymousClasses(
          variable.var as {
            values: () => Iterable<{
              name?: unknown;
              kind?: string;
              type?: string;
              var?: unknown;
            }>;
          },
        );
      }
    }
  };
  normaliseAnonymousClasses(file.var);
  file.loadBlockedVars(blockedVars);
  return { fileData: file.getData(), blockedVars: file.getBlockedVars() };
}

/**
 * Complex literals (`return` values, JSX dependency values) are printed by the
 * native walker. Babel's generator output is the serialization contract, so
 * regenerate those from the original expression source spans the native side
 * recorded. The `__source` field is internal and never part of the file shape.
 */
function regenerateGeneratedLiterals(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) regenerateGeneratedLiterals(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  const source = record.__source;
  if (
    record.type === "literal-type" &&
    typeof source === "string" &&
    record.literal &&
    typeof record.literal === "object"
  ) {
    delete record.__source;
    const literal = record.literal as Record<string, unknown>;
    if (literal.type !== "string") return;
    try {
      const ast = parse(`(${source})`, {
        sourceType: "module",
        plugins: ["jsx", "typescript", "classProperties", "decorators", "importAttributes"],
      });
      const statement = ast.program.body[0];
      const expression =
        statement && statement.type === "ExpressionStatement"
          ? statement.expression
          : null;
      const primitive =
        expression?.type === "StringLiteral" ||
        expression?.type === "NumericLiteral" ||
        expression?.type === "BooleanLiteral" ||
        expression?.type === "NullLiteral" ||
        expression?.type === "BigIntLiteral" ||
        expression?.type === "RegExpLiteral" ||
        (expression?.type === "TemplateLiteral" &&
          expression.expressions.length === 0);
      if (expression && !primitive) {
        literal.value = generateFn(expression as Expression).code;
      }
    } catch {
      // Keep the native rendering when the source span is not a bare expression.
    }
    return;
  }
  for (const item of Object.values(record)) regenerateGeneratedLiterals(item);
}

function varRecord(
  vars: NativeVar[],
  filePath: string,
  blocked = false,
): Record<string, ComponentFileVar> {
  const record: Record<string, ComponentFileVar> = {};
  for (const variable of vars) {
    record[variable.id] = toComponentVar(variable, filePath, blocked);
  }
  return record;
}

function toComponentVar(
  variable: NativeVar,
  filePath: string,
  blocked = false,
): ComponentFileVar {
  const children = renderRecord(variable.children);
  const nested = varRecord(variable.var, filePath, blocked);
  const base = {
    id: variable.id,
    name: variable.nameObject as VariableName,
    kind: variable.kind,
    type: variable.type,
    file: filePath,
    dependencies: variable.dependencies,
    loc: variable.loc as VariableLoc,
    ...(variable.parentId ? { parentId: variable.parentId } : {}),
    ...(variable.declarationKind
      ? { declarationKind: variable.declarationKind }
      : {}),
    ...(variable.scope ? { scope: variable.scope } : {}),
    ...(variable.async !== undefined ? { async: variable.async } : {}),
    ...(variable.return !== undefined ? { return: variable.return } : {}),
    ...(variable.defaultData !== undefined
      ? { defaultData: variable.defaultData }
      : {}),
    ...(variable.call ? { call: variable.call } : {}),
    ...(variable.reactDeps ? { reactDeps: variable.reactDeps } : {}),
    ...(variable.effects ? { effects: variable.effects } : {}),
    ...(variable.states ? { states: variable.states } : {}),
    ...(variable.refs ? { refs: variable.refs } : {}),
    ...(variable.hooks ? { hooks: variable.hooks } : {}),
    ...(variable.context !== undefined ? { context: variable.context } : {}),
    ...(variable.propName !== undefined ? { propName: variable.propName } : {}),
    ...(variable.props !== undefined ? { props: variable.props } : {}),
    ...(variable.propType !== undefined ? { propType: variable.propType } : {}),
    ...(variable.stateType !== undefined
      ? { stateType: variable.stateType }
      : {}),
    ...(variable.setter ? { setter: variable.setter } : {}),
    ...(variable.superClass !== undefined
      ? { superClass: variable.superClass }
      : {}),
    ...(variable.isStatic !== undefined
      ? { isStatic: variable.isStatic }
      : {}),
    ...(variable.memberKind !== undefined
      ? { memberKind: variable.memberKind }
      : {}),
    ...(variable.componentType !== undefined
      ? { componentType: variable.componentType }
      : {}),
    ...(variable.contexts !== undefined
      ? { contexts: variable.contexts }
      : {}),
    ...(variable.forwardRef ? { forwardRef: true } : {}),
    ...(variable.memo ? { memo: true } : {}),
  } as ComponentFileVar;
  if (variable.type === "jsx") {
    const render = variable.render ? toRender(variable.render) : null;
    if (
      blocked &&
      render &&
      !variable.render?.parentId &&
      getVariableNameKey(variable.nameObject as VariableName).startsWith("jsx@")
    ) {
      // A blocked synthetic JSX variable has no analyser parent, so its
      // root render targets the variable's own children map.
      render.renderIndex = 0;
    }
    (base as { render?: unknown }).render = render;
    if (variable.srcId) (base as { srcId?: string }).srcId = variable.srcId;
    return base;
  }
  if (
    variable.type === "function" ||
    variable.type === "class" ||
    variable.kind === "class" ||
    variable.kind === "component" ||
    variable.kind === "hook" ||
    variable.kind === "memo" ||
    variable.kind === "callback"
  ) {
    (base as { var?: unknown }).var = nested;
  }
  if (
    (!blocked && variable.type === "data") ||
    (!blocked && variable.type === "function" && variable.kind !== "class") ||
    (variable.kind === "component" && variable.children.length > 0)
  ) {
    (base as { children?: unknown }).children = children;
  }
  return base;
}

function toRender(render: NativeRender): Record<string, unknown> {
  return {
    id: render.id,
    srcId: render.srcId,
    instanceId: render.instanceId,
    tag: render.tag,
    dependencies: render.dependencies,
    isDependency: render.isDependency,
    loc: render.loc,
    ...(render.parentId ? { parentId: render.parentId } : {}),
    renderIndex: render.renderIndex,
    kind: render.kind,
    children: renderRecord(render.children),
  };
}

function renderRecord(
  renders: NativeRender[],
): Record<string, Record<string, unknown>> {
  const record: Record<string, Record<string, unknown>> = {};
  for (const render of renders) record[render.id] = toRender(render);
  return record;
}

function buildBlockScopes(
  facts: FileFacts,
  filePath: string,
  variableIdByName: Map<string, string>,
): ComponentFileBlockScope[] {
  const blockId = (span: { start: VariableLoc; end: VariableLoc }): string =>
    getDeterministicId(
      filePath,
      "block-scope",
      `${span.start.line}:${span.start.column}:${span.end.line}:${span.end.column}`,
    );
  return facts.blockScopes.map((scope) => {
    let parentId: string | undefined;
    if (scope.parent) {
      if (scope.parent.kind === "block" && scope.parent.start && scope.parent.end) {
        parentId = blockId({
          start: scope.parent.start,
          end: scope.parent.end,
        });
      } else if (scope.parent.owner) {
        const owner = scope.parent.owner;
        const id =
          findVariableId(
            facts.vars,
            owner.name,
            owner.line,
            owner.column,
          ) ??
          facts.blockedVars
            .map((blocked) => blocked.variable)
            .filter((variable): variable is NativeVar => Boolean(variable))
            .map((variable) =>
              findVariableId(
                [variable],
                owner.name,
                owner.line,
                owner.column,
              ),
            )
            .find(Boolean);
        parentId = `scope:block:${
          id ??
          variableIdByName.get(owner.name) ??
          getDeterministicId(filePath, owner.name)
        }`;
      }
    }
    return {
      id: blockId(scope),
      ...(parentId ? { parentId } : {}),
      scope: { start: scope.start, end: scope.end },
    };
  });
}

function buildBlockedVars(
  facts: FileFacts,
  filePath: string,
  blockScopes: ComponentFileBlockScope[],
): Record<string, Record<string, ComponentFileVar>> {
  const bySpan = new Map(
    blockScopes.map((scope) => [
      `${scope.scope.start.line}:${scope.scope.start.column}:${scope.scope.end.line}:${scope.scope.end.column}`,
      scope.id,
    ]),
  );
  const out: Record<string, Record<string, ComponentFileVar>> = {};
  for (const blocked of facts.blockedVars) {
    if (!blocked.variable) continue;
    const key = `${blocked.blockStart.line}:${blocked.blockStart.column}:${blocked.blockEnd.line}:${blocked.blockEnd.column}`;
    const id = bySpan.get(key);
    if (!id) continue;
    out[id] ??= {};
    out[id][blocked.variable.id] = {
      ...toComponentVar(blocked.variable, filePath, true),
      scopeId: id,
    } as ComponentFileVar;
  }
  return out;
}

function findVariableId(
  vars: NativeVar[],
  name: string,
  line: number,
  column: number,
): string | undefined {
  for (const variable of vars) {
    if (
      variable.name === name &&
      variable.loc.line === line &&
      variable.loc.column === column
    ) {
      return variable.id;
    }
    const nested = findVariableId(variable.var, name, line, column);
    if (nested) return nested;
  }
  return undefined;
}
