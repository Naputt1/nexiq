# plan/router-support.md — React Router scanning via extension

Status: implemented, awaiting final verification + PR.

## Decisions

- Router support lives in extension packages, not the analyser core (RouteScanner
  interface in `@nexiq/extension-sdk`, orchestration already in
  `packages/server/src/projectManager.ts:runRouteScanners`).
- One extension package per router library. This slice:
  `packages/react-router-extension`. Later: `nextjs-extension`, `tanstack-router-extension`.
- First version is scanner-only (writes `routes`/`route_links`). A `get_routes`
  MCP tool can follow inside the same extension via `Extension.mcpTools`.
- The dead stub `packages/analyser/src/routerParser/` is deleted (predates the
  extension design; only a stub-coverage test referenced it).

## Progress

- [x] extension-sdk: `initRouteTables(db)` helper + tests
      (`tests/initRouteTables.test.ts`).
- [x] `packages/react-router-extension`: ReactRouterScanner
      (`supported()` via package.json deps; Babel-based extraction of JSX
      `<Routes>/<Route>` trees, `createBrowserRouter`/`createHashRouter`,
      `useRoutes`; element resolution to component symbols; `Link`,
      `useNavigate`, `Navigate` → `route_links`; delete-then-insert per scan,
      ids prefixed `rr:`/`rrl:`, idempotent). Tests in `tests/`.
- [x] `packages/server/package.json`: workspace dep on the new extension so
      bare `import()` in `loadExtensionModule` resolves it.
- [x] Deleted `packages/analyser/src/routerParser/` + coverage-test references.
- [x] Fixture `packages/sample-project/router` (declarative routes +
      `createBrowserRouter` + links) with its own `nexiq.config.json`
      registering `extensions: ["@nexiq/react-router-extension"]`.
- [x] Integration probe: analyze fixture with `sqlitePath`, run scanner, inspect
      SQLite — 10 route rows (nesting, params, kinds, symbol ids), 5 route
      links, rescan idempotent.

## Next steps

- [x] `pnpm test`, `pnpm typecheck`, `pnpm lint` green.
- [x] PR: https://github.com/Naputt1/nexiq/pull/65 (branch
  feat/router-extension-react-router, worktree wt/router-extension).

## Known follow-ups (filed as issues, not fixed here)

- #59 extension loader ignores analyzed project's node_modules (DOCS mismatch).
- #60 DatabaseData.routes/route_links never populated by getAllData/getDatabaseData.
- #61 workspace mode: scanners receive only the root package DB while SDK
  aggregation expects per-package routes tables.

## Follow-ups shipped (this session)

- fix/extension-loader-node-modules — resolves extensions from the analyzed project's node_modules (#59) — PR #66
- fix/db-get-all-data-routes — getAllData reads routes/route_links, SqliteDB exported from @nexiq/shared (#60) — PR #67
- fix/workspace-route-scanner-packages — scanners run per workspace package DB with writable handles (#61) — PR #68
- feat/get-routes-mcp-tool — react-router-extension_get_routes MCP tool (routes + route_links + totals) — PR #69
- Extension stays in-monorepo (matches component-extension/file-extension/extension-scaffold); revisit separate-repo split after #59 lands and the RouteScanner contract reaches v1.
