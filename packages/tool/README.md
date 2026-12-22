# @jktantan/dsh-plugin-structgraph-tool

The model-facing tools: a read-only `structgraph` tool with ten structural query operations, plus a `structgraph_index` tool that builds or refreshes the index on its own, much larger timeout budget.

Part of **[@jktantan/dsh-plugin-structgraph](https://github.com/jktantan/dsh-plugin-structgraph)** — structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Most users should install the bundle instead, which mounts this package and its siblings in one layer:

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-structgraph
```

See the [project README](https://github.com/jktantan/dsh-plugin-structgraph#readme) for setup, configuration, and the full tool reference.

## License

[MIT](LICENSE)
