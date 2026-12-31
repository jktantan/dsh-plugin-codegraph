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
  try {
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
  } catch (error) {
    if (error instanceof CodegraphError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new CodegraphError(`the code graph at "${path}" is malformed: ${detail}`, 'CODEGRAPH_MALFORMED_INDEX', { cause: error })
  }
}

/**
 * Open a schema-v5 unified graph read-only and prove it matches the requested scope.
 * @internal The optional `validate` flag is for {@link GraphPool}'s identity-keyed cache only.
 */
export function openUnifiedGraph(scope: CodegraphScope, path = workspaceDatabasePath(scope), validate = true): DatabaseSync {
  let db: DatabaseSync
  try {
    db = new DatabaseSync(path, { readOnly: true })
  } catch (cause) {
    throw new CodegraphError(`cannot open the code graph at "${path}"`, 'CODEGRAPH_UNAVAILABLE', { cause })
  }
  try {
    if (validate) assertUnifiedDatabase(db, path, scope)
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

/** Device, inode and stat generation identifying one on-disk file version. */
export interface FileIdentity {
  readonly dev: number
  readonly ino: number
  readonly mtimeMs: number
  readonly size: number
}

const UNKNOWN_IDENTITY: FileIdentity = { dev: -1, ino: -1, mtimeMs: -1, size: -1 }

function identify(path: string): FileIdentity | undefined {
  try {
    const stats = statSync(path)
    return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, size: stats.size }
  } catch {
    return undefined
  }
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size
}

/** A checked-out connection; release returns it to the pool instead of closing it. */
export interface PoolLease {
  readonly db: DatabaseSync
  release(): void
}

/** Counters exposing whether schema validation was served from the identity cache. */
export interface SchemaValidationStats {
  readonly hits: number
  readonly misses: number
}

type EntryKind = 'unified' | 'legacy'

interface PoolEntry {
  readonly key: string
  readonly path: string
  readonly scopeKey: string
  readonly kind: EntryKind
  readonly gateKey: string
  readonly db: DatabaseSync
  identity: FileIdentity
  leases: number
  retired: boolean
  closed: boolean
  readonly drained: Array<() => void>
}

function scopeFingerprint(scope: CodegraphScope): string {
  return `${scope.graphId}|${scope.roots.map(root => `${workspaceRootId(root)}:${root}`).join('|')}`
}

/**
 * Bounded least-recently-used pool of read-only graph connections, keyed by database path and
 * scope. Leased connections are reused by later queries and are never closed while still in use:
 * identity invalidation, write-drain and explicit forget retire an entry, closing it eagerly when
 * idle and as soon as its last lease returns otherwise. Schema validation is cached by the full
 * file identity (dev/ino/mtime/size), so only a new file generation is re-validated.
 */
export class GraphPool {
  private readonly open = new Map<string, PoolEntry>()
  private readonly active = new Set<PoolEntry>()
  private readonly validation = new Map<string, FileIdentity>()
  private disposed = false
  private lastAcquired: PoolEntry | undefined
  private openIdentity: FileIdentity | undefined
  private schemaHits = 0
  private schemaMisses = 0

  constructor(private readonly capacity: number) {}

  /** Number of schema validations skipped/served by the identity cache (diagnostics and tests). */
  get schemaValidationStats(): SchemaValidationStats {
    return { hits: this.schemaHits, misses: this.schemaMisses }
  }

  /** Graph ids that currently hold at least one pooled connection (worker drain inventory). */
  openGraphKeys(): string[] {
    return [...new Set([...this.active].filter(entry => !entry.closed).map(entry => entry.gateKey))].sort()
  }

  /** Connection for a root string (legacy helper) or a normalized scope. Raw handles are not leased. */
  acquire(target: string | CodegraphScope): DatabaseSync {
    const scope = typeof target === 'string' ? legacyScopeForRoot(target) : target
    const requestTarget = queryTarget({ scope })
    if (!this.open.has(requestTarget.key)) {
      const unifiedKey = workspaceDatabasePath(scope)
      const legacyKey = scope.roots.length === 1 && scope.roots[0] !== undefined ? databasePath(scope.roots[0]) : undefined
      const unifiedPresence = statPresence(unifiedKey)
      if (this.open.has(unifiedKey) && unifiedPresence !== 'missing') {
        return this.acquireAt(unifiedKey, unifiedKey, scope, requestTarget.gateKey, 'unified', validate => openUnifiedGraph(scope, unifiedKey, validate))
      }
      // An atomic replacement removes the old file briefly before renaming the new one into place;
      // keep serving a cached legacy connection while its path is absent (or unstatable) and no
      // unified graph has appeared. `acquireAt` reopens once the path resolves to a new inode.
      if (legacyKey !== undefined && this.open.has(legacyKey) && unifiedPresence !== 'present') {
        return this.acquireAt(legacyKey, legacyKey, scope, requestTarget.gateKey, 'legacy', () => openLegacyV4Graph(scope, legacyKey))
      }
    }
    return this.acquireForTarget(requestTarget, scope)
  }

  /** Acquire the connection for a target already resolved by {@link queryTarget}. */
  acquireTarget(target: QueryTarget): DatabaseSync {
    return this.acquireForTarget(target, target.scope)
  }

  /** Acquire a unified graph connection for a scope (name kept for existing callers). */
  acquireWorkspace(scope: CodegraphScope): DatabaseSync {
    return this.acquire(scope)
  }

  /** Acquire a leased connection for a root or scope; the caller must call release exactly once. */
  acquireLease(target: string | CodegraphScope): PoolLease {
    const db = this.acquire(target)
    return this.leaseLast(db)
  }

  /** Acquire a leased connection for a resolved target (the store dispatcher's hot path). */
  acquireLeaseTarget(target: QueryTarget): PoolLease {
    // Call through the virtual method so tracing subclasses (benchmark structural guard) see the
    // same connection the dispatcher prepares statements on; the pool still tracks its real handle.
    const db = this.acquireTarget(target)
    return this.leaseLast(db)
  }

  private leaseLast(db: DatabaseSync): PoolLease {
    const entry = this.lastAcquired
    /* v8 ignore next -- acquireTarget always records the entry it just returned */
    if (entry === undefined) throw new CodegraphError('the code-graph store did not return a connection', 'CODEGRAPH_UNAVAILABLE')
    entry.leases += 1
    let released = false
    return {
      db,
      release: () => {
        if (released) return
        released = true
        this.releaseEntry(entry)
      },
    }
  }

  private acquireForTarget(target: QueryTarget, scope: CodegraphScope): DatabaseSync {
    if (target.legacy) {
      return this.acquireAt(target.key, target.path, scope, target.gateKey, 'legacy', () => openLegacyV4Graph(scope, target.path))
    }
    return this.acquireAt(target.key, target.path, scope, target.gateKey, 'unified', validate => openUnifiedGraph(scope, target.path, validate))
  }

  private acquireAt(
    key: string,
    path: string,
    scope: CodegraphScope,
    gateKey: string,
    kind: EntryKind,
    open: (validate: boolean) => DatabaseSync,
  ): DatabaseSync {
    if (this.disposed) {
      throw new CodegraphError('the code-graph store is disposed', 'CODEGRAPH_DISPOSED')
    }
    const scopeKey = scopeFingerprint(scope)
    const cached = this.open.get(key)
    if (cached !== undefined) {
      if (cached.scopeKey === scopeKey && cached.kind === kind) {
        const current = identify(path)
        if (current === undefined || sameIdentity(current, cached.identity)) {
          this.open.delete(key)
          this.open.set(key, cached)
          this.lastAcquired = cached
          return cached.db
        }
      }
      // Identity/scope mismatch: retire without touching an in-use handle.
      this.open.delete(key)
      this.retire(cached)
    }
    const db = this.openWithSchemaCache(scope, path, kind, open)
    const identity = this.openIdentity ?? UNKNOWN_IDENTITY
    this.openIdentity = undefined
    const entry: PoolEntry = {
      key, path, scopeKey, kind, gateKey, db, identity, leases: 0, retired: false, closed: false, drained: [],
    }
    this.active.add(entry)
    this.open.set(key, entry)
    this.lastAcquired = entry
    this.evictOverflow()
    return db
  }

  /** Open a connection, skipping format validation only for an already-validated file identity. */
  private openWithSchemaCache(
    scope: CodegraphScope,
    path: string,
    kind: EntryKind,
    open: (validate: boolean) => DatabaseSync,
  ): DatabaseSync {
    if (kind !== 'unified') {
      const db = open(true)
      this.openIdentity = identify(path) ?? UNKNOWN_IDENTITY
      return db
    }
    const cacheKey = `${path}\0${scopeFingerprint(scope)}`
    const cached = this.validation.get(cacheKey)
    // Probe before opening. The identity recorded with the returned handle is always the
    // pre-open generation, never a later stat: if the file was swapped around the open we may
    // refresh once too often, but can never bind a new identity to an older pooled handle.
    const before = identify(path)
    const skip = cached !== undefined && before !== undefined && sameIdentity(before, cached)
    let db: DatabaseSync
    // Count every path that actually runs format validation, including one that rejects a
    // replaced/corrupt database; a rejected generation is never stored in the cache.
    if (!skip) this.schemaMisses += 1
    db = open(!skip)
    const after = identify(path)
    const stable = before !== undefined && after !== undefined && sameIdentity(before, after)
    if (!skip) {
      // Fresh open validated by open(true); cache only a generation proven stable around the open.
      if (stable) this.validation.set(cacheKey, before)
      this.openIdentity = stable ? before : UNKNOWN_IDENTITY
      return db
    }
    if (stable) {
      this.schemaHits += 1
      this.openIdentity = before
      return db
    }
    // The file changed between the cache probe and the open: validate the opened handle and do
    // not advance the cached identity. The next acquire sees the changed generation and reopens.
    this.schemaMisses += 1
    try {
      assertUnifiedDatabase(db, path, scope)
    } catch (error) {
      try { db.close() } catch { /* already closed */ }
      throw error
    }
    this.openIdentity = before ?? UNKNOWN_IDENTITY
    return db
  }

  private releaseEntry(entry: PoolEntry): void {
    entry.leases -= 1
    if (entry.leases > 0) return
    if (entry.retired) {
      this.closeEntry(entry)
      return
    }
    this.evictOverflow()
  }

  private retire(entry: PoolEntry): void {
    if (entry.retired) return
    entry.retired = true
    if (entry.leases === 0) this.closeEntry(entry)
  }

  private closeEntry(entry: PoolEntry): void {
    if (entry.closed) return
    entry.closed = true
    try {
      entry.db.close()
    } catch {
      // already closed by an explicit caller
    }
    this.active.delete(entry)
    for (const resolve of entry.drained.splice(0)) resolve()
  }

  /**
   * Retire every pooled connection for a graph and wait until in-use leases have returned, so a
   * writer holding the same rootGate write lock can replace the database file with no open handle.
   */
  async drainGraph(gateKey: string): Promise<void> {
    const waits: Promise<void>[] = []
    for (const entry of [...this.active]) {
      if (entry.gateKey !== gateKey || entry.closed) continue
      if (!entry.retired) {
        if (this.open.get(entry.key) === entry) this.open.delete(entry.key)
        entry.retired = true
      }
      if (entry.leases === 0) {
        this.closeEntry(entry)
      } else {
        waits.push(new Promise<void>(resolve => entry.drained.push(resolve)))
      }
    }
    await Promise.all(waits)
  }

  /**
   * Drop the cached connection for a path, root, or scope. Explicit forget is a forced close for
   * idle handles (existing direct callers); leased handles retire and close when their lease ends.
   */
  forget(target: string | CodegraphScope): void {
    let key = typeof target === 'string' ? target : queryTarget({ scope: target }).key
    if (!this.open.has(key) && typeof target === 'string') {
      const scope = legacyScopeForRoot(target)
      key = queryTarget({ scope }).key
    }
    const entry = this.open.get(key)
    if (entry === undefined) return
    this.open.delete(key)
    entry.retired = true
    if (entry.leases === 0) this.closeEntry(entry)
  }

  /** Retire every open connection; idle handles close now, leased handles close on release. */
  close(): void {
    this.disposed = true
    for (const entry of this.active) {
      entry.retired = true
      if (this.open.get(entry.key) === entry) this.open.delete(entry.key)
      if (entry.leases === 0) this.closeEntry(entry)
    }
  }

  /** Close least-recently-used idle connections until the pool fits its capacity. */
  private evictOverflow(): void {
    for (const [key, entry] of this.open) {
      if (this.open.size <= this.capacity) return
      if (entry.leases > 0) continue
      this.open.delete(key)
      this.retire(entry)
    }
  }
}
