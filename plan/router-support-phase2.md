# Router support — phase 2: Next.js + TanStack extensions

Phase 1 (shipped, PRs #65-#69): React Router scanner extension, extension loader
resolving from the analyzed project's node_modules (#59), getAllData routes
read-back (#60), per-package scanner dispatch in workspace mode (#61),
`react-router-extension_get_routes` MCP tool.

## Phase 2 work items (in order)

- [ ] A. Promote shared scanner helpers into `@nexiq/extension-sdk`
      (`src/scannerUtils.ts`): source-tree walking with ignore rules,
      file/entity/symbol resolution, transactional routes/route_links refresh,
      shared get_routes MCP tool factory. Refactor react-router-extension to
      consume them with zero behavior change (all existing tests pass).
- [x] B. `@nexiq/nextjs-extension` — Next.js App Router file-system scanner
      (page/layout/loading/error/not-found/route/template, route groups,
      [param], [...param], [[...param]], @slot) + `sample-project/next-app`
      fixture + own `get_routes` tool. Done on `feat/nextjs-extension`
      (uncommitted): ids `nx:<project-relative file>` / link prefix `nxl:`
      (no links emitted yet); path patterns in Next bracket syntax
      (`/blog/[slug]`); `(group)`/`@slot` excluded from URLs but recorded in
      `data_json.groupNames`/`parallelSlots`; not-found rows carry the guarded
      parent URL; root `app/layout.tsx` emitted as route_type `root` with
      flag `layout`; component symbols resolved via a regex default-export
      name probe + `resolveComponentSymbol` (null when anonymous/unresolvable);
      Link detection skipped for this slice; fixture builds via
      `tsc --noEmit -p tsconfig.app.json` (next stays a runtime dep for
      manifest detection, never executed). 34 tests green; typecheck/lint/
      build + `@nexiq/server` typecheck + fixture turbo build verified.
- [ ] C. `@nexiq/tanstack-extension` — TanStack Router file-based routes
      scanner + `sample-project/tanstack-app` fixture + own `get_routes` tool.
- [ ] D. Workspace-aware `get_routes` (optional `subProject` param) and docs:
      DOCS/EXTENSIONS.md loader section, README supported-frameworks table.
- [ ] E. Full verification: pnpm test, typecheck, lint, integration probe with
      next-app + tanstack-app fixtures; PRs squash-merged in order.

## Conventions (unchanged)

- No `any`; explicit types; `.ts` import extensions; ESM; Node >= 20.
- 100% coverage for backend packages; colocated or scaffold tests.
- One branch/PR per work item, Conventional Commits, squash-merge.
- Fixtures build under turbo (`pnpm test` runs sample-project builds).
