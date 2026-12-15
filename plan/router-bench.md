# Router bench — status

Real-project bench of the React Router / TanStack Router scanners vs
independent baselines (routeTree.gen.ts, separate AST extraction).
Script + results: `benchmarks/cli/src/router-bench/` (RESULTS.md).

## Done (2026-12-15)

- RR v7 JSX (nexiq-ui): 1.00 / 1.00. TanStack code-based (basic +
  kitchen-sink): 1.00 / 1.00 both.
- TanStack file-based: basic 0.83/0.71, kitchen-sink 0.42/0.38 → issue #282
  (index/route collapse, `(paren)` pathless segments, `-` folders, nested
  pathless layouts in `packages/tanstack-extension/src/paths.ts`).
- RR v7 framework mode: 0 routes found → issue #283 (feature gap).
- RR v5 (mattermost): recall 0.73, precision 0.89 → issue #284 (nested
  routes under wrapper elements missed).

## Fixed (2026-12-16, branch `fix/router-framework-config`)

- #282: TanStack filename semantics (dot-notation `index`/`route` collapse,
  `_name.child` pathless parents, `(group)` segments, `-`-prefixed ignores)
  and `routesDirectory` from `tsr.config.json` / Vite `tanstackRouter({...})`.
  Both file-based corpora now 1.00 / 1.00.
- #283: React Router framework-mode `routes.ts` scanner (`route`/`index`/
  `layout`/`prefix`, `appDirectory` from `react-router.config.*`). Fixture
  now 1.00 / 1.00 (was 0 routes).

## Next steps

1. Fix #284 (RR v5 scanner walk through wrapper elements; mattermost
   recall 0.73).
2. Re-run `run.mjs` after each fix; update RESULTS.md.
