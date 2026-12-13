# nexiq

`nexiq` is the analysis and backend core for exploring React component relationships, project structure, and extension-powered graph workflows.

## Nexiq UI

The companion desktop application for `nexiq` provides an interactive graph visualization of your codebase.

- **Repository**: [Naputt1/nexiq-ui](https://github.com/Naputt1/nexiq-ui)
- Renders interactive component dependency graphs.
- Provides deep-dive views for props, hooks, and project structure.
- Integrates with the backend server via WebSockets.

## Installation

You can install the `nexiq` CLI globally via npm:

```bash
npm install -g @nexiq/cli
```

Once installed, you can use the `nexiq` command to manage the background analysis server.

## Model Context Protocol (MCP)

`nexiq` implements the [Model Context Protocol](https://modelcontextprotocol.io/), allowing LLMs like Claude to navigate and understand your React codebase.

### Configuration for Claude Desktop

Add the following to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "nexiq": {
      "command": "nexiq",
      "args": ["start", "--foreground"]
    }
  }
}
```

### Measured Cost

Two different numbers, often conflated:

- **Raw tool output** is ~87% smaller than reading the same files.
- **In an agent loop**, on the final 13-query head-to-head (3 trials per query,
  39 samples per arm) against a ripgrep-only agent (deepseek-v4.1-flash,
  temperature 0, two pinned corpora including mattermost-webapp), nexiq
  measured **−35% tokens and −30% tool calls at equal accuracy** (macro-F1 0.91
  both arms, 0% silent misses).
- **On a never-tuned corpus** (segmentio/evergreen, 5 pre-registered queries ×
  3 trials, the same agent-vs-grep setup), the advantage held at **−23%
  tokens** with equal accuracy (macro-F1 0.79 vs 0.76, nexiq slightly ahead).
  The gain is query-shape dependent: −46% on alias chains and −32% on wrapper
  families, a small tax (+27%) on trivial queries. Full per-query table in
  VERDICT.md, phase 9.

> These token figures predate the current skills (the agent no longer greps
> to verify graph answers), and the original harness did not persist per-arm
> token totals. The harness now records provider-reported API usage and
> local estimates per run; a rerun under current skills is pending model
> quota. The evergreen tool layer was refreshed alongside: hard macro-F1
> 0.90, recall 1.00, silent-miss 0% (2026-12-13).

The graph does not produce more-correct answers than grep. It produces equally
correct answers with less context, because the agent stops reading whole files.
On questions the graph cannot answer, trying graph tools first costs a penalty
(worst measured +61% tokens); the skill therefore steers a quick fallback to
grep on empty, error, or `completeness: "partial"` answers instead of
persisting.

### How we measure

Scoring is exact match against hand-derived ground truth, no LLM judge, with
pinned corpus commits and pre-registered gates. The full method, per-query
results, and phase-by-phase trajectory (−5% → −21% → −35% tokens at unchanged
accuracy) are in [benchmarks/cli/src/correctness/VERDICT.md](./benchmarks/cli/src/correctness/VERDICT.md).
A third, never-tuned corpus (evergreen, 10 pre-registered queries) validates
generalization: silent-miss 0%, hard macro-F1 0.89 against a 0.90 gate, with
the residual traced to a documented semantics question.

Reproduce:

```bash
pnpm --filter=@nexiq/benchmark-cli correctness --layer=all --trials=3
```

### Fixed by the benchmark

The measurement surfaced real bugs, all fixed:

- A hallucinated `subProject` used to trigger a second full analysis and wedge
  every MCP call for minutes.
- `grepSearch` used to block the server event loop for ~29s on large repos under
  a custom exclude list; it is now async and skips files over 2MB.
- Graph correctness: class `render()` trees, HOC/barrel export linking
  (`connect`/`memo`/`forwardRef`, re-exports), tsconfig `baseUrl`/`paths`
  aliases, real `trace_data_flow` iteration, and module-level call usage in
  `get_symbol_info`.

For efficient MCP tool usage — optimal tool sequences, field filtering, and
anti-patterns — see the [nexiq MCP skill](./DOCS/skills/nexiq-mcp.md).

## Key Features

- Analyze React and TypeScript codebases into graph data that can be inspected or consumed by other tools.
- Run an MCP-compatible backend server for project-aware tooling and editor or agent integrations.
- Share common graph, data, and SQLite-backed utilities across packages with `@nexiq/shared`.
- Build custom extensions that add graph tasks, UI sections, and MCP tools.
- Scan framework routers into the graph with route scanner extensions (React Router v5/v6/v7, Next.js App Router, TanStack Router file-based and code-based), read them back over MCP via `*_get_routes` tools, and render them in the viewer with the route-view extension.

## How The Packages Fit Together

- `@nexiq/analyser` parses projects and produces the component and dependency graph data.
- `@nexiq/server` runs the backend server and project management layer, including MCP and WebSocket support.
- `@nexiq/cli` is the command-line interface for managing and interacting with the nexiq server.
- `@nexiq/shared` contains shared types, utilities, and database helpers used across the stack.
- `@nexiq/extension-sdk` provides the extension interface for adding custom tasks and tooling around nexiq.

## Development

### Requirements

- Node.js
- `pnpm` 10+

### Install Dependencies

```bash
pnpm install
```

### Common Commands

```bash
pnpm build:analyze       # Build the analyser package
pnpm dev:server           # Run the server in dev mode
pnpm dev:cli              # Run the CLI in dev mode
pnpm test:analyze         # Run analyser tests
pnpm snapshot:analyze     # Update analyser snapshots
pnpm benchmark            # Run performance benchmarks
pnpm benchmark:analysis   # Benchmark serial vs parallel analysis
pnpm typecheck            # Run type-checking across workspace
pnpm lint                 # Run linting with autofix
```

The analysis benchmark (`benchmarks/analysis`) compares `analyzeProject` with a
true single-threaded run (`fileWorkerThreads: 1`, `packageConcurrency: 1`)
against a parallel run, reporting wall time, peak memory, and a per-phase
breakdown:

```bash
pnpm benchmark:analysis                                          # all projects, 3 reps
pnpm benchmark:analysis -- --projects=small,large --reps=3 --threads=8 --package-concurrency=2
pnpm benchmark:analysis -- --projects=large --no-sqlite          # skip SQLite persistence
```

Flags: `--projects` (comma-separated tier names), `--reps` (default 3),
`--threads` (parallel file worker threads, default CPU count),
`--package-concurrency` (parallel workspace packages for monorepos; default auto),
`--no-sqlite` (skip SQLite persistence — SQLite writes are ~2/3 of monorepo analysis
time; see the `persist` option on `analyzeProject`), `--out` (results path),
`--rebuild` (rebuild `@nexiq/analyser` when its `dist` is older than `src`
instead of aborting). Startup compares the newest `packages/analyser/src/**/*.ts`
mtime with the newest `packages/analyser/dist/**/*.js` mtime; a stale dist aborts
the run so recorded results cannot mix builds. Results land in
`benchmarks/results/analysis/` and include `analyserBuildFresh`.

### Package-Level Entry Commands

Useful commands exposed by the main packages:

```bash
pnpm --filter=@nexiq/analyser build
pnpm --filter=@nexiq/analyser start
pnpm --filter=@nexiq/analyser snapshot
pnpm --filter=@nexiq/server dev
pnpm --filter=@nexiq/server start
pnpm --filter=@nexiq/cli dev
pnpm --filter=@nexiq/cli start
```

## Extensions

`nexiq` is designed to be extended.

- Extensions are created as packages that depend on `@nexiq/extension-sdk` and `@nexiq/shared`.
- An extension can contribute MCP tools, graph tasks, and custom view logic.
- Projects can register extensions through `nexiq.config.json`.

Minimal example:

```ts
import type { Extension } from "@nexiq/extension-sdk";

const myExtension: Extension = {
  id: "my-custom-extension",
  mcpTools: [],
  viewTasks: {
    component: [],
  },
};

export default myExtension;
```

For more detail, see [DOCS/EXTENSIONS.md](./DOCS/EXTENSIONS.md).
