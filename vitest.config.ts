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
 * Frozen coverage ratchet, calibrated from full-suite runs on 2026-12-31
 * (Vitest 4.1.10, v8 provider, Node 24.23). Each row is
 * [statements, branches, functions, lines]. A metric measured below 100 keeps a one-point
 * tolerance below its measured floor (floor(measured percentage) - 1), because parallel V8
 * collection varied between runs even when every test passed; a metric measured at 100 is pinned
 * at 100. service/index.ts and service/workspace-store.ts were lowered to their worst observed
 * run (still with a one-point margin below that run) after a flaky second measurement.
 * The zero-statement re-export facade tree-sitter/src/schema.ts is pinned at 100 so that the first
 * executable code added there must bring full coverage.
 *
 * R24 recalibration (full suite 2147 passed/5 skipped): overall 93.55/87.67/96.98/96.47;
 * database/index/traverse/worker rows were raised from that measurement with the same rule.
 *
 * These are floors, not targets. When a file improves, raise its row once the new value has been
 * measured; never lower a row or remove a file to make a change pass. New files are guarded
 * immediately by their package floor and the global minimum; add a measured row for them as soon
 * as possible. Measured package aggregates from the calibration runs:
 * service 93.67/84.54/94.59/95.36 (worst run 92.85/84.53/93.24/94.77),
 * sqlite 87.04/80.64/91.04/88.67, tool 96.95/93.78/98.69/98.24,
 * tree-sitter 91.99/85.65/97.34/95.86; overall 92.38/86.80/96.40/95.35.
 *
 * Raising path: the weakest files are the first targets for focused tests (service/session-scope.ts,
 * sqlite/config.ts, sqlite/workspace.ts, sqlite/queries.ts, tool/activity-store.ts,
 * tree-sitter/index.ts, tree-sitter/sql-dialects/engine.ts, tree-sitter/workspace-packages.ts).
 * Once a file clears the next whole percent, raise its row; for example service and sqlite should
 * climb toward 90/90/90/80 per file. The legacy panel/bundle client bundles, maintenance scripts
 * and the Rust crate remain outside this v8 include and rely on their own test/parity gates.
 */
const coverageRatchet: Readonly<Record<string, CoverageRow>> = {
  'packages/service/src/assert.ts': [100, 100, 100, 100],
  'packages/service/src/brand.ts': [100, 100, 100, 100],
  'packages/service/src/index.ts': [92, 77, 90, 94],
  'packages/service/src/invariant.ts': [100, 100, 100, 100],
  'packages/service/src/layout.ts': [100, 100, 100, 100],
  'packages/service/src/root-gate.ts': [100, 100, 100, 100],
  'packages/service/src/session-scope.ts': [77, 64, 86, 81],
  'packages/service/src/status.ts': [100, 100, 100, 100],
  'packages/service/src/types.ts': [100, 100, 100, 100],
  'packages/service/src/workspace-store.ts': [95, 100, 91, 96],
  'packages/service/src/workspace.ts': [97, 97, 100, 100],
  'packages/sqlite/src/config.ts': [63, 59, 70, 65],
  'packages/sqlite/src/database.ts': [96, 91, 100, 97],
  'packages/sqlite/src/index.ts': [100, 100, 100, 100],
  'packages/sqlite/src/invariant.ts': [100, 100, 100, 100],
  'packages/sqlite/src/legacy-v4.ts': [100, 95, 100, 100],
  'packages/sqlite/src/mapping.ts': [98, 93, 100, 100],
  'packages/sqlite/src/queries.ts': [86, 79, 90, 88],
  'packages/sqlite/src/rows.ts': [95, 97, 100, 94],
  'packages/sqlite/src/run.ts': [100, 93, 100, 100],
  'packages/sqlite/src/sql.ts': [100, 100, 100, 100],
  'packages/sqlite/src/traverse.ts': [97, 93, 100, 100],
  'packages/sqlite/src/worker.ts': [98, 97, 100, 100],
  'packages/sqlite/src/workspace.ts': [92, 73, 100, 91],
  'packages/tool/src/activity-cleanup.ts': [88, 81, 93, 91],
  'packages/tool/src/activity-store.ts': [80, 79, 87, 91],
  'packages/tool/src/activity.ts': [95, 88, 100, 100],
  'packages/tool/src/changed-files.ts': [100, 100, 100, 100],
  'packages/tool/src/command-log.ts': [100, 100, 100, 100],
  'packages/tool/src/command.ts': [87, 76, 100, 89],
  'packages/tool/src/compose.ts': [100, 100, 100, 100],
  'packages/tool/src/engine-usage.ts': [100, 100, 100, 100],
  'packages/tool/src/explain-brief.ts': [100, 100, 100, 100],
  'packages/tool/src/index.ts': [97, 88, 96, 97],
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
  'packages/tree-sitter/src/index.ts': [79, 58, 77, 78],
  'packages/tree-sitter/src/invariant.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/languages.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/minified.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/mybatis-java.ts': [98, 97, 100, 100],
  'packages/tree-sitter/src/mybatis-sql.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/mybatis-xml.ts': [98, 96, 100, 98],
  'packages/tree-sitter/src/mybatis.ts': [83, 76, 86, 89],
  'packages/tree-sitter/src/resolve.ts': [93, 89, 94, 96],
  'packages/tree-sitter/src/root-runs.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/rust-engine.ts': [100, 100, 100, 100],
  'packages/tree-sitter/src/schema-v5.ts': [89, 78, 92, 97],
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
  'packages/tree-sitter/src/workspace-index.ts': [95, 71, 100, 100],
  'packages/tree-sitter/src/workspace-manager.ts': [88, 77, 95, 96],
  'packages/tree-sitter/src/workspace-packages.ts': [71, 56, 87, 80],
  'packages/tree-sitter/src/worktree.ts': [100, 100, 100, 100],
}

/** Package-wide floors for files that do not have a measured row yet. */
const packageCoverageFloors: Readonly<Record<string, CoverageRow>> = {
  'packages/service/src/**/*.ts': [77, 64, 86, 81],
  'packages/sqlite/src/**/*.ts': [63, 59, 70, 65],
  'packages/tool/src/**/*.ts': [80, 76, 87, 89],
  'packages/tree-sitter/src/**/*.ts': [71, 56, 77, 78],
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
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      thresholds: coverageThresholds,
    },
  },
})
