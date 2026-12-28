# @jktantan/dsh-plugin-codegraph-sqlite

Read-only SQLite store for the code-graph seam. Serves structural queries from the schema-v4 graph at `.codegraph/codegraph.db` — or `.structgraph/structgraph.db` for a pre-rename legacy `.structgraph/` workspace. The format is the same one the `codegraph` CLI writes; the store opens it read-only and gates on its recorded format version.

Queries are synchronous over a bounded connection pool except `status`: it reads a status snapshot, closes that connection, then checks up to `maxStalenessChecks` candidate files asynchronously in small batches, marking the count truncated when there are more. SQLite secondary indexes are optional accelerators built by the writer when the graph crosses its threshold; the reader uses them when present and gives the same ordering without them. Graphs built by older/external writers may lack optional test or unresolved metadata tables: the newer risk/overview summary reports those values as unknown (`null`) rather than inventing zero, while the established base query fields keep their previous shapes. Configuration and query semantics are documented in the [project README](https://github.com/jktantan/dsh-plugin-codegraph#readme).

`mapping` reads the SQL data layer per logical database group. Table ids are `table:<database>:<table>` and column ids are `column:<database>:<table>.<column>`; each returned table carries its `database`, mapping issues carry `database` only, extraction gaps may carry `database` and `dialect` where known, and an optional `database` request field restricts tables, issues and gaps to that group. Older graphs stay readable: a table id without a database segment is reported under `default`, and `data_gaps` tables missing the nullable `database`/`dialect` columns are read with those gap fields omitted. This is read compatibility only — legacy nodes are not rewritten, so reindex to get namespaced ids and group metadata.

Part of **[@jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph)** — structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Most users should install the bundle instead, which mounts this package and its siblings in one layer:

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

See the [project README](https://github.com/jktantan/dsh-plugin-codegraph#readme) for setup, configuration, and the full tool reference.

## License

[MIT](LICENSE) — original work Copyright (c) 2026 CC ZHAO; modifications and additions Copyright (c) 2026 jktantan. This fork is distributed under the same MIT License.
