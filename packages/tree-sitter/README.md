# @jktantan/dsh-plugin-structgraph-tree-sitter

Self-built code-graph indexer. Parses TypeScript, TSX, JavaScript, JSX, Python, Go, Java, C, C++, C#, PHP, Rust, Ruby, Zig, Kotlin, Swift, Dart, and Scala with `web-tree-sitter` and writes schema version 4 to `.structgraph/structgraph.db` — or `.codegraph/codegraph.db` for a legacy `.codegraph/` workspace — so a workspace needs no external indexer. Registers only an indexer, never a store.

Part of **[@jktantan/dsh-plugin-structgraph](https://github.com/jktantan/dsh-plugin-structgraph)** — structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Most users should install the bundle instead, which mounts this package and its siblings in one layer:

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-structgraph
```

See the [project README](https://github.com/jktantan/dsh-plugin-structgraph#readme) for setup, configuration, and the full tool reference.

## License

[MIT](LICENSE)
