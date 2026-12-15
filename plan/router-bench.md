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
  routes under wrapper elements missed). Fixed after re-measure — see below.

## Fixed (2026-12-16, branch `fix/router-framework-config`)

- #282: TanStack filename semantics (dot-notation `index`/`route` collapse,
  `_name.child` pathless parents, `(group)` segments, `-`-prefixed ignores)
  and `routesDirectory` from `tsr.config.json` / Vite `tanstackRouter({...})`.
  Both file-based corpora now 1.00 / 1.00.
- #283: React Router framework-mode `routes.ts` scanner (`route`/`index`/
  `layout`/`prefix`, `appDirectory` from `react-router.config.*`). Fixture
  now 1.00 / 1.00 (was 0 routes).

## Fixed (2026-12-16, branch `fix/router-v5-nested-routes`)

- #284: JSX walkers descend through expression containers/conditionals/
  wrapper elements; standalone `<Route>` elements emit; template paths join
  quasis with `:param`; spread/dynamic paths skipped (no invented `/*`).
  Mattermost now 28 routes, recall/precision 1.00. Note: the first
  post-fix run read 0.38 precision, but that was a bench-truth bug — the
  truth extractor dropped template paths and parent-joined
  interpolation-led templates; fixed in `run.mjs` (still independent code).

## Next steps

1. Merge the stack (#285 → #286 → #284 PR), then restack #275 onto main.
2. Re-run `run.mjs` after each fix; update RESULTS.md.
