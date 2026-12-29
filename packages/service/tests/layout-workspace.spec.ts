import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { graphPaths } from '../src/layout.ts'
import { workspaceGraphPaths, resolveWorkspaceStoreDir } from '../src/workspace.ts'

describe('layout workspace boundaries', () => {
  it('keeps every v4/legacy layout path unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cg-layout-'))
    const current = graphPaths(dir)
    expect(current.database).toBe(join(dir, '.codegraph', 'codegraph.db'))
    expect(current.status).toBe(join(dir, '.codegraph', 'status.json'))
    expect(current.failure).toBe(join(dir, '.codegraph', 'last-error.json'))
    expect(current.watchState).toBe(join(dir, '.codegraph', 'watch-state.json'))
    expect(current.cache).toBe(join(dir, '.codegraph', 'cache', 'extractions.json'))
    const legacy = mkdtempSync(join(tmpdir(), 'cg-legacy-'))
    mkdirSync(join(legacy, '.structgraph'))
    const old = graphPaths(legacy)
    expect(old.database).toBe(join(legacy, '.structgraph', 'structgraph.db'))
    writeFileSync(join(legacy, '.structgraph', 'status.json'), '{}')
    expect(graphPaths(legacy).status).toBe(join(legacy, '.structgraph', 'status.json'))
  })
  it('v5 files only live below the graph directory', () => {
    const store = resolveWorkspaceStoreDir({ DSH_HOME: '/dsh-home' }, { platform: 'linux' })
    const root = '/src/project'
    const paths = workspaceGraphPaths(store, 'g-abc')
    expect(paths.directory).toBe(store + '/g-abc')
    for (const p of [paths.database, paths.status, paths.failure, paths.watchState, paths.cache, paths.manifest]) {
      expect(p.startsWith(paths.directory)).toBe(true)
      expect(p.startsWith(root)).toBe(false)
    }
  })
})