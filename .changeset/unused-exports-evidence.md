---
"@nexiq/server": patch
---

feat(server): unused-export candidates carry verification evidence

`find_unused_exports` candidates now include an `evidence` object: the
declaration site, how many incoming relation rows were examined, files
searched, and any used near-miss names. High-confidence candidates with clean
evidence can be answered directly; medium/low candidates still need a grep.
