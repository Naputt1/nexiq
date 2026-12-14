# nexiq correctness test

A pre-registered test of the only question that decides whether nexiq is worth
continuing: **is its semantic graph right where grep is wrong?**

It is not a token-saving benchmark. Token counts are recorded but never gate
the verdict.

## Two layers

- **Tool layer** — deterministic. Calls nexiq MCP tools directly through
  `McpRunner` and scores the raw output against hand-verified truth. No LLM, so
  reruns are reproducible.
- **Agent layer** — one fixed model, `deepseek-v4.1-flash` via OpenCode Go, run
  twice per query: once with all nexiq tools, once with grep-only tools. The
  head-to-head is nexiq-vs-grep on the same model and corpus.

Ground truth is human. Neither layer is allowed to grade itself.

## Truth format

Truth is file-level by design:

| class | truth shape |
| --- | --- |
| `renderer-discovery`, `impact`, `dead-code` | set of corpus-relative file paths |
| `prop-origin` | ordered `Component@corpus-relative/path`, child first |

An optional `pathPrefix` scores a scoped question ("in this file/directory")
when the tool answers project-wide: predicted paths outside the prefix are
dropped before scoring. `dead-code` truth names files whose exports are unused
outside that file, verified with the source (not inferred from the tool).

An LLM's answer is normalized the same way before scoring. A tool result is a
**silent miss** when recall < 1 and it gave no `error`/`hint`/`warning`/
`fieldFound:false` signal — i.e. it returned a confident partial answer.

## Step 1 — corpora

Clone both corpora and pin commits in `truth/queries.json`:

```bash
git clone <realworld-repo> benchmarks/projects/mid
git clone <mattermost-repo> benchmarks/projects/large
```

Replace `PIN_ME` with the actual commit SHA for each. Runs warn while a corpus
is unpinned.

## Step 2 — fill ground truth

For each query, read the source and replace `"truth": null` with the verified
answer. Verify on two separate passes; that reconciliation is the point. Queries
with `null` truth are skipped, and a run with zero filled queries exits non-zero.

## Step 3 — run

```bash
# build the MCP server once
pnpm --filter=@nexiq/server build

cd benchmarks/cli
pnpm correctness:selftest     # scorer sanity, no network
pnpm correctness              # both layers
pnpm correctness --layer=tool --query=mid-A1,mid-B1
```

The agent layer needs the OpenCode Go proxy at `http://127.0.0.1:17321` and a key
in `~/.local/share/opencode/auth.json` under `opencode-go` (or
`OPENCODE_GO_API_KEY`). Each call sends `x-opencode-session`, which the proxy
requires.

## Step 4 — gates

The run prints PASS/FAIL per gate and a verdict. Gates are fixed in
`truth/queries.json` under `passBar`:

| gate | threshold | meaning |
| --- | --- | --- |
| tool hard macro-F1 | ≥ 0.90 | graph handles re-export/hoc/alias/context |
| tool silent-miss rate | ≤ 10% | graph does not lie confidently |
| agent F1 advantage | ≥ +0.00 over ≥3 trials | parity-or-better at n≥30 runs; below 3 trials the gate is INCONCLUSIVE (single-trial swings ±0.15 are control-arm noise — VERDICT phases 15–18) |

Any failed gate is a **STOP**. A partial run (only one layer) is reported as
incomplete and should not be used to decide.

## Output

Per-query tables, aggregate scores, gates, and a JSON record in
`src/correctness/results/` with the model id, proxy URL, thresholds, and every
predicted/truth pair.

## Differential harness

`src/correctness/diff.ts` compares the graph against a deterministic regex
oracle, with no LLM. It samples up to 25 capitalized JSX symbols per corpus
(half most-referenced, half seeded-random), then diffs
`get_component_hierarchy.renderedBy` and `get_symbol_info` external usages
against whole-tag (`<Name`) and word-bounded identifier scans of the source.

```bash
pnpm --filter=@nexiq/server build
cd benchmarks/cli
pnpm correctness:diff --rebuild
```

`--rebuild` deletes each corpus `.nexiq` cache first; run it after any analyser
change because persisted graph rows can be stale even when file hashes match.
Output is `src/correctness/results/diff_<timestamp>.json` plus a summary table
(MATCH / GRAPH-MISSING / GRAPH-EXTRA / PARTIAL) and the top render disagreements.

### Resolution before scoring

A symbol only enters the MATCH/MISSING denominators when the oracle can show
the graph is supposed to model it. Each record carries a `resolution`:

| resolution | meaning |
| --- | --- |
| `graph` | a corpus file declares the symbol (function/const/class, HOC wrapper, or local re-export), or the graph produced render sites or definitions itself |
| `third-party` | every reference imports it from a bare package specifier (for example `react-router-dom`); the graph intentionally does not model `node_modules` |
| `unresolved` | no corpus declaration and no readable import, so the oracle cannot judge it |

`third-party` and `unresolved` records are excluded from the classification
denominators and counted separately in `resolutionCounts`. Their would-be
classifications are still recorded in `excludedClassifications` so a real graph
miss is not hidden, and the summary prints the excluded counts next to the
scored table.

## Legacy runner

`src/runner.ts` is the original performance benchmark (`pnpm benchmark`). New
work belongs in this directory. The runner still supports scenarios with
`expected_answer_contains`, but it now scores those by exact, case-insensitive
substring match and records `judge: "exact"`; it never sends them to the LLM
judge. Scenarios without expected answers keep the legacy `evaluateSuccess`
fallback and record `judge: "llm"`. That fallback is not ground truth — treat
results from it as unverified and use the correctness harness for claims.
