import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph, {
  CodegraphError,
  CodegraphIndexerId,
  CodegraphNodeId,
  CodegraphStoreId,
  EDGE_KINDS,
  LANGUAGES,
  NODE_KINDS,
  normalizeRootPath,
} from '../src/index.ts'
import type { CodegraphIndexer, CodegraphIndexReport, CodegraphQueryContext, CodegraphRequest, CodegraphStoreProvider } from '../src/index.ts'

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
function stubStore(id: string, roots: readonly string[]): CodegraphStoreProvider {
  return {
    id: CodegraphStoreId(id),
    indexes: (target: string | { roots: readonly string[] }) => Promise.resolve(roots.map(root => normalizeRootPath(root)).includes(normalizeRootPath(typeof target === 'string' ? target : target.roots[0]!))),
    query: ((request: CodegraphRequest) =>
      Promise.resolve({ ...STATUS, projectRoot: `${id}:${request.projectRoot}` })) as CodegraphStoreProvider['query'],
  }
}

async function seam(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Codegraph)
  return ctx
}

const STATUS_REQUEST = { operation: 'status', projectRoot: '/repo' } as const

describe('codegraph seam', () => {
  it('routes a query to the one store claiming the root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore(stubStore('a', ['/repo']))
    ctx.codegraph.registerStore(stubStore('b', ['/other']))
    const result = await ctx.codegraph.query(STATUS_REQUEST)
    expect(result.projectRoot).toBe(`a:${normalizeRootPath('/repo')}`)
  })

  it('forwards the caller signal to store selection and query', async () => {
    const ctx = await seam()
    const indexes = vi.fn(() => Promise.resolve(true))
    const query = vi.fn(() => Promise.resolve(STATUS))
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('spy'),
      indexes,
      query: query as unknown as CodegraphStoreProvider['query'],
    })
    const signal = new AbortController().signal
    await ctx.codegraph.query(STATUS_REQUEST, signal)
    expect(indexes).toHaveBeenCalledWith(expect.objectContaining({ roots: [normalizeRootPath('/repo')] }), signal)
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ operation: 'status', projectRoot: normalizeRootPath('/repo'), scope: expect.objectContaining({ roots: [normalizeRootPath('/repo')] }) }), signal)
  })

  it('forwards query timeout options to the store as a derived signal and deadline', async () => {
    const ctx = await seam()
    let seenSignal: AbortSignal | undefined
    let seenContext: CodegraphQueryContext | undefined
    const query = vi.fn((_request: CodegraphRequest, signal?: AbortSignal, context?: CodegraphQueryContext) => {
      seenSignal = signal
      seenContext = context
      return Promise.resolve({ ...STATUS, kind: 'status' as const })
    })
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('timed'),
      indexes: () => Promise.resolve(true),
      query: query as unknown as CodegraphStoreProvider['query'],
    })
    const before = Date.now()
    await ctx.codegraph.query(STATUS_REQUEST, { timeoutMs: 500 })
    expect(query).toHaveBeenCalledTimes(1)
    expect(seenSignal).toBeInstanceOf(AbortSignal)
    expect(seenSignal?.aborted).toBe(false)
    expect(seenContext?.deadline).toBeGreaterThanOrEqual(before + 500)
    expect(seenContext?.deadline).toBeLessThanOrEqual(Date.now() + 500)
  })

  it('routes a roots request as a workspace scope with a resolved storeDir', async () => {
    const ctx = new Context()
    await ctx.plugin(Codegraph, { workspaceStoreDir: '/store' })
    let seen: unknown
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('ws'),
      indexes: (target: unknown) => { seen = target; return Promise.resolve(true) },
      query: (async (request: CodegraphRequest) => ({
        ...STATUS,
        projectRoot: request.projectRoot ?? '',
        kind: 'status' as const,
      })) as CodegraphStoreProvider['query'],
    })
    const result = await ctx.codegraph.query({ operation: 'status', roots: ['/b', '/a', '/a'] } as CodegraphRequest)
    const expected = [normalizeRootPath('/a'), normalizeRootPath('/b')].sort()
    expect(seen).toMatchObject({ roots: expected, storeDir: '/store' })
    expect(result.scope).toMatchObject({ kind: 'graph', roots: expected.map(path => ({ path })) })
  })

  it('rejects projectRoot together with roots and an empty roots array', async () => {
    const ctx = await seam()
    await expect(ctx.codegraph.query({ operation: 'status', projectRoot: '/a', roots: ['/b'] } as CodegraphRequest))
      .rejects.toMatchObject({ code: 'CODEGRAPH_INVALID_REQUEST' })
    await expect(ctx.codegraph.query({ operation: 'status', roots: [] } as CodegraphRequest))
      .rejects.toMatchObject({ code: 'CODEGRAPH_INVALID_REQUEST' })
    await expect(ctx.codegraph.query({ operation: 'status' } as CodegraphRequest))
      .rejects.toMatchObject({ code: 'CODEGRAPH_ROOT_REQUIRED' })
  })

  it('rejects an empty store id without publishing anything', async () => {
    const ctx = await seam()
    expect(() => ctx.codegraph.registerStore(stubStore('  ', ['/repo'])))
      .toThrow(expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_INVALID_PROVIDER' }))
    await expect(ctx.codegraph.query(STATUS_REQUEST)).rejects.toThrow(/no code-graph store indexes/)
  })

  it('rejects a duplicate store id', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore(stubStore('a', ['/repo']))
    expect(() => ctx.codegraph.registerStore(stubStore('a', ['/elsewhere'])))
      .toThrow(expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_CONFLICT' }))
  })

  it('fails loud when no store indexes the root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore(stubStore('a', ['/other']))
    await expect(ctx.codegraph.query(STATUS_REQUEST)).rejects.toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_UNAVAILABLE' }),
    )
  })

  it('fails loud rather than picking between two stores that claim one root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore(stubStore('a', ['/repo']))
    ctx.codegraph.registerStore(stubStore('b', ['/repo']))
    await expect(ctx.codegraph.query(STATUS_REQUEST)).rejects.toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_CONFLICT' }),
    )
    await expect(ctx.codegraph.query(STATUS_REQUEST)).rejects.toThrow(/a, b/)
  })

  it('releases the reservation when its disposer runs', async () => {
    const ctx = await seam()
    const dispose = ctx.codegraph.registerStore(stubStore('a', ['/repo']))
    await expect(ctx.codegraph.query(STATUS_REQUEST)).resolves.toBeDefined()
    dispose()
    await expect(ctx.codegraph.query(STATUS_REQUEST)).rejects.toThrow(/no code-graph store indexes/)
    // The same id is free again, proving the reservation was released rather than merely hidden.
    expect(() => ctx.codegraph.registerStore(stubStore('a', ['/repo']))).not.toThrow()
  })

  it('unregisters a store when its owning fiber unloads', async () => {
    const ctx = await seam()
    const fiber = ctx.plugin({
      inject: ['codegraph'],
      apply(scope: Context) {
        scope.codegraph.registerStore(stubStore('scoped', ['/repo']))
      },
    })
    await fiber.await()
    await expect(ctx.codegraph.query(STATUS_REQUEST)).resolves.toBeDefined()
    await fiber.dispose()
    await expect(ctx.codegraph.query(STATUS_REQUEST)).rejects.toThrow(/no code-graph store indexes/)
  })

  it('brands ids as plain strings', () => {
    expect(CodegraphNodeId('function:1')).toBe('function:1')
    expect(CodegraphStoreId('store')).toBe('store')
  })

  it('publishes the on-disk format vocabulary', () => {
    expect(NODE_KINDS).toContain('function')
    expect(EDGE_KINDS).toContain('calls')
    expect(LANGUAGES).toContain('typescript')
  })
})

/** An indexer that claims the roots it was told to, and reports a marked project root. */
function stubIndexer(id: string, roots: readonly string[]): CodegraphIndexer {
  return {
    id: CodegraphIndexerId(id),
    canIndex: (target: string | { roots: readonly string[] }) => Promise.resolve(roots.map(root => normalizeRootPath(root)).includes(normalizeRootPath(typeof target === 'string' ? target : target.roots[0]!))),
    index: (target: string | { roots: readonly string[] }) => Promise.resolve({
      projectRoot: `${id}:${typeof target === 'string' ? target : target.roots[0]}`,
      filesIndexed: 1,
      filesSkipped: 0,
      filesMinified: 0,
      filesReused: 0,
      nodeCount: 1,
      edgeCount: 0,
      unresolvedCount: 0,
      unresolvedLikelyInternalCount: 0,
      languages: [],
    } satisfies CodegraphIndexReport),
  }
}

describe('codegraph indexer registry', () => {
  it('runs the one indexer claiming the root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerIndexer(stubIndexer('a', ['/repo']))
    ctx.codegraph.registerIndexer(stubIndexer('b', ['/other']))
    const report = await ctx.codegraph.index('/repo')
    expect(report.projectRoot).toBe(`a:${normalizeRootPath('/repo')}`)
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
    } satisfies CodegraphIndexReport))
    ctx.codegraph.registerIndexer({ id: CodegraphIndexerId('spy'), canIndex, index })
    const signal = new AbortController().signal
    await ctx.codegraph.index('/repo', signal)
    expect(canIndex).toHaveBeenCalledWith(expect.objectContaining({ roots: [normalizeRootPath('/repo')] }), signal)
    expect(index).toHaveBeenCalledWith(expect.objectContaining({ roots: [normalizeRootPath('/repo')] }), signal)
  })

  it('rejects an empty indexer id without publishing anything', async () => {
    const ctx = await seam()
    expect(() => ctx.codegraph.registerIndexer(stubIndexer('  ', ['/repo'])))
      .toThrow(expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_INVALID_PROVIDER' }))
    await expect(ctx.codegraph.index('/repo')).rejects.toThrow(/no code-graph indexer can index/)
  })

  it('rejects a duplicate indexer id', async () => {
    const ctx = await seam()
    ctx.codegraph.registerIndexer(stubIndexer('a', ['/repo']))
    expect(() => ctx.codegraph.registerIndexer(stubIndexer('a', ['/elsewhere'])))
      .toThrow(expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_CONFLICT' }))
  })

  it('fails loud as CODEGRAPH_NO_INDEXER when no indexer can index the root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerIndexer(stubIndexer('a', ['/other']))
    await expect(ctx.codegraph.index('/repo')).rejects.toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_NO_INDEXER' }),
    )
  })

  it('fails loud rather than picking between two indexers that claim one root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerIndexer(stubIndexer('a', ['/repo']))
    ctx.codegraph.registerIndexer(stubIndexer('b', ['/repo']))
    await expect(ctx.codegraph.index('/repo')).rejects.toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_CONFLICT' }),
    )
    await expect(ctx.codegraph.index('/repo')).rejects.toThrow(/a, b/)
  })

  it('releases the reservation when its disposer runs', async () => {
    const ctx = await seam()
    const dispose = ctx.codegraph.registerIndexer(stubIndexer('a', ['/repo']))
    await expect(ctx.codegraph.index('/repo')).resolves.toBeDefined()
    dispose()
    await expect(ctx.codegraph.index('/repo')).rejects.toThrow(/no code-graph indexer can index/)
    expect(() => ctx.codegraph.registerIndexer(stubIndexer('a', ['/repo']))).not.toThrow()
  })

  it('unregisters an indexer when its owning fiber unloads', async () => {
    const ctx = await seam()
    const fiber = ctx.plugin({
      inject: ['codegraph'],
      apply(scope: Context) {
        scope.codegraph.registerIndexer(stubIndexer('scoped', ['/repo']))
      },
    })
    await fiber.await()
    await expect(ctx.codegraph.index('/repo')).resolves.toBeDefined()
    await fiber.dispose()
    await expect(ctx.codegraph.index('/repo')).rejects.toThrow(/no code-graph indexer can index/)
  })
})

describe('codegraph availability', () => {
  it('reports unavailable when no store claims the root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore(stubStore('a', ['/other']))
    await expect(ctx.codegraph.available('/repo')).resolves.toBe(false)
  })

  it('reports available when exactly one store claims the root', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore(stubStore('a', ['/repo']))
    await expect(ctx.codegraph.available('/repo')).resolves.toBe(true)
  })

  it('reports available even when several stores claim the root, leaving query to report the conflict', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore(stubStore('a', ['/repo']))
    ctx.codegraph.registerStore(stubStore('b', ['/repo']))
    await expect(ctx.codegraph.available('/repo')).resolves.toBe(true)
    await expect(ctx.codegraph.query(STATUS_REQUEST)).rejects.toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_CONFLICT' }),
    )
  })

  it('forwards the caller signal to every store\'s availability check', async () => {
    const ctx = await seam()
    const indexes = vi.fn(() => Promise.resolve(true))
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('spy'),
      indexes,
      query: () => Promise.reject(new Error('not queried')),
    })
    const signal = new AbortController().signal
    await ctx.codegraph.available('/repo', signal)
    expect(indexes).toHaveBeenCalledWith(expect.objectContaining({ roots: [normalizeRootPath('/repo')] }), signal)
  })

  it('keeps real partial workspace coverage from an older v5 overview answer', async () => {
    const ctx = new Context()
    await ctx.plugin(Codegraph, { workspaceStoreDir: '/store' })
    const roots = [normalizeRootPath('/repo/a'), normalizeRootPath('/repo/b')].sort()
    const workspaceScope = {
      kind: 'graph' as const,
      graphId: 'g-partial',
      legacy: false,
      roots: [
        { rootId: 'r-a', label: 'a', path: roots[0]!, coverage: 'indexed' as const, filesIndexed: 2 },
        { rootId: 'r-b', label: 'b', path: roots[1]!, coverage: 'unavailable' as const, unavailableReason: 'unreadable' as const },
      ],
      partial: true,
    }
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('old-v5'),
      indexes: () => Promise.resolve(true),
      query: (async () => ({ kind: 'overview', testMetadata: true, scope: 'production', workspaceScope })) as unknown as CodegraphStoreProvider['query'],
    })
    const result = await ctx.codegraph.query({ operation: 'overview', roots: ['/repo/b', '/repo/a'], limit: 20 }) as { scope?: unknown; symbolScope?: unknown }
    expect(result.scope).toBe(workspaceScope)
    expect(result.scope).toMatchObject({ graphId: 'g-partial', legacy: false, partial: true, roots: [
      { coverage: 'indexed', filesIndexed: 2 },
      { coverage: 'unavailable', unavailableReason: 'unreadable' },
    ] })
    expect(result.symbolScope).toBe('production')
  })

  it('normalises an older legacy overview answer to a legacy graph scope plus symbolScope', async () => {
    const ctx = await seam()
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('old-legacy'),
      indexes: () => Promise.resolve(true),
      query: (async () => ({ kind: 'overview', testMetadata: false, scope: 'all' })) as unknown as CodegraphStoreProvider['query'],
    })
    const result = await ctx.codegraph.query({ operation: 'overview', projectRoot: '/repo' } as CodegraphRequest) as { scope?: unknown; symbolScope?: unknown }
    expect(result.symbolScope).toBe('all')
    expect(result.scope).toMatchObject({
      kind: 'graph',
      graphId: expect.any(String),
      legacy: true,
      partial: false,
      roots: [{ path: normalizeRootPath('/repo'), coverage: 'indexed' }],
    })
  })
})
