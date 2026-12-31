import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { CodegraphError, CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { walkImpact, walkTrace } from '../src/traverse.ts'

function edgeDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    kind TEXT NOT NULL,
    line INTEGER,
    col INTEGER,
    provenance TEXT,
    metadata TEXT
  )`)
  return db
}

describe('traversal neighbour queries', () => {
  it('chunks a large frontier and preserves global edge-id discovery order', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
    // First hop: 1000 direct dependents, discovered in edge-id order n0..n999. The next hop's
    // frontier therefore exceeds one bind-parameter batch.
    for (let i = 0; i < 1000; i += 1) insert.run(`fn:n${i}`, 'fn:origin', 'calls')
    // Second hop edges are inserted in the order l0..l999, which is the global edge-id order.
    // Each leaf targets a frontier node from the opposite end of the chunked list, so concatenating
    // independently sorted chunks without merging would return l987..l999 before l0.
    for (let k = 0; k < 1000; k += 1) insert.run(`fn:l${k}`, `fn:n${999 - k}`, 'calls')

    const result = walkImpact(db, CodegraphNodeId('fn:origin'), 2, 5000)

    expect(result.exhausted).toBe(false)
    expect(result.hits.filter(hit => hit.distance === 1).map(hit => hit.node))
      .toEqual(Array.from({ length: 1000 }, (_, i) => `fn:n${i}`))
    expect(result.hits.filter(hit => hit.distance === 2).map(hit => hit.node))
      .toEqual(Array.from({ length: 1000 }, (_, k) => `fn:l${k}`))
    db.close()
  })

  it('reuses prepared neighbour statements across hops and repeated walks', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
    insert.run('fn:leaf1', 'fn:mid1', 'calls')
    insert.run('fn:leaf2', 'fn:mid2', 'calls')
    insert.run('fn:mid1', 'fn:origin', 'calls')
    insert.run('fn:mid2', 'fn:origin', 'calls')
    let prepares = 0
    const countingDb = {
      prepare(sql: string) {
        prepares += 1
        return db.prepare(sql)
      },
    } as unknown as DatabaseSync

    const first = walkImpact(countingDb, CodegraphNodeId('fn:origin'), 2, 100)
    expect(first.hits.map(hit => hit.node)).toEqual(['fn:mid1', 'fn:mid2', 'fn:leaf1', 'fn:leaf2'])
    // The two hops have different frontier sizes (1 then 2 ids), so the first walk prepares one
    // statement per distinct SQL shape; the second walk reuses both from the connection cache.
    expect(prepares).toBe(2)

    const second = walkImpact(countingDb, CodegraphNodeId('fn:origin'), 2, 100)
    expect(second.hits.map(hit => hit.node)).toEqual(first.hits.map(hit => hit.node))
    expect(prepares).toBe(2)
    db.close()
  })
  it('evicts the oldest prepared statement only when a walk introduces its 65th distinct frontier shape', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
    // Root i has i direct dependents. A depth-2 walk therefore uses the singleton frontier SQL for
    // its first hop, then one distinct bound-parameter shape for each second-hop frontier size 2..66.
    // Every walk touches the singleton again, so under the LRU limit (64) the two oldest entries
    // evicted by the 65 frontier shapes are the second-hop shapes for sizes 2 and 3.
    for (let i = 2; i <= 66; i += 1) {
      for (let j = 0; j < i; j += 1) insert.run('fn:root' + i + ':child' + j, 'fn:root' + i, 'calls')
    }
    let prepares = 0
    const countingDb = {
      prepare(sql: string) {
        prepares += 1
        return db.prepare(sql)
      },
    } as unknown as DatabaseSync

    for (let i = 2; i <= 66; i += 1) {
      const result = walkImpact(countingDb, CodegraphNodeId('fn:root' + i), 2, 10_000)
      expect(result.hits).toHaveLength(i)
      expect(result.hits.every(hit => hit.distance === 1)).toBe(true)
    }
    expect(prepares).toBe(66)

    // The singleton shape survives because every walk touches it, so repeating the first root only
    // re-prepares its evicted second-hop shape; repeating the last root prepares nothing.
    const repeatedOldest = walkImpact(countingDb, CodegraphNodeId('fn:root2'), 2, 10_000)
    expect(repeatedOldest.hits.map(hit => hit.node)).toEqual(['fn:root2:child0', 'fn:root2:child1'])
    expect(prepares).toBe(67)
    const repeatedNewest = walkImpact(countingDb, CodegraphNodeId('fn:root66'), 2, 10_000)
    expect(repeatedNewest.hits).toHaveLength(66)
    expect(prepares).toBe(67)
    db.close()
  })

  it('materialises full origin-to-hit paths lazily on a deep chain without changing discovery order', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind, line) VALUES (?, ?, ?, ?)')
    for (let i = 1; i <= 1200; i += 1) insert.run('fn:n' + i, i === 1 ? 'fn:origin' : 'fn:n' + (i - 1), 'calls', i)
    const result = walkImpact(db, CodegraphNodeId('fn:origin'), 1200, 5000)
    expect(result.exhausted).toBe(false)
    expect(result.hits).toHaveLength(1200)
    expect(result.hits.map(hit => hit.node)).toEqual(Array.from({ length: 1200 }, (_, i) => 'fn:n' + (i + 1)))
    // Paths are accessors reconstructed on demand, not eagerly built arrays stored per hit.
    expect(result.hits.every(hit => typeof Object.getOwnPropertyDescriptor(hit, 'path')?.get === 'function')).toBe(true)
    const middle = result.hits[599]!
    expect(middle.distance).toBe(600)
    // Raw hits exclude the origin (the impact projection prepends the resolved subject once).
    expect(middle.path).toHaveLength(600)
    expect(middle.path[0]).toMatchObject({ node: 'fn:n1', edge: { source: 'fn:n1', target: 'fn:origin', kind: 'calls', line: 1 } })
    const deepest = result.hits[1199]!
    expect(deepest.path).toHaveLength(1200)
    expect(deepest.path.at(-1)).toMatchObject({ node: 'fn:n1200', edge: { source: 'fn:n1200', target: 'fn:n1199', line: 1200 } })
    expect(deepest.path.map(step => step.node)).toEqual(Array.from({ length: 1200 }, (_, i) => 'fn:n' + (i + 1)))
    expect(middle.path[599]?.node).toBe('fn:n600')
    db.close()
  })

  it('keeps the first-arrival parent route with branches and cycles', () => {
    const db = edgeDatabase()
    const insert = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
    insert.run('fn:a', 'fn:origin', 'calls')
    insert.run('fn:b', 'fn:origin', 'calls')
    insert.run('fn:c', 'fn:a', 'calls')
    insert.run('fn:d', 'fn:b', 'calls')
    insert.run('fn:e', 'fn:c', 'calls')
    insert.run('fn:a', 'fn:e', 'calls')
    insert.run('fn:f', 'fn:d', 'calls')
    insert.run('fn:g', 'fn:origin', 'calls')
    insert.run('fn:h', 'fn:g', 'calls')
    insert.run('fn:h', 'fn:a', 'calls')
    const result = walkImpact(db, CodegraphNodeId('fn:origin'), 10, 100)
    expect(result.exhausted).toBe(false)
    expect(result.hits.map(hit => [hit.node, hit.distance])).toEqual([
      ['fn:a', 1], ['fn:b', 1], ['fn:g', 1],
      ['fn:c', 2], ['fn:d', 2], ['fn:h', 2],
      ['fn:e', 3], ['fn:f', 3],
    ])
    const paths = Object.fromEntries(result.hits.map(hit => [hit.node, hit.path.map(step => step.node)]))
    expect(paths).toEqual({
      'fn:a': ['fn:a'],
      'fn:b': ['fn:b'],
      'fn:g': ['fn:g'],
      'fn:c': ['fn:a', 'fn:c'],
      'fn:d': ['fn:b', 'fn:d'],
      'fn:h': ['fn:g', 'fn:h'],
      'fn:e': ['fn:a', 'fn:c', 'fn:e'],
      'fn:f': ['fn:b', 'fn:d', 'fn:f'],
    })
    // Repeated reads are stable and no cycle edge can extend a path.
    expect(result.hits[6]?.path).toBe(result.hits[6]?.path)
    db.close()
  })

  it('observes an abort that fires after an impact or trace walk already began querying', () => {
    for (const walk of ['impact', 'trace'] as const) {
      const db = edgeDatabase()
      const insert = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
      insert.run('fn:a', 'fn:origin', 'calls')
      insert.run('fn:b', 'fn:a', 'calls')
      const controller = new AbortController()
      const reason = new Error('client went away')
      let prepares = 0
      const interruptingDb = {
        prepare(sql: string) {
          prepares += 1
          if (prepares === 1) controller.abort(reason)
          return db.prepare(sql)
        },
      } as unknown as DatabaseSync
      let thrown: unknown
      try {
        if (walk === 'impact') walkImpact(interruptingDb, CodegraphNodeId('fn:origin'), 2, 100, { signal: controller.signal })
        else walkTrace(interruptingDb, CodegraphNodeId('fn:origin'), CodegraphNodeId('fn:b'), 4, 10, 100, { signal: controller.signal })
      } catch (error) {
        thrown = error
      }
      expect(prepares).toBeGreaterThan(0)
      expect(thrown).toBeInstanceOf(CodegraphError)
      expect(thrown).toMatchObject({ code: 'CODEGRAPH_CANCELLED', message: 'the code graph query was cancelled' })
      expect((thrown as CodegraphError).cause).toBe(reason)
      db.close()
    }
  })

  it('fails both walks with CODEGRAPH_TIMEOUT before querying when the deadline has expired', () => {
    const db = edgeDatabase()
    const expired = { deadline: Date.now() - 1 }
    for (const run of [
      () => walkImpact(db, CodegraphNodeId('fn:origin'), 2, 100, expired),
      () => walkTrace(db, CodegraphNodeId('fn:origin'), CodegraphNodeId('fn:b'), 4, 10, 100, expired),
    ]) {
      let thrown: unknown
      try {
        run()
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(CodegraphError)
      expect(thrown).toMatchObject({ code: 'CODEGRAPH_TIMEOUT', message: 'the code graph query timed out' })
    }
    db.close()
  })
})
