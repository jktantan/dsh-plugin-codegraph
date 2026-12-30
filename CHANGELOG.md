# Changelog

All notable changes to this project are documented in this file. Every release must add a new dated section here before the version is tagged; `pnpm run release:prepare` and `pnpm run check:versions` enforce it. See [RELEASING.md](RELEASING.md) for the release checklist.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.9.0] - 2026-12-30

### Added

- **In-place incremental schema-v5 graph updates:** `writeGraph` now updates an existing compatible unified graph in a single transaction under the graph lock and root gate: unchanged nodes/files are left untouched (including rows and FTS entries), only the changed suffix of ordered tables is rewritten, and configuration/stat tables are refreshed deterministically. First builds, damaged or foreign graphs and busy databases fall back to the validated temp-database rewrite plus atomic rename.
- **Session activity persistence and dashboard:** `codegraph`/`codegraph_index` calls are persisted per session, restored across host restarts, shown in the session codegraph panel, and cleaned up when sessions are removed.
- **Stale-graph rebuild safety:** before rebuilding, generated legacy graph directories, invalid or unscoped v5 databases and orphan status sidecars are detected and removed instead of being trusted.

### Changed

- **Faster graph builds:** full builds use a disposable temp database with journaling and synchronous fsyncs disabled plus in-memory temporary storage, create secondary indexes before FTS rebuilds, install FTS triggers only after the rebuild, and compute stats in one pass; the parse cache skips rewriting `extractions.json` when no extraction or metadata changed.
- **Faster graph reads and traversal:** repeated relation queries cache prepared neighbour statements and chunk large `IN` frontiers below SQLite's parameter limit while preserving `edge.id` order; query preparation reuses the resolved target and gate key, cached schema probes and module-index lookups avoid repeated scans, and page-limited relation queries skip the total count when the page is not full.

### Fixed

- **Deep or wide impact/trace queries no longer exceed SQLite's bound-parameter limit** and keep deterministic shortest-path/first-arrival order.
- **Freshness checks no longer trust a stale sidecar** when legacy data or a mismatched graph remains in the workspace store.

## [0.8.1] - 2026-12-29

### Fixed

- **Legacy schema-v4 cached reads survive a transiently absent database path:** `GraphPool` keeps serving a cached legacy connection while its path reports `ENOENT` (the window between unlink and rename during an atomic replacement) and no unified graph has appeared; once the path resolves to a new inode it reopens, and a present unified graph still takes precedence. This restores the Linux-only `connection identity` regression test and is also pinned on every platform through the stat-controlled `database-identity` suite.
- **Native addon contract check matches the extractor contract:** `check-addon.mjs` now expects the optional `parameterCount` definition field and `argumentCount` call field that the Rust addon emits, so the release native gate passes again.

## [0.8.0] - 2026-12-29

### Added

- **Unified multi-root workspace graphs for DSH 0.4:** every new graph, for one root or many, uses schema v5 and is stored under `$DSH_HOME/codegraph/workspaces/<graphId>/` (fallback `~/.dsh/codegraph/workspaces`; override with `workspaceStoreDir`), with nothing written inside source roots. A session bound to a workspace environment indexes its normalized, deduplicated, sorted directory set; reordering roots keeps the graph id, while adding or removing a root selects a new one. Environment changes take effect at the first step of the next turn and are pinned for that turn. The new `root` selector scopes listing operations, `project_path` selects a one-root unified target, and every result reports top-level `scope` plus per-item `root_id`/`root_label`. Cross-root resolution links physical paths and each root's own tsconfig/jsconfig aliases, workspace packages, unique Java imports and shared SQL entities without guessing on ambiguity.
- **Spring YAML configuration bridge (`config`):** the twentieth read-only `codegraph` operation reports explicit Spring configuration keys, their definitions, Java `@Value`/`@ConfigurationProperties` bindings, unmatched references and bounded extraction gaps, without storing values. Keys and bindings are isolated per root; YAML sources are discovered separately from code files and never enter `files`, `changed` or `review`. The runtime now depends on `yaml@2.9.1` (pure JavaScript).
- **Per-graph runtime lifecycle and storage hygiene:** background and explicit indexing share one in-flight build per graph, auto-indexing shares one file budget across roots, watchers are reference-counted per graph with shared directory/entry caps, and the workspace store garbage-collects unused graph directories by TTL/LRU (30 days, eight graphs).

### Changed

- **Breaking on-disk layout (schema v5):** new graphs are root-namespaced unified graphs with `graph_roots`, `workspace_meta`, `sg_root_stats`, root-scoped code/file/config tables and SQL table/column nodes shared by database identity. Each graph directory holds `codegraph.db`, `status.json`, `last-error.json`, `watch-state.json`, `cache/extractions.json`, `manifest.json` and `.graph.lock`.
- **Atomic full rewrite replaces in-place refresh:** `writeGraph` builds the complete unified graph in a temporary SQLite database in one transaction, validates it and atomically renames it over `codegraph.db`; the old incremental writer and graph-build worker are removed. Edges are re-resolved over the whole graph on every run, while per-root file extractions remain cached by content identity.
- **Legacy schema-v4 graphs are read-only compatible:** `.codegraph/codegraph.db` and pre-rename `.structgraph/structgraph.db` stay untouched and are read through an isolated adapter only for a one-root target whose unified graph is absent. A rebuild (explicit, auto-index, watcher or panel) writes the unified graph, which then wins; old directories are not deleted or migrated in place. Multi-root targets never read or federate legacy graphs. The external `codegraph` CLI reads and writes only `.codegraph/`, so it cannot see a unified graph.
- **Session-scoped tool, command and panel targets:** all surfaces resolve a session's workspace graph through the same scope contract. Relation queries (`callers`, `callees`, `impact`, `trace`, `context`, `explain`) traverse all roots and are not pruned by `root`; `changed`/`review` run git per root and merge results. Legacy `config` queries report `available: false` with `config-not-indexed` until rebuilt.
- **Documentation and package metadata:** READMEs and package descriptions now describe unified schema v5, multi-root workspaces, the `config` operation and the twenty-operation tool surface.

### Upgrade notes

- No workspace index needs to be deleted. An existing legacy schema-v4 graph remains readable for a single-root target and the next build or session auto-index creates the unified graph; legacy files are left in place and may be removed manually afterwards.
- A workspace environment containing several roots starts unindexed (or reports `legacyAvailable: true` when a root carries an old graph) and needs one `codegraph_index` build. Make `$DSH_HOME/codegraph/workspaces` writable or set `workspaceStoreDir` to a writable directory.
- Legacy schema-v4 graphs do not contain the Spring configuration tables; rebuild once before using `config` on them. YAML edits are picked up on the next rebuild, not by the watcher or `changed`/`review`.
- The `codegraph` tool accepts `project_path` only as a one-root target and it is mutually exclusive with `root`. Existing single-root prompt/command usage continues to work; consumers that read tool JSON may now see `scope`, `root_id` and `root_label` fields.

## [0.7.1] - 2026-12-27

### Fixed

- **npm package pages now carry READMEs and keywords:** the six JavaScript packages are published with `npm publish` after resolving `workspace:` ranges to the release's concrete versions, so npm receives the README metadata that `pnpm publish` omitted from the registry packument even though the tarball contained the file. The five native platform packages now declare `keywords` in their manifests. The release gate requires non-empty `keywords` and README content for every published package.

## [0.7.0] - 2026-12-27

First release under the `@jktantan/dsh-plugin-codegraph` name, renamed from `@jktantan/dsh-plugin-structgraph`.

### Changed

- **Breaking package rename:** all six packages and the five native platform packages now use the `@jktantan/dsh-plugin-codegraph` prefix (`-service`, `-sqlite`, `-tree-sitter`, `-tool`, `-panel`, and `-indexer-<platform>` for the native addons).
- **Breaking tool and service rename:** the model-facing tools are `codegraph` and `codegraph_index`; the Cordis service is `ctx.codegraph`; the human command is `/codegraph`; plugin row ids/names are `codegraph-root`, `codegraph`, `codegraph-sqlite`, `codegraph-tree-sitter`, `codegraph-tool`, and `codegraph-panel`; error codes, environment variables and log identifiers use the `CODEGRAPH_` prefix.
- **Breaking configuration rename:** profile `cordis.patch.yml` overrides targeting the old `structgraph-*` row ids must be updated to the new `codegraph-*` ids; remove the old bundle before installing the new package.
- **Graph directory back to `.codegraph/`:** new workspaces write `.codegraph/codegraph.db` and its sidecar files. Existing `.codegraph/` workspaces keep that canonical layout. Workspaces created by the pre-rename plugin under `.structgraph/` keep their legacy `.structgraph/structgraph.db` layout in place, with no migration and no dual write; when both directories exist `.codegraph/` wins. The on-disk schema stays version 4, so no database upgrade is required. The external `codegraph` CLI shares `.codegraph/` but does not read `.structgraph/`.
- **Native addon binary rename:** the addon binary is now `codegraph-indexer.<platform>.node` (platform package names follow the new package prefix).
- **Documentation alignment:** READMEs, package READMEs, bundle detail docs, and AGENTS.md now describe the renamed packages, row ids, schemas, and the three workspace layouts. README/README.zh.md prominently credit the fork source, [dsh-plugin-codegraph](https://github.com/CC19990113/dsh-plugin-codegraph) by CC ZHAO, under the original MIT license.
- **Release automation:** npm publishing is triggered only by publishing a stable GitHub Release for a `v<version>` tag; pushing the tag alone does not publish. `.github/workflows/publish.yml` checks out the release tag, verifies it matches the package version, runs the release gate, typechecks, tests and builds before the first publish, then publishes platform packages first and the six JS packages afterwards. Prereleases, documentation-only changes, and branch pushes never publish.

### Added

- `CHANGELOG.md` and `RELEASING.md`, plus release gate checks that require a dated, non-empty changelog section for the release version before `release:prepare` or publishing succeeds.

### Fixed

- Node 22 release runs no longer fail `parity-harness.spec.ts` on Node's `node:sqlite` `ExperimentalWarning`: the parity harness now imports the walker defaults from a leaf module instead of loading the plugin entry that pulls in SQLite.

### Upgrade notes

- Remove `@jktantan/dsh-plugin-structgraph` from your DSH profile and install `@jktantan/dsh-plugin-codegraph`; update profile row overrides and any prompts/tool references from `structgraph*` to `codegraph*`.
- Existing workspaces need no index deletion or rebuild. To consolidate a legacy `.structgraph/` workspace into `.codegraph/`, delete `.structgraph/` and run `codegraph_index` once.
