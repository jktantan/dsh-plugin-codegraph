# @jktantan/dsh-plugin-codegraph-service

Service Definition for the code-graph capability seam: publishes `ctx.codegraph`, the store and indexer provider registries, and the shared request/result vocabulary for the read-only structural operations exposed by the tools: search, node, callers, callees, impact, changed, tests, trace, files, status, outline, symbol_at, unresolved, explore, context, overview, diff-aware review, explain and the dedicated index request. Types also describe risk summaries, review hunks and output-budget fields; routing remains "exactly one claimant" and conflicts are errors. Carries no store, no indexer, and no filesystem access of its own.

Part of **[@jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph)** — structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Most users should install the bundle instead, which mounts this package and its siblings in one layer:

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

See the [project README](https://github.com/jktantan/dsh-plugin-codegraph#readme) for setup, configuration, and the full tool reference.

## License

[MIT](LICENSE) — original work Copyright (c) 2026 CC ZHAO; modifications and additions Copyright (c) 2026 jktantan. This fork is distributed under the same MIT License.
