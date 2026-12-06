/**
 * Throwaway scorecard comparator: baseline.json vs find_entity.json.
 * Usage: node benchmarks/discovery/src/compare.ts [baseline.json] [find_entity.json]
 */
import fs from "node:fs";

interface QScore {
	top1Hit: boolean;
	top5Hit: boolean;
	reciprocalRank: number;
	coverage: number | null;
	resultsReturned: number;
	firstHitName: string | null;
	firstHitRank: number | null;
}
interface QEntry {
	id: string;
	category: string;
	query: string;
	groundTruth: string[] | { set: string[] };
	score: QScore;
	results: Array<{ name: string }>;
}
interface Report {
	engine: string;
	categories: Array<{
		category: string;
		queries: number;
		top1: number;
		top5: number;
		mrr: number;
		avgCoverage: number | null;
		avgResultsReturned: number;
	}>;
	total: {
		top1Rate: number;
		top5Rate: number;
		mrr: number;
		avgCoverage: number | null;
		avgResultsReturned: number;
	};
	perQuery: QEntry[];
}

const [baselinePath, findPath] = process.argv.slice(2);
const baseline: Report = JSON.parse(
	fs.readFileSync(baselinePath ?? "benchmarks/results/discovery/baseline.json", "utf8"),
);
const find: Report = JSON.parse(
	fs.readFileSync(findPath ?? "benchmarks/results/discovery/find_entity.json", "utf8"),
);

const baseById = new Map(baseline.perQuery.map((q) => [q.id, q]));
const findById = new Map(find.perQuery.map((q) => [q.id, q]));

// ── category table ────────────────────────────────────────────────────────────
const categories = [...new Set(find.perQuery.map((q) => q.category))];
console.log(`engine          | category       | q | top1  | top5  | MRR   | avgRes | cov`);
console.log(`----------------+----------------+---+-------+-------+-------+--------+------`);
for (const rep of [baseline, find]) {
	for (const cat of [...categories, "TOTAL"]) {
		const rows =
			cat === "TOTAL" ? rep.perQuery : rep.perQuery.filter((q) => q.category === cat);
		const n = rows.length;
		if (n === 0) continue;
		const top1 = rows.filter((q) => q.score.top1Hit).length / n;
		const top5 = rows.filter((q) => q.score.top5Hit).length / n;
		const mrr = rows.reduce((a, q) => a + q.score.reciprocalRank, 0) / n;
		const covRows = rows.filter((q) => q.score.coverage !== null);
		const cov = covRows.length
			? covRows.reduce((a, q) => a + (q.score.coverage ?? 0), 0) / covRows.length
			: null;
		const avgRes = rows.reduce((a, q) => a + q.score.resultsReturned, 0) / n;
		console.log(
			`${rep.engine.padEnd(15)} | ${cat.padEnd(14)} | ${String(n).padStart(2)} | ` +
				`${(top1 * 100).toFixed(0).padStart(4)}% | ${(top5 * 100).toFixed(0).padStart(4)}% | ` +
				`${mrr.toFixed(3).padStart(5)} | ${avgRes.toFixed(1).padStart(6)} | ` +
				(cov === null ? "  n/a " : cov.toFixed(2).padStart(5)),
		);
	}
}

// ── flips and regressions ─────────────────────────────────────────────────────
const gtNames = (gt: QEntry["groundTruth"]): string[] =>
	Array.isArray(gt) ? gt : gt.set;

console.log("\n=== FLIPS (baseline miss -> find_entity top5 hit) ===");
for (const [id, f] of findById) {
	const b = baseById.get(id);
	if (!b) continue;
	if (!b.score.top5Hit && f.score.top5Hit) {
		console.log(
			`${id} [${f.category}] "${f.query}" gt=${JSON.stringify(gtNames(f.groundTruth))} ` +
				`baseline: ${b.score.firstHitName ?? "miss"}@${b.score.firstHitRank ?? "-"} -> ` +
				`find_entity: ${f.score.firstHitName}@${f.score.firstHitRank} (rr ${b.score.reciprocalRank.toFixed(2)}->${f.score.reciprocalRank.toFixed(2)})`,
		);
	}
}

console.log("\n=== REGRESSIONS (baseline hit that find_entity lost or demoted) ===");
for (const [id, f] of findById) {
	const b = baseById.get(id);
	if (!b) continue;
	if (b.score.top5Hit && !f.score.top5Hit) {
		console.log(
			`${id} [${f.category}] "${f.query}" gt=${JSON.stringify(gtNames(f.groundTruth))} ` +
				`baseline: ${b.score.firstHitName}@${b.score.firstHitRank} -> find_entity: ${f.score.firstHitName ?? "MISS (not in top 25)"}@${f.score.firstHitRank ?? "-"}`,
		);
	} else if (b.score.top5Hit && f.score.top5Hit && f.score.reciprocalRank < b.score.reciprocalRank) {
		console.log(
			`${id} [${f.category}] "${f.query}" gt=${JSON.stringify(gtNames(f.groundTruth))} ` +
				`rank demoted: baseline #${b.score.firstHitRank} -> find_entity #${f.score.firstHitRank} (rr ${b.score.reciprocalRank.toFixed(2)}->${f.score.reciprocalRank.toFixed(2)})`,
		);
	}
}

console.log("\n=== per-query rank map (baseline rank -> find_entity rank, '-' = miss) ===");
for (const id of [...baseById.keys()]) {
	const b = baseById.get(id)!;
	const f = findById.get(id);
	const br = b.score.firstHitRank ?? "-";
	const fr = f ? (f.score.firstHitRank ?? "-") : "?";
	console.log(`${id} [${b.category.padEnd(14)}] "${b.query}"  ${br} -> ${fr}`);
}
