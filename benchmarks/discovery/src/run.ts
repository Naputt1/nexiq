/**
 * Runs the `find_entity` discovery benchmark corpus against an engine.
 *
 * Usage:
 *   node benchmarks/discovery/src/run.ts --engine baseline [--fixture <dir>] [--out <file>] [--category <name>]
 *   node benchmarks/discovery/src/run.ts --engine <module.ts> [--fixture <dir>] [--out <file>]
 *
 * --engine baseline uses only what exists today (workspace export index in the
 * fixture's analysed .nexiq sqlite; grep fallback if no DB). Any other value is
 * treated as a path to a JS/TS module that default-exports
 *   createEngine(projectPath: string): Promise<RankEngine>
 *
 * Exit code is always 0 when the run completes — misses are data, not errors.
 */

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import type { CorpusQuery, CorpusCategory } from "./corpus.ts";
import { corpus, CATEGORIES, groundTruthNames } from "./corpus.ts";
import type { RankedResult, QueryScore, CorpusScore } from "./score.ts";
import { scoreQuery, aggregate, TOKEN_COST_PER_RESULT } from "./score.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");

export interface RankEngine {
	rank(query: string): Promise<RankedResult[]>;
}

export interface EngineFactory {
	(projectPath: string): Promise<RankEngine>;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

interface CliArgs {
	engine: string;
	fixture?: string;
	out?: string;
	category?: string;
}

function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = { engine: "baseline" };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const eqIndex = arg.indexOf("=");
		const key = eqIndex > 2 ? arg.slice(0, eqIndex) : arg;
		const next = () => (eqIndex > 2 ? arg.slice(eqIndex + 1) : argv[++i]);
		switch (key) {
			case "--engine":
				args.engine = next();
				break;
			case "--fixture":
				args.fixture = next();
				break;
			case "--out":
				args.out = next();
				break;
			case "--category":
				args.category = next();
				break;
			default:
				console.error(`Unknown argument: ${key}`);
				process.exit(2);
		}
	}
	return args;
}

/**
 * The `large` fixture lives in the main checkout, not in worktrees. Prefer an
 * explicit --fixture / NEXIQ_BENCH_FIXTURE, then the repo root, then the main
 * checkout beside the worktree.
 */
function resolveFixture(explicit?: string): string {
	const candidates = [
		explicit ?? process.env.NEXIQ_BENCH_FIXTURE,
		path.join(REPO_ROOT, "benchmarks/projects/large"),
		"/Users/naputt/code/nexiq/nexiq/benchmarks/projects/large",
	].filter((c): c is string => Boolean(c));
	for (const c of candidates) {
		if (fs.existsSync(c)) {
			return c;
		}
	}
	throw new Error(`Fixture not found; tried: ${candidates.join(", ")}`);
}

// ── sqlite open (better-sqlite3 if importable, else node:sqlite) ─────────────

interface SimpleDb {
	prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

async function openDatabase(file: string): Promise<SimpleDb> {
	try {
		const mod = await import("better-sqlite3");
		const Database = (mod.default ?? mod) as new (
			file: string,
			options?: { readonly?: boolean },
		) => SimpleDb;
		return new Database(file, { readonly: true });
	} catch {
		// better-sqlite3 is a workspace-package dep, not a repo-root dep.
		const { DatabaseSync } = await import("node:sqlite");
		return new DatabaseSync(file, { readOnly: true });
	}
}

interface WorkspaceIndex {
	kind: "sqlite";
	db: SimpleDb;
}

async function findWorkspaceIndex(projectPath: string): Promise<WorkspaceIndex | null> {
	const cacheDir = path.join(projectPath, ".nexiq/cache");
	if (!fs.existsSync(cacheDir)) {
		return null;
	}
	const files = fs
		.readdirSync(cacheDir)
		.filter((f) => f.endsWith(".sqlite"))
		.sort();
	for (const f of files) {
		const file = path.join(cacheDir, f);
		try {
			const db = await openDatabase(file);
			const tables = (db.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'package_export_index'",
			).all() as Array<{ name: string }>).map((r) => r.name);
			if (tables.includes("package_export_index")) {
				return { kind: "sqlite", db };
			}
		} catch {
			// unreadable / not a sqlite file — try the next one
		}
	}
	return null;
}

// ── baseline engine ──────────────────────────────────────────────────────────

const STOP_WORDS = new Set(["the", "a", "an", "that", "which", "for", "of", "to", "and", "with", "is", "are", "shows", "while"]);

const MAX_RESULTS = 50;

/**
 * npm-style baseline, deliberately weak:
 *   1. case-insensitive exact match on export_name
 *   2. LIKE '%q%' on export_name
 *   3. token pattern: stopwords dropped, tokens joined with % (order kept)
 *   4. each token individually as '%token%'
 * No kind filter, no scoring, results capped.
 */
async function createBaselineEngine(projectPath: string): Promise<RankEngine> {
	const index = await findWorkspaceIndex(projectPath);
	if (index) {
		return {
			rank: async (query: string) => {
				const q = query.toLowerCase();
				const rows = (index.db.prepare(
					`SELECT export_name, file_path, export_kind, package_name
					 FROM package_export_index
					 WHERE lower(export_name) = ?
					    OR lower(export_name) LIKE ?
					 LIMIT ${MAX_RESULTS}`,
				).all(q, `%${q}%`) as Array<{
					export_name: string;
					file_path: string;
					export_kind: string;
					package_name: string;
				}>);
				if (rows.length > 0) {
					return rows.map(toRanked);
				}
				const tokens = query
					.toLowerCase()
					.split(/[^a-z0-9]+/)
					.filter((t) => t && !STOP_WORDS.has(t));
				if (tokens.length === 0) {
					return [];
				}
				const pattern = `%${tokens.join("%")}%`;
				const tokenRows = (index.db.prepare(
					`SELECT export_name, file_path, export_kind, package_name
					 FROM package_export_index
					 WHERE lower(export_name) LIKE ?
					 LIMIT ${MAX_RESULTS}`,
				).all(pattern) as Array<{
					export_name: string;
					file_path: string;
					export_kind: string;
					package_name: string;
				}>);
				if (tokenRows.length > 0) {
					return tokenRows.map(toRanked);
				}
				const merged: RankedResult[] = [];
				const seen = new Set<string>();
				for (const token of tokens) {
					const hits = (index.db.prepare(
						`SELECT export_name, file_path, export_kind, package_name
						 FROM package_export_index
						 WHERE lower(export_name) LIKE ?
						 ORDER BY length(export_name)
						 LIMIT 10`,
					).all(`%${token}%`) as Array<{
						export_name: string;
						file_path: string;
						export_kind: string;
						package_name: string;
					}>);
					for (const h of hits) {
						const key = `${h.export_name}@${h.file_path}`;
						if (!seen.has(key)) {
							seen.add(key);
							merged.push(toRanked(h));
						}
					}
				}
				return merged.slice(0, MAX_RESULTS);
			},
		};
	}

	// No analysed sqlite: grep the fixture sources for the tokens and report
	// the first hits, converting file basenames into identifier candidates.
	return {
		rank: async (query: string) => {
			const tokens = query
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.filter((t) => t && !STOP_WORDS.has(t));
			if (tokens.length === 0) {
				return [];
			}
			const results: RankedResult[] = [];
			for (const token of tokens) {
				let out: string;
				try {
					out = execFileSync(
						"rg",
						[
							"-il",
							"--glob", "**/*.{ts,tsx,js,jsx}",
							"--glob", "!**/node_modules/**",
							"--glob", "!**/*.test.*",
							token,
							".",
						],
						{ cwd: projectPath, maxBuffer: 64 * 1024 * 1024 },
					).toString();
				} catch {
					continue; // no match
				}
				for (const file of out.split("\n").filter(Boolean).slice(0, 10)) {
					const base = path.basename(file).replace(/\.(t|j)sx?$/, "").replace(/\.test$/, "");
					const candidate = base
						.split(/[^a-zA-Z0-9]+/)
						.filter(Boolean)
						.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
						.join("");
					if (!candidate) {
						continue;
					}
					results.push({
						name: candidate,
						filePath: path.join(projectPath, file),
						kind: "unknown",
						packageName: "",
					});
				}
			}
			return results.slice(0, MAX_RESULTS);
		},
	};
}

function toRanked(r: {
	export_name: string;
	file_path: string;
	export_kind: string;
	package_name: string;
}): RankedResult {
	return {
		name: r.export_name,
		filePath: r.file_path,
		kind: r.export_kind,
		packageName: r.package_name,
	};
}

// ── server engine loader ─────────────────────────────────────────────────────

async function loadServerEngine(enginePath: string, projectPath: string): Promise<RankEngine> {
	const mod = await import(pathToFileURL(path.resolve(enginePath)).href);
	const factory = mod.default as EngineFactory | undefined;
	if (typeof factory !== "function") {
		throw new Error(
			`Engine module must default-export createEngine(projectPath: string): Promise<RankEngine> — got ${typeof factory}`,
		);
	}
	return factory(projectPath);
}

// ── reporting ────────────────────────────────────────────────────────────────

interface CategoryReport {
	category: CorpusCategory;
	queries: number;
	top1: number;
	top5: number;
	mrr: number;
	avgCoverage: number | null;
	avgResultsReturned: number;
}

interface RunReport {
	engine: string;
	projectPath: string;
	groundTruthSource: string;
	tokenCostModel: string;
	categories: CategoryReport[];
	total: CorpusScore;
	perQuery: Array<{
		id: string;
		category: CorpusCategory;
		query: string;
		groundTruth: string[];
		score: QueryScore;
		results: RankedResult[];
	}>;
}

function pct(n: number): string {
	return `${(n * 100).toFixed(0)}%`;
}

function printTable(engine: string, reports: CategoryReport[], total: CorpusScore): void {
	const header = ["engine", "category", "queries", "top1", "top5", "MRR", "avg results", "avg coverage"];
	const rows: string[][] = reports.map((r) => [
		engine,
		r.category,
		String(r.queries),
		pct(r.top1),
		pct(r.top5),
		r.mrr.toFixed(3),
		r.avgResultsReturned.toFixed(1),
		r.avgCoverage === null ? "—" : r.avgCoverage.toFixed(2),
	]);
	rows.push([
		engine,
		"TOTAL",
		String(reports.reduce((a, r) => a + r.queries, 0)),
		pct(total.top1Rate),
		pct(total.top5Rate),
		total.mrr.toFixed(3),
		total.avgResultsReturned.toFixed(1),
		total.avgCoverage === null ? "—" : total.avgCoverage.toFixed(2),
	]);
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
	const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join(" | ");
	console.log(line(header));
	console.log(widths.map((w) => "-".repeat(w)).join("-+-"));
	for (const row of rows) {
		console.log(line(row));
	}
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const projectPath = resolveFixture(args.fixture);
	let engine: RankEngine;
	let engineName: string;

	if (args.engine === "baseline") {
		engine = await createBaselineEngine(projectPath);
		engineName = "baseline";
	} else {
		engine = await loadServerEngine(args.engine, projectPath);
		engineName = path.basename(args.engine, path.extname(args.engine));
	}

	const queries: CorpusQuery[] = args.category
		? corpus.filter((q) => q.category === args.category)
		: corpus;
	if (queries.length === 0) {
		throw new Error(`No corpus queries for category: ${args.category}`);
	}

	const perQuery: RunReport["perQuery"] = [];
	const byCategory = new Map<CorpusCategory, QueryScore[]>();
	for (const q of queries) {
		const results = await engine.rank(q.query);
		const score = scoreQuery(results, q.groundTruth);
		perQuery.push({
			id: q.id,
			category: q.category,
			query: q.query,
			groundTruth: groundTruthNames(q.groundTruth),
			score,
			results,
		});
		const list = byCategory.get(q.category) ?? [];
		list.push(score);
		byCategory.set(q.category, list);
	}

	const reports: CategoryReport[] = CATEGORIES.filter((c) => byCategory.has(c)).map((category) => {
		const agg = aggregate(byCategory.get(category)!);
		return {
			category,
			queries: byCategory.get(category)!.length,
			top1: agg.top1Rate,
			top5: agg.top5Rate,
			mrr: agg.mrr,
			avgCoverage: agg.avgCoverage,
			avgResultsReturned: agg.avgResultsReturned,
		};
	});
	const total = aggregate([...byCategory.values()].flat());

	printTable(engineName, reports, total);

	if (args.out) {
		const report: RunReport = {
			engine: engineName,
			projectPath,
			groundTruthSource:
				"fixture source scan + analysed workspace export index (.nexiq/cache/*.sqlite, table package_export_index)",
			tokenCostModel: `${TOKEN_COST_PER_RESULT} tokens per returned result (approximation)`,
			categories: reports,
			total,
			perQuery,
		};
		fs.mkdirSync(path.dirname(args.out), { recursive: true });
		fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n");
		console.log(`\nJSON report written to ${args.out}`);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
