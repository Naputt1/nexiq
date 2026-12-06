import type { ExtractorKind } from "./types.js";

export type Rec = Record<string, unknown>;

export function asRecord(value: unknown): Rec | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Converts an absolute or mixed path to a corpus-relative, forward-slash path. */
export function normalizePath(file: string, rootAbs: string): string {
  let normalized = file.replace(/\\/g, "/").trim();
  const root = rootAbs.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized === root) return "";
  if (normalized.startsWith(`${root}/`)) {
    normalized = normalized.slice(root.length + 1);
  }
  // nexiq stores root-relative paths with a leading slash (e.g. "/src/App.tsx").
  return normalized.replace(/^\.\//, "").replace(/^\/+/, "");
}

export function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function uniqueStable(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * MCP tool results carry `structuredContent` when available. Fall back to
 * parsing a JSON text block, then to the raw value.
 */
export function getStructured(result: unknown): unknown {
  const record = asRecord(result);
  if (!record) return result;
  if (record.structuredContent !== undefined && record.structuredContent !== null) {
    return record.structuredContent;
  }
  const text = asArray(record.content)
    .map((part) => asString(asRecord(part)?.text) ?? "")
    .join("\n")
    .trim();
  if (!text) return result;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function collectFiles(items: unknown[], rootAbs: string): string[] {
  const out: string[] = [];
  for (const item of items) {
    const file = asString(asRecord(item)?.file);
    if (!file) continue;
    const rel = normalizePath(file, rootAbs);
    if (rel) out.push(rel);
  }
  return out;
}

/**
 * Normalizes a tool's structured output into the truth format:
 *  - set queries -> file paths
 *  - traceChain  -> ordered "Component@path"
 */
export function extract(
  kind: ExtractorKind,
  structured: unknown,
  rootAbs: string,
): string[] {
  const record = asRecord(structured);
  if (!record) return [];

  switch (kind) {
    case "definitionFiles":
      return unique(collectFiles(asArray(record.definitions), rootAbs));

    case "usageFiles": {
      // `externalUsages` is the cross-file consumer list; `references` adds
      // barrels that re-export the symbol, which also break when its export
      // changes. `definitions[].usages` also contains the definition's own
      // file and same-file noise, which is not what "which files use this"
      // means. Prefer the explicit lists whenever the tool reports them.
      if (Array.isArray(record.externalUsages)) {
        return unique([
          ...collectFiles(asArray(record.externalUsages), rootAbs),
          ...collectFiles(asArray(record.references), rootAbs),
        ]);
      }
      const out = collectFiles(asArray(record.references), rootAbs);
      for (const definition of asArray(record.definitions)) {
        const def = asRecord(definition);
        if (!def) continue;
        const defFile = asString(def.file);
        for (const usage of asArray(def.usages)) {
          const file = asString(asRecord(usage)?.file) ?? defFile;
          if (!file) continue;
          const rel = normalizePath(file, rootAbs);
          if (rel) out.push(rel);
        }
      }
      return unique(out);
    }

    case "fieldAccessFiles":
      return unique(collectFiles(asArray(record.results), rootAbs));

    case "renderedByFiles":
      return unique(collectFiles(asArray(record.renderedBy), rootAbs));

    case "impactFiles": {
      // "What else changes" is about consumers, not the seed's own file. The
      // tool reports same-file prop/method churn alongside cross-file hits, so
      // drop the seed file when the response names it.
      const seedFile = asString(asRecord(record.seed)?.file);
      const seed = seedFile ? normalizePath(seedFile, rootAbs) : "";
      return unique(
        collectFiles(asArray(record.affected), rootAbs).filter(
          (file) => file !== seed,
        ),
      );
    }

    case "unusedExportFiles": {
      // Low-confidence candidates are default exports and anonymous symbols;
      // they are not a usable answer set. Keep high and barrel-re-export medium.
      const files: string[] = [];
      for (const item of asArray(record.candidates)) {
        const candidate = asRecord(item);
        if (!candidate) continue;
        if (asString(candidate.confidence) === "low") continue;
        const file = asString(candidate.file);
        if (!file) continue;
        const rel = normalizePath(file, rootAbs);
        if (rel) files.push(rel);
      }
      return unique(files);
    }

    case "unusedExportFileGroups":
      // `includeFiles: true` groups files whose every export is unused.
      return unique(collectFiles(asArray(record.files), rootAbs));

    case "traceChain": {
      const out: string[] = [];
      for (const step of asArray(record.chain)) {
        const node = asRecord(step);
        if (!node) continue;
        const component = asString(node.component) ?? "?";
        const file = asString(node.file);
        out.push(`${component}@${file ? normalizePath(file, rootAbs) : "?"}`);
      }
      return uniqueStable(out);
    }

    default:
      return [];
  }
}
