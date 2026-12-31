/**
 * Schema-v5 workspace staleness fallback: changed discovers modified and missing files under each
 * real root, while status reports an honest lower bound when its stat budget truncates the sweep.
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeRootPath, rootId as workspaceRootId, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphNodeId, CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph, type WorkspaceNodeRow, type WorkspaceWriteInput } from '../../tree-sitter/src/schema-v5.ts'
import { GraphPool } from '../src/database.ts'
import { changed, changedAsync, status, workspaceFor } from '../src/queries.ts'
import { walkImpact } from '../src/traverse.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function makeNode(rootId: string, baseId: string, name: string, filePath: string, line: number): WorkspaceNodeRow {
  return {
    id: `${rootId}:${baseId}`,
    rootId,
    kind: 'function',
    name,
    qualifiedName: `${filePath}::${name}`,
    filePath,
    language: 'typescript',
    startLine: line,
    endLine: line,
    startColumn: 0,
    endColumn: 1,
    isExported: true,
    isAsync: false,
    isStatic: false,
    isAbstract: false,
    visibility: null,
    signature: null,
    docstring: null,
    typeParameters: [],
    decorators: [],
    updatedAt: 1,
    isTest: false,
  }
}

interface StalenessFixture {
  scope: CodegraphScope
  roots: [string, string]
  rootIds: [string, string]
  rootsByGraphOrder: { rootId: string; rootLabel: string }[]
}

const FILES = ['src/fresh.ts', 'src/stale.ts', 'src/missing.ts', 'src/consumer.ts'] as const

async function createFixture(): Promise<StalenessFixture> {
  const base = await mkdtemp(join(tmpdir(), 'cg-v5-staleness-'))
  dirs.push(base)
  const rootA = join(base, 'alpha')
  const rootB = join(base, 'beta')
  const modifiedAt: Record<string, number> = {}
  for (const root of [rootA, rootB]) {
    await mkdir(join(root, 'src'), { recursive: true })
    for (const path of ['src/fresh.ts', 'src/stale.ts', 'src/consumer.ts']) {
      const absolute = join(root, path)
      await writeFile(absolute, `export function ${path.slice(4, -3)}() {}\n`)
      const mtime = Math.round((await stat(absolute)).mtimeMs)
      modifiedAt[`${normalizeRootPath(root)}\u0000${path}`] = path === 'src/stale.ts' ? mtime - 60_000 : mtime + 60_000
    }
  }
  const normalizedA = normalizeRootPath(rootA)
  const normalizedB = normalizeRootPath(rootB)
  const rootIds: [string, string] = [workspaceRootId(normalizedA), workspaceRootId(normalizedB)]
  const storeDir = join(base, 'store')
  const graphId = workspaceGraphId(rootIds)
  const scope: CodegraphScope = { roots: [normalizedA, normalizedB], graphId, storeDir }
  const database = workspaceGraphPaths(storeDir, graphId).database
  const timestamp = (root: string, path: string): number => path === 'src/missing.ts' ? 1 : modifiedAt[`${normalizeRootPath(root)}\u0000${path}`]!
  const id = (rootId: string, baseId: string): string => `${rootId}:${baseId}`
  const files: Array<WorkspaceWriteInput['files'][number]> = []
  const nodes: WorkspaceNodeRow[] = []
  const edges: Array<WorkspaceWriteInput['edges'][number]> = []
  const entries: [string, string, string, string][] = [
    [rootIds[0], normalizedA, 'alpha', 'A'],
    [rootIds[1], normalizedB, 'beta', 'B'],
  ]
  for (const [rootId, root, _label, suffix] of entries) {
    for (const path of FILES) {
      files.push({ rootId, path, contentHash: `hash-${suffix}-${path}`, language: 'typescript', size: 10, modifiedAt: timestamp(root, path) })
    }
    nodes.push(
      makeNode(rootId, 'src/fresh.ts:1:0', `fresh${suffix}`, 'src/fresh.ts', 1),
      makeNode(rootId, 'src/stale.ts:1:0', `stale${suffix}`, 'src/stale.ts', 1),
      makeNode(rootId, 'src/missing.ts:1:0', `missing${suffix}`, 'src/missing.ts', 1),
      makeNode(rootId, 'src/consumer.ts:1:0', `caller${suffix}`, 'src/consumer.ts', 1),
    )
    edges.push(
      { source: id(rootId, 'src/consumer.ts:1:0'), target: id(rootId, 'src/stale.ts:1:0'), kind: 'calls', provenance: 'indexer', line: 2 },
      { source: id(rootId, 'src/consumer.ts:1:0'), target: id(rootId, 'src/missing.ts:1:0'), kind: 'calls', provenance: 'indexer', line: 3 },
    )
  }
  const input: WorkspaceWriteInput = {
    graphId,
    roots: [
      { rootId: rootIds[0], path: normalizedA, label: 'alpha', position: 0, available: true },
      { rootId: rootIds[1], path: normalizedB, label: 'beta', position: 1, available: true },
    ],
    files,
    nodes,
    edges,
    unresolved: [],
    dataGaps: [],
    issues: [],
    filesMinified: [],
    indexedAt: 100,
  }
  await writeWorkspaceGraph(database, input)
  const rootsByGraphOrder = entries
    .map(([rootId, _root, rootLabel]) => ({ rootId, rootLabel }))
    .sort((left, right) => left.rootId < right.rootId ? -1 : left.rootId > right.rootId ? 1 : 0)
  return { scope, roots: [normalizedA, normalizedB], rootIds, rootsByGraphOrder }
}

describe('schema-v5 workspace staleness fallback', () => {
  it('discovers modified and missing files under the owning root for sync and async changed queries', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const walk = (origin: CodegraphNodeId, depth: number) => walkImpact(db, origin, depth, 1000)
      const request = { operation: 'changed' as const, scope: fixture.scope, depth: 4, limit: 10 }
      const workspace = workspaceFor(db, request)
      const expectedFiles = fixture.rootsByGraphOrder.flatMap(root => ['src/missing.ts', 'src/stale.ts'].map(path => [root.rootId, root.rootLabel, path, true]))
      const expectedCallers = fixture.rootsByGraphOrder.map(root => [`caller${root.rootLabel === 'alpha' ? 'A' : 'B'}`, root.rootLabel])
      const sync = changed(db, request, walk, workspace)
      const asyncResult = await changedAsync(db, request, walk, workspace)
      for (const [name, result] of [['sync', sync], ['async', asyncResult]] as const) {
        expect(result.kind, name).toBe('changed')
        expect(result.source, name).toBe('staleness')
        expect(result, name).toMatchObject({ total: 2, truncated: false, productionCount: 2, testCount: 0 })
        expect(result.scope, name).toMatchObject({ kind: 'graph', graphId: fixture.scope.graphId, partial: false })
        expect(result.files.map(file => [file.rootId, file.rootLabel, file.path, file.indexed]), name).toEqual(expectedFiles)
        expect(result.entries.map(entry => [entry.node.name, entry.node.rootLabel]), name).toEqual(expectedCallers)
        expect(result.entries.every(entry => entry.distance === 1 && entry.via === 'calls' && entry.path.length === 2), name).toBe(true)
      }
      expect(asyncResult).toEqual(sync)

      const limited = await changedAsync(db, { ...request, limit: 1 }, walk, workspace)
      expect(limited.entries).toEqual(sync.entries.slice(0, 1))
      expect(limited).toMatchObject({ total: 2, truncated: true, productionCount: 2, testCount: 0 })

      const betaOnly = await changedAsync(db, { ...request, root: 'beta', limit: 10 }, walk, workspace)
      expect(betaOnly.files.map(file => [file.rootLabel, file.path])).toEqual([['beta', 'src/missing.ts'], ['beta', 'src/stale.ts']])
      expect(betaOnly.entries.map(entry => [entry.node.name, entry.node.rootLabel])).toEqual([['callerB', 'beta']])
      expect(betaOnly).toMatchObject({ total: 1, truncated: false, productionCount: 1, testCount: 0 })
    } finally { pool.close() }
  })

  it('reports a truncated status stat sweep as a lower bound and the full sweep as all stale files', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const cases: { name: string; maxChecks: number; stale: number; truncated: boolean }[] = [
        { name: 'full sweep', maxChecks: 100, stale: 4, truncated: false },
        { name: 'first root complete but second root unvisited', maxChecks: 4, stale: 2, truncated: true },
        { name: 'only the fresh prefix of the first root', maxChecks: 2, stale: 0, truncated: true },
      ]
      for (const entry of cases) {
        const result = status(db, fixture.roots[0], entry.maxChecks, fixture.scope)
        expect(result.staleFileCount, entry.name).toBe(entry.stale)
        expect(result.staleFileCountTruncated, entry.name).toBe(entry.truncated)
        expect(result.scope, entry.name).toMatchObject({ kind: 'graph', graphId: fixture.scope.graphId, partial: false })
      }
    } finally { pool.close() }
  })
})
