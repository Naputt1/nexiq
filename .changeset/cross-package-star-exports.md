---
"@nexiq/analyser": patch
---

Resolve cross-package imports through `export *` / `export type *` barrels. A name re-exported by a barrel looked undeclared to the merge, so the import was reported as `No matching export found`; on OpenChamber that was 164 cross-package imports (now 3). The package handoff now carries each file's star targets, and the merge accepts an export reached through the barrel's transitive closure, indexed under every subpath form the resolver accepts.
