---
"@nexiq/analyser": patch
---

Resolve props types imported from another workspace package. Import declarations store
the resolved target path (`../sdk/src/index.ts`), so the same-scope dependency check
never matched and every such type reference stayed unresolved.
