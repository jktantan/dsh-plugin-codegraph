# dsh-plugin-structgraph-sqlite

Read-only SQLite store for the code-graph seam. Serves structural queries from the schema-v4 graph at `.structgraph/structgraph.db` — or `.codegraph/codegraph.db` for a workspace that already has a legacy `.codegraph/` directory. The format is the same one the `codegraph` CLI writes; the store opens it read-only and gates on its recorded format version.

Part of **[dsh-plugin-structgraph](https://github.com/jktantan/dsh-plugin-structgraph)** — structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Most users should install the bundle instead, which mounts this package and its siblings in one layer:

```sh
dsh plugin --profile <name> add dsh-plugin-structgraph
```

See the [project README](https://github.com/jktantan/dsh-plugin-structgraph#readme) for setup, configuration, and the full tool reference.

## License

[MIT](LICENSE)
