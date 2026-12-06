---
"@nexiq/server": patch
---

fix(server): fail loudly when the analysis worker exits without fresh output

A worker that exits `0` without running the analysis (the #96 entry-guard
class of bug) was treated as a successful run: the parent read no fresh cache
file and returned an empty graph, silently, so every tool answer was wrong.
A successful exit now requires the output the worker was asked to produce — a
`cacheFile` or `sqlitePath` with an mtime at or after the worker start — and
otherwise logs and throws an error naming the analysed path, the expected
output file, and the worker start time. Worker crashes, fork errors, and the
600s timeout now propagate to the caller instead of returning an empty graph
too, so `open_project` fails visibly rather than serving an empty analysis.
