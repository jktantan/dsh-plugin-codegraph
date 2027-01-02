/**
 * Off-main-thread SQLite query workers. Large graphs are answered by a small bounded worker pool so
 * one workspace's expensive overview, changed or status query cannot stall the host's event loop
 * and every other workspace's status/search. Small graphs stay inline: spawning a worker costs more
 * than the query itself.
 *
 * Scheduling contract (R26): a request waits in a per-graph fair queue and does not touch the root
 * gate. Only when it is dequeued and a worker slot is about to serve it does the pool acquire the
 * graph's read lease. Queued or gated requests can be cancelled without ever holding a lease, and a
 * running request keeps its lease until the worker acknowledges completion (or the worker is gone),
 * so a writer can never replace a database file while a worker is still using it.
 *
 * Failure contract: worker crashes/errors reject the affected requests with
 * {@link QueryWorkerUnavailableError} so the store transparently retries them inline; the slot is
 * discarded and a later query spawns a fresh worker. Spawn failures mark the pool observably
 * degraded and apply a short cooldown before another spawn is attempted, after which the pool
 * recovers automatically. The pool is never permanently broken by a recoverable failure; only an
 * explicit {@link QueryWorkerPool.close} makes later queries unavailable.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/worker
 */

import { Worker } from 'node:worker_threads'
import { rootGate, CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphRequest, CodegraphResultFor } from '@jktantan/dsh-plugin-codegraph-service'
import { GraphPool, gateKeyForRequest } from './database.ts'
import { runStoreQuery } from './run.ts'
import type { StoreWorkerConfig } from './run.ts'
import { queryCancellationError } from './traverse.ts'
import type { QueryControl } from './traverse.ts'

/** Default number of query workers; two keep one heavy query from occupying every worker. */
export const DEFAULT_QUERY_WORKER_COUNT = 2

/** Graphs below this size are cheaper to query inline than to send to a worker. */
export const DEFAULT_QUERY_WORKER_THRESHOLD_BYTES = 4 * 1024 * 1024

/** Delay before a pool whose worker spawn failed retries spawning. */
export const DEFAULT_QUERY_WORKER_RETRY_MS = 1_000

/** The structural slice of a Worker this pool needs, so tests can supply a deterministic double. */
export interface QueryWorkerPort {
  on(event: 'message' | 'error' | 'exit', listener: (...args: unknown[]) => void): unknown
  postMessage(message: unknown): void
  terminate(): Promise<number> | void
}

/** The constructor slice the pool calls; tests supply a port double without Node's static Worker API. */
export type QueryWorkerConstructor = new (scriptURL: string, options?: { eval?: boolean }) => QueryWorkerPort

/** Raised when no worker can answer; the store then retries the query inline. */
export class QueryWorkerUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'QueryWorkerUnavailableError'
  }
}

/** Observable pool health; `degraded` falls back to inline queries and recovers automatically. */
export interface QueryWorkerPoolHealth {
  readonly state: 'healthy' | 'degraded' | 'closed'
  readonly workers: number
  readonly busyWorkers: number
  readonly queued: number
  readonly consecutiveFailures: number
  readonly lastError?: string
  /** Milliseconds until the next spawn is allowed after a spawn failure. */
  readonly retryAfterMs?: number
}

/** Optional pool tuning for deterministic recovery tests. */
export interface QueryWorkerPoolOptions {
  readonly retryDelayMs?: number
  readonly now?: () => number
}

/**
 * Whether a request should leave the main thread for a worker. Every operation, `status` included,
 * is offloaded once the database reaches the size threshold: status's synchronous SQLite snapshot
 * and bounded freshness stat sweep then run inside the worker instead of serializing on the host
 * event loop. Small graphs stay inline, and a worker failure falls back to the same inline path.
 */
export function shouldOffloadQuery(
  _request: CodegraphRequest,
  databaseSize: number,
  thresholdBytes = DEFAULT_QUERY_WORKER_THRESHOLD_BYTES,
): boolean {
  return databaseSize >= thresholdBytes
}

/** Error fields preserved across the worker boundary (name/code/errcode and common companions). */
export interface SerializedQueryError {
  readonly message: string
  readonly name?: string
  readonly code?: string | number
  readonly errcode?: string | number
  readonly errno?: string | number
  readonly syscall?: string
  readonly cause?: SerializedQueryError | string
}

interface WorkerRequest {
  readonly id: number
  readonly config: StoreWorkerConfig
  readonly request: CodegraphRequest
  readonly cancel?: SharedArrayBuffer
  readonly deadline?: number
}

interface WorkerResponse {
  readonly id: number
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: SerializedQueryError
  readonly gateKeys?: readonly string[]
}

interface DrainRequest {
  readonly type: 'drain'
  readonly id: number
  readonly gateKey: string
}

interface DrainResponse {
  readonly type: 'drained'
  readonly id: number
  readonly ok: boolean
  readonly error?: SerializedQueryError
  readonly gateKeys?: readonly string[]
}

interface PendingJob {
  readonly request: CodegraphRequest
  readonly gateKey: string
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly controller: AbortController
  readonly cancelBuffer: SharedArrayBuffer
  readonly cancelFlags: Int32Array
  readonly externalSignal?: AbortSignal
  readonly deadline?: number
  onExternalAbort?: (() => void) | undefined
  deadlineTimer?: ReturnType<typeof setTimeout> | undefined
  state: 'queued' | 'gating' | 'running' | 'settled'
  settled: boolean
  cancelRequested: boolean
  lease?: Awaited<ReturnType<typeof rootGate.acquireRead>> | undefined
  workerId?: number | undefined
  slot?: WorkerSlot | undefined
}

interface WorkerSlot {
  readonly port: QueryWorkerPort
  busy: boolean
  current: { readonly id: number; readonly job: PendingJob } | undefined
  gates: Set<string>
  readonly drains: Map<number, { resolve: () => void; reject: (reason: unknown) => void }>
}

let WorkerCtor: QueryWorkerConstructor = Worker

/** Test seam: install a fake Worker constructor, or `undefined` to restore the real one. */
export function installQueryWorkerConstructorForTests(ctor: QueryWorkerConstructor | undefined): void {
  WorkerCtor = ctor ?? Worker
}

/** Spawn the built worker entry; the eval bootstrap keeps the worker file ESM-loadable. */
function spawnQueryWorker(): QueryWorkerPort {
  const url = new URL('./worker.js', import.meta.url).href
  const code = `import('node:worker_threads').then(({ parentPort }) => import(${JSON.stringify(url)}).then(m => m.attachQueryWorker(parentPort)))`
  return new WorkerCtor(code, { eval: true })
}

function errorField(value: unknown): string | number | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined
}

/** Serialize an error for the worker-to-parent message boundary without dropping structured fields. */
export function serializeError(error: unknown, depth = 0): SerializedQueryError {
  if (error === null || typeof error !== 'object') return { message: String(error) }
  const record = error as Record<string, unknown>
  const message = error instanceof Error
    ? error.message
    : typeof record['message'] === 'string' ? record['message'] : String(error)
  const out: { message: string; name?: string; code?: string | number; errcode?: string | number; errno?: string | number; syscall?: string; cause?: SerializedQueryError | string } = { message }
  if (typeof record['name'] === 'string') out.name = record['name']
  const code = errorField(record['code'])
  if (code !== undefined) out.code = code
  const errcode = errorField(record['errcode'])
  if (errcode !== undefined) out.errcode = errcode
  const errno = errorField(record['errno'])
  if (errno !== undefined) out.errno = errno
  if (typeof record['syscall'] === 'string') out.syscall = record['syscall']
  if (depth < 3) {
    const cause: unknown = error instanceof Error ? error.cause : record['cause']
    if (cause !== undefined) out.cause = typeof cause === 'object' && cause !== null ? serializeError(cause, depth + 1) : String(cause)
  }
  return out
}

function attachSerializedFields(target: Error, serialized: SerializedQueryError): Error {
  if (serialized.name !== undefined) target.name = serialized.name
  const fields = target as unknown as Record<string, unknown>
  if (serialized.code !== undefined) fields['code'] = serialized.code
  if (serialized.errcode !== undefined) fields['errcode'] = serialized.errcode
  if (serialized.errno !== undefined) fields['errno'] = serialized.errno
  if (serialized.syscall !== undefined) fields['syscall'] = serialized.syscall
  return target
}

/** Rebuild a structured error from a worker response, retaining non-CodegraphError fields. */
export function errorFromResponse(error: SerializedQueryError | undefined): Error {
  if (error === undefined) return new Error('query worker failed')
  let rebuilt: Error
  if (typeof error.code === 'string' && (error.name === undefined || error.name === 'CodegraphError')) {
    rebuilt = new CodegraphError(error.message, error.code)
  } else {
    rebuilt = new Error(error.message)
  }
  attachSerializedFields(rebuilt, error)
  if (error.cause !== undefined) {
    const cause = typeof error.cause === 'string' ? error.cause : errorFromResponse(error.cause)
    ;(rebuilt as Error & { cause?: unknown }).cause = cause
  }
  return rebuilt
}

function safePost(port: QueryWorkerPort, message: unknown): void {
  try {
    port.postMessage(message)
  } catch {
    // The parent is gone or the port is closing; nothing useful to report.
  }
}

/**
 * The worker-side message loop. The first query carries the plugin configuration; the worker keeps
 * one read-only connection pool for its lifetime. Drain messages close idle pooled handles for one
 * graph and acknowledge only after they are truly closed; cancel signals set an Atomics flag that
 * the synchronous query/traversal loops poll while the worker thread is busy.
 * @param port - the parent port (or a test double).
 */
export function attachQueryWorker(port: QueryWorkerPort): void {
  let pool: GraphPool | undefined
  const handleDrain = async (request: DrainRequest): Promise<void> => {
    try {
      if (pool !== undefined) await pool.drainGraph(request.gateKey)
      safePost(port, { type: 'drained', id: request.id, ok: true, gateKeys: pool?.openGraphKeys() ?? [] } satisfies DrainResponse)
    } catch (error) {
      safePost(port, { type: 'drained', id: request.id, ok: false, error: serializeError(error), gateKeys: pool?.openGraphKeys() ?? [] } satisfies DrainResponse)
    }
  }
  port.on('message', (message) => {
    const envelope = message as { readonly type?: unknown } | null
    if (envelope !== null && typeof envelope === 'object' && envelope.type === 'drain') {
      void handleDrain(message as DrainRequest)
      return
    }
    if (envelope !== null && typeof envelope === 'object' && envelope.type === 'cancel') return
    const request = message as WorkerRequest
    let workerPool: GraphPool
    let control: QueryControl | undefined
    try {
      pool ??= new GraphPool(request.config.maxOpenDatabases)
      workerPool = pool
      const flags = request.cancel instanceof SharedArrayBuffer ? new Int32Array(request.cancel) : undefined
      if (flags !== undefined || request.deadline !== undefined) {
        control = {
          ...(request.deadline !== undefined ? { deadline: request.deadline } : {}),
          ...(flags !== undefined ? { isCancelled: () => Atomics.load(flags, 0) !== 0 } : {}),
        }
      }
    } catch (error) {
      safePost(port, { id: request.id, ok: false, error: serializeError(error), gateKeys: pool?.openGraphKeys() ?? [] })
      return
    }
    const gateKeys = (): readonly string[] => pool?.openGraphKeys() ?? []
    void runStoreQuery(workerPool, request.config, request.request, control).then(
      result => safePost(port, { id: request.id, ok: true, result, gateKeys: gateKeys() } satisfies WorkerResponse),
      (error: unknown) => safePost(port, { id: request.id, ok: false, error: serializeError(error), gateKeys: gateKeys() } satisfies WorkerResponse),
    )
  })
}

/**
 * A bounded pool of query workers with fair per-graph queueing, cancellation and recoverable health.
 * Each worker answers one request at a time. A worker failure rejects only its current request with
 * {@link QueryWorkerUnavailableError}, removes the slot, and the next request spawns a replacement;
 * the store retries such failures inline. Spawn failures degrade the pool for `retryDelayMs`, after
 * which the next query attempts a fresh spawn instead of leaving the pool permanently broken.
 */
export class QueryWorkerPool {
  private readonly workers: WorkerSlot[] = []
  private readonly queues = new Map<string, PendingJob[]>()
  private readonly rotation: string[] = []
  private readonly gating = new Map<string, PendingJob>()
  private nextId = 1
  private nextDrainId = 1
  private closed = false
  private degraded = false
  private consecutiveFailures = 0
  private lastError: string | undefined
  private spawnRetryAt = 0
  private spawnErrorMessage: string | undefined

  private readonly config: StoreWorkerConfig
  private readonly size: number
  private readonly createWorker: () => QueryWorkerPort
  private readonly retryDelayMs: number
  private readonly now: () => number

  constructor(
    config: StoreWorkerConfig,
    size = DEFAULT_QUERY_WORKER_COUNT,
    createWorker: () => QueryWorkerPort = spawnQueryWorker,
    options: QueryWorkerPoolOptions = {},
  ) {
    this.config = config
    this.size = size
    this.createWorker = createWorker
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_QUERY_WORKER_RETRY_MS
    this.now = options.now ?? Date.now
  }

  /** Current observable health; degraded pools reject worker attempts so callers fall back inline. */
  health(): QueryWorkerPoolHealth {
    let queued = this.gating.size
    for (const list of this.queues.values()) queued += list.length
    const health: {
      state: 'healthy' | 'degraded' | 'closed'
      workers: number
      busyWorkers: number
      queued: number
      consecutiveFailures: number
      lastError?: string
      retryAfterMs?: number
    } = {
      state: this.closed ? 'closed' : this.degraded ? 'degraded' : 'healthy',
      workers: this.workers.length,
      busyWorkers: this.workers.filter(slot => slot.busy).length,
      queued,
      consecutiveFailures: this.consecutiveFailures,
    }
    if (this.lastError !== undefined) health.lastError = this.lastError
    if (!this.closed) {
      const remaining = this.spawnRetryAt - this.now()
      if (remaining > 0) health.retryAfterMs = remaining
    }
    return health
  }

  /**
   * Run one query on a worker. The request is enqueued under its graph's fair queue without
   * acquiring the root gate; the gate read lease is acquired only when a job is actually dequeued
   * for execution (and capacity exists), and released when the worker finishes or is terminated.
   */
  query<R extends CodegraphRequest>(
    request: R,
    gateKey = gateKeyForRequest(request),
    control?: QueryControl,
  ): Promise<CodegraphResultFor<R>> {
    if (this.closed) return Promise.reject(new QueryWorkerUnavailableError('query worker pool is unavailable'))
    const cancelled = queryCancellationError(control)
    if (cancelled !== undefined) return Promise.reject(cancelled)
    if (this.findIdleSlot() === undefined && this.workers.length < this.size && this.now() < this.spawnRetryAt) {
      return Promise.reject(new QueryWorkerUnavailableError(this.spawnErrorMessage ?? 'query worker pool is recovering'))
    }
    return new Promise<CodegraphResultFor<R>>((resolve, reject) => {
      const job = this.createJob(request, gateKey, control, resolve as (value: unknown) => void, reject)
      let queue = this.queues.get(gateKey)
      if (queue === undefined) {
        queue = []
        this.queues.set(gateKey, queue)
        this.rotation.push(gateKey)
      }
      queue.push(job)
      this.pump()
    })
  }

  /** Close every worker and reject queued/running requests; later queries stay unavailable. */
  close(): void {
    if (this.closed) return
    this.closed = true
    const reason = new QueryWorkerUnavailableError('query worker pool closed')
    for (const [key, job] of [...this.gating]) {
      this.gating.delete(key)
      if (!job.settled) {
        job.state = 'settled'
        this.settleCaller(job, false, reason)
      }
      job.controller.abort(reason)
    }
    for (const list of this.queues.values()) {
      for (const job of list) {
        if (job.settled) continue
        job.state = 'settled'
        this.settleCaller(job, false, reason)
        job.controller.abort(reason)
      }
    }
    this.queues.clear()
    this.rotation.length = 0
    for (const slot of [...this.workers]) {
      const current = slot.current
      slot.current = undefined
      slot.busy = false
      const terminated = this.removeSlot(slot)
      if (current !== undefined) {
        const job = current.job
        job.state = 'settled'
        if (!job.settled) this.settleCaller(job, false, reason)
        const lease = job.lease
        job.lease = undefined
        if (lease !== undefined) void terminated.then(() => lease.release())
      }
    }
  }

  /**
   * Close idle pooled handles for one graph and wait for their workers to acknowledge. Writes are
   * serialized by the same root gate, so no worker is actively querying that graph here; a worker
   * busy with another graph finishes that query and closes the target's pooled handle afterwards.
   */
  async drain(gateKey: string): Promise<void> {
    const targets = this.workers.filter(slot => slot.gates.has(gateKey))
    await Promise.all(targets.map(slot => this.drainSlot(slot, gateKey)))
  }

  private drainSlot(slot: WorkerSlot, gateKey: string): Promise<void> {
    if (!this.workers.includes(slot) || !slot.gates.has(gateKey)) return Promise.resolve()
    const id = this.nextDrainId++
    return new Promise<void>((resolve, reject) => {
      slot.drains.set(id, { resolve, reject })
      try {
        slot.port.postMessage({ type: 'drain', id, gateKey } satisfies DrainRequest)
      } catch (error) {
        slot.drains.delete(id)
        this.onFailure(slot, error)
        resolve()
      }
    })
  }

  private createJob(
    request: CodegraphRequest,
    gateKey: string,
    control: QueryControl | undefined,
    resolve: (value: unknown) => void,
    reject: (reason: unknown) => void,
  ): PendingJob {
    const controller = new AbortController()
    const cancelBuffer = new SharedArrayBuffer(4)
    const job: PendingJob = {
      request,
      gateKey,
      resolve,
      reject,
      controller,
      cancelBuffer,
      cancelFlags: new Int32Array(cancelBuffer),
      state: 'queued',
      settled: false,
      cancelRequested: false,
      ...(control?.signal !== undefined ? { externalSignal: control.signal } : {}),
      ...(control?.deadline !== undefined ? { deadline: control.deadline } : {}),
    }
    if (job.externalSignal !== undefined) {
      job.onExternalAbort = () => { this.cancelJob(job, 'external') }
      job.externalSignal.addEventListener('abort', job.onExternalAbort, { once: true })
    }
    if (job.deadline !== undefined) {
      const delay = Math.max(0, job.deadline - Date.now())
      job.deadlineTimer = setTimeout(() => { this.cancelJob(job, 'timeout') }, delay)
      job.deadlineTimer.unref?.()
    }
    return job
  }

  private settleCaller(job: PendingJob, ok: boolean, value: unknown): boolean {
    if (job.settled) return false
    job.settled = true
    if (job.deadlineTimer !== undefined) {
      clearTimeout(job.deadlineTimer)
      job.deadlineTimer = undefined
    }
    if (job.externalSignal !== undefined && job.onExternalAbort !== undefined) {
      job.externalSignal.removeEventListener('abort', job.onExternalAbort)
    }
    if (ok) job.resolve(value)
    else job.reject(value)
    return true
  }

  private cancelError(job: PendingJob, kind: 'external' | 'timeout'): CodegraphError {
    if (kind === 'timeout') return new CodegraphError('the code graph query timed out', 'CODEGRAPH_TIMEOUT')
    return queryCancellationError({ ...(job.externalSignal !== undefined ? { signal: job.externalSignal } : {}), ...(job.deadline !== undefined ? { deadline: job.deadline } : {}) })
      ?? new CodegraphError('the code graph query was cancelled', 'CODEGRAPH_CANCELLED')
  }

  private cancelJob(job: PendingJob, kind: 'external' | 'timeout'): void {
    if (job.settled || this.closed) return
    const error = this.cancelError(job, kind)
    if (job.state === 'queued') {
      this.removeQueuedJob(job)
      job.state = 'settled'
      this.settleCaller(job, false, error)
      job.controller.abort(error)
      return
    }
    if (job.state === 'gating') {
      this.settleCaller(job, false, error)
      job.controller.abort(error)
      return
    }
    if (job.state === 'running') {
      this.settleCaller(job, false, error)
      job.cancelRequested = true
      this.requestWorkerCancel(job)
    }
  }

  private requestWorkerCancel(job: PendingJob): void {
    if (Atomics.load(job.cancelFlags, 0) !== 0) return
    job.cancelRequested = true
    Atomics.store(job.cancelFlags, 0, 1)
    const slot = job.slot
    if (slot === undefined || job.workerId === undefined || !this.workers.includes(slot)) return
    try {
      slot.port.postMessage({ type: 'cancel', id: job.workerId })
    } catch (error) {
      this.onFailure(slot, error)
    }
  }

  private removeQueuedJob(job: PendingJob): void {
    const queue = this.queues.get(job.gateKey)
    if (queue === undefined) return
    const index = queue.indexOf(job)
    if (index >= 0) queue.splice(index, 1)
    if (queue.length === 0) {
      this.queues.delete(job.gateKey)
      const rotationIndex = this.rotation.indexOf(job.gateKey)
      if (rotationIndex >= 0) this.rotation.splice(rotationIndex, 1)
    }
  }

  private requeueFront(job: PendingJob, key: string): void {
    job.state = 'queued'
    const queue = this.queues.get(key)
    if (queue === undefined) {
      this.queues.set(key, [job])
      if (!this.rotation.includes(key)) this.rotation.unshift(key)
    } else {
      queue.unshift(job)
    }
  }

  private nextKey(): string | undefined {
    for (const key of this.rotation) {
      if (this.gating.has(key)) continue
      const queue = this.queues.get(key)
      if (queue !== undefined && queue.length > 0) return key
    }
    return undefined
  }

  private dequeue(key: string): PendingJob | undefined {
    const queue = this.queues.get(key)
    if (queue === undefined || queue.length === 0) return undefined
    const job = queue.shift()!
    if (queue.length === 0) {
      this.queues.delete(key)
      const index = this.rotation.indexOf(key)
      if (index >= 0) this.rotation.splice(index, 1)
    } else {
      const index = this.rotation.indexOf(key)
      if (index >= 0) {
        this.rotation.splice(index, 1)
        this.rotation.push(key)
      }
    }
    return job
  }

  private findIdleSlot(): WorkerSlot | undefined {
    return this.workers.find(slot => !slot.busy && slot.current === undefined)
  }

  private pump(): void {
    if (this.closed) return
    if (this.findIdleSlot() === undefined) {
      if (this.workers.length >= this.size) return
      if (this.now() < this.spawnRetryAt) {
        this.failPending(new QueryWorkerUnavailableError(this.spawnErrorMessage ?? 'query worker pool is recovering'))
        return
      }
    }
    while (true) {
      if (this.findIdleSlot() === undefined && this.workers.length >= this.size) return
      const key = this.nextKey()
      if (key === undefined) return
      const job = this.dequeue(key)
      if (job === undefined) continue
      this.beginGating(job, key)
    }
  }

  private beginGating(job: PendingJob, key: string): void {
    job.state = 'gating'
    this.gating.set(key, job)
    const control = {
      signal: job.controller.signal,
      ...(job.deadline !== undefined ? { deadline: job.deadline } : {}),
    }
    rootGate.acquireRead(key, control).then((lease) => {
      if (this.gating.get(key) === job) this.gating.delete(key)
      if (this.closed || job.settled) {
        lease.release()
        this.pump()
        return
      }
      const taken = this.takeSlot()
      if (taken.slot === undefined) {
        lease.release()
        if (taken.unavailable !== undefined) {
          const unavailable = this.unavailableFrom(taken.unavailable)
          job.state = 'settled'
          this.settleCaller(job, false, unavailable)
          this.failPending(unavailable)
        } else {
          this.requeueFront(job, key)
        }
        this.pump()
        return
      }
      job.lease = lease
      this.dispatch(taken.slot, job, key)
      this.pump()
    }, (error: unknown) => {
      if (this.gating.get(key) === job) this.gating.delete(key)
      if (!job.settled) {
        job.state = 'settled'
        this.settleCaller(job, false, this.gateFailure(job, error))
      }
      this.pump()
    })
  }

  private gateFailure(job: PendingJob, error: unknown): Error {
    if (error instanceof CodegraphError) return error
    const mapped = queryCancellationError({
      ...(job.externalSignal !== undefined ? { signal: job.externalSignal } : {}),
      ...(job.deadline !== undefined ? { deadline: job.deadline } : {}),
    })
    if (mapped !== undefined) return mapped
    if (error instanceof Error) {
      if (error.name === 'TimeoutError' || (error as { code?: unknown }).code === 'CODEGRAPH_TIMEOUT') {
        return new CodegraphError('the code graph query timed out', 'CODEGRAPH_TIMEOUT', { cause: error })
      }
      return new CodegraphError('the code graph query was cancelled', 'CODEGRAPH_CANCELLED', { cause: error })
    }
    return new CodegraphError('the code graph query was cancelled', 'CODEGRAPH_CANCELLED', { cause: error })
  }

  private takeSlot(): { slot?: WorkerSlot; unavailable?: unknown } {
    const idle = this.findIdleSlot()
    if (idle !== undefined) return { slot: idle }
    if (this.workers.length >= this.size) return {}
    if (this.now() < this.spawnRetryAt) {
      return { unavailable: new Error(this.spawnErrorMessage ?? 'query worker pool is recovering') }
    }
    try {
      return { slot: this.spawn() }
    } catch (error) {
      this.recordSpawnFailure(error)
      return { unavailable: error }
    }
  }

  private unavailableFrom(error: unknown): QueryWorkerUnavailableError {
    if (error instanceof QueryWorkerUnavailableError) return error
    const message = error instanceof Error ? error.message : String(error)
    return new QueryWorkerUnavailableError(message, { cause: error })
  }

  private failPending(error: QueryWorkerUnavailableError): void {
    for (const key of [...this.queues.keys()]) {
      const queue = this.queues.get(key) ?? []
      this.queues.delete(key)
      const rotationIndex = this.rotation.indexOf(key)
      if (rotationIndex >= 0) this.rotation.splice(rotationIndex, 1)
      for (const job of queue) {
        if (job.settled) continue
        job.state = 'settled'
        this.settleCaller(job, false, error)
        job.controller.abort(error)
      }
    }
    for (const [key, job] of [...this.gating]) {
      this.gating.delete(key)
      if (!job.settled) {
        job.state = 'settled'
        this.settleCaller(job, false, error)
      }
      job.controller.abort(error)
    }
  }

  private spawn(): WorkerSlot {
    const port = this.createWorker()
    const slot: WorkerSlot = { port, busy: false, current: undefined, gates: new Set(), drains: new Map() }
    port.on('message', (message) => this.onMessage(slot, message))
    port.on('error', (error) => this.onFailure(slot, error))
    port.on('exit', (code) => this.onExit(slot, code))
    this.workers.push(slot)
    return slot
  }

  private dispatch(slot: WorkerSlot, job: PendingJob, gateKey: string): void {
    const id = this.nextId++
    slot.busy = true
    slot.current = { id, job }
    slot.gates.add(gateKey)
    job.workerId = id
    job.slot = slot
    job.state = 'running'
    try {
      slot.port.postMessage({
        id,
        config: this.config,
        request: job.request,
        cancel: job.cancelBuffer,
        ...(job.deadline !== undefined ? { deadline: job.deadline } : {}),
      } satisfies WorkerRequest)
    } catch (error) {
      this.onFailure(slot, error)
    }
  }

  private updateGates(slot: WorkerSlot, gateKeys: readonly string[] | undefined): void {
    if (!Array.isArray(gateKeys)) return
    slot.gates = new Set(gateKeys.filter((key): key is string => typeof key === 'string'))
  }

  private onMessage(slot: WorkerSlot, message: unknown): void {
    if (message === null || typeof message !== 'object') return
    const typed = message as Partial<DrainResponse> & { type?: string }
    if (typed.type === 'drained') {
      const pending = slot.drains.get(typed.id as number)
      if (pending === undefined) return
      slot.drains.delete(typed.id as number)
      this.updateGates(slot, typed.gateKeys)
      if (typed.ok === false) pending.reject(new Error(typed.error?.message ?? 'query worker drain failed'))
      else pending.resolve()
      return
    }
    const current = slot.current
    if (current === undefined) return
    const response = message as WorkerResponse
    if (response.id !== current.id) return
    slot.current = undefined
    slot.busy = false
    this.updateGates(slot, response.gateKeys)
    const job = current.job
    job.state = 'settled'
    if (job.lease !== undefined) {
      job.lease.release()
      job.lease = undefined
    }
    this.recordSuccess()
    if (!job.settled) {
      if (response.ok) this.settleCaller(job, true, response.result)
      else this.settleCaller(job, false, errorFromResponse(response.error))
    }
    this.pump()
  }

  private recordSuccess(): void {
    this.degraded = false
    this.consecutiveFailures = 0
    this.lastError = undefined
    this.spawnErrorMessage = undefined
    this.spawnRetryAt = 0
  }

  private recordSpawnFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.degraded = true
    this.consecutiveFailures += 1
    this.lastError = message
    this.spawnErrorMessage = message
    this.spawnRetryAt = this.now() + this.retryDelayMs
  }

  private onFailure(slot: WorkerSlot, error: unknown): void {
    if (!this.workers.includes(slot)) return
    const current = slot.current
    slot.current = undefined
    slot.busy = false
    const message = error instanceof Error ? error.message : String(error)
    this.degraded = true
    this.consecutiveFailures += 1
    this.lastError = message
    const terminated = this.removeSlot(slot)
    if (current !== undefined) {
      const job = current.job
      job.state = 'settled'
      const lease = job.lease
      job.lease = undefined
      if (lease !== undefined) void terminated.then(() => lease.release())
      if (!job.settled) this.settleCaller(job, false, new QueryWorkerUnavailableError(message, { cause: error }))
    }
    this.pump()
  }

  private onExit(slot: WorkerSlot, code: unknown): void {
    if (!this.workers.includes(slot)) return
    this.onFailure(slot, new Error(`query worker exited with code ${String(code)}`))
  }

  private removeSlot(slot: WorkerSlot): Promise<void> {
    const index = this.workers.indexOf(slot)
    if (index >= 0) this.workers.splice(index, 1)
    for (const pending of slot.drains.values()) pending.resolve()
    slot.drains.clear()
    try {
      return Promise.resolve(slot.port.terminate()).catch(() => undefined).then(() => undefined)
    } catch {
      return Promise.resolve()
    }
  }
}
