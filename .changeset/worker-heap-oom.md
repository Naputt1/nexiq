---
"@nexiq/analyser": patch
---

Scale the per-thread worker heap from the analysis budget instead of clamping
to 192 MB, and fall back to serial in-process analysis when a worker pool dies
so queued files are analyzed instead of silently rejected. Fixes #157.
