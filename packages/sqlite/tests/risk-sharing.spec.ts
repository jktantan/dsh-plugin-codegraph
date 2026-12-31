/**
 * Request-scoped risk sharing: one query reads test-node membership in bounded batches and
 * walks each distinct caller at most once, while every answer stays identical to the previous
 * per-caller algorithm and a cancellation still aborts the whole request.
 */
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CodegraphError, CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { databasePath, openGraph } from '../src/database.ts'
import { changed, explain, impact, review, tests as testsQuery } from '../src/queries.ts'
import { walkImpact } from '../src/traverse.ts'
import type { ImpactWalk } from '../src/traverse.ts'
import { seedProject } from './fixture.ts'
import type { Seed } from './fixture.ts'

type NodeId = Parameters<typeof walkImpact>[1]
interface RecordedSql { readonly sql: string; readonly params: readonly unknown[] }
const roots: string[] = []
const dbs: DatabaseSync[] = []
afterEach(async () => {
  for (const db of dbs.splice(0)) { try { db.close() } catch {} }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function openSeed(seed: Seed): Promise<{ root: string; db: DatabaseSync }> {
  const root = await seedProject(seed)
  roots.push(root)
  const db = openGraph(root)
  dbs.push(db)
  return { root, db }
}

function traced<T>(db: DatabaseSync, run: (queryDb: DatabaseSync) => T): { result: T; calls: RecordedSql[] } {
  const calls: RecordedSql[] = []
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (sql: string) => {
          const statement = (target as unknown as { prepare(sql: string): object }).prepare(sql)
          return new Proxy(statement, {
            get(st, key) {
              const value = Reflect.get(st, key, st) as unknown
              if (key === 'all' || key === 'get') {
                return (...params: unknown[]) => {
                  calls.push({ sql, params })
                  return (value as (...args: unknown[]) => unknown).apply(st, params)
                }
              }
              return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(st) : value
            },
          })
        }
      }
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  }) as unknown as DatabaseSync
  return { result: run(proxy), calls }
}

function countingWalk(db: DatabaseSync, defaultBudget = 2000): {
  walk: ImpactWalk
  calls: Array<{ origin: string; depth: number; budget: number | undefined }>
} {
  const calls: Array<{ origin: string; depth: number; budget: number | undefined }> = []
  const walk: ImpactWalk = (origin, depth, budget) => {
    calls.push({ origin: String(origin), depth, budget })
    return walkImpact(db, origin, depth, budget ?? defaultBudget)
  }
  return { walk, calls }
}

/** The pre-sharing algorithm: ask test_nodes once per walked result, caller by caller. */
function legacyTestNodeIds(db: DatabaseSync, ids: readonly NodeId[]): Set<string> {
  const tests = new Set<string>()
  const uniqueIds = [...new Set(ids.map(id => String(id)))]
  for (let offset = 0; offset < uniqueIds.length; offset += 500) {
    const chunk = uniqueIds.slice(offset, offset + 500)
    const found = db.prepare(`SELECT node_id FROM test_nodes WHERE node_id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as Array<Record<string, unknown>>
    for (const row of found) {
      if (typeof row['node_id'] !== 'string') throw new Error('malformed test_nodes fixture')
      tests.add(row['node_id'])
    }
  }
  return tests
}

function referenceRisk(db: DatabaseSync, subjectId: string, depth: number, defaultBudget = 2000) {
  const hitRef = walkImpact(db, CodegraphNodeId(subjectId), depth, defaultBudget)
  const subjectTests = legacyTestNodeIds(db, hitRef.hits.map(hit => hit.node))
  const counts = { directProduction: 0, transitiveProduction: 0, directTests: 0, transitiveTests: 0 }
  for (const hit of hitRef.hits) {
    const direct = hit.distance === 1
    if (subjectTests.has(String(hit.node))) {
      if (direct) counts.directTests += 1
      else counts.transitiveTests += 1
    } else if (direct) {
      counts.directProduction += 1
    } else {
      counts.transitiveProduction += 1
    }
  }
  const directCallers = hitRef.hits
    .filter(hit => hit.distance === 1 && !subjectTests.has(String(hit.node)))
    .map(hit => hit.node)
  let checked = 0
  let withoutTest = 0
  let gapExhausted = false
  for (const caller of directCallers.slice(0, 20)) {
    const result = walkImpact(db, caller, depth, 1000)
    const callerTests = legacyTestNodeIds(db, result.hits.map(hit => hit.node))
    if (callerTests.size > 0) checked += 1
    else if (result.exhausted) gapExhausted = true
    else { checked += 1; withoutTest += 1 }
  }
  return {
    hits: hitRef.hits,
    exhausted: hitRef.exhausted,
    testCount: subjectTests.size,
    productionCount: hitRef.hits.length - subjectTests.size,
    counts,
    directCallers,
    risk: {
      testMetadata: true,
      exported: true,
      ...counts,
      indexedTests: counts.directTests + counts.transitiveTests,
      directCallersWithoutIndexedTest: withoutTest,
      directCallersChecked: checked,
      walkExhausted: hitRef.exhausted || gapExhausted,
      unresolvedLikelyInternal: null,
    },
  }
}

function manyCallersSeed(count: number): Seed {
  const nodes: NonNullable<Seed['nodes']> = [
    { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', startLine: 10, endLine: 20, isExported: true },
  ]
  const edges: NonNullable<Seed['edges']> = []
  for (let index = 0; index < count; index += 1) {
    const caller = `fn:caller${index}`
    const test = `fn:test${index}`
    nodes.push({ id: caller, kind: 'function', name: `caller${index}`, filePath: 'src/app.ts', startLine: index + 1, endLine: index + 2 })
    nodes.push({ id: test, kind: 'function', name: `test${index}`, filePath: 'tests/lib.test.ts', startLine: index + 1, endLine: index + 2, isTest: true })
    edges.push({ source: caller, target: 'fn:target', kind: 'calls', line: index + 1 })
    edges.push({ source: test, target: caller, kind: 'calls', line: index + 1 })
  }
  return {
    nodes,
    edges,
    files: [
      { path: 'src/lib.ts', nodeCount: 1 },
      { path: 'src/app.ts', nodeCount: count },
      { path: 'tests/lib.test.ts', isTest: true, nodeCount: count },
    ],
  }
}

/** Bulk-add callers, their tests, and call edges in one transaction so the 500-id batch test stays fast. */
function addCallers(root: string, count: number): void {
  const writer = new DatabaseSync(databasePath(root))
  try {
    writer.exec('BEGIN IMMEDIATE')
    const insertNode = writer.prepare(`INSERT INTO nodes
      (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, updated_at)
      VALUES (?, 'function', ?, ?, ?, 'typescript', ?, ?, 0, 0, 1)`)
    const insertEdge = writer.prepare("INSERT INTO edges (source, target, kind, line, col) VALUES (?, ?, 'calls', ?, 0)")
    const insertTest = writer.prepare('INSERT INTO test_nodes (node_id) VALUES (?)')
    for (let index = 0; index < count; index += 1) {
      const caller = `fn:caller${index}`
      const test = `fn:test${index}`
      insertNode.run(caller, `caller${index}`, `caller${index}`, 'src/app.ts', index + 1, index + 2)
      insertNode.run(test, `test${index}`, `test${index}`, 'tests/lib.test.ts', index + 1, index + 2)
      insertEdge.run(caller, 'fn:target', index + 1)
      insertEdge.run(test, caller, index + 1)
      insertTest.run(test)
    }
    writer.exec('COMMIT')
  } finally { writer.close() }
}

function mixedRiskSeed(): Seed {
  const nodes: NonNullable<Seed['nodes']> = [
    { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', startLine: 10, endLine: 20, isExported: true },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `fn:p${index}`, kind: 'function', name: `p${index}`, filePath: 'src/app.ts', startLine: index + 1, endLine: index + 2,
    })),
    { id: 'fn:w3', kind: 'function', name: 'w3', filePath: 'src/app.ts', startLine: 20, endLine: 22 },
    { id: 'fn:w4', kind: 'function', name: 'w4', filePath: 'src/app.ts', startLine: 24, endLine: 26 },
    { id: 'fn:t0', kind: 'function', name: 't0', filePath: 'tests/lib.test.ts', startLine: 1, endLine: 3, isTest: true },
    { id: 'fn:t1', kind: 'function', name: 't1', filePath: 'tests/lib.test.ts', startLine: 5, endLine: 7, isTest: true },
    { id: 'fn:t4', kind: 'function', name: 't4', filePath: 'tests/lib.test.ts', startLine: 9, endLine: 11, isTest: true },
    { id: 'fn:dt', kind: 'function', name: 'dt', filePath: 'tests/lib.test.ts', startLine: 13, endLine: 15, isTest: true },
  ]
  const edges: NonNullable<Seed['edges']> = [
    ...Array.from({ length: 6 }, (_, index) => ({ source: `fn:p${index}`, target: 'fn:target', kind: 'calls', line: index + 3 })),
    { source: 'fn:dt', target: 'fn:target', kind: 'calls', line: 14 },
    { source: 'fn:t0', target: 'fn:p0', kind: 'calls', line: 2 },
    { source: 'fn:t1', target: 'fn:p1', kind: 'calls', line: 6 },
    { source: 'fn:w3', target: 'fn:p3', kind: 'calls', line: 21 },
    { source: 'fn:w4', target: 'fn:p4', kind: 'calls', line: 25 },
    { source: 'fn:t4', target: 'fn:w4', kind: 'calls', line: 10 },
  ]
  return {
    nodes,
    edges,
    files: [
      { path: 'src/lib.ts', nodeCount: 1 },
      { path: 'src/app.ts', nodeCount: 8 },
      { path: 'tests/lib.test.ts', isTest: true, nodeCount: 4 },
    ],
  }
}

describe('request-scoped risk sharing', () => {
  it('reads test membership in batches shared by counts, the subject, and every direct caller', async () => {
    const { root, db } = await openSeed(manyCallersSeed(0))
    addCallers(root, 25)
    const counter = countingWalk(db)
    const trace = traced(db, queryDb => impact(queryDb, {
      operation: 'impact', projectRoot: root, symbol: 'target', depth: 1, limit: 3,
    }, counter.walk))
    const testQueries = trace.calls.filter(call => call.sql.includes('WHERE node_id IN'))
    // Old per-caller reads: 1 subject split + 1 subject risk + 20 gap walks = 22 queries.
    expect(testQueries.map(call => call.params.length)).toEqual([25, 20])
    expect(testQueries.every(call => call.sql.includes('WHERE node_id IN'))).toBe(true)
    expect(counter.calls.map(call => [call.origin, call.budget])).toEqual([
      ['fn:target', undefined],
      ...Array.from({ length: 20 }, (_, index) => [`fn:caller${index}`, 1000]),
    ])
    expect(trace.result.total).toBe(25)
    expect(trace.result.entries).toHaveLength(3)
    expect(trace.result.truncated).toBe(true)
    expect(trace.result.productionCount).toBe(25)
    expect(trace.result.testCount).toBe(0)
    expect(trace.result.risk).toEqual({
      testMetadata: true, exported: true, directProduction: 25, transitiveProduction: 0,
      indexedTests: 0, directTests: 0, transitiveTests: 0, directCallersWithoutIndexedTest: 0,
      directCallersChecked: 20, walkExhausted: false, unresolvedLikelyInternal: null,
    })
  })

  it('splits more than 500 unknown test ids into bounded IN clauses without per-caller queries', async () => {
    const { root, db } = await openSeed(manyCallersSeed(0))
    addCallers(root, 501)
    const counter = countingWalk(db)
    const trace = traced(db, queryDb => impact(queryDb, {
      operation: 'impact', projectRoot: root, symbol: 'target', depth: 1, limit: 1,
    }, counter.walk))
    const testQueries = trace.calls.filter(call => call.sql.includes('WHERE node_id IN'))
    // Old reads were 2 split chunks + 2 subject-risk chunks + 20 caller reads = 24 queries.
    expect(testQueries.map(call => call.params.length)).toEqual([500, 1, 20])
    expect(counter.calls).toHaveLength(21)
    expect(trace.result.total).toBe(501)
    expect(trace.result.entries).toHaveLength(1)
    expect(trace.result.truncated).toBe(true)
    expect(trace.result.risk).toEqual({
      testMetadata: true, exported: true, directProduction: 501, transitiveProduction: 0,
      indexedTests: 0, directTests: 0, transitiveTests: 0, directCallersWithoutIndexedTest: 0,
      directCallersChecked: 20, walkExhausted: false, unresolvedLikelyInternal: null,
    })
  }, 10_000)

  it('walks an origin once when an injected walk repeats a direct caller', async () => {
    const { root, db } = await openSeed(manyCallersSeed(1))
    const counter = countingWalk(db)
    const walk: ImpactWalk = (origin, depth, budget) => {
      const result = counter.walk(origin, depth, budget)
      if (String(origin) === 'fn:target' && budget === undefined) {
        return { ...result, hits: [...result.hits, ...result.hits] }
      }
      return result
    }
    const result = impact(db, { operation: 'impact', projectRoot: root, symbol: 'target', depth: 1, limit: 10 }, walk)
    expect(counter.calls.map(call => [call.origin, call.budget])).toEqual([
      ['fn:target', undefined], ['fn:caller0', 1000],
    ])
    expect(result.total).toBe(2)
    expect(result.risk).toMatchObject({
      directProduction: 2, directCallersChecked: 2, directCallersWithoutIndexedTest: 0, walkExhausted: false,
    })
  })

  it('matches the per-caller oracle across risk surfaces with mixed tests, truncation, and review inputs', async () => {
    const { root, db } = await openSeed(mixedRiskSeed())
    const reference = referenceRisk(db, 'fn:target', 5)
    expect(reference.hits).toHaveLength(12)
    expect(reference.testCount).toBe(4)
    expect(reference.productionCount).toBe(8)
    expect(reference.counts).toEqual({ directProduction: 6, transitiveProduction: 2, directTests: 1, transitiveTests: 3 })
    expect(reference.risk).toEqual({
      testMetadata: true, exported: true, directProduction: 6, transitiveProduction: 2,
      indexedTests: 4, directTests: 1, transitiveTests: 3, directCallersWithoutIndexedTest: 3,
      directCallersChecked: 6, walkExhausted: false, unresolvedLikelyInternal: null,
    })

    const impactResult = impact(db, { operation: 'impact', projectRoot: root, symbol: 'target', depth: 5, limit: 2 }, countingWalk(db).walk)
    expect(impactResult.risk).toEqual(reference.risk)
    expect(impactResult.entries).toHaveLength(2)
    expect(impactResult.total).toBe(12)
    expect(impactResult.truncated).toBe(true)
    expect(impactResult.productionCount).toBe(8)
    expect(impactResult.testCount).toBe(4)

    const testsResult = testsQuery(db, { operation: 'tests', projectRoot: root, symbol: 'target', depth: 5, limit: 1 }, countingWalk(db).walk)
    expect(testsResult.risk).toEqual(reference.risk)
    expect(testsResult.tests).toHaveLength(1)
    expect(testsResult.total).toBe(4)
    expect(testsResult.truncated).toBe(true)

    const explainResult = explain(db, { operation: 'explain', projectRoot: root, symbol: 'target', depth: 5, limit: 1 }, countingWalk(db).walk)
    expect(explainResult.risk).toEqual(reference.risk)
    expect(explainResult.callers).toHaveLength(1)
    expect(explainResult.callersTotal).toBe(6)
    expect(explainResult.testCallers).toHaveLength(1)
    expect(explainResult.testCallersTotal).toBe(1)
    expect(explainResult.tests).toHaveLength(1)
    expect(explainResult.testsTotal).toBe(4)
    expect(explainResult.testsTruncated).toBe(true)

    const { exported: _exported, ...sharedRisk } = reference.risk
    const changedRisk = {
      ...sharedRisk, changedSymbols: 1, changedExported: 1, changedProductionSymbols: 1, symbolsWithoutIndexedTest: 0,
    }
    const changedResult = changed(db, {
      operation: 'changed', projectRoot: root, files: ['src/lib.ts'], source: 'files', depth: 5, limit: 1,
    }, countingWalk(db).walk)
    expect(changedResult.risk).toEqual(changedRisk)
    expect(changedResult.entries).toHaveLength(1)
    expect(changedResult.total).toBe(12)
    expect(changedResult.truncated).toBe(true)
    expect(changedResult.productionCount).toBe(8)
    expect(changedResult.testCount).toBe(4)

    const reviewResult = review(db, {
      operation: 'review', projectRoot: root, files: [{ path: 'src/lib.ts', spans: [{ start: 12, end: 14 }] }], depth: 5, limit: 1,
    }, countingWalk(db).walk)
    expect(reviewResult.risk).toEqual(changedRisk)
    expect(reviewResult.entries).toHaveLength(1)
    expect(reviewResult.total).toBe(6)
    expect(reviewResult.truncated).toBe(true)
    expect(reviewResult.tests).toHaveLength(1)
    expect(reviewResult.testsTotal).toBe(4)
    expect(reviewResult.testsTruncated).toBe(true)
    expect(reviewResult.productionCount).toBe(6)
    expect(reviewResult.testCount).toBe(4)
  })

  it('does not retain test membership across requests on the same open database', async () => {
    const { root, db } = await openSeed({
      nodes: [
        { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', startLine: 10, endLine: 20, isExported: true },
        { id: 'fn:p0', kind: 'function', name: 'p0', filePath: 'src/app.ts', startLine: 1, endLine: 3 },
        { id: 'fn:laterTest', kind: 'function', name: 'laterTest', filePath: 'tests/lib.test.ts', startLine: 1, endLine: 3 },
      ],
      edges: [
        { source: 'fn:p0', target: 'fn:target', kind: 'calls', line: 2 },
        { source: 'fn:laterTest', target: 'fn:p0', kind: 'calls', line: 2 },
      ],
      files: [
        { path: 'src/lib.ts', nodeCount: 1 },
        { path: 'src/app.ts', nodeCount: 1 },
        { path: 'tests/lib.test.ts', nodeCount: 1 },
      ],
    })
    const request = { operation: 'impact' as const, projectRoot: root, symbol: 'target', depth: 2, limit: 10 }
    const before = impact(db, request, countingWalk(db).walk)
    expect(before.risk).toMatchObject({
      directProduction: 1, transitiveProduction: 1, indexedTests: 0, transitiveTests: 0,
      directCallersChecked: 1, directCallersWithoutIndexedTest: 1,
    })
    const writer = new DatabaseSync(databasePath(root))
    try { writer.prepare('INSERT INTO test_nodes (node_id) VALUES (?)').run('fn:laterTest') } finally { writer.close() }
    const after = impact(db, request, countingWalk(db).walk)
    expect(after.risk).toMatchObject({
      directProduction: 1, transitiveProduction: 0, indexedTests: 1, transitiveTests: 1,
      directCallersChecked: 1, directCallersWithoutIndexedTest: 0,
    })
  })

  it('aborts between shared caller walks, returns no partial success, and leaves the connection usable', async () => {
    const { root, db } = await openSeed(manyCallersSeed(0))
    addCallers(root, 25)
    const controller = new AbortController()
    const reason = new Error('stop the shared risk request')
    let calls = 0
    const walk: ImpactWalk = (origin, depth, budget) => {
      calls += 1
      const result = walkImpact(db, origin, depth, budget ?? 2000)
      if (calls === 3) controller.abort(reason)
      return result
    }
    let thrown: unknown
    try {
      impact(db, { operation: 'impact', projectRoot: root, symbol: 'target', depth: 2, limit: 5 }, walk, { signal: controller.signal })
    } catch (error) { thrown = error }
    expect(thrown).toBeInstanceOf(CodegraphError)
    expect(thrown).toMatchObject({ code: 'CODEGRAPH_CANCELLED', message: 'the code graph query was cancelled' })
    expect((thrown as Error).cause).toBe(reason)
    // Subject, caller0, caller1: the next caller's cooperative check stops before any further walk.
    expect(calls).toBe(3)
    // A fresh request on the same connection still works after the cancelled request unwinds.
    const fresh = impact(db, { operation: 'impact', projectRoot: root, symbol: 'target', depth: 1, limit: 1 }, countingWalk(db).walk)
    expect(fresh.total).toBe(25)
    expect(fresh.risk).toMatchObject({ directProduction: 25, directCallersChecked: 20 })
  })

  it('checks an expired deadline before the first shared walk', async () => {
    const { root, db } = await openSeed(manyCallersSeed(0))
    addCallers(root, 25)
    const counter = countingWalk(db)
    let thrown: unknown
    try {
      impact(db, { operation: 'impact', projectRoot: root, symbol: 'target', depth: 1, limit: 5 }, counter.walk, { deadline: Date.now() - 1 })
    } catch (error) { thrown = error }
    expect(thrown).toMatchObject({ code: 'CODEGRAPH_TIMEOUT', message: 'the code graph query timed out' })
    expect(counter.calls).toHaveLength(0)
  })
})
