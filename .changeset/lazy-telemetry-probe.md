---
"@nexiq/server": patch
---

Persist deepen telemetry across sessions and land the opt-in file-coverage probe. Deepen counters now survive restarts in a `<cache-db>.deepen-stats.json` sidecar (`getStats()` and `get_analysis_status` report sidecar + session totals; a missing or corrupt sidecar starts at zero and is rewritten). The `fileTrace` instrumentation from the coverage investigation is now in-tree behind `NEXIQ_TRACE_FILES=1`: it records which files' analysis rows each tool call reads and writes a JSON summary on exit (`NEXIQ_TRACE_FILES_OUT` to override the path), providing the multi-session data the index-tier default-on decision needs. Both are inert when unused.
