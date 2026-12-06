---
"@nexiq/analyser": patch
---

fix(analyser): scan symlinked project roots

`getFiles` now resolves the scanned directory with `fs.realpathSync` before
passing it to `fast-glob`, so a project opened through a symlink is analysed
instead of producing zero files.
