// MyBatis data-layer reads at the store boundary: the mapping report joins table/column nodes to
// mapped entity fields through `maps` edges without reading source files, and column impact
// follows the data-flow edge kinds (reads/writes) the indexer emits.
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { databasePath, openGraph } from '../src/database.ts'
import { mapping } from '../src/mapping.ts'
import { impact } from '../src/queries.ts'
import { walkImpact } from '../src/traverse.ts'
import { seedProject } from './fixture.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function project(seed: Parameters<typeof seedProject>[0]): Promise<string> {
  const root = await seedProject(seed)
  roots.push(root)
  return root
}

const ENTITY_SEED = {
  nodes: [
    { id: 'table:t_order', kind: 'table', name: 't_order', qualifiedName: 't_order', filePath: 'db/V1__init.sql', language: 'sql', startLine: 1 },
    { id: 'column:t_order.id', kind: 'column', name: 'id', qualifiedName: 't_order.id', filePath: 'db/V1__init.sql', language: 'sql', startLine: 2 },
    { id: 'column:t_order.order_status', kind: 'column', name: 'order_status', qualifiedName: 't_order.order_status', filePath: 'db/V1__init.sql', language: 'sql', startLine: 3 },
    { id: 'column:t_order.remark', kind: 'column', name: 'remark', qualifiedName: 't_order.remark', filePath: 'db/V1__init.sql', language: 'sql', startLine: 4 },
    { id: 'column:t_order.missing_ddl', kind: 'column', name: 'missing_ddl', qualifiedName: 't_order.missing_ddl', filePath: 'src/Order.java', language: 'java', startLine: 10 },
    { id: 'class:Order', kind: 'class', name: 'Order', qualifiedName: 'com.shop.Order', filePath: 'src/Order.java', language: 'java', startLine: 1 },
    { id: 'field:Order.id', kind: 'field', name: 'id', qualifiedName: 'com.shop.Order.id', filePath: 'src/Order.java', language: 'java', startLine: 4 },
    { id: 'field:Order.status', kind: 'field', name: 'status', qualifiedName: 'com.shop.Order.status', filePath: 'src/Order.java', language: 'java', startLine: 6 },
    { id: 'field:Order.note', kind: 'field', name: 'note', qualifiedName: 'com.shop.Order.note', filePath: 'src/Order.java', language: 'java', startLine: 10 },
    { id: 'table:t_user', kind: 'table', name: 't_user', qualifiedName: 't_user', filePath: 'db/V2__user.sql', language: 'sql', startLine: 1 },
    { id: 'class:User', kind: 'class', name: 'User', qualifiedName: 'com.shop.User', filePath: 'src/User.java', language: 'java', startLine: 1 },
  ],
  files: [
    { path: 'db/V1__init.sql', language: 'sql' },
    { path: 'db/V2__user.sql', language: 'sql' },
    { path: 'src/Order.java', language: 'java' },
    { path: 'src/User.java', language: 'java' },
  ],
} as const

/** Add the metadata-bearing edges, DDL marks and extraction-gap ledger the indexer writes. */
function decorate(root: string): void {
  const db = new DatabaseSync(databasePath(root))
  db.exec("UPDATE nodes SET decorators = '[\"ddl\"]' WHERE id IN ('column:t_order.id', 'column:t_order.order_status', 'column:t_order.remark')")
  const insertEdge = db.prepare('INSERT INTO edges (source, target, kind, metadata, line, col, provenance) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const edge = (source: string, target: string, kind: string, metadata: Record<string, string> | null, line: number, provenance: string) => {
    insertEdge.run(source, target, kind, metadata === null ? null : JSON.stringify(metadata), line, 0, provenance)
  }
  edge('table:t_order', 'column:t_order.id', 'defines', null, 2, 'mybatis-data')
  edge('table:t_order', 'column:t_order.order_status', 'defines', null, 3, 'mybatis-data')
  edge('table:t_order', 'column:t_order.remark', 'defines', null, 4, 'mybatis-data')
  // Entity-only columns are attached to their table too; the missing DDL marker is the absent decorator.
  edge('table:t_order', 'column:t_order.missing_ddl', 'defines', null, 10, 'mybatis-data')
  edge('class:Order', 'table:t_order', 'maps', { source: 'annotation' }, 1, 'mybatis-mapping')
  edge('class:User', 'table:t_user', 'maps', { source: 'convention' }, 1, 'mybatis-mapping')
  edge('field:Order.id', 'column:t_order.id', 'maps', { source: 'annotation' }, 4, 'mybatis-mapping')
  edge('field:Order.status', 'column:t_order.order_status', 'maps', { source: 'annotation' }, 6, 'mybatis-mapping')
  edge('field:Order.note', 'column:t_order.missing_ddl', 'maps', { source: 'annotation' }, 10, 'mybatis-mapping')
  db.exec("CREATE TABLE data_gaps (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, file_path TEXT NOT NULL, detail TEXT NOT NULL, line INTEGER, symbol TEXT)")
  const insertGap = db.prepare('INSERT INTO data_gaps (kind, file_path, detail, line, symbol) VALUES (?, ?, ?, ?, ?)')
  insertGap.run('dynamic_table_name', 'src/mapper/OrderMapper.xml', 'table name is dynamic: {tableName}', 18, 'byTable')
  insertGap.run('wrapper_raw_sql', 'src/OrderService.java', 'Wrapper.apply embeds raw SQL not parsed in v1', 22, 'OrderService.raw')
  db.close()
}

describe('mapping report', () => {
  it('tolerates a legacy graph with no data_gaps table and reports nothing for an empty graph', async () => {
    const root = await project({})
    const db = openGraph(root)
    expect(mapping(db, { operation: 'mapping', projectRoot: root, limit: 10 })).toEqual({
      kind: 'mapping', tables: [], totalTables: 0, truncated: false, issues: [], gaps: [],
    })
    db.close()
  })

  it('joins entities, fields and columns, flagging missing mappings on both sides', async () => {
    const root = await project(ENTITY_SEED)
    decorate(root)
    const db = openGraph(root)
    const result = mapping(db, { operation: 'mapping', projectRoot: root, limit: 10 })
    expect(result.totalTables).toBe(2)
    expect(result.truncated).toBe(false)
    const order = result.tables.find(table => table.table === 't_order')!
    expect(order.entities).toEqual([{
      entityId: 'class:Order', entityName: 'Order', qualifiedName: 'com.shop.Order',
      filePath: 'src/Order.java', line: 1, source: 'annotation',
    }])
    const column = (name: string) => order.columns.find(item => item.column === name)!
    expect(column('id').hasDdl).toBe(true)
    expect(column('id').fields).toEqual([expect.objectContaining({ fieldName: 'id', source: 'annotation' })])
    expect(column('order_status').fields).toEqual([expect.objectContaining({ fieldName: 'status', source: 'annotation', line: 6 })])
    expect(column('remark')).toMatchObject({ hasDdl: true, fields: [] })
    expect(column('missing_ddl')).toMatchObject({ hasDdl: false, fields: [expect.objectContaining({ fieldName: 'note' })] })
    expect(result.issues).toEqual([
      { kind: 'entity_column_without_ddl', table: 't_order', column: 'missing_ddl', filePath: 'src/Order.java', line: 10, symbol: 'com.shop.Order.note', detail: 'Entity field com.shop.Order.note maps to t_order.missing_ddl, which has no DDL definition' },
      { kind: 'sql_column_without_entity', table: 't_order', column: 'remark', filePath: 'db/V1__init.sql', line: 4, detail: 'SQL column t_order.remark has no mapped entity field' },
    ])
    expect(result.gaps).toEqual([
      { kind: 'dynamic_table_name', filePath: 'src/mapper/OrderMapper.xml', line: 18, symbol: 'byTable', detail: 'table name is dynamic: {tableName}' },
      { kind: 'wrapper_raw_sql', filePath: 'src/OrderService.java', line: 22, symbol: 'OrderService.raw', detail: 'Wrapper.apply embeds raw SQL not parsed in v1' },
    ])
    db.close()
  })

  it('narrows by table, qualified column or entity name and bounds the table count', async () => {
    const root = await project(ENTITY_SEED)
    decorate(root)
    const db = openGraph(root)
    const names = (result: ReturnType<typeof mapping>) => result.tables.map(table => table.table)
    expect(names(mapping(db, { operation: 'mapping', projectRoot: root, symbol: 'T_ORDER', limit: 10 }))).toEqual(['t_order'])
    expect(names(mapping(db, { operation: 'mapping', projectRoot: root, symbol: 't_order.order_status', limit: 10 }))).toEqual(['t_order'])
    expect(names(mapping(db, { operation: 'mapping', projectRoot: root, symbol: 'User', limit: 10 }))).toEqual(['t_user'])
    expect(names(mapping(db, { operation: 'mapping', projectRoot: root, symbol: 'absent', limit: 10 }))).toEqual([])
    const limited = mapping(db, { operation: 'mapping', projectRoot: root, limit: 1 })
    expect(limited.tables).toHaveLength(1)
    expect(limited.totalTables).toBe(2)
    expect(limited.truncated).toBe(true)
    const none = mapping(db, { operation: 'mapping', projectRoot: root, symbol: 'Order', limit: 0 })
    expect(none).toMatchObject({ symbol: 'Order', tables: [], totalTables: 1, truncated: true })
    expect(mapping(db, { operation: 'mapping', projectRoot: root, symbol: '  ', limit: 10 })).toMatchObject({ totalTables: 2 })
    db.close()
  })
})

describe('column impact through data edges', () => {
  it('reaches statements that read or write a column and their calling methods', async () => {
    const root = await project({
      nodes: [
        { id: 'column:t_order.order_status', kind: 'column', name: 'order_status', qualifiedName: 't_order.order_status', filePath: 'db/V1__init.sql', language: 'sql', startLine: 3 },
        { id: 'statement:xml', kind: 'statement', name: 'findById', qualifiedName: 'com.shop.OrderMapper.findById', filePath: 'src/mapper/OrderMapper.xml', language: 'xml', startLine: 5 },
        { id: 'method:updateStatus', kind: 'method', name: 'updateStatus', qualifiedName: 'com.shop.OrderMapper.updateStatus', filePath: 'src/OrderMapper.java', language: 'java', startLine: 8 },
        { id: 'statement:wrapper', kind: 'statement', name: 'finish#wrapper', qualifiedName: 'com.shop.OrderService.finish#wrapper', filePath: 'src/OrderService.java', language: 'java', startLine: 20 },
        { id: 'method:finish', kind: 'method', name: 'finish', qualifiedName: 'com.shop.OrderService.finish', filePath: 'src/OrderService.java', language: 'java', startLine: 18 },
        { id: 'method:markRead', kind: 'method', name: 'markRead', qualifiedName: 'com.shop.OrderService.markRead', filePath: 'src/OrderService.java', language: 'java', startLine: 30 },
      ],
      files: [
        { path: 'db/V1__init.sql', language: 'sql' },
        { path: 'src/mapper/OrderMapper.xml', language: 'xml' },
        { path: 'src/OrderMapper.java', language: 'java' },
        { path: 'src/OrderService.java', language: 'java' },
      ],
    })
    const write = new DatabaseSync(databasePath(root))
    const insertEdge = write.prepare('INSERT INTO edges (source, target, kind, metadata, line, col, provenance) VALUES (?, ?, ?, ?, ?, ?, ?)')
    insertEdge.run('statement:xml', 'column:t_order.order_status', 'reads', JSON.stringify({ certainty: 'certain', branch: 'always' }), 5, 0, 'mybatis-data')
    insertEdge.run('method:updateStatus', 'column:t_order.order_status', 'writes', JSON.stringify({ certainty: 'certain' }), 9, 0, 'mybatis-data')
    insertEdge.run('statement:wrapper', 'column:t_order.order_status', 'writes', JSON.stringify({ certainty: 'possible' }), 21, 0, 'mybatis-data')
    insertEdge.run('method:finish', 'statement:wrapper', 'calls', null, 22, 0, 'mybatis-data')
    insertEdge.run('method:markRead', 'method:updateStatus', 'calls', null, 31, 0, 'tree-sitter')
    write.close()
    const db = openGraph(root)
    const result = impact(db, { operation: 'impact', projectRoot: root, symbol: 'order_status', depth: 5, limit: 20 }, (origin, depth) => walkImpact(db, origin, depth, 100))
    expect(result.subject).toMatchObject({ kind: 'column', name: 'order_status' })
    expect(result.entries.map(entry => entry.node.name)).toEqual(expect.arrayContaining([
      'findById', 'updateStatus', 'finish', 'finish#wrapper', 'markRead',
    ]))
    const byName = (name: string) => result.entries.find(entry => entry.node.name === name)!
    expect(byName('findById')).toMatchObject({ via: 'reads', edge: { kind: 'reads', metadata: { certainty: 'certain', branch: 'always' } } })
    expect(byName('updateStatus')).toMatchObject({ via: 'writes', edge: { kind: 'writes', metadata: { certainty: 'certain' } } })
    expect(byName('finish#wrapper')).toMatchObject({ via: 'writes', edge: { kind: 'writes', metadata: { certainty: 'possible' } } })
    expect(byName('finish')).toMatchObject({ via: 'calls' })
    expect(byName('markRead')).toMatchObject({ via: 'calls' })
    db.close()
  })
})
