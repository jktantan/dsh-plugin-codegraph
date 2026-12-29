/**
 * Schema-v5 workspace reads: root provenance, root selectors, path requirements and the store's
 * unindexed/damaged-database boundaries. Classic v4 behaviour stays covered by store.spec.ts.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph, { normalizeRootPath, rootId as workspaceRootId, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph, type WorkspaceWriteInput } from '../../tree-sitter/src/schema-v5.ts'
import * as CodegraphSqlite from '../src/index.ts'
import { GraphPool, SUPPORTED_WORKSPACE_FORMAT_VERSION, openWorkspaceGraph, workspaceDatabasePath } from '../src/database.ts'
import { files, node, outline, relations, search, symbolAt, unindexedWorkspaceStatus } from '../src/queries.ts'
import { runStoreQuery } from '../src/run.ts'

const dirs: string[] = []
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Fixture {
  storeDir: string
  roots: [string, string]
  rootIds: [string, string]
  scope: CodegraphScope
  database: string
}

function functionNode(rootId: string | null, baseId: string, name: string, filePath: string, line: number) {
  return {
    id: rootId === null ? baseId : `${rootId}:${baseId}`,
    rootId,
    kind: 'function',
    name,
    qualifiedName: `${filePath}::${name}`,
    filePath,
    language: 'typescript',
    startLine: line,
    endLine: line + 1,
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

async function createFixture(): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), 'cg-v5-read-'))
  dirs.push(base)
  const rootA = join(base, 'a')
  const rootB = join(base, 'b')
  for (const root of [rootA, rootB]) {
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export function parse() {}\n')
  }
  const normalizedA = normalizeRootPath(rootA)
  const normalizedB = normalizeRootPath(rootB)
  const rootIds: [string, string] = [workspaceRootId(normalizedA), workspaceRootId(normalizedB)]
  const storeDir = join(base, 'store')
  const graphId = workspaceGraphId(rootIds)
  const scope: CodegraphScope = { kind: 'graph', roots: [normalizedA, normalizedB], graphId, storeDir }
  const database = workspaceGraphPaths(storeDir, graphId).database
  const [a, b] = rootIds
  const input: WorkspaceWriteInput = {
    graphId,
    roots: [
      { rootId: a, path: normalizedA, label: 'a', position: 0, available: true },
      { rootId: b, path: normalizedB, label: 'b', position: 1, available: true },
    ],
    files: [
      { rootId: a, path: 'src/index.ts', contentHash: 'ha', language: 'typescript', size: 10, modifiedAt: 4_000_000_000_000 },
      { rootId: b, path: 'src/index.ts', contentHash: 'hb', language: 'typescript', size: 10, modifiedAt: 4_000_000_000_000 },
    ],
    nodes: [
      functionNode(a, 'src/index.ts:1:0', 'parse', 'src/index.ts', 1),
      functionNode(a, 'src/index.ts:5:0', 'callerA', 'src/index.ts', 5),
      functionNode(b, 'src/index.ts:1:0', 'parse', 'src/index.ts', 1),
      functionNode(b, 'src/index.ts:5:0', 'callerB', 'src/index.ts', 5),
      { ...functionNode(null, 'table:default:users', 'users', '', 0), kind: 'table', language: 'sql', endLine: 0, endColumn: 0 },
    ],
    edges: [
      { source: `${a}:src/index.ts:5:0`, target: `${a}:src/index.ts:1:0`, kind: 'calls', provenance: 'indexer', line: 6 },
      { source: `${b}:src/index.ts:5:0`, target: `${b}:src/index.ts:1:0`, kind: 'calls', provenance: 'indexer', line: 6 },
      { source: `${a}:src/index.ts:1:0`, target: 'table:default:users', kind: 'reads', provenance: 'indexer', line: 2 },
      { source: `${b}:src/index.ts:1:0`, target: 'table:default:users', kind: 'reads', provenance: 'indexer', line: 2 },
    ],
    unresolved: [{ rootId: b, source: `${b}:src/index.ts:1:0`, filePath: 'src/index.ts', calleeName: 'Missing', line: 2, col: 3, likelyExternal: false }],
    issues: [{ rootId: b, path: 'src/index.ts', reason: 'unsupported_language', detail: 'x', indexed: false }],
    filesMinified: [],
    indexedAt: 100,
  }
  await writeWorkspaceGraph(database, input)
  return { storeDir, roots: [normalizedA, normalizedB], rootIds, scope, database }
}

async function connectStore(fixture: Fixture): Promise<Context> {
  context = new Context()
  await context.plugin(Codegraph, { workspaceStoreDir: fixture.storeDir })
  await context.plugin(CodegraphSqlite)
  return context
}

const CONFIG = { maxTraversalNodes: 1000, maxStalenessChecks: 100 }

describe('schema-v5 workspace reads', () => {
  it('returns search hits from every root with provenance, scope and root filtering', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const all = await runStoreQuery(pool, CONFIG, { operation: 'search', roots: fixture.roots, scope: fixture.scope, query: 'parse', limit: 10 })
      expect(all.kind).toBe('search')
      expect(all.nodes.map(entry => entry.id).sort()).toEqual([`${fixture.rootIds[0]}:src/index.ts:1:0`, `${fixture.rootIds[1]}:src/index.ts:1:0`].sort())
      expect(all.nodes.map(entry => entry.rootLabel).sort()).toEqual(['a', 'b'])
      expect(all.scope).toMatchObject({ kind: 'graph', graphId: fixture.scope.graphId, partial: false })
      expect(all.scope?.roots.map(root => root.coverage)).toEqual(['indexed', 'indexed'])
      const filtered = await runStoreQuery(pool, CONFIG, { operation: 'search', roots: fixture.roots, scope: fixture.scope, root: 'a', query: 'parse', limit: 10 })
      expect(filtered.nodes.map(entry => entry.rootId)).toEqual([fixture.rootIds[0]])
      const byId = await runStoreQuery(pool, CONFIG, { operation: 'search', roots: fixture.roots, scope: fixture.scope, root: fixture.rootIds[1], query: 'parse', limit: 10 })
      expect(byId.nodes.map(entry => entry.rootLabel)).toEqual(['b'])
      const global = await runStoreQuery(pool, CONFIG, { operation: 'search', roots: fixture.roots, scope: fixture.scope, query: 'users', limit: 10 })
      expect(global.nodes).toEqual([expect.objectContaining({ id: 'table:default:users', kind: 'table' })])
      expect(global.nodes[0]?.rootId).toBeUndefined()
      expect(() => search(pool.acquireWorkspace(fixture.scope), { operation: 'search', roots: fixture.roots, scope: fixture.scope, root: 'missing', query: 'parse', limit: 10 })).toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
    } finally { pool.close() }
  })

  it('requires a root for workspace path filters and root-relative node paths', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      expect(() => search(db, { operation: 'search', scope: fixture.scope, query: 'parse', path: 'src/index.ts', limit: 10 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
      const scoped = search(db, { operation: 'search', scope: fixture.scope, root: 'a', query: 'parse', path: 'src/index.ts', limit: 10 })
      expect(scoped.nodes.map(entry => entry.rootLabel)).toEqual(['a'])
      expect(() => node(db, { operation: 'node', scope: fixture.scope, symbol: 'parse', path: 'src/index.ts', limit: 10 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
    } finally { pool.close() }
  })

  it('reports cross-root name ambiguity and resolves by id, root or scoped path', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const ambiguous = node(db, { operation: 'node', scope: fixture.scope, symbol: 'parse', limit: 10 })
      expect(ambiguous.node).toBeNull()
      expect(ambiguous.ambiguous).toBe(true)
      expect(ambiguous.candidates.map(candidate => candidate.rootLabel).sort()).toEqual(['a', 'b'])
      expect(ambiguous.scope?.graphId).toBe(fixture.scope.graphId)
      const byRoot = node(db, { operation: 'node', scope: fixture.scope, root: 'b', symbol: 'parse', limit: 10 })
      expect(byRoot.node).toMatchObject({ id: `${fixture.rootIds[1]}:src/index.ts:1:0`, rootId: fixture.rootIds[1], rootLabel: 'b' })
      expect(byRoot.incoming).toEqual([expect.objectContaining({ node: expect.objectContaining({ rootLabel: 'b' }), edge: expect.objectContaining({ kind: 'calls' }) })])
      const byId = node(db, { operation: 'node', scope: fixture.scope, symbol: `${fixture.rootIds[0]}:src/index.ts:1:0`, limit: 10 })
      expect(byId.node).toMatchObject({ id: `${fixture.rootIds[0]}:src/index.ts:1:0`, rootLabel: 'a' })
      const scoped = node(db, { operation: 'node', scope: fixture.scope, root: 'a', symbol: 'parse', path: 'src/index.ts', limit: 10 })
      expect(scoped.node?.rootLabel).toBe('a')
      const global = node(db, { operation: 'node', scope: fixture.scope, symbol: 'users', limit: 10 })
      expect(global.node?.id).toBe('table:default:users')
      expect(global.node?.rootId).toBeUndefined()
      const relationsResult = relations(db, { operation: 'callers', scope: fixture.scope, root: 'b', symbol: 'parse', limit: 10 })
      expect(relationsResult.subject).toMatchObject({ rootLabel: 'b' })
      expect(relationsResult.relations[0]?.node.rootLabel).toBe('b')
    } finally { pool.close() }
  })

  it('lists files and issues with root provenance and filters them by root', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const all = files(db, { operation: 'files', scope: fixture.scope, limit: 10 })
      expect(all.total).toBe(2)
      expect(all.files.map(file => [file.rootLabel, file.path])).toEqual([expect.anything(), expect.anything()])
      expect(new Set(all.files.map(file => file.rootLabel))).toEqual(new Set(['a', 'b']))
      expect(all.scope?.kind).toBe('graph')
      expect(all.issues).toEqual([expect.objectContaining({ rootId: fixture.rootIds[1], rootLabel: 'b', path: 'src/index.ts', reason: 'unsupported_language' })])
      const one = files(db, { operation: 'files', scope: fixture.scope, root: 'a', limit: 10 })
      expect(one.total).toBe(1)
      expect(one.files[0]).toMatchObject({ rootLabel: 'a', rootId: fixture.rootIds[0], path: 'src/index.ts' })
      expect(one.issues).toEqual([])
      expect(() => files(db, { operation: 'files', scope: fixture.scope, pattern: 'src/*.ts', limit: 10 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
      const patterned = files(db, { operation: 'files', scope: fixture.scope, root: 'b', pattern: 'src/*.ts', limit: 10 })
      expect(patterned.files.map(entry => [entry.rootLabel, entry.path])).toEqual([['b', 'src/index.ts']])
    } finally { pool.close() }
  })

  it('scopes outline and symbol_at to one root and stamps their answer', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      expect(() => outline(db, { operation: 'outline', scope: fixture.scope, file: 'src/index.ts', limit: 10 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
      const symbols = outline(db, { operation: 'outline', scope: fixture.scope, root: 'a', file: 'src/index.ts', limit: 10 })
      expect(symbols.nodes.map(entry => entry.name)).toEqual(['parse', 'callerA'])
      expect(symbols.rootLabel).toBe('a')
      expect(symbols.nodes.every(entry => entry.rootId === fixture.rootIds[0] && entry.rootLabel === 'a')).toBe(true)
      expect(symbols.scope?.roots.length).toBe(2)
      expect(() => symbolAt(db, { operation: 'symbol_at', scope: fixture.scope, file: 'src/index.ts', line: 1 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
      const located = symbolAt(db, { operation: 'symbol_at', scope: fixture.scope, root: 'b', file: 'src/index.ts', line: 5, column: 0 })
      expect(located.symbol).toMatchObject({ name: 'callerB', rootId: fixture.rootIds[1], rootLabel: 'b' })
    } finally { pool.close() }
  })

  it('keeps the multi-root graph isolated from a single-root scope', async () => {
    const fixture = await createFixture()
    const ctx = await connectStore(fixture)
    // Both scopes live in the unified store, but the single-root scope has its own graph identity.
    const single = await ctx.codegraph.query({ operation: 'status', projectRoot: fixture.roots[0] })
    expect(single.indexed).toBe(false)
    expect(single.scope?.roots.length).toBe(1)
    const unindexed = await ctx.codegraph.query({ operation: 'status', roots: fixture.roots })
    expect(unindexed.indexed).toBe(true)
  })

  it('reports status counts and root coverage for a built graph', async () => {
    const fixture = await createFixture()
    const ctx = await connectStore(fixture)
    const result = await ctx.codegraph.query({ operation: 'status', roots: fixture.roots })
    expect(result).toMatchObject({ kind: 'status', indexed: true, fileCount: 2, nodeCount: 5, edgeCount: 4, fileIssueCount: 1, staleFileCount: 0 })
    expect(result.scope).toMatchObject({ kind: 'graph', graphId: fixture.scope.graphId, partial: false })
    expect(result.scope?.roots.map(root => ({ label: root.label, coverage: root.coverage, filesIndexed: root.filesIndexed })))
      .toEqual([{ label: 'a', coverage: 'indexed', filesIndexed: 1 }, { label: 'b', coverage: 'indexed', filesIndexed: 1 }])
    const searched = await ctx.codegraph.query({ operation: 'search', roots: fixture.roots, query: 'caller', limit: 10 })
    expect(new Set(searched.nodes.map(entry => entry.rootLabel))).toEqual(new Set(['a', 'b']))
    expect(searched.scope?.graphId).toBe(fixture.scope.graphId)
  })

  it('returns indexed:false for status of an unbuilt workspace and refuses its other queries', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cg-v5-empty-'))
    dirs.push(base)
    const roots = [join(base, 'a'), join(base, 'b')].map(path => normalizeRootPath(path))
    const storeDir = join(base, 'store')
    context = new Context()
    await context.plugin(Codegraph, { workspaceStoreDir: storeDir })
    await context.plugin(CodegraphSqlite)
    const status = await context.codegraph.query({ operation: 'status', roots })
    expect(status.indexed).toBe(false)
    expect(status).toMatchObject({ fileCount: 0, nodeCount: 0, edgeCount: 0, indexedAt: null, staleFileCount: 0 })
    expect(status.scope).toMatchObject({ kind: 'graph', partial: false })
    expect(status.scope?.roots.map(root => root.coverage)).toEqual(['unindexed', 'unindexed'])
    await expect(context.codegraph.query({ operation: 'search', roots, query: 'parse', limit: 10 }))
      .rejects.toMatchObject({ code: 'CODEGRAPH_UNAVAILABLE' })
    const scope: CodegraphScope = { kind: 'graph', roots, graphId: workspaceGraphId(roots.map(path => workspaceRootId(path))), storeDir }
    expect(unindexedWorkspaceStatus(scope)).toMatchObject({ indexed: false })
  })

  it('refuses damaged, wrong-version or mismatched workspace databases loudly', async () => {
    const fixture = await createFixture()
    const ctx = await connectStore(fixture)
    const raw = new DatabaseSync(fixture.database)
    try { raw.exec('PRAGMA user_version = 4') } finally { raw.close() }
    await expect(ctx.codegraph.query({ operation: 'status', roots: fixture.roots }))
      .rejects.toMatchObject({ code: 'CODEGRAPH_UNSUPPORTED_FORMAT' })
    await expect(ctx.codegraph.query({ operation: 'search', roots: fixture.roots, query: 'parse', limit: 10 }))
      .rejects.toMatchObject({ code: 'CODEGRAPH_UNSUPPORTED_FORMAT' })
    expect(SUPPORTED_WORKSPACE_FORMAT_VERSION).toBe(5)
    expect(() => openWorkspaceGraph(fixture.scope)).toThrow(expect.objectContaining({ code: 'CODEGRAPH_UNSUPPORTED_FORMAT' }))
    const second = await createFixture()
    const rawSecond = new DatabaseSync(second.database)
    try { rawSecond.exec('DROP TABLE config_gaps') } finally { rawSecond.close() }
    expect(() => openWorkspaceGraph(second.scope)).toThrow(expect.objectContaining({ code: 'CODEGRAPH_MALFORMED_INDEX' }))
    const third = await createFixture()
    const mismatched = { ...third.scope, graphId: workspaceGraphId([third.rootIds[0]]) }
    expect(workspaceDatabasePath(mismatched)).not.toBe(third.database)
    expect(() => openWorkspaceGraph({ ...third.scope, roots: [third.roots[0]] }, third.database))
      .toThrow(expect.objectContaining({ code: 'CODEGRAPH_MALFORMED_INDEX' }))
  })
})
