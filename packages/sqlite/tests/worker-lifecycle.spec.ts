import { afterEach, describe, expect, it, vi } from 'vitest'
import { rootGate, CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphRequest } from '@jktantan/dsh-plugin-codegraph-service'
import {
  QueryWorkerPool,
  QueryWorkerUnavailableError,
  errorFromResponse,
  serializeError,
} from '../src/worker.ts'
import type { QueryWorkerPort } from '../src/worker.ts'

type Listener = (...args: unknown[]) => void

interface WorkerQueryMessage {
  readonly id: number
  readonly config: unknown
  readonly request: unknown
  readonly cancel: SharedArrayBuffer
  readonly deadline?: number
}

class FakePort implements QueryWorkerPort {
  readonly listeners = new Map<string, Listener[]>()
  readonly posted: unknown[] = []
  readonly terminated: number[] = []
  onPost: ((message: unknown) => void) | undefined

  on(event: 'message' | 'error' | 'exit', listener: Listener): unknown {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  postMessage(message: unknown): void {
    this.posted.push(message)
    this.onPost?.(message)
  }

  terminate(): Promise<number> {
    this.terminated.push(this.terminated.length + 1)
    return Promise.resolve(0)
  }

  emit(event: 'message' | 'error' | 'exit', ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }
}

const CONFIG = { maxOpenDatabases: 2, maxTraversalNodes: 10_000, maxStalenessChecks: 500 }
const REQUEST: CodegraphRequest = { operation: 'status', projectRoot: '/repo' }
const pools: QueryWorkerPool[] = []
let keySequence = 0

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
const nextGateKey = (): string => `worker-lifecycle:${++keySequence}`

function isQueryMessage(message: unknown): message is WorkerQueryMessage {
  if (typeof message !== 'object' || message === null) return false
  const record = message as { type?: unknown; id?: unknown }
  return record.type === undefined && typeof record.id === 'number'
}

function harness(size = 1, options?: { retryDelayMs?: number; now?: () => number }) {
  const ports: FakePort[] = []
  let onPost: ((port: FakePort, message: unknown) => void) | undefined
  const pool = new QueryWorkerPool(CONFIG, size, () => {
    const port = new FakePort()
    port.onPost = message => onPost?.(port, message)
    ports.push(port)
    return port
  }, options)
  pools.push(pool)
  return {
    pool,
    ports,
    setOnPost(handler: ((port: FakePort, message: unknown) => void) | undefined) { onPost = handler },
  }
}

afterEach(() => {
  for (const pool of pools.splice(0)) pool.close()
})

describe('query worker lifecycle', () => {
  it('preserves non-CodegraphError name, code, errcode and cause across the worker boundary', () => {
    class SqliteDriverError extends Error {
      readonly code = 'SQLITE_BUSY'
      readonly errcode = 5
      readonly errno = 16

      constructor(message: string) {
        super(message)
        this.name = 'SqliteDriverError'
      }
    }

    const driver = new SqliteDriverError('database is locked')
    const serialized = serializeError(driver)
    expect(serialized).toEqual({
      message: 'database is locked',
      name: 'SqliteDriverError',
      code: 'SQLITE_BUSY',
      errcode: 5,
      errno: 16,
    })
    const restored = errorFromResponse(serialized)
    expect(restored).toBeInstanceOf(Error)
    expect(restored).not.toBeInstanceOf(CodegraphError)
    expect(restored).toMatchObject({
      name: 'SqliteDriverError',
      message: 'database is locked',
      code: 'SQLITE_BUSY',
      errcode: 5,
      errno: 16,
    })

    const cause = Object.assign(new Error('disk disconnected'), {
      name: 'SqliteIoError',
      code: 'SQLITE_IOERR',
      errcode: 10,
    })
    const wrapped = Object.assign(new RangeError('query failed'), {
      code: 'E_RANGE',
      errcode: 77,
      cause,
    })
    const roundTripped = errorFromResponse(serializeError(wrapped))
    expect(roundTripped).toMatchObject({
      name: 'RangeError',
      message: 'query failed',
      code: 'E_RANGE',
      errcode: 77,
    })
    expect((roundTripped as Error & { cause?: unknown }).cause).toMatchObject({
      name: 'SqliteIoError',
      message: 'disk disconnected',
      code: 'SQLITE_IOERR',
      errcode: 10,
    })

    const codegraph = errorFromResponse(serializeError(new CodegraphError('graph is broken', 'CODEGRAPH_MALFORMED_INDEX')))
    expect(codegraph).toBeInstanceOf(CodegraphError)
    expect(codegraph).toMatchObject({
      name: 'CodegraphError',
      message: 'graph is broken',
      code: 'CODEGRAPH_MALFORMED_INDEX',
    })
  })

  it('cancels queries queued behind a root gate without spawning a worker or leaking a gate waiter', async () => {
    const key = nextGateKey()
    const held = await rootGate.acquireWrite(key)
    try {
      const { pool, ports, setOnPost } = harness(1)
      const firstAbort = new AbortController()
      const secondAbort = new AbortController()
      const first = pool.query(REQUEST, key, { signal: firstAbort.signal })
      const firstResult = expect(first).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
      const second = pool.query(REQUEST, key, { signal: secondAbort.signal })
      const secondResult = expect(second).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
      await flush()
      expect(ports).toHaveLength(0)
      expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: true, queuedReaders: 1, queuedWriters: 0 })
      expect(pool.health()).toMatchObject({ queued: 2, busyWorkers: 0, workers: 0 })

      firstAbort.abort(new Error('caller gave up'))
      await firstResult
      await flush()
      expect(ports).toHaveLength(0)
      expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: true, queuedReaders: 1, queuedWriters: 0 })

      secondAbort.abort(new Error('caller left too'))
      await secondResult
      await flush()
      expect(ports).toHaveLength(0)
      expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
      expect(pool.health()).toEqual({ state: 'healthy', workers: 0, busyWorkers: 0, queued: 0, consecutiveFailures: 0 })
      held.release()

      setOnPost((port, message) => {
        if (!isQueryMessage(message)) return
        queueMicrotask(() => port.emit('message', { id: message.id, ok: true, result: { recovered: true }, gateKeys: [key] }))
      })
      await expect(pool.query(REQUEST, key)).resolves.toEqual({ recovered: true })
      expect(ports).toHaveLength(1)
      expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
    } finally {
      held.release()
    }
  })

  it('does not hold a read gate for a task queued behind a busy worker, so a writer is granted first', async () => {
    const key = nextGateKey()
    const { pool, ports } = harness(1)
    const first = pool.query(REQUEST, key)
    const second = pool.query(REQUEST, key)
    await flush()
    expect(ports).toHaveLength(1)
    const port = ports[0]!
    const firstDispatch = port.posted.find(isQueryMessage)
    expect(firstDispatch).toBeDefined()
    expect(pool.health()).toEqual({ state: 'healthy', workers: 1, busyWorkers: 1, queued: 1, consecutiveFailures: 0 })
    expect(rootGate.snapshot(key)).toEqual({ readers: 1, writer: false, queuedReaders: 0, queuedWriters: 0 })

    const writerPromise = rootGate.acquireWrite(key)
    await flush()
    expect(rootGate.snapshot(key)).toEqual({ readers: 1, writer: false, queuedReaders: 0, queuedWriters: 1 })

    port.emit('message', { id: firstDispatch!.id, ok: true, result: { first: true }, gateKeys: [key] })
    await expect(first).resolves.toEqual({ first: true })
    const writer = await writerPromise
    expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: true, queuedReaders: 1, queuedWriters: 0 })
    await flush()
    expect(port.posted.filter(isQueryMessage)).toHaveLength(1)

    writer.release()
    await flush()
    const dispatches = port.posted.filter(isQueryMessage)
    expect(dispatches).toHaveLength(2)
    port.emit('message', { id: dispatches[1]!.id, ok: true, result: { second: true }, gateKeys: [key] })
    await expect(second).resolves.toEqual({ second: true })
    expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
  })

  it('cancels a running worker query, keeps the read lease until acknowledgement, and ignores its late result', async () => {
    const key = nextGateKey()
    const { pool, ports, setOnPost } = harness(1)
    const controller = new AbortController()
    const pending = pool.query(REQUEST, key, { signal: controller.signal })
    const expectation = expect(pending).rejects.toMatchObject({ code: 'CODEGRAPH_CANCELLED' })
    const resolved = vi.fn()
    void pending.then(resolved, () => undefined)
    await flush()
    expect(ports).toHaveLength(1)
    const port = ports[0]!
    const dispatch = port.posted.find(isQueryMessage)
    expect(dispatch).toBeDefined()
    const flags = new Int32Array(dispatch!.cancel)
    expect(Atomics.load(flags, 0)).toBe(0)
    expect(rootGate.snapshot(key)).toEqual({ readers: 1, writer: false, queuedReaders: 0, queuedWriters: 0 })

    controller.abort(new Error('cancel running'))
    await expectation
    expect(Atomics.load(flags, 0)).toBe(1)
    expect(port.posted).toContainEqual({ type: 'cancel', id: dispatch!.id })
    expect(rootGate.snapshot(key).readers).toBe(1)
    expect(pool.health()).toMatchObject({ workers: 1, busyWorkers: 1, queued: 0 })

    port.emit('message', { id: dispatch!.id, ok: true, result: { stale: true }, gateKeys: [key] })
    await flush()
    expect(resolved).not.toHaveBeenCalled()
    expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
    expect(pool.health()).toEqual({ state: 'healthy', workers: 1, busyWorkers: 0, queued: 0, consecutiveFailures: 0 })

    setOnPost((workerPort, message) => {
      if (!isQueryMessage(message)) return
      queueMicrotask(() => workerPort.emit('message', { id: message.id, ok: true, result: { fresh: true }, gateKeys: [key] }))
    })
    await expect(pool.query(REQUEST, key)).resolves.toEqual({ fresh: true })
    expect(ports).toHaveLength(1)
    expect(resolved).not.toHaveBeenCalled()
    expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
  })

  it('times out a running worker query, signals the worker, and holds its read lease until actual completion', async () => {
    const key = nextGateKey()
    const { pool, ports } = harness(1)
    const pending = pool.query(REQUEST, key, { deadline: Date.now() + 50 })
    await expect(pending).rejects.toMatchObject({ code: 'CODEGRAPH_TIMEOUT' })
    expect(ports).toHaveLength(1)
    const port = ports[0]!
    const dispatch = port.posted.find(isQueryMessage)
    expect(dispatch).toBeDefined()
    const flags = new Int32Array(dispatch!.cancel)
    expect(Atomics.load(flags, 0)).toBe(1)
    expect(port.posted).toContainEqual({ type: 'cancel', id: dispatch!.id })
    expect(rootGate.snapshot(key).readers).toBe(1)

    port.emit('message', { id: dispatch!.id, ok: true, result: { stale: true }, gateKeys: [key] })
    await flush()
    expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
    expect(pool.health()).toEqual({ state: 'healthy', workers: 1, busyWorkers: 0, queued: 0, consecutiveFailures: 0 })
  })

  it('expires a queued gate wait at its deadline without spawning or leaking state', async () => {
    const key = nextGateKey()
    const held = await rootGate.acquireWrite(key)
    try {
      const { pool, ports } = harness(1)
      const pending = pool.query(REQUEST, key, { deadline: Date.now() + 30 })
      await expect(pending).rejects.toMatchObject({ code: 'CODEGRAPH_TIMEOUT' })
      await flush()
      expect(ports).toHaveLength(0)
      expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
      expect(pool.health()).toEqual({ state: 'healthy', workers: 0, busyWorkers: 0, queued: 0, consecutiveFailures: 0 })
    } finally {
      held.release()
    }
  })

  it('reports degraded health after a worker crash, releases its lease, and recovers on a later query', async () => {
    const key = nextGateKey()
    const { pool, ports, setOnPost } = harness(1)
    setOnPost((port, message) => {
      if (!isQueryMessage(message)) return
      queueMicrotask(() => port.emit('error', new Error('worker crashed')))
    })
    const failure = await pool.query(REQUEST, key).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(QueryWorkerUnavailableError)
    expect(failure).toMatchObject({ message: 'worker crashed' })
    await flush()
    expect(ports).toHaveLength(1)
    expect(ports[0]!.terminated).toHaveLength(1)
    expect(pool.health()).toEqual({
      state: 'degraded',
      workers: 0,
      busyWorkers: 0,
      queued: 0,
      consecutiveFailures: 1,
      lastError: 'worker crashed',
    })
    expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })

    setOnPost((port, message) => {
      if (!isQueryMessage(message)) return
      queueMicrotask(() => port.emit('message', { id: message.id, ok: true, result: { recovered: true }, gateKeys: [key] }))
    })
    await expect(pool.query(REQUEST, key)).resolves.toEqual({ recovered: true })
    expect(ports).toHaveLength(2)
    expect(pool.health()).toEqual({ state: 'healthy', workers: 1, busyWorkers: 0, queued: 0, consecutiveFailures: 0 })
    await expect(pool.query(REQUEST, key)).resolves.toEqual({ recovered: true })
    expect(ports).toHaveLength(2)
    expect(rootGate.snapshot(key)).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
  })
})
