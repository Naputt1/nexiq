/**
 * Engine adapter for the find_entity discovery benchmark, wrapping the landed
 * `ProjectManager.searchEntities` (tiered matcher), plus a `--bench` mode that
 * measures FTS5-decision latency on the real `large` fixture.
 *
 * Scorecard mode (used by run.ts): default-exported
 *   createEngine(projectPath): Promise<{ rank(query): Promise<RankedResult[]> }>
 * — searchEntities is called with NO kinds filter (the engine must not get
 * ground-truth hints), limit 25, import entities excluded by searchEntities
 * itself. Results are mapped to { name, filePath, kind, packageName }.
 *
 * Latency mode: `node benchmarks/discovery/src/engine-server.ts --bench`
 * (or --bench --fixture <dir> --reps 20). Warm-opens the project once (the
 * first call pays the project-open cost — reported separately), then for each
 * probe query runs one untimed warm call followed by N timed reps, reporting
 * p50/p95/max. Coarse timing splits (SQL prefilter time + row counts via a
 * read-only mirror connection, ranker time = total - SQL) are added HERE, not
 * in projectManager.
 *
 * Run from the worktree root; the fixture lives in the main checkout:
 *   node benchmarks/discovery/src/engine-server.ts --bench
 */

import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ProjectManager } from "../../../packages/server/dist/index.js";

// ── shared types ─────────────────────────────────────────────────────────────

export interface RankedResult {
	name: string;
	filePath: string;
	kind: string;
	packageName: string;
}

export interface RankEngine {
	rank(query: string): Promise<RankedResult[]>;
}

type SearchEntitiesResult = Awaited<
	ReturnType<ProjectManager["searchEntities"]>
>;

function toRanked(result: SearchEntitiesResult): RankedResult[] {
	return result.matches.map((m) => ({
		name: m.name,
		filePath: m.filePath,
		kind: m.kind,
		packageName: m.packageName,
	}));
}

// ── scorecard engine (run.ts interface) ──────────────────────────────────────

export default async function createEngine(
	projectPath: string,
): Promise<RankEngine> {
	const projectManager = new ProjectManager();
	return {
		rank: async (query: string): Promise<RankedResult[]> => {
			const result = await projectManager.searchEntities(projectPath, query, {
				// kinds deliberately UNSET: the corpus queries are type-descriptive,
				// but passing a kind filter would leak ground truth into the engine.
				limit: 25,
			});
			return toRanked(result);
		},
	};
}

// ── latency bench (--bench) ──────────────────────────────────────────────────

const BENCH_QUERIES: Array<{ query: string; note: string }> = [
	{ query: "po", note: "2-char" },
	{ query: "ton", note: "3-char common substring" },
	{ query: "bar", note: "single common token" },
	{ query: "side nav", note: "token pair" },
	{ query: "sidebr", note: "garbled" },
	{ query: "e", note: "1-char exact probe (only exact/case tiers expected)" },
];

const REALISTIC = BENCH_QUERIES.slice(0, 5).map((q) => q.query);

interface QueryTiming {
	query: string;
	note: string;
	p50: number;
	p95: number;
	max: number;
	mean: number;
	packages: number;
	entitiesReached: number;
	results: number;
}

interface PrefilterDiag {
	query: string;
	db: string;
	sqlP50: number;
	prefilterRows: number;
	distinctEntities: number;
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx]!;
}

/**
 * Replicates getProjectStoragePaths for a non-multi, non-subProject open
 * (same logic as searchEntities.test.ts) so the bench can open read-only
 * mirror connections to exactly the DBs searchEntities fans out over.
 */
function centralWorkspaceDbPath(root: string): string {
	const pathHash = crypto.createHash("sha256").update(root).digest("hex").slice(0, 8);
	const safeBaseName = path.basename(root).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);
	return path.join(root, ".nexiq", "cache", `${safeBaseName}-${pathHash}.sqlite`);
}

/** Replicates the root package DB redirect path from _openProjectInternal. */
function rootPackageDbPath(root: string): string {
	return path.join(root, ".nexiq", "packages", `${root.replace(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`);
}

// ── prefilter replication (copied from projectManager.ts + entityMatcher.ts;
//    the originals are NOT modified — this is for timing splits only) ─────────

const isUpper = (ch: string) => ch >= "A" && ch <= "Z";
const isLower = (ch: string) => ch >= "a" && ch <= "z";
const isDigit = (ch: string) => ch >= "0" && ch <= "9";
const isAlnum = (ch: string) => isUpper(ch) || isLower(ch) || isDigit(ch);

function splitBoundaryTokens(value: string): string[] {
	const tokens: string[] = [];
	let current = "";
	for (let i = 0; i < value.length; i++) {
		const ch = value[i]!;
		const prev = i > 0 ? value[i - 1]! : "";
		const next = i + 1 < value.length ? value[i + 1]! : "";
		const atBoundary =
			!isAlnum(ch) ||
			(isUpper(ch) && isLower(prev)) ||
			(isUpper(ch) && isUpper(prev) && (isLower(next) || isDigit(next)));
		if (atBoundary && current) {
			tokens.push(current.toLowerCase());
			current = "";
		}
		if (isAlnum(ch)) {
			current += ch;
		}
	}
	if (current) {
		tokens.push(current.toLowerCase());
	}
	return tokens;
}

function normalizeEntityName(name: string): string {
	return splitBoundaryTokens(name).join("");
}

function escapeLikeLiteral(value: string): string {
	return value.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

interface Prefilter {
	clause: string;
	params: string[];
}

function buildEntityPrefilter(query: string, maxLevenshtein: number): Prefilter {
	const trimmed = query.trim();
	const params = new Set<string>();
	if (trimmed) {
		params.add(`%${escapeLikeLiteral(trimmed.toLowerCase())}%`);
	}
	const norm = normalizeEntityName(trimmed).toLowerCase();
	if (norm.length >= 2) {
		const maxPairDistance = Math.max(1, maxLevenshtein + 1);
		for (let i = 0; i < norm.length - 1; i++) {
			for (let j = i + 1; j < norm.length && j - i <= maxPairDistance; j++) {
				for (let gap = 0; gap <= maxLevenshtein; gap++) {
					params.add(`%${escapeLikeLiteral(norm[i]!)}${"_".repeat(gap)}${escapeLikeLiteral(norm[j]!)}%`);
				}
			}
		}
	}
	const patternList = [...params];
	const clause = patternList.map(() => `e.name LIKE ? ESCAPE '\\'`).join(" OR ");
	return { clause, params: patternList };
}

// ── bench main ───────────────────────────────────────────────────────────────

interface MirrorDb {
	label: string;
	path: string;
}

/** DBs searchEntities would fan out over: root package DB + existing workspace package DBs.
 *
 * NOTE: the central cache DB's workspace_packages rows are stale (they point at
 * a deleted worktree) — the runtime fan-out uses the analyser's filesystem
 * package discovery, whose DB paths are `.nexiq/packages/<mangled(path)>.sqlite`
 * for the root + each workspace package. Mirror that layout here via a prefix
 * glob on the root path's mangled name.
 */
async function discoverDbs(projectPath: string): Promise<MirrorDb[]> {
	const dbs: MirrorDb[] = [];
	const rootDbPath = rootPackageDbPath(projectPath);
	if (fs.existsSync(rootDbPath)) {
		dbs.push({ label: "root", path: rootDbPath });
	}
	const packagesDir = path.join(projectPath, ".nexiq", "packages");
	const prefix = projectPath.replace(/[^a-zA-Z0-9_-]/g, "_") + "_packages_";
	if (fs.existsSync(packagesDir)) {
		for (const entry of fs.readdirSync(packagesDir)) {
			if (!entry.startsWith(prefix) || !entry.endsWith(".sqlite")) continue;
			const full = path.join(packagesDir, entry);
			if (!fs.existsSync(full)) continue;
			const pkgLabel = entry
				.slice(prefix.length, -".sqlite".length)
				.split("_packages_")
				.pop();
			dbs.push({ label: `pkg:${pkgLabel}`, path: full });
		}
	}
	return dbs;
}

/** Replicates the CURRENT searchEntities prefilter choice (projectManager.ts):
 * 1-char queries take the equality fast path; otherwise the LIKE prefilter at
 * bound 3 when the normalized query length is >= 12, else the classic bound 2. */
function replicatePrefilter(query: string): Prefilter {
	const norm = normalizeEntityName(query.trim());
	if (norm.length <= 1) {
		return {
			clause: "e.name = ? OR lower(e.name) = lower(?)",
			params: [query.trim(), query.trim().toLowerCase()],
		};
	}
	return buildEntityPrefilter(query, norm.length >= 12 ? 3 : 2);
}

const searchSql = (clause: string) => `
	SELECT e.id, e.kind, e.name, e.line, e."column", e.data_json,
	       f.path as file,
	       ex.name as export_name, ex.is_default as export_is_default
	FROM entities e
	JOIN scopes sc ON e.scope_id = sc.id
	JOIN files f ON sc.file_id = f.id
	LEFT JOIN symbols s ON s.entity_id = e.id
	LEFT JOIN exports ex ON ex.symbol_id = s.id
	WHERE e.kind != 'import'
	  AND (${clause})
`;

async function runBench(argv: string[]): Promise<void> {
	let fixture = "/Users/naputt/code/nexiq/nexiq/benchmarks/projects/large";
	let reps = 20;
	let only: string[] | null = null;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--fixture") fixture = argv[++i]!;
		else if (argv[i] === "--reps") reps = Number(argv[++i]);
		else if (argv[i] === "--only") only = argv[++i]!.split(",");
	}
	if (!fs.existsSync(fixture)) {
		throw new Error(`fixture not found: ${fixture}`);
	}
	const benchQueries = BENCH_QUERIES.filter(
		(q) => !only || only.includes(q.query),
	);

	console.error(`[bench] machine: 8-core Apple M3, 16 GB RAM, Node ${process.version}`);
	console.error(`[bench] fixture: ${fixture}`);

	const mirrorDbs = await discoverDbs(fixture);
	console.error(
		`[bench] fan-out DBs discoverable: ${mirrorDbs.map((d) => d.label).join(", ")}`,
	);

	const projectManager = new ProjectManager();

	// Open cost: the very first call pays project open (analysis worker spawn +
	// incremental fingerprint pass + DB handles). Measured once, separately.
	const openStart = performance.now();
	const openProbe = await projectManager.searchEntities(fixture, "e", { limit: 25 });
	const openCostMs = performance.now() - openStart;
	console.error(
		`[bench] open cost (first searchEntities call, incl. analysis worker): ${openCostMs.toFixed(0)} ms`,
	);

	// Snapshot fixture DB state so we can prove whether the open wrote to it.
	const dbStateAfterOpen = new Map<string, number>();
	for (const db of mirrorDbs) {
		if (fs.existsSync(db.path)) dbStateAfterOpen.set(db.path, fs.statSync(db.path).size);
	}

	const timings: QueryTiming[] = [];
	for (const { query, note } of benchQueries) {
		// One untimed warm call: opens package DB handles / statements.
		const warm = await projectManager.searchEntities(fixture, query, { limit: 25 });
		const samples: number[] = [];
		for (let i = 0; i < reps; i++) {
			const start = performance.now();
			await projectManager.searchEntities(fixture, query, { limit: 25 });
			samples.push(performance.now() - start);
		}
		samples.sort((a, b) => a - b);
		timings.push({
			query,
			note,
			p50: percentile(samples, 50),
			p95: percentile(samples, 95),
			max: samples[samples.length - 1]!,
			mean: samples.reduce((a, b) => a + b, 0) / samples.length,
			packages: warm.searched.packages,
			entitiesReached: warm.searched.entities,
			results: warm.matches.length,
		});
	}

	// Coarse timing splits: run the copied prefilter SQL over read-only mirror
	// connections to see how much of the total is the LIKE scan vs the ranker.
	const diags: PrefilterDiag[] = [];
	const { DatabaseSync } = await import("node:sqlite");
	for (const { query } of benchQueries) {
		const prefilter = replicatePrefilter(query);
		for (const db of mirrorDbs) {
			if (!fs.existsSync(db.path)) continue;
			try {
				const conn = new DatabaseSync(db.path, { readOnly: true });
				const sql = searchSql(prefilter.clause);
				const stmt = conn.prepare(sql);
				// Warm
				stmt.all(...prefilter.params);
				const times: number[] = [];
				for (let i = 0; i < 5; i++) {
					const start = performance.now();
					stmt.all(...prefilter.params);
					times.push(performance.now() - start);
				}
				times.sort((a, b) => a - b);
				const countStmt = conn.prepare(
					`SELECT COUNT(*) AS rows, COUNT(DISTINCT id) AS entities FROM (${sql})`,
				);
				const counts = countStmt.all(...prefilter.params)[0] as {
					rows: number;
					entities: number;
				};
				diags.push({
					query,
					db: db.label,
					sqlP50: percentile(times, 50),
					prefilterRows: Number(counts.rows),
					distinctEntities: Number(counts.entities),
				});
				conn.close();
			} catch (e) {
				console.error(`[bench] mirror diag failed on ${db.label} for "${query}": ${e}`);
			}
		}
	}

	// EXPLAIN QUERY PLAN for the worst realistic query on the root DB.
	const worstRealistic = [...timings]
		.filter((t) => REALISTIC.includes(t.query))
		.sort((a, b) => b.p95 - a.p95)[0];
	if (worstRealistic) {
		const rootDb = mirrorDbs.find((d) => d.label === "root");
		if (rootDb && fs.existsSync(rootDb.path)) {
			try {
				const conn = new DatabaseSync(rootDb.path, { readOnly: true });
				const prefilter = replicatePrefilter(worstRealistic.query);
				const plan = conn.prepare(
					`EXPLAIN QUERY PLAN ${searchSql(prefilter.clause)}`,
				).all(...prefilter.params) as Array<Record<string, unknown>>;
				console.error(`[bench] EXPLAIN QUERY PLAN for "${worstRealistic.query}" on root DB:`);
				for (const row of plan) {
					console.error(`  ${row["detail"]}`);
				}
				conn.close();
			} catch (e) {
				console.error(`[bench] EXPLAIN failed: ${e}`);
			}
		}
	}

	// Report
	console.error("\n=== FTS5 latency bench (searchEntities, all kinds, limit 25) ===");
	console.error(`open cost (first call): ${openCostMs.toFixed(0)} ms`);
	const rows = timings.map((t) => {
		// searchEntities runs each DB's SQL sequentially, so the SQL share of
		// the total is the SUM of per-DB p50s; ranker ≈ p50(total) − Σ sqlP50.
		const forQuery = diags.filter((d) => d.query === t.query);
		const sqlSum = forQuery.reduce((a, d) => a + d.sqlP50, 0);
		return {
			query: t.query,
			note: t.note,
			p50: t.p50,
			p95: t.p95,
			max: t.max,
			pkgs: t.packages,
			entities: t.entitiesReached,
			results: t.results,
			sqlP50: forQuery.length ? sqlSum : NaN,
			pfRows: forQuery.reduce((a, d) => a + d.prefilterRows, 0),
			pfEnts: forQuery.reduce((a, d) => a + d.distinctEntities, 0),
			rankerP50: forQuery.length ? t.p50 - sqlSum : NaN,
		};
	});
	const header = ["query", "note", "p50", "p95", "max", "pkgs", "entities", "res", "sqlP50", "pfRows", "pfEnts", "rank~"];
	const table = rows.map((r) => [
		r.query,
		r.note,
		r.p50.toFixed(1),
		r.p95.toFixed(1),
		r.max.toFixed(1),
		String(r.pkgs),
		String(r.entities),
		String(r.results),
		r.sqlP50.toFixed(1),
		String(r.pfRows),
		String(r.pfEnts),
		r.rankerP50.toFixed(1),
	]);
	const widths = header.map((h, i) => Math.max(h.length, ...table.map((r) => r[i]!.length)));
	const line = (cells: string[]) => cells.map((c, i) => c.padStart(widths[i])).join(" | ");
	console.log(line(header));
	console.log(widths.map((w) => "-".repeat(w)).join("-+-"));
	for (const row of table) console.log(line(row));
	console.log("(times in ms; sqlP50 = replicated prefilter SQL on read-only mirror; rank~ = p50 total − sqlP50)");

	const worstP95 = Math.max(...rows.filter((r) => REALISTIC.includes(r.query)).map((r) => r.p95));
	const worstQuery = rows.filter((r) => REALISTIC.includes(r.query)).sort((a, b) => b.p95 - a.p95)[0]!;
	const verdict =
		worstP95 > 100
			? `FTS5 INDEX NEEDED: worst realistic query "${worstQuery.query}" p95 = ${worstP95.toFixed(1)} ms > 100 ms`
			: `NO INDEX NEEDED: worst realistic query "${worstQuery.query}" p95 = ${worstP95.toFixed(1)} ms <= 100 ms`;
	console.log(`\nVERDICT: ${verdict}`);

	// Did the open/queries write to the fixture?
	for (const [dbPath, sizeBefore] of dbStateAfterOpen) {
		if (fs.existsSync(dbPath)) {
			const sizeAfter = fs.statSync(dbPath).size;
			if (sizeAfter !== sizeBefore) {
				console.error(`[bench] NOTE: DB changed during bench: ${dbPath} (${sizeBefore} -> ${sizeAfter} bytes)`);
			}
		}
	}

	process.exit(0);
}

// ── entrypoint guard (run.ts imports this module; only direct runs bench) ────

const isMain =
	process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
	const rest = process.argv.slice(2);
	if (rest[0] === "--bench") {
		runBench(rest.slice(1)).catch((err) => {
			console.error(err);
			process.exit(1);
		});
	} else {
		console.error("Usage: node engine-server.ts --bench [--fixture <dir>] [--reps 20]");
		process.exit(2);
	}
}
