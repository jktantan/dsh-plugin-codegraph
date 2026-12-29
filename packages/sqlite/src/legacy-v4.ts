/**
 * Read-only adapter that exposes a legacy single-root schema-v4 graph under the unified
 * workspace schema's logical shape. All v4 knowledge lives here: the main database is never
 * modified; per-connection TEMP views prefix node ids and root-scope each table, reading the
 * original main tables. The adapter is used only when no unified graph exists for a one-root
 * scope, and every rebuild writes a fresh unified graph instead.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/legacy-v4
 */

import { DatabaseSync } from 'node:sqlite'
import { CodegraphError, graphPaths, rootId as rootIdOf, rootLabels, scopeForRoots, resolveWorkspaceStoreDir } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'

/** The only schema version this adapter reads. */
export const SUPPORTED_LEGACY_FORMAT_VERSION = 4

const LEGACY_FORMAT_VERSION = 4

function mainTables(db: DatabaseSync): Set<string> {
  return new Set((db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all() as Array<Record<string, unknown>>).map(row => String(row['name'])))
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA main.table_info(${JSON.stringify(table)})`).all() as Array<Record<string, unknown>>).map(row => String(row['name']))
}

function readLegacyFormatVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(version) AS version FROM main.schema_versions').get() as { version: number | bigint | null } | undefined
  const version = row?.version
  if (version === null || version === undefined) {
    throw new CodegraphError('the code graph records no schema version', 'CODEGRAPH_MALFORMED_INDEX')
  }
  return Number(version)
}

/** The synthetic one-root scope used by direct legacy opens (`openGraph(root)` tests and tools). */
export function legacyScopeForRoot(root: string, storeDir = resolveWorkspaceStoreDir()): CodegraphScope {
  return scopeForRoots([root], storeDir)
}

// Legacy v4 results keep their original node/relation ids: the read-only adapter only adds root
// stamps, never rewrites identifiers a caller may already have stored.
const idExpr = (column: string, _rootId: string, table?: string): string => {
  return table === undefined ? column : `${table}.${column}`
}

/**
 * Open a legacy schema-v4 database READ-ONLY and install its TEMP projection.
 * The database must be the only root in the scope; multi-root scopes never read legacy graphs.
 * @param scope - one-root unified scope.
 * @param path - path of the legacy database (defaults to the root's graphPaths database).
 * @returns the open connection with TEMP views/tables projected onto the unified schema.
 */
export function openLegacyV4Graph(scope: CodegraphScope, path?: string): DatabaseSync {
  if (scope.roots.length !== 1 || scope.roots[0] === undefined) {
    throw new CodegraphError('a legacy code graph can only serve a one-root scope', 'CODEGRAPH_UNSUPPORTED_FORMAT')
  }
  const root = scope.roots[0]
  const database = path ?? graphPaths(root).database
  let db: DatabaseSync
  try {
    db = new DatabaseSync(database, { readOnly: true })
  } catch (cause) {
    throw new CodegraphError(`cannot open the code graph at "${database}"`, 'CODEGRAPH_UNAVAILABLE', { cause })
  }
  try {
    const version = readLegacyFormatVersion(db)
    if (version !== SUPPORTED_LEGACY_FORMAT_VERSION) {
      throw new CodegraphError(
        `the code graph at "${database}" is format version ${version}; this store reads legacy version ${SUPPORTED_LEGACY_FORMAT_VERSION} through its read-only adapter`,
        'CODEGRAPH_UNSUPPORTED_FORMAT',
      )
    }
    installLegacyProjection(db, scope, root)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/** Create the TEMP projection for a validated legacy connection. */
function installLegacyProjection(db: DatabaseSync, scope: CodegraphScope, root: string): void {
  const rootId = rootIdOf(root)
  const labels = rootLabels([{ rootId, path: root }])
  const label = labels.get(rootId) ?? root
  const tables = mainTables(db)
  const has = (name: string): boolean => tables.has(name)
  const exec = (sql: string): void => { db.exec(sql) }

  exec('CREATE TEMP TABLE workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const meta = db.prepare('INSERT INTO temp.workspace_meta (key, value) VALUES (?, ?)')
  meta.run('schema_version', '5')
  meta.run('format', 'codegraph-workspace-v1')
  meta.run('graph_id', scope.graphId)
  meta.run('legacy', '1')
  meta.run('legacy_format_version', String(LEGACY_FORMAT_VERSION))

  const fileCount = has('files') ? '(SELECT count(*) FROM main.files)' : '0'
  const nodeCount = has('nodes') ? '(SELECT count(*) FROM main.nodes)' : '0'
  // Root-scoped counts are derived on read so the projection stays read-only.
  exec(`CREATE TEMP VIEW graph_roots AS SELECT '${rootId}' AS root_id, '${escapeSql(root)}' AS path, '${escapeSql(label)}' AS label, 0 AS position, 1 AS available, NULL AS unavailable_reason, ${fileCount} AS file_count, ${nodeCount} AS symbol_count`)

  if (has('nodes')) {
    const cols = columnsOf(db, 'nodes')
    const projected = cols.map(column => column === 'id' ? `${idExpr('main.nodes.id', rootId)} AS id` : column === 'root_id' ? null : `main.nodes.${column} AS ${column}`).filter((entry): entry is string => entry !== null)
    const rootExpr = `CASE WHEN main.nodes.id LIKE 'table:%' OR main.nodes.id LIKE 'column:%' THEN NULL ELSE '${rootId}' END AS root_id`
    exec(`CREATE TEMP VIEW nodes AS SELECT main.nodes.rowid AS rowid, ${rootExpr}, ${projected.join(', ')} FROM main.nodes`)
  }
  if (has('edges')) {
    const cols = columnsOf(db, 'edges')
    const projected = cols.map(column => column === 'source' || column === 'target' ? `${idExpr(`main.edges.${column}`, rootId)} AS ${column}` : `main.edges.${column} AS ${column}`)
    exec(`CREATE TEMP VIEW edges AS SELECT ${projected.join(', ')} FROM main.edges`)
  }
  if (has('files')) {
    const cols = columnsOf(db, 'files').filter(column => column !== 'root_id')
    exec(`CREATE TEMP VIEW files AS SELECT '${rootId}' AS root_id, ${cols.map(column => `main.files.${column} AS ${column}`).join(', ')} FROM main.files`)
  }
  if (has('unresolved_refs')) {
    const cols = columnsOf(db, 'unresolved_refs').filter(column => column !== 'root_id')
    const projected = cols.map(column => column === 'source' ? `${idExpr('main.unresolved_refs.source', rootId)} AS source` : `main.unresolved_refs.${column} AS ${column}`)
    exec(`CREATE TEMP VIEW unresolved_refs AS SELECT '${rootId}' AS root_id, ${projected.join(', ')} FROM main.unresolved_refs`)
  }
  if (has('test_nodes')) {
    exec(`CREATE TEMP VIEW test_nodes AS SELECT ${idExpr('main.test_nodes.node_id', rootId)} AS node_id FROM main.test_nodes`)
  }
  if (has('test_files')) {
    const cols = columnsOf(db, 'test_files').filter(column => column !== 'root_id')
    exec(`CREATE TEMP VIEW test_files AS SELECT '${rootId}' AS root_id, ${cols.map(column => `main.test_files.${column} AS ${column}`).join(', ')} FROM main.test_files`)
  }
  if (has('file_issues')) {
    const cols = columnsOf(db, 'file_issues').filter(column => column !== 'root_id')
    exec(`CREATE TEMP VIEW file_issues AS SELECT '${rootId}' AS root_id, ${cols.map(column => `main.file_issues.${column} AS ${column}`).join(', ')} FROM main.file_issues`)
  }
  if (has('data_gaps')) {
    const cols = columnsOf(db, 'data_gaps').filter(column => column !== 'root_id')
    exec(`CREATE TEMP VIEW data_gaps AS SELECT '${rootId}' AS root_id, ${cols.map(column => `main.data_gaps.${column} AS ${column}`).join(', ')} FROM main.data_gaps`)
  }
  if (has('config_sources')) {
    const cols = columnsOf(db, 'config_sources').filter(column => column !== 'root_id')
    exec(`CREATE TEMP VIEW config_sources AS SELECT '${rootId}' AS root_id, ${cols.map(column => `main.config_sources.${column} AS ${column}`).join(', ')} FROM main.config_sources`)
  }
  if (has('config_definitions')) {
    const cols = columnsOf(db, 'config_definitions').filter(column => column !== 'root_id')
    exec(`CREATE TEMP VIEW config_definitions AS SELECT '${rootId}' AS root_id, ${cols.map(column => `main.config_definitions.${column} AS ${column}`).join(', ')} FROM main.config_definitions`)
  }
  if (has('config_references')) {
    const cols = columnsOf(db, 'config_references').filter(column => column !== 'root_id')
    const projected = cols.map(column => {
      if (column === 'source_node_id') return `${idExpr('main.config_references.source_node_id', rootId)} AS source_node_id`
      if (column === 'target_node_id') return `CASE WHEN main.config_references.target_node_id IS NULL THEN NULL ELSE ${idExpr('main.config_references.target_node_id', rootId)} END AS target_node_id`
      return `main.config_references.${column} AS ${column}`
    })
    exec(`CREATE TEMP VIEW config_references AS SELECT '${rootId}' AS root_id, ${projected.join(', ')} FROM main.config_references`)
  }
  if (has('config_gaps')) {
    const cols = columnsOf(db, 'config_gaps').filter(column => column !== 'root_id')
    exec(`CREATE TEMP VIEW config_gaps AS SELECT '${rootId}' AS root_id, ${cols.map(column => `main.config_gaps.${column} AS ${column}`).join(', ')} FROM main.config_gaps`)
  }
}

function escapeSql(value: string): string {
  return value.replaceAll("'", "''")
}
