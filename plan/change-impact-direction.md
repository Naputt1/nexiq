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
  `dynamic-import` matches a real frontier entry's file against `to_id` and
  yields its importer (alias entries are excluded: their file is where the seed
  is consumed, so a dynamic importer is one hop further). The consumer endpoint
  is aliased as `consumer_id`, so downstream metadata/visited logic is
  direction-agnostic.
- `via` keeps the existing `${parent.via}<-${kind}` format and is built from the
  seed outward (leftmost label is the first hop). Labels now name the relation
  by which each node consumes the previous one.
- `symbol:import:<file>:<name>` consumers have no entity row; their file/name
  are reconstructed from the id so an import hop is readable and the next hop
  still resolves the importing file's usage edges.
- **Import aliases (follow-up).** The analyzer persists no `import` relations in
  per-package DBs; cross-package `import` edges exist only in the merged
  in-memory/file graph (`centralMaster.ts`), so the server-side graph has no
  link from a component entity to the import bindings that reference it. The
  traversal reconstructs those links lazily:
  - frontier names select usage relations whose `displayLabel` matches;
  - the relation's `symbol:import:` endpoint is resolved from its import
    entity's `data_json` (`source`, `importedName`, `type`, `importKind`);
  - the module specifier is mapped back to the owning source DB via the
    per-source `mapFile` prefix, then to a file (exact, extensions, `index.*`);
  - the target export is resolved via `re-export` relation, `exports` row, or
    the `file_blobs` export map. The blob fallback is required because the
    `exports` table primary key is the export id, so a re-export wrapper whose
    export id equals its target (e.g. `confirm_modal_redux/index.ts`) loses its
    row.
  When the target is the frontier node, the import binding becomes a
  same-distance alias. If the importing file only re-exports it at module scope
  (`usage-read` to `scope:module:<file>`), the file's export id becomes the
  alias and the wrapper itself is not reported; otherwise the import symbol is
  the alias, and its usages are discovered on the next hop. This makes
  re-export barrels transparent (D3/D4) and keeps wrapper files out of the
  direct-impact answer.

## Tests

- Fixture now encodes the real analyzer direction (`App` renders `Button` ⇒
  `Button -> App`) with transitive (`Page`), diamond (`Shell` reached via `App`
  and `Card`), and cycle (`CycleA`/`CycleB`) cases.
- Added a dedicated fixture covering all consumer→consumed kinds, import
  bindings, and a mixed `usage-render-call<-render` chain.
- Added a guard test that seeding `App` never returns its child `Button`.

## Follow-up: bench truth D1–D4 (2026-12-07)

The direction fix alone still failed the deterministic impact truth. Root
causes, in order of discovery:

1. **Symlinked fixture analysed zero files.** `getFiles` passed the project path
   straight to `fast-glob`; with a symlinked `benchmarks/projects/large`,
   `cwd` through the link yielded no matches (root DB had 0 files while package
   DBs had a few). `getFiles` now scans `fs.realpathSync(dir)` (falling back to
   the input when resolution fails) while returning the same relative paths.
2. **No persisted import edges.** Root DB had `import relations = 0`; the
   analyzer only puts cross-package `import` edges into the merged graph, never
   into per-package `relations`. Hence consumers that only mention an import
   binding (`dialogType: NotifyConfirmModal`, `styled(GenericModal)`) were
   invisible. The alias reconstruction above fixes this without re-analysis.
3. **Barrels/HOC wrappers counted as direct consumers.** `re-export` rows and
   same-name wrappers were reported at distance 1. Re-exports are now
   transparent aliases; an export id is only treated as an alias when the
   binding is used at module scope, so `export default connect(...)(X)` stays a
   normal consumer (and lands at the correct depth).
4. **Dynamic imports of alias files over-reached.** An alias in file F made a
   dynamic importer of F a depth-1 consumer. Alias entries no longer feed the
   dynamic-import file match.
5. **`exports` PK collision.** The `exports` primary key is the export id, so
   `INSERT OR REPLACE` drops a wrapper row when wrapper and target share the id
   (`/components/confirm_modal_redux/index.ts`). The resolver falls back to
   `file_blobs.data_json.export`, which preserves per-file export maps.

Bench (`pnpm --filter=@nexiq/benchmark-cli correctness --layer=tool --trials=1`):

- before: D1 0.00, D2 0.00, D3 0.00, D4 0.00 (D2/D4 empty; D1/D3 returned
  dependencies/barrels), macro F1 0.00.
- after D-slice: D1 0.97, D2 1.00, D3 1.00, D4 1.00, macro F1 0.99,
  silentMiss 0%. D1's only mismatches are `work_templates/components/modal.tsx`
  (a `styled(GenericModal)` wrapper, which the grep-built truth omits) and
  `work_templates/index.tsx` (renders that wrapper, a real depth-2 consumer the
  truth lists as direct).
- `large-E1`, `large-E4`, `large-F1` all 1.00. `large-F4` reports
  `packages/client/src/index.ts` while truth is `[]`; this is
  `find_unused_exports`, not change impact. `unusedExports.ts:271-273` filters
  evidence sources to `packageName`, so cross-package consumers (e.g.
  `components/msg_typing/msg_typing.tsx` importing `WebSocketMessage`) are never
  consulted. Pre-existing; needs its own issue.

## Verification

- `packages/server/src/changeImpact.ts`: 100% statements/lines/functions
  (`pnpm vitest run --coverage src/changeImpact.test.ts`); branches 91.76%.
- `packages/server` full suite, root `pnpm test`, `pnpm typecheck`, `pnpm lint`.
- Bench D and E/F slices above.
