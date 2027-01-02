/**
 * SQLite graph store for `ctx.codegraph`. One plugin instance registers one store that answers every
 * seam operation from the unified schema-v5 graph in the DSH store directory, or (for a one-root
 * scope with no unified graph yet) from a legacy schema-v4 graph through a read-only projection.
 * Connections are opened read-only and kept warm in a bounded pool.
 *
 * The store is host-local by construction: `node:sqlite` opens a path on the machine running the
 * harness, so availability is decided against the host filesystem rather than `ctx.fs`. A workspace
 * that lives in a remote sandbox is not served by this store even when `ctx.fs` can read its files —
 * reporting availability from `ctx.fs` would claim a root the store then fails to open.
 *
 * Namespace plugin (named exports, no default export). Lifecycle is effect-scoped: disposal
 * unregisters from `ctx.codegraph` first, then closes every open connection.
 * @module @jktantan/dsh-plugin-codegraph-sqlite
 */

import { access, stat } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { rootGate, CodegraphStoreId } from '@jktantan/dsh-plugin-codegraph-service'
import type {
  CodegraphQueryContext,
  CodegraphRequest,
  CodegraphResultFor,
  CodegraphStoreProvider,
} from '@jktantan/dsh-plugin-codegraph-service'
import type {} from '@jktantan/dsh-plugin-codegraph-service'
import { GraphPool, databasePath, databaseExists, queryTarget } from './database.ts'
import { runStoreQuery } from './run.ts'
import { QueryWorkerPool, QueryWorkerUnavailableError, shouldOffloadQuery } from './worker.ts'

export {
  DATABASE_RELATIVE_PATH,
  GraphPool,
  SUPPORTED_FORMAT_VERSION,
  databasePath,
  openGraph,
  openUnifiedGraph,
  workspaceDatabasePath,
} from './database.ts'
export { openLegacyV4Graph } from './legacy-v4.ts'
export { toEdge, toFile, toNode } from './rows.ts'
export { escapeLike, ftsPhrase, likeAnywhere, normalizeScope } from './sql.ts'
export { walkImpact, walkTrace, type ImpactHit, type ImpactWalk, type Step, type TraceWalk } from './traverse.ts'

/** Cordis plugin name for loader diagnostics. */
export const name = 'codegraph-sqlite'

/** Services required by this plugin. */
export const inject = ['codegraph']

/** Default branded identity this store reserves on the seam. */
export const DEFAULT_STORE_ID = 'codegraph-sqlite'

/** Default number of project databases kept open at once. */
export const DEFAULT_MAX_OPEN_DATABASES = 4

/** Default ceiling on distinct nodes one `impact` or `trace` walk may visit. */
export const DEFAULT_MAX_TRAVERSAL_NODES = 20_000

/** Default ceiling on indexed files one `status` call stats on the host filesystem for freshness. */
export const DEFAULT_MAX_STALENESS_CHECKS = 2_000

/** Plugin configuration: store identity and the bounds the seam's requests cannot express. */
export interface Config {
  /**
   * Branded identity to reserve on `ctx.codegraph`. Give each instance its own id when mounting
   * more than one, so a duplicate registration fails at load instead of shadowing the first store.
   */
  storeId?: string
  /**
   * Largest number of project databases held open at once (default 4). The least recently queried
   * connection closes when the limit is exceeded; a project queried again simply reopens.
   */
  maxOpenDatabases?: number
  /**
   * Largest number of distinct nodes one `impact` or `trace` walk may visit (default 20000). A
   * request's `depth`, `limit`, and `maxPaths` bound the answer; this bounds the work, so a query
   * against a large monorepo returns a truncated answer instead of running unboundedly.
   */
  maxTraversalNodes?: number
  /**
   * Largest number of indexed files one `status` call stats on the host filesystem to detect
   * staleness (default 2000). A repository indexing more files than this gets a lower-bound stale
   * count instead of a `status` call that stats every file it ever indexed.
   */
  maxStalenessChecks?: number
}

export const Config: z<Config> = z.object({
  storeId: z.string().default(DEFAULT_STORE_ID),
  maxOpenDatabases: z.number().default(DEFAULT_MAX_OPEN_DATABASES),
  maxTraversalNodes: z.number().default(DEFAULT_MAX_TRAVERSAL_NODES),
  maxStalenessChecks: z.number().default(DEFAULT_MAX_STALENESS_CHECKS),
})

type ResolvedConfig = Required<Config>

/**
 * Register the SQLite graph store.
 * @param ctx - the plugin context (must inject `codegraph`).
 * @param config - the resolved plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig
  assertPositiveInteger('maxOpenDatabases', resolved.maxOpenDatabases)
  assertPositiveInteger('maxTraversalNodes', resolved.maxTraversalNodes)
  assertPositiveInteger('maxStalenessChecks', resolved.maxStalenessChecks)

  const pool = new GraphPool(resolved.maxOpenDatabases)
  const workerPool = new QueryWorkerPool(resolved)
  // Writers replace graph files while holding rootGate's write lock; drain every pooled inline
  // and worker connection for that graph first, so Windows has no open handle blocking atomic rename
  // or legacy-directory cleanup. The barrier awaits in-use leases instead of closing under a query.
  const unregisterBarrier = rootGate.registerWriteBarrier(async (gateKey) => {
    await Promise.all([pool.drainGraph(gateKey), workerPool.drain(gateKey)])
  })
  const store: CodegraphStoreProvider = {
    id: CodegraphStoreId(resolved.storeId),
    async indexes(target) {
      // Every normalized scope belongs to this store, even before its database exists: only this
      // provider can distinguish "not built yet" (status answers indexed:false) from a damaged
      // graph, and a bare string legacy probe still reports whether a legacy graph exists.
      if (typeof target !== 'string') return true
      if (databaseExists(databasePath(target))) return true
      try {
        await access(databasePath(target))
        return true
      } catch {
        return false
      }
    },
    async query<R extends CodegraphRequest>(request: R, signal?: AbortSignal, context?: CodegraphQueryContext): Promise<CodegraphResultFor<R>> {
      const target = queryTarget(request)
      const control = {
        ...(signal !== undefined ? { signal } : {}),
        ...(context?.deadline !== undefined ? { deadline: context.deadline } : {}),
      }
      let databaseSize = 0
      try {
        // Probe the size asynchronously: the offload decision needs it, but blocking the event loop
        // on it would defeat offloading. A missing or unreadable database stays on the inline path,
        // which reports the store's own structured error rather than turning a stat failure into a
        // worker failure.
        databaseSize = (await stat(target.path)).size
      } catch {
        // See above: an absent/unreadable file remains inline for structured error reporting.
      }
      if (shouldOffloadQuery(request, databaseSize)) {
        try {
          return await workerPool.query(request, target.gateKey, control)
        } catch (error) {
          // A worker that cannot start or dies mid-request must not make the graph unavailable: the
          // same request is retried inline, preserving the store's previous behaviour.
          if (!(error instanceof QueryWorkerUnavailableError)) throw error
        }
      }
      return rootGate.read(target.gateKey, () => runStoreQuery(pool, resolved, request, control), control)
    },
  }

  ctx.effect(function* () {
    // Registered first, so it disposes LAST: the store unregisters before its connections close,
    // and no query can be routed to a pool that is already shut.
    yield () => {
      unregisterBarrier()
      workerPool.close()
      pool.close()
    }
    yield ctx.codegraph.registerStore(store)
  }, 'codegraph-sqlite')
}

/** Reject a non-positive-integer config value at load, so misconfiguration fails loud. */
function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`codegraph-sqlite: ${field} must be a positive integer`)
  }
}
