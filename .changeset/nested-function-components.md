---
"@nexiq/analyser": patch
---

Resolve hooks and props for components declared inside another function: a
JSX-returning function declaration is a component at any depth, props lookup
walks nested scopes, and hook calls in plain helpers no longer queue a resolve
task that can never succeed.
