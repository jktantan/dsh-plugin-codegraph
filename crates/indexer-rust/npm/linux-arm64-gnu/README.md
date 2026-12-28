# @jktantan/dsh-plugin-codegraph-indexer-linux-arm64-gnu

Native tree-sitter extraction engine for [@jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph) on Linux arm64 with glibc (`linux` + `arm64`).

It is installed automatically as an optional dependency of `@jktantan/dsh-plugin-codegraph-tree-sitter`; do not depend on it directly. When no prebuilt addon matches the host, the plugin falls back to its JavaScript extractor.

The `.node` binary is staged for this platform package by the publish workflow from a native build; a source checkout does not contain it. The addon covers TypeScript/TSX/JavaScript/JSX extraction only — other languages, files whose parse tree contains errors, and hosts without the matching optional package fall back to the JavaScript extractor.

## Contents

- `codegraph-indexer.linux-arm64-gnu.node` — the compiled napi addon for this platform.
- [LICENSE](LICENSE) — the MIT License with the original copyright notice `Copyright (c) 2026 CC ZHAO` and the modifications copyright notice `Copyright (c) 2026 jktantan`.
- [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES) — copyright notices and license texts for the 60 Rust crates pinned in the repository's `Cargo.lock` (the addon's full dependency set, including build-time and proc-macro crates).

## Source and support

@jktantan/dsh-plugin-codegraph is forked from [dsh-plugin-codegraph](https://github.com/CC19990113/dsh-plugin-codegraph) (CC ZHAO, MIT). Modifications and additions in this fork are Copyright (c) 2026 jktantan. Source, documentation and the issue tracker are at [jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph).

## Author

jktantan

Original project by CC ZHAO.

## License

[MIT](LICENSE)
