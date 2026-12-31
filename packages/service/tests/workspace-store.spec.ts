/** Regression coverage for the workspace graph store (SPEC-2 §5.2): trusted manifests, TTL/LRU GC and store-only access. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promises as nodeFs } from 'node:fs'
import { normalizeRootPath, rootId, workspaceGraphId } from '../src/workspace.ts'
import {
  WORKSPACE_MANIFEST_FORMAT,
  gcWorkspaceGraphs,
  isTrustedWorkspaceManifest,
  readManifest,
  touchLastUsed,
  writeManifestAtomic,
  type WorkspaceManifest,
  type WorkspaceStoreFs,
} from '../src/workspace-store.ts'

const dirs: string[] = []
function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), 'codegraph-store-')); dirs.push(dir); return dir }
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true }) })

function manifestFor(paths: readonly string[], times: { createdAt?: number; lastBuiltAt?: number; lastUsedAt?: number } = {}): WorkspaceManifest {
  const sorted = [...new Set(paths.map(path => normalizeRootPath(path)))].sort()
  const roots = sorted.map((path, index) => ({ rootId: rootId(path), label: `r${String(index + 1)}`, path }))
  return {
    format: WORKSPACE_MANIFEST_FORMAT,
    graphId: workspaceGraphId(roots.map(root => root.rootId)),
    roots,
    createdAt: times.createdAt ?? 100,
    lastBuiltAt: times.lastBuiltAt ?? 100,
    lastUsedAt: times.lastUsedAt ?? 100,
  }
}

async function seed(base: string, manifest: WorkspaceManifest, options: { corrupt?: boolean } = {}): Promise<string> {
  const dir = join(base, manifest.graphId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'codegraph.db'), 'not touched by GC tests')
  writeFileSync(join(dir, 'manifest.json'), options.corrupt === true ? '{bad' : JSON.stringify(manifest))
  return dir
}

const nodeAdapter: WorkspaceStoreFs = {
  async readdir(path) { return (await nodeFs.readdir(path, { withFileTypes: true })).map(entry => ({ name: entry.name, isDirectory: entry.isDirectory() })) },
  readFile: path => nodeFs.readFile(path, 'utf8'),
  writeFile: (path, data) => nodeFs.writeFile(path, data, 'utf8'),
  async mkdir(path) { await nodeFs.mkdir(path, { recursive: true }) },
  rename: (from, to) => nodeFs.rename(from, to),
  async rm(path) { await nodeFs.rm(path, { recursive: true, force: true }) },
}

describe('workspace graph store', () => {
  it('validates manifests and rejects wrong format, graph id, duplicate roots or missing fields', () => {
    const good = manifestFor(['/work/a', '/work/b'])
    expect(isTrustedWorkspaceManifest(good)).toBe(true)
    expect(isTrustedWorkspaceManifest(good, good.graphId)).toBe(true)
    expect(isTrustedWorkspaceManifest({ ...good, format: 4 })).toBe(false)
    expect(isTrustedWorkspaceManifest(good, manifestFor(['/work/c']).graphId)).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [good.roots[0], good.roots[0]] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, lastUsedAt: undefined })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, graphId: 'g-nope' })).toBe(false)
  })

  it('rejects malformed root entries, duplicate identities and mismatched path hashes', () => {
    const good = manifestFor(['/work/a', '/work/b'])
    const root = good.roots[0]!
    expect(isTrustedWorkspaceManifest({ ...good, roots: [] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [null] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [{ ...root, rootId: 5 }] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [{ ...root, label: 5 }] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [{ ...root, label: '   ' }] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [{ ...root, path: 5 }] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [{ ...root, path: '' }] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [{ ...root, rootId: rootId('/work/other') }] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [root, { ...root, rootId: rootId('/work/other') }] })).toBe(false)
    expect(isTrustedWorkspaceManifest({ ...good, roots: [root, { ...good.roots[1]!, label: root.label }] })).toBe(false)
  })

  it('writes and reads manifests atomically and refuses untrusted identities', async () => {
    const base = tempDir()
    const manifest = manifestFor(['/work/a', '/work/b'])
    const graphDir = join(base, manifest.graphId)
    await writeManifestAtomic(graphDir, manifest, nodeAdapter)
    expect(await readManifest(graphDir, nodeAdapter)).toEqual(manifest)
    expect(await readManifest(join(base, 'g-missing'), nodeAdapter)).toBeUndefined()
    await expect(writeManifestAtomic(graphDir, { ...manifest, graphId: manifestFor(['/work/z']).graphId }, nodeAdapter)).rejects.toThrow(/untrusted workspace manifest/)
    writeFileSync(join(graphDir, 'manifest.json'), '{"format":5}')
    expect(await readManifest(graphDir, nodeAdapter)).toBeUndefined()
  })

  it('touchLastUsed moves forward only and leaves missing or foreign graph ids alone', async () => {
    const base = tempDir()
    const manifest = manifestFor(['/work/a', '/work/b'], { lastUsedAt: 1000 })
    const dir = await seed(base, manifest)
    expect(await touchLastUsed(base, manifest.graphId, 500, nodeAdapter)).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).lastUsedAt).toBe(1000)
    expect(await touchLastUsed(base, manifest.graphId, 5000, nodeAdapter)).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).lastUsedAt).toBe(5000)
    expect(await touchLastUsed(base, 'not-a-graph', 9999, nodeAdapter)).toBe(false)
    expect(await touchLastUsed(base, 'g-00000000000000000000000000000000', 9999, nodeAdapter)).toBe(false)
  })

  it('deletes expired unprotected trusted graphs and keeps protected, fresh, corrupt and foreign entries', async () => {
    const base = tempDir()
    const now = 10_000
    const ttl = 1_000
    const expired = manifestFor(['/work/expired/a', '/work/expired/b'], { lastUsedAt: 100 })
    const protectedGraph = manifestFor(['/work/protected/a', '/work/protected/b'], { lastUsedAt: 100 })
    const fresh = manifestFor(['/work/fresh/a', '/work/fresh/b'], { lastUsedAt: 9_500 })
    const corrupt = manifestFor(['/work/corrupt/a', '/work/corrupt/b'], { lastUsedAt: 100 })
    const expiredDir = await seed(base, expired)
    const protectedDir = await seed(base, protectedGraph)
    const freshDir = await seed(base, fresh)
    const corruptDir = await seed(base, corrupt, { corrupt: true })
    mkdirSync(join(base, 'not-a-graph'), { recursive: true })
    mkdirSync(join(base, '.codegraph'), { recursive: true })
    writeFileSync(join(base, '.codegraph', 'codegraph.db'), 'v4')
    const result = await gcWorkspaceGraphs({ base, protectedGraphIds: [protectedGraph.graphId], now, ttlMs: ttl, maxGraphs: 8, fs: nodeAdapter, log: () => undefined })
    expect(result.deleted).toEqual([expired.graphId])
    expect(result.failed).toEqual([])
    expect(existsSync(expiredDir)).toBe(false)
    expect(existsSync(protectedDir)).toBe(true)
    expect(existsSync(freshDir)).toBe(true)
    expect(existsSync(corruptDir)).toBe(true)
    expect(existsSync(join(base, '.codegraph', 'codegraph.db'))).toBe(true)
    expect(readFileSync(join(protectedDir, 'codegraph.db'), 'utf8')).toBe('not touched by GC tests')
  })

  it('evicts least-recently-used unprotected graphs down to maxGraphs', async () => {
    const base = tempDir()
    const now = 10_000
    const graphs = [1, 2, 3, 4].map(index => manifestFor([`/work/lru${String(index)}/a`, `/work/lru${String(index)}/b`], { lastUsedAt: index * 100 }))
    for (const graph of graphs) await seed(base, graph)
    const result = await gcWorkspaceGraphs({ base, protectedGraphIds: [], now, ttlMs: 1_000_000, maxGraphs: 2, fs: nodeAdapter, log: () => undefined })
    expect([...result.deleted].sort()).toEqual([graphs[0]!.graphId, graphs[1]!.graphId].sort())
    expect([...result.retained].sort()).toEqual([graphs[2]!.graphId, graphs[3]!.graphId].sort())
    for (const graph of graphs) expect(existsSync(join(base, graph.graphId))).toBe(graph === graphs[2] || graph === graphs[3])
  })

  it('continues GC when isolating one graph fails and reports the failure', async () => {
    const base = tempDir()
    const failing = manifestFor(['/work/fail/a', '/work/fail/b'], { lastUsedAt: 100 })
    const expired = manifestFor(['/work/ok/a', '/work/ok/b'], { lastUsedAt: 100 })
    const failingDir = await seed(base, failing)
    const expiredDir = await seed(base, expired)
    const logs: string[] = []
    const fs: WorkspaceStoreFs = {
      ...nodeAdapter,
      async rename(from, to) { if (from === failingDir) throw new Error('locked'); return nodeAdapter.rename(from, to) },
    }
    const result = await gcWorkspaceGraphs({ base, protectedGraphIds: [], now: 10_000, ttlMs: 1_000, maxGraphs: 8, fs, log: message => logs.push(message) })
    expect(result.deleted).toEqual([expired.graphId])
    expect(result.failed).toEqual([{ graphId: failing.graphId, error: 'locked' }])
    expect(result.retained).toContain(failing.graphId)
    expect(existsSync(failingDir)).toBe(true)
    expect(existsSync(expiredDir)).toBe(false)
    expect(logs.join('\n')).toContain(failing.graphId)
  })

  it('recovers after a rejected GC run and reports non-ENOENT listing failures', async () => {
    const base = tempDir()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const nonEnoentFs: WorkspaceStoreFs = {
        ...nodeAdapter,
        async readdir() { throw 'plain failure' },
      }
      const listed = await gcWorkspaceGraphs({ base, protectedGraphIds: [], ttlMs: 1_000, maxGraphs: 8, fs: nonEnoentFs })
      expect(listed).toEqual({ deleted: [], retained: [], failed: [] })
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('plain failure'))
      const missingBase = await gcWorkspaceGraphs({ base: join(base, 'missing'), protectedGraphIds: [], ttlMs: 1_000, maxGraphs: 8, log: () => undefined })
      expect(missingBase).toEqual({ deleted: [], retained: [], failed: [] })
      const throwingLog = (): never => { throw new Error('log exploded') }
      await expect(gcWorkspaceGraphs({ base, protectedGraphIds: [], ttlMs: 1_000, maxGraphs: 8, fs: nonEnoentFs, log: throwingLog })).rejects.toThrow('log exploded')
      const recovered = await gcWorkspaceGraphs({ base: join(base, 'missing'), protectedGraphIds: [], ttlMs: 1_000, maxGraphs: 8, log: () => undefined })
      expect(recovered).toEqual({ deleted: [], retained: [], failed: [] })
    } finally {
      spy.mockRestore()
    }
  })

  it('reports a delete failure after isolation and retains the graph', async () => {
    const base = tempDir()
    const expired = manifestFor(['/work/delete-fail/a'], { lastUsedAt: 100 })
    await seed(base, expired)
    const logs: string[] = []
    const fs: WorkspaceStoreFs = {
      ...nodeAdapter,
      async rm(path) { if (path.includes(expired.graphId)) throw new Error('delete denied'); return nodeAdapter.rm(path) },
    }
    const result = await gcWorkspaceGraphs({ base, protectedGraphIds: [], now: 10_000, ttlMs: 1_000, maxGraphs: 8, fs, log: message => logs.push(message) })
    expect(result).toEqual({ deleted: [], retained: [expired.graphId], failed: [{ graphId: expired.graphId, error: 'delete denied' }] })
    expect(logs.join('\n')).toContain('could not delete isolated workspace graph')
  })

  it('breaks LRU ties by graph id', async () => {
    const base = tempDir()
    const first = manifestFor(['/work/tie-a/a'], { lastUsedAt: 500 })
    const second = manifestFor(['/work/tie-b/b'], { lastUsedAt: 500 })
    await seed(base, first)
    await seed(base, second)
    const ids = [first.graphId, second.graphId].sort()
    const result = await gcWorkspaceGraphs({ base, protectedGraphIds: [], now: 10_000, ttlMs: 1_000_000, maxGraphs: 1, fs: nodeAdapter, log: () => undefined })
    expect(result.deleted).toEqual([ids[0]])
    expect(result.retained).toEqual([ids[1]])
  })

  it('retains the oldest fresh graph when its LRU removal fails', async () => {
    const base = tempDir()
    const oldest = manifestFor(['/work/lru-fail-a/a'], { lastUsedAt: 400 })
    const newer = manifestFor(['/work/lru-fail-b/b'], { lastUsedAt: 500 })
    await seed(base, oldest)
    await seed(base, newer)
    const logs: string[] = []
    const fs: WorkspaceStoreFs = {
      ...nodeAdapter,
      async rm(path) { if (path.includes(oldest.graphId)) throw new Error('cannot delete'); return nodeAdapter.rm(path) },
    }
    const result = await gcWorkspaceGraphs({ base, protectedGraphIds: [], now: 10_000, ttlMs: 1_000_000, maxGraphs: 1, fs, log: message => logs.push(message) })
    expect(result.deleted).toEqual([])
    expect([...result.retained].sort()).toEqual([oldest.graphId, newer.graphId].sort())
    expect(result.failed).toEqual([{ graphId: oldest.graphId, error: 'cannot delete' }])
  })
})


describe('workspace graph store lifecycle edges', () => {
  it('cleans staged temporary files and keeps the published manifest intact when atomic writes fail', async () => {
    const manifest = manifestFor(['/work/atomic/a', '/work/atomic/b'], { lastUsedAt: 1000 })
    for (const stage of ['write', 'rename'] as const) {
      const base = tempDir()
      const graphDir = join(base, manifest.graphId)
      mkdirSync(graphDir, { recursive: true })
      const fs: WorkspaceStoreFs = {
        ...nodeAdapter,
        writeFile: stage === 'write'
          ? async () => { throw new Error('disk full') }
          : nodeAdapter.writeFile,
        rename: stage === 'rename'
          ? async () => { throw new Error('rename denied') }
          : nodeAdapter.rename,
      }
      await expect(writeManifestAtomic(graphDir, manifest, fs), stage).rejects.toThrow(stage === 'write' ? 'disk full' : 'rename denied')
      expect(await nodeFs.readdir(graphDir), stage).toEqual([])
      expect(existsSync(join(graphDir, 'manifest.json')), stage).toBe(false)
    }
    const base = tempDir()
    const dir = await seed(base, manifest)
    const failingFs: WorkspaceStoreFs = {
      ...nodeAdapter,
      rename: async () => { throw new Error('publish interrupted') },
    }
    await expect(touchLastUsed(base, manifest.graphId, 5000, failingFs)).rejects.toThrow('publish interrupted')
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).lastUsedAt).toBe(1000)
    expect(await nodeFs.readdir(dir)).toEqual(['codegraph.db', 'manifest.json'])
  })

  it('does not rewrite a manifest for an older timestamp and reports untrusted writes without touching disk', async () => {
    const base = tempDir()
    const manifest = manifestFor(['/work/touch/a'], { lastUsedAt: 5000 })
    const dir = await seed(base, manifest)
    const writeFile = vi.fn(nodeAdapter.writeFile)
    const rename = vi.fn(nodeAdapter.rename)
    const fs: WorkspaceStoreFs = { ...nodeAdapter, writeFile, rename }
    expect(await touchLastUsed(base, manifest.graphId, 5000, fs)).toBe(true)
    expect(await touchLastUsed(base, manifest.graphId, 4000, fs)).toBe(true)
    expect(writeFile).not.toHaveBeenCalled()
    expect(rename).not.toHaveBeenCalled()
    expect(await touchLastUsed(base, manifest.graphId, 6000, fs)).toBe(true)
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(rename).toHaveBeenCalledTimes(1)
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).lastUsedAt).toBe(6000)
    const mkdir = vi.fn(nodeAdapter.mkdir)
    await expect(writeManifestAtomic(dir, { ...manifest, graphId: manifestFor(['/work/other/x']).graphId }, { ...fs, mkdir }))
      .rejects.toThrow(/untrusted workspace manifest/)
    expect(mkdir).not.toHaveBeenCalled()
  })

  it('serializes overlapping GC sweeps so a second sweep starts only after the first settles', async () => {
    const base = tempDir()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started: string[] = []
    let active = 0
    let maxActive = 0
    const fs: WorkspaceStoreFs = {
      ...nodeAdapter,
      async readdir(path) {
        active += 1
        maxActive = Math.max(maxActive, active)
        started.push(path)
        try {
          if (started.length === 1) await gate
          return await nodeAdapter.readdir(path)
        } finally { active -= 1 }
      },
    }
    const first = gcWorkspaceGraphs({ base, protectedGraphIds: [], ttlMs: 1000, maxGraphs: 8, fs, log: () => undefined })
    await vi.waitFor(() => { expect(started).toHaveLength(1) })
    const second = gcWorkspaceGraphs({ base, protectedGraphIds: [], ttlMs: 1000, maxGraphs: 8, fs, log: () => undefined })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(started).toHaveLength(1)
    release()
    const results = await Promise.all([first, second])
    expect(results).toEqual([{ deleted: [], retained: [], failed: [] }, { deleted: [], retained: [], failed: [] }])
    expect(started).toHaveLength(2)
    expect(maxActive).toBe(1)
  })

  it('keeps the exact TTL boundary and treats a negative maxGraphs as zero', async () => {
    const base = tempDir()
    const boundary = manifestFor(['/work/boundary/a'], { lastUsedAt: 9000 })
    const expired = manifestFor(['/work/expired-boundary/b'], { lastUsedAt: 8999 })
    const boundaryDir = await seed(base, boundary)
    const expiredDir = await seed(base, expired)
    const first = await gcWorkspaceGraphs({ base, protectedGraphIds: [], now: 10_000, ttlMs: 1000, maxGraphs: 8, fs: nodeAdapter, log: () => undefined })
    expect(first).toEqual({ deleted: [expired.graphId], retained: [boundary.graphId], failed: [] })
    expect(existsSync(boundaryDir)).toBe(true)
    expect(existsSync(expiredDir)).toBe(false)
    const second = await gcWorkspaceGraphs({ base, protectedGraphIds: [], now: 10_000, ttlMs: 1000, maxGraphs: -3, fs: nodeAdapter, log: () => undefined })
    expect(second).toEqual({ deleted: [boundary.graphId], retained: [], failed: [] })
    expect(existsSync(boundaryDir)).toBe(false)
  })
})
