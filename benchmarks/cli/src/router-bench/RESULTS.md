# Router scanner bench — results (2026-12-15)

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
| mattermost-webapp @149cb00 | RR v5.3.4 `<Switch>` | 9 | 11 | 0.73 | 0.89 | 78 |
| TanStack `basic-file-based` @55735fc | file-based | 7 | 6 | 0.83 | 0.71 | 11 |
| TanStack `kitchen-sink-file-based` @55735fc | file-based | 13 | 12 | 0.42 | 0.38 | 10 |
| TanStack `basic` @55735fc | code-based | 4 | 4 | 1.00 | 1.00 | 8 |
| TanStack `kitchen-sink` @55735fc | code-based | 10 | 10 | 1.00 | 1.00 | 10 |
| RR v7 framework-mode fixture | file-based (framework) | 0 | 3 | 0.00 | 0.00 | 0 |

## Findings → issues

- **TanStack file-based path semantics (#282):** `index`/`route` suffix
  segments emitted literally (`/posts/index`, `/dashboard/route`) instead of
  collapsing to the parent path; `(paren)` pathless folders kept
  (`/(this-folder-is-not-in-the-url)/route-group`); `-`-prefixed non-route
  folders emitted as routes (`/expensive/-components/Expensive`); nested
  pathless layout routes missed (`/route-a`, `/route-b`).
- **React Router framework mode (#283):** `app/routes/*` + `routes.ts`
  config produces zero routes — extension handles code-declared routes only.
- **React Router v5 nested routes (#284):** on mattermost-webapp, 3 of 11
  routes missed — `/`, `/:team/activity-and-insights`
  (`center_channel.tsx:134`), `/:team/threads/:id` — consistent with the
  scanner walk not descending through non-Route wrapper elements.

## What works perfectly

React Router v7 JSX (nexiq-ui) and TanStack code-based routes
(`createRoute`/`createRootRoute`) scored 1.00 recall / 1.00 precision on
both corpora, with route links extracted (8–78 per corpus). Code-declared
routing — the shapes most production React Router and code-based TanStack
apps use — is solid. File-based filename semantics (TanStack) and
framework-mode conventions (React Router) are the gaps.
