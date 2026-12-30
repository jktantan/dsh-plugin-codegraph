/**
 * Shared context for schema-v5 workspace graph reads: the root table, root provenance stamps and
 * the typed scope carried by every workspace result. Classic v4 queries never call this module.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/workspace
 */

import { CodegraphError, rootId as rootIdOf, rootLabels } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope, CodegraphScopeInfo, WorkspaceRootCoverage } from '@jktantan/dsh-plugin-codegraph-service'
import type { DatabaseSync } from 'node:sqlite'
import type { RootStamp } from './rows.ts'

/** One graph_roots row as workspace queries need it. */
export interface WorkspaceRootRecord {
  readonly rootId: string
  readonly path: string
  readonly label: string
  readonly position: number
  readonly available: boolean
  readonly unavailableReason?: 'missing' | 'unreadable'
  readonly filesIndexed: number
  readonly symbolsIndexed: number
}

/** Root lookup and scope projection for one open v5 database. */
export interface WorkspaceContext {
  readonly scopeInfo: CodegraphScopeInfo
  /** True when the connection is the read-only legacy v4 adapter projection. */
  readonly legacy: boolean
  readonly roots: readonly WorkspaceRootRecord[]
  readonly byId: ReadonlyMap<string, WorkspaceRootRecord>
  /** Resolve an optional rootId/unique-label selector; undefined means every root. */
  resolve(selector: string | undefined): string | undefined
  /** Require a root for a root-relative path/pattern parameter. */
  requireRoot(selector: string | undefined, parameter: string): string
  /** Root provenance stamp for a root id, or undefined (for example a global SQL node with NULL root). */
  stamp(rootId: string | null | undefined): RootStamp | undefined
}

const cache = new WeakMap<DatabaseSync, Map<string, WorkspaceContext>>()

function readRoots(db: DatabaseSync): WorkspaceRootRecord[] {
  const rows = db.prepare('SELECT root_id, path, label, position, available, unavailable_reason, file_count, symbol_count FROM graph_roots ORDER BY position, root_id').all() as Array<Record<string, unknown>>
  if (rows.length === 0) {
    throw new CodegraphError('a workspace graph records no roots', 'CODEGRAPH_MALFORMED_INDEX')
  }
  return rows.map((row) => {
    const rootId = row['root_id']
    const path = row['path']
    const label = row['label']
    if (typeof rootId !== 'string' || typeof path !== 'string' || typeof label !== 'string') {
      throw new CodegraphError('a workspace graph has a malformed root row', 'CODEGRAPH_MALFORMED_INDEX')
    }
    const reason = row['unavailable_reason']
    return {
      rootId,
      path,
      label,
      position: Number(row['position'] ?? 0),
      available: row['available'] === 1,
      ...reason === 'missing' || reason === 'unreadable' ? { unavailableReason: reason } : {},
      filesIndexed: Number(row['file_count'] ?? 0),
      symbolsIndexed: Number(row['symbol_count'] ?? 0),
    }
  })
}

/** Read (and cache per connection) the root table and build the unified scope report. */
export function readWorkspaceContext(db: DatabaseSync, scope?: CodegraphScope): WorkspaceContext {
  const perDatabase = cache.get(db) ?? new Map<string, WorkspaceContext>()
  cache.set(db, perDatabase)
  // The scope already names the graph the connection was validated for, so a cache probe must not
  // re-read workspace_meta on every query; only a miss without a scope has to discover the id.
  let graphId = scope?.graphId
  if (graphId === undefined) {
    const metaRow = db.prepare("SELECT value FROM workspace_meta WHERE key = 'graph_id'").get() as { value?: unknown } | undefined
    graphId = typeof metaRow?.value === 'string' ? metaRow.value : undefined
  }
  if (graphId === undefined) {
    throw new CodegraphError('the code graph records no graph identity', 'CODEGRAPH_MALFORMED_INDEX')
  }
  const cached = perDatabase.get(graphId)
  if (cached !== undefined) return cached
  const legacyRow = db.prepare("SELECT value FROM workspace_meta WHERE key = 'legacy'").get() as { value?: unknown } | undefined
  const legacy = legacyRow?.value === '1'
  const roots = readRoots(db)
  const byId = new Map(roots.map(root => [root.rootId, root] as const))
  const coverage: WorkspaceRootCoverage[] = roots.map(root => ({
    rootId: root.rootId,
    label: root.label,
    path: root.path,
    coverage: root.available ? 'indexed' : 'unavailable',
    ...root.available ? {} : { unavailableReason: root.unavailableReason ?? 'missing' },
    filesIndexed: root.filesIndexed,
  }))
  const scopeInfo: CodegraphScopeInfo = {
    kind: 'graph',
    graphId,
    legacy,
    roots: coverage,
    partial: roots.some(root => !root.available),
  }
  const resolve = (selector: string | undefined): string | undefined => {
    if (selector === undefined) return undefined
    if (byId.has(selector)) return selector
    const byLabel = roots.filter(root => root.label === selector)
    if (byLabel.length === 1) return byLabel[0]!.rootId
    if (byLabel.length > 1) {
      throw new CodegraphError(`root label "${selector}" is ambiguous; use a rootId`, 'CODEGRAPH_ROOT_AMBIGUOUS')
    }
    throw new CodegraphError(`unknown workspace root "${selector}"`, 'CODEGRAPH_ROOT_REQUIRED')
  }
  const context: WorkspaceContext = {
    scopeInfo,
    legacy,
    roots,
    byId,
    resolve,
    requireRoot(selector, parameter) {
      const rootId = selector === undefined && roots.length === 1 ? roots[0]!.rootId : resolve(selector)
      if (rootId !== undefined) return rootId
      throw new CodegraphError(
        `${parameter} is relative to a workspace root; pass a rootId or root label in the "root" parameter`,
        'CODEGRAPH_ROOT_REQUIRED',
      )
    },
    stamp(rootId) {
      if (rootId === null || rootId === undefined) return undefined
      const root = byId.get(rootId)
      return root === undefined ? undefined : { rootId: root.rootId, rootLabel: root.label }
    },
  }
  perDatabase.set(graphId, context)
  return context
}

/** The scope report for a scope whose unified graph has not been built yet. */
export function unindexedWorkspaceScope(scope: CodegraphScope, legacyAvailable = false): CodegraphScopeInfo {
  const ids = scope.roots.map(path => rootIdOf(path))
  const labels = rootLabels(scope.roots.map((path, index) => ({ rootId: ids[index]!, path })))
  return {
    kind: 'graph',
    graphId: scope.graphId,
    legacy: false,
    ...legacyAvailable ? { legacyAvailable: true } : {},
    roots: scope.roots.map((path, index) => ({
      rootId: ids[index]!,
      label: labels.get(ids[index]!) ?? path,
      path,
      coverage: 'unindexed' as const,
    })),
    partial: false,
  }
}

/** Attach the scope report to a query result. */
export function withWorkspaceScope<T extends object>(workspace: WorkspaceContext, result: T): T & { scope: CodegraphScopeInfo } {
  return { ...result, scope: workspace.scopeInfo }
}