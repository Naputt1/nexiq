# Router scanner bench — results (2026-12-15, updated 2026-12-16)

Real-project workflow measurement: built server + extensions, real MCP stdio,
`open_project` (via `find_entity`) → `<ext>_get_routes`, compared against
**independent baselines** (never the scanner's own extraction):

- React Router JSX/data: separate AST script in `run.mjs` (own JSX walk +
  data-router array walk).
- TanStack file-based: committed `routeTree.gen.ts` `FileRoutesByFullPath` keys.
- TanStack code-based: separate AST script resolving `createRoute` parent chains.
- RR framework fixture: hand-declared expected set.

Path comparison normalizes every dynamic segment (`:x`, `$x`, `{x}`) to `{}`
and trims trailing slashes. Runner: `run.mjs` (see `README.md` for corpora).

## Results

| Corpus | Shape | Actual | Truth | Recall | Precision | Links |
|---|---|---:|---:|---:|---:|---:|
| nexiq-ui @7844767 | RR v7 JSX `<Routes>` | 1 | 1 | 1.00 | 1.00 | 0 |
| mattermost-webapp @149cb00 | RR v5.3.4 `<Switch>` | 28 | 28 | 1.00 | 1.00 | 78 |
| TanStack `basic-file-based` @55735fc | file-based | 6 | 6 | 1.00 | 1.00 | 11 |
| TanStack `kitchen-sink-file-based` @55735fc | file-based | 12 | 12 | 1.00 | 1.00 | 10 |
| TanStack `basic` @55735fc | code-based | 4 | 4 | 1.00 | 1.00 | 8 |
| TanStack `kitchen-sink` @55735fc | code-based | 10 | 10 | 1.00 | 1.00 | 10 |
| RR v7 framework-mode fixture | file-based (framework) | 3 | 3 | 1.00 | 1.00 | 0 |

## Findings → issues

- **TanStack file-based path semantics (#282, fixed):** `index`/`route` suffix
  segments were emitted literally (`/posts/index`, `/dashboard/route`) instead
  of collapsing to the parent path; `(paren)` pathless folders kept
  (`/(this-folder-is-not-in-the-url)/route-group`); `-`-prefixed non-route
  folders emitted as routes (`/expensive/-components/Expensive`); nested
  pathless layout routes missed (`/route-a`, `/route-b`). Dot-notation
  (`posts.index.tsx`, `posts.route.tsx`, `_auth.profile.tsx`) now parses per
  TanStack conventions; custom `routesDirectory` is read from
  `tsr.config.json` or the Vite `tanstackRouter({...})` options.
- **React Router framework mode (#283, fixed):** `app/routes.ts`
  `route()`/`index()`/`layout()`/`prefix()` declarations (app directory from
  `react-router.config.*`) are now scanned; was zero routes.
- **React Router v5 nested routes (#284, fixed):** the v5 walk only fired
  under `<Switch>` over direct `<Route>` children, missing the standalone
  `/` route, routes inside ternary/`&&` expression containers
  (e.g. `center_channel.tsx:134`), and routes under wrapper components.
  Both JSX walkers now descend through expression containers, conditionals,
  and wrapper elements; standalone `<Route>` elements outside
  `Switch`/`Routes` emit; template-literal paths join quasis with `:param`;
  spread-path (`<Route {...props}>`) and dynamic-expression paths are
  skipped as statically unresolvable instead of inventing `/*`.

## What works perfectly

React Router v7 JSX (nexiq-ui), React Router v5 `<Switch>` (mattermost —
28 routes), TanStack code-based routes (`createRoute`/`createRootRoute`),
TanStack file-based routes, and React Router framework-mode `routes.ts`
all scored 1.00 recall / 1.00 precision, with route links extracted
(8–78 per corpus).

## Baseline vs fixed (2026-12-16)

Same bench script and corpora against the pre-router-stack tree
(`2d6787c`, before #285/#286/#289/#275) and the fixed tree
(`main` + review fixes #290–#305). Wall times are warm-cache and not
comparative; accuracy is identical-script.

| Corpus | Baseline R/P | Fixed R/P |
|---|---|---|
| nexiq-ui (RR v7 JSX) | 1.00 / 1.00 | 1.00 / 1.00 |
| mattermost (RR v5) | 0.29 / 0.89 (9 routes) | 1.00 / 1.00 (28) |
| tanstack basic-file-based | 0.83 / 0.71 | 1.00 / 1.00 |
| tanstack kitchen-sink-file-based | 0.42 / 0.38 | 1.00 / 1.00 |
| tanstack basic (code-based) | 1.00 / 1.00 | 1.00 / 1.00 |
| tanstack kitchen-sink (code-based) | 1.00 / 1.00 | 1.00 / 1.00 |
| RR v7 framework-mode fixture | 0.00 / 0.00 | 1.00 / 1.00 |

Agent-loop cost (evergreen correctness, Muse Ember 1.1 Free, core
profile, 1 trial — single-trial noise applies): nexiq mean API
197,723 → 155,634 tokens/query (−21%), tool calls 112 → 96 (−14%),
wall 633s → 540s; grep control also drifted (118,382 → 103,526), so
the savings ratio (−67.0% → −50.3%, negative = nexiq uses more)
overstates the nexiq-side improvement.
