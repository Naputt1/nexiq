# find_entity discovery benchmark

Measures how well an entity-ranking engine resolves **ambiguous, type-only
queries** ("the sidebar component") against a real codebase, so the future MCP
tool `find_entity` can be scored the moment it lands.

- Fixture: `benchmarks/projects/large` (mattermost-webapp snapshot). It lives in
  the **main checkout only** — pass `--fixture` (or `NEXIQ_BENCH_FIXTURE`) when
  running from a worktree. Read-only.
- Corpus: 40 ambiguous queries with ground truth in `src/corpus.ts`.
- Scoring: `src/score.ts` (top1 / top5 / MRR / set coverage / approximate token
  cost). Exit code is always 0 when the run completes — misses are data.
- Runner: `src/run.ts`.

## Corpus categories

| Category        | n  | Ground truth | Examples |
| --------------- | -- | ------------ | -------- |
| `type-only`     | 18 | single name  | "the sidebar component" → `Sidebar` |
| `garbled`       | 9  | name or set  | "sidebr" → `Sidebar` |
| `naming-variant`| 7  | single name  | "side-bar" → `Sidebar` |
| `collision`     | 6  | **set**      | "header" → any of 5 verified header components |

Garbled/naming-variant query strings are guaranteed to never appear verbatim as
identifiers in the fixture (checked with grep).

## Ground-truth provenance

An analysed workspace DB **does exist** for the fixture:
`benchmarks/projects/large/.nexiq/cache/*.sqlite` (table `package_export_index`,
5,770 exported symbols across `@mattermost/client`, `@mattermost/components`,
`@mattermost/types`, `mattermost-webapp`). Ground truth was derived by querying
that index for plausible names (`Sidebar`, `Tooltip`, `Avatar`, hooks, actions)
**and** reading fixture source files to confirm the referent is really a
component/hook/function — each query records its `verification` note. Note the
index contains re-export rows (`index.ts` plus the definition file) and one
real-world typo the corpus deliberately keeps: the advanced text editor is
exported as `export default AdvanceTextEditor` (sic), so it is NOT listed as a
ground truth by that spelling.

## Running

```bash
# baseline (what exists today): exact + LIKE '%q%' over package_export_index,
# token fallback; greps the fixture source if no analysed DB is present
node benchmarks/discovery/src/run.ts --engine baseline \
  --fixture /path/to/benchmarks/projects/large \
  --out benchmarks/results/discovery/baseline.json

# future server engine: a module that default-exports
#   createEngine(projectPath: string): Promise<RankEngine>
# where RankEngine = { rank(query: string): Promise<RankedResult[]> }
node benchmarks/discovery/src/run.ts --engine ./my-engine.mjs --out out.json

# one category only
node benchmarks/discovery/src/run.ts --engine baseline --category collision
```

Output is a per-category table (`engine | category | queries | top1 | top5 |
MRR | avg results | avg coverage`) plus a TOTAL row; `--out` writes the full
per-query JSON (query, ground truth, scores, returned results).

## Scoring semantics

- Hit = a returned result whose `name` case-insensitively matches a
  ground-truth name. `filePath`/`kind`/`packageName` are recorded, not scored
  (yet).
- List ground truth: `top1Hit`, `top5Hit`, `reciprocalRank = 1/rank` of the
  first hit.
- Set ground truth additionally: `coverage` = unique hits in top-5 ∩ set, over
  set size. `avgCoverage` in the table covers only collision queries.
- `tokenCostApprox = TOKEN_COST_PER_RESULT (10) × resultsReturned` — a
  placeholder until the harness measures real token counts.

## Known deviations / notes

- The task spec said "use better-sqlite3 against the workspace sqlite";
  `better-sqlite3` is only a dependency of workspace packages, not the repo
  root, so the baseline tries to import it dynamically and falls back to
  Node 24's built-in `node:sqlite` (`DatabaseSync`, read-only).
- Baseline matching is a superset of the literal "exact + LIKE '%q%'": after
  exact and raw LIKE it falls through to stopword-dropped token patterns
  (`%token%token%`, then each token alone), otherwise descriptive queries like
  "the sidebar component" would score 0 by construction and the column would
  carry no signal. No kind filter, cap of 50 results.
- The fixture's analysed cache DB contains `run_id`s from another worktree;
  `file_path` rows are package-relative (`/components/...`), which is what the
  baseline reports verbatim.
