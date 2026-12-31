# Releasing

This repository publishes six JavaScript packages and five native platform packages to npmjs under `@jktantan/dsh-plugin-codegraph*`. npm publication happens **only** from GitHub Actions when a stable GitHub Release for a `v<version>` tag is published. Pushing a tag, pushing a branch, publishing a draft or prerelease, or running a workflow manually never publishes to npm.

## Changelog policy

- Every release must add a section to [CHANGELOG.md](CHANGELOG.md) before the version is tagged: `## [<version>] - YYYY-MM-DD`, followed by non-empty notes (added/changed/fixed, breaking changes and upgrade notes when needed).
- Keep unreleased work under `## [Unreleased]`; do not put a release date on it. When cutting a release, move those notes under the new dated version section and leave the history of older releases intact.
- `pnpm run release:prepare <version>` refuses a target version with no matching dated section, so it fails before changing any manifest.
- `pnpm run check:versions` (the release gate run by CI and by the publish workflow) refuses to pass unless the checked-out package version has a dated, non-empty section in `CHANGELOG.md`.

## Release checklist

1. Make sure the working tree is clean and all CI jobs are green on `main`: `test` (release-version gate, typecheck including tests, vendored grammars, the single full Vitest coverage run and pack smoke), `native` (read-only fixture/rule expectation drift check, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, Rust tests, pinned-toolchain addon build/contract and mandatory parity), the Linux/macOS/Windows and Node 22/24 `compatibility` jobs, and the `native-portability` jobs. On a non-skipped `test` run, CI emits a compact test-timing Markdown/JSON summary and per-package/full coverage reports as `test-timing-report` / `coverage-report` artifacts retained for 14 days; slow tests (`>= 500 ms`) are reported without failing the run. The separate benchmark workflow is not part of this gate and does not claim cross-platform performance parity.
2. Edit `CHANGELOG.md` first: turn the `## [Unreleased]` notes for this release into `## [<version>] - YYYY-MM-DD` and document breaking changes and user-visible migration steps. Never invent a release date or rewrite an older release's history.
3. Dry-run the version bump:

   ```sh
   pnpm run release:prepare 0.7.0 --dry-run
   ```

   This validates the version direction, the dated changelog entry, addon pins, and `minimumReleaseAgeExclude` changes without writing anything. The example uses 0.7.0; substitute the version you are actually releasing.
4. Bump every published manifest, the five addon pins, and `minimumReleaseAgeExclude`:

   ```sh
   pnpm run release:prepare 0.7.0
   pnpm install --lockfile-only --config.minimumReleaseAge=0
   git diff --stat
   ```

   The platform addon packages are workspace members (`linkWorkspacePackages: true`), so `pnpm install --lockfile-only` can sync their bumped `pnpm-lock.yaml` specifiers before publishing. Include the lockfile in the release commit; the pre-publish gate requires it.
5. Commit, tag, and push (the tag push does not publish by itself):

   ```sh
   git add -A && git commit -m "chore(release): 0.7.0"
   git tag v0.7.0
   git push origin main && git push origin v0.7.0
   ```

6. Create a GitHub Release targeting `v0.7.0` (a draft can be prepared and reviewed first) and publish it. Only a **stable** published release triggers the `Publish` workflow; prereleases are ignored. The workflow checks out the release tag, verifies `v<version>` matches the package manifest version, builds all five native targets with pinned Rust 1.100.1, `@napi-rs/cli` 3.13.0 and `Swatinem/rust-cache@v2.8.2`, stages exactly one `.node` per platform package, runs `node scripts/check-release-versions.mjs --require-binaries` (including the changelog, keywords and README gates), installs with the frozen lockfile, typechecks (including the test project), validates the vendored grammars with the tree-sitter package's `check:grammars`, runs tests with the native addon required, builds TypeScript, stages the bundle README, runs `pnpm run check:pack` (clean rebuild plus real tarball smoke checks before any publish), resolves `workspace:` ranges to the release version, then publishes platform packages before the six JS packages with `npm publish`.
7. Confirm the `Publish` workflow run succeeds. `pnpm run release:finish` remains available as an optional post-publication lockfile refresh and verification check.

## Requirements and safety notes

- `id-token: write` is required for npm provenance; workflow publishing uses npm provenance. The repository secret `NPM_TOKEN` must be an npm granular/automation token allowed to publish all eleven packages (six JS packages and five platform packages). If npm Trusted Publishing is configured for all those packages on npmjs, the token requirement can later be removed; while the project uses `NODE_AUTH_TOKEN`, keep the token scoped to this repository and rotate it when maintainers change.
- Every published package manifest must declare non-empty `keywords` and ship a non-empty `README.md`; `pnpm run check:versions` enforces both. The workflow publishes with `npm publish` rather than `pnpm publish`: pnpm 11 omitted README metadata from the npm registry packument even when the tarball contained the README. `scripts/resolve-workspace-deps.mjs` rewrites every `workspace:` dependency range to the release version in the checkout before publishing. Do not switch the publish steps back to `pnpm publish`.
- A GitHub Release is the reviewer gate: prepare it as a draft, then publish it when ready. The workflow itself refuses release tags whose name does not equal `v` plus the manifest version, skips prereleases, and serializes its publish job with `concurrency: npm-publish`.
- npm versions are immutable: never reuse or move a published tag to different content. If publishing fails after the platform addons were published, fix the problem, bump to a new version, add its changelog section, and publish a new stable GitHub Release for the new tag. A re-run of the same workflow tolerates already-published platform packages at the same version, but every verification step runs before the first publish.
- Do not add `workflow_dispatch`, `push.tags`, branch-push, or prerelease triggers to the publish job. If a manual workflow is ever needed for verification only, it must not have access to npm credentials or the `publish` job.
- `CHANGELOG.md` is the single source of release notes for users; ensure every user-visible change in the release is listed there before tagging.
- Local pre-tag checks mirror the CI `test` job: `pnpm run typecheck`, `pnpm --filter @jktantan/dsh-plugin-codegraph-tree-sitter run check:grammars`, `pnpm run test:coverage`, and `pnpm run check:pack`. `check:pack` deletes and rebuilds TypeScript output and packs the real package tarballs in a temporary directory; it does not publish or rewrite manifests. The timing summary and uploaded coverage/timing artifacts are produced by the CI workflow around its one complete Vitest run; they are diagnostics, not extra release gates. Do not shard or run packages in parallel for that gate, because the frozen per-file coverage map depends on one complete v8 run.
- The compatibility matrix in `.github/workflows/ci.yml` is verification only. The publish workflow builds and contract-checks each of its five native targets on its own runner, but it does not rerun the whole cross-platform matrix before publishing; the release is gated by CI on `main` plus the publish job's Ubuntu verification.
- `.github/workflows/bench.yml` is an independent manual/scheduled benchmark runner (Ubuntu, Node 24). It is not a required CI or publish gate; a saved relative baseline only applies to a matching platform/arch/Node major and fixture digest, and the repository currently contains a Windows x64 baseline only. Unlike the pinned native jobs in `ci.yml` and `publish.yml`, that benchmark workflow still uses floating `dtolnay/rust-toolchain@stable` and an unpinned `@napi-rs/cli`; do not treat it as a reproducible pinned release toolchain. The native jobs' pinned versions and read-only expectation check were validated locally, not by a remote workflow run in this working tree.
