# Changelog

## 2026-12-06

- Model barrel/re-export indirection as first-class `re-export` relations
  (source location plus the resolved declaring entity, persisted in SQLite and
  snapshots), and have `get_symbol_info` resolve names that exist only as a
  re-export while flagging the answer `completeness: "partial"` with a
  `partialReason`.
- `get_symbol_info` now returns an explicit `references` array alongside
  `definitions` and `externalUsages`. A reference is an occurrence in reference
  position — currently a barrel that directly re-exports the symbol (`kind:
  "re-export"`, with the barrel file and location). Renaming or removing the
  export breaks these files, so they are no longer dropped from the answer.
  The array is always present and empty when the symbol is not re-exported;
  `externalUsages` semantics are unchanged. The correctness harness counts
  `references` when deriving usage files.

## 2026-12-05

Correctness benchmark and the fixes it drove. Method, gates, and per-query
results: `benchmarks/cli/src/correctness/VERDICT.md`.

### Server

- Normalize `subProject`: an unknown value no longer starts a second analysis
  root. A hallucinated `subProject` used to trigger a full re-analysis and wedge
  every MCP call for minutes.
- `grepSearch` is async and skips files over 2 MB. It used to block the event
  loop for ~29 s on the Mattermost corpus under a custom exclude list, timing
  out concurrent requests.
- Correct `find_files` output schema (`string[]`, not `object[]`).
- Resolve module-level calls: imported bindings used at module scope emit
  `usage-call` and `findSymbol` reads them. Fixes `get_symbol_info` usage sets
  for imported-symbol calls.
- `trace_data_flow` iterates: visited set, `maxDepth`, advances even when prop
  validation fails. Multi-hop chains instead of one step.
- Workspace/package-aware component lookup via `package_export_index`; entity-id
  resolution instead of `LIMIT 1`.
- `renderedBy` falls back to `usage-render-call` with scope-chain owner mapping,
  covering `connect()`-wrapped and barrel-exported components.
- Completeness fields (`completeness: "verified" | "partial"`, `partialReason`)
  on the main answer tools: pending, landing in a parallel server change.

### Analyser

- Class `render()` JSX now roots correctly; class render trees are no longer
  dropped.
- HOC default-export linking: `connect`, `memo`, and `forwardRef` link to the
  wrapped entity.
- Barrel re-exports resolve to real entities.
- tsconfig `baseUrl`/`paths` aliases and workspace package imports resolve.
- `renders` rows persist after dependency resolution (post-resolve persistence).
- Map-callback linkage: the `.map` handler had been dead code from a
  `mergeVisitors` registration bug; registered now, with the callback parameter
  linked to the iterated expression via `valuePath`.
- Prop entity extraction records `props.X`, `this.props.X`, destructured, and
  optional-chain reads as `prop` entities with `usage-read`.
- JSX living only inside `switch` cases is recognized as a component.
- Destructured prop member reads are recorded.

### Benchmark harness

- Exact-match correctness benchmark: hand-derived truth, no LLM judge, pinned
  corpus commits, pre-registered gates.
- Corner-fixture suite: 18 fixtures asserting known extraction edge cases,
  including remaining gaps (duplicate `renders` row collapse,
  `.filter/.sort().map()` chains, object-pattern map callbacks, cross-package
  render sites).
- Differential grep-vs-graph harness with a `correctness:diff` entry point.

### Measured results

Agent head-to-head, deepseek-v4.1-flash, temperature 0, 5 queries × 3 trials,
two pinned corpora including mattermost-webapp:

| arm | macro-F1 | tokens | calls |
|---|---|---|---|
| nexiq | 0.99 | 194,924 | 123 |
| grep | 0.99 | 285,594 | 199 |
| | tie | **−32%** | **−38%** |

Tool layer: hard-subset macro-F1 0.98 (gate ≥ 0.90 passes), up from 0.00 before
the graph fixes. Trajectory over three phases: −5% → −21% → −32% tokens at
unchanged accuracy. Every gain came from graph correctness, not the model or
prompts.

Honest limits: accuracy is equal, not better. On a query the graph cannot
answer, trying it first costs a penalty (worst measured +32% tokens).
Completeness is the open integrity gap: silent partial answers are why the
server change adds `completeness`/`partialReason`.

## 2026-12-06 — Phase 6–7: issue sweep

- **Fixed (issues #4 #5 #6 #7, PR #33):** `useContext` variables now typed as `context` kind with the resolved context name; `setState` updater arguments named (`setCountUpdater`) instead of `anonymous@line:col`; unresolvable render tags produce `unresolved:<tag>` render targets instead of empty endpoints; test type errors verified clean.
- **Fixed (fresh-corpus gaps, PR #32):** bare arrow-function components (`const Portal = props => createPortal(...)`, `memo`/`forwardRef` over arrows) are component entities; member-expression usages on imported/module-scope objects (`StackingOrder.STACKING_CONTEXT`) recorded with base labels. Evergreen fresh suite: hard macro-F1 0.56 → 0.90, silent-miss 0%.
- **Added (#24, PR #31):** dedicated `re-export` relation through barrels; `get_symbol_info` resolves barrel-only names to the original declaration and flags `partial` ("may be incomplete").
- **Added (#25 #26 #27 #30, PR #35):** cross-package child hierarchy and trace unions; per-site render relations (`line`/`column` on render edges, no more `(from,to,kind)` collapse); workspace package DB handles opened once per project instead of per query; `completeness`/`partialReason` mirrored onto WebSocket `get_node_detail`/`call_tool` and the extension SDK.
- **Harness (#28 #29, PR #34):** diff-harness classifies third-party/unresolved symbols instead of counting them GRAPH-MISSING; legacy benchmark runner scores exact-match when `expected_answer_contains` exists, LLM judge only as recorded fallback.
- **Closed:** #23 (silent ConfirmModal usages — fixed by the 2026-12-05 engine close; probe evidence in the issue).
- **Post-merge regression:** tuned suite macro 0.95 / hard 1.00 / silent 0% (no regression); evergreen hard 0.89 (−0.01 vs pre-merge: the StackingOrder re-export barrel is no longer counted as a usage — recorded in VERDICT.md as the `uses ≠ references` contract backlog).

## 2026-12-06 — Publish readiness (all @nexiq/* packages)

- Version-aligned all five publishable packages to `1.1.0`; `@nexiq/analyser` is no longer `private`.
- Every package: `files: ["dist"]`, `engines: {node: ">=20"}`, `prepublishOnly` guard (typecheck where available, then build); `@nexiq/server` gained an `exports` map with `types`.
- Tarball smoke: `pnpm pack` verified — each package ships `dist/` only.
- Publishing uses `pnpm -r publish` (it converts `workspace:*` deps to real versions); dependency order shared → extension-sdk → analyser → server → cli is resolved by pnpm automatically. Actual publish is a manual, OTP-protected action.
