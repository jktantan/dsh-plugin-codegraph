/**
 * The store's request dispatcher, shared by the in-process store and its query worker for unified
 * schema-v5 graphs and the read-only legacy v4 adapter.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/run
 */

import { assertNever, CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type {
  CodegraphRequest,
  CodegraphResultFor,
} from '@jktantan/dsh-plugin-codegraph-service'
import { databaseExists, queryTarget } from './database.ts'
import type { GraphPool, QueryTarget } from './database.ts'
import { changedAsync, explain, files, finishStatus, impact, node, outline, overview, prepareStatus, relations, review, search, symbolAt, tests, trace, unindexedWorkspaceStatus, unresolved, workspaceFor } from './queries.ts'
import type { StatusSnapshot } from './queries.ts'
import { throwIfQueryCancelled, walkImpact, walkTrace } from './traverse.ts'
import type { QueryControl } from './traverse.ts'
import { mapping } from './mapping.ts'
import { queryConfig } from './config.ts'

/** Bounds the dispatcher needs; the store's full config is structurally compatible. */
export interface StoreQueryConfig {
  readonly maxTraversalNodes: number
  readonly maxStalenessChecks: number
}

/** Configuration a query worker needs to open its own connection pool. */
export interface StoreWorkerConfig extends StoreQueryConfig {
  readonly maxOpenDatabases: number
}

/** Operations served by this dispatcher; anything else reaches the exhaustiveness guard. */
const KNOWN_OPERATIONS: ReadonlySet<string> = new Set([
  'status', 'search', 'node', 'callers', 'callees', 'impact', 'changed', 'review', 'tests',
  'explain', 'trace', 'outline', 'symbol_at', 'unresolved', 'files', 'overview', 'mapping', 'config',
])

/**
 * Answer one request from a pooled connection leased for its target. The lease returns the
 * connection to the pool on every exit (including workspaceFor/context failures and cancellation);
 * a writer replaces the file only after the pool's drain barrier has waited for active leases.
 * `status` reads its SQLite snapshot synchronously, returns the lease, then runs the freshness
 * stat phase async with cancellation checks between bounded batches.
 * @param pool - the store's connection pool.
 * @param config - the resolved plugin configuration.
 * @param request - the normalized seam request.
 * @param control - cancellation/deadline signal for async phases and traversal loops.
 * @returns the result member matching `request.operation`.
 */
export async function runStoreQuery<R extends CodegraphRequest>(
  pool: GraphPool,
  config: StoreQueryConfig,
  request: R,
  control?: QueryControl,
): Promise<CodegraphResultFor<R>> {
  throwIfQueryCancelled(control)
  if (!KNOWN_OPERATIONS.has(request.operation)) return assertNever(request as never, 'codegraph-sqlite request')
  const target = queryTarget(request)
  if (!databaseExists(target.path)) {
    if (request.operation === 'status') {
      return unindexedWorkspaceStatus(target.scope, target.legacyAvailable) as CodegraphResultFor<R>
    }
    throw new CodegraphError(`the code graph "${target.scope.graphId}" has not been indexed`, 'CODEGRAPH_UNAVAILABLE')
  }
  const projectRoot = target.scope.roots[0] ?? target.key
  if (request.operation === 'status') {
    const snapshot = readStatusSnapshot(pool, config, target, control)
    throwIfQueryCancelled(control)
    return await finishStatus(projectRoot, snapshot, control) as CodegraphResultFor<R>
  }
  const lease = pool.acquireLeaseTarget(target)
  try {
    throwIfQueryCancelled(control)
    // Acquiring the workspace context can fail on a malformed/mismatched database; keep it inside
    // the try so that every exit returns the lease rather than leaking a checked-out connection.
    const context = workspaceFor(lease.db, request)
    const db = lease.db
    const walk = (origin: Parameters<typeof walkImpact>[1], depth: number, budget?: number) =>
      walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes, control)
    switch (request.operation) {
      case 'search':
        return search(db, request, control) as CodegraphResultFor<R>
      case 'node':
        return node(db, request, control) as CodegraphResultFor<R>
      case 'callers':
      case 'callees':
        return relations(db, request, control) as CodegraphResultFor<R>
      case 'impact':
        return impact(db, request, walk, control) as CodegraphResultFor<R>
      case 'changed':
        return await changedAsync(db, request, walk, context, control) as CodegraphResultFor<R>
      case 'review':
        return review(db, request, walk, context, control) as CodegraphResultFor<R>
      case 'tests':
        return tests(db, request, walk, control) as CodegraphResultFor<R>
      case 'explain':
        return explain(db, request, walk, control) as CodegraphResultFor<R>
      case 'trace':
        return trace(db, request, (from, to, maxDepth, maxPaths) =>
          walkTrace(db, from, to, maxDepth, maxPaths, config.maxTraversalNodes, control), control) as CodegraphResultFor<R>
      case 'outline':
        return outline(db, request, control) as CodegraphResultFor<R>
      case 'symbol_at':
        return symbolAt(db, request, control) as CodegraphResultFor<R>
      case 'unresolved':
        return unresolved(db, request, control) as CodegraphResultFor<R>
      case 'files':
        return files(db, request, control) as CodegraphResultFor<R>
      case 'overview':
        return overview(db, request, control) as CodegraphResultFor<R>
      case 'mapping': {
        throwIfQueryCancelled(control)
        const result = mapping(db, request)
        throwIfQueryCancelled(control)
        return result as CodegraphResultFor<R>
      }
      case 'config': {
        throwIfQueryCancelled(control)
        const result = queryConfig(db, request, context)
        throwIfQueryCancelled(control)
        return result as CodegraphResultFor<R>
      }
      /* v8 ignore next -- exhaustive over the seam's closed operation union; unreachable. */
      default:
        return assertNever(request, 'codegraph-sqlite request')
    }
  } finally {
    lease.release()
  }
}

/** Read status's SQLite-derived snapshot and return its lease before any await. */
function readStatusSnapshot(pool: GraphPool, config: StoreQueryConfig, target: QueryTarget, control?: QueryControl): StatusSnapshot {
  const lease = pool.acquireLeaseTarget(target)
  try {
    throwIfQueryCancelled(control)
    return prepareStatus(lease.db, target.scope.roots[0] ?? '', config.maxStalenessChecks, target.scope)
  } finally {
    lease.release()
  }
}
