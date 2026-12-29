import { describe, expect, it } from 'vitest'
import { normalizeRootPath, rootId, workspaceGraphId, normalizeRoots, resolveWorkspaceStoreDir, workspaceGraphPaths } from '../src/workspace.ts'
import { graphPaths } from '../src/layout.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('workspace identity', () => {
  it('normalizes and hashes roots deterministically', () => {
    expect(normalizeRootPath('/repo/a/../b/', 'linux')).toBe('/repo/b')
    expect(normalizeRootPath('C:\\Repo\\Web\\', 'win32')).toBe('c:/repo/web')
    expect(rootId('/repo/b', 'linux')).toMatch(/^r-[0-9a-f]{32}$/)
    expect(rootId('/repo/b', 'linux')).toBe(rootId('/repo/./b', 'linux'))
    expect(rootId('/repo/b', 'linux')).not.toBe(rootId('/repo/c', 'linux'))
  })
  it('derives graphId from the sorted root set', () => {
    const a = rootId('/repo/a', 'linux'), b = rootId('/repo/b', 'linux')
    expect(workspaceGraphId([a, b])).toBe(workspaceGraphId([b, a]))
    expect(workspaceGraphId([a, b])).not.toBe(workspaceGraphId([a]))
    expect(workspaceGraphId([a, b])).toMatch(/^g-[0-9a-f]{32}$/)
  })
  it('sorts and dedupes', () => {
    expect(normalizeRoots(['/repo/b', '/repo/a/', '/repo/a'], 'linux')).toEqual(['/repo/a', '/repo/b'])
  })
  it('resolves store dir from DSH_HOME or home', () => {
    expect(resolveWorkspaceStoreDir({ DSH_HOME: '/data/dsh' }, { platform: 'linux' })).toBe('/data/dsh/codegraph/workspaces')
    expect(resolveWorkspaceStoreDir({ HOME: '/home/u' }, { platform: 'linux' })).toBe('/home/u/.dsh/codegraph/workspaces')
  })
  it('puts v5 files only below the graph directory', () => {
    const p = workspaceGraphPaths('/store', 'g-abc')
    expect(p.database).toBe('/store/g-abc/codegraph.db')
    expect(p.manifest).toBe('/store/g-abc/manifest.json')
    expect(p.databaseRelative).toBe('codegraph.db')
    expect(Object.values(p).some(v => typeof v === 'string' && v.includes('.codegraph'))).toBe(false)
  })
  it('keeps v4 graphPaths unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'cg-v4-'))
    const p = graphPaths(root)
    expect(p.database).toBe(join(root, '.codegraph', 'codegraph.db'))
    expect(p.cache).toBe(join(root, '.codegraph', 'cache', 'extractions.json'))
  })
})