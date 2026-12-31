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
import { files, node, outline, relations, search, symbolAt, unindexedWorkspaceStatus, unresolved } from '../src/queries.ts'
import { runStoreQuery } from '../src/run.ts'

const dirs: string[] = []
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface RecordedSql { readonly sql: string; readonly params: readonly unknown[] }

/** Record every parameterized all()/get() so assertions cover the actual reads and query plans. */
function traced<T>(db: DatabaseSync, run: (db: DatabaseSync) => T): { result: T; calls: RecordedSql[] } {
  const calls: RecordedSql[] = []
  const proxy = new Proxy(db as unknown as Record<PropertyKey, unknown>, {
    get(target, property, receiver) {
      if (property === 'prepare') {
        return (sql: string) => {
          const statement = db.prepare(sql)
          return new Proxy(statement as unknown as Record<PropertyKey, unknown>, {
            get(statementTarget, statementProperty, statementReceiver) {
              const member = Reflect.get(statementTarget, statementProperty, statementReceiver) as unknown
              if ((statementProperty === 'all' || statementProperty === 'get') && typeof member === 'function') {
                return (...params: unknown[]) => {
                  calls.push({ sql, params })
                  return (member as (...args: unknown[]) => unknown).apply(statementTarget, params)
                }
              }
              return typeof member === 'function' ? (member as (...args: unknown[]) => unknown).bind(statementTarget) : member
            },
          })
        }
      }
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  }) as unknown as DatabaseSync
  return { result: run(proxy), calls }
}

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

async function createFixture(
  unresolvedRows?: WorkspaceWriteInput['unresolved'] | ((rootIds: [string, string]) => WorkspaceWriteInput['unresolved']),
): Promise<Fixture> {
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
  const scope: CodegraphScope = { roots: [normalizedA, normalizedB], graphId, storeDir }
  const database = workspaceGraphPaths(storeDir, graphId).database
  const [a, b] = rootIds
  const unresolvedInput = typeof unresolvedRows === 'function' ? unresolvedRows(rootIds) : unresolvedRows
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
    unresolved: unresolvedInput ?? [{ rootId: b, source: `${b}:src/index.ts:1:0`, filePath: 'src/index.ts', calleeName: 'Missing', line: 2, col: 3, likelyExternal: false }],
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
    const scope: CodegraphScope = { roots, graphId: workspaceGraphId(roots.map(path => workspaceRootId(path))), storeDir }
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
  it('seeks literal prefix ranges per root for workspace files and issues', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cg-v5-workspace-prefix-'))
    dirs.push(base)
    const rootA = join(base, 'a')
    const rootB = join(base, 'b')
    await mkdir(rootA, { recursive: true })
    await mkdir(rootB, { recursive: true })
    const normalizedA = normalizeRootPath(rootA)
    const normalizedB = normalizeRootPath(rootB)
    const a = workspaceRootId(normalizedA)
    const b = workspaceRootId(normalizedB)
    const storeDir = join(base, 'store')
    const graphId = workspaceGraphId([a, b])
    const scope: CodegraphScope = { roots: [normalizedA, normalizedB], graphId, storeDir }
    const pathsA = [
      'src/a.ts', 'src/a%b.ts', 'src/aXb.ts', 'src/a_b.ts',
      'src/a%b/inner.ts', 'src/aXb/inner.ts', 'src/aXb/other.ts', 'src/a_b/inner.ts',
      'src/deep/n.ts', 'src/_private/a.ts', 'src-old/o.ts', 'srcx/x.ts', 'other/o.ts',
    ]
    const pathsB = ['src/a.ts', 'src/_private/b.ts', 'other/b.ts']
    const filesInput = [
      ...pathsA.map((path, index) => ({ rootId: a, path, contentHash: 'a' + index, language: 'typescript', size: index + 1, modifiedAt: 1 })),
      ...pathsB.map((path, index) => ({ rootId: b, path, contentHash: 'b' + index, language: 'typescript', size: index + 1, modifiedAt: 1 })),
    ]
    const issuesInput = [
      { rootId: a, path: 'src/a.ts', reason: 'parse_error', detail: 'bad', indexed: true },
      { rootId: a, path: 'src/a%b/inner.ts', reason: 'unsupported_language', detail: 'percent', indexed: false },
      { rootId: a, path: 'src/_private/a.ts', reason: 'excluded', detail: 'private', indexed: false },
      { rootId: a, path: 'src/_private/a.ts', reason: 'parse_error', detail: 'private bad', indexed: true },
      { rootId: a, path: 'srcx/x.ts', reason: 'excluded', detail: 'sibling', indexed: false },
      { rootId: b, path: 'src/a.ts', reason: 'excluded', detail: 'b', indexed: false },
      { rootId: b, path: 'src/_private/b.ts', reason: 'excluded', detail: 'b private', indexed: false },
    ]
    const database = workspaceGraphPaths(storeDir, graphId).database
    await writeWorkspaceGraph(database, {
      graphId,
      roots: [
        { rootId: a, path: normalizedA, label: 'a', position: 0, available: true },
        { rootId: b, path: normalizedB, label: 'b', position: 1, available: true },
      ],
      files: filesInput,
      nodes: [],
      edges: [],
      unresolved: [],
      dataGaps: [],
      issues: issuesInput,
      filesMinified: [],
      indexedAt: 10,
    } as WorkspaceWriteInput)
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(scope)
      const all = files(db, { operation: 'files', scope, limit: 100 })
      expect(all.total).toBe(pathsA.length + pathsB.length)
      expect(all.files.map(entry => [entry.rootLabel, entry.path]).sort()).toEqual([
        ...pathsA.map(path => ['a', path] as [string, string]),
        ...pathsB.map(path => ['b', path] as [string, string]),
      ].sort())
      expect(all.issues?.map(issue => [issue.rootLabel, issue.path, issue.reason]).sort()).toEqual([
        ['a', 'src/_private/a.ts', 'excluded'], ['a', 'src/_private/a.ts', 'parse_error'],
        ['a', 'src/a%b/inner.ts', 'unsupported_language'], ['a', 'src/a.ts', 'parse_error'],
        ['a', 'srcx/x.ts', 'excluded'], ['b', 'src/_private/b.ts', 'excluded'], ['b', 'src/a.ts', 'excluded'],
      ].sort())
      expect(() => files(db, { operation: 'files', scope, path: 'src', limit: 100 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
      const expectedA = pathsA.filter(path => path.startsWith('src/')).sort()
      const expectedIssuesA = [
        { path: 'src/_private/a.ts', reason: 'excluded' },
        { path: 'src/_private/a.ts', reason: 'parse_error' },
        { path: 'src/a%b/inner.ts', reason: 'unsupported_language' },
        { path: 'src/a.ts', reason: 'parse_error' },
      ]
      const scoped = files(db, { operation: 'files', scope, root: 'a', path: 'src', limit: 100 })
      expect(scoped.files.map(entry => [entry.rootLabel, entry.path])).toEqual(expectedA.map(path => ['a', path]))
      expect(scoped.total).toBe(expectedA.length)
      expect(scoped.truncated).toBe(false)
      expect(scoped.issues?.map(issue => [issue.path, issue.reason])).toEqual(expectedIssuesA.map(issue => [issue.path, issue.reason]))
      expect(scoped.issues?.every(issue => issue.rootLabel === 'a' && issue.rootId === a)).toBe(true)
      expect(scoped.issueTotal).toBe(expectedIssuesA.length)
      expect(scoped.issuesTruncated).toBe(false)
      expect(scoped.scope).toMatchObject({ kind: 'graph', graphId, legacy: false, partial: false })
      const rootBPrivate = files(db, { operation: 'files', scope, root: 'b', path: 'src/_private', limit: 100 })
      expect(rootBPrivate.files.map(entry => [entry.rootLabel, entry.path])).toEqual([['b', 'src/_private/b.ts']])
      expect(rootBPrivate.total).toBe(1)
      expect(rootBPrivate.issues?.map(issue => [issue.rootLabel, issue.path])).toEqual([['b', 'src/_private/b.ts']])
      expect(rootBPrivate.issueTotal).toBe(1)
      const percentOnly = files(db, { operation: 'files', scope, root: 'a', path: 'src/a%b', limit: 100 })
      expect(percentOnly.files.map(entry => entry.path)).toEqual(['src/a%b/inner.ts'])
      expect(percentOnly.total).toBe(1)
      expect(percentOnly.issues?.map(issue => issue.path)).toEqual(['src/a%b/inner.ts'])
      const underUnderscore = files(db, { operation: 'files', scope, root: 'a', path: 'src/a_b', limit: 100 })
      expect(underUnderscore.files.map(entry => entry.path)).toEqual(['src/a_b/inner.ts'])
      expect(underUnderscore.total).toBe(1)
      const capped = files(db, { operation: 'files', scope, root: 'a', path: 'src', limit: 2 })
      expect(capped.files.map(entry => entry.path)).toEqual(expectedA.slice(0, 2))
      expect(capped.total).toBe(expectedA.length)
      expect(capped.truncated).toBe(true)
      expect(capped.issues?.map(issue => [issue.path, issue.reason])).toEqual(expectedIssuesA.slice(0, 2).map(issue => [issue.path, issue.reason]))
      expect(capped.issueTotal).toBe(expectedIssuesA.length)
      expect(capped.issuesTruncated).toBe(true)
      const statements: string[] = []
      const countingDb = new Proxy(db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver)
          if (property === 'prepare' && typeof value === 'function') {
            return (sql: string) => { statements.push(sql); return value.call(target, sql) }
          }
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      files(countingDb, { operation: 'files', scope, root: 'a', path: 'src', limit: 100 })
      const rangeQueries = statements.filter(sql => sql.includes('root_id = ?') && sql.includes('path >= ? AND path < ?'))
      expect(rangeQueries).toHaveLength(4)
      expect(rangeQueries.some(sql => sql.includes('LIKE'))).toBe(false)
      expect(rangeQueries.filter(sql => sql.includes('FROM file_issues'))).toHaveLength(2)
      // The planner must reach both tables through their root_id/path indexes rather than scan.
      const planOf = (sql: string, ...params: unknown[]): string => (
        db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params as never[]) as Array<{ detail: string }>
      ).map(row => row.detail).join('\n')
      const range = [a, 'src/', 'src0']
      const filesCountPlan = planOf('SELECT count(*) AS total FROM files WHERE root_id = ? AND path >= ? AND path < ?', ...range)
      const filesPagePlan = planOf(
        'SELECT root_id, path, language, size, node_count, modified_at, indexed_at, EXISTS (SELECT 1 FROM test_files tf WHERE tf.root_id = files.root_id AND tf.path = files.path) AS is_test FROM files WHERE root_id = ? AND path >= ? AND path < ? ORDER BY root_id, path LIMIT ?',
        ...range, 100,
      )
      const issuesCountPlan = planOf('SELECT count(*) AS total FROM file_issues WHERE root_id = ? AND path >= ? AND path < ?', ...range)
      const issuesPagePlan = planOf(
        'SELECT root_id, path, reason, detail, indexed FROM file_issues WHERE root_id = ? AND path >= ? AND path < ? ORDER BY root_id, path, reason LIMIT ?',
        ...range, 100,
      )
      expect(filesCountPlan).toMatch(/SEARCH files USING (?:COVERING )?INDEX sqlite_autoindex_files_1 \(root_id=\? AND path>\? AND path<\?\)/)
      expect(filesPagePlan).toMatch(/SEARCH files USING (?:COVERING )?INDEX sqlite_autoindex_files_1 \(root_id=\? AND path>\? AND path<\?\)/)
      expect(filesPagePlan).not.toMatch(/SCAN files\b/)
      expect(issuesCountPlan).toMatch(/SEARCH file_issues USING (?:COVERING )?INDEX sqlite_autoindex_file_issues_1 \(root_id=\? AND path>\? AND path<\?\)/)
      expect(issuesCountPlan).not.toMatch(/SCAN file_issues\b/)
      expect(issuesPagePlan).toMatch(/SEARCH file_issues USING (?:COVERING )?INDEX sqlite_autoindex_file_issues_1 \(root_id=\? AND path>\? AND path<\?\)/)
      expect(issuesPagePlan).not.toMatch(/SCAN file_issues\b/)
    } finally { pool.close() }
  })
  it('uses node ids as the final workspace ordering tie-breaker for symbols, search and relations', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cg-v5-workspace-ties-'))
    dirs.push(base)
    const sourceRoot = join(base, 'root')
    await mkdir(sourceRoot, { recursive: true })
    const normalized = normalizeRootPath(sourceRoot)
    const id = workspaceRootId(normalized)
    const storeDir = join(base, 'store')
    const graphId = workspaceGraphId([id])
    const scope: CodegraphScope = { roots: [normalized], graphId, storeDir }
    const database = workspaceGraphPaths(storeDir, graphId).database
    await writeWorkspaceGraph(database, {
      graphId,
      roots: [{ rootId: id, path: normalized, label: 'root', position: 0, available: true }],
      files: ['src/tie.ts', 'src/rel.ts'].map((path, index) => ({ rootId: id, path, contentHash: 'h' + index, language: 'typescript', size: 1, modifiedAt: 1 })),
      // Every ranking column ties inside each pair; insertion order puts z before a.
      nodes: [
        functionNode(id, 'tie:z', 'sameTie', 'src/tie.ts', 4),
        functionNode(id, 'tie:a', 'sameTie', 'src/tie.ts', 4),
        functionNode(id, 'src/rel.ts:1:0', 'originRel', 'src/rel.ts', 1),
        functionNode(id, 'rel:z', 'calleeZ', 'src/rel.ts', 9),
        functionNode(id, 'rel:a', 'calleeA', 'src/rel.ts', 9),
      ],
      edges: [
        { source: id + ':src/rel.ts:1:0', target: id + ':rel:z', kind: 'calls', provenance: 'indexer', line: 12, col: 5 },
        { source: id + ':src/rel.ts:1:0', target: id + ':rel:a', kind: 'calls', provenance: 'indexer', line: 12, col: 5 },
      ],
      unresolved: [],
      dataGaps: [],
      issues: [],
      filesMinified: [],
      indexedAt: 10,
    } as WorkspaceWriteInput)
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(scope)
      const ambiguous = node(db, { operation: 'node', scope, symbol: 'sameTie', limit: 10 })
      expect(ambiguous.ambiguous).toBe(true)
      expect(ambiguous.candidates.map(candidate => candidate.id)).toEqual([id + ':tie:a', id + ':tie:z'])
      const allHits = search(db, { operation: 'search', scope, query: 'sameTie', limit: 10 })
      expect(allHits.nodes.map(entry => entry.id)).toEqual([id + ':tie:a', id + ':tie:z'])
      expect(allHits.total).toBe(2)
      const firstHit = search(db, { operation: 'search', scope, query: 'sameTie', limit: 1 })
      expect(firstHit.nodes.map(entry => entry.id)).toEqual([id + ':tie:a'])
      expect(firstHit.total).toBe(2)
      expect(firstHit.truncated).toBe(true)
      const callees = relations(db, { operation: 'callees', scope, symbol: 'originRel', limit: 10 })
      expect(callees.subject?.id).toBe(id + ':src/rel.ts:1:0')
      expect(callees.relations.map(entry => entry.node.id)).toEqual([id + ':rel:a', id + ':rel:z'])
      expect(callees.relations.map(entry => [entry.edge.line, entry.edge.column, entry.siteCount])).toEqual([[12, 5, 1], [12, 5, 1]])
      expect(callees.total).toBe(2)
      const firstCallee = relations(db, { operation: 'callees', scope, symbol: 'originRel', limit: 1 })
      expect(firstCallee.relations.map(entry => entry.node.id)).toEqual([id + ':rel:a'])
      expect(firstCallee.total).toBe(2)
      expect(firstCallee.truncated).toBe(true)
    } finally { pool.close() }
  })

  it('indexes root and prefix unresolved reads and falls back honestly when aggregate stats are unusable', async () => {
    type Row = NonNullable<WorkspaceWriteInput['unresolved']>[number]
    type OrderedRow = Row & { _order: number }
    const mk = (rootId: string, filePath: string, calleeName: string, line: number, col: number, likelyExternal: boolean): Row => ({
      rootId, source: rootId + ':src/index.ts:1:0', filePath, calleeName, line, col, likelyExternal,
    })
    const makeRows = (a: string, b: string): Row[] => {
      const explicitA: Row[] = [
        mk(a, 'src/widgets.ts', 'WidgetEarly', 5, 0, false),
        mk(a, 'src/widgets.ts', 'TieFirst', 12, 0, false),
        mk(a, 'src/widgets.ts', 'TieSecond', 12, 0, false),
        mk(a, 'src/widgets.ts', 'WidgetLate', 30, 0, false),
        mk(a, 'src/widgets.ts', 'WidgetExternal', 31, 0, true),
        mk(a, 'src/widgets.tsx', 'WidgetsTsx', 1, 0, false),
        mk(a, 'src/dir42', 'ExactDir42', 3, 0, false),
        mk(a, 'src/dir42/a.ts', 'MissingOne', 2, 0, false),
        mk(a, 'src/dir42/nested/c.ts', 'MissingNested', 4, 0, false),
        mk(a, 'src/dir42/b.ts', 'MissingTwo', 3, 0, true),
        mk(a, 'src/dir42/a.ts', 'ExternOne', 1, 2, true),
        mk(a, 'src/dir42x/x.ts', 'SiblingX', 1, 0, false),
        mk(a, 'src/dir420/x.ts', 'SiblingDigits', 1, 0, true),
        mk(a, 'src/dir42-extra/x.ts', 'DirExtra', 1, 0, false),
        mk(a, 'src/_private/a.ts', 'PrivateUnderline', 1, 0, false),
        mk(a, 'src/_privateX/a.ts', 'PrivateDecoy', 1, 0, false),
        mk(a, 'src/aXb/a.ts', 'PercentDecoy', 1, 0, false),
        mk(a, 'src/a%b/percent.ts', 'PercentLiteral', 1, 0, true),
        mk(a, 'src/a_b/under.ts', 'UnderscoreLiteral', 1, 0, false),
        mk(a, 'src/Upper.ts', 'UpperPathInternal', 1, 0, false),
      ]
      const explicitB: Row[] = [
        mk(b, 'src/widgets.ts', 'BInternal', 1, 0, false),
        mk(b, 'src/widgets.ts', 'BExternal', 2, 0, true),
        mk(b, 'src/dir42/a.ts', 'BMissingOne', 1, 0, false),
        mk(b, 'src/dir42/b.ts', 'BMissingTwo', 1, 0, true),
      ]
      const fillers = (rootId: string, tag: string, count: number): Row[] => Array.from({ length: count }, (_, i) => {
        const suffix = String(i).padStart(2, '0')
        return mk(rootId, 'src/zz-filler/' + tag + suffix + '.ts', tag + 'Filler' + suffix, i + 1, 0, i % 5 === 0)
      })
      return [...explicitA, ...fillers(a, 'A', 64), ...explicitB, ...fillers(b, 'B', 36)]
    }
    const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
    const sortRows = (rows: readonly OrderedRow[]): OrderedRow[] => [...rows].sort((left, right) =>
      Number(left.likelyExternal) - Number(right.likelyExternal)
      || compare(left.rootId, right.rootId) || compare(left.filePath, right.filePath)
      || left.line - right.line || left.col - right.col || left._order - right._order)
    const names = (rows: readonly OrderedRow[]): string[] => rows.map(row => row.calleeName)
    const relevantCalls = (calls: readonly RecordedSql[]) => calls.filter(call => call.sql.includes('FROM unresolved_refs'))
    const aggregationCalls = (calls: readonly RecordedSql[]) => relevantCalls(calls).filter(call => call.sql.includes('COALESCE(SUM'))
    const pageCalls = (calls: readonly RecordedSql[]) => relevantCalls(calls).filter(call => call.sql.includes('AS likely_external'))
    const fixture = await createFixture(rootIds => makeRows(rootIds[0], rootIds[1]))
      const [a, b] = fixture.rootIds
      expect(a).not.toBe(b)
      const rows = makeRows(a, b)
      const aCount = rows.filter(row => row.rootId === a).length
      const bCount = rows.filter(row => row.rootId === b).length
      const aRows: OrderedRow[] = rows.filter(row => row.rootId === a).map((row, order) => ({ ...row, _order: order }))
      const bRows: OrderedRow[] = rows.filter(row => row.rootId === b).map((row, order) => ({ ...row, _order: order }))
      const allRows = [...aRows, ...bRows].map((row, order) => ({ ...row, _order: order }))
      const sortedAll = sortRows(allRows)
      const sortedA = sortRows(aRows)
      const sortedB = sortRows(bRows)
      const internalAll = allRows.filter(row => !row.likelyExternal).length
      expect(internalAll).toBeGreaterThanOrEqual(12)
      expect(sortedAll.slice(0, 12).every(row => !row.likelyExternal)).toBe(true)
      const prep = new DatabaseSync(fixture.database)
      try { prep.exec('ANALYZE') } finally { prep.close() }
      const pool = new GraphPool(4)
      try {
        const db = pool.acquireWorkspace(fixture.scope)
        const explain = (call: RecordedSql): string => (db.prepare('EXPLAIN QUERY PLAN ' + call.sql).all(
          ...call.params as (string | number | null)[]) as unknown as Array<{ detail: string }>)
          .map(row => row.detail).join('\n')
        const expectIndexed = (calls: RecordedSql[], index: string): void => {
          expect(calls.length).toBeGreaterThan(0)
          for (const call of calls) {
            const plan = explain(call)
            expect(plan, call.sql).toContain(index)
            expect(plan, call.sql).not.toMatch(/TEMP B-TREE/i)
          }
        }
        // A root-only read trusts a complete, consistent stats snapshot; it does not aggregate.
        const traceRoot = traced(db, queryDb => unresolved(queryDb, { operation: 'unresolved', scope: fixture.scope, root: 'a', limit: aCount }))
        const baselineA = traceRoot.result
        expect(baselineA.sites.map(site => site.name)).toEqual(names(sortedA))
        expect(baselineA.sites.map(site => [site.rootLabel, site.rootId])).toEqual(sortedA.map(() => ['a', a]))
        expect(baselineA.sites.map(site => Boolean(site.likelyExternal))).toEqual(sortedA.map(row => row.likelyExternal))
        expect(baselineA.total).toBe(aCount)
        expect(baselineA.likelyInternalTotal).toBe(sortedA.filter(row => !row.likelyExternal).length)
        expect(baselineA.truncated).toBe(false)
        expect(traceRoot.calls.some(call => call.sql.includes('FROM sg_root_stats'))).toBe(true)
        expect(aggregationCalls(traceRoot.calls)).toHaveLength(0)
        expectIndexed(pageCalls(traceRoot.calls), 'idx_unresolved_root_scope_order')
        const tail = unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'a', limit: 8 })
        expect(tail.sites.map(site => site.name)).toEqual(names(sortedA).slice(0, 8))
        expect(tail.total).toBe(aCount)
        expect(tail.likelyInternalTotal).toBe(baselineA.likelyInternalTotal)
        expect(tail.truncated).toBe(true)
        const baselineB = unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'b', limit: bCount })
        expect(baselineB.sites.map(site => site.name)).toEqual(names(sortedB))
        expect(baselineB.total).toBe(bCount)
        expect(baselineB.likelyInternalTotal).toBe(sortedB.filter(row => !row.likelyExternal).length)
        expect(baselineB.truncated).toBe(false)
        // A root + path read uses the expression index for both the count and the ordered page.
        const dirTrace = traced(db, queryDb => unresolved(queryDb, { operation: 'unresolved', scope: fixture.scope, root: 'a', path: 'src/dir42', limit: 100 }))
        expect(dirTrace.result.sites.map(site => site.name)).toEqual(['ExactDir42', 'MissingOne', 'MissingNested', 'ExternOne', 'MissingTwo'])
        expect(dirTrace.result.sites.map(site => site.rootLabel)).toEqual(['a', 'a', 'a', 'a', 'a'])
        expect(dirTrace.result.total).toBe(5)
        expect(dirTrace.result.likelyInternalTotal).toBe(3)
        expect(dirTrace.result.truncated).toBe(false)
        expect(dirTrace.calls.some(call => call.sql.includes('FROM sg_root_stats'))).toBe(false)
        expect(aggregationCalls(dirTrace.calls)).toHaveLength(1)
        expectIndexed(aggregationCalls(dirTrace.calls), 'idx_unresolved_root_path')
        expectIndexed(pageCalls(dirTrace.calls), 'idx_unresolved_root_scope_order')
        // Parent directories, separators and LIKE metacharacters stay inside their prefix.
        const pathCases: Array<[string, string, string[], number]> = [
          ['src/dir42/', 'a', ['ExactDir42', 'MissingOne', 'MissingNested', 'ExternOne', 'MissingTwo'], 3],
          ['src/dir42x', 'a', ['SiblingX'], 1],
          ['src/dir420', 'a', ['SiblingDigits'], 0],
          ['src/dir42-extra', 'a', ['DirExtra'], 1],
          ['src/_private', 'a', ['PrivateUnderline'], 1],
          ['src/a%b', 'a', ['PercentLiteral'], 0],
          ['src/a_b', 'a', ['UnderscoreLiteral'], 1],
          ['SRC/_PRIVATE', 'a', ['PrivateUnderline'], 1],
          ['SRC/A%B', 'a', ['PercentLiteral'], 0],
          ['src/widgets.ts', 'a', ['WidgetEarly', 'TieFirst', 'TieSecond', 'WidgetLate', 'WidgetExternal'], 4],
          ['src/dir42', 'b', ['BMissingOne', 'BMissingTwo'], 1],
        ]
        for (const [prefix, root, expected, internal] of pathCases) {
          const page = unresolved(db, { operation: 'unresolved', scope: fixture.scope, root, path: prefix, limit: 100 })
          expect(page.sites.map(site => site.name), prefix).toEqual(expected)
          expect(page.total, prefix).toBe(expected.length)
          expect(page.likelyInternalTotal, prefix).toBe(internal)
          expect(page.truncated, prefix).toBe(false)
        }
        const widgetsTie = unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'a', path: 'src/widgets.ts', limit: 2 })
        expect(widgetsTie.sites.map(site => site.name)).toEqual(['WidgetEarly', 'TieFirst'])
        expect(widgetsTie.total).toBe(5)
        expect(widgetsTie.likelyInternalTotal).toBe(4)
        expect(widgetsTie.truncated).toBe(true)
        // Global reads have no root prefix and use the graph stats / global expression order.
        const traceGlobal = traced(db, queryDb => unresolved(queryDb, { operation: 'unresolved', scope: fixture.scope, limit: 12 }))
        const baselineGlobal = traceGlobal.result
        expect(baselineGlobal.sites.map(site => [site.rootLabel, site.name])).toEqual(sortedAll.slice(0, 12).map(row => [row.rootId === a ? 'a' : 'b', row.calleeName]))
        expect(baselineGlobal.total).toBe(allRows.length)
        expect(baselineGlobal.likelyInternalTotal).toBe(internalAll)
        expect(baselineGlobal.truncated).toBe(true)
        expect(traceGlobal.calls.some(call => call.sql.includes('FROM sg_root_stats'))).toBe(false)
        expect(aggregationCalls(traceGlobal.calls)).toHaveLength(0)
        expectIndexed(pageCalls(traceGlobal.calls), 'idx_unresolved_root_order')
        // Fault injection: stats are an optimization only. Invalid or absent snapshots use the
        // conditional aggregate over real rows and never turn an unknown total into zero.
        const writer = new DatabaseSync(fixture.database)
        const rootColumns = ['root_id', 'files', 'nodes', 'edges', 'unresolved_refs', 'unresolved_likely_internal', 'data_gaps', 'file_issues']
        const graphColumns = ['id', 'nodes', 'edges', 'files', 'indexed_at', 'unresolved_total', 'unresolved_likely_internal', 'file_issue_total', 'file_issue_counts', 'language_counts']
        const rootBackup = writer.prepare('SELECT * FROM sg_root_stats').all() as unknown as Array<Record<string, unknown>>
        const graphBackup = writer.prepare('SELECT * FROM sg_graph_stats').all() as unknown as Array<Record<string, unknown>>
        expect(rootBackup).toHaveLength(2)
        expect(graphBackup).toHaveLength(1)
        const replaceRows = (table: string, columns: string[], backup: Array<Record<string, unknown>>): void => {
          writer.exec('DELETE FROM ' + table)
          const insert = writer.prepare('INSERT INTO ' + table + ' (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')')
          for (const row of backup) insert.run(...columns.map(column => row[column] as string | number | null))
        }
        const restore = (): void => {
          replaceRows('sg_root_stats', rootColumns, rootBackup)
          replaceRows('sg_graph_stats', graphColumns, graphBackup)
        }
        const expectFallback = (root: 'a' | 'b', expected: typeof baselineA, expectedTotal: number, readsRootStats = true): void => {
          const trace = traced(db, queryDb => unresolved(queryDb, { operation: 'unresolved', scope: fixture.scope, root, limit: expectedTotal }))
          expect(trace.result).toEqual(expected)
          // An invalid graph summary is rejected before the per-root table is trusted.
          expect(trace.calls.some(call => call.sql.includes('FROM sg_root_stats'))).toBe(readsRootStats)
          expect(aggregationCalls(trace.calls)).toHaveLength(1)
          expectIndexed(aggregationCalls(trace.calls), 'idx_unresolved_root_path')
        }
        try {
          writer.prepare('UPDATE sg_root_stats SET unresolved_refs = -1 WHERE root_id = ?').run(a)
          expectFallback('a', baselineA, aCount)
          restore()
          writer.prepare('UPDATE sg_root_stats SET unresolved_likely_internal = unresolved_refs + 1 WHERE root_id = ?').run(a)
          expectFallback('a', baselineA, aCount)
          restore()
          writer.prepare('UPDATE sg_root_stats SET unresolved_refs = unresolved_refs + 1 WHERE root_id = ?').run(a)
          expectFallback('a', baselineA, aCount)
          restore()
          // Same row count and the same sums, but one root is missing and an unknown root takes its stats.
          writer.prepare('INSERT INTO sg_root_stats SELECT ?, files, nodes, edges, unresolved_refs, unresolved_likely_internal, data_gaps, file_issues FROM sg_root_stats WHERE root_id = ?').run('ghost-root', a)
          writer.prepare('DELETE FROM sg_root_stats WHERE root_id = ?').run(a)
          expectFallback('b', baselineB, bCount)
          restore()
          writer.prepare('UPDATE sg_graph_stats SET unresolved_total = -1').run()
          expectFallback('a', baselineA, aCount, false)
          const badGraph = traced(db, queryDb => unresolved(queryDb, { operation: 'unresolved', scope: fixture.scope, limit: 12 }))
          expect(badGraph.result).toEqual(baselineGlobal)
          expect(aggregationCalls(badGraph.calls)).toHaveLength(1)
          expectIndexed(aggregationCalls(badGraph.calls), 'idx_unresolved_scope_order')
          restore()
          writer.exec('DROP TABLE sg_root_stats')
          expectFallback('b', baselineB, bCount, false)
          writer.exec('DROP TABLE sg_graph_stats')
          const missingAllStats = traced(db, queryDb => unresolved(queryDb, { operation: 'unresolved', scope: fixture.scope, limit: 12 }))
          expect(missingAllStats.result).toEqual(baselineGlobal)
          expect(aggregationCalls(missingAllStats.calls)).toHaveLength(1)
          expectIndexed(aggregationCalls(missingAllStats.calls), 'idx_unresolved_scope_order')
          // Older v5 graphs keep working without the optional indexes: only plans change, not answers.
          for (const index of ['idx_unresolved_root_order', 'idx_unresolved_root_scope_order', 'idx_unresolved_root_path']) writer.exec('DROP INDEX ' + index)
          expect(writer.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_unresolved_root_%' ORDER BY name").all()).toEqual([])
          expect(unresolved(db, { operation: 'unresolved', scope: fixture.scope, limit: 12 })).toEqual(baselineGlobal)
          expect(unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'a', limit: aCount })).toEqual(baselineA)
          expect(unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'b', limit: bCount })).toEqual(baselineB)
          expect(unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'a', path: 'src/dir42', limit: 100 })).toEqual(dirTrace.result)
          expect(unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'a', path: 'src/widgets.ts', limit: 2 })).toEqual(widgetsTie)
        } finally {
          writer.close()
        }
      } finally { pool.close() }
  })
})
