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
import { walkImpact, walkTrace } from './traverse.ts'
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
 * Answer one request from the pooled connection for its project root. `status` reads its SQLite
 * snapshot synchronously, releases the connection, then runs the freshness stat phase async so a
 * long stat sweep never holds the database open (Windows index rewrites need it closed).
 * @param pool - the store's connection pool.
 * @param config - the resolved plugin configuration.
 * @param request - the normalized seam request.
 * @returns the result member matching `request.operation`.
 */
export async function runStoreQuery<R extends CodegraphRequest>(
  pool: GraphPool,
  config: StoreQueryConfig,
  request: R,
): Promise<CodegraphResultFor<R>> {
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
    const snapshot = readStatusSnapshot(pool, config, target)
    return await finishStatus(projectRoot, snapshot) as CodegraphResultFor<R>
  }
  const db = pool.acquireTarget(target)
  const context = workspaceFor(db, request)
  try {
    switch (request.operation) {
      case 'search':
        return search(db, request) as CodegraphResultFor<R>
      case 'node':
        return node(db, request) as CodegraphResultFor<R>
      case 'callers':
      case 'callees':
        return relations(db, request) as CodegraphResultFor<R>
      case 'impact':
        return impact(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as CodegraphResultFor<R>
      case 'changed':
        return await changedAsync(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes), context) as CodegraphResultFor<R>
      case 'review':
        return review(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes), context) as CodegraphResultFor<R>
      case 'tests':
        return tests(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as CodegraphResultFor<R>
      case 'explain':
        return explain(db, request, (origin, depth, budget) =>
          walkImpact(db, origin, depth, budget ?? config.maxTraversalNodes)) as CodegraphResultFor<R>
      case 'trace':
        return trace(db, request, (from, to, maxDepth, maxPaths) =>
          walkTrace(db, from, to, maxDepth, maxPaths, config.maxTraversalNodes)) as CodegraphResultFor<R>
      case 'outline':
        return outline(db, request) as CodegraphResultFor<R>
      case 'symbol_at':
        return symbolAt(db, request) as CodegraphResultFor<R>
      case 'unresolved':
        return unresolved(db, request) as CodegraphResultFor<R>
      case 'files':
        return files(db, request) as CodegraphResultFor<R>
      case 'overview':
        return overview(db, request) as CodegraphResultFor<R>
      case 'mapping':
        return mapping(db, request) as CodegraphResultFor<R>
      case 'config':
        return queryConfig(db, request, context) as CodegraphResultFor<R>
      /* v8 ignore next -- exhaustive over the seam's closed operation union; unreachable. */
      default:
        return assertNever(request, 'codegraph-sqlite request')
    }
  } finally {
    // Every non-status operation above is synchronous apart from changed's bounded stat phase, so
    // the connection goes back the moment the answer exists. That is what fixes the Windows EPERM:
    // the writer may only replace the file when nobody has it open.
    releaseConnection(pool, target.key, db)
  }
}

/** Read status's SQLite-derived snapshot and close its connection before any await. */
function readStatusSnapshot(pool: GraphPool, config: StoreQueryConfig, target: QueryTarget): StatusSnapshot {
  const db = pool.acquireTarget(target)
  try {
    return prepareStatus(db, target.scope.roots[0] ?? '', config.maxStalenessChecks, target.scope)
  } finally {
    releaseConnection(pool, target.key, db)
  }
}

/** Close one pooled connection and forget it, so a writer can replace the database file. */
function releaseConnection(pool: GraphPool, key: string, db: ReturnType<GraphPool['acquire']>): void {
  try {
    db.close()
  } catch {
    // already closed
  }
  pool.forget(key)
}
