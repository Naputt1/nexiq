---
"@nexiq/analyser": patch
---

fix(analyser): scale the worker task timeout with batch size

A cold batch containing generated or very large files could exceed the fixed
60s per-task watchdog. Every timeout permanently retired a worker, its retry
usually timed out too, and the package drained serially on large workspaces.
The bound is now `60s + 2s per file` (a 32-file batch gets 124s) and
`NEXIQ_TASK_TIMEOUT_S` overrides the base in whole seconds; `0` disables the
watchdog. Retry, retirement and serial-fallback behavior is unchanged.

Fixes #172
