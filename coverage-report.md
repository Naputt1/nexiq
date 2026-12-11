# MCP file-coverage probe

Measures how much of a repository's per-file analysis data a realistic MCP
session actually reads. Branch `perf/analyser-coverage-probe`, based on
`origin/main` (f2bab5e).

## Instrumentation

`packages/server/src/fileTrace.ts`, opt-in via `NEXIQ_TRACE_FILES=1`
(inert otherwise, no new dependencies):

- `handleCallTool` opens a per-call trace (`withToolTrace`).
- Each SQLite handle opened for a project or workspace package is patched once
  (`instrumentDatabase`); results of detail queries (`entities`, `scopes`,
  `symbols`, `renders`, `relations`, `exports`, `file_blobs`, `file_results`,
  `imports`, `package_export_index`) are scanned for `*path` / `*file` /
  `*file_id` columns. Package DB paths get the workspace-relative package
  prefix so the union is repo-relative.
- Caller-supplied paths from `get_file_outline`, `get_file_imports`,
  `get_package_imports` and `read_file` are recorded explicitly.
- `SELECT path FROM files` (the index listing used by `list_files`) is
  deliberately not counted: it is index-tier work.
- On process exit (or via `writeFileTrace`) a JSON summary is written to
  `NEXIQ_TRACE_FILES_OUT` (default `.nexiq-file-trace.json`): per call the tool
  name, sorted files and running union size, plus the final union.

Tests: `packages/server/src/fileTrace.test.ts` (inert when unset, per-call set
and union, path-column scan with prefix, `file_id`-only rows, `fileName`
alias).

## Scripted session

`scripts/coverage-session.mjs` opens `/Users/naputt/code/openchamber` (25
workspace packages, full analysis), resets the trace, then drives the real
handlers through `server.handleCallTool`:

- `list_files` on `packages/ui`, `packages/web`, `packages/sdk`
- `get_file_outline` on 10 files (4/3/3)
- `get_symbol_info` on 10 symbols (with props)
- `get_relations` on 5 symbols (IDs read from the package DBs, because the MCP
  result strips IDs)
- `trace_data_flow` on 3 components (first prop)
- `get_component_hierarchy` on those 3 components, depth 2

34 calls. Run with `NEXIQ_ANALYSIS_HEAP_MB=6144` (the default 1 GB worker heap
OOMs on this repo).

## Results (2026-12-11)

- **Distinct files touched: 226 / 8,586 = 2.63%**
- Union by package: `packages/ui` 184, `packages/sdk` 38, `packages/web` 4.

| tool | calls | median files | max files |
| --- | ---: | ---: | ---: |
| `list_files` | 3 | 0 | 0 |
| `get_file_outline` | 10 | 1 | 1 |
| `get_symbol_info` | 10 | 1 | 23 |
| `get_relations` | 5 | 3 | 24 |
| `trace_data_flow` | 3 | 3 | 3 |
| `get_component_hierarchy` | 3 | 15 | 177 |

Saturation of the union: 11 files after the 20 outline/symbol calls, 73 after
the 5 relation calls, 226 after the 3 hierarchy calls. The three hierarchy
traversals added 153 distinct files (MobileShell alone: 177).

The 8,586 denominator is the workspace DB's `files` rows summed over packages
(ui 5,740 + web 2,322 + vscode 203 + sdk 141 + account-core 45 + root 64 +
examples 71; electron/mobile 0). Standalone analysis of a package indexes the
same files; `list_files` filters tests/snapshots (ui shows 3,932 of 5,740).

## Caveats

A scripted session is a proxy for a real agent session.

Wider in reality: retries and follow-up queries; `usages`/`contextLines`,
imports, `get_change_impact`, `find_unused_exports`, `grep_search`,
`read_file`; deeper or repeated hierarchy/trace calls; more packages; generic
names like `port` (23 files) and short names like `c` (16 files).

Narrower in reality: feature-focused sessions usually stay in one package and
revisit a small set of hot files, so the union saturates; repeated calls add
nothing. This probe deliberately spread calls across the two largest packages
and used components with large render trees.

The metric is rows read by a tool, not files the model examined: e.g.
`get_symbol_info` returned 23 "port" definitions; the agent may use one.
Three of ten symbol lookups hit hashed outline names and found nothing.

## Verdict

For 34 calls, ~97% of per-file analysis rows were never read. Median content
tools are 0-3 files, but the tail is large (`get_component_hierarchy` 177,
`get_relations` 24). A two-tier index + deepen-on-read design is worth
building if hierarchy/relation traversal can be answered from the index and
only the files on the returned path are deepened; those tail calls, not the
common lookups, decide the payoff.
