# plan/change-impact-direction.md — impact walk must follow consumers

Status: implemented, tests green, awaiting PR. Fixes #104.

## Problem

`get_change_impact` walked every relation with `WHERE r.to_id IN (frontier)` and
collected `from_id`, so seeding on X returned X's dependencies instead of X's
consumers. The unit fixture encoded the same inverted direction, which is why
the bug shipped green.

The analyzer is not uniformly child→parent. Direction is kind-dependent:

- consumed→consumer: `render`, `import`, `dependency`, `usage-read`
  (e.g. `render`: rendered child `from_id` → renderer `to_id`).
- consumer→consumed: `usage-call`, `usage-render-call`, `usage-write`,
  `re-export`, `dynamic-import` (e.g. `usage-call`: caller `from_id` →
  callee `to_id`).

A blanket inversion would therefore have broken the kinds that already walked
the right way, including the existing dynamic-import test.

## Decisions

- `packages/server/src/changeImpact.ts` keeps one BFS but partitions the
  requested kinds per hop: forward kinds query `from_id IN (frontier)` and yield
  `to_id`; backward kinds query `to_id IN (frontier)` and yield `from_id`;
  `dynamic-import` still matches the frontier's file against `to_id` and yields
  its importer. The consumer endpoint is aliased as `consumer_id`, so downstream
  metadata/visited logic is direction-agnostic.
- `via` keeps the existing `${parent.via}<-${kind}` format and is built from the
  seed outward (leftmost label is the first hop). Labels now name the relation
  by which each node consumes the previous one.
- `symbol:import:<file>:<name>` consumers have no entity row; their file/name
  are reconstructed from the id so an import hop is readable and the next hop
  still resolves the importing file's usage edges.

## Tests

- Fixture now encodes the real analyzer direction (`App` renders `Button` ⇒
  `Button -> App`) with transitive (`Page`), diamond (`Shell` reached via `App`
  and `Card`), and cycle (`CycleA`/`CycleB`) cases.
- Added a dedicated fixture covering all consumer→consumed kinds, import
  bindings, and a mixed `usage-render-call<-render` chain.
- Added a guard test that seeding `App` never returns its child `Button`.

## Verification

- `packages/server/src/changeImpact.ts`: 100% statements/lines/functions
  (`pnpm vitest run --coverage src/changeImpact.test.ts`).
- `packages/server` full suite, root `pnpm test`, `pnpm typecheck`, `pnpm lint`.
- Bench `large-D1..D4`: not runnable from this worktree; the
  `benchmarks/projects/large` corpus is a symlinked fixture absent here, and the
  truth file in this branch has no D queries. Main checkout has the warm cache.
