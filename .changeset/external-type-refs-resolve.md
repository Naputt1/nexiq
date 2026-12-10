---
"@nexiq/analyser": patch
---

Keep props and state types resolvable when they reference an external type (`React.ReactNode`, library types) instead of failing the whole type and reporting an unresolved `comPropsTsType` task.
