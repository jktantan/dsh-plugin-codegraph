# Changelog

All notable changes to this project are documented in this file. Every release must add a new dated section here before the version is tagged; `pnpm run release:prepare` and `pnpm run check:versions` enforce it. See [RELEASING.md](RELEASING.md) for the release checklist.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.11.1] - 2027-01-02

### Fixed

- **Release workflow startup on the Node 24 action line:** the `build-native` jobs now set `package-manager-cache: false` on `actions/setup-node@v5`. Those jobs do not install pnpm, and setup-node v5 otherwise aborts while trying to auto-detect the package manager. `v0.11.0`'s publish workflow failed at this step before building native addons or publishing anything to npm; this release contains the same runtime changes listed under `0.11.0` plus the workflow fix.

## [0.11.0] - 2027-01-02

### Added

- **Panel building state and status snapshot fallback:** the panel `/state` routes now report `building: true` while a graph build or queued automatic build is pending, and synthesize a complete status snapshot from the graph query when the database is readable but `status.json` is missing or unreadable. This removes the transient `noStatusResponse` failure window after publishing a new graph. A newly written status now clears the previous failure before optional cache work, and an equal-timestamp stale failure is repaired once even inside the freshness window.
- **Bounded automatic indexing:** `WorkspaceRuntimeManager` queues automatic session-start builds in FIFO order per graph with `autoIndexConcurrency` (default `1`, validated as a positive integer). Explicit tool builds and watcher refreshes bypass the automatic queue, queued graphs are protected from garbage collection, and waiting graphs report `building`.
- **`status` queries in SQLite workers:** SQLite `status` requests now leave the main thread once the database reaches the existing size threshold, matching other queries. Small graphs stay inline; the root read gate, fair per-graph scheduling, warm-worker reuse, and inline fallback on worker failure are unchanged.

### Changed

- **Panel request lifecycle and failure handling:** `/state` requests have a 10-second timeout and abort on timeout, cwd/session changes, unmount, or when no subscribers remain. Startup and publication transients (`panel.sessionUnavailable`, `panel.requestFailed`, HTTP 5xx, network and parse errors) retry with 250/500/1000/2000 ms backoff and then every 2 seconds within an approximately 10-second budget, preserving the previous successful view until the budget is exhausted. `building: true` refreshes every 2 seconds while visible. Deterministic errors (`panel.stateMissing`, `panel.stateLegacy`, `panel.invalidRoot`, `panel.sessionTooLarge`) do not retry.
- **Cross-workspace and lifecycle isolation in the panel:** the module-level SWR cache (bounded LRU of 32 entries) and in-flight request table are keyed by `(sessionId, normalized target root)`. Equivalent cwd spellings are normalized; the first render after a session or cwd switch is gated to a neutral loading state; responses are checked against the requested root; and a rootless dashboard's legacy-session 404 no longer prevents a root-aware pill from falling back to `?root=`. Hidden pages clear polling, building-refresh, and retry timers and pause the retry budget until visible again.
- **Failure visibility boundary:** both host and client hide a recorded failure when `failedAt <= indexedAt` (including the same millisecond) or while the graph is building. Failures strictly newer than the indexed status remain visible and actionable.

### Fixed

- **Transient red panel pill during indexing:** a status read can no longer turn red while the index is being published or automatically refreshed, and a hung automatic build that reaches its deadline immediately stops reporting `building`, releases its automatic concurrency slot and surfaces the timeout failure; the underlying in-flight run is retained only to prevent duplicate builds and late publication.
- **Stale cross-workspace loading or old panel data:** bounded, target-scoped caching and request coalescing stop concurrent capsule/dashboard readers from duplicating `/state` calls or showing another session/root's statistics while a refresh is in flight.
- **Main-thread stalls from status polling:** large-graph status reads no longer run synchronous SQLite snapshot and freshness checks on the host event loop, so one workspace's polling cannot serialize every other workspace's `/state` response.

## [0.10.0] - 2027-01-01

Changes since `v0.9.0`: P0 remediation and batches B, C and D (commits `a1d68ca`, `0e6548f`, `410b51b`, `7c0498f`). R28 remains a decision record only (see `benchmarks/r28-decision.md`): no worker-thread build, path-level incremental rebuild, or Rust language expansion is implemented here.

### Added

- **Panel target-error contract:** the panel server distinguishes `panel.sessionTooLarge` (with `maxWorkspaceRoots`) and `panel.rootSessionConflict` from an unavailable session; the client treats current-host errors as terminal and only falls back to `/state?root=` for an unknown/legacy session route with a non-empty root.
- **Query cancellation and timeout:** `Codegraph.query` accepts `signal` / `timeoutMs` options (or an `AbortSignal`) and reports `CODEGRAPH_CANCELLED` / `CODEGRAPH_TIMEOUT`; waiters leave the root gate cleanly and indexing checks cancellation through walk, resolution, native batches and SQLite writes, rolling back an aborted write without falling back to the JS engine.
- **Bounded worker recovery and fair scheduling:** the SQLite query pool uses two workers for non-status queries on graphs of at least 4 MiB, queues fairly per graph, takes the root read gate only when work starts, falls back inline for the failed request on a worker crash, and can recover from spawn failure after a one-second cooldown instead of staying permanently degraded.
- **Cross-platform checks and benchmarks:** CI adds Linux/macOS/Windows and Node 22/24 compatibility jobs plus native macOS-arm64 and Windows-x64 load/parity checks; a separate manual/scheduled benchmark workflow runs the opt-in `pnpm run bench` runner. Release checks add real tarball `check:pack` smoke tests and vendored grammar validation; `pnpm run typecheck` also checks all package tests through `tsconfig.tests.json`.
- **Test and release gates:** the coverage script uses the repository's configured per-file thresholds rather than CLI overrides, with additional regression suites and coverage ratchets; `check:grammars` validates the sixteen vendored grammars against `tree-sitter-wasm@2.0.5`.
- **Build diagnostics and structured logging:** a successful build may add optional `engineDiagnostics`, bounded `fileIssues` (at most 20 items) and `lastBuild` stage timings to `status.json`; the `status` tool projects them in snake_case and the text renderer shows the first eight issues with a remainder count. No extra persistence file is added, failed or cancelled runs do not publish build statistics, and malformed blocks are ignored individually. Indexer events use the host's public logger when available, with a non-duplicating fallback.
- **Pinned native checks and CI reports:** `gen-expected.mjs --check` compares fixture and language-rule expectations read-only; native jobs pin Rust 1.100.1, `@napi-rs/cli` 3.13.0 and `rust-cache`, and the main CI native job runs formatting, clippy and expectation drift checks. CI additionally emits a compact test-timing summary and per-package coverage report as Markdown/JSON artifacts (14 days), with slow tests (`>= 500 ms`) reported without failing the run.

### Changed

- **Connection reuse and SQL pushdown:** the SQLite pool keeps up to four warm connections and returns them after each query lease instead of closing them; file identity is revalidated and replaced graphs are drained. Overview, mapping and configuration queries push filtering and aggregation into SQL where supported, risk analysis reuses its reverse walks and batched test lookups within one request, and overview reports explicit `scope` and `symbolScope` with deterministic root-label/symbol/module ordering. Existing schema-v5 graphs remain readable; the new optional root-aware unresolved indexes are not backfilled automatically, so unindexed old graphs keep the sorted fallback.
- **Structured budgets and source accounting:** the shared output budget now covers 19 operations, including `config`, `node`, `trace`, `symbol_at`, `mapping`, `status` and `review` (`explain` keeps its own brief); `full: true` is bounded at 4× defaults (48,000 rendered / 96,000 JSON characters) and still reports budget metadata when a limit cannot be met. `review` reserves call-site/test-site source budget from the hunk budget, symbols remain in declaration order, and `site_code_omitted` distinguishes `output_budget` from `unreadable`; `explain` skips an oversized entry and keeps trying shorter later entries while preserving order.
- **Indexer performance and diagnostics:** watcher debounce gains a `maxWaitMs` trail (default 5,000 ms), the file walk shares one discovery pass with auxiliary sources, parsers are reused from a pool, parse-cache entries are tolerated individually, multi-root cache reuse preserves unavailable roots, Java/ReScript import lookup is indexed, and `indexed_at` only changes when a file changes. Source hints for the model default to English and can be selected as `en`/`zh`.
- **Documentation and test typing:** both READMEs, package READMEs and tool comments were synchronized with the implementation; test files join type checking, and module documentation now describes incremental compatibility and fallbacks instead of a full rebuild on every write.
- **Lower-allocation indexing and bounded queries:** extraction rules are indexed by node type while preserving priority, type-parameter scans happen only when needed, and Java candidate text shares the auxiliary-source text collection; output stays byte-identical under strict extractor and Rust parity checks. These are micro-optimizations measured directionally on a 1,000-file fixture, not streaming or an architecture change. `trace` materializes candidate edges within a budget and returns determined paths with optional `pathsTotal`/`pathsTruncated`; `search` probes `limit + 1` rows and skips the separate `COUNT` when the probe proves the total, keeping the original `COUNT` otherwise. No schema, threshold or dependency changes were made.
- **Integer argument metadata and honest rendering:** six numeric arguments (`line`, `column`, `limit`, `depth`, `max_source_files`, `max_source_chars`) are declared as integers with defaults and documented bounds; runtime checks enforce them because the host tools DSL rejects JSON Schema `minimum`/`maximum`. Only an explicitly supplied, consumed `limit`/`depth` that is clamped produces `limit_applied`/`depth_applied`. Single-root scopes render compactly, `explore`/`context` distinguish output-budget, per-file, unreadable and unexpanded-source truncation, and `trace` no longer conflates output trimming with a traversal lower bound.
- **Panel refresh, wording and accessibility:** both panel entries share one derived state, poll lightly only while the page is visible (30 s; focus/visibility triggers throttled to 5 s), and show `Data as of HH:mm` only after a successful read. The modal traps focus, closes on Escape or outside pointer press, restores focus to its trigger, exposes status/alert live regions and marks busy controls with `aria-busy`. The rebuild action reads `Rebuild index` and shows only real client wait time, not host progress.
- **Prompt and activity presentation:** the model prompt is shortened to about 2,711 characters with operation/budget/contract tests while parameter details stay in schemas; online model effectiveness has not been measured. `symbol_at` activity subjects use `file:line`, `outline` includes its path, and display titles/subjects collapse whitespace and clip at 120 characters without clipping query inputs or results.
- **Fixtures, coverage and final test baseline:** SQLite legacy fixtures are seeded in memory and exported once via `VACUUM INTO` as immutable byte templates (LRU of at most 32), while every test still receives its own temporary directory and database file. Final validation runs 135 passed / 1 skipped files (2,198 passed / 5 skipped tests) and coverage passes at 93.65% statements, 87.71% branches, 97.04% functions and 96.53% lines; thresholds were raised only, tightening 14 exact rows and all four package floors.

### Fixed

- **P0 audit findings:** panel session routing no longer redirects terminal current-host errors or empty roots to a guessed cwd target; watcher rebuild failures are no longer swallowed and reach degradation accounting; `impact`/`changed`/`review` report `production_count`/`test_count` for the full filtered result rather than the returned page; review briefs keep `symbols_total`, `brief_trimmed` and `affected_total`; trace recommends the real `depth` parameter; source identifiers/mocks with parser-ambiguous constructs were corrected and a repository parse-health regression test asserts `parse_error=0`.
- **Rust extraction partial success:** a failed native batch no longer discards earlier successful batches or re-parses their files in JS; rules are cached between calls, a file that panics is isolated to that file, and cancellation is cooperative.
- **Tool argument forwarding and validation:** `context`'s `relatedTo` honours the caller's `limit`, `explore` forwards `kind`/`language`, and unknown top-level arguments are rejected with `CODEGRAPH_INVALID_REQUEST` rather than silently ignored.
- **Chinese search expansion:** the synonym table is larger, generated candidates are filtered without dropping useful English terms such as `file`, and missing terms can be extended per deployment through `contextSynonyms`.
- **Overview, unresolved and explanation accuracy:** overview returns a real graph scope and stable ordering including legacy/partial results, unresolved reads use optional composite indexes when present, review/explain output omit or trim source with explicit reasons, and summary counts remain consistent under request limits and output trimming.
- **Actionable target errors and command output:** ambiguous roots, missing roots and too-large workspaces preserve their `CodegraphError` code and attach candidate roots, valid roots, limits and next-step hints (the host passes message/code to models, not the attached details object). `/codegraph` maps known error codes to actionable Chinese guidance while keeping the original code and diagnostic; `status` shows real languages, measured/unknown stale counts, watcher state and last error, and `index` reports the actual ISO start time and measured duration. The status hint fixes `Reason code:` and adds one bounded failure summary plus retry hint and record path when a real last-error exists.
- **Partial and historic activity payloads:** missing or non-finite per-category activity counts are preserved as `null` and displayed as `—` rather than zero, while records still require a finite total; older files remain readable. The panel keeps `notBuilt` separate from failures and read errors, and no longer claims background progress or cancellation that the synchronous reindex route does not provide.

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
