---
"@nexiq/analyser": patch
---

Exclude nested workspace packages from their parent package's file set. A package that contains another workspace package no longer analyses the nested package's files, so one canonical path cannot land in two package DBs (which made `golden:dump` abort with `duplicate canonical path`) and the parent no longer pays to analyse the same file twice (#209).
