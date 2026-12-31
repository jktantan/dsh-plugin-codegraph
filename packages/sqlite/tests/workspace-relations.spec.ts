/**
 * Schema-v5 relation, overview and mapping queries: cross-root traversal, root-stamped results
 * and single-root overview/root-restricted source facts over a shared logical SQL layer.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeRootPath, rootId as workspaceRootId, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphNodeId, CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph, type WorkspaceNodeRow, type WorkspaceWriteInput } from '../../tree-sitter/src/schema-v5.ts'
import { GraphPool } from '../src/database.ts'
import { changedAsync, explain, impact, overview, relations, review, tests, trace, unresolved, workspaceFor } from '../src/queries.ts'
import { mapping } from '../src/mapping.ts'
import { walkImpact, walkTrace } from '../src/traverse.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Fixture {
  scope: CodegraphScope
  roots: [string, string]
  rootIds: [string, string]
}

function makeNode(rootId: string | null, baseId: string, name: string, filePath: string, line: number, kind = 'function', extra: Partial<WorkspaceNodeRow> = {}): WorkspaceNodeRow {
  return {
    id: rootId === null ? baseId : `${rootId}:${baseId}`,
    rootId,
    kind,
    name,
    qualifiedName: kind === 'table' || kind === 'column' ? name : `${filePath}::${name}`,
    filePath,
    language: kind === 'table' || kind === 'column' ? 'sql' : 'typescript',
    startLine: line,
    endLine: line,
    startColumn: 0,
    endColumn: 1,
    isExported: kind !== 'field',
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
    ...extra,
  }
}

async function createFixture(extraTestCallers = 0): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), 'cg-v5-rel-'))
  dirs.push(base)
  const rootA = join(base, 'backend')
  const rootB = join(base, 'frontend')
  for (const root of [rootA, rootB]) {
    await mkdir(join(root, 'src', 'entity'), { recursive: true })
    await writeFile(join(root, 'src', 'shared.ts'), 'export function parse() {}\n')
  }
  const normalizedA = normalizeRootPath(rootA)
  const normalizedB = normalizeRootPath(rootB)
  const [a, b]: [string, string] = [workspaceRootId(normalizedA), workspaceRootId(normalizedB)]
  const storeDir = join(base, 'store')
  const graphId = workspaceGraphId([a, b])
  const scope: CodegraphScope = { roots: [normalizedA, normalizedB], graphId, storeDir }
  const database = workspaceGraphPaths(storeDir, graphId).database
  const node = (rootId: string | null, baseId: string, name: string, filePath: string, line: number, kind = 'function', extra: Partial<WorkspaceNodeRow> = {}) => makeNode(rootId, baseId, name, filePath, line, kind, extra)
  const id = (rootId: string | null, baseId: string) => rootId === null ? baseId : `${rootId}:${baseId}`
  const edge = (sourceRoot: string | null, sourceBase: string, targetRoot: string | null, targetBase: string, kind: string, line: number) => ({
    source: id(sourceRoot, sourceBase), target: id(targetRoot, targetBase), kind, provenance: 'indexer', line,
  })
  const extraTests = Array.from({ length: extraTestCallers }, (_, index) => {
    const path = 'src/extra' + index + '.test.ts'
    return { path, nodeId: id(b, path + ':1:0'), name: 'extraTest' + index }
  })
  const input: WorkspaceWriteInput = {
    graphId,
    roots: [
      { rootId: a, path: normalizedA, label: 'backend', position: 0, available: true },
      { rootId: b, path: normalizedB, label: 'frontend', position: 1, available: true },
    ],
    files: [
      ...[['src/shared.ts', 'ha1'], ['src/entry.ts', 'ha2'], ['src/entity/UserA.ts', 'ha3']].map(([path, hash]) => ({ rootId: a, path: path!, contentHash: hash!, language: 'typescript', size: 10, modifiedAt: 4_000_000_000_000 })),
      ...[['src/app.ts', 'hb1'], ['src/app.test.ts', 'hb2'], ['src/entity/UserB.ts', 'hb3']].map(([path, hash]) => ({ rootId: b, path: path!, contentHash: hash!, language: 'typescript', size: 10, modifiedAt: 4_000_000_000_000 })),
      ...extraTests.map((test, index) => ({ rootId: b, path: test.path, contentHash: 'he' + index, language: 'typescript', size: 10, modifiedAt: 4_000_000_000_000 })),
    ],
    nodes: [
      node(a, 'src/shared.ts:1:0', 'parse', 'src/shared.ts', 1),
      node(a, 'src/entry.ts:5:0', 'runA', 'src/entry.ts', 5),
      node(b, 'src/shared.ts:1:0', 'parse', 'src/shared.ts', 1),
      node(b, 'src/app.ts:5:0', 'runB', 'src/app.ts', 5),
      node(b, 'src/app.ts:10:0', 'handler', 'src/app.ts', 10),
      node(b, 'src/app.test.ts:1:0', 'appTest', 'src/app.test.ts', 1),
      ...extraTests.map(test => node(b, test.path + ':1:0', test.name, test.path, 1)),
      node(a, 'src/entity/UserA.ts:1:0', 'UserA', 'src/entity/UserA.ts', 1, 'class'),
      node(a, 'src/entity/UserA.ts:3:0', 'idA', 'src/entity/UserA.ts', 3, 'field'),
      node(b, 'src/entity/UserB.ts:1:0', 'UserB', 'src/entity/UserB.ts', 1, 'class'),
      node(b, 'src/entity/UserB.ts:3:0', 'idB', 'src/entity/UserB.ts', 3, 'field'),
      node(b, 'src/entity/UserB.ts:6:0', 'OrderB', 'src/entity/UserB.ts', 6, 'class'),
      node(b, 'src/entity/UserB.ts:8:0', 'orderId', 'src/entity/UserB.ts', 8, 'field'),
      node(null, 'table:default:users', 'users', '', 0, 'table'),
      node(null, 'table:default:orders', 'orders', '', 0, 'table'),
      node(null, 'column:default:users.id', 'id', '', 0, 'column', { decorators: ['ddl'] }),
      node(null, 'column:default:users.missing', 'missing', '', 0, 'column', { decorators: ['ddl'] }),
      node(null, 'column:default:orders.id', 'id', '', 0, 'column', { decorators: ['ddl'] }),
    ],
    edges: [
      edge(a, 'src/entry.ts:5:0', a, 'src/shared.ts:1:0', 'calls', 6),
      edge(b, 'src/app.ts:5:0', b, 'src/shared.ts:1:0', 'calls', 6),
      edge(b, 'src/app.ts:5:0', a, 'src/shared.ts:1:0', 'calls', 7),
      edge(b, 'src/app.ts:10:0', b, 'src/app.ts:5:0', 'calls', 11),
      edge(b, 'src/app.test.ts:1:0', b, 'src/app.ts:5:0', 'calls', 2),
      ...extraTests.map((test, index) => edge(b, test.path + ':1:0', b, 'src/app.ts:5:0', 'calls', 2 + index)),
      edge(a, 'src/entity/UserA.ts:1:0', null, 'table:default:users', 'maps', 2),
      edge(b, 'src/entity/UserB.ts:1:0', null, 'table:default:users', 'maps', 2),
      edge(a, 'src/entity/UserA.ts:3:0', null, 'column:default:users.id', 'maps', 3),
      edge(b, 'src/entity/UserB.ts:3:0', null, 'column:default:users.id', 'maps', 3),
      edge(b, 'src/entity/UserB.ts:6:0', null, 'table:default:orders', 'maps', 7),
      edge(b, 'src/entity/UserB.ts:8:0', null, 'column:default:orders.id', 'maps', 8),
      edge(null, 'table:default:users', null, 'column:default:users.id', 'defines', 1),
      edge(null, 'table:default:orders', null, 'column:default:orders.id', 'defines', 1),
      edge(null, 'table:default:users', null, 'column:default:users.missing', 'defines', 1),
    ],
    testFiles: [{ rootId: b, path: 'src/app.test.ts' }, ...extraTests.map(test => ({ rootId: b, path: test.path }))],
    testNodes: [id(b, 'src/app.test.ts:1:0'), ...extraTests.map(test => test.nodeId)],
    unresolved: [
      { rootId: a, source: id(a, 'src/entry.ts:5:0'), filePath: 'src/entry.ts', calleeName: 'ExternalA', line: 7, col: 1, likelyExternal: true },
      { rootId: b, source: id(b, 'src/app.ts:5:0'), filePath: 'src/app.ts', calleeName: 'InternalB', line: 8, col: 1, likelyExternal: false },
    ],
    dataGaps: [
      { rootId: a, kind: 'dynamic_table_name', filePath: 'src/entry.ts', detail: 'gap A', database: 'default', dialect: 'mysql' },
      { rootId: b, kind: 'dynamic_table_name', filePath: 'src/app.ts', detail: 'gap B', database: 'default', dialect: 'mysql' },
      { rootId: null, kind: 'unsupported_sql_statement', filePath: 'db/schema.sql', detail: 'global gap', database: 'default', dialect: 'generic' },
    ],
    issues: [],
    filesMinified: [],
    indexedAt: 100,
  }
  await writeWorkspaceGraph(database, input)
  return { scope, roots: [normalizedA, normalizedB], rootIds: [a, b] }
}

describe('schema-v5 workspace relations, overview and mapping', () => {
  it('traverses callers and callees across roots without pruning by the seed root', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const callers = relations(db, { operation: 'callers', scope: fixture.scope, root: 'backend', symbol: 'parse', limit: 10 })
      expect(callers.subject).toMatchObject({ rootLabel: 'backend', name: 'parse' })
      expect(callers.relations.map(entry => [entry.node.name, entry.node.rootLabel]).sort()).toEqual([['runA', 'backend'], ['runB', 'frontend']])
      expect(callers.scope?.graphId).toBe(fixture.scope.graphId)
      const callees = relations(db, { operation: 'callees', scope: fixture.scope, root: 'frontend', symbol: 'runB', limit: 10 })
      expect(callees.subject).toMatchObject({ rootLabel: 'frontend' })
      expect(callees.relations.map(entry => entry.node.rootLabel).sort()).toEqual(['backend', 'frontend'])
      expect(callees.relations.every(entry => entry.node.rootId !== undefined)).toBe(true)
    } finally { pool.close() }
  })

  it('reports cross-root impact and tests with root-stamped entries and subject', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const impactWalk = (origin: CodegraphNodeId, depth: number) => walkImpact(db, origin, depth, 20000)
      const result = impact(db, { operation: 'impact', scope: fixture.scope, root: 'backend', symbol: 'parse', depth: 3, limit: 20 }, impactWalk)
      expect(result.subject).toMatchObject({ name: 'parse', rootLabel: 'backend' })
      expect(result.entries.map(entry => [entry.node.name, entry.node.rootLabel, entry.distance]).sort())
        .toEqual([['appTest', 'frontend', 2], ['handler', 'frontend', 2], ['runA', 'backend', 1], ['runB', 'frontend', 1]])
      expect(result.entries.find(entry => entry.node.name === 'handler')?.path.map(hop => hop.node.rootLabel)).toEqual(['backend', 'frontend', 'frontend'])
      const dependents = tests(db, { operation: 'tests', scope: fixture.scope, root: 'backend', symbol: 'parse', depth: 4, limit: 10 }, impactWalk)
      expect(dependents.tests.map(entry => [entry.node.name, entry.node.rootLabel])).toEqual([['appTest', 'frontend']])
      expect(dependents.tests[0]?.node.isTest).toBe(true)
      expect(dependents.scope?.kind).toBe('graph')
    } finally { pool.close() }
  })

  it('keeps full pre-limit production and test counts on limited workspace impact, changed and review answers', async () => {
    const fixture = await createFixture(2)
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const impactWalk = (origin: CodegraphNodeId, depth: number) => walkImpact(db, origin, depth, 20000)

      const fullImpact = impact(db, { operation: 'impact', scope: fixture.scope, root: 'backend', symbol: 'parse', depth: 3, limit: 20 }, impactWalk)
      expect(fullImpact.entries).toHaveLength(6)
      expect(fullImpact).toMatchObject({ total: 6, truncated: false, productionCount: 3, testCount: 3 })
      const cappedImpact = impact(db, { operation: 'impact', scope: fixture.scope, root: 'backend', symbol: 'parse', depth: 3, limit: 1 }, impactWalk)
      expect(cappedImpact.entries).toEqual(fullImpact.entries.slice(0, 1))
      expect(cappedImpact).toMatchObject({ total: 6, truncated: true, productionCount: 3, testCount: 3 })

      const changedRequest = {
        operation: 'changed' as const, scope: fixture.scope,
        workspaceFiles: [{ rootId: fixture.rootIds[0], path: 'src/shared.ts' }],
        depth: 3,
      }
      const workspace = workspaceFor(db, changedRequest)
      const fullChanged = await changedAsync(db, { ...changedRequest, limit: 20 }, impactWalk, workspace)
      expect(fullChanged.entries).toHaveLength(6)
      expect(fullChanged).toMatchObject({ total: 6, truncated: false, productionCount: 3, testCount: 3 })
      const cappedChanged = await changedAsync(db, { ...changedRequest, limit: 1 }, impactWalk, workspace)
      expect(cappedChanged.entries).toEqual(fullChanged.entries.slice(0, 1))
      expect(cappedChanged).toMatchObject({ total: 6, truncated: true, productionCount: 3, testCount: 3 })

      const reviewRequest = {
        operation: 'review' as const, scope: fixture.scope,
        workspaceFiles: [{ rootId: fixture.rootIds[0], path: 'src/shared.ts', spans: [{ start: 1, end: 1 }] }],
        depth: 3,
      }
      const workspaceReview = workspaceFor(db, reviewRequest)
      const fullReview = review(db, { ...reviewRequest, limit: 20 }, impactWalk, workspaceReview)
      expect(fullReview.entries).toHaveLength(2)
      expect(fullReview.tests).toHaveLength(3)
      expect(fullReview).toMatchObject({
        total: 2, truncated: false, testsTotal: 3, testsTruncated: false, productionCount: 2, testCount: 3,
      })
      const cappedReview = review(db, { ...reviewRequest, limit: 1 }, impactWalk, workspaceReview)
      expect(cappedReview.entries).toEqual(fullReview.entries.slice(0, 1))
      expect(cappedReview.tests).toEqual(fullReview.tests.slice(0, 1))
      expect(cappedReview).toMatchObject({
        total: 2, truncated: true, testsTotal: 3, testsTruncated: true, productionCount: 2, testCount: 3,
      })
    } finally { pool.close() }
  })

  it('keeps explain root fields and reports ambiguous trace candidates from several roots', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const impactWalk = (origin: CodegraphNodeId, depth: number) => walkImpact(db, origin, depth, 20000)
      const briefing = explain(db, { operation: 'explain', scope: fixture.scope, root: 'backend', symbol: 'parse', depth: 4, limit: 10 }, impactWalk)
      expect(briefing.subject).toMatchObject({ rootLabel: 'backend' })
      expect(briefing.callers.map(entry => [entry.node.name, entry.node.rootLabel]).sort()).toEqual([['runA', 'backend'], ['runB', 'frontend']])
      expect(briefing.tests?.map(entry => [entry.node.name, entry.node.rootLabel])).toEqual([['appTest', 'frontend']])
      const traceWalk = (from: CodegraphNodeId, to: CodegraphNodeId, maxDepth: number, maxPaths: number) => walkTrace(db, from, to, maxDepth, maxPaths, 20000)
      const ambiguous = trace(db, { operation: 'trace', scope: fixture.scope, from: 'parse', to: 'handler', maxDepth: 4, maxPaths: 5 }, traceWalk)
      expect(ambiguous).toMatchObject({ ambiguous: true, from: null, paths: [] })
      expect(ambiguous.fromCandidates.map(candidate => candidate.rootLabel).sort()).toEqual(['backend', 'frontend'])
      expect(ambiguous.to?.rootLabel).toBe('frontend')
    } finally { pool.close() }
  })

  it('traces a cross-root path by node ids and stamps every hop', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const traceWalk = (from: CodegraphNodeId, to: CodegraphNodeId, maxDepth: number, maxPaths: number) => walkTrace(db, from, to, maxDepth, maxPaths, 20000)
      const [a, b] = fixture.rootIds
      const result = trace(db, {
        operation: 'trace', scope: fixture.scope,
        from: `${b}:src/app.ts:10:0`, to: `${a}:src/shared.ts:1:0`,
        maxDepth: 4, maxPaths: 5,
      }, traceWalk)
      expect(result.ambiguous).toBe(false)
      expect(result.paths).toHaveLength(1)
      expect(result.paths[0]?.map(hop => [hop.node.name, hop.node.rootLabel])).toEqual([
        ['handler', 'frontend'], ['runB', 'frontend'], ['parse', 'backend'],
      ])
      expect(result.paths[0]?.every(hop => hop.node.rootId !== undefined)).toBe(true)
      expect(result.scope?.graphId).toBe(fixture.scope.graphId)
    } finally { pool.close() }
  })

  it('aggregates overview globally and per root with cross-root edge accounting', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const all = overview(db, { operation: 'overview', scope: fixture.scope, limit: 20 })
      expect(all).toMatchObject({
        symbolScope: 'production', testMetadata: true, graphFiles: 6, graphNodes: 17, graphEdges: 14,
        files: 5, symbols: 16, exported: 13,
      })
      expect(all.scope).toMatchObject({ kind: 'graph', graphId: fixture.scope.graphId, partial: false })
      const legacyAlias = all as unknown as { workspaceScope?: { graphId?: string } }
      expect(legacyAlias.workspaceScope?.graphId).toBe(fixture.scope.graphId)
      expect(all.root).toBeUndefined()
      expect(all.crossRootEdgesExcluded).toBeUndefined()
      expect(all.modules.map(entry => [entry.rootLabel ?? null, entry.module, entry.files, entry.symbols])).toEqual([
        ['backend', 'src', 3, 4],
        ['frontend', 'src', 2, 7],
        [null, '.', 0, 5],
      ])
      expect(all.hubTotal).toBe(16)
      expect(all.hubs.every(hub => hub.rootId !== undefined || hub.filePath === '')).toBe(true)
      expect(all.tests).toEqual({ files: 1, symbols: 1, productionTargets: 1, edges: 1 })
      expect(all.unresolvedTotal).toBe(2)
      expect(all.unresolvedLikelyInternal).toBe(1)
      const backend = overview(db, { operation: 'overview', scope: fixture.scope, root: 'backend', limit: 20 })
      expect(backend).toMatchObject({
        graphFiles: 3, graphNodes: 4, graphEdges: 1, files: 3, symbols: 4, exported: 3,
        root: { rootId: fixture.rootIds[0], rootLabel: 'backend' }, crossRootEdgesExcluded: 3,
      })
      expect(backend.modules.map(entry => [entry.rootLabel, entry.module, entry.files, entry.symbols])).toEqual([['backend', 'src', 3, 4]])
      expect(backend.hubs.map(hub => hub.name).sort()).toEqual(['UserA', 'idA', 'parse', 'runA'])
      expect(backend.tests).toEqual({ files: 0, symbols: 0, productionTargets: 0, edges: 0 })
      expect(backend.unresolvedTotal).toBe(1)
      expect(backend.unresolvedLikelyInternal).toBe(0)
      const frontend = overview(db, { operation: 'overview', scope: fixture.scope, root: 'frontend', limit: 20 })
      expect(frontend).toMatchObject({
        graphFiles: 3, graphNodes: 8, graphEdges: 3, files: 2, symbols: 7, exported: 5,
        root: { rootId: fixture.rootIds[1], rootLabel: 'frontend' }, crossRootEdgesExcluded: 5,
      })
      expect(frontend.modules.map(entry => [entry.rootLabel, entry.module, entry.files, entry.symbols])).toEqual([['frontend', 'src', 2, 7]])
      expect(frontend.tests).toEqual({ files: 1, symbols: 1, productionTargets: 1, edges: 1 })
      expect(frontend.unresolvedTotal).toBe(1)
      expect(frontend.unresolvedLikelyInternal).toBe(1)
    } finally { pool.close() }
  })

  it('uses the incoming-first hub plan for a full page and falls back for zero-incoming nodes', async () => {
    const fixture = await createFixture(2)
    const frontendId = fixture.rootIds[1]
    // Make a test symbol rank on the first hub page as well, so the bounded path proves it both
    // preserves the test flag and counts outgoing edges from a test node.
    const raw = new DatabaseSync(workspaceGraphPaths(fixture.scope.storeDir, fixture.scope.graphId).database)
    try {
      const insert = raw.prepare('INSERT INTO edges (source, target, kind, metadata, line, col, provenance) VALUES (?, ?, ?, ?, ?, ?, ?)')
      for (let index = 0; index < 4; index += 1) {
        insert.run(frontendId + ':src/app.ts:10:0', frontendId + ':src/app.test.ts:1:0', 'calls', null, 2 + index, 0, 'indexer')
      }
    } finally { raw.close() }
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const statements: string[] = []
      const probe = new Proxy(db, {
        get(target, property) {
          if (property === 'prepare') return (sql: string) => { statements.push(sql); return target.prepare(sql) }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as typeof db
      const page = overview(probe, { operation: 'overview', scope: fixture.scope, includeTests: true, limit: 2 })
      expect(page.hubs.map(hub => ({
        name: hub.name, kind: hub.kind, root: hub.rootLabel, incoming: hub.incoming,
        incomingCalls: hub.incomingCalls, outgoing: hub.outgoing, isTest: hub.isTest,
      }))).toEqual([
        { name: 'appTest', kind: 'function', root: 'frontend', incoming: 4, incomingCalls: 4, outgoing: 1, isTest: true },
        { name: 'runB', kind: 'function', root: 'frontend', incoming: 4, incomingCalls: 4, outgoing: 2, isTest: undefined },
      ])
      // A full page ranks incoming edges and applies LIMIT before asking for outgoing degrees.
      // It must not regress to the two-sided scoped_nodes CTE that counted every node's outgoing
      // edges before sorting. These are deterministic plan/text checks, not wall-clock thresholds.
      expect(statements.some(sql => sql.includes('WITH scoped_nodes AS'))).toBe(false)
      const incomingSql = statements.find(sql => sql.includes('GROUP BY e.target') && sql.includes('LIMIT ?'))
      const outgoingSql = statements.find(sql => sql.includes('e.source IN ('))
      expect(incomingSql).toBeDefined()
      expect(outgoingSql).toBeDefined()
      const plan = (sql: string): string[] => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => String(row['detail']))
      expect(plan(incomingSql!)).toEqual(expect.arrayContaining([expect.stringContaining('USING INDEX idx_edges_target_kind')]))
      expect(plan(incomingSql!).some(detail => detail.includes('MATERIALIZE'))).toBe(false)
      expect(plan(outgoingSql!)).toEqual(expect.arrayContaining([expect.stringContaining('USING INDEX idx_edges_source_kind')]))
      // A page larger than the number of nodes with incoming edges still returns every symbol,
      // including zero-incoming nodes in the established qualified-name order, via the fallback.
      statements.length = 0
      const complete = overview(probe, { operation: 'overview', scope: fixture.scope, includeTests: true, limit: 20 })
      expect(complete.hubs).toHaveLength(19)
      expect(complete.hubs.some(hub => hub.incoming === 0)).toBe(true)
      expect(statements.some(sql => sql.includes('WITH scoped_nodes AS'))).toBe(true)
    } finally { pool.close() }
  })

  it('merges SQL logical tables across roots and filters only the source facts by root', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const all = mapping(db, { operation: 'mapping', scope: fixture.scope, limit: 10 })
      expect(all.scope?.graphId).toBe(fixture.scope.graphId)
      expect(all.tables.map(table => table.table)).toEqual(['orders', 'users'])
      const users = all.tables.find(table => table.table === 'users')!
      expect(users.entities.map(entity => [entity.entityName, entity.rootLabel]).sort()).toEqual([['UserA', 'backend'], ['UserB', 'frontend']])
      const userIdColumn = users.columns.find(column => column.column === 'id')!
      expect(userIdColumn.fields.map(field => [field.fieldName, field.rootLabel]).sort()).toEqual([['idA', 'backend'], ['idB', 'frontend']])
      expect(all.issues.map(issue => issue.kind)).toEqual(['sql_column_without_entity'])
      expect(all.issues[0]).toMatchObject({ column: 'missing' })
      expect(all.issues[0]).not.toHaveProperty('rootId')
      expect(all.gaps.map(gap => [gap.detail, gap.rootLabel]).sort()).toEqual([['gap A', 'backend'], ['gap B', 'frontend'], ['global gap', undefined]].sort())
      const backend = mapping(db, { operation: 'mapping', scope: fixture.scope, root: 'backend', limit: 10 })
      expect(backend.scope?.kind).toBe('graph')
      expect(backend.tables.map(table => table.table)).toEqual(['orders', 'users'])
      const backendUsers = backend.tables.find(table => table.table === 'users')!
      expect(backendUsers.entities.map(entity => [entity.entityName, entity.rootLabel])).toEqual([['UserA', 'backend']])
      expect(backendUsers.columns.find(column => column.column === 'id')?.fields.map(field => [field.fieldName, field.rootLabel])).toEqual([['idA', 'backend']])
      const backendOrders = backend.tables.find(table => table.table === 'orders')!
      expect(backendOrders.entities).toEqual([])
      expect(backendOrders.columns[0]?.fields).toEqual([])
      // users.missing has no mapped field in any root and stays reported; orders.id is only mapped
      // from another root and must not be mislabeled as missing under the backend filter.
      expect(backend.issues.map(issue => issue.column)).toEqual(['missing'])
      expect(backend.gaps.map(gap => [gap.detail, gap.rootLabel]).sort()).toEqual([['gap A', 'backend'], ['global gap', undefined]].sort())
      const frontend = mapping(db, { operation: 'mapping', scope: fixture.scope, root: 'frontend', limit: 10 })
      expect(frontend.tables.find(table => table.table === 'orders')?.entities.map(entity => [entity.entityName, entity.rootLabel])).toEqual([['OrderB', 'frontend']])
      expect(frontend.tables.find(table => table.table === 'orders')?.columns[0]?.fields.map(field => [field.fieldName, field.rootLabel])).toEqual([['orderId', 'frontend']])
      expect(frontend.issues.map(issue => issue.column)).toEqual(['missing'])
      expect(frontend.gaps.map(gap => [gap.detail, gap.rootLabel]).sort()).toEqual([['gap B', 'frontend'], ['global gap', undefined]].sort())
      const byEntity = mapping(db, { operation: 'mapping', scope: fixture.scope, symbol: 'UserB', limit: 10 })
      expect(byEntity.tables.map(table => table.table)).toEqual(['users'])
      expect(() => mapping(db, { operation: 'mapping', scope: fixture.scope, root: 'missing', limit: 10 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
    } finally { pool.close() }
  })

  it('returns root-stamped unresolved sites and enforces path root selection', async () => {
    const fixture = await createFixture()
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(fixture.scope)
      const all = unresolved(db, { operation: 'unresolved', scope: fixture.scope, limit: 10 })
      expect(all.total).toBe(2)
      expect(all.likelyInternalTotal).toBe(1)
      expect(all.sites.map(site => [site.name, site.rootLabel, site.likelyExternal])).toEqual([
        ['InternalB', 'frontend', false],
        ['ExternalA', 'backend', true],
      ])
      expect(all.scope?.kind).toBe('graph')
      const one = unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'frontend', limit: 10 })
      expect(one.total).toBe(1)
      expect(one.sites[0]).toMatchObject({ name: 'InternalB', rootLabel: 'frontend' })
      expect(() => unresolved(db, { operation: 'unresolved', scope: fixture.scope, path: 'src/app.ts', limit: 10 }))
        .toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
      const scoped = unresolved(db, { operation: 'unresolved', scope: fixture.scope, root: 'frontend', path: 'src/app.ts', limit: 10 })
      expect(scoped.total).toBe(1)
    } finally { pool.close() }
  })
  it('groups overview modules by root label, then symbols desc and module asc, with full totals under a limit', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cg-v5-overview-order-'))
    dirs.push(base)
    const rootOnAlphaPath = join(base, 'alpha-root')
    const rootOnZetaPath = join(base, 'zeta-root')
    await mkdir(rootOnAlphaPath, { recursive: true })
    await mkdir(rootOnZetaPath, { recursive: true })
    const normalizedA = normalizeRootPath(rootOnAlphaPath)
    const normalizedZ = normalizeRootPath(rootOnZetaPath)
    const zetaId = workspaceRootId(normalizedA)
    const alphaId = workspaceRootId(normalizedZ)
    const storeDir = join(base, 'store')
    const graphId = workspaceGraphId([alphaId, zetaId])
    const scope: CodegraphScope = { roots: [normalizedA, normalizedZ], graphId, storeDir }
    // Position/input order deliberately puts zeta first; label order must put alpha first.
    const roots = [
      { rootId: zetaId, path: normalizedA, label: 'zeta', position: 0, available: true },
      { rootId: alphaId, path: normalizedZ, label: 'alpha', position: 1, available: true },
    ]
    const files = [
      ...['zzz/a.ts', 'mmm/a.ts', 'aaa/a.ts', 'root.ts'].map(path => ({ rootId: zetaId, path, contentHash: 'z' + path, language: 'typescript', size: 1, modifiedAt: 1 })),
      ...['two/a.ts', 'one/a.ts'].map(path => ({ rootId: alphaId, path, contentHash: 'a' + path, language: 'typescript', size: 1, modifiedAt: 1 })),
    ]
    const nodes: WorkspaceNodeRow[] = [
      ...['zzz/a.ts', 'mmm/a.ts', 'aaa/a.ts', 'root.ts'].flatMap(path => {
        const count = path === 'zzz/a.ts' ? 3 : path.startsWith('aaa/') || path.startsWith('mmm/') ? 2 : 1
        return Array.from({ length: count }, (_, index) => makeNode(zetaId, path + ':' + (index + 1) + ':0', path + 'Fn' + index, path, index + 1))
      }),
      ...['two/a.ts', 'one/a.ts'].flatMap(path => {
        const count = path.startsWith('two/') ? 2 : 1
        return Array.from({ length: count }, (_, index) => makeNode(alphaId, path + ':' + (index + 1) + ':0', path + 'Fn' + index, path, index + 1))
      }),
      makeNode(null, 'table:default:gl_table', 'gl_table', '', 0, 'table'),
      makeNode(null, 'column:default:gl_table.id', 'id', '', 0, 'column'),
    ]
    const database = workspaceGraphPaths(storeDir, graphId).database
    await writeWorkspaceGraph(database, {
      graphId, roots, files, nodes, edges: [], unresolved: [], dataGaps: [], issues: [], filesMinified: [], indexedAt: 10,
    } as WorkspaceWriteInput)
    const pool = new GraphPool(4)
    try {
      const db = pool.acquireWorkspace(scope)
      const all = overview(db, { operation: 'overview', scope, limit: 20 })
      expect(all.scope).toMatchObject({ kind: 'graph', graphId, legacy: false, partial: false })
      expect(all.modules.map(entry => [entry.rootLabel ?? null, entry.module, entry.symbols])).toEqual([
        ['alpha', 'two', 2],
        ['alpha', 'one', 1],
        ['zeta', 'zzz', 3],
        ['zeta', 'aaa', 2],
        ['zeta', 'mmm', 2],
        ['zeta', '.', 1],
        [null, '.', 2],
      ])
      expect(all.modules.map(entry => entry.rootLabel ?? null)).toEqual(['alpha', 'alpha', 'zeta', 'zeta', 'zeta', 'zeta', null])
      const limited = overview(db, { operation: 'overview', scope, limit: 3 })
      expect(limited.modules).toEqual(all.modules.slice(0, 3))
      expect(limited.modulesTruncated).toBe(true)
      expect(limited.moduleTotal).toBe(all.modules.length)
      const onlyZeta = overview(db, { operation: 'overview', scope, root: 'zeta', limit: 20 })
      expect(onlyZeta.modules.map(entry => [entry.rootLabel, entry.module, entry.symbols])).toEqual([
        ['zeta', 'zzz', 3],
        ['zeta', 'aaa', 2],
        ['zeta', 'mmm', 2],
        ['zeta', '.', 1],
      ])
    } finally { pool.close() }
  })
})
