/**
 * R26 worker defensive invariants. These tests pin the pool's internal ownership and cleanup
 * guards for states that public request flows only reach through a race; they drive one real
 * QueryWorkerPool instance and assert that no caller, lease, queue entry or worker slot leaks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphRequest } from '@jktantan/dsh-plugin-codegraph-service'
import { QueryWorkerPool, QueryWorkerUnavailableError } from '../src/worker.ts'
import type { QueryWorkerPort } from '../src/worker.ts'

type Listener = (...args: unknown[]) => void

class SilentPort implements QueryWorkerPort {
  readonly listeners = new Map<string, Listener[]>()
  readonly posted: unknown[] = []
  on(event: 'message' | 'error' | 'exit', listener: Listener): unknown {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }
  postMessage(message: unknown): void { this.posted.push(message) }
  terminate(): Promise<number> { return Promise.resolve(0) }
}

interface FakeLease { release(): void }
interface FakeJob {
  readonly request: CodegraphRequest
  readonly gateKey: string
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly controller: AbortController
  readonly cancelBuffer: SharedArrayBuffer
  readonly cancelFlags: Int32Array
  readonly externalSignal?: AbortSignal
  readonly deadline?: number
  state: 'queued' | 'gating' | 'running' | 'settled' | 'defensive'
  settled: boolean
  cancelRequested: boolean
  lease?: FakeLease
  workerId?: number
  slot?: FakeSlot
}
interface FakeSlot {
  readonly port: QueryWorkerPort
  busy: boolean
  current: { readonly id: number; readonly job: FakeJob } | undefined
  gates: Set<string>
  readonly drains: Map<number, { resolve: () => void; reject: (reason: unknown) => void }>
}
interface PoolProbe {
  readonly queues: Map<string, FakeJob[]>
  readonly rotation: string[]
  readonly gating: Map<string, FakeJob>
  readonly workers: FakeSlot[]
  spawnRetryAt: number
  spawnErrorMessage: string | undefined
  settleCaller(job: FakeJob, ok: boolean, value: unknown): boolean
  cancelError(job: FakeJob, kind: 'external' | 'timeout'): CodegraphError
  cancelJob(job: FakeJob, kind: 'external' | 'timeout'): void
  requestWorkerCancel(job: FakeJob): void
  removeQueuedJob(job: FakeJob): void
  requeueFront(job: FakeJob, key: string): void
  nextKey(): string | undefined
  dequeue(key: string): FakeJob | undefined
  takeSlot(): { slot?: FakeSlot; unavailable?: unknown }
  pump(): void
  failPending(error: QueryWorkerUnavailableError): void
  drainSlot(slot: FakeSlot, gateKey: string): Promise<void>
  onMessage(slot: FakeSlot, message: unknown): void
  onFailure(slot: FakeSlot, error: unknown): void
  removeSlot(slot: FakeSlot): Promise<void>
}

const CONFIG = { maxOpenDatabases: 2, maxTraversalNodes: 10_000, maxStalenessChecks: 500 }
const REQUEST: CodegraphRequest = { operation: 'status', projectRoot: '/repo' }
const pools: QueryWorkerPool[] = []
const probe = (pool: QueryWorkerPool): PoolProbe => pool as unknown as PoolProbe

function makeJob(gateKey: string, fields: Partial<FakeJob> = {}): FakeJob {
  return {
    request: REQUEST,
    gateKey,
    resolve: vi.fn(),
    reject: vi.fn(),
    controller: new AbortController(),
    cancelBuffer: new SharedArrayBuffer(4),
    cancelFlags: new Int32Array(new SharedArrayBuffer(4)),
    state: 'queued',
    settled: false,
    cancelRequested: false,
    ...fields,
  }
}

function makeSlot(port: QueryWorkerPort = new SilentPort()): FakeSlot {
  return { port, busy: false, current: undefined, gates: new Set(), drains: new Map() }
}

function makePool(options?: { retryDelayMs?: number; now?: () => number }): QueryWorkerPool {
  const pool = new QueryWorkerPool(CONFIG, 1, () => new SilentPort(), options)
  pools.push(pool)
  return pool
}

afterEach(() => {
  for (const pool of pools.splice(0)) pool.close()
  vi.restoreAllMocks()
})

describe('worker defensive job invariants', () => {
  it('uses the recovering fallback message when a cooldown has no recorded spawn error', async () => {
    const pool = makePool({ retryDelayMs: 100, now: () => 0 })
    const state = probe(pool)
    state.spawnRetryAt = 100
    state.spawnErrorMessage = undefined
    await expect(pool.query(REQUEST, 'cooldown')).rejects.toMatchObject({ message: 'query worker pool is recovering' })
    const queued = makeJob('cooldown')
    state.queues.set('cooldown', [queued])
    state.rotation.push('cooldown')
    state.pump()
    expect(queued.reject).toHaveBeenCalledWith(expect.objectContaining({ message: 'query worker pool is recovering' }))
    expect(queued.settled).toBe(true)
    const taken = state.takeSlot()
    expect(taken.slot).toBeUndefined()
    expect(taken.unavailable).toEqual(new Error('query worker pool is recovering'))
  })

  it('guards a second settlement and cancellation of an already settled or non-runnable job', () => {
    const pool = makePool()
    const state = probe(pool)
    const settled = makeJob('a', { state: 'settled', settled: true })
    expect(state.settleCaller(settled, true, 'late')).toBe(false)
    expect(settled.resolve).not.toHaveBeenCalled()
    state.cancelJob(settled, 'external')
    expect(settled.reject).not.toHaveBeenCalled()
    const defensive = makeJob('a', { state: 'defensive' })
    state.cancelJob(defensive, 'external')
    expect(defensive.reject).not.toHaveBeenCalled()
    expect(defensive.cancelRequested).toBe(false)
  })

  it('derives cancellation errors from each combination of job signal, deadline and fallback', () => {
    const state = probe(makePool())
    const live = new AbortController()
    const withSignal = makeJob('s', { externalSignal: live.signal })
    expect(state.cancelError(withSignal, 'external').code).toBe('CODEGRAPH_CANCELLED')
    expect(state.cancelError(makeJob('t', { deadline: Date.now() - 1 }), 'external').code).toBe('CODEGRAPH_TIMEOUT')
    const expired = new AbortController()
    expired.abort(new Error('expired externally'))
    expect(state.cancelError(makeJob('both', { externalSignal: expired.signal, deadline: Date.now() + 5_000 }), 'external').code).toBe('CODEGRAPH_CANCELLED')
    expect(state.cancelError(makeJob('empty'), 'external').code).toBe('CODEGRAPH_CANCELLED')
  })

  it('ignores a repeated worker cancel and a running job with no live worker slot', () => {
    const state = probe(makePool())
    const alreadySignalled = makeJob('a', { cancelRequested: true, cancelFlags: new Int32Array([1]) })
    state.requestWorkerCancel(alreadySignalled)
    expect(alreadySignalled.cancelRequested).toBe(true)
    expect(Atomics.load(alreadySignalled.cancelFlags, 0)).toBe(1)
    const unslotted = makeJob('b')
    state.requestWorkerCancel(unslotted)
    expect(unslotted.cancelRequested).toBe(true)
    expect(Atomics.load(unslotted.cancelFlags, 0)).toBe(1)
  })

  it('safely removes missing, absent, only and orphaned entries from the queue rotation', () => {
    const state = probe(makePool())
    state.removeQueuedJob(makeJob('missing'))
    const survivor = makeJob('q')
    state.queues.set('q', [survivor])
    state.rotation.push('q')
    state.removeQueuedJob(makeJob('q'))
    expect(state.queues.get('q')).toEqual([survivor])
    const orphan = makeJob('orphan')
    state.queues.set('orphan', [orphan])
    state.removeQueuedJob(orphan)
    expect(state.queues.has('orphan')).toBe(false)
    expect(state.rotation.includes('orphan')).toBe(false)
    state.queues.clear()
    state.rotation.length = 0
  })

  it('requeues into a key whose rotation entry survived without a queue, and skips empty rotation keys', () => {
    const state = probe(makePool())
    const job = makeJob('stale')
    state.rotation.push('stale')
    state.requeueFront(job, 'stale')
    expect(state.queues.get('stale')).toEqual([job])
    expect(state.rotation.filter(key => key === 'stale')).toHaveLength(1)
    expect(job.state).toBe('queued')
    state.queues.clear()
    state.rotation.length = 0
    state.rotation.push('empty')
    expect(state.nextKey()).toBeUndefined()
  })

  it('returns undefined for absent or empty queues and tolerates missing rotation entries', () => {
    const state = probe(makePool())
    expect(state.dequeue('absent')).toBeUndefined()
    const sole = makeJob('sole')
    state.queues.set('sole', [sole])
    expect(state.dequeue('sole')).toBe(sole)
    expect(state.queues.has('sole')).toBe(false)
    const first = makeJob('pair')
    const second = makeJob('pair')
    state.queues.set('pair', [first, second])
    expect(state.dequeue('pair')).toBe(first)
    expect(state.queues.get('pair')).toEqual([second])
    expect(state.rotation.includes('pair')).toBe(false)
  })

  it('makes an inapplicable drain a no-op and removes an already absent slot cleanly', async () => {
    const pool = makePool()
    const state = probe(pool)
    const unattached = makeSlot()
    await expect(state.drainSlot(unattached, 'any')).resolves.toBeUndefined()
    expect((unattached.port as SilentPort).posted).toEqual([])
    const pending = { resolve: vi.fn(), reject: vi.fn() }
    unattached.drains.set(1, pending)
    await state.removeSlot(unattached)
    expect(pending.resolve).toHaveBeenCalledTimes(1)
    expect(unattached.drains.size).toBe(0)
  })

  it('closes a running job without a lease and skips already-settled queued jobs', () => {
    const pool = makePool()
    const state = probe(pool)
    const settled = makeJob('queued', { state: 'settled', settled: true })
    state.queues.set('queued', [settled])
    state.rotation.push('queued')
    const slot = makeSlot()
    const running = makeJob('running', { state: 'running' })
    slot.busy = true
    slot.current = { id: 1, job: running }
    state.workers.push(slot)
    pool.close()
    expect(settled.reject).not.toHaveBeenCalled()
    expect(running.reject).toHaveBeenCalledWith(expect.objectContaining({ message: 'query worker pool closed' }))
    expect(running.lease).toBeUndefined()
  })

  it('skips settled entries and handles a settled gating entry while failing pending work', () => {
    const pool = makePool()
    const state = probe(pool)
    const alreadySettled = makeJob('queue', { state: 'settled', settled: true })
    const active = makeJob('queue')
    state.queues.set('queue', [alreadySettled, active])
    state.rotation.push('queue')
    const gatedSettled = makeJob('gated', { state: 'settled', settled: true })
    state.gating.set('gated', gatedSettled)
    const error = new QueryWorkerUnavailableError('spawn failed')
    state.failPending(error)
    expect(alreadySettled.reject).not.toHaveBeenCalled()
    expect(active.reject).toHaveBeenCalledWith(error)
    expect(active.controller.signal.aborted).toBe(true)
    expect(gatedSettled.reject).not.toHaveBeenCalled()
    expect(state.queues.size).toBe(0)
    expect(state.gating.size).toBe(0)
  })

  it('settles successful worker responses without an attached lease and reports lease-less worker failures', () => {
    const pool = makePool()
    const state = probe(pool)
    const slot = makeSlot()
    const answered = makeJob('answer', { state: 'running' })
    slot.busy = true
    slot.current = { id: 7, job: answered }
    state.onMessage(slot, { id: 7, ok: true, result: { answered: true }, gateKeys: ['answer'] })
    expect(answered.resolve).toHaveBeenCalledWith({ answered: true })
    expect(answered.lease).toBeUndefined()
    expect(slot.busy).toBe(false)
    expect(slot.gates.has('answer')).toBe(true)

    const failingSlot = makeSlot()
    state.workers.push(failingSlot)
    const failed = makeJob('fail', { state: 'running' })
    failingSlot.busy = true
    failingSlot.current = { id: 8, job: failed }
    state.onFailure(failingSlot, new Error('crashed with no lease'))
    expect(failed.reject).toHaveBeenCalledWith(expect.objectContaining({ message: 'crashed with no lease' }))
    expect(state.workers).not.toContain(failingSlot)
  })
})
