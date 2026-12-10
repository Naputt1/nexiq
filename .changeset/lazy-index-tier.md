---
"@nexiq/analyser": patch
---

Add an index-only analysis tier behind `NEXIQ_LAZY_INDEX=1`: imports, exports, top-level declarations and TS types only, with no JSX, render, usage or block-scope work. Off by default and unused by the pipeline until the deepen path lands.
