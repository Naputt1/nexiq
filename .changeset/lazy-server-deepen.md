---
"@nexiq/server": minor
"@nexiq/shared": minor
---

feat(server): deepen index-tier files when a symbol query needs them

A project stored with `"analysisTier": "index"` now answers `get_symbol_info`
from full data for the files that declare the symbol: the server keeps the
package databases open, deepens those files once, and re-reads. Usage answers
stay labelled `completeness: "partial"` while render edges live only in
consumer files that have not been deepened, and a full-tier project behaves as
before.
