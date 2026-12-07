# nexiq — Agent Guide

`nexiq` analyzes React component structures and visualizes their dependencies.
It parses source code to extract component definitions, imports, exports, and
props, generating a graph representation served over the **Model Context
Protocol (MCP)**. The core analysis and project management live in a shared
backend that serves both LLMs (via MCP) and human developers (the UI lives in
the separate `nexiq-ui` repo).

## Project Structure

pnpm monorepo:

- **`packages/analyser`** — core source analysis (`@babel/parser` +
  `@babel/traverse`), JSON graph output, per-package SQLite caching for
  incremental analysis. Visitor logic in `src/analyzer/`, storage in `src/db/`.
- **`packages/server`** — backend and MCP server (`open_project`,
  `get_symbol_info`, `list_files`, …), WebSocket sync, dynamic extension
  loading. Long analyses run forked in `src/analysis-worker.ts`.
- **`packages/extension-sdk`** — SDK for extensions that add graph tasks or MCP
  tools (see `component-extension`, `file-extension` for consumers).
- **`packages/shared`** (`@nexiq/shared`) — shared types and utilities,
  including the SQLite base class and schema types.
- **`packages/cli`** — CLI entry points.
- **`packages/rust-core`** — native/Rust helpers.
- **`benchmarks/analysis`** — serial-vs-parallel analysis benchmark with a
  staleness guard: it aborts when `packages/analyser/dist` is older than
  `src` (use `--rebuild` to rebuild first). `benchmarks/projects/{small,mid,large}`
  hold the fixture corpora (large is mattermost-webapp).
- **`packages/sample-project`** — sample React projects for snapshots.

## Getting Started

```bash
pnpm install
pnpm build:analyze      # build analyser
pnpm test:analyze       # run analyser tests once and exit
pnpm test               # all packages
pnpm typecheck          # tsc across the monorepo
pnpm lint               # eslint
pnpm benchmark          # interactive benchmark CLI
pnpm snapshot:analyze   # regenerate packages/analyser/test/snapshots/*.json
```

> **Note for AI agents:** use `pnpm test:analyze`, never a bare `pnpm vitest`
> (watch mode hangs). Turbo caches tasks — add `--force` if you suspect a stale
> cache after editing test fixtures.

## Development Conventions

### Bug policy (important)

**Every bug you find gets a GitHub issue — even if you are about to fix it in
the same session.** The issue is the durable record: if the fix is reverted,
debated, or deferred, the evidence must outlive the chat.

When you find a bug, open it immediately with `gh issue create` and include
**proof**, not just a description:

- the reproduction (command, fixture, or test snippet that anyone can run),
- observed output/behavior,
- expected output/behavior,
- relevant measurements or file/line references.

If you then fix it, reference the issue from the PR with `Fixes #<n>`. If you
don't fix it, the issue is the handoff. Do not silently absorb a bug report
into a PR body.

### Issues, branches and PRs

- One work item per branch (`perf/analyser-…`, `fix/…`, `docs/…`), one PR per
  work item, `Closes #n` in the body when it resolves an issue.
- Conventional commit messages (`feat`, `fix`, `perf`, `chore`, `docs`).
- Never merge another agent's/user's work into your branch; never commit
  files you didn't touch.
- Squash-merge; delete the branch.

### Analyser development

- Analyser logic: `packages/analyser/src/analyzer/` (visitors), `src/db/`
  (component/file/sqlite persistence), `src/worker.ts` + `src/workerPool.ts`
  (parallel analysis).
- Verify with `packages/analyser/src/analyzer.test.ts` and the focused test
  files next to the code; run with `pnpm test:analyze`.
- Changing the graph shape requires `pnpm snapshot:analyze` and a note in the
  PR explaining what the snapshot diff means.
- Performance claims need measurements: `benchmarks/analysis` (stale dist is
  rejected by design) or a `tsx` probe against `benchmarks/projects/large`.
  Report before/after numbers, not estimates.
- Graph fidelity is measured by the golden harness:
  `pnpm --filter @nexiq/analyser golden:dump -- --root benchmarks/projects/large
  --out /tmp/golden/a` then `golden:diff --expected /tmp/golden/a --actual …`.
  A graph change must keep the large-fixture self-diff at zero; see
  `packages/analyser/scripts/golden/README.md`.

### Feature tracking

- When adding or editing a feature, read/edit/write `plan/{feature}.md`
  (create the file if missing) to track current progress and next steps.

### Testing & coverage

- **100% coverage** is required for backend packages (`analyser`, `server`,
  `shared`, `cli`): every new feature or tool handler ships with unit tests in
  a `.test.ts` file, run via `pnpm test` before submitting.

### TypeScript

- **No `any`** — strictly forbidden.
- Explicit types/interfaces for data structures, function parameters, and IPC
  messages; workspace imports use `"shared": "workspace:*"`.
