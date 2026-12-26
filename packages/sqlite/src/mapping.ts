/**
 * Read-only MyBatis mapping report: joins table/column nodes to mapped entity classes/fields via
 * maps edges, and reports missing mappings and DDL gaps without touching any source file.
 * @module @jktantan/dsh-plugin-structgraph-sqlite/mapping
 */

import type { DatabaseSync } from 'node:sqlite'
import type {
  StructgraphColumnFieldMapping,
  StructgraphColumnMapping,
  StructgraphMappingGap,
  StructgraphMappingRequest,
  StructgraphMappingResult,
  SqlDialect,
  StructgraphTableEntityMapping,
  StructgraphTableMapping,
} from '@jktantan/dsh-plugin-structgraph-service'
import { toEdge, toNode } from './rows.ts'
import type { NodeRow } from './rows.ts'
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

function nodeById(db: DatabaseSync, id: string): NodeRow | undefined {
  return db.prepare('SELECT ' + NODE_COLUMNS + ' FROM nodes n WHERE n.id = ?').get(id) as NodeRow | undefined
}

function edgesFrom(db: DatabaseSync, sql: string, ...params: string[]): ReturnType<typeof toEdge>[] {
  const stmt = db.prepare(sql)
  return (stmt.all(...params) as NodeRow[]).map(toEdge)
}

/**
 * Produce the table/column/entity mapping report and its read-only diagnostics.
 * @param db - the open graph connection.
 * @param request - normalized mapping request with optional symbol filter and limit.
 * @returns mapping tables, missing-mapping issues, and recorded extraction gaps.
 */
export function mapping(db: DatabaseSync, request: StructgraphMappingRequest): StructgraphMappingResult {
  const limit = Math.max(0, Math.floor(request.limit))
  const symbol = request.symbol?.trim()
  const needle = symbol === undefined || symbol === '' ? undefined : symbol.toLowerCase()
  const trimmedDatabase = request.database?.trim()
  const database = trimmedDatabase === undefined || trimmedDatabase === '' ? undefined : trimmedDatabase
  const databaseNeedle = database?.toLowerCase()
  const allTables = (db.prepare('SELECT ' + NODE_COLUMNS + " FROM nodes n WHERE n.kind = 'table' ORDER BY n.name, n.id").all() as NodeRow[])
    .map(row => {
      const table = toNode(row)
      return { table, database: tableDatabase(table.id) }
    })
    .sort((a, b) => compareText(a.database, b.database) || compareText(a.table.name, b.table.name) || compareText(a.table.id, b.table.id))
  const matchedIds = new Set<string>()
  if (needle === undefined) {
    for (const entry of allTables) matchedIds.add(entry.table.id)
  } else {
    const tableEdgeQuery = 'SELECT ' + EDGE_COLUMNS + " FROM edges e JOIN nodes t ON t.id = e.source AND t.kind = 'table' WHERE e.target = ? AND e.kind = 'defines' ORDER BY e.id"
    const targetEdgeQuery = 'SELECT ' + EDGE_COLUMNS + " FROM edges e JOIN nodes t ON t.id = e.target AND t.kind = 'table' WHERE e.source = ? AND e.kind = 'maps' ORDER BY e.id"
    for (const entry of allTables) {
      const table = entry.table
      if (table.id.toLowerCase() === needle || table.name.toLowerCase() === needle || table.qualifiedName.toLowerCase() === needle) {
        matchedIds.add(table.id)
      }
    }
    // A column can be named order_status, t_order.order_status, or its full node id.
    const columnMatches = db.prepare('SELECT ' + NODE_COLUMNS + " FROM nodes n WHERE n.kind = 'column' AND (lower(n.name) = ? OR lower(n.qualified_name) = ? OR lower(n.id) = ?)").all(needle, needle, needle) as NodeRow[]
    for (const row of columnMatches) {
      for (const edge of edgesFrom(db, tableEdgeQuery, toNode(row).id)) matchedIds.add(edge.source)
    }
    // An entity class name narrows to the table(s) its maps edge points at.
    const entityMatches = db.prepare('SELECT ' + NODE_COLUMNS + ' FROM nodes n WHERE lower(n.name) = ? OR lower(n.qualified_name) = ? OR lower(n.id) = ?').all(needle, needle, needle) as NodeRow[]
    for (const row of entityMatches) {
      for (const edge of edgesFrom(db, targetEdgeQuery, toNode(row).id)) matchedIds.add(edge.target)
    }
  }
  const matched = allTables.filter(entry => (databaseNeedle === undefined || entry.database.toLowerCase() === databaseNeedle) && matchedIds.has(entry.table.id))
  const selected = matched.slice(0, limit)
  const tables: StructgraphTableMapping[] = []
  const issues: StructgraphMappingGap[] = []
  const nodeCache = new Map<string, NodeRow | undefined>()
  const node = (id: string): NodeRow | undefined => {
    if (!nodeCache.has(id)) nodeCache.set(id, nodeById(db, id))
    return nodeCache.get(id)
  }
  for (const entry of selected) {
    const table = entry.table
    const entityEdges = edgesFrom(db, 'SELECT ' + EDGE_COLUMNS + " FROM edges e WHERE e.target = ? AND e.kind = 'maps' ORDER BY e.id", table.id)
    const entities: StructgraphTableEntityMapping[] = []
    for (const row of entityEdges) {
      const raw = node(row.source)
      if (raw === undefined) continue
      const source = toNode(raw)
      if (source.kind === 'table' || source.kind === 'column') continue
      entities.push({ entityId: source.id, entityName: source.name, qualifiedName: source.qualifiedName, filePath: source.filePath, line: source.startLine, source: row.metadata?.source ?? 'unknown' })
    }
    const columnRows = db.prepare('SELECT ' + NODE_COLUMNS + " FROM nodes n JOIN edges e ON e.target = n.id AND e.kind = 'defines' WHERE e.source = ? AND n.kind = 'column' GROUP BY n.id ORDER BY n.name, n.id").all(table.id) as NodeRow[]
    const columns: StructgraphColumnMapping[] = []
    for (const column of columnRows.map(toNode)) {
      const fieldEdges = edgesFrom(db, 'SELECT ' + EDGE_COLUMNS + " FROM edges e WHERE e.target = ? AND e.kind = 'maps' ORDER BY e.id", column.id)
      const fields: StructgraphColumnFieldMapping[] = []
      for (const edge of fieldEdges) {
        const rawField = node(edge.source)
        if (rawField === undefined) continue
        const field = toNode(rawField)
        fields.push({ fieldId: field.id, fieldName: field.name, qualifiedName: field.qualifiedName, filePath: field.filePath, line: field.startLine, source: edge.metadata?.source ?? 'unknown' })
      }
      const hasDdl = column.decorators.includes('ddl')
      columns.push({ column: column.name, columnId: column.id, hasDdl, fields })
      if (fields.length === 0) {
        issues.push({ kind: 'sql_column_without_entity', database: entry.database, table: table.name, column: column.name, filePath: column.filePath, line: column.startLine, detail: 'SQL column ' + table.name + '.' + column.name + ' has no mapped entity field' })
      } else if (!hasDdl) {
        for (const field of fields) {
          issues.push({ kind: 'entity_column_without_ddl', database: entry.database, table: table.name, column: column.name, filePath: field.filePath, line: field.line, symbol: field.qualifiedName, detail: 'Entity field ' + field.qualifiedName + ' maps to ' + table.name + '.' + column.name + ', which has no DDL definition' })
        }
      }
    }
    tables.push({ tableId: table.id, database: entry.database, table: table.name, entities, columns })
  }
  const gaps: StructgraphMappingGap[] = []
  if (hasTable(db, 'data_gaps')) {
    // Older graphs predate database/dialect metadata; select only the columns that exist so they
    // remain readable, and omit the new fields from legacy rows.
    const gapColumns = new Set((db.prepare('PRAGMA table_info(data_gaps)').all() as { name?: unknown }[])
      .map(row => (typeof row.name === 'string' ? row.name : ''))
      .filter(name => name !== ''))
    const selectedColumns = ['kind', 'file_path', 'detail', 'line', 'symbol']
    if (gapColumns.has('database')) selectedColumns.push('database')
    if (gapColumns.has('dialect')) selectedColumns.push('dialect')
    const gapRows = db.prepare('SELECT ' + selectedColumns.join(', ') + ' FROM data_gaps ORDER BY id').all() as Record<string, unknown>[]
    for (const row of gapRows) {
      if (typeof row['kind'] !== 'string' || typeof row['file_path'] !== 'string' || typeof row['detail'] !== 'string') continue
      const rawDatabase = row['database']
      const gapDatabase = typeof rawDatabase === 'string' && rawDatabase !== '' ? rawDatabase : undefined
      if (databaseNeedle !== undefined && (gapDatabase === undefined || gapDatabase.toLowerCase() !== databaseNeedle)) continue
      const dialect = isSqlDialect(row['dialect']) ? row['dialect'] : undefined
      gaps.push({
        kind: row['kind'],
        ...gapDatabase === undefined ? {} : { database: gapDatabase },
        ...dialect === undefined ? {} : { dialect },
        filePath: row['file_path'],
        detail: row['detail'],
        ...typeof row['line'] === 'number' ? { line: row['line'] } : {},
        ...typeof row['symbol'] === 'string' ? { symbol: row['symbol'] } : {},
      })
    }
  }
  return {
    kind: 'mapping',
    ...symbol === undefined || symbol === '' ? {} : { symbol },
    ...database === undefined ? {} : { database },
    tables,
    totalTables: matched.length,
    truncated: matched.length > tables.length,
    issues,
    gaps,
  }
}
