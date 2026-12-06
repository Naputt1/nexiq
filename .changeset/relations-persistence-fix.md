---
"@nexiq/analyser": patch
"@nexiq/server": patch
"@nexiq/shared": patch
"@nexiq/extension-sdk": patch
---

fix(analyser): stop relations from losing file_id/data_json and duplicating every run (#75)

Package DB schema bumps to v12; older package caches are dropped and re-analyzed once.
