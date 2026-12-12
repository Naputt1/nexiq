---
"@nexiq/server": patch
---

Discover symbol consumers across all workspace packages on index-tier projects. Importer deepening in `findSymbol` now uses a per-package import index built from every package database (resolving stored import sources against candidate paths, workspace package names, and directory indexes) instead of only the root database, and deepens files through explicit per-package targets. Usage answers are reported verified only when every package database was scanned and no workspace import went unresolved.
