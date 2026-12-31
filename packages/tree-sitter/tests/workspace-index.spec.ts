import { mkdtemp, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { rootId, rootLabels, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import { readParseCacheAt } from '../src/cache.ts'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import type { WalkConfig } from '../src/walk.ts'
import { writeProject } from './fixture.ts'
import { indexWorkspace, writeWorkspaceFailure } from '../src/workspace-index.ts'
import type { RootProbe, WorkspaceIndexInput, WorkspaceIndexRoot } from '../src/workspace-index.ts'

async function localFileSystem(): Promise<ParseCacheFileSystem> {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
}
const fs = await localFileSystem()

const WALK: WalkConfig = {
  exclude: ['node_modules', '.git', '.codegraph', '.structgraph'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: true,
  cacheVerify: 'stat',
}

async function storeDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dsh-codegraph-workspace-store-'))
}

function workspaceRoots(paths: readonly string[]): WorkspaceIndexRoot[] {
  const refs = paths.map(path => ({ rootId: rootId(path), path }))
  const labels = rootLabels(refs)
  return refs.map((ref, position) => ({ ...ref, label: labels.get(ref.rootId) ?? ref.path, position }))
}

async function run(paths: readonly string[], overrides: Partial<WorkspaceIndexInput> = {}) {
  const store = await storeDir()
  const roots = workspaceRoots(paths)
  const graphId = workspaceGraphId(roots.map(root => root.rootId))
  const report = await indexWorkspace({
    graphId, storeDir: store, roots, config: WALK, fs, indexedAt: 1_700_000_000_000, ...overrides,
  })
  return { report, store, roots, graphId, paths: workspaceGraphPaths(store, graphId) }
}

function queryDatabase<T>(database: string, sql: string): T[] {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    return db.prepare(sql).all() as T[]
  } finally {
    db.close()
  }
}

describe('indexWorkspace (schema v5)', () => {
  it('indexes two roots with identical relative paths under distinct root namespaces', async () => {
    const rootA = await writeProject({ 'src/index.ts': 'export function alpha() { return 1 }\n' })
    const rootB = await writeProject({ 'src/index.ts': 'export function beta() { return 2 }\n' })
    const { report, paths } = await run([rootA, rootB])
    const idA = rootId(rootA)
    const idB = rootId(rootB)
    expect(report.graphId).toBe(workspaceGraphId([idA, idB]))
    expect(report.filesIndexed).toBe(2)
    expect(report.partial).toBe(false)
    expect(report.roots?.map(root => root.coverage)).toEqual(['indexed', 'indexed'])
    expect(existsSync(paths.database)).toBe(true)
    const files = queryDatabase<{ root_id: string; path: string }>(paths.database, 'SELECT root_id, path FROM files ORDER BY root_id')
    expect(files).toEqual([{ root_id: idA, path: 'src/index.ts' }, { root_id: idB, path: 'src/index.ts' }].sort((a, b) => a.root_id.localeCompare(b.root_id)))
    const nodes = queryDatabase<{ id: string; root_id: string; name: string }>(paths.database, "SELECT id, root_id, name FROM nodes WHERE kind = 'function' ORDER BY name")
    expect(nodes.map(node => [node.root_id, node.name])).toEqual([[idA, 'alpha'], [idB, 'beta']])
    for (const node of nodes) expect(node.id.startsWith(`${node.root_id}:`)).toBe(true)
    const statusFiles = queryDatabase<{ value: string }>(paths.database, "SELECT value FROM workspace_meta WHERE key = 'graph_id'")
    expect(statusFiles).toEqual([{ value: report.graphId }])
  })

  it('assigns a nested root its files and leaves them out of the enclosing root', async () => {
    const rootA = await writeProject({ 'src/a.ts': 'export function outer() { return 1 }\n', 'sub/src/b.ts': 'export function inner() { return 2 }\n' })
    const rootSub = join(rootA, 'sub')
    const { report, paths } = await run([rootSub, rootA])
    expect(report.filesIndexed).toBe(2)
    const files = queryDatabase<{ root_id: string; path: string }>(paths.database, 'SELECT root_id, path FROM files ORDER BY path')
    expect(files).toEqual([
      { root_id: rootId(rootA), path: 'src/a.ts' },
      { root_id: rootId(rootSub), path: 'src/b.ts' },
    ])
    const nodes = queryDatabase<{ root_id: string; name: string }>(paths.database, "SELECT root_id, name FROM nodes WHERE kind = 'function' ORDER BY name")
    expect(nodes).toEqual([{ root_id: rootId(rootSub), name: 'inner' }, { root_id: rootId(rootA), name: 'outer' }])
  })

  it('keeps unresolved references attributed to their own root when same-named files fail imports', async () => {
    const rootA = await writeProject({ 'src/index.ts': "import { x } from './missing-a'\nexport function alpha() { return x() }\n" })
    const rootB = await writeProject({ 'src/index.ts': "import { y } from './missing-b'\nexport function beta() { return y() }\n" })
    const { paths } = await run([rootA, rootB])
    const unresolved = queryDatabase<{ root_id: string; source: string }>(paths.database, 'SELECT DISTINCT root_id, source FROM unresolved_refs ORDER BY root_id')
    expect(unresolved.length).toBeGreaterThanOrEqual(2)
    expect(new Set(unresolved.map(row => row.root_id))).toEqual(new Set([rootId(rootA), rootId(rootB)]))
    for (const row of unresolved) expect(row.source.startsWith(`${row.root_id}:`)).toBe(true)
  })

  it('marks missing and unreadable roots unavailable while still publishing the remaining roots', async () => {
    const rootA = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const rootB = await writeProject({ 'src/b.ts': 'export function b() { return 1 }\n' })
    const missing = join(rootA, 'gone')
    const probe: RootProbe = async path => path === rootB ? 'unreadable' : 'available'
    const { report, paths, roots } = await run([rootA, rootB, missing], { probeRoot: probe })
    expect(report.partial).toBe(true)
    expect(report.filesIndexed).toBe(1)
    expect(report.roots?.map(root => root.coverage)).toEqual(['indexed', 'unavailable', 'unavailable'])
    expect(report.roots?.[1]).toMatchObject({ rootId: roots[1]!.rootId, unavailableReason: 'unreadable' })
    expect(report.roots?.[2]).toMatchObject({ rootId: roots[2]!.rootId, unavailableReason: 'missing' })
    const status = JSON.parse(await (await import('node:fs/promises')).readFile(paths.status, 'utf8')) as { scope: { partial: boolean; roots: { coverage: string }[] } }
    expect(status.scope.partial).toBe(true)
    expect(status.scope.roots.map(root => root.coverage)).toEqual(['indexed', 'unavailable', 'unavailable'])
  })

  it('uses the real probe for a missing root', async () => {
    const rootA = await writeProject({ 'a.ts': 'export function a() { return 1 }\n' })
    const missing = join(rootA, 'no-such-dir')
    const { report } = await run([rootA, missing], { probeRoot: undefined })
    expect(report.partial).toBe(true)
    expect(report.roots?.[1]?.coverage).toBe('unavailable')
  })

  it('refuses to publish when the shared maxFiles bound overflows across roots', async () => {
    const rootA = await writeProject({ 'a.ts': 'export function a() { return 1 }\n' })
    const rootB = await writeProject({ 'b.ts': 'export function b() { return 1 }\n' })
    const store = await storeDir()
    const roots = workspaceRoots([rootA, rootB])
    const graphId = workspaceGraphId(roots.map(root => root.rootId))
    const paths = workspaceGraphPaths(store, graphId)
    const failure = indexWorkspace({ graphId, storeDir: store, roots, config: { ...WALK, maxFiles: 1 }, fs })
    await expect(failure).rejects.toMatchObject({ code: 'CODEGRAPH_WORKSPACE_TOO_LARGE' })
    expect(existsSync(paths.database)).toBe(false)
    expect(existsSync(paths.status)).toBe(false)
  })

  it('writes the graph, status and cache only under the store directory, never into a source root', async () => {
    const rootA = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const rootB = await writeProject({ 'src/b.ts': 'export function b() { return 1 }\n' })
    const { paths } = await run([rootA, rootB])
    expect(existsSync(join(rootA, '.codegraph'))).toBe(false)
    expect(existsSync(join(rootB, '.codegraph'))).toBe(false)
    expect(existsSync(join(rootA, '.structgraph'))).toBe(false)
    expect(existsSync(join(rootB, '.structgraph'))).toBe(false)
    await expect(stat(paths.database)).resolves.toMatchObject({})
    await expect(stat(paths.cache)).resolves.toMatchObject({})
  })

  it('reuses cached extractions per root and path and invalidates only the changed root', async () => {
    const rootA = await writeProject({ 'src/index.ts': 'export function alpha() { return 1 }\n' })
    const rootB = await writeProject({ 'src/index.ts': 'export function beta() { return 2 }\n' })
    const store = await storeDir()
    const roots = workspaceRoots([rootA, rootB])
    const graphId = workspaceGraphId(roots.map(root => root.rootId))
    const input = { graphId, storeDir: store, roots, config: WALK, fs }
    const first = await indexWorkspace(input)
    expect(first.filesReused).toBe(0)
    const second = await indexWorkspace(input)
    expect(second.filesReused).toBe(2)
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(rootA, 'src/index.ts'), 'export function alpha() { return 111111 }\n')
    const third = await indexWorkspace(input)
    expect(third.filesReused).toBe(1)
    expect(third.filesIndexed).toBe(2)
  })

  it('retains cached extractions of an unavailable root while replacing available roots wholesale', async () => {
    const rootA = await writeProject({
      'src/a.ts': 'export function a() { return 1 }\n',
      'src/old.ts': 'export function old() { return 2 }\n',
    })
    const rootB = await writeProject({ 'src/b.ts': 'export function b() { return 3 }\n' })
    const store = await storeDir()
    const roots = workspaceRoots([rootA, rootB])
    const graphId = workspaceGraphId(roots.map(root => root.rootId))
    const paths = workspaceGraphPaths(store, graphId)
    const input = { graphId, storeDir: store, roots, config: WALK, fs }
    await indexWorkspace(input)

    const keyA = `${rootId(rootA)}\u0000src/a.ts`
    const oldKey = `${rootId(rootA)}\u0000src/old.ts`
    const keyB = `${rootId(rootB)}\u0000src/b.ts`
    const initial = await readParseCacheAt(fs, paths.cache)
    expect(new Set(initial.keys())).toEqual(new Set([keyA, oldKey, keyB]))
    const cachedB = initial.get(keyB)
    expect(cachedB).toBeDefined()

    const { rm, writeFile } = await import('node:fs/promises')
    await writeFile(join(rootA, 'src/a.ts'), 'export function a() { return 111111 }\n')
    await rm(join(rootA, 'src/old.ts'))
    const probe: RootProbe = async path => path === rootB ? 'unreadable' : 'available'
    const second = await indexWorkspace({ ...input, probeRoot: probe })
    expect(second.partial).toBe(true)
    expect(second.filesIndexed).toBe(1)
    expect(second.roots?.map(root => root.coverage)).toEqual(['indexed', 'unavailable'])

    const retained = await readParseCacheAt(fs, paths.cache)
    expect(new Set(retained.keys())).toEqual(new Set([keyA, keyB]))
    expect(retained.get(keyB)).toEqual(cachedB)
    expect(retained.get(keyA)?.contentHash).not.toBe(initial.get(keyA)?.contentHash)

    // Once the root is readable again, its preserved entry is a cache hit without re-parsing.
    const third = await indexWorkspace(input)
    expect(third.partial).toBe(false)
    expect(third.filesIndexed).toBe(2)
    expect(third.filesReused).toBe(2)
  })

  it('rewrites the parse cache only when cached extractions or metadata changed', async () => {
    const root = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const store = await storeDir()
    const roots = workspaceRoots([root])
    const graphId = workspaceGraphId(roots.map(root => root.rootId))
    let cacheWrites = 0
    const countingFs: ParseCacheFileSystem = {
      resolve: (path, opts) => fs.resolve(path, opts),
      stat: target => fs.stat(target),
      readText: target => fs.readText(target),
      writeText: (target, content) => {
        cacheWrites += 1
        return fs.writeText(target, content)
      },
    }
    const input = { graphId, storeDir: store, roots, config: WALK, fs: countingFs, indexedAt: 1_700_000_000_000 }

    const first = await indexWorkspace(input)
    expect(first.filesReused).toBe(0)
    expect(cacheWrites).toBe(1)

    const second = await indexWorkspace({ ...input, indexedAt: 1_700_000_001_000 })
    expect(second.filesReused).toBe(1)
    // Every extraction came back from the cache with unchanged metadata, so the whole-file JSON
    // cache is not rewritten again.
    expect(cacheWrites).toBe(1)

    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(root, 'src/a.ts'), 'export function a() { return 222222 }\n')
    const third = await indexWorkspace({ ...input, indexedAt: 1_700_000_002_000 })
    expect(third.filesReused).toBe(0)
    expect(cacheWrites).toBe(2)
  })

  it('records workspace failures in the store layout, not in a source root', async () => {
    const rootA = await writeProject({ 'a.ts': 'export function a() { return 1 }\n' })
    const store = await storeDir()
    const graphId = workspaceGraphId([rootId(rootA)])
    await writeWorkspaceFailure(store, graphId, 'tool', new Error('boom'))
    const paths = workspaceGraphPaths(store, graphId)
    const failure = JSON.parse(await (await import('node:fs/promises')).readFile(paths.failure, 'utf8')) as { message: string; source: string }
    expect(failure).toMatchObject({ message: 'boom', source: 'tool' })
    expect(existsSync(join(rootA, '.codegraph'))).toBe(false)
  })
})
