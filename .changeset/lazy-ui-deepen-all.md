---
"@nexiq/server": patch
"@nexiq/shared": patch
---

Add a `deepen_all` backend request for the UI's "Deepen all files" action. `ProjectManager.deepenAll` deepens every remaining index-tier file (chunked, cancellable via the existing analysis controls) and returns post-run tier counts plus cumulative deepen telemetry as a `DeepenAllResponse`. Chunk progress streams to the UI as `deepen_progress` messages during the run.
