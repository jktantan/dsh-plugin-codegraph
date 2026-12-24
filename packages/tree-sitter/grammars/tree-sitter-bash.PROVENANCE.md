# Vendored Bash grammar

`tree-sitter-bash.wasm` is the unmodified `tree-sitter-bash.wasm` release asset from
[tree-sitter/tree-sitter-bash v0.25.1](https://github.com/tree-sitter/tree-sitter-bash/releases/tag/v0.25.1).

- Release tag: `v0.25.1`
- Commit: `a06c2e4415e9bc0346c6b86d401879ffb44058f7`
- Asset: https://github.com/tree-sitter/tree-sitter-bash/releases/download/v0.25.1/tree-sitter-bash.wasm
- Size: 1,358,224 bytes
- SHA-256: `8292919c88a0f7d3fb31d0cd0253ca5a9531bc1ede82b0537f2c63dd8abe6a7a`
- Upstream license: MIT, Copyright (c) 2017 Max Brunsfeld — full text in `tree-sitter-bash.LICENSE.md`

## Why this one is vendored

The `tree-sitter-wasms@0.1.13` Bash binary (ABI 14, 1,400,214 bytes) in this package's
existing grammar dependency crashes in `web-tree-sitter@0.25.10` when it parses a valid
`case ... esac`: wasm throws `TypeError: resolved is not a function` from
`ts_parser_parse_wasm` (an unresolved wasm import symbol). A fresh parser or a fresh
process does not avoid it, so avoiding the construct is not an acceptable fix. The
grammar maintainers' official v0.25.1 binary (ABI 15) parses `case`, arrays, heredocs,
and the other probed shapes repeatedly across one cached `Language` and two parsers.
Every standalone grammar now loads a vendored asset named by `vendoredWasmPath` in
`LANGUAGE_TABLE`; the other languages are copied from the `tree-sitter-wasm@2.0.5` devDependency
and recorded in `tree-sitter-wasm.PROVENANCE.md`.

No npm dependency was added for this asset. `packages/tree-sitter/package.json` ships the
`grammars/**` directory in the published tarball, and `grammar.ts` resolves the file
relative to its own module URL (the same `src/` and `lib/` depth).
