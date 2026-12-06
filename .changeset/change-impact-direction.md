---
"@nexiq/server": patch
---

fix(server): `get_change_impact` walks consumers, not dependencies

The traversal now follows each relation in the direction that ends at the
consumer, matching the analyzer's per-kind edge direction. Seeding on a symbol
returns the components that render, import, or use it instead of its children.
