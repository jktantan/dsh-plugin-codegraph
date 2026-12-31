/**
 * Bounded trace sweeps and search totals: dense frontier rows count against the traversal budget,
 * memoised path enumeration stays capped, and trace answers mark partial sweeps without confusing
 * them with a satisfied maxPaths request.
 */
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { openGraph } from '../src/database.ts'
import { trace } from '../src/queries.ts'
import { traceWalkTruncated, walkTrace } from '../src/traverse.ts'
import type { TraceWalk } from '../src/traverse.ts'
import { seedProject } from './fixture.ts'

function edgeDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
    line INTEGER, col INTEGER, provenance TEXT, metadata TEXT
  )`)
  return db
}

interface NeighbourCall { readonly sql: string; readonly rows: number; readonly params: readonly unknown[] }

/** Record the actual edge rows each bounded neighbour query returned to the walk. */
function recordingDatabase(db: DatabaseSync): { view: DatabaseSync; calls: NeighbourCall[] } {
  const calls: NeighbourCall[] = []
  const view = {
    prepare(sql: string) {
      const statement = db.prepare(sql)
      return {
        all(...params: unknown[]) {
          const got = statement.all(...params as never[]) as unknown[]
          calls.push({ sql, rows: got.length, params })
          return got
        },
      }
    },
  } as unknown as DatabaseSync
  return { view, calls }
}

const S = CodegraphNodeId('fn:s')
const T = CodegraphNodeId('fn:t')

describe('bounded trace traversal and partial-result metadata', () => {
  it('stops materialising parallel frontier rows at the edge budget but keeps already found routes', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind, line) VALUES (?, ?, ?, ?)')
    insert.run('fn:s', 'fn:t', 'calls', 1)
    for (let index = 0; index < 12; index += 1) insert.run('fn:s', 'fn:a', 'calls', index + 2)
    const recorded = recordingDatabase(db)
    const bounded = walkTrace(recorded.view, S, T, 5, 5, 10)
    // Raw walk paths contain reached steps only; the query projection prepends the origin itself.
    expect(bounded.map(path => path.map(step => step.node))).toEqual([['fn:t']])
    expect(bounded[0]?.[0]?.edge).toMatchObject({ source: 'fn:s', target: 'fn:t', kind: 'calls', line: 1 })
    expect(traceWalkTruncated(bounded)).toBe(true)
    // Thirteen matching rows exist, but the statement probes only one row past the ten-row budget.
    expect(recorded.calls).toHaveLength(1)
    expect(recorded.calls[0]).toMatchObject({ rows: 11 })
    expect(recorded.calls[0]?.sql).toContain('ORDER BY e.id LIMIT ?')
    expect(recorded.calls[0]?.params.at(-1)).toBe(11)
    const exact = walkTrace(db, S, T, 5, 5, 13)
    expect(exact.map(path => path.map(step => step.node))).toEqual([['fn:t']])
    expect(traceWalkTruncated(exact)).toBe(false)
    db.close()
  })

  it('merges bounded probes across a chunked frontier by global edge id and keeps the earliest route', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind, line) VALUES (?, ?, ?, ?)')
    const width = 1001
    for (let index = 0; index < width; index += 1) insert.run('fn:s', 'fn:n' + index, 'calls', 1)
    // Second-hop edges are inserted in reverse frontier order: the globally earliest one belongs to
    // n1000, which sits in a later SQL chunk than n0. Each chunk's LIMIT is local; the merge must
    // still surface that earliest edge before consuming the remaining budget.
    for (let index = width - 1; index >= 0; index -= 1) insert.run('fn:n' + index, 'fn:t', 'calls', 2)
    const recorded = recordingDatabase(db)
    const bounded = walkTrace(recorded.view, S, T, 2, 5, 1200)
    const firstFive = Array.from({ length: 5 }, (_, index) => ['fn:n' + (1000 - index), 'fn:t'])
    expect(bounded.map(path => path.map(step => step.node))).toEqual(firstFive)
    expect(bounded[0]?.map(step => step.edge?.source)).toEqual(['fn:s', 'fn:n1000'])
    expect(traceWalkTruncated(bounded)).toBe(true)
    expect(recorded.calls).toHaveLength(3)
    expect(recorded.calls[0]?.rows).toBe(width)
    // The second hop has 199 candidates left, so each chunk returns at most its 200-row probe.
    expect(recorded.calls[1]?.rows).toBe(200)
    expect(recorded.calls[2]?.rows).toBeGreaterThan(0)
    expect(recorded.calls[2]?.rows).toBeLessThan(200)
    expect(recorded.calls.slice(1).every(call => call.params.at(-1) === 200)).toBe(true)
    const complete = walkTrace(db, S, T, 2, 5, 2002)
    expect(complete.map(path => path.map(step => step.node))).toEqual(firstFive)
    expect(traceWalkTruncated(complete)).toBe(false)
    db.close()
  })

  it('trims a bounded frontier only after the merged chunks exceed twice its row limit', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind, line) VALUES (?, ?, ?, ?)')
    const width = 3000
    const budget = width + 200
    for (let index = 0; index < width; index += 1) insert.run('fn:s', 'fn:n' + index, 'calls', 1)
    // Reverse frontier order puts the globally earliest second-hop edges in the last chunk. With
    // 3000 sources and a bounded chunk size of 992 this takes four chunks; the third full chunk is
    // the point where the rows accumulated by probing each chunk locally exceed twice the limit.
    for (let index = width - 1; index >= 0; index -= 1) insert.run('fn:n' + index, 'fn:t', 'calls', 2)
    const recorded = recordingDatabase(db)
    const bounded = walkTrace(recorded.view, S, T, 2, 5, budget)
    const firstFive = Array.from({ length: 5 }, (_, index) => ['fn:n' + (width - 1 - index), 'fn:t'])
    expect(bounded.map(path => path.map(step => step.node))).toEqual(firstFive)
    expect(traceWalkTruncated(bounded)).toBe(true)
    expect(recorded.calls).toHaveLength(5)
    expect(recorded.calls[0]?.rows).toBe(width)
    expect(recorded.calls.slice(1).map(call => call.rows)).toEqual([201, 201, 201, 24])
    expect(recorded.calls.slice(1).every(call => call.params.at(-1) === 201)).toBe(true)
    expect(recorded.calls.slice(1).some(call => call.sql.includes('ORDER BY e.id LIMIT ?'))).toBe(true)
    const complete = walkTrace(db, S, T, 2, 5, width * 2)
    expect(complete.map(path => path.map(step => step.node))).toEqual(firstFive)
    expect(traceWalkTruncated(complete)).toBe(false)
    db.close()
  })
  it('deduplicates parallel edges and revisits, then caps memoised enumeration in arrival order', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind, line) VALUES (?, ?, ?, ?)')
    insert.run('fn:s', 'fn:a', 'calls', 1)
    insert.run('fn:s', 'fn:b', 'calls', 2)
    insert.run('fn:s', 'fn:a', 'calls', 3)
    insert.run('fn:a', 'fn:s', 'calls', 4)
    insert.run('fn:a', 'fn:t', 'calls', 5)
    insert.run('fn:a', 'fn:t', 'calls', 6)
    insert.run('fn:b', 'fn:t', 'calls', 7)
    insert.run('fn:b', 'fn:s', 'calls', 8)
    const all = walkTrace(db, S, T, 3, 10, 8)
    expect(all.map(path => path.map(step => step.node))).toEqual([
      ['fn:a', 'fn:t'],
      ['fn:b', 'fn:t'],
    ])
    // Parallel edges keep the first site; the second a->t and back edges never become routes.
    expect(all[0]?.[1]?.edge).toMatchObject({ line: 5 })
    expect(traceWalkTruncated(all)).toBe(false)
    const one = walkTrace(db, S, T, 3, 1, 8)
    expect(one).toEqual([all[0]])
    expect(traceWalkTruncated(one)).toBe(false)
    expect(walkTrace(db, S, T, 3, 0, 8)).toEqual([])
    expect(traceWalkTruncated(walkTrace(db, S, T, 3, 0, 8))).toBe(false)
    // One row short: the second path was settled, but the final a->t duplicate proved more rows exist.
    const short = walkTrace(db, S, T, 3, 10, 7)
    expect(short.map(path => path.map(step => step.node))).toEqual(all.map(path => path.map(step => step.node)))
    expect(traceWalkTruncated(short)).toBe(true)
    db.close()
  })

  it('returns a bounded number of unique routes from an exponentially wide shortest-path DAG', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind, line) VALUES (?, ?, ?, ?)')
    const stages = 16
    insert.run('fn:s', 'fn:a1', 'calls', 1)
    insert.run('fn:s', 'fn:b1', 'calls', 2)
    for (let stage = 2; stage <= stages; stage += 1) {
      for (const from of ['a', 'b']) {
        for (const to of ['a', 'b']) insert.run('fn:' + from + (stage - 1), 'fn:' + to + stage, 'calls', stage)
      }
    }
    insert.run('fn:a' + stages, 'fn:t', 'calls', stages + 1)
    insert.run('fn:b' + stages, 'fn:t', 'calls', stages + 2)
    const paths = walkTrace(db, S, T, stages + 1, 200, 500)
    expect(paths).toHaveLength(200)
    expect(new Set(paths.map(path => path.map(step => step.node).join('>'))).size).toBe(200)
    expect(paths[0]?.map(step => step.node)).toEqual([
      ...Array.from({ length: stages }, (_, index) => 'fn:a' + (index + 1)), 'fn:t',
    ])
    for (const path of paths) expect(path).toHaveLength(stages + 1)
    expect(traceWalkTruncated(paths)).toBe(false)
    db.close()
  })

  it('reports pathsTotal and pathsTruncated through the query result', async () => {
    const projectRoot = await seedProject({
      nodes: [
        { id: 'fn:s', kind: 'function', name: 'source', filePath: 'src/s.ts' },
        { id: 'fn:t', kind: 'function', name: 'target', filePath: 'src/t.ts' },
        { id: 'fn:o', kind: 'function', name: 'orphan', filePath: 'src/o.ts' },
      ],
      edges: Array.from({ length: 13 }, (_, index) => ({
        source: 'fn:s', target: 'fn:t', kind: 'calls' as const, line: index + 1,
      })),
    })
    const graph = openGraph(projectRoot)
    try {
      const walk = (budget: number): TraceWalk => (from, to, maxDepth, maxPaths) => walkTrace(graph, from, to, maxDepth, maxPaths, budget)
      const request = { operation: 'trace' as const, projectRoot, from: 'source', to: 'target', maxDepth: 5, maxPaths: 5 }
      const bounded = trace(graph, request, walk(10))
      expect(bounded.ambiguous).toBe(false)
      expect(bounded.paths).toHaveLength(1)
      expect(bounded.pathsTotal).toBe(1)
      expect(bounded.pathsTruncated).toBe(true)
      expect(bounded.paths[0]?.map(hop => hop.node.id)).toEqual(['fn:s', 'fn:t'])
      expect(bounded.paths[0]?.[1]?.edge).toMatchObject({ line: 1 })
      const satisfied = trace(graph, { ...request, maxPaths: 1 }, walk(10))
      expect(satisfied.paths).toHaveLength(1)
      expect(satisfied.pathsTotal).toBe(1)
      expect(satisfied.pathsTruncated).toBe(false)
      const complete = trace(graph, request, walk(13))
      expect(complete.paths).toHaveLength(1)
      expect(complete.pathsTotal).toBe(1)
      expect(complete.pathsTruncated).toBe(false)
      const empty = trace(graph, { ...request, to: 'orphan' }, walk(10))
      expect(empty.paths).toEqual([])
      expect(empty.pathsTotal).toBe(0)
      expect(empty.pathsTruncated).toBe(true)
      const none = trace(graph, { ...request, maxPaths: 0 }, walk(13))
      expect(none.paths).toEqual([])
      expect(none.pathsTotal).toBe(0)
      expect(none.pathsTruncated).toBe(false)
    } finally {
      graph.close()
      await rm(projectRoot, { recursive: true, force: true })
    }
  })
})
