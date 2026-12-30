import { describe, expect, it } from 'vitest'
import { normalizeRootPath, rootId, workspaceGraphId, normalizeRoots, resolveActivitySessionsDir, resolveActivityStoreDir, resolveRootSelector, resolveWorkspaceStoreDir, rootLabels, scopeForRoots, workspaceGraphPaths } from '../src/workspace.ts'
import { graphPaths } from '../src/layout.ts'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, win32 } from 'node:path'

describe('workspace identity', () => {
  it('normalizes and hashes roots deterministically', () => {
    expect(normalizeRootPath('/repo/a/../b/', 'linux')).toBe('/repo/b')
    expect(normalizeRootPath('C:\\Repo\\Web\\', 'win32')).toBe('c:/repo/web')
    expect(normalizeRootPath('\\\\server\\share\\', 'win32')).toBe('//server/share')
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
    expect(resolveWorkspaceStoreDir({ USERPROFILE: '/home/profile' }, { platform: 'linux' })).toBe('/home/profile/.dsh/codegraph/workspaces')
    expect(resolveWorkspaceStoreDir({}, { platform: 'linux', homeDir: '/home/chosen' })).toBe('/home/chosen/.dsh/codegraph/workspaces')
    expect(resolveWorkspaceStoreDir({ DSH_HOME: '   ' }, { platform: 'linux', homeDir: '/home/chosen' })).toBe('/home/chosen/.dsh/codegraph/workspaces')
    expect(resolveWorkspaceStoreDir({}, { platform: 'win32' })).toBe(win32.join(homedir(), '.dsh', 'codegraph', 'workspaces'))
    expect(resolveWorkspaceStoreDir({ DSH_HOME: '/data/dsh' })).toBe(join('/data/dsh', 'codegraph', 'workspaces'))
  })
  it('resolves the activity and sessions dirs beside the graph workspaces dir', () => {
    expect(resolveActivityStoreDir({ DSH_HOME: '/data/dsh' }, { platform: 'linux' })).toBe('/data/dsh/codegraph/activity')
    expect(resolveActivitySessionsDir({ DSH_HOME: '/data/dsh' }, { platform: 'linux' })).toBe('/data/dsh/sessions')
    expect(resolveActivityStoreDir({}, { platform: 'linux', homeDir: '/home/chosen' })).toBe('/home/chosen/.dsh/codegraph/activity')
    expect(resolveActivitySessionsDir({ DSH_HOME: '   ' }, { platform: 'linux', homeDir: '/home/chosen' })).toBe('/home/chosen/.dsh/sessions')
    expect(resolveActivityStoreDir({ DSH_HOME: '/data/dsh' })).toBe(join('/data/dsh', 'codegraph', 'activity'))
    expect(resolveActivitySessionsDir({}, { platform: 'win32' })).toBe(win32.join(homedir(), '.dsh', 'sessions'))
  })
  it('rejects an empty root set when building a scope', () => {
    expect(() => scopeForRoots([], '/store', 'linux')).toThrow('a code-graph scope requires at least one root')
    expect(scopeForRoots(['/repo/b', '/repo/a/'], '/store', 'linux')).toEqual({
      roots: ['/repo/a', '/repo/b'],
      graphId: workspaceGraphId([rootId('/repo/a', 'linux'), rootId('/repo/b', 'linux')]),
      storeDir: '/store',
    })
  })
  it('labels roots by basename with numeric suffixes and keeps unnameable paths', () => {
    const labels = rootLabels([
      { rootId: 'r-slash', path: '/' },
      { rootId: 'r-empty', path: '' },
      { rootId: 'r-first', path: '/work/a/app' },
      { rootId: 'r-second', path: '/work/b/app' },
    ])
    expect(labels.get('r-slash')).toBe('/')
    expect(labels.get('r-empty')).toBe('')
    expect(labels.get('r-first')).toBe('app')
    expect(labels.get('r-second')).toBe('app-2')
  })
  it('resolves a selector by root id, unique label, ambiguous label or unknown value', () => {
    const roots = [
      { rootId: 'r-one', label: 'app' },
      { rootId: 'r-two', label: 'api' },
      { rootId: 'r-three', label: 'api' },
    ]
    expect(resolveRootSelector(roots, 'r-two')).toBe('r-two')
    expect(resolveRootSelector(roots, 'app')).toBe('r-one')
    expect(resolveRootSelector(roots, 'api')).toBeNull()
    expect(resolveRootSelector(roots, 'missing')).toBeUndefined()
  })
  it('puts v5 files only below the graph directory', () => {
    const p = workspaceGraphPaths('/store', 'g-abc')
    expect(p.database).toBe('/store/g-abc/codegraph.db')
    expect(p.manifest).toBe('/store/g-abc/manifest.json')
    expect(p.databaseRelative).toBe('codegraph.db')
    expect(Object.values(p).some(v => typeof v === 'string' && v.includes('.codegraph'))).toBe(false)
    const windows = workspaceGraphPaths('C:\\store', 'g-abc')
    expect(windows.directory).toBe('C:\\store\\g-abc')
    expect(windows.database).toBe('C:\\store\\g-abc\\codegraph.db')
  })
  it('keeps v4 graphPaths unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'cg-v4-'))
    const p = graphPaths(root)
    expect(p.database).toBe(join(root, '.codegraph', 'codegraph.db'))
    expect(p.cache).toBe(join(root, '.codegraph', 'cache', 'extractions.json'))
  })
})
