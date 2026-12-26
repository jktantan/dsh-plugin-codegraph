/**
 * Off-main-thread graph construction. Resolving a workspace and writing its SQLite graph are both
 * synchronous CPU/disk work; on a large repository they used to freeze the host's event loop for
 * seconds after every watcher refresh. This worker owns that work for one job at a time, while the
 * main thread keeps answering status and searches for other workspaces.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/graph-worker
 */

import { Worker } from 'node:worker_threads'
import { rootGate } from '@jktantan/dsh-plugin-structgraph-service'
import type { IndexEngineUsage, StructgraphFileIssue } from '@jktantan/dsh-plugin-structgraph-service'
import { resolveWorkspace } from './resolve.ts'
import type { ExtractedFile } from './resolve.ts'
import { writeGraph } from './schema.ts'
import { extractMyBatisData } from './mybatis.ts'
import type { MyBatisSource } from './mybatis.ts'
import type { JpaNaming, SqlDatabaseConfig } from './sql-config.ts'
import { loadPathAliases } from './tsconfig-paths.ts'

/** Everything needed to resolve and write one graph, independent of the main thread's state. */
export interface GraphBuildJob {
  readonly projectRoot: string
  readonly databasePath: string
  readonly files: readonly ExtractedFile[]
  readonly indexedAt: number
  readonly filesMinified: number
  readonly engine: IndexEngineUsage
  readonly issues: readonly StructgraphFileIssue[]
  /** Raw Java, MyBatis XML and SQL sources for the optional data layer. */
  readonly auxiliarySources?: readonly MyBatisSource[]
  /** SQL source routing rules shared by every MyBatis extraction phase. */
  readonly sqlConfig?: SqlDatabaseConfig
  /** Default naming for JPA entities and fields without explicit annotation names. */
  readonly jpaNaming?: JpaNaming
}

/** The counts the index report needs from a completed graph build. */
export interface GraphBuildCounts {
  readonly nodeCount: number
  readonly edgeCount: number
  readonly unresolvedCount: number
  readonly unresolvedLikelyInternalCount: number
}

/** The structural slice of a Worker this client needs, so tests can supply a deterministic double. */
export interface GraphWorkerPort {
  on(event: 'message' | 'error' | 'exit', listener: (...args: unknown[]) => void): unknown
  postMessage(message: unknown): void
  terminate(): Promise<number> | void
}

/** The constructor slice the client calls; tests supply a port double without Node's static Worker API. */
export type GraphWorkerConstructor = new (scriptURL: string, options?: { eval?: boolean }) => GraphWorkerPort

/** Raised when the worker cannot be started or dies; the caller may retry inline. */
export class GraphWorkerUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GraphWorkerUnavailableError'
  }
}

interface GraphWorkerRequest {
  readonly id: number
  readonly job: GraphBuildJob
}

interface GraphWorkerResponse {
  readonly id: number
  readonly ok: boolean
  readonly result?: GraphBuildCounts
  readonly error?: { readonly message: string; readonly code?: string }
}

interface PendingGraphJob {
  readonly id: number
  readonly resolve: (counts: GraphBuildCounts) => void
  readonly reject: (reason: unknown) => void
}

/**
 * Resolve and write one graph. Exported separately from the worker loop so the inline fallback and
 * the worker execute exactly the same code.
 * @param job - the walk's output plus the destination database path.
 * @returns the counts the index report needs.
 */
export async function buildGraphJob(job: GraphBuildJob): Promise<GraphBuildCounts> {
  const graph = resolveWorkspace(job.files, job.indexedAt, { pathAliases: loadPathAliases(job.projectRoot) })
  const data = job.auxiliarySources === undefined || job.auxiliarySources.length === 0
    ? { nodes: [], edges: [], gaps: [] }
    : extractMyBatisData(job.auxiliarySources, graph.nodes, job.indexedAt, job.sqlConfig, job.jpaNaming)
  const knownNodeIds = new Set(graph.nodes.map(n => n.id))
  const nodes = [...graph.nodes, ...data.nodes.filter(n => !knownNodeIds.has(n.id))]
  const edges = [...graph.edges, ...data.edges]
  await writeGraph(job.databasePath, {
    files: job.files,
    nodes,
    edges,
    unresolved: graph.unresolved,
    filesMinified: job.filesMinified,
    indexedAt: job.indexedAt,
    engine: job.engine,
    issues: job.issues,
    dataGaps: data.gaps,
  })
  return {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    unresolvedCount: graph.unresolved.length,
    unresolvedLikelyInternalCount: graph.unresolved.filter(ref => !ref.likelyExternal).length,
  }
}

/** Serialize an error for the worker-to-parent message boundary. */
function serializeError(error: unknown): { message: string; code?: string } {
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' ? { message: error.message, code } : { message: error.message }
  }
  return { message: String(error) }
}

/** Rebuild an error from a worker response. */
function errorFromResponse(error: GraphWorkerResponse['error']): Error {
  if (error !== undefined && typeof error.code === 'string') {
    const rebuilt = new Error(error.message) as Error & { code?: string }
    rebuilt.code = error.code
    return rebuilt
  }
  return new Error(error?.message ?? 'graph worker failed')
}

/**
 * The worker-side message loop. Each request is independent; a failed job reports its error and
 * leaves the worker alive for the next one.
 * @param port - the parent port (or a test double).
 */
export function attachGraphWorker(port: GraphWorkerPort): void {
  port.on('message', (message) => {
    const request = message as GraphWorkerRequest
    void buildGraphJob(request.job).then(
      result => port.postMessage({ id: request.id, ok: true, result }),
      (error: unknown) => port.postMessage({ id: request.id, ok: false, error: serializeError(error) }),
    )
  })
}

let GraphWorkerCtor: GraphWorkerConstructor = Worker

/** Test seam: install a fake Worker constructor, or `undefined` to restore the real one. */
export function installGraphWorkerConstructorForTests(ctor: GraphWorkerConstructor | undefined): void {
  GraphWorkerCtor = ctor ?? Worker
}

/** Spawn the built worker entry; the eval bootstrap keeps the worker file ESM-loadable. */
function spawnGraphWorker(): GraphWorkerPort {
  const url = new URL('./graph-worker.js', import.meta.url).href
  const code = `import('node:worker_threads').then(({ parentPort }) => import(${JSON.stringify(url)}).then(m => m.attachGraphWorker(parentPort)))`
  return new GraphWorkerCtor(code, { eval: true })
}

/**
 * One lazily started graph worker with a serial job queue. Different roots share the queue so two
 * large graph writes never compete for the same CPU and disk; status/search run on other threads.
 */
export class GraphWorkerClient {
  private worker: GraphWorkerPort | undefined
  private pending: PendingGraphJob | undefined
  private nextId = 1
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  private readonly createWorker: () => GraphWorkerPort

  constructor(createWorker: () => GraphWorkerPort = spawnGraphWorker) {
    this.createWorker = createWorker
  }

  /** Queue one graph build behind earlier builds. */
  run(job: GraphBuildJob): Promise<GraphBuildCounts> {
    if (this.closed) return Promise.reject(new Error('graph worker is closed'))
    const result = this.tail.then(() => rootGate.write(job.projectRoot, () => this.dispatch(job)))
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  /** Stop the worker and reject any job still waiting for it. */
  close(): void {
    this.closed = true
    const pending = this.pending
    this.pending = undefined
    if (pending !== undefined) pending.reject(new Error('graph worker is closed'))
    const worker = this.worker
    this.worker = undefined
    if (worker !== undefined) {
      try {
        void worker.terminate()
      } catch {
        // already gone
      }
    }
  }

  private dispatch(job: GraphBuildJob): Promise<GraphBuildCounts> {
    if (this.closed) return Promise.reject(new Error('graph worker is closed'))
    let worker = this.worker
    if (worker === undefined) {
      try {
        worker = this.createWorker()
      } catch (error) {
        return Promise.reject(new GraphWorkerUnavailableError(error instanceof Error ? error.message : String(error)))
      }
      this.worker = worker
      const created = worker
      created.on('message', message => this.onMessage(created, message))
      created.on('error', error => this.onFailure(created, error))
      created.on('exit', code => this.onExit(created, code))
    }
    return new Promise<GraphBuildCounts>((resolve, reject) => {
      const id = this.nextId++
      this.pending = { id, resolve, reject }
      try {
        worker.postMessage({ id, job })
      } catch (error) {
        this.onFailure(worker, error)
      }
    })
  }

  private onMessage(worker: GraphWorkerPort, message: unknown): void {
    if (this.worker !== worker) return
    const pending = this.pending
    if (pending === undefined) return
    const response = message as GraphWorkerResponse
    if (response.id !== pending.id) return
    this.pending = undefined
    if (response.ok) pending.resolve(response.result as GraphBuildCounts)
    else pending.reject(errorFromResponse(response.error))
  }

  private onFailure(worker: GraphWorkerPort, error: unknown): void {
    if (this.worker !== worker) return
    this.worker = undefined
    const pending = this.pending
    this.pending = undefined
    try {
      void worker.terminate()
    } catch {
      // already gone
    }
    if (pending !== undefined) {
      pending.reject(new GraphWorkerUnavailableError(error instanceof Error ? error.message : String(error)))
    }
  }

  private onExit(worker: GraphWorkerPort, code: unknown): void {
    if (this.worker !== worker) return
    this.onFailure(worker, new Error(`graph worker exited with code ${String(code)}`))
  }
}
