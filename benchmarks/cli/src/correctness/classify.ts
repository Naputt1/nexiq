/**
 * Pure classification helpers for the differential harness.
 *
 * Kept separate from diff.ts so the oracle side can be unit-tested without
 * starting the MCP server.
 */

export type Classification =
  | "MATCH"
  | "GRAPH-MISSING"
  | "GRAPH-EXTRA"
  | "PARTIAL";

/**
 * How the symbol was resolved before scoring:
 *  - graph: the symbol has a corpus declaration (or the graph found it), so a
 *    disagreement is a real graph miss
 *  - third-party: every reference imports it from an external package; the
 *    graph intentionally does not model node_modules
 *  - unresolved: no corpus declaration and no readable import, so the oracle
 *    cannot say whether the graph should have found it
 */
export type Resolution = "graph" | "third-party" | "unresolved";

export interface SourceFile {
  /** Corpus-relative forward-slash path. */
  rel: string;
  content: string;
}

export interface OracleResolution {
  resolution: Resolution;
  detail: string;
  /** Corpus files with a value declaration of the symbol. */
  declarationFiles: string[];
  /** Module specifiers the symbol is imported from or re-exported out of. */
  moduleSpecifiers: string[];
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function classify(
  graphFiles: string[],
  oracleFiles: string[],
): { classification: Classification; missing: string[]; extra: string[] } {
  const graph = new Set(graphFiles);
  const oracle = new Set(oracleFiles);
  const missing = [...oracle].filter((file) => !graph.has(file)).sort();
  const extra = [...graph].filter((file) => !oracle.has(file)).sort();

  if (missing.length === 0 && extra.length === 0) {
    return { classification: "MATCH", missing, extra };
  }
  if (graph.size === 0) {
    return { classification: "GRAPH-MISSING", missing, extra };
  }
  if (oracle.size === 0) {
    return { classification: "GRAPH-EXTRA", missing, extra };
  }
  return { classification: "PARTIAL", missing, extra };
}

function resolvesInCorpus(
  specifier: string,
  corpusFiles: Set<string>,
): boolean {
  const target = specifier.replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!target) return false;
  for (const rel of corpusFiles) {
    const withoutExtension = rel.replace(/\.[^./]+$/, "");
    if (
      withoutExtension === target ||
      withoutExtension.endsWith(`/${target}`) ||
      withoutExtension.endsWith(`/${target}/index`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * A module specifier is external when it names a package rather than a path in
 * the corpus. Relative paths, root paths, common TS aliases, and baseUrl-style
 * imports that resolve to a corpus file stay local.
 */
export function isExternalSpecifier(
  specifier: string,
  corpusFiles: Set<string> = new Set(),
): boolean {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return false;
  if (specifier.startsWith("@/")) return false;
  if (specifier.startsWith("~/") || specifier.startsWith("~")) return false;
  if (specifier.startsWith("#")) return false;
  if (resolvesInCorpus(specifier, corpusFiles)) return false;
  return true;
}

/** Value declarations: function/const/let/var/class plus HOC wrappers. */
function declarationPatterns(symbol: string): RegExp[] {
  const name = escapeRegExp(symbol);
  return [
    new RegExp(
      `\\b(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s+${name}\\b`,
    ),
    new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${name}\\b`),
    new RegExp(
      `\\b(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+${name}\\b`,
    ),
    new RegExp(
      `\\b${name}\\s*=\\s*(?:React\\.)?(?:forwardRef|memo|connect)\\s*\\(`,
    ),
    new RegExp(`\\b(?:forwardRef|memo|connect)\\s*\\(\\s*${name}\\b`),
  ];
}

const IMPORT_PATTERN = /import\s+([^;]*?)\s+from\s+["']([^"']+)["']/g;
const EXPORT_FROM_PATTERN =
  /export\s+(?:type\s+)?{([^}]*?)}\s+from\s+["']([^"']+)["']/g;
const REQUIRE_PATTERN =
  /(?:const|let|var)\s+([^=;]+)=\s*require\(\s*["']([^"']+)["']\s*\)/g;

function collectSpecifiers(
  content: string,
  namePattern: RegExp,
  corpusFiles: Set<string>,
): { specifiers: string[]; localExportFiles: boolean } {
  const specifiers: string[] = [];
  let localExportFiles = false;

  for (const match of content.matchAll(IMPORT_PATTERN)) {
    const clause = match[1] ?? "";
    const specifier = match[2];
    if (specifier && namePattern.test(clause)) specifiers.push(specifier);
  }
  for (const match of content.matchAll(EXPORT_FROM_PATTERN)) {
    const clause = match[1] ?? "";
    const specifier = match[2];
    if (!specifier || !namePattern.test(clause)) continue;
    specifiers.push(specifier);
    // `export { Foo as Bar } from "./local"` defines the public name Bar.
    if (!isExternalSpecifier(specifier, corpusFiles)) localExportFiles = true;
  }
  for (const match of content.matchAll(REQUIRE_PATTERN)) {
    const clause = match[1] ?? "";
    const specifier = match[2];
    if (specifier && namePattern.test(clause)) specifiers.push(specifier);
  }

  return { specifiers, localExportFiles };
}

/**
 * Resolve a sampled symbol on the oracle side. A local declaration means the
 * graph is expected to model it. Otherwise external imports make it
 * third-party; anything else is unresolved instead of a graph miss.
 */
export function resolveOracleSymbol(
  symbol: string,
  sources: SourceFile[],
): OracleResolution {
  const namePattern = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);
  const patterns = declarationPatterns(symbol);
  const declarationFiles: string[] = [];
  const moduleSpecifiers: string[] = [];
  const corpusFiles = new Set(sources.map((file) => file.rel));

  for (const file of sources) {
    if (patterns.some((pattern) => pattern.test(file.content))) {
      declarationFiles.push(file.rel);
      continue;
    }
    const collected = collectSpecifiers(
      file.content,
      namePattern,
      corpusFiles,
    );
    moduleSpecifiers.push(...collected.specifiers);
    if (collected.localExportFiles) declarationFiles.push(file.rel);
  }

  const uniqueSpecifiers = [...new Set(moduleSpecifiers)].sort();

  if (declarationFiles.length > 0) {
    const sorted = [...new Set(declarationFiles)].sort();
    return {
      resolution: "graph",
      detail: `declared in ${sorted[0]}`,
      declarationFiles: sorted,
      moduleSpecifiers: uniqueSpecifiers,
    };
  }

  const external = uniqueSpecifiers.filter((specifier) =>
    isExternalSpecifier(specifier, corpusFiles),
  );
  if (external.length > 0) {
    return {
      resolution: "third-party",
      detail: `imported from ${external.slice(0, 3).join(", ")}`,
      declarationFiles: [],
      moduleSpecifiers: uniqueSpecifiers,
    };
  }

  if (uniqueSpecifiers.length > 0) {
    return {
      resolution: "unresolved",
      detail: `local import without a corpus declaration: ${uniqueSpecifiers
        .slice(0, 3)
        .join(", ")}`,
      declarationFiles: [],
      moduleSpecifiers: uniqueSpecifiers,
    };
  }

  return {
    resolution: "unresolved",
    detail: "no corpus declaration or import found",
    declarationFiles: [],
    moduleSpecifiers: [],
  };
}

/**
 * If the graph produced render sites or definitions for a symbol the oracle
 * could not resolve locally, the graph did model it after all; keep it in the
 * denominator.
 */
export function applyGraphResolution(
  oracle: OracleResolution,
  graphRenderFiles: string[],
  graphDefinitionFiles: string[],
): OracleResolution {
  if (
    oracle.resolution === "graph" ||
    (graphRenderFiles.length === 0 && graphDefinitionFiles.length === 0)
  ) {
    return oracle;
  }
  return {
    ...oracle,
    resolution: "graph",
    detail: `graph resolved it; oracle: ${oracle.detail}`,
  };
}
