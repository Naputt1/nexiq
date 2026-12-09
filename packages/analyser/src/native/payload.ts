/**
 * Turn the Rust payload batch into the analyser's live file shape.
 *
 * Rust has already assembled the exact persisted JSON (`blobJson` minus the
 * row tables, `rowsJson` for the row-backed fields, `blockedVarsJson`). JS is
 * left with two genuinely JS-owned jobs:
 *
 * - Babel prints complex literals (`__source`), so files containing one are
 *   regenerated here and their variable hashes recomputed;
 * - anonymous class names are normalised exactly like the traversal path.
 *
 * Everything else is written verbatim by the persistence layer.
 */
import { parse } from "@babel/parser";
import type { Expression } from "@babel/types";
import { File } from "../db/fileDB.ts";
import { generateFn } from "../utils/babel.ts";
import { getDeterministicId } from "../utils/hash.ts";
import type {
  ComponentFile,
  ComponentFileVar,
} from "@nexiq/shared";
import type { NativePayload } from "../../scripts/native/index.ts";

export type NativePayloadInput = {
  filePath: string;
};

export type NativePayloadOutput = {
  file: File;
  blockedVars: Record<string, Record<string, ComponentFileVar>>;
};

type JsonRecord = Record<string, unknown>;
type PayloadVar = JsonRecord & {
  kind?: string;
  type?: string;
  hash?: string;
  name?: unknown;
  children?: unknown;
  var?: Record<string, PayloadVar>;
};

/**
 * Complex literals are printed by the native walker; Babel's generator output
 * is the serialization contract. Mirrors `regenerateGeneratedLiterals` in
 * `componentFile.ts`.
 */
function regenerateGeneratedLiterals(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) regenerateGeneratedLiterals(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as JsonRecord;
  const source = record.__source;
  if (
    record.type === "literal-type" &&
    typeof source === "string" &&
    record.literal &&
    typeof record.literal === "object"
  ) {
    delete record.__source;
    const literal = record.literal as JsonRecord;
    if (literal.type !== "string") return;
    // Babel only diverges from the native printer for multi-line JSX,
    // block-bodied arrows and trailing comments. Keeping the native value for
    // the other 10k+ literals avoids paying a Babel parse per literal.
    if (
      !source.includes("\n") ||
      (!source.includes("<") &&
        !source.includes("=>") &&
        !source.includes("//"))
    ) {
      return;
    }
    try {
      const ast = parse(`(${source})`, {
        sourceType: "module",
        plugins: [
          "jsx",
          "typescript",
          "classProperties",
          "decorators",
          "importAttributes",
        ],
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
      // Keep the native rendering when Babel cannot parse the span.
    }
    return;
  }
  for (const item of Object.values(record)) regenerateGeneratedLiterals(item);
}

function truthy(record: JsonRecord, key: string): unknown {
  const value = record[key];
  return value === undefined || value === null || value === false || value === ""
    ? undefined
    : value;
}

/** `getDataInternal()` in the exact key order used for the variable hash. */
function hashInternal(variable: PayloadVar): JsonRecord {
  const type = variable.type;
  const kind = variable.kind;
  const base: JsonRecord = {};
  if (type === "jsx") {
    base.render = variable.render;
    const srcId = truthy(variable, "srcId");
    if (srcId !== undefined) base.srcId = srcId;
    return base;
  }
  if (type === "data") {
    base.name = variable.name;
    if (kind === "class") {
      base.var = variable.var;
      const scope = variable.scope;
      if (scope !== undefined) base.scope = scope;
      const superClass = truthy(variable, "superClass");
      if (superClass !== undefined) base.superClass = superClass;
      return base;
    }
    if (kind === "hook") {
      const call = truthy(variable, "call");
      if (call !== undefined) base.call = call;
      return base;
    }
    if (kind === "state") {
      const setter = truthy(variable, "setter");
      if (setter !== undefined) base.setter = setter;
      const stateType = truthy(variable, "stateType");
      if (stateType !== undefined) base.stateType = stateType;
      return base;
    }
    if (kind === "ref") {
      const defaultData = truthy(variable, "defaultData");
      if (defaultData !== undefined) base.defaultData = defaultData;
      return base;
    }
    if (kind === "context") {
      const context = truthy(variable, "context");
      if (context !== undefined) base.context = context;
      return base;
    }
    if (kind === "property") return base;
    base.children = variable.children;
    return base;
  }

  const functionBase: JsonRecord = {};
  functionBase.var = variable.var;
  const scope = variable.scope;
  if (scope !== undefined) functionBase.scope = scope;
  const async = variable.async;
  if (async !== undefined) functionBase.async = async;
  const returned = truthy(variable, "return");
  if (returned !== undefined) functionBase.return = returned;
  const superClass = truthy(variable, "superClass");
  if (superClass !== undefined) functionBase.superClass = superClass;

  if (kind === "component") {
    functionBase.componentType = variable.componentType;
    functionBase.contexts = variable.contexts;
    functionBase.forwardRef = variable.forwardRef ?? false;
    functionBase.memo = variable.memo ?? false;
    const propType = truthy(variable, "propType");
    if (propType !== undefined) functionBase.propType = propType;
    if (type === "class") {
      const stateType = truthy(variable, "stateType");
      if (stateType !== undefined) functionBase.stateType = stateType;
    }
    return functionBase;
  }
  if (kind === "memo" || kind === "callback") {
    const reactDeps = truthy(variable, "reactDeps");
    if (reactDeps !== undefined) functionBase.reactDeps = reactDeps;
  }
  return functionBase;
}

function rehashVariables(vars: Record<string, PayloadVar>): void {
  for (const variable of Object.values(vars)) {
    if (variable.var) rehashVariables(variable.var);
    variable.hash = getDeterministicId(JSON.stringify(hashInternal(variable)));
  }
}

function normaliseAnonymousClasses(
  vars: Record<string, PayloadVar>,
): boolean {
  let changed = false;
  for (const variable of Object.values(vars)) {
    const name =
      typeof variable.name === "object" && variable.name !== null
        ? ((variable.name as { name?: string }).name ?? "")
        : "";
    const anonymousClass =
      (variable.kind === "class" || variable.type === "class") &&
      name === "anonymous";
    const computedMethod =
      variable.kind === "method" && name === "unknown";
    if (anonymousClass) {
      variable.name = {
        type: "identifier",
        name: "anonymous",
        loc: { line: 0, column: 0 },
        id: "anonymous",
      };
      changed = true;
    } else if (computedMethod) {
      (variable.name as { loc?: unknown }).loc = { line: 0, column: 0 };
      changed = true;
    }
    if (variable.var && typeof variable.var === "object") {
      if (normaliseAnonymousClasses(variable.var)) changed = true;
    }
  }
  return changed;
}

/** Slim `getData()` payload: row-backed fields are stored in their own tables. */
function slimJson(fileData: ComponentFile): string {
  const {
    relations: _relations,
    import: _import,
    export: _export,
    tsTypes: _tsTypes,
    starExports: _starExports,
    defaultExport: _defaultExport,
    ...slim
  } = fileData;
  return JSON.stringify(slim);
}

export function buildFromPayload(
  payload: NativePayload,
  input: NativePayloadInput,
): NativePayloadOutput {
  const blob = JSON.parse(payload.blobJson) as ComponentFile;
  const rows = JSON.parse(payload.rowsJson) as Partial<ComponentFile>;
  const fileData: ComponentFile = { ...blob, ...rows };
  const blockedVars = JSON.parse(payload.blockedVarsJson) as Record<
    string,
    Record<string, ComponentFileVar>
  >;

  const renamedAnonymousClasses = normaliseAnonymousClasses(
    fileData.var as unknown as Record<string, PayloadVar>,
  );

  let persistBlobJson: string | null;
  let persistBlockedVarsJson: string | null;
  if (payload.hasLiteralSource) {
    regenerateGeneratedLiterals(fileData);
    regenerateGeneratedLiterals(blockedVars);
    // `__source` is internal and must never survive into the live tree or the
    // persisted JSON; strip it before hashing because OFF hashes the stripped
    // shape.
    stripLiteralSource(fileData);
    stripLiteralSource(blockedVars);
    rehashVariables(fileData.var as unknown as Record<string, PayloadVar>);
    for (const scope of Object.values(blockedVars)) {
      rehashVariables(scope as unknown as Record<string, PayloadVar>);
    }
    persistBlobJson = slimJson(fileData);
    persistBlockedVarsJson = null;
  } else if (renamedAnonymousClasses) {
    // The Rust blob predates the anonymous-class rewrite, which changes both
    // name loc/id and hashes; rebuild the slim blob from the live tree.
    stripLiteralSource(fileData);
    stripLiteralSource(blockedVars);
    rehashVariables(fileData.var as unknown as Record<string, PayloadVar>);
    persistBlobJson = slimJson(fileData);
    persistBlockedVarsJson = payload.blockedVarsJson;
  } else {
    persistBlobJson = payload.blobJson;
    persistBlockedVarsJson = payload.blockedVarsJson;
    stripLiteralSource(fileData);
    stripLiteralSource(blockedVars);
  }

  const file = new File();
  file.path = input.filePath;
  file.load(fileData, true);
  file.persistBlobJson = persistBlobJson;
  file.persistBlockedVarsJson = persistBlockedVarsJson;
  file.loadBlockedVars(blockedVars);
  return { file, blockedVars };
}

/**
 * For files without a `__source` payload there is nothing to strip, but the
 * walk is cheap and keeps the invariant local to this module.
 */
function stripLiteralSource(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) stripLiteralSource(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as JsonRecord;
  delete record.__source;
  for (const item of Object.values(record)) stripLiteralSource(item);
}
