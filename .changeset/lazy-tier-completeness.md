---
"@nexiq/server": patch
"@nexiq/shared": patch
---

Graph-wide tools and symbol usages are trustworthy on index-tier projects: hierarchy, relations, change impact, data-flow trace, and unused-exports now deepen all remaining index files before answering instead of silently returning missing edges, and `findSymbol` also deepens the files that import the definition (found via the import entities the index tier stores) so usage lists can be reported `verified`. A failed or capped deepen flips the answer to `partial` with a reason. `get_relations` gains `completeness`/`partialReason` like the other tools, and project status reports the stored tier, index-file counts, and files deepened on demand.
