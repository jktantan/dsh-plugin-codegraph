import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

// Isolate the plugin's user-level graph store for the whole test run. Tool tests that resolve the
// default store must never write sidecars into the developer's real `~/.dsh/codegraph/workspaces`;
// one run-level temp home is removed after the main vitest process (and all workers) exits.
const testDshHome = mkdtempSync(join(tmpdir(), 'dsh-codegraph-test-home-'))
process.once('exit', () => {
  rmSync(testDshHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

type CoverageRow = readonly [statements: number, branches: number, functions: number, lines: number]

/**
 * Frozen coverage ratchet, last recalibrated from the full-suite run on 2026-12-31
 * (Vitest 4.1.10, v8 provider, Node 24.23; 135 files passed, 1 skipped; 2198 tests passed, 5 skipped).
 * Overall measured coverage: 93.67% statements, 87.73% branches, 96.96% functions, 96.56% lines.
 * Each row is [statements, branches, functions, lines]. A metric measured below 100 keeps a
 * one-point tolerance below its measured floor (floor(measured percentage) - 1), because parallel
 * V8 collection varied between runs even when every test passed; a metric measured at 100 is
 * pinned at 100. The zero-statement re-export facade tree-sitter/src/schema.ts is pinned at 100
 * so that the first executable code added there must bring full coverage.
 *
 * Earlier calibration (2147 passed/5 skipped): overall 93.55/87.67/96.98/96.47.
 * This recalibration added real coverage cases for bounded trace chunk merging, malformed optional
 * status diagnostics and blank failure records, and a null named-child slot during extraction.
 * Every exact-file row whose measured floor moved was raised, and each package floor was lifted to
 * the weakest exact row in that package. Measured package aggregates at this calibration:
 * service 96.71/91.75/95.03/98.41, sqlite 93.26/84.19/92.3/95.19,
 * tool 97.23/93.46/98.87/98.47, tree-sitter 95.04/90.87/97.71/97.67.
 *
 * These are floors, not targets. When a file improves, raise its row once the new value has been
 * measured; never lower a row, loosen a package floor, or remove a file to make a change pass.
 * New files are guarded immediately by their package floor and the global minimum; add a measured
 * row for them as soon as possible. Raising path: the weakest files remain the first targets for
 * focused tests (sqlite/config.ts, tool/activity-store.ts, tree-sitter/workspace-packages.ts,
 * tree-sitter/index.ts, sqlite/queries.ts, tool/activity-cleanup.ts). The legacy panel/bundle
 * client bundles, maintenance scripts and the Rust crate remain outside this v8 include and rely
 * on their own test/parity gates.
 */
const coverageRatchet: Readonly<Record<string, CoverageRow>> = {
  'packages/service/src/assert.ts': [100, 100, 100, 100],
  'packages/service/src/brand.ts': [100, 100, 100, 100],
  'packages/service/src/index.ts': [92, 81, 90, 95],
  'packages/service/src/invariant.ts': [100, 100, 100, 100],
  'packages/service/src/layout.ts': [100, 100, 100, 100],
  'packages/service/src/root-gate.ts': [100, 100, 100, 100],
  'packages/service/src/session-scope.ts': [94, 93, 100, 97],
  'packages/service/src/status.ts': [100, 100, 100, 100],
  'packages/service/src/types.ts': [100, 100, 100, 100],
  'packages/service/src/workspace-store.ts': [97, 100, 91, 98],
  'packages/service/src/workspace.ts': [97, 97, 100, 100],
  'packages/sqlite/src/config.ts': [86, 65, 70, 90],
  'packages/sqlite/src/database.ts': [96, 91, 100, 97],
  'packages/sqlite/src/index.ts': [100, 100, 100, 100],
  'packages/sqlite/src/invariant.ts': [100, 100, 100, 100],
  'packages/sqlite/src/legacy-v4.ts': [100, 95, 100, 100],
  'packages/sqlite/src/mapping.ts': [98, 93, 100, 100],
  'packages/sqlite/src/queries.ts': [88, 79, 90, 90],
  'packages/sqlite/src/rows.ts': [95, 97, 100, 94],
  'packages/sqlite/src/run.ts': [100, 93, 100, 100],
  'packages/sqlite/src/sql.ts': [100, 100, 100, 100],
  'packages/sqlite/src/traverse.ts': [97, 95, 100, 100],
  'packages/sqlite/src/worker.ts': [98, 97, 100, 100],
  'packages/sqlite/src/workspace.ts': [94, 74, 100, 93],
  'packages/tool/src/activity-cleanup.ts': [88, 81, 93, 91],
  'packages/tool/src/activity-store.ts': [80, 79, 87, 91],
  'packages/tool/src/activity.ts': [95, 88, 100, 100],
  'packages/tool/src/changed-files.ts': [100, 100, 100, 100],
  'packages/tool/src/command-log.ts': [100, 100, 100, 100],
  'packages/tool/src/command.ts': [90, 76, 100, 93],
  'packages/tool/src/compose.ts': [100, 100, 100, 100],
  'packages/tool/src/engine-usage.ts': [100, 100, 100, 100],
  'packages/tool/src/explain-brief.ts': [100, 100, 100, 100],
  'packages/tool/src/index.ts': [97, 88, 97, 97],
  'packages/tool/src/invariant.ts': [100, 100, 100, 100],
  'packages/tool/src/output-budget.ts': [100, 100, 100, 100],
  'packages/tool/src/panel.ts': [96, 90, 100, 97],
  'packages/tool/src/projection.ts': [100, 100, 100, 100],
  'packages/tool/src/render.ts': [100, 98, 100, 100],
  'packages/tool/src/review-brief.ts': [98, 98, 100, 100],
  'packages/tool/src/schema.ts': [100, 100, 100, 100],
  'packages/tool/src/source.ts': [100, 100, 100, 100],
  'packages/tool/src/status-hint.ts': [100, 100, 100, 100],
  'packages/tool/src/structure-hint.ts': [100, 98, 100, 100],
  'packages/tool/src/version-check.ts': [100, 100, 100, 100],
  'packages/tool/src/zh-synonyms.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/cache.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/extract.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/git-hooks.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/gitignore.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/grammar.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/graph-io.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/index.ts': [80, 62, 79, 79],
  'packages/tree-sitter/src/invariant.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/languages.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/minified.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/mybatis-java.ts': [98, 97, 100, 100],
  'packages/tree-sitter/src/mybatis-sql.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/mybatis-xml.ts': [98, 96, 100, 98],
  'packages/tree-sitter/src/mybatis.ts': [83, 76, 86, 89],
  'packages/tree-sitter/src/resolve.ts': [96, 92, 100, 98],
  'packages/tree-sitter/src/root-runs.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/rust-engine.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/schema-v5.ts': [90, 80, 100, 97],
  'packages/tree-sitter/src/schema.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/spring-config-discovery.ts': [81, 75, 94, 94],
  'packages/tree-sitter/src/spring-config-java.ts': [97, 95, 100, 100],
  'packages/tree-sitter/src/spring-config-model.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/spring-config-yaml.ts': [94, 90, 100, 97],
  'packages/tree-sitter/src/spring-config.ts': [100, 94, 100, 100],
  'packages/tree-sitter/src/spring-data.ts': [98, 97, 100, 98],
  'packages/tree-sitter/src/sql-config.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/sql-dialects/engine.ts': [74, 62, 100, 85],
  'packages/tree-sitter/src/sql-dialects/generic.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/sql-dialects/index.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/sql-dialects/mysql.ts': [98, 97, 100, 100],
  'packages/tree-sitter/src/sql-dialects/names.ts': [100, 96, 100, 100],
  'packages/tree-sitter/src/sql-dialects/postgres.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/stale-data.ts': [93, 83, 100, 96],
  'packages/tree-sitter/src/test-detection.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/tsconfig-paths.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/vue.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/walk-defaults.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/walk.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/watch-policy.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/watcher.ts': [98, 95, 100, 100],
  'packages/tree-sitter/src/workspace-files.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/workspace-ids.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/workspace-index.ts': [95, 76, 100, 100],
  'packages/tree-sitter/src/workspace-manager.ts': [89, 79, 95, 97],
  'packages/tree-sitter/src/workspace-packages.ts': [71, 56, 87, 80],
  'packages/tree-sitter/src/worktree.ts': [100, 100, 100, 100],
}

/** Package-wide floors for files that do not have a measured row yet. */
const packageCoverageFloors: Readonly<Record<string, CoverageRow>> = {
  'packages/service/src/**/*.ts': [92, 81, 90, 95],
  'packages/sqlite/src/**/*.ts': [86, 65, 70, 90],
  'packages/tool/src/**/*.ts': [80, 76, 87, 91],
  'packages/tree-sitter/src/**/*.ts': [71, 56, 79, 79],
}

function thresholdFor(row: CoverageRow) {
  return { statements: row[0], branches: row[1], functions: row[2], lines: row[3] }
}

const ratchetRows = Object.values(coverageRatchet)
const globalFloor = (metric: 0 | 1 | 2 | 3) => Math.min(...ratchetRows.map(row => row[metric]))
/**
 * Thresholds live here and nowhere else: `test:coverage` must not pass CLI threshold overrides.
 * With perFile:true Vitest checks every file against the global, package and exact-file floors;
 * every floor can only be raised. A drop below any row fails the coverage run with exit code 1.
 */
const coverageThresholds = {
  perFile: true,
  statements: globalFloor(0),
  branches: globalFloor(1),
  functions: globalFloor(2),
  lines: globalFloor(3),
  ...Object.fromEntries(Object.entries(packageCoverageFloors).map(([glob, row]) => [glob, thresholdFor(row)])),
  ...Object.fromEntries(Object.entries(coverageRatchet).map(([file, row]) => [file, thresholdFor(row)])),
}

// tsconfig.base.json has no `include`, which vite-tsconfig-paths treats as
// match-all, so its paths map applies to every test file. Paths must win over
// package `exports` so a built `lib/` never loads a second module-singleton copy.
export default defineConfig({
  plugins: [tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: ['packages/*/tests/**/*.spec.ts'],
    // Worker processes inherit this DSH_HOME so every test file shares the disposable run store.
    env: { DSH_HOME: testDshHome },
    // Real-disk fixtures, SQLite seeding and the git/worktree subprocesses run in parallel across
    // 34 files: on a loaded Windows runner a single test can exceed vitest's 5s default without
    // anything being wrong with it. Keep a real budget, just one sized for CI and coverage runs.
    testTimeout: 15_000,
    hookTimeout: 30_000,
    // Report-only slow-test visibility for fixture-setup regressions. This marks a test as slow
    // in the reporter; it never fails a run because wall clock is noisy on shared runners.
    slowTestThreshold: 500,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      thresholds: coverageThresholds,
    },
  },
})
