---
"@nexiq/analyser": patch
---

fix(analyser): drain pending work when a task timeout retires the last worker

`WorkerPool.onTaskTimeout` requeued a timed-out batch for retry after retiring
its worker, but when no worker remained nothing dispatched the queue and queued
entries carry no timer until dispatch — their promises hung forever. In the
forked analysis path this left the child alive with an unsettled
`analyzeProject`, so the parent timed out.

Retiring the last worker now takes the same end-state as total worker loss:
the timed-out batch and the queue go to the serial fallback when one is
registered, or are rejected otherwise. With workers remaining, retry behavior
is unchanged.
