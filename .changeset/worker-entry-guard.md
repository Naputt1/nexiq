---
"@nexiq/server": patch
---

fix(server): worker entry guard handles paths with spaces and symlinks

The forked analysis worker compared `import.meta.url` against
`` `file://${process.argv[1]}` ``, which is false for percent-encoded paths
(spaces) and realpath-resolved paths (symlinked directories). In those
checkouts the worker exited 0 without running `main()`, so analysis silently
yielded an empty graph. The guard now compares file URLs and falls back to
`fs.realpathSync` on both sides.
