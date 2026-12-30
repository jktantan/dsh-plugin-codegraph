/**
 * Connection ownership for the on-disk knowledge graph: the unified workspace/single-root
 * schema-v5 database path, the read-only legacy v4 adapter path, format validation and the
 * bounded pool. Every database opens READ-ONLY; this store never writes or repairs an index.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/database
 */

import { DatabaseSync } from 'node:sqlite'
import { statSync } from 'node:fs'
import { DATABASE_RELATIVE_PATH, CodegraphError, graphPaths, rootId as workspaceRootId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope, CodegraphRequest } from '@jktantan/dsh-plugin-codegraph-service'
import { legacyScopeForRoot, openLegacyV4Graph } from './legacy-v4.ts'

/** The current-layout database path. A real workspace may use the legacy layout instead. */
export { DATABASE_RELATIVE_PATH }

/** The single unified on-disk format version this store writes and reads. */
export const SUPPORTED_FORMAT_VERSION = 5

/** @deprecated Compatibility alias for {@link SUPPORTED_FORMAT_VERSION}. */
export const SUPPORTED_WORKSPACE_FORMAT_VERSION = 5

/** Absolute path of a legacy project root's graph database (read-only adapter only). */
export function databasePath(projectRoot: string): string {
  return graphPaths(projectRoot).database
}

/** The database path a unified scope addresses: the shared DSH store, never a source root. */
export function workspaceDatabasePath(scope: CodegraphScope): string {
  return workspaceGraphPaths(scope.storeDir, scope.graphId).database
}

/** Which database and lock a normalized request addresses. */
export interface QueryTarget {
  /** Cache key: the database path itself. */
  readonly key: string
  readonly gateKey: string
  readonly path: string
  readonly scope: CodegraphScope
  /** True when only a legacy v4 database exists for this one-root scope. */
  readonly legacy: boolean
  /** True when any root still carries a legacy v4 database (hint only; never read for multi-root). */
  readonly legacyAvailable: boolean
}

/** Resolve a normalized request's database path without touching the database. */
export function queryTarget(request: Pick<CodegraphRequest, 'projectRoot' | 'scope'>): QueryTarget {
  const scope: CodegraphScope | undefined = request.scope
    ?? (request.projectRoot === undefined ? undefined : legacyScopeForRoot(request.projectRoot))
  if (scope === undefined) {
    throw new CodegraphError('a query requires projectRoot or roots', 'CODEGRAPH_ROOT_REQUIRED')
  }
  const unifiedPath = workspaceDatabasePath(scope)
  const legacyPaths = scope.roots.map(root => databasePath(root))
  const legacyAvailable = legacyPaths.some(path => databaseExists(path))
  if (databaseExists(unifiedPath)) {
    return { key: unifiedPath, gateKey: scope.graphId, path: unifiedPath, scope, legacy: false, legacyAvailable }
  }
  const legacyPath = scope.roots.length === 1 ? legacyPaths[0] : undefined
  if (legacyPath !== undefined && databaseExists(legacyPath)) {
    return { key: legacyPath, gateKey: scope.graphId, path: legacyPath, scope, legacy: true, legacyAvailable: true }
  }
  return { key: unifiedPath, gateKey: scope.graphId, path: unifiedPath, scope, legacy: false, legacyAvailable }
}

/** The gate key for a normalized request: always the graph id. */
export function gateKeyForRequest(request: Pick<CodegraphRequest, 'projectRoot' | 'scope'>): string {
  return queryTarget(request).gateKey
}

/** The required tables and metadata of a schema-v5 unified graph. */
const UNIFIED_TABLES = [
  'schema_versions', 'workspace_meta', 'graph_roots', 'nodes', 'edges', 'files', 'nodes_fts',
  'nodes_trigram', 'unresolved_refs', 'test_nodes', 'test_files', 'file_issues', 'data_gaps',
  'sg_graph_stats', 'sg_root_stats', 'config_sources', 'config_definitions', 'config_references', 'config_gaps',
] as const

/** Verify a unified schema-v5 graph's version, schema shape, metadata and root set. */
function assertUnifiedDatabase(db: DatabaseSync, path: string, scope: CodegraphScope): void {
  const version = Number((db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined)?.['user_version'])
  if (version !== SUPPORTED_FORMAT_VERSION) {
    throw new CodegraphError(
      `the code graph at "${path}" is format version ${Number.isFinite(version) ? version : 'unknown'}; this store reads unified version ${SUPPORTED_FORMAT_VERSION}`,
      'CODEGRAPH_UNSUPPORTED_FORMAT',
    )
  }
  const tables = new Set((db.prepare("SELECT name FROM main.sqlite_master WHERE type IN ('table','view')").all() as Array<Record<string, unknown>>).map(row => String(row['name'])))
  for (const table of UNIFIED_TABLES) {
    if (!tables.has(table)) {
      throw new CodegraphError(`the code graph at "${path}" is missing its "${table}" table`, 'CODEGRAPH_MALFORMED_INDEX')
    }
  }
  const meta = new Map((db.prepare('SELECT key, value FROM workspace_meta').all() as Array<Record<string, unknown>>).map(row => [String(row['key']), String(row['value'])]))
  if (meta.get('schema_version') !== '5' || meta.get('format') !== 'codegraph-workspace-v1' || meta.get('legacy') !== undefined) {
    throw new CodegraphError(`the code graph at "${path}" has malformed workspace metadata`, 'CODEGRAPH_MALFORMED_INDEX')
  }
  if (meta.get('graph_id') !== scope.graphId) {
    throw new CodegraphError(`the code graph at "${path}" belongs to a different graph`, 'CODEGRAPH_MALFORMED_INDEX')
  }
  const roots = db.prepare('SELECT root_id FROM graph_roots').all() as Array<Record<string, unknown>>
  if (roots.length === 0) {
    throw new CodegraphError(`the code graph at "${path}" records no roots`, 'CODEGRAPH_MALFORMED_INDEX')
  }
  const recorded = roots.map(row => String(row['root_id'])).sort()
  const expected = scope.roots.map(root => workspaceRootId(root)).sort()
  if (recorded.length !== expected.length || recorded.some((id, index) => id !== expected[index])) {
    throw new CodegraphError(`the code graph at "${path}" does not match the requested root set`, 'CODEGRAPH_MALFORMED_INDEX')
  }
}

/** Open a schema-v5 unified graph read-only and prove it matches the requested scope. */
export function openUnifiedGraph(scope: CodegraphScope, path = workspaceDatabasePath(scope)): DatabaseSync {
  let db: DatabaseSync
  try {
    db = new DatabaseSync(path, { readOnly: true })
  } catch (cause) {
    throw new CodegraphError(`cannot open the code graph at "${path}"`, 'CODEGRAPH_UNAVAILABLE', { cause })
  }
  try {
    assertUnifiedDatabase(db, path, scope)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/** Backwards-compatible name for the unified open. */
export const openWorkspaceGraph = openUnifiedGraph

/** Whether the target database file currently exists. */
export function databaseExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/** Distinguish a truly absent file from a transient stat failure we must not read as absence. */
function statPresence(path: string): 'present' | 'missing' | 'unknown' {
  try {
    statSync(path)
    return 'present'
  } catch (error) {
    const code = (error as { code?: unknown }).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown'
  }
}

/** Open a legacy single-root schema-v4 graph through the read-only adapter. */
export function openGraph(projectRoot: string): DatabaseSync {
  return openLegacyV4Graph(legacyScopeForRoot(projectRoot))
}

/** A pooled connection alongside the on-disk identity it was opened against. */
interface PooledConnection {
  readonly db: DatabaseSync
  readonly identity: FileIdentity
}

/** Device and inode identifying one on-disk file. */
interface FileIdentity {
  readonly dev: number
  readonly ino: number
}

function identify(path: string): FileIdentity | undefined {
  try {
    const stats = statSync(path)
    return { dev: stats.dev, ino: stats.ino }
  } catch {
    return undefined
  }
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/**
 * Bounded least-recently-used pool of read-only graph connections, keyed by database path.
 * A connection is reopened when the file at its path has been replaced (device/inode changed).
 */
export class GraphPool {
  private readonly open = new Map<string, PooledConnection>()
  private disposed = false

  constructor(private readonly capacity: number) {}

  /** Connection for a root string (legacy test helper) or a normalized scope. */
  acquire(target: string | CodegraphScope): DatabaseSync {
    const scope = typeof target === 'string' ? legacyScopeForRoot(target) : target
    const requestTarget = queryTarget({ scope })
    if (!this.open.has(requestTarget.key)) {
      const unifiedKey = workspaceDatabasePath(scope)
      const legacyKey = scope.roots.length === 1 && scope.roots[0] !== undefined ? databasePath(scope.roots[0]) : undefined
      const unifiedPresence = statPresence(unifiedKey)
      if (this.open.has(unifiedKey) && unifiedPresence !== 'missing') {
        return this.acquireAt(unifiedKey, unifiedKey, () => openUnifiedGraph(scope, unifiedKey))
      }
      // An atomic replacement removes the old file briefly before renaming the new one into place;
      // keep serving a cached legacy connection while its path is absent (or unstatable) and no
      // unified graph has appeared. `acquireAt` reopens once the path resolves to a new inode.
      if (legacyKey !== undefined && this.open.has(legacyKey) && unifiedPresence !== 'present') {
        return this.acquireAt(legacyKey, legacyKey, () => openLegacyV4Graph(scope, legacyKey))
      }
    }
    const open = requestTarget.legacy
      ? () => openLegacyV4Graph(scope, requestTarget.path)
      : () => openUnifiedGraph(scope, requestTarget.path)
    return this.acquireAt(requestTarget.key, requestTarget.path, open)
  }

  /**
   * Acquire the connection for a target already resolved by {@link queryTarget}, avoiding a second
   * round of filesystem presence probes on every query.
   */
  acquireTarget(target: QueryTarget): DatabaseSync {
    const open = target.legacy
      ? () => openLegacyV4Graph(target.scope, target.path)
      : () => openUnifiedGraph(target.scope, target.path)
    return this.acquireAt(target.key, target.path, open)
  }

  /** Acquire a unified graph connection for a scope (name kept for existing callers). */
  acquireWorkspace(scope: CodegraphScope): DatabaseSync {
    return this.acquire(scope)
  }

  private acquireAt(key: string, path: string, open: () => DatabaseSync): DatabaseSync {
    if (this.disposed) {
      throw new CodegraphError('the code-graph store is disposed', 'CODEGRAPH_DISPOSED')
    }
    const cached = this.open.get(key)
    if (cached !== undefined) {
      const current = identify(path)
      if (current === undefined || sameIdentity(current, cached.identity)) {
        this.open.delete(key)
        this.open.set(key, cached)
        return cached.db
      }
      cached.db.close()
      this.open.delete(key)
    }
    const db = open()
    const identity = identify(path)
    /* v8 ignore next */
    this.open.set(key, { db, identity: identity ?? { dev: -1, ino: -1 } })
    this.evictOverflow()
    return db
  }

  /** Drop the cached connection for a path, root, or scope, so a rebuild may replace its file. */
  forget(target: string | CodegraphScope): void {
    let key = typeof target === 'string' ? target : queryTarget({ scope: target }).key
    if (!this.open.has(key) && typeof target === 'string') {
      const scope = legacyScopeForRoot(target)
      key = queryTarget({ scope }).key
    }
    const entry = this.open.get(key)
    if (entry === undefined) return
    try {
      entry.db.close()
    } catch {
      // already closed by the caller
    }
    this.open.delete(key)
  }

  /** Close every open connection; further acquire calls fail as CODEGRAPH_DISPOSED. */
  close(): void {
    this.disposed = true
    for (const { db } of this.open.values()) db.close()
    this.open.clear()
  }

  /** Close least-recently-used connections until the pool fits its capacity. */
  private evictOverflow(): void {
    while (this.open.size > this.capacity) {
      for (const [key, entry] of this.open) {
        entry.db.close()
        this.open.delete(key)
        break
      }
    }
  }
}
