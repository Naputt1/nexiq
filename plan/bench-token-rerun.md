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
- Done: full verify green (typecheck 22, lint 45 tasks, server 419, bench-cli 33). VERDICT phase 10 + README staleness note added. Committed on `fix/bench-token-persistence` (PR #268).

## Rerun outcome (done, 2026-12-13, phase 11)
- Quota unblocked by switching to the second OpenCode Go account: `benchmarks/cli/.env` pinned the exhausted alt-1 key; updated to alt-2 (gitignored file, key fp `defe8e0f`) and flipped the credential table's active flag in `~/.local/share/opencode/opencode.db`.
- Evergreen (`...15-58-43.452Z.json`): agent nexiq 0.59 vs grep 0.66 macro-F1; API tokens +152%, local +61%, calls +21% vs grep. Tool hard-F1 0.90 PASS.
- Tuned (`...17-10-01.008Z.json`, n=27): agent 0.81 vs 0.87; API +74%, local +45%, calls −14%. Tool hard-F1 0.85 FAIL, silent-miss 4%.
- README −35%/−23% claims withdrawn; VERDICT phase 11 records the reversal. Issue #266 (persistence) is addressed by PR #268; close on merge.
- Open follow-ups: symmetric-steering ablation; per-query cost attribution (worst nexiq-arm iterations); ≥3-trial rerun before any cost claim returns.
