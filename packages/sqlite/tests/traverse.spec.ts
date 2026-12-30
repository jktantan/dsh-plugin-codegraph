import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { walkImpact } from '../src/traverse.ts'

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
})
