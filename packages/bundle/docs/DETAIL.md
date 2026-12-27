# Codegraph

Codegraph adds structural code intelligence to DeepSeek Harness. It builds a local code graph with tree-sitter, then gives the agent tools and gives you a compact status view in the session composer.

## What it provides

- **Local code graph.** The bundle indexes a session workspace into SQLite and keeps the graph current as the workspace changes. New workspaces use `.codegraph/`; existing `.codegraph/` workspaces keep the canonical layout, and pre-rename `.structgraph/` workspaces keep their legacy layout in place without migration.
- **Two stable model-facing tools.** `codegraph` answers structural questions about declarations, callers, callees, impact, paths, and index status. `codegraph_index` builds or refreshes a workspace graph. Tool names, arguments, results, and model-facing guidance remain in English and do not follow the browser UI language.
- **Session composer status.** The status pill shows the current graph's symbol count, a not-built/loading/building/failed state, and a warning when files may be stale. Open its dialog to inspect index metadata, extraction-engine fallback reasons, stale files, and the latest recorded failure, or to rebuild the graph.
- **Human command.** `/codegraph` provides `status`, `index`, and `files <pattern>` operations from the keyboard. Its command feedback is currently Chinese.
- **Bilingual panel UI.** The composer status and dialog support Chinese and English through DeepSeek Harness's client locale service. The panel declares that service as a required dependency, so it waits for the service before registering instead of racing startup; if dictionary registration fails it falls back to English. The bundle, its five component entries, and their plugin manager/marketplace title and description metadata are provided for Chinese and English as well.

## Installation

Install the meta-package `@jktantan/dsh-plugin-codegraph` from the DSH plugin manager or marketplace, or from an npm-compatible registry. The bundle wires the service, SQLite store, tree-sitter indexer, model tools, and browser panel as separate plugin rows. If a host setting marks the newly installed bundle as waiting for a restart, restart DeepSeek Harness once so the host can load it.

## Local data and privacy

Indexes, status files, failure records, and parse caches live inside the indexed workspace under its selected `.codegraph/` or legacy `.structgraph/` directory. The plugin builds and reads the graph locally; it does not send workspace code to a separate indexing service. Like any agent tool, results are returned to the active DSH session when requested.

## Requirements and limits

- DeepSeek Harness `^0.4.0-rc.1` is the supported host range declared by this package.
- Indexing uses bundled WebAssembly grammars. A native Rust addon is optional and accelerates supported languages when available; otherwise extraction falls back to JavaScript and the reason is visible in the status dialog.
- Minified/generated files and directories excluded by the workspace are skipped. The status view reports counts separately rather than treating them as unresolved symbols.
- The model-facing tools keep a stable English interface. The `/codegraph` HITL command currently reports in Chinese because host command descriptors have no UI locale.
