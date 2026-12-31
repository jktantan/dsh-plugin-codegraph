/**
 * Read-only MyBatis mapping report: joins table/column nodes to mapped entity classes/fields via
 * maps edges, and reports missing mappings and DDL gaps without touching any source file.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/mapping
 */

import type { DatabaseSync } from 'node:sqlite'
import type {
  CodegraphColumnFieldMapping,
  CodegraphColumnMapping,
  CodegraphMappingGap,
  CodegraphMappingRequest,
  CodegraphMappingResult,
  SqlDialect,
  CodegraphTableEntityMapping,
  CodegraphTableMapping,
} from '@jktantan/dsh-plugin-codegraph-service'
import { toEdge, toNode } from './rows.ts'
import type { NodeRow, RootStamp } from './rows.ts'
import { readWorkspaceContext, withWorkspaceScope } from './workspace.ts'
import type { WorkspaceContext } from './workspace.ts'
import { NODE_COLUMNS } from './sql.ts'

const EDGE_COLUMNS = 'e.source AS edge_source, e.target AS edge_target, e.kind AS edge_kind, e.line AS edge_line, e.col AS edge_col, e.provenance AS edge_provenance, e.metadata AS edge_metadata'

/** Locale-independent ordering, matching SQLite's binary text collation closely enough for stable output. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Logical database group of a table node. Namespaced ids are `table:<database>:<table>`;
 * legacy ids without the database segment belong to the `default` group.
 * @param tableId - the table node id.
 * @returns the database group name.
 */
export function tableDatabase(tableId: string): string {
  const prefix = 'table:'
  if (!tableId.startsWith(prefix)) return 'default'
  const rest = tableId.slice(prefix.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return 'default'
  return rest.slice(0, separator)
}

function isSqlDialect(value: unknown): value is SqlDialect {
  return value === 'mysql' || value === 'postgres' || value === 'generic'
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { c?: number } | undefined
  return typeof row?.c === 'number' && row.c > 0
}
function rowStamp(workspace: WorkspaceContext | undefined, row: NodeRow): RootStamp | undefined {
  if (workspace === undefined) return undefined
  const root = row['root_id']
  return typeof root === 'string' ? workspace.stamp(root) : undefined
}
export function mapping(db: DatabaseSync, request: CodegraphMappingRequest): CodegraphMappingResult {
  const workspace = readWorkspaceContext(db, request.scope)
  const selectedRoot = workspace?.resolve(request.root)
  const withRoot = workspace !== undefined
  const rootCondition = (alias: string): string => selectedRoot === undefined ? '' : ` AND ${alias}.root_id = ?`
  const rootParams = selectedRoot === undefined ? [] : [selectedRoot]
  const limit = Math.max(0, Math.floor(request.limit))
  const symbol = request.symbol?.trim()
  const needle = symbol === undefined || symbol === '' ? undefined : symbol.toLowerCase()
  const trimmedDatabase = request.database?.trim()
  const database = trimmedDatabase === undefined || trimmedDatabase === '' ? undefined : trimmedDatabase
  const databaseNeedle = database?.toLowerCase()

  // Push symbol matching into SQL. The linked column/entity predicates mirror the former two-step
  // id lookup plus per-match edge query without loading every table node for each query.
  const tableWhere: string[] = ["n.kind = 'table'"]
  const tableParams: string[] = []
  if (needle !== undefined) {
    tableWhere.push(`(lower(n.name) = ? OR lower(n.qualified_name) = ? OR lower(n.id) = ?
      OR EXISTS (SELECT 1 FROM edges e JOIN nodes c ON c.id = e.target
                  WHERE e.source = n.id AND e.kind = 'defines' AND c.kind = 'column'
                    AND (lower(c.name) = ? OR lower(c.qualified_name) = ? OR lower(c.id) = ?)${rootCondition('c')})
      OR EXISTS (SELECT 1 FROM edges e JOIN nodes m ON m.id = e.source
                  WHERE e.target = n.id AND e.kind = 'maps'
                    AND (lower(m.name) = ? OR lower(m.qualified_name) = ? OR lower(m.id) = ?)${rootCondition('m')}))`)
    tableParams.push(needle, needle, needle, needle, needle, needle, ...rootParams, needle, needle, needle, ...rootParams)
  }
  const allTables = (db.prepare('SELECT ' + NODE_COLUMNS + ' FROM nodes n WHERE ' + tableWhere.join(' AND ') + ' ORDER BY n.name, n.id').all(...tableParams) as NodeRow[])
    .map(row => {
      const table = toNode(row)
      return { table, database: tableDatabase(table.id) }
    })
    .filter(entry => databaseNeedle === undefined || entry.database.toLowerCase() === databaseNeedle)
    .sort((a, b) => compareText(a.database, b.database) || compareText(a.table.name, b.table.name) || compareText(a.table.id, b.table.id))
  const selected = allTables.slice(0, limit)
  const selectedIds = selected.map(entry => entry.table.id)
  const placeholders = (count: number): string => new Array(count).fill('?').join(', ')
  const chunked = (ids: readonly string[], size = 400): readonly string[][] => {
    const chunks: string[][] = []
    for (let offset = 0; offset < ids.length; offset += size) chunks.push(ids.slice(offset, offset + size))
    return chunks
  }
  const rootFields = withRoot ? ', n.root_id AS root_id' : ''

  // One JOIN per chunk reads the mapped entity nodes; group by owning table while preserving e.id.
  const entityRows = new Map<string, NodeRow[]>()
  for (const chunk of chunked(selectedIds)) {
    const found = db.prepare(`SELECT ${EDGE_COLUMNS}, ${NODE_COLUMNS}${withRoot ? ', n.root_id AS root_id' : ''}, e.target AS __owner
      FROM edges e JOIN nodes n ON n.id = e.source
      WHERE e.kind = 'maps' AND e.target IN (${placeholders(chunk.length)}) ORDER BY e.id`).all(...chunk) as NodeRow[]
    for (const row of found) {
      const owner = String(row['__owner'])
      const list = entityRows.get(owner)
      if (list === undefined) entityRows.set(owner, [row])
      else list.push(row)
    }
  }

  // One JOIN per chunk reads the columns defined by all selected tables (GROUP BY keeps duplicate
  // defines edges from repeating a column).
  const columnRows = new Map<string, NodeRow[]>()
  for (const chunk of chunked(selectedIds)) {
    const found = db.prepare(`SELECT ${NODE_COLUMNS}${rootFields}, e.source AS __owner
      FROM nodes n JOIN edges e ON e.target = n.id AND e.kind = 'defines'
      WHERE e.source IN (${placeholders(chunk.length)}) AND n.kind = 'column'
      GROUP BY e.source, n.id ORDER BY n.name, n.id`).all(...chunk) as NodeRow[]
    for (const row of found) {
      const owner = String(row['__owner'])
      const list = columnRows.get(owner)
      if (list === undefined) columnRows.set(owner, [row])
      else list.push(row)
    }
  }
  const columnIds = [...columnRows.values()].flat().map(row => String(row['id']))
  const fieldRows = new Map<string, NodeRow[]>()
  for (const chunk of chunked(columnIds)) {
    const found = db.prepare(`SELECT ${EDGE_COLUMNS}, ${NODE_COLUMNS}${rootFields}, e.target AS __owner
      FROM edges e JOIN nodes n ON n.id = e.source
      WHERE e.kind = 'maps' AND e.target IN (${placeholders(chunk.length)}) ORDER BY e.id`).all(...chunk) as NodeRow[]
    for (const row of found) {
      const owner = String(row['__owner'])
      const list = fieldRows.get(owner)
      if (list === undefined) fieldRows.set(owner, [row])
      else list.push(row)
    }
  }

  const tables: CodegraphTableMapping[] = []
  const issues: CodegraphMappingGap[] = []
  for (const entry of selected) {
    const table = entry.table
    const entities: CodegraphTableEntityMapping[] = []
    for (const row of entityRows.get(table.id) ?? []) {
      if (workspace !== undefined && selectedRoot !== undefined && row['root_id'] !== selectedRoot) continue
      const source = toNode(row, rowStamp(workspace, row))
      if (source.kind === 'table' || source.kind === 'column') continue
      const edge = toEdge(row)
      entities.push({
        entityId: source.id, entityName: source.name, qualifiedName: source.qualifiedName, filePath: source.filePath, line: source.startLine, source: edge.metadata?.source ?? 'unknown',
        ...(workspace === undefined ? {} : rowStamp(workspace, row) ?? {}),
      })
    }
    if (workspace !== undefined && !workspace.legacy) {
      entities.sort((left, right) => compareText(left.rootId ?? '', right.rootId ?? '') || compareText(left.filePath, right.filePath) || left.line - right.line || compareText(left.entityId, right.entityId))
    }
    const columns: CodegraphColumnMapping[] = []
    for (const columnRaw of columnRows.get(table.id) ?? []) {
      const column = toNode(columnRaw)
      const fields: CodegraphColumnFieldMapping[] = []
      const fieldStamps = new Map<string, RootStamp | undefined>()
      let hasMappedFieldAnywhere = false
      for (const rawField of fieldRows.get(column.id) ?? []) {
        hasMappedFieldAnywhere = true
        if (workspace !== undefined && selectedRoot !== undefined && rawField['root_id'] !== selectedRoot) continue
        const edge = toEdge(rawField)
        const stamp = rowStamp(workspace, rawField)
        const field = toNode(rawField, stamp)
        fieldStamps.set(field.id, stamp)
        fields.push({ fieldId: field.id, fieldName: field.name, qualifiedName: field.qualifiedName, filePath: field.filePath, line: field.startLine, source: edge.metadata?.source ?? 'unknown', ...stamp ?? {} })
      }
      if (workspace !== undefined && !workspace.legacy) {
        fields.sort((left, right) => compareText(left.rootId ?? '', right.rootId ?? '') || compareText(left.filePath, right.filePath) || left.line - right.line || compareText(left.fieldId, right.fieldId))
      }
      const hasDdl = column.decorators.includes('ddl')
      columns.push({ column: column.name, columnId: column.id, hasDdl, fields })
      if (fields.length === 0) {
        if (workspace === undefined || selectedRoot === undefined || !hasMappedFieldAnywhere) {
          issues.push({ kind: 'sql_column_without_entity', database: entry.database, table: table.name, column: column.name, filePath: column.filePath, line: column.startLine, detail: 'SQL column ' + table.name + '.' + column.name + ' has no mapped entity field', ...(workspace === undefined ? {} : rowStamp(workspace, columnRaw) ?? {}) })
        }
      } else if (!hasDdl) {
        for (const field of fields) {
          issues.push({ kind: 'entity_column_without_ddl', database: entry.database, table: table.name, column: column.name, filePath: field.filePath, line: field.line, symbol: field.qualifiedName, detail: 'Entity field ' + field.qualifiedName + ' maps to ' + table.name + '.' + column.name + ', which has no DDL definition', ...(fieldStamps.get(field.fieldId) ?? {}) })
        }
      }
    }
    tables.push({ tableId: table.id, database: entry.database, table: table.name, entities, columns })
  }

  const gaps: CodegraphMappingGap[] = []
  if (hasTable(db, 'data_gaps')) {
    const gapColumns = new Set((db.prepare('PRAGMA table_info(data_gaps)').all() as { name?: unknown }[])
      .map(row => (typeof row.name === 'string' ? row.name : ''))
      .filter(name => name !== ''))
    const selectedColumns = ['kind', 'file_path', 'detail', 'line', 'symbol']
    if (gapColumns.has('database')) selectedColumns.push('database')
    if (gapColumns.has('dialect')) selectedColumns.push('dialect')
    if (gapColumns.has('root_id')) selectedColumns.push('root_id')
    const gapWhere: string[] = ["typeof(kind) = 'text'", "typeof(file_path) = 'text'", "typeof(detail) = 'text'"]
    const gapParams: string[] = []
    if (gapColumns.has('database') && databaseNeedle !== undefined) {
      gapWhere.push("typeof(database) = 'text' AND database <> '' AND lower(database) = ?")
      gapParams.push(databaseNeedle)
    }
    if (gapColumns.has('root_id') && workspace !== undefined && selectedRoot !== undefined) {
      // Untagged legacy/data rows belong to every root, as before; only a different text root is excluded.
      gapWhere.push("(typeof(root_id) <> 'text' OR root_id = ?)")
      gapParams.push(selectedRoot)
    }
    const order = (workspace === undefined || workspace.legacy) ? 'id' : "COALESCE(root_id, ''), file_path, line, id"
    const gapRows = db.prepare('SELECT ' + selectedColumns.join(', ') + ' FROM data_gaps WHERE ' + gapWhere.join(' AND ') + ' ORDER BY ' + order).all(...gapParams) as Record<string, unknown>[]
    for (const row of gapRows) {
      const rawDatabase = row['database']
      const gapDatabase = typeof rawDatabase === 'string' && rawDatabase !== '' ? rawDatabase : undefined
      if (databaseNeedle !== undefined && (gapDatabase === undefined || gapDatabase.toLowerCase() !== databaseNeedle)) continue
      const rawGapRoot = row['root_id']
      const gapRootId = typeof rawGapRoot === 'string' ? rawGapRoot : undefined
      if (workspace !== undefined && selectedRoot !== undefined && gapRootId !== undefined && gapRootId !== selectedRoot) continue
      const dialect = isSqlDialect(row['dialect']) ? row['dialect'] : undefined
      const gapStamp = gapRootId === undefined ? undefined : workspace?.stamp(gapRootId)
      gaps.push({
        kind: row['kind'] as string,
        ...gapDatabase === undefined ? {} : { database: gapDatabase },
        ...dialect === undefined ? {} : { dialect },
        filePath: row['file_path'] as string,
        detail: row['detail'] as string,
        ...typeof row['line'] === 'number' ? { line: row['line'] } : {},
        ...typeof row['symbol'] === 'string' ? { symbol: row['symbol'] } : {},
        ...(gapStamp ?? {}),
      })
    }
  }
  const result: CodegraphMappingResult = {
    kind: 'mapping',
    ...symbol === undefined || symbol === '' ? {} : { symbol },
    ...database === undefined ? {} : { database },
    tables,
    totalTables: allTables.length,
    truncated: allTables.length > tables.length,
    issues,
    gaps,
  }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}
