# Vendored JavaScript grammar

`tree-sitter-javascript.wasm` is the unmodified prebuilt binary from the official npm package [`tree-sitter-javascript@0.25.0`](https://www.npmjs.com/package/tree-sitter-javascript/v/0.25.0). It also serves the JSX language entry, which uses the same JavaScript grammar.

- Package version: `0.25.0`
- Release commit: `44c892e0be055ac465d5eeddae6d3e194424e7de`
- Tarball: https://registry.npmjs.org/tree-sitter-javascript/-/tree-sitter-javascript-0.25.0.tgz
- npm integrity: `sha512-1fCbmzAskZkxcZzN41sFZ2br2iqTYP3tKls1b/HKGNPQUVOpsUxpmGxdN/wMqAk3jYZnYBR1dd/y/0avMeU7dw==`
- `tree-sitter-javascript.wasm`: 411,770 bytes, ABI 15, SHA-256 `5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240`
- Upstream license: MIT, Copyright (c) 2014 Max Brunsfeld — full text in `tree-sitter-javascript.LICENSE.md`

## Why this is vendored

`tree-sitter-wasms@0.1.13` ships the older `tree-sitter-javascript ^0.20.3` grammar, while `crates/indexer-rust` compiles `tree-sitter-javascript 0.25.0` against `tree-sitter 0.27`. JavaScript and JSX routed through the old WASM grammar could recover differently from the native engine (the older grammar has known different error recovery and reserved-word handling), breaking the engines' identical-walk contract. The npm release's generated `src/parser.c` has SHA-256 `67209ca7ef6e1a4f74e29e48b5928455f892fe1821a3960fbcd62f4e972f7384` and matches the corresponding file in the locked `tree-sitter-javascript 0.25.0` crate byte for byte.

`LANGUAGE_TABLE` names this file through `vendoredWasmPath` for both `javascript` and `jsx`; the other grammar entries load their own vendored assets (see `tree-sitter-wasm.PROVENANCE.md` for the languages copied from the `tree-sitter-wasm@2.0.5` devDependency). `grammar.ts` resolves the file relative to its own module URL (`src/` and `lib/` are both one level below the package root), and `packages/tree-sitter/package.json` already ships `grammars/**`.
