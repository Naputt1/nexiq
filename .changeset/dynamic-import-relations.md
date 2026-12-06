---
"@nexiq/analyser": minor
"@nexiq/server": minor
---

feat(analyser): persist dynamic import() targets as `dynamic-import` relations

`get_change_impact` follows the file-level edge into dynamically loaded modules,
and `find_unused_exports` suppresses exports of dynamically imported files.
Package DB schema bumps to v13; older caches are dropped and re-analyzed once.
