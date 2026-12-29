import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { mapping, tableDatabase } from '../src/mapping.ts'

function node(db: DatabaseSync, id: string, kind: string, name: string, opts: { root?: string | null; file?: string; line?: number; decorators?: string } = {}): void {
  db.prepare(`INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators, type_parameters, updated_at, root_id) VALUES (?, ?, ?, ?, ?, 'ts', ?, ?, 0, 1, NULL, NULL, NULL, 0, 0, 0, 0, ?, '[]', 1, ?)`)
    .run(id, kind, name, name, opts.file ?? 'src/a.ts', opts.line ?? 1, opts.line ?? 1, opts.decorators ?? '[]', opts.root === undefined ? 'r1' : opts.root)
}

function edge(db: DatabaseSync, source: string, target: string, kind: string, metadata: Record<string, string> | null = null): void {
  db.prepare('INSERT INTO edges (source, target, kind, line, col, provenance, metadata) VALUES (?, ?, ?, 1, 0, ?, ?)')
    .run(source, target, kind, 'test', metadata === null ? null : JSON.stringify(metadata))
}

function graph(legacy = '0'): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec([
    'CREATE TABLE workspace_meta (key TEXT PRIMARY KEY, value TEXT);',
    'CREATE TABLE graph_roots (root_id TEXT, path TEXT, label TEXT, position INTEGER, available INTEGER, unavailable_reason TEXT, file_count INTEGER, symbol_count INTEGER);',
    'CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT, file_path TEXT, language TEXT, start_line INTEGER, end_line INTEGER, start_column INTEGER, end_column INTEGER, docstring TEXT, signature TEXT, visibility TEXT, is_exported INTEGER, is_async INTEGER, is_static INTEGER, is_abstract INTEGER, decorators TEXT, type_parameters TEXT, updated_at INTEGER, root_id TEXT);',
    'CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, target TEXT, kind TEXT, line INTEGER, col INTEGER, provenance TEXT, metadata TEXT);',
    'CREATE TABLE data_gaps (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, file_path TEXT, detail TEXT, line INTEGER, symbol TEXT, database TEXT, dialect TEXT, root_id TEXT);',
  ].join('\n'))
  db.prepare("INSERT INTO workspace_meta (key, value) VALUES ('graph_id', 'g'), ('legacy', ?)").run(legacy)
  db.prepare("INSERT INTO graph_roots VALUES ('r1', '/r1', 'root', 0, 1, NULL, 1, 1)").run()
  return db
}

describe('mapping workspace coverage', () => {
  it('orders tables, entities and fields and reports every reachable issue and gap shape', () => {
    expect(tableDatabase('plain-id')).toBe('default')
    expect(tableDatabase('table:shop:users')).toBe('shop')
    const db = graph()
    node(db, 'table:shop:users', 'table', 'users', { file: 'db/a.sql' })
    node(db, 'table:shop:users2', 'table', 'users', { file: 'db/b.sql' })
    node(db, 'table:shop:alpha', 'table', 'alpha', { file: 'db/c.sql' })
    node(db, 'table:report:users', 'table', 'users', { file: 'db/r.sql' })

    node(db, 'class:z', 'class', 'Z', { file: 'src/z.ts', line: 5 })
    node(db, 'class:a9', 'class', 'A9', { file: 'src/a.ts', line: 9 })
    node(db, 'class:a2b', 'class', 'A2B', { file: 'src/a.ts', line: 2 })
    node(db, 'class:a2a', 'class', 'A2A', { file: 'src/a.ts', line: 2 })
    node(db, 'class:null', 'class', 'NullRoot', { root: null, file: 'src/n.ts', line: 1 })
    edge(db, 'class:z', 'table:shop:users', 'maps', { source: 'annotation' })
    edge(db, 'class:a9', 'table:shop:users', 'maps', { source: 'convention' })
    edge(db, 'class:a2b', 'table:shop:users', 'maps', {})
    edge(db, 'class:a2a', 'table:shop:users', 'maps', { source: 'annotation' })
    edge(db, 'class:null', 'table:shop:users', 'maps', { source: 'annotation' })
    edge(db, 'missing:entity', 'table:shop:users', 'maps', { source: 'annotation' })
    edge(db, 'table:shop:users', 'table:shop:users', 'maps', { source: 'annotation' })
    node(db, 'column:shop:users.id', 'column', 'id', { decorators: '["ddl"]' })
    edge(db, 'table:shop:users', 'column:shop:users.id', 'defines')
    edge(db, 'column:shop:users.id', 'table:shop:users', 'maps', { source: 'annotation' })
    node(db, 'field:a', 'field', 'fa', { file: 'src/z.ts', line: 1 })
    node(db, 'field:b', 'field', 'fb', { file: 'src/a.ts', line: 9 })
    node(db, 'field:c', 'field', 'fc', { file: 'src/a.ts', line: 2 })
    node(db, 'field:d', 'field', 'fd', { file: 'src/a.ts', line: 2 })
    node(db, 'field:null', 'field', 'fn', { root: null, file: 'src/a.ts', line: 1 })
    for (const id of ['field:a', 'field:a', 'field:b', 'field:c', 'field:d', 'field:null']) edge(db, id, 'column:shop:users.id', 'maps', { source: 'annotation' })

    node(db, 'column:shop:users.name', 'column', 'name', { decorators: '[]' })
    edge(db, 'table:shop:users', 'column:shop:users.name', 'defines')
    node(db, 'field:f1', 'field', 'f1', { file: 'src/F.java', line: 3 })
    node(db, 'field:f2', 'field', 'f2', { root: null, file: 'src/F.java', line: 4 })
    edge(db, 'field:f1', 'column:shop:users.name', 'maps', { source: 'annotation' })
    edge(db, 'field:f2', 'column:shop:users.name', 'maps', { source: 'annotation' })
    edge(db, 'missing:field', 'column:shop:users.name', 'maps', { source: 'annotation' })
    node(db, 'column:shop:users.empty', 'column', 'empty', { root: null, decorators: '[]' })
    edge(db, 'table:shop:users', 'column:shop:users.empty', 'defines')

    const insertGap = db.prepare('INSERT INTO data_gaps (kind, file_path, detail, line, symbol, database, dialect, root_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    insertGap.run('config_limit_exceeded', null, 'z-detail', null, null, null, null, 'r1')
    insertGap.run('config_limit_exceeded', null, 'a-detail', null, null, null, null, null)
    insertGap.run('sql_syntax_error', 'src/x.java', 'm3', null, 'sym', 'Shop', 'mysql', 'r1')
    insertGap.run('sql_syntax_error', 'src/x.java', 'm4', 2, 'sym', 'shop', 'postgres', 'r1')
    insertGap.run('sql_syntax_error', 'src/x.java', 'm5', 2, 'sym', 'shop', 'generic', 'r1')
    insertGap.run('yaml_parse_error', 'src/x.java', 'm6', 2, 'sym', 'shop', 'oracle', 'ghost')
    insertGap.run('yaml_parse_error', 'src/x.java', 'm7', 2, 'sym', 'shop', 'mysql', 'r1')
    insertGap.run('sql_syntax_error', 'src/y.java', 'noroot', 3, 'sym', null, null, null)
    insertGap.run(null, 'src/x.java', 'bad1', 1, null, null, null, 'r1')
    insertGap.run('sql_syntax_error', null, 'bad2', 1, null, null, null, 'r1')
    insertGap.run('sql_syntax_error', 'src/x.java', null, 1, null, null, null, 'r1')

    const result = mapping(db, { operation: 'mapping', limit: 100 })
    expect(result.totalTables).toBe(4)
    expect(result.tables.map(t => [t.database, t.table, t.tableId])).toEqual([
      ['report', 'users', 'table:report:users'],
      ['shop', 'alpha', 'table:shop:alpha'],
      ['shop', 'users', 'table:shop:users'],
      ['shop', 'users', 'table:shop:users2'],
    ])
    const users = result.tables[2]!
    expect(users.entities.map(entity => entity.entityId)).toEqual(['class:null', 'class:a2a', 'class:a2b', 'class:a9', 'class:z'])
    expect(users.entities[0]).not.toHaveProperty('rootId')
    expect(users.entities[1]).toMatchObject({ rootId: 'r1', rootLabel: 'root', source: 'annotation' })
    const idColumn = users.columns.find(column => column.column === 'id')!
    expect(idColumn.hasDdl).toBe(true)
    expect(idColumn.fields.map(field => field.fieldId)).toEqual(['field:null', 'field:c', 'field:d', 'field:b', 'field:a', 'field:a'])
    expect(idColumn.fields[0]).not.toHaveProperty('rootId')
    expect(idColumn.fields[1]).toMatchObject({ rootId: 'r1', filePath: 'src/a.ts', line: 2 })
    expect(result.issues).toEqual([
      expect.objectContaining({ kind: 'sql_column_without_entity', column: 'empty' }),
      expect.objectContaining({ kind: 'entity_column_without_ddl', column: 'name', line: 4 }),
      expect.objectContaining({ kind: 'entity_column_without_ddl', column: 'name', line: 3 }),
    ])
    expect(result.issues[0]).not.toHaveProperty('rootId')
    expect(result.issues[2]).toMatchObject({ rootId: 'r1', rootLabel: 'root' })
    expect(result.gaps).toHaveLength(6)
    const m3 = result.gaps.find(gap => gap.detail === 'm3')!
    expect(m3).toMatchObject({ database: 'Shop', dialect: 'mysql', rootId: 'r1', rootLabel: 'root' })
    expect(m3).not.toHaveProperty('line')
    expect(result.gaps.find(gap => gap.detail === 'm5')).toMatchObject({ database: 'shop', dialect: 'generic', line: 2 })
    const ghost = result.gaps.find(gap => gap.detail === 'm6')!
    expect(ghost.database).toBe('shop')
    expect(ghost.dialect).toBeUndefined()
    expect(ghost).not.toHaveProperty('rootId')
    const noroot = result.gaps.find(gap => gap.detail === 'noroot')!
    expect(noroot).toMatchObject({ filePath: 'src/y.java', line: 3, symbol: 'sym' })
    expect(noroot).not.toHaveProperty('rootId')
    expect(noroot).not.toHaveProperty('database')

    const filtered = mapping(db, { operation: 'mapping', database: ' SHOP ', limit: 100 })
    expect(filtered.tables.map(t => t.tableId).sort()).toEqual(['table:shop:alpha', 'table:shop:users', 'table:shop:users2'])
    expect(filtered.gaps).toHaveLength(5)
    expect(filtered.gaps.every(gap => gap.database?.toLowerCase() === 'shop')).toBe(true)
    db.close()
  })
})
