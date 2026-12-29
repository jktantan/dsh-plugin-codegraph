// Supplementary unit coverage for the tree-sitter runtime/workspace helpers that the
// existing suites exercise only through higher-level paths. Every case drives the real
// exported module and asserts observable behavior, not just that a function returned.
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RootRunCoordinator } from '../src/root-runs.ts'
import { FILE_KEY_SEPARATOR, SourceFileUniverse, fileKey, physicalPathOf } from '../src/workspace-files.ts'
import {
  assignFileOwners,
  nestedRootPrefixes,
  rootContains,
  rootLabelMap,
  rootRelativePath,
  workspaceNodeId,
} from '../src/workspace-ids.ts'
import { loadAbsolutePathAliases } from '../src/tsconfig-paths.ts'
import { walkAndExtract } from '../src/walk.ts'
import { writeProject } from './fixture.ts'
import { normalizeRootPath } from '@jktantan/dsh-plugin-codegraph-service'
import { win32, posix } from 'node:path'

const WALK_BASE = {
  exclude: ['node_modules', '.git'],
  respectGitignore: false,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat' as const,
}

describe('RootRunCoordinator', () => {
  it('serializes one root, keeps other roots independent, and survives rejected tasks', async () => {
    const coordinator = new RootRunCoordinator()
    const gate = Promise.withResolvers<void>()
    const order: string[] = []
    const first = coordinator.run('alpha', async () => {
      order.push('alpha:first-start')
      await gate.promise
      order.push('alpha:first-end')
      return 1
    })
    const second = coordinator.run('alpha', async () => {
      order.push('alpha:second')
      return 2
    })
    const other = coordinator.run('beta', async () => {
      order.push('beta:only')
      return 3
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['alpha:first-start', 'beta:only'])
    gate.resolve()
    expect(await first).toBe(1)
    expect(await second).toBe(2)
    expect(await other).toBe(3)
    expect(order).toEqual(['alpha:first-start', 'beta:only', 'alpha:first-end', 'alpha:second'])

    const failing = coordinator.run('alpha', async () => {
      throw new Error('intentional failure')
    })
    const afterFailure = coordinator.run('alpha', async () => {
      return 'continued'
    })
    await expect(failing).rejects.toThrow('intentional failure')
    expect(await afterFailure).toBe('continued')
    // A completed tail is removed, so a later task starts from a fresh completed queue.
    expect(await coordinator.run('alpha', async () => 'fresh')).toBe('fresh')
  })
})

describe('workspace path and universe helpers', () => {
  it('joins root-relative POSIX paths for POSIX, Windows drive, and UNC roots', () => {
    expect(physicalPathOf('/repo', 'src/a.ts')).toBe(normalizeRootPath(posix.resolve('/repo', 'src', 'a.ts')))
    expect(physicalPathOf('C:\\Repo', 'src/a.ts')).toBe(normalizeRootPath(win32.resolve('C:\\Repo', 'src', 'a.ts')))
    expect(physicalPathOf('\\\\server\\share\\repo', 'src/a.ts')).toBe(
      normalizeRootPath(win32.resolve('\\\\server\\share\\repo', 'src', 'a.ts')),
    )
  })

  it('maps only indexed files, skips unknown roots and duplicate keys/physical paths, and normalizes lookups', () => {
    expect(FILE_KEY_SEPARATOR).toBe('\u0000')
    expect(fileKey('r1', 'src/a.ts')).toBe('r1\u0000src/a.ts')
    const universe = SourceFileUniverse.fromIndexed(
      [{ rootId: 'r1', path: '/one/' }, { rootId: 'r2', path: '/two' }],
      [
        { rootId: 'r1', relPath: 'src/a.ts' },
        { rootId: 'missing', relPath: 'ghost.ts' },
        { rootId: 'r1', relPath: 'src/a.ts' },
        { rootId: 'r2', relPath: 'lib/b.ts' },
      ],
    )
    const one = normalizeRootPath('/one')
    const two = normalizeRootPath('/two')
    const oneFile = physicalPathOf(one, 'src/a.ts')
    expect(universe.roots()).toEqual([{ rootId: 'r1', path: one }, { rootId: 'r2', path: two }])
    expect(universe.all().map(ref => `${ref.rootId}:${ref.relPath}`)).toEqual(['r1:src/a.ts', 'r2:lib/b.ts'])
    expect(universe.fromKey('r1', 'src/a.ts')).toEqual({ rootId: 'r1', relPath: 'src/a.ts', physicalPath: oneFile })
    expect(universe.fromKey('r1', 'missing.ts')).toBeUndefined()
    expect(universe.fromPhysical('/one//src/./a.ts')).toEqual({ rootId: 'r1', relPath: 'src/a.ts', physicalPath: oneFile })
    expect(universe.fromPhysical('/not-indexed/a.ts')).toBeUndefined()

    const colliding = SourceFileUniverse.fromIndexed(
      [{ rootId: 'a', path: '/same' }, { rootId: 'b', path: '/same' }],
      [{ rootId: 'a', relPath: 'x.ts' }, { rootId: 'b', relPath: 'x.ts' }],
    )
    expect(colliding.all().map(ref => ref.rootId)).toEqual(['a'])
    expect(colliding.fromKey('b', 'x.ts')).toBeUndefined()
  })
})

describe('workspace root ids, labels, ownership and nested prefixes', () => {
  it('prefixes node ids and labels basename collisions with stable numeric suffixes', () => {
    expect(workspaceNodeId('r-1', 'def:7')).toBe('r-1:def:7')
    const labels = rootLabelMap([
      { rootId: 'a', path: '/x/app' },
      { rootId: 'b', path: '/y/app' },
      { rootId: 'c', path: '/z/app' },
      { rootId: 'root', path: '/' },
    ])
    expect(Object.fromEntries(labels)).toEqual({ a: 'app', b: 'app-2', c: 'app-3', root: '/' })
    expect(rootLabelMap([{ rootId: 'empty', path: '' }]).get('empty')).toBe('')
  })

  it('checks equality, descendants, and the volume-root slash prefix', () => {
    expect(rootContains('/repo', '/repo')).toBe(true)
    expect(rootContains('/repo', '/repo/src/a.ts')).toBe(true)
    expect(rootContains('/repo', '/repo2/a.ts')).toBe(false)
    expect(rootContains('/repo/', '/repo/a.ts')).toBe(true)
    expect(rootContains('/', '/anywhere')).toBe(true)
  })

  it('assigns the deepest containing root, preserves the raw input key, and leaves outsiders undefined', () => {
    const roots = [
      { rootId: 'deep', path: '/repo/src' },
      { rootId: 'shallow', path: '/repo/' },
      { rootId: 'other', path: '/elsewhere' },
    ]
    const paths = ['/repo/src/a.ts', '/repo/b.ts', '/repo', '/repo//src//deep.ts', '/outside/c.ts']
    const owners = assignFileOwners(roots, paths)
    expect(owners.get('/repo/src/a.ts')).toBe('deep')
    expect(owners.get('/repo/b.ts')).toBe('shallow')
    expect(owners.get('/repo')).toBe('shallow')
    expect(owners.get('/repo//src//deep.ts')).toBe('deep')
    expect(owners.get('/outside/c.ts')).toBeUndefined()
    expect([...owners.keys()]).toEqual(paths)
  })

  it('lists sorted distinct nested-root prefixes and ignores the root itself and non-descendants', () => {
    const all = [
      { rootId: 'self', path: '/repo/' },
      { rootId: 'src', path: '/repo/src' },
      { rootId: 'lib', path: '/repo/lib' },
      { rootId: 'dup', path: '/repo/lib' },
      { rootId: 'sibling', path: '/repo-other' },
    ]
    expect(nestedRootPrefixes('/repo', all)).toEqual(['lib', 'src'])
    expect(nestedRootPrefixes('/', [{ rootId: 'a', path: '/a' }, { rootId: 'b', path: '/b' }])).toEqual(['a', 'b'])
    expect(nestedRootPrefixes('/repo', [{ rootId: 'self', path: '/repo' }])).toEqual([])
  })

  it('computes root-relative POSIX paths for descendants, the root itself, and siblings', () => {
    expect(rootRelativePath('/repo', '/repo/src/a.ts')).toBe('src/a.ts')
    expect(rootRelativePath('/repo/', '/repo')).toBe('')
    expect(rootRelativePath('/repo', '/repo2/a.ts')).toBe('../repo2/a.ts')
  })
})

describe('loadAbsolutePathAliases', () => {
  it('returns no aliases without a config or without a paths declaration', async () => {
    const absent = await writeProject({ 'src/a.ts': 'export const a = 1\n' })
    expect(loadAbsolutePathAliases(absent)).toEqual([])
    const baseOnly = await writeProject({ 'tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}' })
    expect(loadAbsolutePathAliases(baseOnly)).toEqual([])
  })

  it('resolves relative and baseUrl targets against the declaring config and drops empty target lists', async () => {
    const noBase = await writeProject({
      'tsconfig.json': '{"compilerOptions":{"paths":{"#/*":["src/*"],"empty":[]}}}',
    })
    expect(loadAbsolutePathAliases(noBase)).toEqual([{ pattern: '#/*', targets: [resolve(noBase, 'src', '*')] }])

    const withBase = await writeProject({
      'configs/base.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@/*":["src/*"]}}}',
      'tsconfig.json': '{"extends":"./configs/base.json"}',
    })
    expect(loadAbsolutePathAliases(withBase)).toEqual([{ pattern: '@/*', targets: [resolve(withBase, 'src', '*')] }])

    const localBase = await writeProject({
      'tsconfig.json': '{"compilerOptions":{"baseUrl":"lib","paths":{"~/*":["sub/*"]}}}',
    })
    expect(loadAbsolutePathAliases(localBase)).toEqual([{ pattern: '~/*', targets: [resolve(localBase, 'lib', 'sub', '*')] }])
  })
})

describe('walkAndExtract auxiliary source policy', () => {
  it('skips .min names, files over maxFileBytes, and long-line minified auxiliary sources while keeping real ones', async () => {
    const root = await writeProject({
      'src/Main.java': 'class Main { void run() {} }\n',
      'src/Skipped.min.java': 'class Skipped {}',
      'src/Huge.java': `class Huge {${'x'.repeat(1200)}}`,
      'src/LongLine.java': `class LongLine { ${'y'.repeat(700)} }`,
      'src/query.sql': 'select 1;',
      'src/not-a-mapper.xml': '<root/>',
      'src/NotCode.txt': 'ignored',
    })
    const { auxiliarySources, files } = await walkAndExtract(root, { ...WALK_BASE, maxFileBytes: 1000 }, {} as never)
    expect(files.map(file => file.path)).toContain('src/Main.java')
    expect(auxiliarySources.map(source => source.path)).toEqual(['src/Main.java', 'src/query.sql'])
  })
})
