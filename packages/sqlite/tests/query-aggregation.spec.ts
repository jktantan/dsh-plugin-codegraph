/**
 * R23 SQL aggregation probes: large legacy graphs answer overview and mapping with a bounded number
 * of statements, and output limits never shrink the graph-wide totals used for truncation.
 */
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { databasePath, openGraph } from '../src/database.ts'
import { mapping } from '../src/mapping.ts'
import { overview } from '../src/queries.ts'
import { seedProject } from './fixture.ts'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function project(seed: Parameters<typeof seedProject>[0]): Promise<string> {
  const root = await seedProject(seed)
  roots.push(root)
  return root
}
function counting(db: DatabaseSync): { db: DatabaseSync; statements: string[] } {
  const statements: string[] = []
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => { statements.push(sql); return target.prepare(sql) }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as DatabaseSync
  return { db: proxy, statements }
}

describe('overview SQL aggregation probes', () => {
  it('answers many modules with bounded SQL and keeps graph totals above a small page', async () => {
    const nodes: Array<Record<string, unknown>> = []
    const edges: Array<Record<string, unknown>> = []
    const files: Array<Record<string, unknown>> = []
    for (let m = 0; m < 24; m += 1) {
      const file = `packages/m${String(m).padStart(2, '0')}/src/f.ts`
      files.push({ path: file, nodeCount: 2 })
      nodes.push({ id: `file:${m}`, kind: 'file', name: 'f.ts', filePath: file })
      nodes.push({ id: `fn:a${m}`, kind: 'function', name: `alpha${m}`, filePath: file, isExported: true })
      nodes.push({ id: `fn:b${m}`, kind: 'function', name: `beta${m}`, filePath: file })
      edges.push({ source: `file:${m}`, target: `fn:a${m}`, kind: 'contains' })
      edges.push({ source: `fn:b${m}`, target: `fn:a${m}`, kind: 'calls' })
      if (m > 0) edges.push({ source: `fn:a${m - 1}`, target: `fn:b${m}`, kind: 'imports' })
    }
    const root = await project({ nodes: nodes as never, edges: edges as never, files: files as never })
    const db = openGraph(root)
    try {
      const probe = counting(db)
      const result = overview(probe.db, { operation: 'overview', projectRoot: root, limit: 3 })
      expect(result.graphFiles).toBe(24)
      expect(result.graphNodes).toBe(72)
      expect(result.graphEdges).toBe(71)
      expect(result.modules).toHaveLength(3)
      expect(result.moduleTotal).toBe(24)
      expect(result.modulesTruncated).toBe(true)
      expect(result.hubs).toHaveLength(3)
      expect(result.hubTotal).toBe(48)
      expect(result.hubsTruncated).toBe(true)
      expect(probe.statements.length).toBeLessThan(16)
      expect(probe.statements.some(sql => /OVER\s*\(|SUM\(CASE|GROUP BY/i.test(sql))).toBe(true)
    } finally { db.close() }
  }, 60_000)
})

describe('mapping SQL batching probes', () => {
  it('reads many tables, columns and entities with bounded statements and preserves filters and limits', async () => {
    const nodes: Array<Record<string, unknown>> = []
    const files: Array<Record<string, unknown>> = []
    for (let i = 0; i < 12; i += 1) {
      const table = `t_${String(i).padStart(2, '0')}`
      files.push({ path: `db/${table}.sql`, language: 'sql' })
      nodes.push({ id: `table:${table}`, kind: 'table', name: table, qualifiedName: table, filePath: `db/${table}.sql`, language: 'sql', startLine: 1 })
      for (const suffix of ['id', 'name']) {
        nodes.push({ id: `column:${table}.${suffix}`, kind: 'column', name: suffix, qualifiedName: `${table}.${suffix}`, filePath: `db/${table}.sql`, language: 'sql', startLine: 2 })
      }
      nodes.push({ id: `field:E${i}.id`, kind: 'field', name: 'id', qualifiedName: `E${i}.id`, filePath: `src/E${i}.java`, language: 'java', startLine: 3 })
      files.push({ path: `src/E${i}.java`, language: 'java' })
    }
    const root = await project({ nodes: nodes as never, files: files as never })
    const raw = new DatabaseSync(databasePath(root))
    raw.exec("CREATE TABLE data_gaps (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, file_path TEXT NOT NULL, detail TEXT NOT NULL, line INTEGER, symbol TEXT)")
    raw.exec("UPDATE nodes SET decorators = '[\"ddl\"]' WHERE kind = 'column'")
    const insert = raw.prepare('INSERT INTO edges (source, target, kind, metadata, line, col, provenance) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (let i = 0; i < 12; i += 1) {
      const table = `t_${String(i).padStart(2, '0')}`
      for (const suffix of ['id', 'name']) insert.run(`table:${table}`, `column:${table}.${suffix}`, 'defines', null, 2, 0, 'mybatis-data')
      insert.run(`field:E${i}.id`, `column:${table}.id`, 'maps', JSON.stringify({ source: 'annotation' }), 3, 0, 'mybatis-mapping')
      insert.run(`field:E${i}.id`, `table:${table}`, 'maps', JSON.stringify({ source: 'annotation' }), 4, 0, 'mybatis-mapping')
    }
    raw.close()
    const db = openGraph(root)
    try {
      const probe = counting(db)
      const all = mapping(probe.db, { operation: 'mapping', projectRoot: root, limit: 100 })
      expect(all.totalTables).toBe(12)
      expect(all.tables.map(entry => entry.table)).toEqual(Array.from({ length: 12 }, (_, i) => `t_${String(i).padStart(2, '0')}`))
      expect(all.tables.every(entry => entry.entities.length === 1 && entry.columns.length === 2 && entry.columns[0]!.fields.length === 1)).toBe(true)
      // The old reader issued at least one edge/node statement per table and per column; batched reads
      // add only a chunk-sized number of statements.
      expect(probe.statements.length).toBeLessThan(24)
      const limited = mapping(db, { operation: 'mapping', projectRoot: root, symbol: 'E11.id', limit: 1 })
      expect(limited.totalTables).toBe(1)
      expect(limited.tables).toHaveLength(1)
      expect(limited.tables[0]!.table).toBe('t_11')
      expect(limited.tables[0]!.entities[0]!.entityName).toBe('id')
    } finally { db.close() }
  }, 60_000)
})
