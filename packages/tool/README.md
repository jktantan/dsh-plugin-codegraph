# @jktantan/dsh-plugin-codegraph-tool

The model-facing tools: a read-only `codegraph` tool with nineteen structural query operations, plus a separate `codegraph_index` tool that builds or refreshes the index with its own, much larger timeout budget. Both tools declare only their own output schema (query vs index) so Code Mode programs receive structured values without loading the other tool's result union.

Queries cover declarations, relationships, impact, SQL table↔entity `mapping` (scoped to isolated database groups, with an optional `database` filter), tests, changed files, git-diff-aware `review` hunks, compact `overview` and single-symbol `explain`. Results carry a graph-only risk summary where applicable, with explicit unknowns when old graphs lack test metadata. Large `review` answers default to a bounded brief (12,000 render / 24,000 JSON characters), `explain` to 2,500 / 6,000, and list-heavy operations to a general 12,000 / 24,000 output budget; totals, truncation flags and omission reasons stay visible. `full: true` skips the brief or output-budget trim for `review` and list-heavy queries (never for `explain`), and raising configured caps or narrowing parameters restores detail; explicit `limit`, `path` and `include_symbols` still bound what can be returned. `explore` and `context` apply source-file, per-file and total source-character caps, skipping test and generated-file source by default unless explicitly requested.

For `mapping`, table headings render as `database.table`, issue lines are tagged with their group (`database`), and gap lines carry their group plus `dialect` where known; mapping issues currently carry `database` only, while extraction gaps may carry both. The optional `database` parameter restricts tables, issues and gaps to one logical group; without it every group is reported, ordered by database, table and id. The active `database` filter is echoed in the rendered heading and empty-report text (`for database <db>`), so a filtered empty report is not mistaken for a workspace with no SQL tables. Legacy `data_gaps` rows stored without a database tag are shown untagged when unfiltered and omitted by an explicit `database` filter (including `default`) because their group is unknown. SQL dialect routing, configuration and migration notes are in the [project README](https://github.com/jktantan/dsh-plugin-codegraph#readme).

`codegraph_index` runs synchronously below `backgroundIndexThreshold` and dispatches through the host job registry at or above it so a large rebuild does not hold the tool call open; `job_output` or the returned job handle collects the result.

The package also registers the `/codegraph` human command and HTTP state/reindex routes for the status panel (both optional when the host lacks the corresponding services), and contributes a compact status hint to the system prompt only on coarse state changes. The [project README](https://github.com/jktantan/dsh-plugin-codegraph#readme) has the operation reference, defaults and configuration.

Part of **[@jktantan/dsh-plugin-codegraph](https://github.com/jktantan/dsh-plugin-codegraph)** — structural code intelligence for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Most users should install the bundle instead, which mounts this package and its siblings in one layer:

```sh
dsh plugin --profile <name> add @jktantan/dsh-plugin-codegraph
```

See the [project README](https://github.com/jktantan/dsh-plugin-codegraph#readme) for setup, configuration, and the full tool reference.

## License

[MIT](LICENSE) — original work Copyright (c) 2026 CC ZHAO; modifications and additions Copyright (c) 2026 jktantan. This fork is distributed under the same MIT License.
