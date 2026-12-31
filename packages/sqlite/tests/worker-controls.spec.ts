/**
 * R26 query-worker control boundaries: structured error transport, worker-loop cancellation
 * flags, fair requeueing, queue cancellation, spawn recovery, gate failures and drain cleanup.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rootGate, CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphRequest } from '@jktantan/dsh-plugin-codegraph-service'
import { GraphPool } from '../src/database.ts'
import {
  attachQueryWorker,
  errorFromResponse,
  QueryWorkerPool,
  QueryWorkerUnavailableError,
  serializeError,
} from '../src/worker.ts'
import type { QueryWorkerPort } from '../src/worker.ts'

type Listener = (...args: unknown[]) => void

class ControlPort implements QueryWorkerPort {
  readonly listeners = new Map<string, Listener[]>()
  readonly posted: unknown[] = []
  throwOn: string | undefined
  terminateRejects = false

  on(event: 'message' | 'error' | 'exit', listener: Listener): unknown {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  postMessage(message: unknown): void {
    this.posted.push(message)
    const type = (message as { type?: unknown } | null)?.type
    if (this.throwOn === 'all' || (typeof type === 'string' && type === this.throwOn)) {
      throw new Error(`post failed: ${String(type ?? 'response')}`)
    }
  }

  terminate(): Promise<number> {
    if (this.terminateRejects) return Promise.reject(new Error('terminate failed'))
    return Promise.resolve(0)
  }

  emit(event: 'message' | 'error' | 'exit', ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }

  queries(): Array<{ id: number; request: unknown; cancel: SharedArrayBuffer; deadline?: number }> {
    return this.posted.filter((message): message is { id: number; request: unknown; cancel: SharedArrayBuffer; deadline?: number } => {
      const record = message as { type?: unknown; id?: unknown } | null
      return record !== null && typeof record === 'object' && record.type === undefined && typeof record.id === 'number'
    })
  }
}

const CONFIG = { maxOpenDatabases: 2, maxTraversalNodes: 10_000, maxStalenessChecks: 500 }
const REQUEST: CodegraphRequest = { operation: 'status', projectRoot: '/repo' }
const pools: QueryWorkerPool[] = []
let keySequence = 0
const key = (): string => `worker-controls:${++keySequence}`
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

async function until(check: () => boolean, limit = 200): Promise<void> {
  for (let i = 0; i < limit && !check(); i += 1) await flush()
  expect(check()).toBe(true)
}

function makePool(create: () => QueryWorkerPort, size = 1, options?: { retryDelayMs?: number; now?: () => number }): QueryWorkerPool {
  const pool = new QueryWorkerPool(CONFIG, size, create, options)
  pools.push(pool)
  return pool
}

afterEach(() => {
  for (const pool of pools.splice(0)) pool.close()
  vi.restoreAllMocks()
})

describe('worker transport normalization', () => {
  it('serializes primitives, plain records and bounded non-Error cause chains', () => {
    expect(serializeError(null)).toEqual({ message: 'null' })
    expect(serializeError(42)).toEqual({ message: '42' })
    expect(serializeError({})).toEqual({ message: '[object Object]' })
    expect(serializeError({ message: 'plain', syscall: 'open', code: {}, errcode: [], errno: null, cause: 'because' }))
      .toEqual({ message: 'plain', syscall: 'open', cause: 'because' })
    expect(serializeError({ name: 'Plain', message: 'outer', code: 7, errcode: 'E', errno: 2, cause: { message: 'inner', cause: 'deep' } }))
      .toEqual({ name: 'Plain', message: 'outer', code: 7, errcode: 'E', errno: 2, cause: { message: 'inner', cause: 'deep' } })
    const deep = serializeError({ message: 'a', cause: { message: 'b', cause: { message: 'c', cause: { message: 'd', cause: 'dropped' } } } })
    expect(deep).toEqual({ message: 'a', cause: { message: 'b', cause: { message: 'c', cause: { message: 'd' } } } })
    expect(serializeError(new Error('string cause', { cause: 'because' })).cause).toBe('because')
  })

  it('rebuilds default, plain, structured and nested errors with cause values', () => {
    expect(errorFromResponse(undefined)).toEqual(new Error('query worker failed'))
    const plain = errorFromResponse({ message: 'x', code: 12, name: 'Other', errcode: 'E', errno: 7, syscall: 'read', cause: 'why' })
    expect(plain).toBeInstanceOf(Error)
    expect(plain).not.toBeInstanceOf(CodegraphError)
    expect(plain).toMatchObject({ name: 'Other', message: 'x', code: 12, errcode: 'E', errno: 7, syscall: 'read', cause: 'why' })
    const graph = errorFromResponse({ message: 'outer', code: 'E_OUTER', cause: { message: 'inner', code: 'E_INNER' } })
    expect(graph).toBeInstanceOf(CodegraphError)
    expect(graph).toMatchObject({ name: 'CodegraphError', code: 'E_OUTER', cause: { code: 'E_INNER' } })
  })
})

describe('the worker message loop controls', () => {
  it('honours cancellation flags and deadlines, ignores cancel envelopes and serializes config failures', async () => {
    const port = new ControlPort()
    const responses: unknown[] = []
    const original = port.postMessage.bind(port)
    port.postMessage = (message: unknown) => {
      responses.push(message)
      original(message)
    }
    attachQueryWorker(port)
    port.emit('message', { type: 'cancel' })
    port.emit('message', { type: 'drain', id: 1, gateKey: 'empty-pool' })
    await until(() => responses.some(message => (message as { id?: number }).id === 1))
    expect(responses.find(message => (message as { id?: number }).id === 1)).toMatchObject({ type: 'drained', id: 1, ok: true, gateKeys: [] })

    const badConfig = Object.defineProperty({}, 'maxOpenDatabases', { get() { throw new Error('bad worker config') } })
    port.emit('message', { id: 2, config: badConfig, request: REQUEST })
    await until(() => responses.some(message => (message as { id?: number }).id === 2))
    expect(responses.find(message => (message as { id?: number }).id === 2)).toMatchObject({ id: 2, ok: false, error: { message: 'bad worker config' } })

    const request = { operation: 'node', projectRoot: '/missing-worker-root', symbol: 'x', limit: 5 } as const
    vi.spyOn(GraphPool.prototype, 'openGraphKeys').mockReturnValueOnce(undefined as unknown as string[])
    port.emit('message', { id: 3, config: CONFIG, request, cancel: new ArrayBuffer(4), deadline: Date.now() + 5_000 })
    const flags = new SharedArrayBuffer(4)
    port.emit('message', { id: 4, config: CONFIG, request, cancel: flags })
    const cancelled = new SharedArrayBuffer(4)
    new Int32Array(cancelled)[0] = 1
    port.emit('message', { id: 5, config: CONFIG, request, cancel: cancelled })
    await until(() => [3, 4, 5].every(id => responses.some(message => (message as { id?: number }).id === id)))
    expect(responses.find(message => (message as { id?: number }).id === 5)).toMatchObject({ id: 5, ok: false, error: { code: 'CODEGRAPH_CANCELLED' } })

    vi.spyOn(GraphPool.prototype, 'drainGraph').mockRejectedValueOnce(new Error('drain exploded'))
    vi.spyOn(GraphPool.prototype, 'openGraphKeys').mockReturnValueOnce(undefined as unknown as string[])
    port.emit('message', { type: 'drain', id: 6, gateKey: 'missing-worker-root' })
    await until(() => responses.some(message => (message as { id?: number }).id === 6))
    expect(responses.find(message => (message as { id?: number }).id === 6)).toMatchObject({ type: 'drained', id: 6, ok: false, error: { message: 'drain exploded' } })

    port.throwOn = 'all'
    const before = port.posted.length
    port.emit('message', { type: 'drain', id: 7, gateKey: 'missing-worker-root' })
    port.emit('message', { id: 8, config: CONFIG, request })
    await flush(); await flush(); await flush()
    expect(port.posted.length).toBeGreaterThan(before)
  })
})

describe('query worker scheduling and cancellation', () => {
  it('requeues a gated job behind its same-graph queue when the only worker is taken', async () => {
    const ports: ControlPort[] = []
    const pool = makePool(() => { const port = new ControlPort(); ports.push(port); return port })
    const a1 = pool.query(REQUEST, key())
    const b = key()
    const b1 = pool.query(REQUEST, b)
    const b2 = pool.query(REQUEST, b)
    await flush()
    expect(ports).toHaveLength(1)
    const port = ports[0]!
    expect(port.queries()).toHaveLength(1)
    // Malformed, stale and drain messages do not disturb a busy slot.
    port.emit('message', null)
    port.emit('message', 'noise')
    port.emit('message', { type: 'drained', id: 999 })
    port.emit('message', { id: 999, ok: true, result: 'stale' })
    const first = port.queries()[0]!
    port.emit('message', { id: first.id, ok: true, result: { kind: 'status', ignored: 17 }, gateKeys: ['worker-controls:not-a-graph', 7] })
    await expect(a1).resolves.toMatchObject({ ignored: 17 })
    await until(() => port.queries().length === 2)
    const second = port.queries()[1]!
    port.emit('message', { id: second.id, ok: true, result: { order: 'b1' } })
    await expect(b1).resolves.toMatchObject({ order: 'b1' })
    await until(() => port.queries().length === 3)
    const third = port.queries()[2]!
    port.emit('message', { id: third.id, ok: true, result: { order: 'b2' } })
    await expect(b2).resolves.toMatchObject({ order: 'b2' })
    expect(pool.health()).toMatchObject({ state: 'healthy', workers: 1, busyWorkers: 0, queued: 0 })
  })

  it('requeues a gated job into a fresh queue when no same-graph work is waiting', async () => {
    const ports: ControlPort[] = []
    const pool = makePool(() => { const port = new ControlPort(); ports.push(port); return port })
    const a = pool.query(REQUEST, key())
    const b = pool.query(REQUEST, key())
    await flush()
    const port = ports[0]!
    expect(port.queries()).toHaveLength(1)
    port.emit('message', { id: port.queries()[0]!.id, ok: true, result: { order: 'a' } })
    await expect(a).resolves.toMatchObject({ order: 'a' })
    await until(() => port.queries().length === 2)
    port.emit('message', { id: port.queries()[1]!.id, ok: true, result: { order: 'b' } })
    await expect(b).resolves.toMatchObject({ order: 'b' })
  })

  it('removes a queued job from its graph queue without disturbing the running or remaining queued work', async () => {
    const ports: ControlPort[] = []
    const pool = makePool(() => { const port = new ControlPort(); ports.push(port); return port })
    const k = key()
    const running = pool.query(REQUEST, k)
    await flush()
    const port = ports[0]!
    const firstAbort = new AbortController()
    const secondAbort = new AbortController()
    const middle = pool.query(REQUEST, k, { signal: firstAbort.signal })
    const tail = pool.query(REQUEST, k, { signal: secondAbort.signal })
    const middleRejected = expect(middle).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
    const tailRejected = expect(tail).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
    expect(pool.health().queued).toBe(2)
    firstAbort.abort(new Error('drop middle'))
    await middleRejected
    expect(pool.health().queued).toBe(1)
    secondAbort.abort(new Error('drop tail'))
    await tailRejected
    expect(pool.health().queued).toBe(0)
    const query = port.queries()[0]!
    port.emit('message', { id: query.id, ok: true, result: { kind: 'status' } })
    await expect(running).resolves.toMatchObject({ kind: 'status' })
  })

  it('rejects pre-cancelled and closed queries and reports closed health without a retry delay', () => {
    const pool = makePool(() => new ControlPort(), 1, { retryDelayMs: 500, now: () => 0 })
    const aborted = new AbortController()
    aborted.abort(new CodegraphError('pre-aborted', 'CODEGRAPH_CANCELLED'))
    return Promise.all([
      expect(pool.query(REQUEST, key(), { signal: aborted.signal })).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' }),
      expect(pool.query(REQUEST, key(), { deadline: Date.now() - 1 })).rejects.toMatchObject({ code: 'CODEGRAPH_TIMEOUT' }),
    ]).then(async () => {
      pool.close()
      pool.close()
      expect(pool.health()).toMatchObject({ state: 'closed' })
      expect(pool.health()).not.toHaveProperty('retryAfterMs')
      await expect(pool.query(REQUEST, key())).rejects.toBeInstanceOf(QueryWorkerUnavailableError)
    })
  })

  it('cancels a running job, tolerates a failing cancel post and releases its lease when terminate rejects', async () => {
    const ports: ControlPort[] = []
    const pool = makePool(() => { const port = new ControlPort(); ports.push(port); return port })
    const port = ports[0] ?? new ControlPort()
    const pool2 = pool
    const k = key()
    const controller = new AbortController()
    const pending = pool2.query(REQUEST, k, { signal: controller.signal })
    await flush()
    const active = ports[0]!
    void port
    active.throwOn = 'cancel'
    active.terminateRejects = true
    const rejected = expect(pending).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
    controller.abort(new Error('stop now'))
    await rejected
    await flush()
    expect(active.posted.some(message => (message as { type?: unknown }).type === 'cancel')).toBe(true)
    expect(pool2.health()).toMatchObject({ state: 'degraded', workers: 0 })
    // A late worker response after the slot was discarded is ignored.
    active.emit('message', { id: 1, ok: true, result: {} })
  })

  it('closes while a cancelled job still awaits its worker acknowledgement and late result', async () => {
    const ports: ControlPort[] = []
    const pool = makePool(() => { const port = new ControlPort(); ports.push(port); return port })
    const controller = new AbortController()
    const pending = pool.query(REQUEST, key(), { signal: controller.signal })
    await flush()
    const port = ports[0]!
    const query = port.queries()[0]!
    const rejected = expect(pending).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
    controller.abort(new Error('caller left'))
    await rejected
    expect(port.posted.filter(message => (message as { type?: unknown }).type === 'cancel')).toHaveLength(1)
    pool.close()
    expect(pool.health().state).toBe('closed')
    port.emit('message', { id: query.id, ok: true, result: { late: true } })
    await flush()
  })

  it('degrades on spawn failure, fails queued and gated work once, blocks during cooldown and recovers', async () => {
    let now = 0
    let broken = true
    const ports: ControlPort[] = []
    const pool = makePool(() => {
      if (broken) throw 'spawn unavailable'
      const port = new ControlPort(); ports.push(port); return port
    }, 1, { retryDelayMs: 1_000, now: () => now })
    const a = key()
    const b = key()
    const failures = [pool.query(REQUEST, a), pool.query(REQUEST, a), pool.query(REQUEST, b)].map(pending => expect(pending).rejects.toBeInstanceOf(QueryWorkerUnavailableError))
    await Promise.all(failures)
    expect(pool.health()).toMatchObject({ state: 'degraded', workers: 0, queued: 0, consecutiveFailures: 1, lastError: 'spawn unavailable', retryAfterMs: 1_000 })
    await expect(pool.query(REQUEST, key())).rejects.toThrow('spawn unavailable')
    pool.close()
    expect(pool.health()).not.toHaveProperty('retryAfterMs')
    // A fresh pool recovers once its retry instant arrives and a successful answer clears health.
    const recovering = makePool(() => {
      if (broken) throw 'spawn unavailable'
      broken = false
      const port = new ControlPort(); ports.push(port); return port
    }, 1, { retryDelayMs: 1_000, now: () => now })
    await expect(recovering.query(REQUEST, key())).rejects.toMatchObject({ message: 'spawn unavailable' })
    await expect(recovering.query(REQUEST, key())).rejects.toMatchObject({ message: 'spawn unavailable' })
    broken = false
    now = 1_000
    const pending = recovering.query(REQUEST, key())
    await until(() => ports.length === 1 && ports[0]!.queries().length === 1)
    const port = ports[0]!
    port.emit('message', { id: port.queries()[0]!.id, ok: true, result: { recovered: true } })
    await expect(pending).resolves.toMatchObject({ recovered: true })
    expect(recovering.health()).toEqual({ state: 'healthy', workers: 1, busyWorkers: 0, queued: 0, consecutiveFailures: 0 })
  })

  it('closes a settled gating cancellation before the gate rejection callback can clean its map entry', async () => {
    const k = key()
    const held = await rootGate.acquireWrite(k)
    try {
      const pool = makePool(() => new ControlPort())
      const controller = new AbortController()
      const pending = pool.query(REQUEST, k, { signal: controller.signal })
      const rejected = expect(pending).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
      await flush()
      expect(pool.health().queued).toBe(1)
      controller.abort(new Error('leave gating'))
      pool.close()
      await rejected
      await flush()
    } finally {
      held.release()
    }
  })

  it('preserves an explicitly typed unavailable spawn error and closes immediately during gating', async () => {
    const typed = new QueryWorkerUnavailableError('typed spawn refusal')
    const pool = makePool(() => { throw typed })
    await expect(pool.query(REQUEST, key())).rejects.toBe(typed)
    expect(pool.health()).toMatchObject({ state: 'degraded', workers: 0, queued: 0 })
    let spawned = 0
    const gating = makePool(() => { spawned += 1; return new ControlPort() })
    const pending = gating.query(REQUEST, key())
    gating.close()
    await expect(pending).rejects.toMatchObject({ message: 'query worker pool closed' })
    await flush()
    expect(spawned).toBe(0)
  })

  it('maps gate rejections to typed cancellation, timeout and original errors', async () => {
    const pool = makePool(() => new ControlPort())
    const own = new CodegraphError('gate refused', 'E_GATE')
    const timeout = Object.assign(new Error('timed out in gate'), { name: 'TimeoutError' })
    const timeoutCode = Object.assign(new Error('timeout code in gate'), { code: 'CODEGRAPH_TIMEOUT' })
    const spy = vi.spyOn(rootGate, 'acquireRead')
    spy.mockRejectedValueOnce(own)
    await expect(pool.query(REQUEST, key())).rejects.toBe(own)
    spy.mockRejectedValueOnce(timeout)
    await expect(pool.query(REQUEST, key())).rejects.toMatchObject({ code: 'CODEGRAPH_TIMEOUT', cause: timeout })
    spy.mockRejectedValueOnce(timeoutCode)
    await expect(pool.query(REQUEST, key())).rejects.toMatchObject({ code: 'CODEGRAPH_TIMEOUT', cause: timeoutCode })
    spy.mockRejectedValueOnce(new Error('gate broke'))
    await expect(pool.query(REQUEST, key())).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED', cause: expect.objectContaining({ message: 'gate broke' }) })
    spy.mockRejectedValueOnce('plain gate failure')
    await expect(pool.query(REQUEST, key())).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED', cause: 'plain gate failure' })
    const controller = new AbortController()
    spy.mockRejectedValueOnce(new Error('signal gate broke'))
    await expect(pool.query(REQUEST, key(), { signal: controller.signal })).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED', cause: expect.objectContaining({ message: 'signal gate broke' }) })
    spy.mockRejectedValueOnce(new Error('deadline gate broke'))
    await expect(pool.query(REQUEST, key(), { deadline: Date.now() + 5_000 })).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED', cause: expect.objectContaining({ message: 'deadline gate broke' }) })
    let clock = 0
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    spy.mockImplementationOnce(() => { clock = 1_000; return Promise.reject(new Error('late gate failure')) })
    await expect(pool.query(REQUEST, key(), { deadline: 100 })).rejects.toMatchObject({ code: 'CODEGRAPH_TIMEOUT' })
    now.mockRestore()
  })
})

describe('query worker drains', () => {
  it('acknowledges drains, rejects failed drains, survives removal during a drain and reports post failures', async () => {
    const ports: ControlPort[] = []
    const pool = makePool(() => { const port = new ControlPort(); ports.push(port); return port })
    const ask = async (gateKey: string) => {
      const pending = pool.query(REQUEST, gateKey)
      await until(() => ports.length > 0 && ports.at(-1)!.queries().length > 0)
      const port = ports.at(-1)!
      const query = port.queries().at(-1)!
      port.emit('message', { id: query.id, ok: true, result: { kind: 'status' }, gateKeys: [gateKey, 7] })
      await pending
      return port
    }
    const k = key()
    const port = await ask(k)
    let firstId = 0
    const drain1 = pool.drain(k)
    const drainMessage = port.posted.find(message => (message as { type?: unknown }).type === 'drain') as { id: number }
    firstId = drainMessage.id
    expect(drainMessage).toMatchObject({ type: 'drain', gateKey: k })
    port.emit('message', { type: 'drained', id: 9_999, ok: true })
    port.emit('message', { type: 'drained', id: firstId, ok: true, gateKeys: [k] })
    await drain1

    let rejectedId = 0
    const rejectedDrain = pool.drain(k)
    rejectedId = (port.posted.filter(message => (message as { type?: unknown }).type === 'drain').at(-1) as { id: number }).id
    port.emit('message', { type: 'drained', id: rejectedId, ok: false, error: { message: 'cannot close handle' }, gateKeys: [k] })
    await expect(rejectedDrain).rejects.toThrow('cannot close handle')

    const unnamedDrain = pool.drain(k)
    const unnamedId = (port.posted.filter(message => (message as { type?: unknown }).type === 'drain').at(-1) as { id: number }).id
    port.emit('message', { type: 'drained', id: unnamedId, ok: false, gateKeys: [k] })
    await expect(unnamedDrain).rejects.toThrow('query worker drain failed')
    const again = pool.drain(k)
    const againId = (port.posted.filter(message => (message as { type?: unknown }).type === 'drain').at(-1) as { id: number }).id
    port.emit('message', { type: 'drained', id: againId, ok: true })
    await again
    // An empty gate keeps the cached gates when the drained acknowledgement omits them.
    const pendingRemoval = pool.drain(k)
    const removalId = (port.posted.filter(message => (message as { type?: unknown }).type === 'drain').at(-1) as { id: number }).id
    expect(removalId).toBeGreaterThan(againId)
    port.emit('error', new Error('worker disappeared during drain'))
    await pendingRemoval
    expect(pool.health()).toMatchObject({ state: 'degraded', workers: 0 })

    // A replacement worker reuses the key; a drain post failure removes it without rejecting drain.
    const replacement = await ask(k)
    replacement.throwOn = 'drain'
    await pool.drain(k)
    expect(replacement.posted.some(message => (message as { type?: unknown }).type === 'drain')).toBe(true)
    expect(pool.health()).toMatchObject({ state: 'degraded', workers: 0 })
    // Draining a key no worker caches is an immediate no-op.
    await pool.drain(key())
  })
})
