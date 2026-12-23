# Bundled ReScript grammar provenance

The ReScript entry loads the prebuilt `tree-sitter-rescript.wasm` already shipped by the
installed `tree-sitter-wasms@0.1.13` dependency:

- File: `node_modules/tree-sitter-wasms/out/tree-sitter-rescript.wasm`
- Size: 677,948 bytes
- SHA-256: `ae18d46336768b6c0eea07eb0b003408848766b3b67df1d807b40cbd93017bda`
- ABI: 14 (30 fields, 326 node types, read from `Language` in `web-tree-sitter@0.25.10`)
- Grammar project: [rescript-lang/tree-sitter-rescript](https://github.com/rescript-lang/tree-sitter-rescript)
- Pinned by `tree-sitter-wasms@0.1.13` `package.json` -> `devDependencies.tree-sitter-rescript`: `github:rescript-lang/tree-sitter-rescript#6376fa028f31aa4e26ca2c8f007e322cd2a5eb4a`
- Upstream license at that commit: MIT, Copyright (c) 2021 Victor Nakoryakov — full text in `tree-sitter-rescript.LICENSE.md` (fetched from https://raw.githubusercontent.com/rescript-lang/tree-sitter-rescript/6376fa028f31aa4e26ca2c8f007e322cd2a5eb4a/LICENSE)
- `tree-sitter-wasms@0.1.13` itself declares the Unlicense for its package; the upstream grammar license above is kept here because the dependency tarball does not include per-grammar license files.

## Why this one is not vendored

The bundled binary parses the probed declarations and imports repeatedly with one cached
`Language` and two parsers (see `packages/tree-sitter/tests/grammar.spec.ts`). The only
notable shape is that `let x = 1` without a trailing newline parses as an ERROR node; real
files normally end with a newline, and the extractor deliberately passes source text through
unchanged and reports `parseError` rather than rewriting it. No new npm dependency or local
wasm copy was added for ReScript.
