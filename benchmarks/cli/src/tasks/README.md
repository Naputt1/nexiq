# Realistic-task pilot harness

End-to-end fix tasks harvested from real merged work, seeded at the parent of
the real fix commit. The agent gets a symptom-only prompt (no symbol names),
edits the repo with either the nexiq graph tools or a grep/read/edit arm, and
a hidden verify command (the fix's own test, overlaid from the fix commit)
decides pass/fail. Token accounting matches the correctness harness
(local tiktoken once-per-message + summed provider usage).

## Tasks

| id | seed | hidden verify | prompt shape |
|---|---|---|---|
| `chat-table-edge-fade` | `c7e4188ede` (openchamber v2.8.2) | `node --test scripts/perf/markdown-table.browser.test.mjs` (CDP/Chrome) | CSS-inset symptom only |
| `btw-mobile-keyboard` | `aa45f5e7b1` (pre-#8661) | `bun test packages/ui/src/components/chat/useMobileAutocompleteMaxHeight.test.tsx` | mobile keyboard oscillation symptom only |
| `lead-digest-popup-opaque` | `f613498eff` (pre-#7713) | `bun test src/styles/designSystem.surfaces.test.ts` | see-through popover symptom only (issue #7712) |

Source worktrees live outside this repo (`/Users/naputt/code/openchamber-*`);
defs in `src/tasks/tasks.ts` carry absolute paths and pinned SHAs.

## Running

```bash
pnpm --filter @nexiq/benchmark-cli run tasks --task=chat-table-edge-fade --trials=3
NEXIQ_BENCH_MODEL=muse-ember-1.1-free pnpm --filter @nexiq/benchmark-cli run tasks --task=btw-mobile-keyboard --trials=3
pnpm --filter @nexiq/benchmark-cli run tasks --task=chat-table-edge-fade --verify-only   # seed must FAIL verify
pnpm --filter @nexiq/benchmark-cli run tasks --task=chat-table-edge-fade --check-prep    # scoped analysis cache build only
```

Mechanics worth knowing:

- Each task prepares a detached worktree copy at the seed commit, assembles
  `node_modules` symlinks from sibling checkouts of the same repo (bun
  isolated layout: per-package links must resolve), builds the nexiq cache
  once (analysis scoped via `subProject` to `packages/ui/src`; whole-repo
  analysis OOMs the workers), then resets in place between trials.
- Arm tool sets: nexiq = full MCP listing; grep = list/read/grep/shell + the
  three edit tools. Steering is symmetric on budget/commit/verify discipline,
  graph-first guidance only on the nexiq arm.
- Agent self-verification inside the copy is unreliable (assembled install);
  the hidden verify overlay is the only pass/fail signal.
- Long runs: set `NEXIQ_TASKS_PIDFILE` and arm a pidfile watchdog — the bench
  can burn 30 iterations per trial and a hung exit previously ate a run.

## Pilot results (2026-12-14, Muse Ember 1.1 Free, full profile, 3 trials/arm)

### chat-table-edge-fade — `results/tasks_2026-12-14T19-54-34.340Z.json`

| arm | verified | mean API | mean local | calls | turns |
|---|---|---|---|---|---|
| nexiq | **3/3** | 1,581,781 | 76,734 | 33 | 27 |
| grep | 1/3 | 1,960,995 | 117,251 | 32 | 30 |

Savings: api **+19.3%**, local +34.6%, calls −3.1%. Grep's two failures never
edited a file (`changed=0`, shell thrash to max-iterations).

### btw-mobile-keyboard — `results/tasks_2026-12-14T20-30-08.361Z.json`

| arm | verified | mean API | mean local | calls | turns |
|---|---|---|---|---|---|
| nexiq | **2/3** | 2,219,041 | 124,491 | 40 | 27 |
| grep | 1/3 | 2,128,411 | 139,346 | 31 | 30 |

Savings: api −4.3% (nexiq more), local +10.7%, calls −29.0%. Nexiq trial 1
never edited; trials 2–3 independently recreated the upstream fix shape
(same hook/test filenames). Grep trial 2 verified with a near-identical file set.

### lead-digest-popup-opaque — `results/tasks_2026-12-15T02-37-10.011Z.json`

| arm | verified | mean API | mean local | calls | turns |
|---|---|---|---|---|---|
| nexiq | **2/3** | 2,656,291 | 132,822 | 45 | 30 |
| grep | 0/3 | 2,532,524 | 172,890 | 32 | 30 |

Savings: api −4.9% (nexiq more), local +23.2%, calls −40.6%. All three grep
trials ended `changed=0` — the agent never edited anything. Nexiq trial 3
edited 4 files but failed the surface-pairing assertion.

### Reading these numbers

- **Verification rate is the headline**: nexiq 7/9 vs grep 2/9 across the
  three tasks. On ambiguous symptom-only prompts, graph discovery reliably
  locates the edit site; grep frequently never edits at all.
- **Token absolutes are inflated by agent behavior, not tool size**: most
  trials run 22–30 iterations (verifying via shell, thrashing on cwd), and
  provider history replay multiplies unique content ~15–20×. Relative
  savings move with completion behavior as much as with tool payloads.
- n=3 trials/task, one model, one attempt per cell — directional, not a gate.
