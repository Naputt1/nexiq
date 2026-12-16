# Store-flow bench

Deterministic bench for the store extension (`store-extension_get_store_flow`)
against real corpora with independent AST truth. See `RESULTS.md` for the
latest numbers and adjudication.

```bash
node benchmarks/cli/src/store-bench/run.mjs
```

Corpora: nexiq-ui (zustand, sibling checkout), mattermost-webapp
(`benchmarks/projects/large`, legacy redux), and a synthetic mixed fixture
built in tmpdir. Exit code 1 while any corpus misses its bar
(defs R/P ≥ 0.90; synthetic exact).
