# Vendored TypeScript and TSX grammars

`tree-sitter-typescript.wasm` and `tree-sitter-tsx.wasm` are the unmodified prebuilt binaries from the official npm package [`tree-sitter-typescript@0.23.2`](https://www.npmjs.com/package/tree-sitter-typescript/v/0.23.2).

- Package version: `0.23.2`
- Release commit: `f975a621f4e7f532fe322e13c4f79495e0a7b2e7`
- Tarball: https://registry.npmjs.org/tree-sitter-typescript/-/tree-sitter-typescript-0.23.2.tgz
- npm integrity: `sha512-e04JUUKxTT53/x3Uq1zIL45DoYKVfHH4CZqwgZhPg5qYROl5nQjV+85ruFzFGZxu+QeFVbRTPDRnqL9UbU4VeA==`
- `tree-sitter-typescript.wasm`: 1,413,849 bytes, ABI 14, SHA-256 `778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d`
- `tree-sitter-tsx.wasm`: 1,445,638 bytes, ABI 14, SHA-256 `79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8`
- Upstream license: MIT, Copyright (c) 2017 Max Brunsfeld — full text in `tree-sitter-typescript.LICENSE.md`

## Why these are vendored

The `tree-sitter-wasms@0.1.13` dependency ships the older `tree-sitter-typescript ^0.20.5` grammar, while `crates/indexer-rust` compiles `tree-sitter-typescript 0.23.2`. The native and WASM engines must agree on parse results, not just on the node types the extraction table reads. On this repository's own `packages/tree-sitter/src/vue.ts` the old WASM grammar reports a root parse error (recovering into 64 calls), while the 0.23.2 grammar used by Rust parses the file cleanly (63 calls). The old binary therefore made `auto` and `js` walks disagree.

The npm release ships the same generated C sources as the crate: `typescript/src/parser.c` SHA-256 `74fe453edd70f4eae9af0a1050cbd7943d8971d59165b6aabbaa0a0b716d1aa`, `tsx/src/parser.c` SHA-256 `1902cb53fa7ff5179df89b2eea863165e84c8cc866226419dc26921d8c055885`, `typescript/src/scanner.c` SHA-256 `9125013b42cb888379d9be909f1d73dfb75a37626c2cdbf4122718a2b431a6d3`, and `tsx/src/scanner.c` SHA-256 `d563cd30b2f39718c9ae4292795c5ce03a2ad01954ba3a86ef84c2781a736673` match the corresponding files in the locked `tree-sitter-typescript 0.23.2` crate.

`LANGUAGE_TABLE` names these files through `vendoredWasmPath`; the other grammar entries load their own vendored assets (see `tree-sitter-wasm.PROVENANCE.md` for the languages copied from the `tree-sitter-wasm@2.0.5` devDependency). `grammar.ts` resolves the file relative to its own module URL (`src/` and `lib/` are both one level below the package root), and `packages/tree-sitter/package.json` already ships `grammars/**`.
