import type { McpRunner } from "../runner.js";
import { extract, getStructured } from "./extract.js";
import { toScoredResult } from "./scorer.js";
import type { Query, ScoredResult } from "./types.js";

/**
 * Layer 1: deterministic. Calls nexiq tools directly and scores their raw
 * output against hand-verified truth. No LLM is involved, so results are
 * reproducible across runs and machines.
 */
export async function runToolLayer(options: {
  queries: Query[];
  corpusRoot: (query: Query) => string;
  mcp: McpRunner;
}): Promise<ScoredResult[]> {
  const results: ScoredResult[] = [];

  for (const query of options.queries) {
    if (query.truth === null) continue;
    const root = options.corpusRoot(query);
    const args = { ...query.tool.args, projectPath: root };

    let structured: unknown;
    try {
      const result = await options.mcp.callTool(query.tool.name, args);
      structured = getStructured(result);
    } catch (error) {
      structured = {
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const predicted = extract(query.extractor, structured, root);
    const scored = toScoredResult(query, predicted, query.truth, structured);
    results.push(scored);

    console.log(
      `[tool] ${query.id} f1=${scored.f1.toFixed(2)} silent=${scored.silentMiss} predicted=${predicted.length} truth=${query.truth.length}`,
    );
  }

  return results;
}
