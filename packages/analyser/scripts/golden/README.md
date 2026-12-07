# Golden differential harness

A fidelity gate for the analyser. `golden-dump` runs the analyser over a
project and writes a canonical per-file dump; `golden-diff` compares two dumps
with JSON pointers and exits non-zero on any difference. Every analyser change
(including the Rust/oxc port, #133) must keep the large-fixture self-diff at
zero.

## Usage

```bash
# From the repo root, or with pnpm --filter @nexiq/analyser
pnpm --filter @nexiq/analyser golden:dump -- \
  --root benchmarks/projects/large \
  --out /tmp/golden/large-a \
  --threads 4 \
  --output sqlite

pnpm --filter @nexiq/analyser golden:diff -- \
  --expected /tmp/golden/large-a \
  --actual /tmp/golden/large-b
```

`golden-diff` exits `0` when the dumps are identical, `1` on any content
difference, and `2` on a usage or integrity error (missing manifest, bad JSON,
or a dump file whose checksum no longer matches its manifest entry).

### `golden-dump`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--root <dir>` | required | Project to analyse. |
| `--out <dir>` | required | Dump directory. An existing directory is only replaced when it is empty or already contains a `manifest.json`. |
| `--threads N` | `4` | Analyser worker threads. Recorded in the run header. |
| `--persist-dir <dir>` | `<out>.cache` | SQLite cache. Must live outside `--out`. Deleted before the run unless `--reuse-cache` is passed. |
| `--output sqlite\|memory` | `sqlite` | `sqlite` rehydrates the persisted package blobs; `memory` dumps the merged in-memory files. |
| `--only <substr>` | none | Repeatable. Only dump source paths containing the substring. Applied after analysis. |
| `--limit N` | none | Cap the number of dumped files (after `--only`, sorted by path). |
| `--reuse-cache` | off | Keep the persist directory between runs. |

Both modes persist the package databases: `memory` needs them for block-scoped
variables, which are not part of the merged graph. `sqlite` output is the
contract the Rust port must reproduce, so it is the default.

On a monorepo the two modes are not expected to be identical. `memory` dumps
the merged workspace files and therefore carries cross-package
`import.<name>.resolvedId` values applied during the merge; `sqlite` dumps the
persisted package blobs, which are package-local. Always compare dumps produced
by the same mode.

The persist directory is always removed first by default. A warm SQLite cache
can skip packages in `sqlite` mode (the workspace replay path), and stale rows
from a previous file set would otherwise leak into the dump. Use
`--reuse-cache` only when you explicitly want a warm run.

### `golden-diff`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--expected <dir>` | required | Baseline dump. |
| `--actual <dir>` | required | Candidate dump. |
| `--only <substr>` | none | Repeatable. Compare only files whose source path contains the substring. |
| `--max-details N` | `100` | Cap the number of printed pointer details. `0` suppresses the details section. |

The summary always reports files compared, files differing, missing/extra
files, differing pointers per top-level category (`var`, `import`, `export`,
`tsTypes`, `relations`, `blockScopes`, `defaultExport`, `starExports`,
`entryPoint`, plus `other` and `file`), and the ten worst files.

## Dump layout

```
<out>/
  manifest.json
  <hash>-<encoded>/<hash>-<encoded>/<hash>-<encoded>.json
```

Each per-file dump is:

```json
{ "fileData": { "...": "..." }, "blockedVars": { "...": "..." } }
```

`fileData` is `File.getData()` and `blockedVars` is `File.getBlockedVars()`.
Both are written with compact `JSON.stringify`, in the exact property order the
analyser produces. **Do not sort keys** — byte identity is the contract.

Every source path segment is percent-encoded to filesystem-safe ASCII and
prefixed with a 16-hex SHA-256 digest. The digest keeps `App.tsx` and `app.tsx`
distinct on case-insensitive filesystems, keeps `..` from escaping the dump
tree, and keeps distinct long unicode segments apart after truncation.

`manifest.json`:

```json
{
  "run": {
    "formatVersion": 1,
    "gitRev": "…",
    "node": "v…",
    "threads": 4,
    "output": "sqlite",
    "filesAnalysed": 3931,
    "filesWritten": 3931,
    "totalBytes": 12345678,
    "stripped": ["fileData.fingerPrint", "fileData.package_id"]
  },
  "files": [
    {
      "path": "/src/App.tsx",
      "dump": "…/….json",
      "hash": "…",
      "dumpChecksum": "sha256 of the dump file bytes"
    }
  ]
}
```

The run header is the only place run-level metadata lives. Dump files contain
no timestamps and no absolute paths, so two runs over an unchanged tree are
byte-identical (the manifest included). `files` is sorted by source path.

## Stripped fields

Only two fields are removed from `fileData`, and `manifest.run.stripped`
records them:

| Field | Why |
| --- | --- |
| `fileData.fingerPrint` | `stat.size:stat.mtimeMs` — changes on every checkout or `touch` without a content change. |
| `fileData.package_id` | Workspace identity (`name@version`, or the package path when a package has no name/version). Not produced by file analysis; would make dumps depend on workspace layout. |

Nothing else is stripped. In particular `hash` stays: it is content-derived
and a real analyser output.

## Validation on the large fixture

Fixture: `benchmarks/projects/large` (mattermost-webapp, 3,931 analysed files),
read from the shared checkout. Command:

```bash
NODE_OPTIONS=--max-old-space-size=4096 \
  pnpm --filter @nexiq/analyser golden:dump -- \
  --root <shared>/benchmarks/projects/large \
  --out /tmp/golden/large-a --threads 4 --output sqlite
```

| Check | Result |
| --- | --- |
| Dump wall time (cold cache) | 18.4 s (`19.5–20.5 s` including `pnpm`/`tsx` startup) |
| On-disk size | 163,274,112 bytes (165 MB) |
| Second dump, `diff -r` | byte-identical (exit 0) |
| `golden-diff` self-comparison | 3,931 files compared, 0 differing, 0 pointers, exit 0 |
| Mutated dump pointers / exit | pinned test: `/var/<id>/name/name`, `/var/<id>/children/<id>/tag`, `/relations/0/line`, exit 1 |

## Tests

The harness tests live beside the CLIs and run with the analyser suite:

```bash
pnpm test:analyze
```

They cover path encoding (unicode, spaces, case), pointer generation and
category grouping, `--only` filtering, manifest checksums and corruption,
missing/extra files, the pinned mutation pointers (one var name, one render
child, one relation line), and an end-to-end dump/diff run on
`packages/sample-project/simple`.
