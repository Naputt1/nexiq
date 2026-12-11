---
"@nexiq/analyser": patch
---

Resolve hook calls read from aliased dynamic imports, keep dotted file names such as
`./descriptor.fixture` intact during import resolution, and stop retrying hook calls
bound to a local value (a hook returning a hook, a context value). OpenChamber corpus:
31 hook and 3 cross-package resolve errors left, down from 36.
