import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

// tsconfig.base.json has no `include`, which vite-tsconfig-paths treats as
// match-all, so its paths map applies to every test file. Paths must win over
// package `exports` so a built `lib/` never loads a second module-singleton copy.
export default defineConfig({
  plugins: [tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: ['packages/*/tests/**/*.spec.ts'],
    // Real-disk fixtures, SQLite seeding and the git/worktree subprocesses run in parallel across
    // 34 files: on a loaded Windows runner a single test can exceed vitest's 5s default without
    // anything being wrong with it. Keep a real budget, just one sized for CI and coverage runs.
    testTimeout: 15_000,
    hookTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      thresholds: { perFile: true, lines: 100, functions: 100, branches: 100, statements: 100 },
    },
  },
})
