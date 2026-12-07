---
"@nexiq/server": patch
"@nexiq/analyser": patch
---

fix(server): make the analysis-worker timeout tunable and attributable

A cold open of a large monorepo could exceed the hard-coded 600s fork timeout
in the post-package workspace merge, failing with no indication of where the
worker was. `NEXIQ_ANALYSIS_TIMEOUT_S` now sets the limit (seconds, default
600, `0` disables it), and a timeout error reports the elapsed time, the
configured limit, the analysed root and the tail of the worker's stderr.

The analyser worker also writes workspace merge progress (packages analysed,
cross-package resolution done, finishing run) to stderr, so the parent's
timeout diagnostics show which post-package phase was running.
