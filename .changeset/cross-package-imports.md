---
"@nexiq/analyser": patch
"@nexiq/server": patch
---

feat(analyser): persist cross-package import relations; fix find_unused_exports cross-package blindness

Cross-package imports (including tsconfig aliases and relative imports that
leave a package) are now written to the importing package's `relations` table as
`import` rows from the target export entity id to
`symbol:import:<file>:<localName>`, using the same ids as the merged graph.
No schema change.

`find_unused_exports` now collects usage evidence across all root and workspace
package DBs, so an export imported by another package is no longer reported
unused. `get_change_impact` keeps its alias resolver: it remains necessary for
same-package imports and barrels.

Refs #109, #107.
