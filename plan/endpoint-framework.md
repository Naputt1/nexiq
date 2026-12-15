# Endpoint framework (REST/HTTP contracts for extensions)

Goal: a shared, deliberately incomplete endpoint abstraction in the
SDK/shared layer that framework adapters (Express, Next.js, tRPC,
OpenAPI, ...) build on — the same shape Gortex uses (canonical
provider/consumer contracts + confidence), adapted to Nexiq's
post-analysis extension model. No Tree-sitter, no generic
in-worker extension hook, no multi-repo matching.

## Model

- `EndpointContract` in `packages/shared/src/types/endpoints.ts`:
  `{ id, kind, role, framework, source, confidence, method?, path?,
  router?, procedure?, symbolId?, filePath?, line?, column?, data? }`.
- Canonical ids: `http::METHOD::/path/{p1}` (positional params;
  original names in `data.pathParamNames`) and
  `trpc::<router>.<procedure>`.
- Dedicated `endpoint_contracts` table (mirrors `routes` plumbing:
  `initEndpointTables`, `refreshEndpointTables` scoped by framework,
  `getAllData()`/`getTaskData`/`DatabaseData` reads). Occurrence ids
  are deterministic hashes of the contract.
- `matchEndpoints()` pairs providers/consumers by canonical id.
- `createGetEndpointsTool()` exposes the `get_endpoints` MCP tool.
- `applyMountFacts()` (RouterFacts idea): adapters record
  `{ targetFile, receiver, prefix }` facts; contracts on a mounted
  receiver are rewritten to fully mounted paths. Grouping stays
  implicit in the path — no group entity.
- `parseSource` accepts the `decorators` Babel plugin.

## Phases

- [x] Phase 1 — shared model + SDK storage/helpers + `getTaskData`
      plumbing + tests (sdk 67, shared 18 green).
- [x] Phase 2 — adapters: Next.js `route.ts` emits one provider per
      exported HTTP verb (`nextjs-extension`, `get_endpoints` tool);
      `openapi-extension` package reads JSON/YAML specs into provider
      contracts (`framework: "openapi"`, schema refs/status codes).
- [x] Phase 3 — `applyMountFacts` + tests; `parseSource` decorators.
- [x] Phase 4 — `express-extension`: `app.get/post/...`, `app.route()`
      chains, `router.use("/prefix", sub)` mount facts via
      `applyMountFacts` (cross-file import resolution), inline-handler
      synthetic naming in meta. Tests 3 green, lint clean.
- [x] Phase 4.5 — SDK HTTP consumer extraction helpers:
      `fetch`/`axios`/instance `baseURL`/`client.GET(...)`/
      custom aliases + depth-capped wrapper inlining with confidence
      decay. Prerequisite for TanStack Query.
- [x] Phase 5 — `tanstack-query-extension`: detect
      `useQuery`/`useMutation`/`useInfiniteQuery`/`queryClient.*` +
      `queryOptions()`/`mutationOptions()` factories, extract
      normalized `queryKey` (meta only), resolve `queryFn` and emit
      consumer contracts anchored at the inner HTTP call.
      Never a provider; queryKey is never the wire id.
      Done: queryFn resolved inline → same-file → cross-file
      imported wrapper with confidence decay; tests 4 green,
      lint/typecheck clean. SDK consumers in
      `extension-sdk/src/httpConsumers.ts`; tests 75 green.
- [x] Phase 6 — `trpc-extension`: leaf procedures from
      `createTRPCRouter({...})` → `trpc::<router>.<procedure>`
      providers, proxy-chain consumers (`trpc.x.y.useQuery()`),
      procedure-name join refusing ambiguity.
      Done: same-file nesting expanded; cross-file sub-routers
      composed (depth ≤3, standalone emission of composed roots
      suppressed); proxy-chain consumers with procedure-builder
      guard. Tests 5 green, lint/typecheck clean.
- [ ] Conditional — core analyser evidence (member-call edges,
      inline-handler symbols) only if fixtures prove scanner-only
      resolution insufficient. Requires snapshot regen + golden
      zero-diff + measured benchmarks per AGENTS.md.
      Not triggered: scanner-only resolution covered every adapter
      fixture (Express inline handlers via synthetic meta naming,
      TanStack wrapper chains via SDK depth-capped inlining).
      Full verification: `pnpm test` 54/54 tasks, `pnpm typecheck`
      26/26, `pnpm lint` clean (3 pre-existing analyser warnings).

## Real-world sample testing (2026-12-13)

Driven over MCP stdio against cloned samples in the temp dir
(`sample-tests/`), all five endpoint extensions enabled:

- **trpc `express-server`** — 6 tRPC providers (post.*, message.*,
  hello, admin.secret), 5 consumers all matched, 0 orphan consumers,
  plus Express `GET /`. Needed #270 fix (factory aliases).
- **trpc `minimal-react`** — `trpc::greeting` provider+consumer
  matched. Needed #271 fix (workspace manifests) and
  `queryOptions` consumer terminal.
- **trpc `next-big-router`** — 7 tRPC providers + Next.js
  GET/POST `/api/trpc/{p1}` (fetch handler). Consumers use the v11
  handles API (`ensureEntry`/`fromHandle`) — not extracted; known
  limitation, documented here rather than modelled.
- **vercel/commerce** — initially blocked by pre-existing analyser
  bug #272 (`FOREIGN KEY constraint failed`: files referenced a
  missing `packages` row when the root `package.json` has no
  `name`/`version`). Fixed on this branch by a dedicated agent
  session (package ids fall back to the package directory;
  package rows are always written before the file batch);
  commerce E2E now completes and emits `POST /api/revalidate`.
  Golden large-fixture self-diff zero, snapshots unchanged.
- **in-repo `next-app`** — 0 contracts (pages only), no false
  positives.
- **mattermost-webapp** (`benchmarks/projects/large`, 469M) —
  analysis completed, 0 contracts, 0 false positives, 0 server
  errors; tree restored afterwards.

Fixes landed for #270 (factory-alias detection: `const router =
t.router`, transitive aliases, imported `router`; standalone
sub-router suppression when composed in-file) and #271
(`hasManifestDependency` in SDK checks npm/pnpm workspace member
manifests; used by trpc + tanstack-query scanners).

## E2E verification (2026-12-13)

Real server pipeline (MCP stdio) against a sample project exercising
all five adapters (Next.js route verbs, Express mount, OpenAPI spec,
TanStack Query consumers incl. cross-file wrappers, tRPC
provider+consumer): 12 contracts, 5 matched pairs, 0 orphan
consumers. Found and fixed one gap — imported object-property
wrappers (`apiClient.getHealth()`) now resolve in
`resolveImportedWrapper` via `findObjectPropertyHit`
(GitHub issue #269, fixed same session).

## Real TanStack Query example (2026-12-13)

Official `TanStack/query` `examples/react/basic` initially produced
0 contracts: the canonical factory-object pattern
(`useQuery(postsQueries.list())` → `queryOptions({ queryFn: () =>
postsAPI.getPosts() })`) was not followed. Fixed (#273): the
extractor records factory-call arguments and the scanner resolves
the factory body to its `queryOptions` object, then resolves
`queryFn` in the factory file's context. The example now emits
2 consumers (`GET /posts`, `GET /posts/{p1}`); package tests 6/6.

Known remaining TanStack gaps: QueryClient default `queryFn`
pattern, vue/solid/angular query manifest gating.

## Non-goals

- Tree-sitter adoption (Babel covers Nexiq's TS/JS scope).
- Executing extension code inside analyser workers.
- Cross-repo contract matching.
- OpenAPI full-spec fidelity (tags/servers/security ignored).
