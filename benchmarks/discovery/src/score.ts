/**
 * Scoring for the `find_entity` discovery benchmark.
 *
 * A query scores against ranked results produced by a RankEngine:
 *  - top1Hit: the first result is a ground-truth entity
 *  - top5Hit: any result in the top 5 is a ground-truth entity
 *  - reciprocalRank: 1/rank of the first ground-truth hit (0 if none)
 *  - set ground truth additionally: coverage = |unique hits in top5 ∩ set| / |set|
 *
 * Matching is by entity NAME only (case-insensitive), because the engines in
 * this harness rank exports and the corpus ground truth names exported
 * identifiers. filePath/kind/packageName are carried through for reporting.
 */

export interface RankedResult {
	name: string;
	filePath: string;
	kind: string;
	packageName: string;
}

export interface QueryScore {
	top1Hit: boolean;
	top5Hit: boolean;
	reciprocalRank: number;
	/** fraction of the ground-truth set found in the top 5; null for list ground truth */
	coverage: number | null;
	resultsReturned: number;
	tokenCostApprox: number;
	firstHitName: string | null;
	firstHitRank: number | null;
}

export interface CorpusScore {
	top1Rate: number;
	top5Rate: number;
	mrr: number;
	avgCoverage: number | null;
	avgResultsReturned: number;
	avgTokenCostApprox: number;
}

/**
 * Approximate token cost of a query: a fixed overhead per returned result
 * (a serialized name + path + kind + package ≈ 10 tokens each). The scoring
 * harness does not yet measure real token counts.
 */
export const TOKEN_COST_PER_RESULT = 10;

export function scoreQuery(
	results: RankedResult[],
	groundTruth: string[] | { set: string[] },
): QueryScore {
	const names = Array.isArray(groundTruth) ? groundTruth : groundTruth.set;
	const expected = new Set(names.map((n) => n.toLowerCase()));
	const top = results.slice(0, 5);

	let firstHitRank: number | null = null;
	let firstHitName: string | null = null;
	for (let i = 0; i < top.length; i++) {
		if (expected.has(top[i].name.toLowerCase())) {
			firstHitRank = i + 1;
			firstHitName = top[i].name;
			break;
		}
	}

	const top1Hit = firstHitRank === 1;
	const top5Hit = firstHitRank !== null;

	let coverage: number | null = null;
	if (!Array.isArray(groundTruth) && top5Hit) {
		const hitNames = new Set(
			top.filter((r) => expected.has(r.name.toLowerCase())).map((r) => r.name.toLowerCase()),
		);
		coverage = hitNames.size / expected.size;
	}

	return {
		top1Hit,
		top5Hit,
		reciprocalRank: firstHitRank === null ? 0 : 1 / firstHitRank,
		coverage,
		resultsReturned: results.length,
		tokenCostApprox: TOKEN_COST_PER_RESULT * results.length,
		firstHitName,
		firstHitRank,
	};
}

export function aggregate(scores: QueryScore[]): CorpusScore {
	const n = scores.length || 1;
	const withCoverage = scores.filter((s) => s.coverage !== null);
	return {
		top1Rate: scores.filter((s) => s.top1Hit).length / n,
		top5Rate: scores.filter((s) => s.top5Hit).length / n,
		mrr: scores.reduce((acc, s) => acc + s.reciprocalRank, 0) / n,
		avgCoverage:
			withCoverage.length === 0
				? null
				: withCoverage.reduce((acc, s) => acc + (s.coverage ?? 0), 0) / withCoverage.length,
		avgResultsReturned: scores.reduce((acc, s) => acc + s.resultsReturned, 0) / n,
		avgTokenCostApprox: scores.reduce((acc, s) => acc + s.tokenCostApprox, 0) / n,
	};
}
