import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Structgraph, {
  StructgraphError,
  StructgraphIndexerId,
  StructgraphNodeId,
  StructgraphStoreId,
  EDGE_KINDS,
  LANGUAGES,
  NODE_KINDS,
} from '../src/index.ts'
import type { StructgraphIndexer, StructgraphIndexReport, StructgraphRequest, StructgraphStoreProvider } from '../src/index.ts'

const STATUS = {
  kind: 'status' as const,
  projectRoot: '/repo',
  fileCount: 1,
  nodeCount: 2,
  edgeCount: 3,
  languages: [],
  formatVersion: 4,
  indexedAt: null,
  staleFileCount: 0,
  staleFileCountTruncated: false,
}

/** A store that claims the roots it was told to, and answers `status` with a marker. */
function stubStore(id: string, roots: readonly string[]): StructgraphStoreProvider {
  return {
    id: StructgraphStoreId(id),
    indexes: (projectRoot: string) => Promise.resolve(roots.includes(projectRoot)),
    query: ((request: StructgraphRequest) =>
      Promise.resolve({ ...STATUS, projectRoot: `${id}:${request.projectRoot}` })) as StructgraphStoreProvider['query'],
  }
}

async function seam(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Structgraph)
  return ctx
}

const STATUS_REQUEST = { operation: 'status', projectRoot: '/repo' } as const

describe('structgraph seam', () => {
  it('routes a query to the one store claiming the root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerStore(stubStore('a', ['/repo']))
    ctx.structgraph.registerStore(stubStore('b', ['/other']))
    const result = await ctx.structgraph.query(STATUS_REQUEST)
    expect(result.projectRoot).toBe('a:/repo')
  })

  it('forwards the caller signal to store selection and query', async () => {
    const ctx = await seam()
    const indexes = vi.fn(() => Promise.resolve(true))
    const query = vi.fn(() => Promise.resolve(STATUS))
    ctx.structgraph.registerStore({
      id: StructgraphStoreId('spy'),
      indexes,
      query: query as unknown as StructgraphStoreProvider['query'],
    })
    const signal = new AbortController().signal
    await ctx.structgraph.query(STATUS_REQUEST, signal)
    expect(indexes).toHaveBeenCalledWith('/repo', signal)
    expect(query).toHaveBeenCalledWith(STATUS_REQUEST, signal)
  })

  it('rejects an empty store id without publishing anything', async () => {
    const ctx = await seam()
    expect(() => ctx.structgraph.registerStore(stubStore('  ', ['/repo'])))
      .toThrow(expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_INVALID_PROVIDER' }))
    await expect(ctx.structgraph.query(STATUS_REQUEST)).rejects.toThrow(/no code-graph store indexes/)
  })

  it('rejects a duplicate store id', async () => {
    const ctx = await seam()
    ctx.structgraph.registerStore(stubStore('a', ['/repo']))
    expect(() => ctx.structgraph.registerStore(stubStore('a', ['/elsewhere'])))
      .toThrow(expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_CONFLICT' }))
  })

  it('fails loud when no store indexes the root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerStore(stubStore('a', ['/other']))
    await expect(ctx.structgraph.query(STATUS_REQUEST)).rejects.toThrow(
      expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_UNAVAILABLE' }),
    )
  })

  it('fails loud rather than picking between two stores that claim one root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerStore(stubStore('a', ['/repo']))
    ctx.structgraph.registerStore(stubStore('b', ['/repo']))
    await expect(ctx.structgraph.query(STATUS_REQUEST)).rejects.toThrow(
      expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_CONFLICT' }),
    )
    await expect(ctx.structgraph.query(STATUS_REQUEST)).rejects.toThrow(/a, b/)
  })

  it('releases the reservation when its disposer runs', async () => {
    const ctx = await seam()
    const dispose = ctx.structgraph.registerStore(stubStore('a', ['/repo']))
    await expect(ctx.structgraph.query(STATUS_REQUEST)).resolves.toBeDefined()
    dispose()
    await expect(ctx.structgraph.query(STATUS_REQUEST)).rejects.toThrow(/no code-graph store indexes/)
    // The same id is free again, proving the reservation was released rather than merely hidden.
    expect(() => ctx.structgraph.registerStore(stubStore('a', ['/repo']))).not.toThrow()
  })

  it('unregisters a store when its owning fiber unloads', async () => {
    const ctx = await seam()
    const fiber = ctx.plugin({
      inject: ['structgraph'],
      apply(scope: Context) {
        scope.structgraph.registerStore(stubStore('scoped', ['/repo']))
      },
    })
    await fiber.await()
    await expect(ctx.structgraph.query(STATUS_REQUEST)).resolves.toBeDefined()
    await fiber.dispose()
    await expect(ctx.structgraph.query(STATUS_REQUEST)).rejects.toThrow(/no code-graph store indexes/)
  })

  it('brands ids as plain strings', () => {
    expect(StructgraphNodeId('function:1')).toBe('function:1')
    expect(StructgraphStoreId('store')).toBe('store')
  })

  it('publishes the on-disk format vocabulary', () => {
    expect(NODE_KINDS).toContain('function')
    expect(EDGE_KINDS).toContain('calls')
    expect(LANGUAGES).toContain('typescript')
  })
})

/** An indexer that claims the roots it was told to, and reports a marked project root. */
function stubIndexer(id: string, roots: readonly string[]): StructgraphIndexer {
  return {
    id: StructgraphIndexerId(id),
    canIndex: (projectRoot: string) => Promise.resolve(roots.includes(projectRoot)),
    index: (projectRoot: string) => Promise.resolve({
      projectRoot: `${id}:${projectRoot}`,
      filesIndexed: 1,
      filesSkipped: 0,
      filesMinified: 0,
      filesReused: 0,
      nodeCount: 1,
      edgeCount: 0,
      unresolvedCount: 0,
      unresolvedLikelyInternalCount: 0,
      languages: [],
    } satisfies StructgraphIndexReport),
  }
}

describe('structgraph indexer registry', () => {
  it('runs the one indexer claiming the root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerIndexer(stubIndexer('a', ['/repo']))
    ctx.structgraph.registerIndexer(stubIndexer('b', ['/other']))
    const report = await ctx.structgraph.index('/repo')
    expect(report.projectRoot).toBe('a:/repo')
  })

  it('forwards the caller signal to indexer selection and the run', async () => {
    const ctx = await seam()
    const canIndex = vi.fn(() => Promise.resolve(true))
    const index = vi.fn(() => Promise.resolve({
      projectRoot: '/repo',
      filesIndexed: 0,
      filesSkipped: 0,
      filesMinified: 0,
      filesReused: 0,
      nodeCount: 0,
      edgeCount: 0,
      unresolvedCount: 0,
      unresolvedLikelyInternalCount: 0,
      languages: [],
    } satisfies StructgraphIndexReport))
    ctx.structgraph.registerIndexer({ id: StructgraphIndexerId('spy'), canIndex, index })
    const signal = new AbortController().signal
    await ctx.structgraph.index('/repo', signal)
    expect(canIndex).toHaveBeenCalledWith('/repo', signal)
    expect(index).toHaveBeenCalledWith('/repo', signal)
  })

  it('rejects an empty indexer id without publishing anything', async () => {
    const ctx = await seam()
    expect(() => ctx.structgraph.registerIndexer(stubIndexer('  ', ['/repo'])))
      .toThrow(expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_INVALID_PROVIDER' }))
    await expect(ctx.structgraph.index('/repo')).rejects.toThrow(/no code-graph indexer can index/)
  })

  it('rejects a duplicate indexer id', async () => {
    const ctx = await seam()
    ctx.structgraph.registerIndexer(stubIndexer('a', ['/repo']))
    expect(() => ctx.structgraph.registerIndexer(stubIndexer('a', ['/elsewhere'])))
      .toThrow(expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_CONFLICT' }))
  })

  it('fails loud as STRUCTGRAPH_NO_INDEXER when no indexer can index the root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerIndexer(stubIndexer('a', ['/other']))
    await expect(ctx.structgraph.index('/repo')).rejects.toThrow(
      expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_NO_INDEXER' }),
    )
  })

  it('fails loud rather than picking between two indexers that claim one root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerIndexer(stubIndexer('a', ['/repo']))
    ctx.structgraph.registerIndexer(stubIndexer('b', ['/repo']))
    await expect(ctx.structgraph.index('/repo')).rejects.toThrow(
      expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_CONFLICT' }),
    )
    await expect(ctx.structgraph.index('/repo')).rejects.toThrow(/a, b/)
  })

  it('releases the reservation when its disposer runs', async () => {
    const ctx = await seam()
    const dispose = ctx.structgraph.registerIndexer(stubIndexer('a', ['/repo']))
    await expect(ctx.structgraph.index('/repo')).resolves.toBeDefined()
    dispose()
    await expect(ctx.structgraph.index('/repo')).rejects.toThrow(/no code-graph indexer can index/)
    expect(() => ctx.structgraph.registerIndexer(stubIndexer('a', ['/repo']))).not.toThrow()
  })

  it('unregisters an indexer when its owning fiber unloads', async () => {
    const ctx = await seam()
    const fiber = ctx.plugin({
      inject: ['structgraph'],
      apply(scope: Context) {
        scope.structgraph.registerIndexer(stubIndexer('scoped', ['/repo']))
      },
    })
    await fiber.await()
    await expect(ctx.structgraph.index('/repo')).resolves.toBeDefined()
    await fiber.dispose()
    await expect(ctx.structgraph.index('/repo')).rejects.toThrow(/no code-graph indexer can index/)
  })
})

describe('structgraph availability', () => {
  it('reports unavailable when no store claims the root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerStore(stubStore('a', ['/other']))
    await expect(ctx.structgraph.available('/repo')).resolves.toBe(false)
  })

  it('reports available when exactly one store claims the root', async () => {
    const ctx = await seam()
    ctx.structgraph.registerStore(stubStore('a', ['/repo']))
    await expect(ctx.structgraph.available('/repo')).resolves.toBe(true)
  })

  it('reports available even when several stores claim the root, leaving query to report the conflict', async () => {
    const ctx = await seam()
    ctx.structgraph.registerStore(stubStore('a', ['/repo']))
    ctx.structgraph.registerStore(stubStore('b', ['/repo']))
    await expect(ctx.structgraph.available('/repo')).resolves.toBe(true)
    await expect(ctx.structgraph.query(STATUS_REQUEST)).rejects.toThrow(
      expect.objectContaining<Partial<StructgraphError>>({ code: 'STRUCTGRAPH_CONFLICT' }),
    )
  })

  it('forwards the caller signal to every store\'s availability check', async () => {
    const ctx = await seam()
    const indexes = vi.fn(() => Promise.resolve(true))
    ctx.structgraph.registerStore({
      id: StructgraphStoreId('spy'),
      indexes,
      query: () => Promise.reject(new Error('not queried')),
    })
    const signal = new AbortController().signal
    await ctx.structgraph.available('/repo', signal)
    expect(indexes).toHaveBeenCalledWith('/repo', signal)
  })
})
