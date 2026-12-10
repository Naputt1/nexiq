---
"@nexiq/analyser": patch
---

fix(analyser): do not abort when a resolve target belongs to a nested package

A `comAddHook` resolve task can name a file that a nested workspace package
owns, so the package-local `ComponentDB` never loads it. `FileDB.getImport`
asserted on the missing file and killed the whole analysis (OpenChamber:
`File not found: /ui/src/hooks/useRouter.ts`).

The lookup now returns `undefined` — "no import recorded here" — so the task
ends as an ordinary resolve miss instead of taking the run down.
