---
"@nexiq/analyser": patch
---

Speed up per-usage scope resolution by indexing child scopes and function spans per scope, replacing the per-query scan of every variable with a binary search.
