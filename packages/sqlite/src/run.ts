/**
 * The store's request dispatcher, shared by the in-process store and its query worker.
 * @module @jktantan/dsh-plugin-structgraph-sqlite/run
 */

import { assertNever } from '@jktantan/dsh-plugin-structgraph-service'
import type {
  StructgraphRequest,
  StructgraphResultFor,
} from '@jktantan/dsh-plugin-structgraph-service'
import type { GraphPool } from './database.ts'
import { changedAsync, explain, files, finishStatus, impact, node, outline, overview, prepareStatus, relations, review, search, symbolAt, tests, trace, unresolved } from './queries.ts'
import type { StatusSnapshot } from './queries.ts'
import { walkImpact, walkTrace } from './traverse.ts'
import { mapping } from './mapping.ts'

/** Bounds the dispatcher needs; the store's full config is structurally compatible. */
export interface StoreQueryConfig {
  readonly maxTraversalNodes: number
  readonly maxStalenessChecks: number
}

/** Configuration a query worker needs to open its own connection pool. */
export interface StoreWorkerConfig extends StoreQueryConfig {
  readonly maxOpenDatabases: number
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
export async function runStoreQuery<R extends StructgraphRequest>(
  pool: GraphPool,
  config: StoreQueryConfig,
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
        return await changedAsync(db, request, (origin, depth, budget) =>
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
      case 'mapping':
        return mapping(db, request) as StructgraphResultFor<R>
      /* v8 ignore next -- exhaustive over the seam's closed operation union; unreachable. */
      default:
        return assertNever(request, 'structgraph-sqlite request')
    }
  } finally {
    // Every non-status operation above is synchronous apart from changed's bounded stat phase, so
    // the connection goes back the moment the answer exists. That is what fixes the Windows EPERM:
    // the writer may only replace the file when nobody has it open.
    releaseConnection(pool, request.projectRoot, db)
  }
}

/** Read status's SQLite-derived snapshot and close its connection before any await. */
function readStatusSnapshot(pool: GraphPool, config: StoreQueryConfig, projectRoot: string): StatusSnapshot {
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
