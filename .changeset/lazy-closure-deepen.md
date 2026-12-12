---
"@nexiq/server": patch
---

Graph-wide tools (`get_component_hierarchy`, `get_relations`,
`trace_data_flow`, `get_change_impact`) on index-tier projects now deepen
only the files reachable from their seeds — following relation edges and
import hops in both directions, within a per-query budget — instead of
deepening the whole project first. Answers stay labelled partial when the
closure cannot complete (budget exhausted, a file fails to deepen, or a
package database cannot be read); projects whose seeds cannot be located
at the index tier fall back to deepening everything. `find_unused_exports`
keeps the deepen-everything behaviour because its candidates are global.
