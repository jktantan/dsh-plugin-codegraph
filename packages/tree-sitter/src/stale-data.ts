/**
 * Detection and cleanup of old graph storage for one workspace scope.
 *
 * Old data comes from two places: a source-root `.codegraph` / `.structgraph` directory left by
 * the legacy v4 format / external CLI, and a unified graph under the DSH store whose database or
 * sidecars are unusable (old schema, damaged file, or metadata describing a different root set).
 * Both cases were able to make a session's graph look fresh while every query failed to load it.
 * This module reports what is old so the runtime can force a rebuild even when status.json claims
 * freshness, then removes only those exact generated paths before the atomic writer builds anew.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/stale-data
 */
import { lstatSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  GRAPH_DIRECTORY,
  LEGACY_GRAPH_DIRECTORY,
  normalizeRootPath,
  rootId,
  workspaceGraphPaths,
} from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { removeGraphFiles } from './graph-io.ts'
import { isWorkspaceDatabaseV5 } from './schema-v5.ts'

/** What the synchronous probe found without modifying anything. */
export interface StaleWorkspaceData {
  /** Existing legacy graph directories under the scope's source roots (no symlinks followed). */
  readonly legacyDirectories: readonly string[]
  /** The unified database exists but is not a valid schema-v5 graph matching this scope. */
  readonly invalidUnifiedGraph: boolean
  /** Sidecars exist while the unified database is absent, so status claims a graph that cannot load. */
  readonly orphanSidecar: boolean
}

/** Whether any stale-data condition requires a forced rebuild and cleanup. */
export function hasStaleWorkspaceData(report: StaleWorkspaceData): boolean {
  return report.legacyDirectories.length > 0 || report.invalidUnifiedGraph || report.orphanSidecar
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function isRealDirectory(path: string): boolean {
  try {
    // lstat, not stat: a symlink named .codegraph is never followed or treated as owned storage.
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Read-only validation of the unified database against the exact scope that should own it. */
function unifiedGraphMatches(databasePath: string, scope: CodegraphScope): boolean {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(databasePath, { readOnly: true })
    if (!isWorkspaceDatabaseV5(db)) return false
    const meta = db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get('graph_id') as { value?: unknown } | undefined
    if (meta === undefined || String(meta.value ?? '') !== scope.graphId) return false
    const rows = db.prepare('SELECT root_id, path FROM graph_roots').all() as Array<{ root_id?: unknown; path?: unknown }>
    const expected = new Map<string, string>()
    for (const path of scope.roots) {
      const normalized = normalizeRootPath(path)
      expected.set(rootId(normalized), normalized)
    }
    if (rows.length !== expected.size) return false
    const seen = new Set<string>()
    for (const row of rows) {
      const id = String(row.root_id ?? '')
      const path = String(row.path ?? '')
      if (seen.has(id) || expected.get(id) !== path) return false
      seen.add(id)
    }
    return seen.size === expected.size
  } catch {
    return false
  } finally {
    try {
      db?.close()
    } catch {
      // best effort; a failed validation is already treated as stale
    }
  }
}

/**
 * Synchronously inspect one scope for old or broken graph data. Cheap enough for the automatic
 * freshness decision: it lists at most two names per root and validates one local SQLite file.
 * @param scope - normalized workspace scope.
 */
export function probeStaleWorkspaceData(scope: CodegraphScope): StaleWorkspaceData {
  const legacyDirectories: string[] = []
  for (const root of scope.roots) {
    for (const name of [GRAPH_DIRECTORY, LEGACY_GRAPH_DIRECTORY]) {
      const candidate = join(root, name)
      if (isRealDirectory(candidate)) legacyDirectories.push(candidate)
    }
  }
  const paths = workspaceGraphPaths(scope.storeDir, scope.graphId)
  const databasePresent = pathExists(paths.database)
  const statusPresent = pathExists(paths.status)
  const invalidUnifiedGraph = databasePresent && !unifiedGraphMatches(paths.database, scope)
  const orphanSidecar = !databasePresent && statusPresent
  return { legacyDirectories, invalidUnifiedGraph, orphanSidecar }
}

/**
 * Delete only the old generated files identified by a preceding probe. Legacy directories live in
 * source roots; unified files live under the scope's graph directory in the DSH store. Cleanup never
 * touches source files or unrelated graph directories.
 * @param scope - normalized workspace scope.
 * @param report - the probe result for this scope.
 */
export async function cleanStaleWorkspaceData(scope: CodegraphScope, report: StaleWorkspaceData): Promise<void> {
  for (const legacy of report.legacyDirectories) {
    await rm(legacy, { recursive: true, force: true })
  }
  if (!report.invalidUnifiedGraph && !report.orphanSidecar) return
  const paths = workspaceGraphPaths(scope.storeDir, scope.graphId)
  if (report.invalidUnifiedGraph) await removeGraphFiles(paths.database)
  for (const stalePath of [paths.status, paths.failure, paths.watchState, paths.manifest]) {
    await rm(stalePath, { force: true })
  }
  await rm(paths.cache, { recursive: true, force: true })
}
