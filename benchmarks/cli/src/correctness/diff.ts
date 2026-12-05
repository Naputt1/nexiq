import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpRunner } from "../runner.js";
import {
  applyGraphResolution,
  classify,
  escapeRegExp,
  resolveOracleSymbol,
} from "./classify.js";
import type {
  Classification,
  Resolution,
  SourceFile,
} from "./classify.js";
import {
  asRecord,
  extract,
  getStructured,
  normalizePath,
  uniqueStable,
} from "./extract.js";

/**
 * Deterministic differential harness: nexiq graph output vs a regex oracle.
 *
 * There are no LLM calls here. For a sample of component symbols in each
 * corpus we compare the files the graph reports as render sites
 * (get_component_hierarchy -> renderedBy) and usage sites (get_symbol_info ->
 * externalUsages) against whole-tag / word-boundary scans of the source tree.
 *
 * Caches under <corpus>/.nexiq are keyed by file content but the persisted
 * analysis schema can change with the analyser. Pass --rebuild to delete the
 * cache before the run, which is required after any analyser change.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const RESULTS_DIR = path.join(HERE, "results");
const SERVER_PATH = path.resolve(REPO_ROOT, "packages/server/dist/index.js");
const SYMBOL_LIMIT = 25;

const CORPORA = [
  {
    id: "mid",
    root: path.resolve(REPO_ROOT, "benchmarks/projects/mid"),
  },
  {
    id: "large",
    root: path.resolve(REPO_ROOT, "benchmarks/projects/large"),
  },
] as const;

const SOURCE_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
]);
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  ".nexiq",
  "test",
  "tests",
  "__tests__",
  "__snapshots__",
  "coverage",
  ".next",
  "out",
  ".git",
  ".cache",
  ".idea",
  ".vscode",
]);

/** Names that exercise the fixed HOC/barrel classes, or known oracle traps. */
const SYMBOL_FLAGS: Record<string, string> = {
  GenericModal:
    "package barrel + HOC: renderedBy may come from the usage-render-call fallback",
  ConfirmModal:
    "oracle substring trap: NotifyConfirmModal/ConfirmModalRedux are excluded by whole-tag matching",
  connect:
    "fixed class: connect(...)(X) default export; the render oracle cannot see HOC call sites",
  memo: "fixed class: memo(forwardRef(X)) default export",
  forwardRef: "fixed class: forwardRef default export wrapping",
};

interface CliOptions {
  rebuild: boolean;
}

interface Candidate {
  name: string;
  renderCount: number;
  renderFiles: Set<string>;
}

interface ToolOutcome {
  files: string[];
  definitionFiles: string[];
  error?: string;
}

interface DiffRecord {
  corpus: string;
  symbol: string;
  oracleRenderFiles: string[];
  graphRenderFiles: string[];
  oracleUsageFiles: string[];
  graphUsageFiles: string[];
  graphDefinitionFiles: string[];
  classification: Classification;
  usageClassification: Classification;
  missingRenderFiles: string[];
  extraRenderFiles: string[];
  missingUsageFiles: string[];
  extraUsageFiles: string[];
  hierarchyError?: string;
  symbolError?: string;
  /** Legacy: hierarchy reported "not found". */
  unresolved: boolean;
  /** Whether the symbol counts toward MATCH/MISSING denominators. */
  resolution: Resolution;
  resolutionDetail: string;
  oracleDefinitionFiles: string[];
  flags: string[];
}

interface CorpusReport {
  corpus: string;
  root: string;
  symbolCount: number;
  /** Classification of graph-resolved records only (denominators). */
  classifications: Record<Classification, number>;
  usageClassifications: Record<Classification, number>;
  resolutionCounts: Record<Resolution, number>;
  /** What the excluded third-party/unresolved records would have scored. */
  excludedClassifications: Record<Classification, number>;
  excludedUsageClassifications: Record<Classification, number>;
  records: DiffRecord[];
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { rebuild: false };
  for (const arg of argv) {
    if (arg === "--rebuild") {
      options.rebuild = true;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return options;
}

function listSourceFiles(root: string): string[] {
  const out: string[] = [];

  const walk = (directory: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        walk(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
      if (/\.(test|spec)\.[^.]+$/.test(entry.name)) continue;
      out.push(path.join(directory, entry.name));
    }
  };

  walk(root);
  return out;
}

function readSources(root: string, absoluteFiles: string[]): SourceFile[] {
  const files: SourceFile[] = [];
  for (const absolute of absoluteFiles) {
    try {
      const rel = normalizePath(absolute, root);
      if (!rel) continue;
      const content = fs.readFileSync(absolute, "utf8");
      files.push({ rel, content });
    } catch {
      // Unreadable files are not part of either side of the diff.
    }
  }
  return files;
}

/**
 * Capitalised JSX tags. The lookahead keeps `<Name.Sub>` and `<NameThing>`
 * out; the preceding-character check keeps TypeScript generics such as
 * `useMemo<Name>` or `foo<Name>()` out.
 */
function enumerateCandidates(files: SourceFile[]): Map<string, Candidate> {
  const candidateByName = new Map<string, Candidate>();
  const tagPattern = /<([A-Z][A-Za-z0-9_$]*)(?=[\s/>])/g;

  for (const file of files) {
    for (const match of file.content.matchAll(tagPattern)) {
      const name = match[1];
      if (!name || name.length < 2) continue;
      const before = file.content[match.index - 1] ?? "";
      if (/[A-Za-z0-9_$.]/.test(before)) continue;

      const existing = candidateByName.get(name);
      if (existing) {
        existing.renderCount += 1;
        existing.renderFiles.add(file.rel);
      } else {
        candidateByName.set(name, {
          name,
          renderCount: 1,
          renderFiles: new Set([file.rel]),
        });
      }
    }
  }

  return candidateByName;
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Half most-referenced symbols, half deterministic pseudo-random sample. */
function selectSymbols(
  candidates: Map<string, Candidate>,
  corpusId: string,
): string[] {
  const ranked = [...candidates.values()].sort(
    (a, b) => b.renderCount - a.renderCount || a.name.localeCompare(b.name),
  );
  if (ranked.length <= SYMBOL_LIMIT) {
    return ranked.map((candidate) => candidate.name);
  }

  const topCount = Math.ceil(SYMBOL_LIMIT / 2);
  const selected = ranked.slice(0, topCount).map((candidate) => candidate.name);
  const selectedSet = new Set(selected);
  const rest = ranked
    .filter((candidate) => !selectedSet.has(candidate.name))
    .sort(
      (a, b) =>
        fnv1a(`${corpusId}:${a.name}`) - fnv1a(`${corpusId}:${b.name}`) ||
        a.name.localeCompare(b.name),
    );

  for (const candidate of rest) {
    if (selected.length >= SYMBOL_LIMIT) break;
    selected.push(candidate.name);
  }
  return selected;
}

function toolError(structured: unknown): string | undefined {
  const record = asRecord(structured);
  const error = record?.error;
  return typeof error === "string" ? error : undefined;
}

function sameFiles(tool: ToolOutcome): string[] {
  return uniqueStable(tool.files).sort();
}

function sortedUniqueFiles(files: string[]): string[] {
  return uniqueStable(files).sort();
}

async function queryHierarchy(
  mcp: McpRunner,
  root: string,
  symbol: string,
): Promise<ToolOutcome> {
  try {
    const result = await mcp.callTool("get_component_hierarchy", {
      projectPath: root,
      componentName: symbol,
      depth: 1,
    });
    const structured = getStructured(result);
    return {
      files: extract("renderedByFiles", structured, root),
      definitionFiles: [],
      error: toolError(structured),
    };
  } catch (error) {
    return {
      files: [],
      definitionFiles: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function querySymbolInfo(
  mcp: McpRunner,
  root: string,
  symbol: string,
): Promise<ToolOutcome> {
  try {
    const result = await mcp.callTool("get_symbol_info", {
      projectPath: root,
      query: symbol,
      usages: true,
    });
    const structured = getStructured(result);
    return {
      files: extract("usageFiles", structured, root),
      definitionFiles: extract("definitionFiles", structured, root),
      error: toolError(structured),
    };
  } catch (error) {
    return {
      files: [],
      definitionFiles: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function flagsFor(symbol: string): string[] {
  const flag = SYMBOL_FLAGS[symbol];
  return flag ? [flag] : [];
}

async function diffCorpus(
  corpus: { id: string; root: string },
  mcp: McpRunner,
  options: CliOptions,
): Promise<CorpusReport> {
  if (options.rebuild) {
    fs.rmSync(path.join(corpus.root, ".nexiq"), {
      recursive: true,
      force: true,
    });
  }

  console.log(`\n[${corpus.id}] scanning ${corpus.root}`);
  const absoluteFiles = listSourceFiles(corpus.root);
  const sources = readSources(corpus.root, absoluteFiles);
  const candidates = enumerateCandidates(sources);
  const symbols = selectSymbols(candidates, corpus.id);
  console.log(
    `[${corpus.id}] ${sources.length} source files, ${candidates.size} candidate tags, ${symbols.length} sampled`,
  );

  const records: DiffRecord[] = [];
  for (const symbol of symbols) {
    const candidate = candidates.get(symbol)!;
    const escaped = escapeRegExp(symbol);
    const usagePattern = new RegExp(`\\b${escaped}\\b`);
    const oracleUsageFiles = sources
      .filter((file) => usagePattern.test(file.content))
      .map((file) => file.rel)
      .sort();
    const oracleRenderFiles = [...candidate.renderFiles].sort();

    const hierarchy = await queryHierarchy(mcp, corpus.root, symbol);
    const symbolInfo = await querySymbolInfo(mcp, corpus.root, symbol);
    const graphRenderFiles = sameFiles(hierarchy);
    const graphUsageFiles = sameFiles(symbolInfo);
    const graphDefinitionFiles = sortedUniqueFiles(symbolInfo.definitionFiles);
    const oracleResolution = applyGraphResolution(
      resolveOracleSymbol(symbol, sources),
      graphRenderFiles,
      graphDefinitionFiles,
    );

    const rendered = classify(graphRenderFiles, oracleRenderFiles);
    const used = classify(graphUsageFiles, oracleUsageFiles);
    const unresolved = hierarchy.error?.includes("not found") === true;
    const flags = flagsFor(symbol);
    if (oracleResolution.resolution !== "graph") {
      flags.push(`excluded from denominators (${oracleResolution.resolution}): ${oracleResolution.detail}`);
    }
    if (unresolved) {
      flags.push(
        symbolInfo.definitionFiles.length === 0
          ? "hierarchy not found; no local definition (likely third-party)"
          : "hierarchy not found although a definition exists (non-component or analyzer gap)",
      );
    }

    records.push({
      corpus: corpus.id,
      symbol,
      oracleRenderFiles,
      graphRenderFiles,
      oracleUsageFiles,
      graphUsageFiles,
      graphDefinitionFiles,
      resolution: oracleResolution.resolution,
      resolutionDetail: oracleResolution.detail,
      oracleDefinitionFiles: oracleResolution.declarationFiles,
      classification: rendered.classification,
      usageClassification: used.classification,
      missingRenderFiles: rendered.missing,
      extraRenderFiles: rendered.extra,
      missingUsageFiles: used.missing,
      extraUsageFiles: used.extra,
      ...(hierarchy.error ? { hierarchyError: hierarchy.error } : {}),
      ...(symbolInfo.error ? { symbolError: symbolInfo.error } : {}),
      unresolved,
      flags,
    });

    const resolutionTag =
      oracleResolution.resolution === "graph"
        ? ""
        : ` [${oracleResolution.resolution}]`;
    console.log(
      `[${corpus.id}] ${symbol.padEnd(28)} ${rendered.classification.padEnd(12)} render ${graphRenderFiles.length}/${oracleRenderFiles.length} usage ${graphUsageFiles.length}/${oracleUsageFiles.length}${resolutionTag}`,
    );
  }

  const emptyCounts = (): Record<Classification, number> => ({
    MATCH: 0,
    "GRAPH-MISSING": 0,
    "GRAPH-EXTRA": 0,
    PARTIAL: 0,
  });
  const classifications = emptyCounts();
  const usageClassifications = emptyCounts();
  const excludedClassifications = emptyCounts();
  const excludedUsageClassifications = emptyCounts();
  const resolutionCounts: Record<Resolution, number> = {
    graph: 0,
    "third-party": 0,
    unresolved: 0,
  };
  for (const record of records) {
    resolutionCounts[record.resolution] += 1;
    if (record.resolution === "graph") {
      classifications[record.classification] += 1;
      usageClassifications[record.usageClassification] += 1;
    } else {
      excludedClassifications[record.classification] += 1;
      excludedUsageClassifications[record.usageClassification] += 1;
    }
  }

  return {
    corpus: corpus.id,
    root: corpus.root,
    symbolCount: symbols.length,
    classifications,
    usageClassifications,
    resolutionCounts,
    excludedClassifications,
    excludedUsageClassifications,
    records,
  };
}

function printSummary(reports: CorpusReport[]): void {
  console.log(
    "\nsummary (render-site file sets; only graph-resolved symbols are scored)",
  );
  console.log(
    "corpus    symbols  scored  MATCH  MISSING  EXTRA  PARTIAL  | usage MATCH/MISSING/EXTRA/PARTIAL | graph/3p/unres",
  );
  for (const report of reports) {
    const counts = report.classifications;
    const usage = report.usageClassifications;
    const resolution = report.resolutionCounts;
    const scored = resolution.graph;
    console.log(
      `${report.corpus.padEnd(9)} ${String(report.symbolCount).padStart(7)} ${String(
        scored,
      ).padStart(7)} ${String(counts.MATCH).padStart(6)} ${String(
        counts["GRAPH-MISSING"],
      ).padStart(8)} ${String(counts["GRAPH-EXTRA"]).padStart(6)} ${String(
        counts.PARTIAL,
      ).padStart(8)}  | ${usage.MATCH}/${usage["GRAPH-MISSING"]}/${usage["GRAPH-EXTRA"]}/${usage.PARTIAL} | ${resolution.graph}/${resolution["third-party"]}/${resolution.unresolved}`,
    );
    const excluded = report.symbolCount - scored;
    if (excluded > 0) {
      const excludedCounts = report.excludedClassifications;
      console.log(
        `${" ".repeat(9)} excluded ${excluded}: would have scored MATCH/MISSING/EXTRA/PARTIAL = ${excludedCounts.MATCH}/${excludedCounts["GRAPH-MISSING"]}/${excludedCounts["GRAPH-EXTRA"]}/${excludedCounts.PARTIAL}`,
      );
    }
  }
}

function printTopDisagreements(reports: CorpusReport[]): void {
  const disagreements = reports
    .flatMap((report) => report.records)
    .filter(
      (record) =>
        record.classification !== "MATCH" && record.resolution === "graph",
    )
    .sort(
      (a, b) =>
        b.missingRenderFiles.length +
          b.extraRenderFiles.length -
          (a.missingRenderFiles.length + a.extraRenderFiles.length) ||
        a.corpus.localeCompare(b.corpus) ||
        a.symbol.localeCompare(b.symbol),
    )
    .slice(0, 10);

  console.log("\ntop render disagreements (symbol resolved by the graph)");
  if (disagreements.length === 0) {
    console.log("none: every resolved symbol matched the oracle render set");
  } else {
    for (const record of disagreements) {
      const missing = record.missingRenderFiles.slice(0, 3);
      const extra = record.extraRenderFiles.slice(0, 3);
      const detail: string[] = [];
      if (missing.length > 0) {
        detail.push(
          `missing ${record.missingRenderFiles.length}: ${missing.join(", ")}${
            record.missingRenderFiles.length > missing.length ? ", ..." : ""
          }`,
        );
      }
      if (extra.length > 0) {
        detail.push(
          `extra ${record.extraRenderFiles.length}: ${extra.join(", ")}${
            record.extraRenderFiles.length > extra.length ? ", ..." : ""
          }`,
        );
      }
      console.log(
        `- ${record.corpus}/${record.symbol} [${record.classification}] ${detail.join(" | ")}`,
      );
      if (record.flags.length > 0) {
        console.log(`    flag: ${record.flags.join("; ")}`);
      }
    }
  }

  const excluded = reports
    .flatMap((report) => report.records)
    .filter((record) => record.resolution !== "graph")
    .sort(
      (a, b) =>
        b.oracleRenderFiles.length - a.oracleRenderFiles.length ||
        a.corpus.localeCompare(b.corpus) ||
        a.symbol.localeCompare(b.symbol),
    );
  const thirdParty = excluded.filter(
    (record) => record.resolution === "third-party",
  ).length;
  const unresolved = excluded.length - thirdParty;
  console.log(
    `\nexcluded from denominators (not graph misses): third-party=${thirdParty} unresolved=${unresolved}`,
  );
  for (const record of excluded.slice(0, 12)) {
    console.log(
      `- ${record.corpus}/${record.symbol} [${record.resolution}] oracle-renders=${record.oracleRenderFiles.length} (${record.resolutionDetail})`,
    );
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(SERVER_PATH)) {
    throw new Error(
      `Server build missing: ${SERVER_PATH}\nRun: pnpm --filter=@nexiq/server build`,
    );
  }
  for (const corpus of CORPORA) {
    if (!fs.existsSync(corpus.root)) {
      throw new Error(`Corpus missing: ${corpus.id} at ${corpus.root}`);
    }
  }

  const mcp = new McpRunner();
  await mcp.start(SERVER_PATH);
  const reports: CorpusReport[] = [];
  try {
    for (const corpus of CORPORA) {
      reports.push(await diffCorpus(corpus, mcp, options));
    }
  } finally {
    await mcp.stop();
  }

  printSummary(reports);
  printTopDisagreements(reports);

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const record = {
    version: 1,
    generatedAt: new Date().toISOString(),
    rebuild: options.rebuild,
    symbolLimit: SYMBOL_LIMIT,
    notes: [
      "classification compares corpus-relative render-site file sets",
      "usageClassification compares get_symbol_info externalUsages with every word-bounded identifier occurrence; it is deliberately coarse",
      "oracle render tags are whole JSX tags, so Foo does not match FooBar or Foo.Sub",
      "resolution=third-party/unresolved records are excluded from MATCH/MISSING denominators and reported in resolutionCounts",
      "resolution=graph means the symbol has a corpus declaration, a local re-export, or graph output, so a disagreement is a real graph miss",
    ],
    corpora: reports,
  };
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outPath = path.join(RESULTS_DIR, `diff_${timestamp}.json`);
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2));
  console.log(`\nResults written to ${outPath}`);

  // The MCP child keeps the event loop alive after tool calls; exit explicitly.
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
