---
"@nexiq/server": patch
---

Deepening is chunked (~50 files per pass) with MCP `notifications/progress` reporting when the client supplies `_meta.progressToken`, so long on-demand deepens no longer run silent until the client timeout. New `get_analysis_status` tool reports stored tier counts, session deepen stats and in-flight state; new `cancel_analysis` tool stops an in-flight deepen between chunks (the triggering call answers partial for the unattempted files).
