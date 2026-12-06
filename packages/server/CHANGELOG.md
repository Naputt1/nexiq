# @nexiq/server

## 1.2.0

### Minor Changes

- 411313b: feat(analyser): persist dynamic import() targets as `dynamic-import` relations

  `get_change_impact` follows the file-level edge into dynamically loaded modules,
  and `find_unused_exports` suppresses exports of dynamically imported files.
  Package DB schema bumps to v13; older caches are dropped and re-analyzed once.

- a9d9d81: feat(server): find_unused_exports MCP tool — conservative unused-export candidates
- dd7d7f9: feat(server): get_change_impact MCP tool — transitive reverse impact over the relation graph

### Patch Changes

- 49e1240: fix(analyser): stop relations from losing file_id/data_json and duplicating every run (#75)

  Package DB schema bumps to v12; older package caches are dropped and re-analyzed once.

- 54f152c: fix(server): debounce + single-flight watcher re-analysis; expose lastRunAt/stale on get_workspace_info
- Updated dependencies [411313b]
- Updated dependencies [49e1240]
  - @nexiq/analyser@1.2.0
  - @nexiq/shared@1.1.1
  - @nexiq/extension-sdk@1.1.1
  - @nexiq/nextjs-extension@0.1.1
  - @nexiq/react-router-extension@0.1.1
  - @nexiq/route-view-extension@0.1.1
  - @nexiq/tanstack-extension@0.1.1

## 1.0.4

### Patch Changes

- Updated dependencies [41543d6]
  - @nexiq/extension-sdk@1.0.7
  - @nexiq/analyser@1.0.1

## 1.0.3

### Patch Changes

- Updated dependencies [d9a3b3b]
  - @nexiq/extension-sdk@1.0.6
  - @nexiq/analyser@1.0.1

## 1.0.2

### Patch Changes

- Updated dependencies
  - @nexiq/extension-sdk@1.0.5
  - @nexiq/analyser@1.0.1
