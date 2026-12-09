---
"@nexiq/analyser": patch
---

Speed up workspace cross-package import resolution by indexing each package's handoff exports by name and normalised subpath instead of scanning the whole export array per distinct import. Warm merge on the 15k-file synth fixture: 4.4 s -> 1.3 s, `crossPackageResolve` 3.2 s -> 0.17 s; golden dumps are unchanged.
