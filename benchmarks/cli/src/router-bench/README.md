# Router bench

Benches the React Router and TanStack Router route scanners against
independent baselines on real projects. See `RESULTS.md` for the measured
table and findings (#282–#284).

## Run

```bash
pnpm install && pnpm build
node benchmarks/cli/src/router-bench/run.mjs
```

Corpora (pinned in `RESULTS.md`):

- `nexiq-ui` — sibling checkout at `/Users/naputt/code/nexiq/nexiq-ui`
  (hardcoded absolute path in `run.mjs`; adjust to your checkout).
- `benchmarks/projects/large` — mattermost-webapp (RR v5 corpus; gitignored,
  clone per the correctness bench setup, or symlink an existing checkout).
- `benchmarks/projects/tanstack-router` — sparse clone of TanStack/router
  (`examples/react/basic{,-file-based}`, `kitchen-sink{,-file-based}`).

The runner writes a temporary `nexiq.config.json` (extensions list) at each
corpus root and removes it after the run. Results JSON lands in `$TMPDIR/router-bench-results.json`.
