import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { CodegraphError, CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { queryCancellationError, throwIfQueryCancelled, walkImpact, walkTrace } from '../src/traverse.ts'

function edges(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, line INTEGER, col INTEGER, provenance TEXT, metadata TEXT)')
  return db
}

describe('query control and complete shortest-path enumeration', () => {
  it('maps worker flags and every structured abort reason without throwing plain signals', () => {
    expect(queryCancellationError(undefined)).toBeUndefined()
    expect(() => throwIfQueryCancelled(undefined)).not.toThrow()
    expect(queryCancellationError({ isCancelled: () => true, deadline: Date.now() - 1 }))
      .toMatchObject({ code: 'CODEGRAPH_TIMEOUT' })
    expect(queryCancellationError({ isCancelled: () => true })).toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
    const own = new CodegraphError('caller stopped', 'CODEGRAPH_CANCELLED')
    expect(queryCancellationError({ signal: AbortSignal.abort(own) })).toBe(own)
    expect(queryCancellationError({ signal: AbortSignal.abort(new DOMException('late', 'TimeoutError')) }))
      .toMatchObject({ code: 'CODEGRAPH_TIMEOUT' })
    expect(queryCancellationError({ signal: AbortSignal.abort('custom reason') }))
      .toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
  })

  it('preserves shortest routes, deduplicates parallel edges and stops at the requested path count', () => {
    const db = edges()
    const insert = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
    insert.run('fn:a', 'fn:b', 'calls')
    insert.run('fn:a', 'fn:b', 'calls')
    expect(walkTrace(db, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:b'), 3, 10, 100)).toHaveLength(1)
    insert.run('fn:a', 'fn:c1', 'calls')
    insert.run('fn:a', 'fn:c2', 'calls')
    insert.run('fn:c1', 'fn:target', 'calls')
    insert.run('fn:c2', 'fn:target', 'calls')
    expect(walkTrace(db, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:target'), 4, 1, 100)).toHaveLength(1)
    expect(walkTrace(db, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:target'), 4, 0, 100)).toEqual([])
    insert.run('fn:target', 'fn:a', 'calls')
    expect(walkTrace(db, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:target'), 4, 10, 100)).toHaveLength(2)
    db.close()
  })

  it('applies trace budgets after discovery and reports depth-zero targets distinctly', () => {
    const db = edges()
    const insert = db.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
    insert.run('fn:a', 'fn:b', 'calls')
    expect(walkTrace(db, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:a'), 3, 10, 0)).toEqual([[]])
    // The budget is checked only after a newly discovered node; the found target still backtracks.
    expect(walkTrace(db, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:b'), 3, 10, 1)).toHaveLength(1)
    insert.run('fn:b', 'fn:other', 'calls')
    expect(walkTrace(db, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:missing'), 3, 10, 1)).toEqual([])
    // A zero-depth impact walk never reads neighbours.
    expect(walkImpact(db, CodegraphNodeId('fn:a'), 0, 10)).toEqual({ hits: [], exhausted: false })
    db.close()
  })

  it('reports an exhausted impact budget and ignores longer arrivals at an already known depth', () => {
    const impactDb = edges()
    impactDb.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)').run('fn:dependent', 'fn:origin', 'calls')
    const impact = walkImpact(impactDb, CodegraphNodeId('fn:origin'), 3, 1)
    expect(impact.hits.map(hit => hit.node)).toEqual(['fn:dependent'])
    expect(impact.exhausted).toBe(true)
    impactDb.close()

    const traceDb = edges()
    const insert = traceDb.prepare('INSERT INTO edges (source, target, kind) VALUES (?, ?, ?)')
    insert.run('fn:a', 'fn:c', 'calls')
    insert.run('fn:a', 'fn:b', 'calls')
    insert.run('fn:b', 'fn:c', 'calls')
    insert.run('fn:b', 'fn:z', 'calls')
    const paths = walkTrace(traceDb, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:z'), 3, 10, 100)
    expect(paths).toHaveLength(1)
    expect(paths[0]!.map(step => step.node)).toEqual(['fn:b', 'fn:z'])
    // Exhausting the depth limit without finding the target returns no paths.
    expect(walkTrace(traceDb, CodegraphNodeId('fn:a'), CodegraphNodeId('fn:missing'), 1, 10, 100)).toEqual([])
    traceDb.close()
  })
})
