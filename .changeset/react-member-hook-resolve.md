---
"@nexiq/analyser": patch
---

Do not queue resolve tasks for React hooks called as member expressions (`React.useId()`, `React.useSyncExternalStore()`); they are React builtins, not unresolved workspace hooks.
