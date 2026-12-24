# Vendored Lua grammar

`tree-sitter-lua.wasm` is the unmodified `tree-sitter-lua.wasm` release asset from
[tree-sitter-grammars/tree-sitter-lua v0.5.0](https://github.com/tree-sitter-grammars/tree-sitter-lua/releases/tag/v0.5.0).

- Release tag: `v0.5.0`
- Commit: `10fe0054734eec83049514ea2e718b2a56acd0c9`
- Asset: https://github.com/tree-sitter-grammars/tree-sitter-lua/releases/download/v0.5.0/tree-sitter-lua.wasm
- Size: 54,603 bytes
- SHA-256: `df08a1704e504c70b8dba4a3e6f8e0c99a4fb94e1b1693d2969f53141d09f0d4`
- Upstream license: MIT, Copyright (c) 2021 Munif Tanjim — full text in `tree-sitter-lua.LICENSE.md`

## Why this one is vendored

The `tree-sitter-wasms@0.1.13` Lua binary (ABI 13) in this package's existing grammar
dependency mis-parses after the first reuse of a cached `Language` in one Node process:
valid inputs such as `local x = 1` produce a tree with `ERROR` nodes from the second parse
on. Loading a fresh `Language` per parse works but retains one WebAssembly instance per
file and is not acceptable. The official v0.5.0 binary (ABI 15, exported by the grammar
maintainers) parses correctly across repeated calls and reuses the existing lazy language
cache. Every standalone grammar now loads a vendored asset named by `vendoredWasmPath` in
`LANGUAGE_TABLE`; the other languages are copied from the `tree-sitter-wasm@2.0.5` devDependency
and recorded in `tree-sitter-wasm.PROVENANCE.md`.

No npm dependency was added for this asset. `packages/tree-sitter/package.json` ships the
`grammars/**` directory in the published tarball, and `grammar.ts` resolves the file
relative to its own module URL (the same `src/` and `lib/` depth).
