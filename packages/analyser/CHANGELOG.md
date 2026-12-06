# @nexiq/analyser

## 1.2.0

### Minor Changes

- 411313b: feat(analyser): persist dynamic import() targets as `dynamic-import` relations

  `get_change_impact` follows the file-level edge into dynamically loaded modules,
  and `find_unused_exports` suppresses exports of dynamically imported files.
  Package DB schema bumps to v13; older caches are dropped and re-analyzed once.

### Patch Changes

- 49e1240: fix(analyser): stop relations from losing file_id/data_json and duplicating every run (#75)

  Package DB schema bumps to v12; older package caches are dropped and re-analyzed once.

- Updated dependencies [49e1240]
  - @nexiq/shared@1.1.1
