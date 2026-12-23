/**
 * SQLite graph store for `ctx.structgraph`. One plugin instance registers one store that answers every
 * seam operation from the on-disk knowledge graph an external `codegraph` indexer writes to
 * `<projectRoot>/.codegraph/codegraph.db`, or `.structgraph/structgraph.db` in a new workspace,
 * opening each project read-only and keeping a bounded set
 * of connections warm.
 *
 * The store is host-local by construction: `node:sqlite` opens a path on the machine running the
 * harness, so availability is decided against the host filesystem rather than `ctx.fs`. A workspace
 * that lives in a remote sandbox is not served by this store even when `ctx.fs` can read its files —
 * reporting availability from `ctx.fs` would claim a root the store then fails to open.
 *
 * Namespace plugin (named exports, no default export). Lifecycle is effect-scoped: disposal
 * unregisters from `ctx.structgraph` first, then closes every open connection.
 * @module @jktantan/dsh-plugin-structgraph-sqlite
 */

import { access } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { assertNever, StructgraphStoreId } from '@jktantan/dsh-plugin-structgraph-service'
import type {
  StructgraphRequest,
  StructgraphResultFor,
  StructgraphStoreProvider,
} from '@jktantan/dsh-plugin-structgraph-service'
import type {} from '@jktantan/dsh-plugin-structgraph-service'
import { GraphPool, databasePath } from './database.ts'
import { changed, explain, files, finishStatus, impact, node, outline, overview, prepareStatus, relations, review, search, symbolAt, tests, trace, unresolved } from './queries.ts'
import type { StatusSnapshot } from './queries.ts'
import { walkImpact, walkTrace } from './traverse.ts'

export {
  DATABASE_RELATIVE_PATH,
  GraphPool,
  SUPPORTED_FORMAT_VERSION,
  databasePath,
  openGraph,
} from './database.ts'
export { toEdge, toFile, toNode } from './rows.ts'
export { escapeLike, ftsPhrase, likeAnywhere, normalizeScope } from './sql.ts'
export { walkImpact, walkTrace, type ImpactHit, type ImpactWalk, type Step, type TraceWalk } from './traverse.ts'

/** Cordis plugin name for loader diagnostics. */
export const name = 'structgraph-sqlite'

/** Services required by this plugin. */
export const inject = ['structgraph']

/** Default branded identity this store reserves on the seam. */
export const DEFAULT_STORE_ID = 'structgraph-sqlite'

/** Default number of project databases kept open at once. */
export const DEFAULT_MAX_OPEN_DATABASES = 4

/** Default ceiling on distinct nodes one `impact` or `trace` walk may visit. */
export const DEFAULT_MAX_TRAVERSAL_NODES = 20_000

/** Default ceiling on indexed files one `status` call stats on the host filesystem for freshness. */
export const DEFAULT_MAX_STALENESS_CHECKS = 2_000

/** Plugin configuration: store identity and the bounds the seam's requests cannot express. */
export interface Config {
  /**
   * Branded identity to reserve on `ctx.structgraph`. Give each instance its own id when mounting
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
 * @param ctx - the plugin context (must inject `structgraph`).
 * @param config - the resolved plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig
  assertPositiveInteger('maxOpenDatabases', resolved.maxOpenDatabases)
  assertPositiveInteger('maxTraversalNodes', resolved.maxTraversalNodes)
  assertPositiveInteger('maxStalenessChecks', resolved.maxStalenessChecks)

  const pool = new GraphPool(resolved.maxOpenDatabases)
  const store: StructgraphStoreProvider = {
    id: StructgraphStoreId(resolved.storeId),
    async indexes(projectRoot) {
      try {
        await access(databasePath(projectRoot))
        return true
      } catch {
        // Only the existence probe runs in the try. Any rejection — missing file, missing
        // directory, or no permission to look — means this store cannot serve the root, which is
        // the answer the seam asked for rather than a failure to report.
        return false
      }
    },
    async query<R extends StructgraphRequest>(request: R): Promise<StructgraphResultFor<R>> {
      return run(pool, resolved, request)
    },
  }

  ctx.effect(function* () {
    // Registered first, so it disposes LAST: the store unregisters before its connections close,
    // and no query can be routed to a pool that is already shut.
    yield () => {
      pool.close()
    }
    yield ctx.structgraph.registerStore(store)
  }, 'structgraph-sqlite')
}

/**
 * Answer one request from the pooled connection for its project root. `status` reads its SQLite
 * snapshot synchronously, releases the connection, then runs the freshness stat phase async so a
 * long stat sweep never holds the database open (Windows index rewrites need it closed).
 * @param pool - the store's connection pool.
 * @param config - the resolved plugin configuration.
 * @param request - the normalized seam request.
 * @returns the result member matching `request.operation`.
 */
async function run<R extends StructgraphRequest>(
  pool: GraphPool,
  config: ResolvedConfig,
  request: R,
): Promise<StructgraphResultFor<R>> {
  if (request.operation === 'status') {
    const snapshot = readStatusSnapshot(pool, config, request.projectRoot)
    return await finishStatus(request.projectRoot, snapshot) as StructgraphResultFor<R>
  }
  const db = pool.acquire(request.projectRoot)
  try {
    switch (request.operation) {
      case 'search':
        return search(db, request) as StructgraphResultFor<R>
      case 'node':
        return node(db, request) as StructgraphResultFor<R>
      case 'callers':
      case 'callees':
        return relations(db, request) as StructgraphResultFor<R>
      case 'impact':
        return impact(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as StructgraphResultFor<R>
      case 'changed':
        return changed(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as StructgraphResultFor<R>
      case 'review':
        return review(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as StructgraphResultFor<R>
      case 'tests':
        return tests(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as StructgraphResultFor<R>
      case 'explain':
        return explain(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as StructgraphResultFor<R>
      case 'trace':
        return trace(db, request, (from, to, maxDepth, maxPaths) =>
          walkTrace(db, from, to, maxDepth, maxPaths, config.maxTraversalNodes)) as StructgraphResultFor<R>
      case 'outline':
        return outline(db, request) as StructgraphResultFor<R>
      case 'symbol_at':
        return symbolAt(db, request) as StructgraphResultFor<R>
      case 'unresolved':
        return unresolved(db, request) as StructgraphResultFor<R>
      case 'files':
        return files(db, request) as StructgraphResultFor<R>
      case 'overview':
        return overview(db, request) as StructgraphResultFor<R>
      /* v8 ignore next -- exhaustive over the seam's closed operation union; unreachable. */
      default:
        return assertNever(request, 'structgraph-sqlite request')
    }
  } finally {
    // Every non-status operation above is synchronous, so the connection goes back the moment the
    // answer exists. That is what fixes the Windows EPERM: the writer may only replace the file
    // when nobody has it open. `status` uses the same release before its async stat phase.
    releaseConnection(pool, request.projectRoot, db)
  }
}

/** Read status's SQLite-derived snapshot and close its connection before any await. */
function readStatusSnapshot(pool: GraphPool, config: ResolvedConfig, projectRoot: string): StatusSnapshot {
  const db = pool.acquire(projectRoot)
  try {
    return prepareStatus(db, projectRoot, config.maxStalenessChecks)
  } finally {
    releaseConnection(pool, projectRoot, db)
  }
}

/** Close one pooled connection and forget it, so a writer can replace the database file. */
function releaseConnection(pool: GraphPool, projectRoot: string, db: ReturnType<GraphPool['acquire']>): void {
  try {
    db.close()
  } catch {
    // already closed
  }
  pool.forget(projectRoot)
}

/** Reject a non-positive-integer config value at load, so misconfiguration fails loud. */
function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`structgraph-sqlite: ${field} must be a positive integer`)
  }
}
