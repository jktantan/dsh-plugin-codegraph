# Vendored grammars from tree-sitter-wasm

These wasm files are unmodified copies from the npm package [`tree-sitter-wasm@2.0.5`](https://www.npmjs.com/package/tree-sitter-wasm/v/2.0.5).
The package is a devDependency only; the published plugin ships these files
and loads them from this directory, so users do not install the full grammar set.

- Package version: `2.0.5`
- License: MIT, Copyright (c) 2026 Crysthamus — full text in `tree-sitter-wasm.LICENSE.md`
- The package compiles each grammar from its upstream project; see its README and repository for pinned commits and signing.
- Regenerate with `pnpm --filter @jktantan/dsh-plugin-structgraph-tree-sitter run vendor:grammars`.
- Verify without writing with `pnpm --filter @jktantan/dsh-plugin-structgraph-tree-sitter run check:grammars`.

| Grammar | File | Bytes | SHA-256 |
|---|---|---:|---|
| python | tree-sitter-python.wasm | 456,587 | `2091d112a2989c54c2157a0a9a62c06d41a5ef3e40fd71f19cde7b4663bdd028` |
| go | tree-sitter-go.wasm | 217,720 | `fd9af2da4da88b2537d4a33ce4739dd478cc5b141fdce4cdcf9a0e464b91b614` |
| java | tree-sitter-java.wasm | 419,586 | `e430a1a344388d6d3bc9f87144dec0d204fca37fafe5f4ab23c51060972a2ac5` |
| c | tree-sitter-c.wasm | 625,921 | `7b80a64003e8ef8cde197329ee0167e9270f67663f2e6c6ef7d67b5425998aac` |
| cpp | tree-sitter-cpp.wasm | 3,454,741 | `285a0d1da90e6cdea639ddf1b925ebca567d24b68d13c418ea92f5a6b7c099dd` |
| c_sharp | tree-sitter-c_sharp.wasm | 7,252,162 | `c43a94bd8b9c5e005618749c4f487438d775d1e79e99776ee25505e314496590` |
| php | tree-sitter-php.wasm | 1,059,504 | `ff6dad3011d257e1952b1fbf523d37fca05825a43b304fc6dc38cf8a45ff7393` |
| rust | tree-sitter-rust.wasm | 1,113,104 | `dc7f9b4d182af6b8332b44cfb8d24c0b25892900b006af5ce7eafdef8c976d5a` |
| ruby | tree-sitter-ruby.wasm | 2,120,596 | `5f219ce0e82a90f8f0badc3d4cb26c4332495f380a58819f6cca8bfec8ed5597` |
| zig | tree-sitter-zig.wasm | 696,929 | `c239344ce2612c87937445deb27af5083476fea7842b7bad6cf34c4db446c48a` |
| kotlin | tree-sitter-kotlin.wasm | 4,086,561 | `82f658c6d6e07f0c2a421ab7e1308763fffa16627c7d10e9dd9f6f9a4f9ff25a` |
| swift | tree-sitter-swift.wasm | 3,317,127 | `3553bb4258b20fe3514c12a6e68d990036b9446e528283ec6ab79ede8854e791` |
| dart | tree-sitter-dart.wasm | 1,199,984 | `c907bc445b561fc5e37a145e290ea0831932aea06e34b70045b655cecfa0050d` |
| scala | tree-sitter-scala.wasm | 3,850,225 | `b77bab5adc8f838178ba469db065fa4a1aa250c419530e85fd2e470c080515e1` |
| solidity | tree-sitter-solidity.wasm | 511,141 | `6c3f6d55654a2eec52ebc5f631e18b64ec6b41a5d413e5da9375a327c79a0977` |
| rescript | tree-sitter-rescript.wasm | 1,053,525 | `929893f357aec8bcae51e340b5cf7fec23d8c244d56476e08099372ef84a018e` |

TypeScript/TSX, JavaScript, Lua and Bash are not in this table: they keep their
own vendored assets and provenance notes because their versions are matched to
the Rust addon or fix defects in older aggregate builds.
