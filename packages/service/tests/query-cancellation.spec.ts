import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph, {
  CodegraphError,
  CodegraphStoreId,
  normalizeRootPath,
} from '../src/index.ts'
import type { CodegraphRequest, CodegraphStoreProvider } from '../src/index.ts'

const STATUS = {
  kind: 'status' as const,
  projectRoot: '/repo',
  fileCount: 1,
  nodeCount: 2,
  edgeCount: 3,
  languages: [],
  formatVersion: 5,
  indexedAt: null,
  staleFileCount: 0,
  staleFileCountTruncated: false,
}

const STATUS_REQUEST = { operation: 'status', projectRoot: '/repo' } as const

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function seam(query: (...args: unknown[]) => Promise<unknown>, indexes = vi.fn(() => Promise.resolve(true))) {
  const ctx = new Context()
  await ctx.plugin(Codegraph)
  ctx.codegraph.registerStore({
    id: CodegraphStoreId('cancellation-stub'),
    indexes: indexes as unknown as CodegraphStoreProvider['indexes'],
    query: query as unknown as CodegraphStoreProvider['query'],
  })
  return { ctx, indexes }
}

describe('codegraph query cancellation and timeout', () => {
  it('keeps the two-argument store call for an options object with signal only', async () => {
    const calls: unknown[][] = []
    const query = vi.fn(async (...args: unknown[]) => { calls.push(args); return STATUS })
    const { ctx } = await seam(query)
    const controller = new AbortController()
    const result = await ctx.codegraph.query(STATUS_REQUEST as CodegraphRequest, { signal: controller.signal })
    expect(result).toMatchObject({ kind: 'status' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toHaveLength(2)
    expect(calls[0]![1]).toBe(controller.signal)
    expect(calls[0]![0]).toMatchObject({ operation: 'status', projectRoot: normalizeRootPath('/repo') })
  })

  it('forwards a timeout-derived signal and deadline and maps expiry to CODEGRAPH_TIMEOUT', async () => {
    const calls: unknown[][] = []
    const query = vi.fn((...args: unknown[]) => {
      calls.push(args)
      const signal = args[1] as AbortSignal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
      })
    })
    const { ctx } = await seam(query)
    const controller = new AbortController()
    const pending = ctx.codegraph.query(STATUS_REQUEST as CodegraphRequest, { signal: controller.signal, timeoutMs: 15 })
    const expectation = expect(pending).rejects.toMatchObject({
      name: 'CodegraphError',
      code: 'CODEGRAPH_TIMEOUT',
      message: 'the code graph query timed out after 15 ms',
    })
    await expectation
    expect(calls).toHaveLength(1)
    const forwardedSignal = calls[0]![1] as AbortSignal
    const context = calls[0]![2] as { deadline?: number }
    expect(forwardedSignal).not.toBe(controller.signal)
    expect(forwardedSignal.aborted).toBe(true)
    expect(typeof context.deadline).toBe('number')
    expect(controller.signal.aborted).toBe(false)
  })

  it('maps an external abort to CODEGRAPH_CANCELLED even when the store rejects with the raw reason', async () => {
    const calls: unknown[][] = []
    const entered: { resolve?: () => void } = {}
    const ready = new Promise<void>(resolve => { entered.resolve = resolve })
    const query = vi.fn((...args: unknown[]) => {
      calls.push(args)
      const signal = args[1] as AbortSignal
      entered.resolve?.()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
      })
    })
    const { ctx } = await seam(query)
    const controller = new AbortController()
    const reason = new Error('user stopped waiting')
    const pending = ctx.codegraph.query(STATUS_REQUEST as CodegraphRequest, { signal: controller.signal })
    const expectation = expect(pending).rejects.toMatchObject({
      name: 'CodegraphError',
      code: 'CODEGRAPH_CANCELLED',
      cause: reason,
    })
    await ready
    controller.abort(reason)
    await expectation
    expect((calls[0]![1] as AbortSignal).aborted).toBe(true)
    expect(calls[0]).toHaveLength(2)
  })

  it('rejects a stale result that arrives after the timeout fired', async () => {
    const result = deferred<unknown>()
    const query = vi.fn(() => result.promise)
    const { ctx } = await seam(query)
    const pending = ctx.codegraph.query(STATUS_REQUEST as CodegraphRequest, { timeoutMs: 15 })
    const expectation = expect(pending).rejects.toMatchObject({ code: 'CODEGRAPH_TIMEOUT' })
    // The stub deliberately ignores its signal; the late answer must not be published.
    await new Promise(resolve => setTimeout(resolve, 35))
    result.resolve(STATUS)
    await expectation
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('rejects a pre-aborted caller before selecting or querying a store', async () => {
    const query = vi.fn(async () => STATUS)
    const { ctx, indexes } = await seam(query)
    const controller = new AbortController()
    controller.abort(new Error('already cancelled'))
    await expect(ctx.codegraph.query(STATUS_REQUEST as CodegraphRequest, controller.signal))
      .rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED', cause: expect.objectContaining({ message: 'already cancelled' }) })
    expect(indexes).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  it('preserves a structured CodegraphError abort reason and ordinary store failures', async () => {
    const stop = new CodegraphError('caller stopped the operation', 'CODEGRAPH_STOPPED')
    const structured = await seam(vi.fn(() => Promise.reject(new Error('unreached'))))
    const stopped = new AbortController()
    stopped.abort(stop)
    await expect(structured.ctx.codegraph.query(STATUS_REQUEST as CodegraphRequest, stopped.signal))
      .rejects.toBe(stop)
    const malformed = new CodegraphError('bad graph', 'CODEGRAPH_MALFORMED_INDEX')
    const ordinary = await seam(vi.fn(() => Promise.reject(malformed)))
    await expect(ordinary.ctx.codegraph.query(STATUS_REQUEST as CodegraphRequest))
      .rejects.toBe(malformed)
  })
})
