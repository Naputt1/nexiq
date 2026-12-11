---
"@nexiq/analyser": patch
"@nexiq/shared": patch
---

Link a component loaded through a statically visible `import()` to the
component that renders it. `useOnDemandComponent` (and any other hook that
takes a component loader argument) records the imported component, and the
graph gains a `render` edge from the loaded component to its host, so
lazy-loaded dialogs and panels appear in the component graph instead of
vanishing. Loaders that are closures or factory products stay unlinked.
