# oxc analyser feasibility spike (issue #133)

Archived evidence for the M0 spike: can the `@nexiq/analyser` front end move from
`@babel/parser` + `@babel/traverse` to Rust (`oxc_parser` + `oxc_semantic`)?

- Base: `origin/main` @ `1641749`
- Branch: `perf/analyser-oxc-spike`
- Rust: 1.97.1. oxc crates **0.158.0** (0.161.0 requires rustc 1.98).
- JS: `@babel/parser` 7.29.7, Node 24.14.1, fixture `benchmarks/projects/large`
  (3,931 files, 23,593,592 bytes; git-ignored, not in this repo).

This directory is spike evidence, not production code. Scripts contain the
absolute `/tmp/oxc-spike` paths they were run with; copy the directory there to
re-run them. No PR was opened.

## Layout

- `files.json` – deterministic 100-file sample (seed, tags and sizes).
- `js/select.mjs` – builds the 100-file sample from the fixture.
- `js/babel-bench.mjs` – per-file + whole-set Babel parse timing (100 files).
- `js/full-babel.mjs` – whole-corpus Babel parse timing.
- `js/ids.mjs` – emits id vectors from the real `getDeterministicId`.
- `js/diff.mjs` – diffs Rust extract vs JS `fileData` for 3 files.
- `rust/` – oxc benchmarks, coverage harness, scope probe, extractor, id verifier.
- `id-vectors.json` / `id-vectors.md` – 28 vectors, JS output.
- `results/` – raw outputs used by the issue report.

## Headline results

100 files / 2,743,270 bytes (single-thread, warm, in-memory):

| measurement | median |
|---|---:|
| Babel parse | 37.8 ms |
| oxc parse | 3.03 ms (**12.5x**) |
| oxc parse + semantic (`new_linter`) | 5.50 ms (**6.9x**) |

Whole corpus / 3,931 files / 23,593,592 bytes:

| measurement | median |
|---|---:|
| Babel parse | 472.8 ms |
| oxc parse | 51.3 ms (**9.2x**) |
| oxc parse + semantic (`new_linter`) | 94.3 ms (**5.0x**) |
| same, 8 threads (`std::thread::scope`) | 21.8 ms (4.2x over 1 thread) |

Parser diagnostics: 0/3,931. API coverage: 26/26 constructs parsed and passed
semantic validation.

## Id parity

`getDeterministicId` is plain xxh3-64, seed 0, streaming every input in order:

```ts
const hasher = xxh3.Xxh3.withSeed(0n);
for (const input of inputs) hasher.update(input);
return hasher.digest().toString(16); // lowercase, no zero padding
```

Rust equivalent that matched 28/28 vectors byte for byte:

```toml
xxhash-rust = { version = "0.8.21", features = ["xxh3"] }
```

```rust
let mut h = xxhash_rust::xxh3::Xxh3::with_seed(0);
for input in inputs { h.update(input); }
format!("{:x}", h.digest()) // lowercase, no zero padding
```

Inputs are concatenated with no separator. The JS memoisation cache does not
change values. Buffers hash their raw bytes. Leading-zero nibbles are dropped by
both `BigInt::toString(16)` and Rust `{:x}`; vector 8 pins that behaviour.

The parity harness also surfaced a cache-key collision in the JS implementation
([#140](https://github.com/Naputt1/nexiq/issues/140)); it does not change the hash
algorithm, and all vectors have `id == id2`.

## Caveats

- Timings are warm in-memory parse only; the reported 2.05 s `workerParse`
  includes file I/O, worker IPC and cold caches. Ratios, not absolute times,
  are the transferable result.
- The Rust extractor covers a subset (components, top-level/member vars, class
  state, `useState`, JSX tree, imports/exports) on 3 files. It does not port
  `usageCollector`, prop extraction, type inference or relation building.
- Syntax acceptance is not AST-shape equivalence. Node shapes, parentheses,
  comments and TS type nodes still need mapping during the port.
