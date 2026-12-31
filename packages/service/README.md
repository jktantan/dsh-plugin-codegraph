# @jktantan/dsh-plugin-codegraph-service

Service Definition for the code-graph capability seam: publishes `ctx.codegraph`, the store and indexer provider registries, and the shared request/result vocabulary for the read-only structural operations exposed by the tools: search, node, callers, callees, impact, changed, tests, trace, files, status, outline, symbol_at, unresolved, explore, context, overview, diff-aware review, explain, `config` for Spring YAML configuration keys and their Java bindings, and the dedicated index request. Types also describe risk summaries, review hunks and output-budget fields; routing remains "exactly one claimant" and conflicts are errors. `trace` results may carry optional `pathsTotal` and `pathsTruncated`: a false `pathsTruncated` means the sweep completed, while true means a traversal lower bound (the paths found are still returned); older results without these fields remain readable and are treated as complete by the tool mapper. Carries no store, no indexer, and no filesystem access of its own. `Codegraph.query(request, signalOrOptions?)` accepts an `AbortSignal` or `{ signal?, timeoutMs? }`; providers receive the signal and a `deadline` context, and aborts surface as structured `CODEGRAPH_CANCELLED` or `CODEGRAPH_TIMEOUT` errors.

**Workspace scopes and session binding.** Requests carry one scope shape — `roots` / `CodegraphScope` over a normalized, deduplicated, sorted directory list of 1..N roots (a single root is the 1-root case of the same shape) plus `graphId` and `storeDir`; the legacy `projectRoot` alias resolves to `roots: [projectRoot]`. `workspace.ts` owns root identities (`r-…`), workspace graph identities (`g-…`) and the unified schema-v5 layout `workspaceGraphPaths(storeDir, graphId)` under `$DSH_HOME/codegraph/workspaces/<graphId>/` (or `workspaceStoreDir`); every new graph — one root or many — is written there, never into a source root. Legacy schema-v4 graphs in `<root>/.codegraph/` or `<root>/.structgraph/` stay readable through the read-only SQLite adapter for a one-root target while its unified graph is absent; they are never written, migrated or deleted, and a rebuild upgrades to the unified graph. `session-scope.ts` resolves which graph a session uses from the plugin's own host-only `codegraph/environment` projection and the workspace registry, pins it per turn, and tracks per-graph session reference counts; a session bound to a multi-directory environment uses the workspace graph only when its cwd is listed, otherwise it falls back to the cwd's one-root unified graph (never to a separate v4 graph). Plugin config adds `maxWorkspaceRoots` (8), `maxWorkspaceGraphs` (8), `workspaceGraphTtlMs` (30 days) and `autoIndexMaxFiles` (8000). `workspace-store.ts` maintains the unified `manifest.json` and garbage-collects only trusted, unprotected `g-*` directories, never scanning source `.codegraph/` or `.structgraph/`.

`root-gate.ts` supplies a per-graph read/write gate: readers share, builds are exclusive, waiters are served FIFO so a waiting writer is not starved by later readers, and cancellation removes a queued waiter. Stores register write barriers so a rebuild drains active leases and idle handles before replacing the database.

Part of **[@jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph)** — structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Most users should install the bundle instead, which mounts this package and its siblings in one layer:

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

See the [project README](https://github.com/jktantan/dsh-plugin-codegraph#readme) for setup, configuration, and the full tool reference.

## License

[MIT](LICENSE) — original work Copyright (c) 2026 CC ZHAO; modifications and additions Copyright (c) 2026 jktantan. This fork is distributed under the same MIT License.
