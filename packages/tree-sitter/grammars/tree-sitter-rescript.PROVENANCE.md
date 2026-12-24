# Vendored ReScript grammar

`tree-sitter-rescript.wasm` is an unmodified copy from the npm package
[`tree-sitter-wasm@2.0.5`](https://www.npmjs.com/package/tree-sitter-wasm/v/2.0.5), copied by
`scripts/vendor-grammars.mjs` alongside the other languages in
`tree-sitter-wasm.PROVENANCE.md`.

- Source: `tree-sitter-wasm@2.0.5/out/rescript/tree-sitter-rescript.wasm`
- Size: 1,053,525 bytes
- SHA-256: `929893f357aec8bcae51e340b5cf7fec23d8c244d56476e08099372ef84a018e`
- ABI: 15 (32 fields, 352 node types, read from `Language` in `web-tree-sitter@0.25.10`)
- Upstream grammar project: [rescript-lang/tree-sitter-rescript](https://github.com/rescript-lang/tree-sitter-rescript) (MIT)
- The upstream MIT license text is kept in `tree-sitter-rescript.LICENSE.md`; the aggregate package's own MIT license is in `tree-sitter-wasm.LICENSE.md`.

## Why this one moved here

The previous `tree-sitter-wasms@0.1.13` dependency shipped an ABI 14 build pinned to
rescript-lang/tree-sitter-rescript commit `6376fa028f31aa4e26ca2c8f007e322cd2a5eb4a`. That build
rejected the probed top-level `let x = 1` shape unless the file ended with a newline. The
`tree-sitter-wasm@2.0.5` build parses that shape with or without a trailing newline, so source text
can still be passed through unchanged without a false parse error. `tree-sitter-wasms` is no longer a
dependency of this package.
