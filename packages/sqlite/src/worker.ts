/**
 * Off-main-thread SQLite query workers. Large graphs are answered by a small bounded worker pool so
 * one workspace's expensive overview or changed query cannot stall the host's event loop and every
 * other workspace's status/search. Small graphs stay inline: spawning a worker costs more than the
 * query itself.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/worker
 */

import { Worker } from 'node:worker_threads'
import { rootGate, CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphRequest, CodegraphResultFor } from '@jktantan/dsh-plugin-codegraph-service'
import { GraphPool, gateKeyForRequest } from './database.ts'
import { runStoreQuery } from './run.ts'
import type { StoreWorkerConfig } from './run.ts'

/** Default number of query workers; two keep one heavy query from occupying every worker. */
export const DEFAULT_QUERY_WORKER_COUNT = 2

/** Graphs below this size are cheaper to query inline than to send to a worker. */
export const DEFAULT_QUERY_WORKER_THRESHOLD_BYTES = 4 * 1024 * 1024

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
  constructor(message: string) {
    super(message)
    this.name = 'QueryWorkerUnavailableError'
  }
}

/** Whether a request should leave the main thread for a worker. */
export function shouldOffloadQuery(
  request: CodegraphRequest,
  databaseSize: number,
  thresholdBytes = DEFAULT_QUERY_WORKER_THRESHOLD_BYTES,
): boolean {
  return request.operation !== 'status' && databaseSize >= thresholdBytes
}

interface WorkerRequest {
  readonly id: number
  readonly config: StoreWorkerConfig
  readonly request: CodegraphRequest
}

interface WorkerResponse {
  readonly id: number
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: { readonly message: string; readonly code?: string }
}

interface PendingJob {
  readonly request: CodegraphRequest
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

interface WorkerSlot {
  readonly port: QueryWorkerPort
  busy: boolean
  current: { readonly id: number; readonly job: PendingJob } | undefined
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

/** Rebuild a structured error from a worker response. */
function errorFromResponse(error: WorkerResponse['error']): Error {
  if (error !== undefined && typeof error.code === 'string') return new CodegraphError(error.message, error.code)
  return new Error(error?.message ?? 'query worker failed')
}

/** Serialize an error for the worker-to-parent message boundary. */
function serializeError(error: unknown): { message: string; code?: string } {
  if (error instanceof CodegraphError) return { message: error.message, code: error.code }
  return { message: error instanceof Error ? error.message : String(error) }
}

/**
 * The worker-side message loop. The first request carries the plugin configuration; the worker
 * keeps one read-only connection pool for its lifetime and answers requests in arrival order.
 * @param port - the parent port (or a test double).
 */
export function attachQueryWorker(port: QueryWorkerPort): void {
  let pool: GraphPool | undefined
  port.on('message', (message) => {
    const request = message as WorkerRequest
    pool ??= new GraphPool(request.config.maxOpenDatabases)
    void runStoreQuery(pool, request.config, request.request).then(
      result => port.postMessage({ id: request.id, ok: true, result }),
      (error: unknown) => port.postMessage({ id: request.id, ok: false, error: serializeError(error) }),
    )
  })
}

/**
 * A bounded pool of query workers. Each worker answers one request at a time; excess requests wait
 * in FIFO order. A worker failure rejects only its current request with
 * {@link QueryWorkerUnavailableError}, and the caller may retry inline.
 */
export class QueryWorkerPool {
  private readonly workers: WorkerSlot[] = []
  private readonly queue: PendingJob[] = []
  private nextId = 1
  private broken = false

  private readonly config: StoreWorkerConfig
  private readonly size: number
  private readonly createWorker: () => QueryWorkerPort

  constructor(
    config: StoreWorkerConfig,
    size = DEFAULT_QUERY_WORKER_COUNT,
    createWorker: () => QueryWorkerPort = spawnQueryWorker,
  ) {
    this.config = config
    this.size = size
    this.createWorker = createWorker
  }

  /** Run one query on a worker, waiting for a free slot when both are busy. */
  query<R extends CodegraphRequest>(request: R, gateKey = gateKeyForRequest(request)): Promise<CodegraphResultFor<R>> {
    if (this.broken) return Promise.reject(new QueryWorkerUnavailableError('query worker pool is unavailable'))
    return rootGate.read(gateKey, () => {
      if (this.broken) return Promise.reject(new QueryWorkerUnavailableError('query worker pool is unavailable'))
      return this.enqueue(request)
    })
  }

  private enqueue<R extends CodegraphRequest>(request: R): Promise<CodegraphResultFor<R>> {
    return new Promise<CodegraphResultFor<R>>((resolve, reject) => {
      this.queue.push({ request, resolve: resolve as (value: unknown) => void, reject })
      this.pump()
    })
  }

  /** Stop every worker and reject queued or running requests. */
  close(): void {
    this.failAll(new QueryWorkerUnavailableError('query worker pool closed'))
  }

  private pump(): void {
    while (this.queue.length > 0) {
      let slot = this.workers.find(worker => !worker.busy)
      if (slot === undefined && this.workers.length < this.size) {
        try {
          slot = this.spawn()
        } catch (error) {
          this.failAll(error)
          return
        }
      }
      if (slot === undefined) return
      const job = this.queue.shift()!
      this.dispatch(slot, job)
    }
  }

  private spawn(): WorkerSlot {
    const port = this.createWorker()
    const slot: WorkerSlot = { port, busy: false, current: undefined }
    port.on('message', (message) => this.onMessage(slot, message))
    port.on('error', (error) => this.onFailure(slot, error))
    port.on('exit', (code) => this.onExit(slot, code))
    this.workers.push(slot)
    return slot
  }

  private dispatch(slot: WorkerSlot, job: PendingJob): void {
    const id = this.nextId++
    slot.busy = true
    slot.current = { id, job }
    try {
      slot.port.postMessage({ id, config: this.config, request: job.request })
    } catch (error) {
      this.onFailure(slot, error)
    }
  }

  private onMessage(slot: WorkerSlot, message: unknown): void {
    const current = slot.current
    if (current === undefined) return
    const response = message as WorkerResponse
    if (response.id !== current.id) return
    slot.current = undefined
    slot.busy = false
    if (response.ok) current.job.resolve(response.result)
    else current.job.reject(errorFromResponse(response.error))
    this.pump()
  }

  private onFailure(slot: WorkerSlot, error: unknown): void {
    const current = slot.current
    slot.current = undefined
    slot.busy = false
    this.remove(slot)
    if (current !== undefined) {
      const message = error instanceof Error ? error.message : String(error)
      current.job.reject(new QueryWorkerUnavailableError(message))
    }
    this.pump()
  }

  private onExit(slot: WorkerSlot, code: unknown): void {
    if (!this.workers.includes(slot)) return
    this.onFailure(slot, new Error(`query worker exited with code ${String(code)}`))
  }

  private remove(slot: WorkerSlot): void {
    const index = this.workers.indexOf(slot)
    if (index >= 0) this.workers.splice(index, 1)
    try {
      void slot.port.terminate()
    } catch {
      // already gone
    }
  }

  private failAll(error: unknown): void {
    this.broken = true
    const reason = error instanceof QueryWorkerUnavailableError
      ? error
      : new QueryWorkerUnavailableError(error instanceof Error ? error.message : String(error))
    for (const job of this.queue.splice(0)) job.reject(reason)
    for (const slot of this.workers.splice(0)) {
      if (slot.current !== undefined) slot.current.job.reject(reason)
      try {
        void slot.port.terminate()
      } catch {
        // already gone
      }
    }
  }
}
