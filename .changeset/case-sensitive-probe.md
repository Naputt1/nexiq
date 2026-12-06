---
"@nexiq/analyser": patch
---

fix(analyser): resolve import targets against analysed file keys

Import and dynamic `import()` targets were probed only with `fs.existsSync`.
On case-insensitive volumes (macOS APFS) that matched `Lazy.tsx` while probing
`lazy.tsx`, persisting a target that is not an analysed file key; on
case-sensitive volumes a same-name file with a different case could win.
Resolution now checks the package's analysed paths first (exact, then an
unambiguous case-insensitive match) and keeps the on-disk probe only for files
outside the analysed set. Worker sessions receive the same key list.
