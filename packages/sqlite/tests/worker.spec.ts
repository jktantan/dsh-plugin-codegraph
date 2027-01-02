import { rm, stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph, { rootGate, CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphRequest } from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../src/index.ts'
import { GraphPool, databasePath, gateKeyForRequest } from '../src/database.ts'
import {
  attachQueryWorker,
  installQueryWorkerConstructorForTests,
  QueryWorkerPool,
  QueryWorkerUnavailableError,
  shouldOffloadQuery,
} from '../src/worker.ts'
import type { QueryWorkerPort } from '../src/worker.ts'
import { runStoreQuery } from '../src/run.ts'
import { seedProject } from './fixture.ts'

type Listener = (...args: unknown[]) => void

class FakePort implements QueryWorkerPort {
  static onPost: ((port: FakePort, message: unknown) => void) | undefined
  readonly listeners = new Map<string, Listener[]>()
  readonly posted: unknown[] = []
  terminated = 0
  terminateThrows = false
  postThrows = false

  on(event: 'message' | 'error' | 'exit', listener: Listener): unknown {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  postMessage(message: unknown): void {
    this.posted.push(message)
    if (this.postThrows) throw new Error('post failed')
    FakePort.onPost?.(this, message)
  }

  terminate(): Promise<number> {
    this.terminated += 1
    if (this.terminateThrows) throw new Error('terminate failed')
    return Promise.resolve(0)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }
}

class FakeWorker extends FakePort {
  static instances: FakeWorker[] = []
  static lastCode = ''
  static lastOptions: unknown

  constructor(code: string, options: unknown) {
    super()
    FakeWorker.lastCode = code
    FakeWorker.lastOptions = options
    FakeWorker.instances.push(this)
  }
}

const CONFIG = { maxOpenDatabases: 4, maxTraversalNodes: 20_000, maxStalenessChecks: 2_000 }
const roots: string[] = []
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const bridge of workerBridges.values()) await bridge.drain().catch(() => {})
  workerBridges.clear()
  FakePort.onPost = undefined
  FakeWorker.instances = []
  FakeWorker.lastCode = ''
  FakeWorker.lastOptions = undefined
  installQueryWorkerConstructorForTests(undefined)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function project(seed: Parameters<typeof seedProject>[0]): Promise<string> {
  const root = await seedProject(seed)
  roots.push(root)
  return root
}

async function mount(config?: Record<string, unknown>): Promise<Context> {
  const ctx = new Context()
  context = ctx
  await ctx.plugin(Codegraph)
  await ctx.plugin(CodegraphSqlite, config)
  return ctx
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const SEARCH_REQUEST = { operation: 'search', projectRoot: '/repo', query: 'main', limit: 5 } as const

/** Wait for microtasks (root-gate grants and worker dispatch) without depending on timers. */
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/**
 * The worker side of a fake worker port, running attachQueryWorker in-process. Responses go back to
 * the parent asynchronously and through structuredClone, matching real postMessage semantics.
 */
class WorkerSidePort extends FakePort {
  constructor(
    private readonly parent: FakePort,
    private readonly onMessage: (message: unknown) => void,
    private readonly onDrained: () => void,
  ) {
    super()
  }

  override postMessage(message: unknown): void {
    this.posted.push(message)
    this.onMessage(message)
    if ((message as { type?: unknown }).type === 'drained') this.onDrained()
    else queueMicrotask(() => this.parent.emit('message', structuredClone(message)))
  }
}

interface InProcessBridge {
  readonly side: WorkerSidePort
  drain(): Promise<void>
}

const workerBridges = new Map<FakePort, InProcessBridge>()

/** Route a fake worker's requests to a real query-worker loop, tracking the pool it opens. */
function attachInProcessBridge(parent: FakePort): InProcessBridge {
  const gateKeys = new Set<string>()
  let drainedCount = 0
  const side = new WorkerSidePort(parent, message => {
    const keys = (message as { gateKeys?: unknown }).gateKeys
    if (Array.isArray(keys)) {
      for (const key of keys) if (typeof key === 'string') gateKeys.add(key)
    }
  }, () => { drainedCount += 1 })
  attachQueryWorker(side)
  return {
    side,
    async drain() {
      const expected = gateKeys.size
      if (expected === 0) return
      for (const [index, gateKey] of [...gateKeys].entries()) {
        side.emit('message', { type: 'drain', id: 10_000 + index, gateKey })
      }
      await waitFor(() => drainedCount >= expected)
    },
  }
}

/** Install a FakePort.onPost handler that actually answers requests via the in-process loop. */
function useInProcessWorkers(dispatched: string[] = []): string[] {
  FakePort.onPost = (port, message) => {
    const request = (message as { request?: { operation?: string } }).request
    if (typeof request?.operation === 'string') dispatched.push(request.operation)
    let bridge = workerBridges.get(port)
    if (bridge === undefined) {
      bridge = attachInProcessBridge(port)
      workerBridges.set(port, bridge)
    }
    bridge.side.emit('message', structuredClone(message))
  }
  return dispatched
}

/** The pre-offload inline status path, used as the equality oracle for worker answers. */
async function inlineStatus(root: string): Promise<unknown> {
  const pool = new GraphPool(CONFIG.maxOpenDatabases)
  try {
    return await runStoreQuery(pool, CONFIG, { operation: 'status', projectRoot: root })
  } finally {
    pool.close()
  }
}

describe('query worker selection', () => {
  it('offloads queries, status included, once the database reaches the size threshold', () => {
    const status = { operation: 'status', projectRoot: '/repo' } as const
    expect(shouldOffloadQuery(status, 1024)).toBe(false)
    expect(shouldOffloadQuery(status, 4 * 1024 * 1024 - 1)).toBe(false)
    expect(shouldOffloadQuery(status, 4 * 1024 * 1024)).toBe(true)
    expect(shouldOffloadQuery(status, 10, 10)).toBe(true)
    expect(shouldOffloadQuery(SEARCH_REQUEST, 1024)).toBe(false)
    expect(shouldOffloadQuery(SEARCH_REQUEST, 4 * 1024 * 1024)).toBe(true)
    expect(shouldOffloadQuery(SEARCH_REQUEST, 10, 10)).toBe(true)
    expect(shouldOffloadQuery({ operation: 'config', projectRoot: '/repo', limit: 5 }, 4 * 1024 * 1024)).toBe(true)
  })
})

describe('the query worker loop', () => {
  it('answers requests and reuses its connection pool across messages', async () => {
    const root = await project({
      nodes: [{ id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts' }],
      files: [{ path: 'src/app.ts', text: 'export function main() {}\n' }],
    })
    const port = new FakePort()
    const responses: unknown[] = []
    FakePort.onPost = (_port, message) => { responses.push(message) }
    attachQueryWorker(port)
    port.emit('message', { id: 1, config: CONFIG, request: { operation: 'status', projectRoot: root } })
    port.emit('message', { id: 2, config: CONFIG, request: { operation: 'search', projectRoot: root, query: 'main', limit: 5 } })
    port.emit('message', { id: 3, config: CONFIG, request: { operation: 'config', projectRoot: root, limit: 5 } })
    await waitFor(() => responses.length === 3)
    expect(responses).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 1, ok: true, result: expect.objectContaining({ kind: 'status' }) }),
      expect.objectContaining({ id: 2, ok: true, result: expect.objectContaining({ kind: 'search' }) }),
      expect.objectContaining({ id: 3, ok: true, result: expect.objectContaining({ kind: 'config', available: false, reason: 'config-not-indexed' }) }),
    ]))
    // Close the worker-side pool explicitly before removing the temporary graph directory.
    const gateKeys = (responses.find(message => (message as { id?: number }).id === 3) as { gateKeys?: string[] }).gateKeys ?? []
    for (const [index, gateKey] of gateKeys.entries()) port.emit('message', { type: 'drain', id: 100 + index, gateKey })
    await waitFor(() => responses.filter(message => (message as { type?: string }).type === 'drained').length === gateKeys.length)
  })

  it('serializes structured, plain and non-Error failures across the boundary', async () => {
    const port = new FakePort()
    const responses: unknown[] = []
    FakePort.onPost = (_port, message) => { responses.push(message) }
    attachQueryWorker(port)
    port.emit('message', { id: 1, config: CONFIG, request: { operation: 'node', projectRoot: '/missing-root', symbol: 'x', limit: 5 } })
    port.emit('message', { id: 2, config: CONFIG, request: { operation: 'bogus' } })
    const throwing = { get operation(): string { throw 'string failure' } } as unknown as CodegraphRequest
    port.emit('message', { id: 3, config: CONFIG, request: throwing })
    await waitFor(() => responses.length === 3)
    expect(responses[0]).toMatchObject({ id: 1, ok: false, error: { code: 'CODEGRAPH_UNAVAILABLE' } })
    expect(responses[1]).toMatchObject({ id: 2, ok: false })
    expect((responses[1] as { error: { code?: string } }).error.code).toBeUndefined()
    expect(responses[2]).toMatchObject({ id: 3, ok: false, error: { message: 'string failure' } })
  })
})

describe('the query worker pool', () => {
  it('bounds concurrency, queues excess work and ignores stale or idle messages', async () => {
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 2, () => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const first = pool.query(SEARCH_REQUEST)
    const second = pool.query(SEARCH_REQUEST)
    const third = pool.query(SEARCH_REQUEST)
    await settle()
    expect(ports).toHaveLength(2)
    expect(ports[0]!.posted).toHaveLength(1)
    expect(ports[1]!.posted).toHaveLength(1)
    // A response with the wrong id is ignored while the request is still in flight.
    ports[0]!.emit('message', { id: 999, ok: true, result: 'wrong' })
    ports[0]!.emit('message', { id: 1, ok: true, result: { kind: 'search', nodes: [], total: 0, truncated: false } })
    await expect(first).resolves.toMatchObject({ kind: 'search' })
    await settle()
    expect(ports[0]!.posted).toHaveLength(2)
    ports[1]!.emit('message', { id: 2, ok: false, error: { message: 'plain failure' } })
    await expect(second).rejects.toThrow('plain failure')
    // An idle worker ignores a late message.
    ports[1]!.emit('message', { id: 999, ok: true, result: 'late' })
    ports[0]!.emit('message', { id: 3, ok: false })
    await expect(third).rejects.toThrow('query worker failed')
    pool.close()
  })

  it('rebuilds structured errors and falls back to plain errors without a code', async () => {
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 1, () => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const coded = pool.query(SEARCH_REQUEST)
    await settle()
    ports[0]!.emit('message', { id: 1, ok: false, error: { message: 'bad code', code: 'E_BAD' } })
    await expect(coded).rejects.toBeInstanceOf(CodegraphError)
    await expect(coded).rejects.toMatchObject({ code: 'E_BAD' })
    const plain = pool.query(SEARCH_REQUEST)
    await settle()
    ports[0]!.emit('message', { id: 2, ok: false, error: { message: 'no code' } })
    await expect(plain).rejects.toThrow('no code')
    pool.close()
  })

  it('rejects only the current request on worker failure and respawns for the next one', async () => {
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 1, () => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const failed = pool.query(SEARCH_REQUEST)
    await settle()
    ports[0]!.terminateThrows = true
    ports[0]!.emit('error', new Error('worker crashed'))
    await expect(failed).rejects.toBeInstanceOf(QueryWorkerUnavailableError)
    await expect(failed).rejects.toThrow('worker crashed')
    // A late exit from the already-removed worker is ignored.
    ports[0]!.emit('exit', 1)
    // A second error on the removed slot exercises the missing-index removal path.
    ports[0]!.emit('error', 'second failure')
    const next = pool.query(SEARCH_REQUEST)
    await settle()
    expect(ports).toHaveLength(2)
    ports[1]!.emit('message', { id: 2, ok: true, result: { kind: 'search', nodes: [], total: 0, truncated: false } })
    await expect(next).resolves.toMatchObject({ kind: 'search' })
    // An idle worker's error rejects nothing but removes the slot; non-Error reasons are stringified.
    ports[1]!.emit('error', 'idle failure')
    expect(ports[1]!.terminated).toBe(1)
    pool.close()
  })

  it('turns an exit of a busy worker into an unavailable error', async () => {
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 1, () => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const pending = pool.query(SEARCH_REQUEST)
    await settle()
    ports[0]!.emit('exit', 3)
    await expect(pending).rejects.toThrow('query worker exited with code 3')
    pool.close()
  })

  it('stringifies a non-Error worker failure for the current request', async () => {
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 1, () => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const pending = pool.query(SEARCH_REQUEST)
    await settle()
    ports[0]!.emit('error', 'string crash')
    await expect(pending).rejects.toBeInstanceOf(QueryWorkerUnavailableError)
    await expect(pending).rejects.toThrow('string crash')
    pool.close()
  })

  it('turns a throwing postMessage into an unavailable error', async () => {
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 1, () => {
      const port = new FakePort()
      port.postThrows = true
      ports.push(port)
      return port
    })
    const pending = pool.query(SEARCH_REQUEST)
    const rejected = expect(pending).rejects.toBeInstanceOf(QueryWorkerUnavailableError)
    await settle()
    await rejected
    pool.close()
  })

  it('rejects queued and running work when closed, tolerating terminate failures', async () => {
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 2, () => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const running = pool.query(SEARCH_REQUEST)
    await settle()
    const otherRunning = pool.query(SEARCH_REQUEST)
    await settle()
    const queued = pool.query(SEARCH_REQUEST)
    expect(ports).toHaveLength(2)
    ports[0]!.terminateThrows = true
    pool.close()
    await expect(running).rejects.toThrow('query worker pool closed')
    await expect(otherRunning).rejects.toThrow('query worker pool closed')
    await expect(queued).rejects.toThrow('query worker pool closed')
    await expect(pool.query(SEARCH_REQUEST)).rejects.toBeInstanceOf(QueryWorkerUnavailableError)
    // Closing an idle worker exercises the no-current-job branch.
    const idlePorts: FakePort[] = []
    const idlePool = new QueryWorkerPool(CONFIG, 1, () => {
      const port = new FakePort()
      idlePorts.push(port)
      return port
    })
    const done = idlePool.query(SEARCH_REQUEST)
    await settle()
    idlePorts[0]!.emit('message', { id: 1, ok: true, result: {} })
    await expect(done).resolves.toEqual({})
    idlePool.close()
    expect(idlePorts[0]!.terminated).toBe(1)
  })

  it('rejects a query that was waiting for the root gate when the pool closes', async () => {
    const gateKey = gateKeyForRequest(SEARCH_REQUEST)
    const pool = new QueryWorkerPool(CONFIG, 1, () => new FakePort())
    let release!: () => void
    const gate = rootGate.write(gateKey, () => new Promise<void>(resolve => { release = resolve }))
    // Let the writer acquire the gate before the worker query asks for a read lease.
    await Promise.resolve()
    const pending = pool.query(SEARCH_REQUEST)
    await settle()
    expect(rootGate.snapshot(gateKey)).toMatchObject({ readers: 0, writer: true, queuedReaders: 1 })
    pool.close()
    await expect(pending).rejects.toBeInstanceOf(QueryWorkerUnavailableError)
    release()
    await gate
    expect(rootGate.snapshot(gateKey)).toMatchObject({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
  })

  it('degrades after a spawn failure, reports health, and retries after the cooldown', async () => {
    let now = 1_000
    let attempts = 0
    let fail = true
    const ports: FakePort[] = []
    const pool = new QueryWorkerPool(CONFIG, 1, () => {
      attempts += 1
      if (fail) throw new Error('spawn failed')
      const port = new FakePort()
      ports.push(port)
      return port
    }, { retryDelayMs: 100, now: () => now })
    await expect(pool.query(SEARCH_REQUEST)).rejects.toThrow('spawn failed')
    expect(pool.health()).toEqual({ state: 'degraded', workers: 0, busyWorkers: 0, queued: 0, consecutiveFailures: 1, lastError: 'spawn failed', retryAfterMs: 100 })
    now = 1_050
    await expect(pool.query(SEARCH_REQUEST)).rejects.toThrow('spawn failed')
    expect(attempts).toBe(1)
    expect(pool.health()).toMatchObject({ state: 'degraded', consecutiveFailures: 1, retryAfterMs: 50 })
    now = 1_101
    fail = false
    const recovered = pool.query(SEARCH_REQUEST)
    await settle()
    expect(attempts).toBe(2)
    expect(ports).toHaveLength(1)
    ports[0]!.emit('message', { id: 1, ok: true, result: { kind: 'search', nodes: [], total: 0, truncated: false } })
    await expect(recovered).resolves.toMatchObject({ kind: 'search' })
    expect(pool.health()).toEqual({ state: 'healthy', workers: 1, busyWorkers: 0, queued: 0, consecutiveFailures: 0 })
    pool.close()

    const stringPool = new QueryWorkerPool(CONFIG, 1, () => { throw 'string spawn failure' })
    await expect(stringPool.query(SEARCH_REQUEST)).rejects.toThrow('string spawn failure')
    expect(stringPool.health()).toMatchObject({ state: 'degraded', consecutiveFailures: 1, lastError: 'string spawn failure' })
  })

  it('spawns the built worker entry through the default constructor', async () => {
    installQueryWorkerConstructorForTests(FakeWorker)
    const pool = new QueryWorkerPool(CONFIG, 1)
    const pending = pool.query(SEARCH_REQUEST)
    await settle()
    expect(FakeWorker.instances).toHaveLength(1)
    expect(FakeWorker.lastCode).toContain('worker.js')
    expect(FakeWorker.lastOptions).toEqual({ eval: true })
    FakeWorker.instances[0]!.emit('message', { id: 1, ok: true, result: { kind: 'search', nodes: [], total: 0, truncated: false } })
    await expect(pending).resolves.toMatchObject({ kind: 'search' })
    pool.close()
    installQueryWorkerConstructorForTests(undefined)
  })
})

describe('the store with large graphs', () => {
  async function largeProject(): Promise<string> {
    const root = await project({
      nodes: [{ id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts', startLine: 1, endLine: 2 }],
      files: [{ path: 'src/app.ts', text: 'export function main() {}\n' }],
    })
    const db = new DatabaseSync(databasePath(root))
    db.prepare('UPDATE nodes SET docstring = ? WHERE id = ?').run('x'.repeat(5 * 1024 * 1024), 'fn:main')
    db.close()
    expect((await stat(databasePath(root))).size).toBeGreaterThan(4 * 1024 * 1024)
    return root
  }

  async function largeStatusProject(): Promise<string> {
    const root = await project({
      nodes: [
        { id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts', startLine: 1, endLine: 2 },
        { id: 'fn:old', kind: 'function', name: 'old', filePath: 'src/old.ts', startLine: 1, endLine: 2 },
      ],
      files: [
        { path: 'src/app.ts', text: 'export function main() {}\n' },
        { path: 'src/old.ts', text: 'export function old() {}\n', modifiedAt: 1 },
        { path: 'src/missing.ts' },
      ],
      issues: [{ path: 'src/skip.bin', reason: 'binary' }],
    })
    const db = new DatabaseSync(databasePath(root))
    db.prepare('UPDATE nodes SET docstring = ? WHERE id = ?').run('x'.repeat(5 * 1024 * 1024), 'fn:main')
    db.close()
    expect((await stat(databasePath(root))).size).toBeGreaterThan(4 * 1024 * 1024)
    return root
  }

  it('offloads large queries, including status, and matches the inline status answer', async () => {
    const root = await largeStatusProject()
    const baseline = await inlineStatus(root)
    expect(baseline).toMatchObject({
      kind: 'status',
      indexed: true,
      staleFileCount: 2,
      staleFileCountTruncated: false,
      fileIssueCount: 1,
      fileIssueCounts: { binary: 1 },
    })
    const dispatched = useInProcessWorkers()
    installQueryWorkerConstructorForTests(FakeWorker)
    const ctx = await mount()
    const search = await ctx.codegraph.query({ operation: 'search', projectRoot: root, query: 'main', limit: 5 })
    expect(search).toMatchObject({ kind: 'search' })
    expect(search.nodes.map(node => node.name)).toContain('main')
    const summary = await ctx.codegraph.query({ operation: 'status', projectRoot: root })
    expect(summary).toEqual(baseline)
    expect(dispatched).toEqual(['search', 'status'])
    expect(FakeWorker.instances).toHaveLength(1)
  })

  it('falls back inline with the identical status answer when the worker crashes', async () => {
    const root = await largeStatusProject()
    const baseline = await inlineStatus(root)
    FakePort.onPost = (port) => {
      queueMicrotask(() => port.emit('error', new Error('worker crashed')))
    }
    installQueryWorkerConstructorForTests(FakeWorker)
    const ctx = await mount()
    const summary = await ctx.codegraph.query({ operation: 'status', projectRoot: root })
    expect(summary).toEqual(baseline)
    expect(FakeWorker.instances).toHaveLength(1)
  })

  it('falls back inline for status when no worker can spawn', async () => {
    const root = await largeStatusProject()
    const baseline = await inlineStatus(root)
    class UnavailableWorker implements QueryWorkerPort {
      constructor(_code: string, _options: unknown) {
        throw new Error('spawn failed')
      }
      on(): unknown { return this }
      postMessage(): void {}
      terminate(): void {}
    }
    installQueryWorkerConstructorForTests(UnavailableWorker)
    const ctx = await mount()
    const summary = await ctx.codegraph.query({ operation: 'status', projectRoot: root })
    expect(summary).toEqual(baseline)
  })

  it('keeps a small graph status inline without spawning a worker', async () => {
    const root = await project({
      nodes: [{ id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts', startLine: 1, endLine: 2 }],
      files: [{ path: 'src/app.ts', text: 'export function main() {}\n' }],
    })
    FakePort.onPost = () => {
      throw new Error('a small graph must not offload')
    }
    installQueryWorkerConstructorForTests(FakeWorker)
    const ctx = await mount()
    const summary = await ctx.codegraph.query({ operation: 'status', projectRoot: root })
    expect(summary).toMatchObject({
      kind: 'status',
      indexed: true,
      staleFileCount: 0,
      staleFileCountTruncated: false,
    })
    expect(FakeWorker.instances).toHaveLength(0)
  })

  it('retries inline when the query worker cannot answer', async () => {
    const root = await largeProject()
    FakePort.onPost = (port) => {
      queueMicrotask(() => port.emit('error', new Error('worker crashed')))
    }
    installQueryWorkerConstructorForTests(FakeWorker)
    const ctx = await mount()
    const result = await ctx.codegraph.query({ operation: 'search', projectRoot: root, query: 'main', limit: 5 })
    expect(result).toMatchObject({ kind: 'search' })
    expect(result.nodes.map(node => node.name)).toContain('main')
  })

  it('propagates a structured worker error instead of retrying inline', async () => {
    const root = await largeProject()
    FakePort.onPost = (port, message) => {
      const { id } = message as { id: number }
      queueMicrotask(() => port.emit('message', { id, ok: false, error: { message: 'bad query', code: 'E_BAD' } }))
    }
    installQueryWorkerConstructorForTests(FakeWorker)
    const ctx = await mount()
    await expect(ctx.codegraph.query({ operation: 'search', projectRoot: root, query: 'main', limit: 5 }))
      .rejects.toMatchObject({ code: 'E_BAD' })
  })

  it('uses the async staleness fallback when changed has no explicit files', async () => {
    const root = await project({
      nodes: [{ id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts', startLine: 1, endLine: 2 }],
      files: [
        { path: 'src/app.ts', text: 'export function main() {}\n', modifiedAt: 1 },
        { path: 'src/fresh.ts', text: 'export const fresh = 1\n' },
      ],
    })
    const ctx = await mount()
    const result = await ctx.codegraph.query({ operation: 'changed', projectRoot: root, depth: 1, limit: 5 })
    expect(result.kind).toBe('changed')
    expect(result.source).toBe('staleness')
    expect(result.files).toEqual([expect.objectContaining({ path: 'src/app.ts', indexed: true })])
  })
})
