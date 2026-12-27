# Changelog

All notable changes to this project are documented in this file. Every release must add a new dated section here before the version is tagged; `pnpm run release:prepare` and `pnpm run check:versions` enforce it. See [RELEASING.md](RELEASING.md) for the release checklist.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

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
