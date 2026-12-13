# bench-token-rerun — harness token persistence + A/B rerun + stale-wait tuning

## Status: harness fix + tuning done; agent rerun blocked on model quota (429, resets ~1d 9h from 2026-12-13)

## Why
- README token claims (−35% tuned / −23% evergreen) are stale: skills changed after measurement (agent no longer greps to verify), and the harness never persisted per-arm token totals (console only) — see issue #266.
- `NEXIQ_STALE_WAIT_MS` default (3000 ms) was chosen blind; needs measurement on the large fixture.

## Harness fix (this branch)
- `opencode-go-client.ts`: surface provider `usage` (prompt/completion/total) per turn.
- `agent-runner.ts`: sum API usage across turns (present only if every turn reported); keep local tiktoken estimate as `localTokens`.
- `types.ts`/`scorer.ts`: `ScoredResult` gains `localTokens`, `api*Tokens`, `toolCalls`; aggregates gain `meanLocalTokens`, `meanApiTotalTokens` (null when unrecorded), `totalToolCalls`; new `tokenSavings()` (api/local/calls % vs grep).
- `run.ts`: persist token fields per run, print + store `tokenSavings`. Selftest extended.
- Methodology note: API total is the headline (true consumption incl. re-sent history + tool schemas); local counts each message once and understates multi-iteration arms.

## Tuning outcome (done)
- Warm watcher re-analysis on the large fixture: 4.75–5.18 s across 5 samples (stamp ~100 ms). Default `NEXIQ_STALE_WAIT_MS` raised 3000 → 8000 ms.
- Found + fixed a real bug during tuning (issue #267): dirty-scope comparison missed DB leading-slash paths (`/src/...`) vs absolute watcher paths, so the gate never waited. Shared `normalizeScopePath` + regression test; gate probe after fix waited 5060 ms, then `verified`.

## Next steps
- Evergreen tool layer refreshed 2026-12-13 (hard-F1 0.90, recall 1.00, silent-miss 0%); agent layer blocked: gateway 429 monthly quota. Rerun evergreen + tuned agent A/B after reset (or balance enabled); headline numbers then come from stored `tokenSavings.apiPct`.
- Done: full verify green (typecheck 22, lint 45 tasks, server 419, bench-cli 33). VERDICT phase 10 + README staleness note added. Committing on `fix/bench-token-persistence`.
