import { mkdir, mkdtemp, readFile as readTextFile, stat, writeFile as writeTextFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { rootId, rootLabels, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import { readParseCacheAt, writeParseCacheAt } from '../src/cache.ts'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import type { WalkConfig } from '../src/walk.ts'
import { writeProject } from './fixture.ts'
import { indexWorkspace, probeWorkspaceRoot, writeWorkspaceFailure } from '../src/workspace-index.ts'
import type { RootProbe, WorkspaceIndexInput, WorkspaceIndexRoot } from '../src/workspace-index.ts'
import type { IndexStatusFile } from '../../service/src/status.ts'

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
    const { report } = await run([rootA, missing])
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

  it('publishes real engine, phase and bounded issue diagnostics for a successful build', async () => {
    const files: Record<string, string> = { 'src/ok.ts': 'export const a=1\n' }
    for (let i = 0; i < 25; i += 1) files['oversized/f' + String(i) + '.ts'] = 'export function tooLarge() { return 1 }\n'
    const root = await writeProject(files)
    const config: WalkConfig = { ...WALK, maxFileBytes: 24, engine: 'js' }
    const started = Date.now()
    const first = await run([root], { config })
    const finished = Date.now()
    const readStatus = async (): Promise<IndexStatusFile> => JSON.parse(await (await import('node:fs/promises')).readFile(first.paths.status, 'utf8')) as IndexStatusFile
    const status = await readStatus()
    expect(status.engine).toMatchObject({ requested: 'js', actual: 'js', nativeFiles: 0 })
    expect(status.engineDiagnostics).toEqual({
      nativeFiles: 0, declinedFiles: 0, fallbackFiles: 1, fallbackReasons: [{ reason: 'disabled', count: 1 }],
    })
    expect(status.fileIssues?.total).toBe(25)
    expect(status.fileIssues?.truncated).toBe(true)
    expect(status.fileIssues?.items).toHaveLength(20)
    expect(status.fileIssues?.items).toContainEqual({ rootId: rootId(root), path: 'oversized/f0.ts', reason: 'too_large', skipped: true })
    for (const issue of status.fileIssues?.items ?? []) {
      expect(issue).toEqual({ rootId: rootId(root), path: expect.any(String), reason: 'too_large', skipped: true })
      expect(issue.path.length).toBeLessThanOrEqual(200)
      expect(issue.reason.length).toBeLessThanOrEqual(64)
    }
    // The run's detail strings (with thresholds) are not copied into the bounded status summary.
    expect(JSON.stringify(status.fileIssues)).not.toContain('maxFileBytes')
    expect(status.lastBuild).toMatchObject({
      files: status.filesIndexed, nodes: status.nodeCount, reusedFiles: 0, nativeFiles: 0, declinedFiles: 0,
    })
    const build = status.lastBuild!
    expect(Number.isInteger(build.durationMs)).toBe(true)
    expect(build.finishedAt).toBeGreaterThanOrEqual(started)
    expect(build.finishedAt).toBeLessThanOrEqual(finished)
    for (const value of Object.values(build.stages)) {
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
    }
    expect(build.durationMs).toBeGreaterThanOrEqual(0)
    expect(build.durationMs).toBeGreaterThanOrEqual(Object.values(build.stages).reduce((sum: number, value: number) => sum + value, 0) - 2)
    expect(build.files).toBeGreaterThan(0)

    // A reused second build still measures its own finish and reports the real reuse count.
    const second = await indexWorkspace({ graphId: first.graphId, storeDir: first.store, roots: first.roots, config, fs })
    expect(second.filesReused).toBe(1)
    const again = await readStatus()
    expect(again.lastBuild).toMatchObject({ files: again.filesIndexed, nodes: again.nodeCount, reusedFiles: 1, nativeFiles: 0, declinedFiles: 0 })
    expect(again.lastBuild?.finishedAt).toBeGreaterThanOrEqual(build.finishedAt)
  })

  it('derives status diagnostics from the actual engine mix, including auto-mode fallback accounting', async () => {
    const root = await writeProject({
      'src/ok.ts': 'export function ok() { return 1 }\n',
      'src/broken.ts': 'export function broken( {\n',
    })
    const { report, paths } = await run([root], { config: { ...WALK, engine: 'auto' } })
    const status = JSON.parse(await (await import('node:fs/promises')).readFile(paths.status, 'utf8')) as IndexStatusFile
    const engine = status.engine!
    const reasons = Object.entries(engine.fallback).filter(([, count]) => count > 0).map(([reason, count]) => ({ reason, count }))
    expect(status.engineDiagnostics).toEqual({
      nativeFiles: engine.nativeFiles,
      declinedFiles: engine.fallback.declined,
      fallbackFiles: reasons.reduce((sum, entry) => sum + entry.count, 0),
      fallbackReasons: reasons,
    })
    expect(status.fileIssues?.total).toBe(1)
    expect(status.fileIssues?.truncated).toBe(false)
    expect(status.fileIssues?.items[0]).toMatchObject({ rootId: rootId(root), path: 'src/broken.ts', reason: 'parse_error', skipped: false })
    // The auto-mode totals are the walk's real counts, not independently guessed numbers.
    expect(status.lastBuild).toMatchObject({ files: report.filesIndexed, nodes: status.nodeCount, nativeFiles: engine.nativeFiles, declinedFiles: engine.fallback.declined })
  })

  it('classifies real workspace root paths as available, missing or unreadable', async () => {
    const base = await storeDir()
    const directory = join(base, 'project')
    const plainFile = join(base, 'plain-file')
    await mkdir(directory)
    await writeTextFile(plainFile, 'not a directory')
    await expect(probeWorkspaceRoot(directory)).resolves.toBe('available')
    await expect(probeWorkspaceRoot(plainFile)).resolves.toBe('missing')
    await expect(probeWorkspaceRoot(join(plainFile, 'child'))).resolves.toBe('missing')
    await expect(probeWorkspaceRoot(join(base, 'absent'))).resolves.toBe('missing')
    await expect(probeWorkspaceRoot(directory + String.fromCharCode(0) + 'invalid')).resolves.toBe('unreadable')
  })

  it('records non-Error failure reasons and keeps failure recording best-effort', async () => {
    const store = await storeDir()
    await writeWorkspaceFailure(store, 'g-string-reason', 'watch', 'filesystem unavailable')
    const paths = workspaceGraphPaths(store, 'g-string-reason')
    const failure = JSON.parse(await readTextFile(paths.failure, 'utf8')) as { message: string; source: string }
    expect(failure).toMatchObject({ message: 'filesystem unavailable', source: 'watch' })
    const blockedStore = await storeDir()
    const blockedPaths = workspaceGraphPaths(blockedStore, 'g-blocked')
    await writeTextFile(blockedPaths.directory, 'occupied')
    await expect(writeWorkspaceFailure(blockedStore, 'g-blocked', 'auto', new Error('ignored'))).resolves.toBeUndefined()
    await expect(readTextFile(blockedPaths.directory, 'utf8')).resolves.toBe('occupied')
  })

  it('removes the previous failure record as soon as the new status is published, before the optional cache write', async () => {
    const root = await writeProject({ 'src/app.ts': 'export function app() { return 1 }\n' })
    const store = await storeDir()
    const roots = workspaceRoots([root])
    const graphId = workspaceGraphId(roots.map(entry => entry.rootId))
    const paths = workspaceGraphPaths(store, graphId)
    await writeWorkspaceFailure(store, graphId, 'auto', new Error('previous build failed'))
    expect(existsSync(paths.failure)).toBe(true)
    let statusPresentAtCacheWrite: boolean | undefined
    let failurePresentAtCacheWrite: boolean | undefined
    const cacheFs: ParseCacheFileSystem = {
      resolve: (path, options) => fs.resolve(path, options),
      stat: target => fs.stat(target),
      readText: target => fs.readText(target),
      writeText: async () => {
        statusPresentAtCacheWrite = existsSync(paths.status)
        failurePresentAtCacheWrite = existsSync(paths.failure)
        throw new Error('parse cache storage unavailable')
      },
    }
    const indexedAt = 1_700_000_000_000
    const report = await indexWorkspace({ graphId, storeDir: store, roots, config: { ...WALK, engine: 'js' }, fs: cacheFs, indexedAt })
    expect(report.partial).toBe(false)
    expect(statusPresentAtCacheWrite).toBe(true)
    expect(failurePresentAtCacheWrite).toBe(false)
    expect(existsSync(paths.status)).toBe(true)
    expect(existsSync(paths.failure)).toBe(false)
    const status = JSON.parse(await readTextFile(paths.status, 'utf8')) as IndexStatusFile
    expect(status).toMatchObject({ indexedAt, filesIndexed: 1 })
    expect(status.nodeCount).toBeGreaterThan(0)
    expect(status.edgeCount).toBeGreaterThan(0)
  })

  it('indexes CJK roots, directories, file names and symbols into a valid status', async () => {
    const base = await storeDir()
    const root = join(base, '中文工作区')
    await mkdir(join(root, '源码'), { recursive: true })
    await writeTextFile(join(root, '源码', '模块.ts'), 'export function 中文函数() { return 1 }\n')
    const { report, paths } = await run([root], { config: { ...WALK, engine: 'js' } })
    expect(report.partial).toBe(false)
    expect(report.filesIndexed).toBe(1)
    const status = JSON.parse(await readTextFile(paths.status, 'utf8')) as IndexStatusFile
    expect(status).toMatchObject({ indexedAt: 1_700_000_000_000, filesIndexed: 1, filesMinified: 0 })
    const files = queryDatabase<{ path: string }>(paths.database, 'SELECT path FROM files')
    expect(files.map(file => file.path)).toEqual(['源码/模块.ts'])
    const nodes = queryDatabase<{ name: string }>(paths.database, "SELECT name FROM nodes WHERE kind = 'function'")
    expect(nodes.map(node => node.name)).toContain('中文函数')
    expect(existsSync(paths.failure)).toBe(false)
  })

  it('commits SQL and Spring facts when a live signal is never aborted', async () => {
    const root = await writeProject({
      'src/app.ts': 'export function app() { return 1 }\n',
      'src/main/resources/mapper/UserMapper.xml': [
        '<mapper namespace="com.acme.mapper.UserMapper">',
        '  <resultMap id="UserMap" type="com.acme.entity.User">',
        '    <id column="id" property="id"/>',
        '  </resultMap>',
        '  <select id="findUser" resultMap="UserMap">SELECT id FROM t_user WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
      'src/main/java/com/acme/mapper/UserMapper.java': [
        'package com.acme.mapper;',
        'public interface UserMapper {',
        '  int findUser(long id);',
        '}',
      ].join('\n'),
      'src/main/resources/application.yml': ['app:', '  name: example', ''].join('\n'),
    })
    const controller = new AbortController()
    const { report, paths } = await run([root], { signal: controller.signal, config: { ...WALK, engine: 'js' } })
    expect(controller.signal.aborted).toBe(false)
    expect(report.partial).toBe(false)
    expect(report.engine).toMatchObject({ requested: 'js', actual: 'js' })
    const tables = queryDatabase<{ id: string }>(paths.database, "SELECT id FROM nodes WHERE id = 'table:default:t_user'")
    expect(tables).toHaveLength(1)
    const configKeys = queryDatabase<{ kind: string }>(paths.database, "SELECT kind FROM nodes WHERE kind = 'config_key'")
    expect(configKeys.length).toBeGreaterThan(0)
    const calls = queryDatabase<{ source: string; target: string }>(paths.database, "SELECT source, target FROM edges WHERE kind = 'calls' AND provenance = 'mybatis'")
    expect(calls.length).toBeGreaterThan(0)
    for (const edge of calls) {
      expect(edge.source.startsWith(`${rootId(root)}:src/main/java/`)).toBe(true)
      expect(edge.target).toMatch(new RegExp(`^${rootId(root)}:statement:`))
    }
  })

  it('publishes an indexed empty graph with engine actual none and zero diagnostics', async () => {
    const root = await writeProject({})
    const { report, paths } = await run([root])
    expect(report.partial).toBe(false)
    expect(report.filesIndexed).toBe(0)
    expect(report.filesSkipped).toBe(0)
    expect(report.filesMinified).toBe(0)
    expect(report.filesReused).toBe(0)
    expect(report.nodeCount).toBe(0)
    expect(report.edgeCount).toBe(0)
    expect(report.unresolvedCount).toBe(0)
    expect(report.unresolvedLikelyInternalCount).toBe(0)
    expect(report.languages).toEqual([])
    expect(report.engine).toEqual({
      requested: 'auto', actual: 'none', nativeFiles: 0,
      fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
    expect(report.roots).toMatchObject([{ rootId: rootId(root), coverage: 'indexed', filesIndexed: 0 }])
    const status = JSON.parse(await readTextFile(paths.status, 'utf8')) as IndexStatusFile
    expect(status).toMatchObject({
      filesIndexed: 0, filesMinified: 0, nodeCount: 0, edgeCount: 0, unresolvedCount: 0, unresolvedLikelyInternalCount: 0, languages: [],
    })
    expect(status.engine).toEqual(report.engine)
    expect(status.engineDiagnostics).toEqual({ nativeFiles: 0, declinedFiles: 0, fallbackFiles: 0, fallbackReasons: [] })
    expect(status.fileIssues).toEqual({ items: [], total: 0, truncated: false })
    expect(status.scope).toMatchObject({ partial: false, roots: [{ rootId: rootId(root), coverage: 'indexed', filesIndexed: 0 }] })
    expect(status.lastBuild).toMatchObject({ files: 0, nodes: 0, reusedFiles: 0, nativeFiles: 0, declinedFiles: 0 })
    expect(queryDatabase<{ count: number }>(paths.database, 'SELECT COUNT(*) AS count FROM files')).toEqual([{ count: 0 }])
    expect(queryDatabase<{ count: number }>(paths.database, 'SELECT COUNT(*) AS count FROM nodes')).toEqual([{ count: 0 }])
  })

  it('skips reading and writing the parse cache when reuseParsedCache is disabled', async () => {
    const root = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const { report, paths } = await run([root], { config: { ...WALK, reuseParsedCache: false } })
    expect(report.filesIndexed).toBe(1)
    expect(report.filesReused).toBe(0)
    expect(existsSync(paths.cache)).toBe(false)
    const status = JSON.parse(await readTextFile(paths.status, 'utf8')) as IndexStatusFile
    expect(status.filesIndexed).toBe(1)
    expect(status.nodeCount).toBeGreaterThan(0)
  })

  it('reports mixed-language counts, minified diagnostics and unresolved attribution', async () => {
    const longPath = 'src/' + 'nested/'.repeat(28) + 'bundle.min.js'
    const root = await writeProject({
      'src/two.ts': "import { missing } from './missing'\nimport ext from 'missing-external-package'\nexport function first() { missing(); ext(); undeclaredHelper() }\n",
      'src/three.ts': 'export function second() { return 2 }\n',
      'src/four.js': 'export function fourth() { return 4 }\n',
      'src/five.py': 'def fifth():\n    return 5\n',
      [longPath]: 'export const bundled = 1\n',
    })
    const { report, paths } = await run([root], { config: { ...WALK, engine: 'js' } })
    const expectedLanguages = [
      { language: 'typescript', fileCount: 2 },
      { language: 'javascript', fileCount: 1 },
      { language: 'python', fileCount: 1 },
    ]
    expect(report.filesIndexed).toBe(4)
    expect(report.filesSkipped).toBe(0)
    expect(report.filesMinified).toBe(1)
    expect(report.languages).toEqual(expectedLanguages)
    expect(report.unresolvedLikelyInternalCount).toBeGreaterThan(0)
    expect(report.unresolvedLikelyInternalCount).toBeLessThan(report.unresolvedCount)
    const status = JSON.parse(await readTextFile(paths.status, 'utf8')) as IndexStatusFile
    expect(status.languages).toEqual(expectedLanguages)
    expect(status.filesMinified).toBe(1)
    expect(status.unresolvedCount).toBe(report.unresolvedCount)
    expect(status.unresolvedLikelyInternalCount).toBe(report.unresolvedLikelyInternalCount)
    expect(status.fileIssues).toEqual({
      items: [{ rootId: rootId(root), path: longPath.slice(0, 199) + '…', reason: 'minified', skipped: true }],
      total: 1, truncated: false,
    })
    expect(status.fileIssues?.items[0]?.path).toHaveLength(200)
  })

  it('retains unavailable-root cache entries while dropping unscoped and stale entries', async () => {
    const sourceRoot = await writeProject({ 'src/seed.ts': 'export function seed() { return 1 }\n' })
    const sourceRun = await run([sourceRoot])
    const sourceCache = await readParseCacheAt(fs, sourceRun.paths.cache)
    expect(sourceCache.size).toBe(1)
    const seedEntry = [...sourceCache.values()][0]!
    const root = await writeProject({ 'src/live.ts': 'export function live() { return 2 }\n' })
    const missing = join(root, 'gone')
    const roots = workspaceRoots([root, missing])
    const graphId = workspaceGraphId(roots.map(entry => entry.rootId))
    const store = await storeDir()
    const paths = workspaceGraphPaths(store, graphId)
    await mkdir(join(store, graphId, 'cache'), { recursive: true })
    const seeded = new Map([
      ['unscoped-cache-entry', seedEntry],
      [`${roots[1]!.rootId}\u0000src/old.ts`, seedEntry],
      [`${roots[0]!.rootId}\u0000src/deleted.ts`, seedEntry],
    ])
    await expect(writeParseCacheAt(fs, paths.cache, seeded)).resolves.toBe(true)
    const report = await indexWorkspace({
      graphId, storeDir: store, roots, config: WALK, fs, indexedAt: 1_700_000_000_000,
    })
    expect(report.partial).toBe(true)
    expect(report.filesIndexed).toBe(1)
    expect(report.filesReused).toBe(0)
    expect(report.roots).toMatchObject([
      { rootId: roots[0]!.rootId, coverage: 'indexed', filesIndexed: 1 },
      { rootId: roots[1]!.rootId, coverage: 'unavailable', unavailableReason: 'missing' },
    ])
    const rewritten = await readParseCacheAt(fs, paths.cache)
    expect([...rewritten.keys()].sort()).toEqual([
      `${roots[0]!.rootId}\u0000src/live.ts`,
      `${roots[1]!.rootId}\u0000src/old.ts`,
    ].sort())
  })

  it('propagates cancellation during a walk instead of publishing a partial graph', async () => {
    const root = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const roots = workspaceRoots([root])
    const graphId = workspaceGraphId(roots.map(entry => entry.rootId))
    const store = await storeDir()
    const paths = workspaceGraphPaths(store, graphId)
    const controller = new AbortController()
    const probe: RootProbe = async () => { controller.abort(); return 'available' }
    await expect(indexWorkspace({
      graphId, storeDir: store, roots, config: WALK, fs, indexedAt: 1_700_000_000_000,
      signal: controller.signal, probeRoot: probe,
    })).rejects.toThrow()
    expect(controller.signal.aborted).toBe(true)
    expect(existsSync(paths.database)).toBe(false)
  })

  it('treats discovery failure on a non-directory root as missing after a positive probe', async () => {
    const parent = await writeProject({})
    const notDirectory = join(parent, 'plain-file')
    await writeTextFile(notDirectory, 'not a directory')
    const { report } = await run([notDirectory], { probeRoot: async () => 'available' })
    expect(report.partial).toBe(true)
    expect(report.filesIndexed).toBe(0)
    expect(report.roots).toMatchObject([{
      rootId: rootId(notDirectory), coverage: 'unavailable', unavailableReason: 'missing',
    }])
  })

})
