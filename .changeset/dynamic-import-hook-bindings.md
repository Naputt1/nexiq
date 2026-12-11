---
"@nexiq/analyser": patch
---

Record destructured dynamic imports (`const { useX } = await import("./mod")`)
as named imports, so hook calls and other import-based resolution reach the
loaded module instead of staying unresolved. OpenChamber: unresolved hook calls
43 → 31 across 8,580 files.
