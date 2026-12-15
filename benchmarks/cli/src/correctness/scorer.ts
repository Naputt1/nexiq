import { asRecord, normalizePath } from "./extract.js";
import type {
  AggregateScore,
  ChainScore,
  ExtractorKind,
  Query,
  ScoredResult,
  SetScore,
  TokenSavings,
} from "./types.js";

export function scoreSet(predicted: string[], truth: string[]): SetScore {
  const predictedSet = new Set(predicted);
  const truthSet = new Set(truth);

  let tp = 0;
  for (const item of truthSet) {
    if (predictedSet.has(item)) tp += 1;
  }
  const fp = predictedSet.size - tp;
  const fn = truthSet.size - tp;

  const precision =
    predictedSet.size === 0 ? (truthSet.size === 0 ? 1 : 0) : tp / predictedSet.size;
  const recall = truthSet.size === 0 ? 1 : tp / truthSet.size;
  const f1 =
    precision + recall === 0
      ? 0
      : (2 * precision * recall) / (precision + recall);

  return { precision, recall, f1, tp, fp, fn };
}

export function scoreChain(
  predicted: string[],
  truth: string[],
): ChainScore {
  // A trace question asks for the chain from the target upward. Truth is the
  // required prefix: a prediction that keeps walking past it (to the app root)
  // still answers the question, so extra trailing ancestors are not penalized.
  let prefix = 0;
  while (prefix < truth.length && predicted[prefix] === truth[prefix]) prefix += 1;
  const exact = prefix === truth.length;
  const set = scoreSet(predicted.slice(0, truth.length), truth);
  const prefixRatio =
    truth.length === 0
      ? predicted.length === 0
        ? 1
        : 0
      : prefix / truth.length;

  return { ...set, exact, prefixRatio, f1: exact ? 1 : 0 };
}

/**
 * A tool output is "flagged" if it explicitly signals uncertainty or failure.
 * A partial or empty answer with no flag is a silent miss when recall < 1.
 */
export function hasIncompletenessSignal(
  structured: unknown,
  kind: ExtractorKind,
): boolean {
  if (typeof structured === "string") {
    return /not found|incomplete|error|unknown|no results|could not/i.test(
      structured,
    );
  }
  const record = asRecord(structured);
  if (!record) return false;
  for (const key of ["error", "hint", "warning", "incomplete", "truncated"]) {
    if (record[key]) return true;
  }
  // Server completeness contract: tools may report "partial" explicitly.
  if (record.completeness === "partial") return true;
  if (kind === "traceChain" && record.fieldFound === false) return true;
  return false;
}

export function toScoredResult(
  query: Pick<Query, "id" | "class" | "tag" | "extractor">,
  predicted: string[],
  truth: string[],
  structured: unknown,
): ScoredResult {
  const score =
    query.extractor === "traceChain"
      ? scoreChain(predicted, truth)
      : scoreSet(predicted, truth);
  const flagged = hasIncompletenessSignal(structured, query.extractor);

  return {
    queryId: query.id,
    class: query.class,
    tag: query.tag,
    predicted,
    truth,
    precision: score.precision,
    recall: score.recall,
    f1: score.f1,
    silentMiss: score.recall < 1 && !flagged,
    flagged,
  };
}

export function aggregate(scores: ScoredResult[]): AggregateScore {
  const hard = scores.filter((score) => score.tag !== "direct");
  const mean = (
    list: ScoredResult[],
    key: "f1" | "precision" | "recall",
  ): number =>
    list.length === 0
      ? 0
      : list.reduce((total, score) => total + score[key], 0) / list.length;

  const withLocal = scores.filter((score) => score.localTokens !== undefined);
  const withApi = scores.filter((score) => score.apiTotalTokens !== undefined);

  return {
    count: scores.length,
    macroF1: mean(scores, "f1"),
    macroPrecision: mean(scores, "precision"),
    macroRecall: mean(scores, "recall"),
    silentMissRate:
      scores.length === 0
        ? 0
        : scores.filter((score) => score.silentMiss).length / scores.length,
    hardMacroF1: mean(hard, "f1"),
    hardCount: hard.length,
    meanLocalTokens:
      withLocal.length === 0
        ? 0
        : withLocal.reduce((total, score) => total + (score.localTokens ?? 0), 0) /
          withLocal.length,
    meanApiTotalTokens:
      withApi.length === 0
        ? null
        : withApi.reduce(
            (total, score) => total + (score.apiTotalTokens ?? 0),
            0,
          ) / withApi.length,
    totalToolCalls: scores.reduce(
      (total, score) => total + (score.toolCalls ?? 0),
      0,
    ),
    meanSchemaTokensPerTurn: meanOptional(scores, "schemaTokensPerTurn"),
    meanToolResultTokens: meanOptional(scores, "toolResultTokens"),
    meanTurns: meanOptional(scores, "turns"),
  };
}

function meanOptional(
  scores: ScoredResult[],
  key: "schemaTokensPerTurn" | "toolResultTokens" | "turns",
): number {
  const present = scores.filter((score) => score[key] !== undefined);
  return present.length === 0
    ? 0
    : present.reduce((total, score) => total + (score[key] ?? 0), 0) /
        present.length;
}

const savingsPct = (nexiq: number, grep: number): number | null =>
  grep > 0 ? (1 - nexiq / grep) * 100 : null;

export function tokenSavings(
  nexiq: AggregateScore,
  grep: AggregateScore,
): TokenSavings {
  return {
    apiPct:
      nexiq.meanApiTotalTokens !== null && grep.meanApiTotalTokens !== null
        ? savingsPct(nexiq.meanApiTotalTokens, grep.meanApiTotalTokens)
        : null,
    localPct: savingsPct(nexiq.meanLocalTokens, grep.meanLocalTokens),
    callsPct: savingsPct(nexiq.totalToolCalls, grep.totalToolCalls),
  };
}

/** Agent-advantage gate. Single-trial macro-F1 advantage on 10 queries
 * swings ±0.15 from control-arm variance alone (VERDICT phases 15–17),
 * so below 3 trials the measurement is inconclusive rather than a
 * pass/fail; at ≥3 trials the bar is parity-or-better (>= threshold,
 * currently 0.0 in the truth passBar). */
export function evaluateAgentAdvantageGate(
  advantage: number,
  threshold: number,
  trials: number,
): { pass: boolean; inconclusive: boolean } {
  if (trials < 3) return { pass: false, inconclusive: true };
  return { pass: advantage >= threshold, inconclusive: false };
}

export function runScorerSelftest(): void {
  const assert = (condition: boolean, message: string): void => {
    if (!condition) throw new Error(`selftest failed: ${message}`);
  };

  const perfect = scoreSet(["a", "b"], ["a", "b"]);
  assert(perfect.f1 === 1, "perfect set should score 1");

  const partial = scoreSet(["a"], ["a", "b"]);
  assert(partial.recall === 0.5, "partial recall");
  assert(partial.precision === 1, "partial precision");

  const chain = scoreChain(["A@x", "B@y"], ["A@x", "B@y"]);
  assert(chain.exact && chain.f1 === 1, "exact chain");

  const wrongOrder = scoreChain(["B@y", "A@x"], ["A@x", "B@y"]);
  assert(!wrongOrder.exact && wrongOrder.f1 === 0, "out-of-order chain fails");

  const longer = scoreChain(["A@x", "B@y", "C@z"], ["A@x", "B@y"]);
  assert(longer.exact && longer.f1 === 1, "longer chain keeps the required prefix");
  assert(longer.precision === 1, "extra trailing ancestors are not false positives");

  const silent = hasIncompletenessSignal({ definitions: [] }, "usageFiles");
  assert(!silent, "clean empty result is a silent miss");

  const flagged = hasIncompletenessSignal({ hint: "symbol not found" }, "usageFiles");
  assert(flagged, "hint flags incompleteness");

  const flaggedPartial = hasIncompletenessSignal(
    { definitions: [], completeness: "partial", partialReason: "… may be incomplete" },
    "usageFiles",
  );
  assert(flaggedPartial, "completeness:'partial' flags incompleteness");

  const agg = aggregate([
    {
      queryId: "q1",
      class: "impact",
      tag: "direct",
      predicted: [],
      truth: [],
      precision: 1,
      recall: 1,
      f1: 1,
      silentMiss: false,
      flagged: false,
    },
    {
      queryId: "q2",
      class: "impact",
      tag: "alias",
      predicted: [],
      truth: ["x"],
      precision: 0,
      recall: 0,
      f1: 0,
      silentMiss: true,
      flagged: false,
    },
  ]);
  assert(agg.hardMacroF1 === 0, "hard subset excludes direct");
  assert(agg.hardCount === 1, "hard subset count tracks non-direct queries");
  assert(aggregate([]).hardCount === 0, "empty subset has no hard queries");
  assert(agg.silentMissRate === 0.5, "silent miss rate");
  assert(agg.meanApiTotalTokens === null, "no recorded API usage -> null mean");
  assert(agg.meanLocalTokens === 0, "no recorded local tokens -> 0 mean");
  assert(agg.totalToolCalls === 0, "no recorded tool calls -> 0");
  assert(agg.meanSchemaTokensPerTurn === 0, "no recorded schema tokens -> 0");
  assert(agg.meanToolResultTokens === 0, "no recorded result tokens -> 0");
  assert(agg.meanTurns === 0, "no recorded turns -> 0");

  const tokenAgg = (local: number, api: number | undefined, calls: number) =>
    aggregate([
      {
        queryId: "qt",
        class: "impact",
        tag: "direct",
        predicted: [],
        truth: [],
        precision: 1,
        recall: 1,
        f1: 1,
        silentMiss: false,
        flagged: false,
        localTokens: local,
        ...(api !== undefined ? { apiTotalTokens: api } : {}),
        toolCalls: calls,
      },
    ]);
  const cheap = tokenAgg(400, 500, 5);
  const pricey = tokenAgg(1000, 1000, 10);
  assert(cheap.meanLocalTokens === 400, "mean local tokens");
  assert(cheap.meanApiTotalTokens === 500, "mean api tokens");
  assert(pricey.totalToolCalls === 10, "total tool calls");

  const decomposed = aggregate([
    {
      queryId: "qd",
      class: "impact",
      tag: "direct",
      predicted: [],
      truth: [],
      precision: 1,
      recall: 1,
      f1: 1,
      silentMiss: false,
      flagged: false,
      localTokens: 100,
      toolCalls: 3,
      schemaTokensPerTurn: 200,
      toolResultTokens: 300,
      turns: 4,
    },
  ]);
  assert(decomposed.meanSchemaTokensPerTurn === 200, "mean schema tokens");
  assert(decomposed.meanToolResultTokens === 300, "mean result tokens");
  assert(decomposed.meanTurns === 4, "mean turns");
  const savings = tokenSavings(cheap, pricey);
  assert(savings.apiPct === 50, "api savings 50%");
  assert(savings.localPct === 60, "local savings 60%");
  assert(savings.callsPct === 50, "calls savings 50%");
  assert(
    tokenSavings(tokenAgg(400, undefined, 5), pricey).apiPct === null,
    "missing api usage -> null api savings",
  );

  assert(
    normalizePath("/src/App.tsx", "/root") === "src/App.tsx",
    "leading slash is stripped from root-relative paths",
  );
  assert(
    normalizePath("/root/src/App.tsx", "/root") === "src/App.tsx",
    "corpus-root prefix is stripped",
  );

  const gate1 = evaluateAgentAdvantageGate(0.5, 0, 1);
  assert(!gate1.pass && gate1.inconclusive, "1-trial advantage is inconclusive");
  const gate3 = evaluateAgentAdvantageGate(0.05, 0, 3);
  assert(gate3.pass && !gate3.inconclusive, "3-trial parity passes");
  const gateNeg = evaluateAgentAdvantageGate(-0.1, 0, 3);
  assert(!gateNeg.pass && !gateNeg.inconclusive, "3-trial deficit fails");

  console.log("scorer selftest: OK");
}
