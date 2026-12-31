import { describe, expect, it } from 'vitest'
import type { GraphEdge, GraphNode } from '../src/resolve.ts'
import { extractMyBatisData } from '../src/mybatis.ts'
import type { MyBatisSource } from '../src/mybatis.ts'
import type { SqlDatabaseConfig } from '../src/sql-config.ts'

const MULTI_CONFIG: SqlDatabaseConfig = {
  rules: [
    { database: 'shop', dialect: 'mysql', include: ['shop/**'] },
    { database: 'report', dialect: 'postgres', include: ['report/**'] },
  ],
  defaultDatabase: 'default',
}

function codeNode(path: string, kind: string, name: string, line = 1): GraphNode {
  return {
    id: `${path}:${line}:0`, kind, name,
    qualifiedName: `${path}::${name}`,
    filePath: path, language: path.endsWith('.java') ? 'java' : 'unknown',
    startLine: line, endLine: line, startColumn: 0, endColumn: 0,
    isExported: true, isTest: false, isAsync: false, isStatic: false, isAbstract: false,
    visibility: null, signature: null, docstring: null, typeParameters: [], decorators: [], updatedAt: 0,
  }
}

const SHOP_SCHEMA: MyBatisSource = {
  path: 'shop/schema.sql', language: 'sql', text: [
    'CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64));',
    'SELECT id, name FROM users;',
    'UPDATE users SET name = ? WHERE id = ?;',
  ].join('\n'),
}
const REPORT_SCHEMA: MyBatisSource = {
  path: 'report/schema.sql', language: 'sql', text: [
    'CREATE TABLE users (id BIGINT PRIMARY KEY, email VARCHAR(128));',
    'SELECT id, email FROM users;',
    'UPDATE users SET email = $1 WHERE id = $2;',
  ].join('\n'),
}

describe('MyBatis multi-database extraction', () => {
  it('isolates same-named tables, columns, DDL and statement edges per database group', () => {
    const data = extractMyBatisData([SHOP_SCHEMA, REPORT_SCHEMA], [], 99, MULTI_CONFIG)
    const ids = data.nodes.map(node => node.id)
    expect(ids).toEqual(expect.arrayContaining([
      'table:shop:users', 'column:shop:users.id', 'column:shop:users.name',
      'table:report:users', 'column:report:users.id', 'column:report:users.email',
    ]))
    expect(ids).not.toContain('table:users')
    expect(ids).not.toContain('column:shop:users.email')
    expect(ids).not.toContain('column:report:users.name')
    expect(ids.filter(id => id === 'table:shop:users' || id === 'table:report:users')).toHaveLength(2)

    const tables = data.nodes.filter(node => node.kind === 'table')
    expect(tables.map(node => node.qualifiedName).sort()).toEqual(['users', 'users'])
    expect(tables.every(node => node.name === 'users')).toBe(true)
    expect(data.nodes.find(node => node.id === 'table:shop:users')?.qualifiedName).toBe('users')
    expect(data.nodes.find(node => node.id === 'table:report:users')?.qualifiedName).toBe('users')

    const columns = data.nodes.filter(node => node.kind === 'column')
    expect(columns.length).toBeGreaterThan(0)
    for (const column of columns) {
      expect(column.id).toMatch(/^column:(shop|report):users\./)
      expect(column.qualifiedName).toBe(`column:users.${column.name}`)
      expect(column.qualifiedName).not.toMatch(/shop|report/)
    }
    expect(data.nodes.find(node => node.id === 'column:shop:users.name')?.qualifiedName).toBe('column:users.name')
    expect(data.nodes.find(node => node.id === 'column:report:users.email')?.qualifiedName).toBe('column:users.email')

    const defines = data.edges.filter(edge => edge.kind === 'defines')
    const definesFor = (database: string) => defines.filter(edge => edge.source === `table:${database}:users`).map(edge => edge.target).sort()
    expect(definesFor('shop')).toEqual(['column:shop:users.id', 'column:shop:users.name'])
    expect(definesFor('report')).toEqual(['column:report:users.email', 'column:report:users.id'])
    for (const edge of defines) {
      const database = edge.source.split(':')[1]!
      expect(edge.target.startsWith(`column:${database}:users.`)).toBe(true)
      expect(edge.metadata?.database).toBe(database)
    }

    const shopSelect = data.nodes.find(node => node.id === 'statement:shop/schema.sql#sql:1')!
    const reportSelect = data.nodes.find(node => node.id === 'statement:report/schema.sql#sql:1')!
    expect(shopSelect).toBeDefined()
    expect(reportSelect).toBeDefined()
    for (const statementId of [shopSelect.id, 'statement:shop/schema.sql#sql:2']) {
      const targets = data.edges.filter(edge => edge.source === statementId && (edge.kind === 'reads' || edge.kind === 'writes')).map(edge => edge.target)
      expect(targets.length).toBeGreaterThan(0)
      expect(targets.every(target => target.includes(':shop:'))).toBe(true)
    }
    for (const statementId of [reportSelect.id, 'statement:report/schema.sql#sql:2']) {
      const targets = data.edges.filter(edge => edge.source === statementId && (edge.kind === 'reads' || edge.kind === 'writes')).map(edge => edge.target)
      expect(targets.length).toBeGreaterThan(0)
      expect(targets.every(target => target.includes(':report:'))).toBe(true)
    }
    const shopReads = data.edges.filter(edge => edge.source === shopSelect.id && edge.kind === 'reads')
    const readTarget = (edges: readonly GraphEdge[], target: string) => edges.find(edge => edge.target === target)
    expect(readTarget(shopReads, 'column:shop:users.name')?.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'mysql' })
    expect(readTarget(shopReads, 'table:shop:users')?.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'mysql' })
    const reportReads = data.edges.filter(edge => edge.source === reportSelect.id && edge.kind === 'reads')
    expect(readTarget(reportReads, 'column:report:users.email')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })
    expect(readTarget(reportReads, 'table:report:users')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })
    const shopWrites = data.edges.filter(edge => edge.source === 'statement:shop/schema.sql#sql:2' && edge.kind === 'writes')
    expect(readTarget(shopWrites, 'column:shop:users.name')?.metadata).toMatchObject({ database: 'shop', dialect: 'mysql' })
    const reportWrites = data.edges.filter(edge => edge.source === 'statement:report/schema.sql#sql:2' && edge.kind === 'writes')
    expect(readTarget(reportWrites, 'column:report:users.email')?.metadata).toMatchObject({ database: 'report', dialect: 'postgres' })
  })

  it('parses real PostgreSQL SQL in the report group with PG-specific reads/writes and no cross-group leakage', () => {
    const reportSchema: MyBatisSource = {
      path: 'report/pg-schema.sql', language: 'sql', text: [
        'CREATE TABLE "public"."customers" (id bigserial PRIMARY KEY, "email" varchar(128), tier smallint DEFAULT 1);',
        'CREATE TABLE invoices (id bigserial PRIMARY KEY, customer_id bigint, amount numeric(12, 2), status varchar(16));',
      ].join('\n'),
    }
    const reportMapper: MyBatisSource = {
      path: 'report/mappers/InvoiceMapper.xml', language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="report.InvoiceMapper">',
        '  <insert id="upsert">',
        '    INSERT INTO invoices (id, customer_id, amount, status) VALUES ($1, $2, $3, $4)',
        '    ON CONFLICT (id) DO UPDATE SET amount = EXCLUDED.amount, status = EXCLUDED.status RETURNING id, amount',
        '  </insert>',
        '  <select id="search">SELECT i.id, i.amount::text AS amount_text, c.email FROM invoices i JOIN "public"."customers" c ON c.id = i.customer_id WHERE c.email ILIKE $1 AND i.status = $2 FETCH FIRST 10 ROWS ONLY</select>',
        '</mapper>',
      ].join('\n'),
    }
    const shopSchema: MyBatisSource = {
      path: 'shop/schema.sql', language: 'sql', text: 'CREATE TABLE invoices (id BIGINT PRIMARY KEY, total BIGINT);',
    }
    const data = extractMyBatisData([shopSchema, reportSchema, reportMapper], [], 100, MULTI_CONFIG)
    expect(data.nodes.some(node => node.id === 'table:shop:invoices')).toBe(true)
    expect(data.nodes.some(node => node.id === 'table:report:invoices')).toBe(true)
    expect(data.nodes.some(node => node.id === 'column:report:invoices.amount')).toBe(true)
    expect(data.nodes.some(node => node.id === 'column:shop:invoices.total')).toBe(true)
    expect(data.nodes.some(node => node.id === 'column:shop:invoices.amount')).toBe(false)
    expect(data.nodes.some(node => node.id === 'table:report:customers')).toBe(true)
    expect(data.nodes.some(node => node.id === 'column:report:customers.email')).toBe(true)

    const upsert = data.nodes.find(node => node.kind === 'statement' && node.filePath === 'report/mappers/InvoiceMapper.xml' && node.name === 'upsert')!
    const upsertEdges = data.edges.filter(edge => edge.source === upsert.id && (edge.kind === 'reads' || edge.kind === 'writes'))
    const targets = (kind: 'reads' | 'writes') => upsertEdges.filter(edge => edge.kind === kind).map(edge => edge.target).sort()
    expect(targets('writes')).toEqual([
      'column:report:invoices.amount',
      'column:report:invoices.customer_id',
      'column:report:invoices.id',
      'column:report:invoices.status',
      'table:report:invoices',
    ])
    expect(targets('reads')).toEqual([
      'column:report:invoices.amount',
      'column:report:invoices.id',
      'column:report:invoices.status',
    ])
    for (const edge of upsertEdges) expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })

    const search = data.nodes.find(node => node.kind === 'statement' && node.filePath === 'report/mappers/InvoiceMapper.xml' && node.name === 'search')!
    const searchEdges = data.edges.filter(edge => edge.source === search.id && (edge.kind === 'reads' || edge.kind === 'writes'))
    expect(searchEdges.every(edge => edge.kind === 'reads')).toBe(true)
    expect(searchEdges.map(edge => edge.target).sort()).toEqual([
      'column:report:customers.email',
      'column:report:customers.id',
      'column:report:invoices.amount',
      'column:report:invoices.customer_id',
      'column:report:invoices.id',
      'column:report:invoices.status',
      'table:report:customers',
      'table:report:invoices',
    ])
    for (const edge of searchEdges) expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })

    // PG-specific tokens never become column nodes, and report edges never touch shop nodes.
    const reportColumns = data.nodes.filter(node => node.kind === 'column' && node.id.startsWith('column:report:')).map(node => node.name)
    for (const fake of ['excluded', 'do', 'conflict', 'returning', 'first', 'only', 'ilike', '$1', '$2', 'amount_text', 'text']) {
      expect(reportColumns, fake).not.toContain(fake)
    }
    const reportStatementIds = new Set(data.nodes.filter(node => node.kind === 'statement' && node.filePath.startsWith('report/')).map(node => node.id))
    expect(data.edges.filter(edge => reportStatementIds.has(edge.source) && ['reads', 'writes', 'defines'].includes(edge.kind)).every(edge => !edge.target.includes(':shop:'))).toBe(true)
    expect(data.edges.filter(edge => edge.source === 'table:report:invoices' && edge.kind === 'defines').every(edge => edge.target.startsWith('column:report:'))).toBe(true)
  })

  it('keeps DDL add/drop/rename state independent for same-named tables across groups', () => {
    const shopDdl: MyBatisSource = {
      path: 'shop/V1__ddl.sql', language: 'sql', text: [
        'CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64), legacy VARCHAR(8));',
        'ALTER TABLE users DROP COLUMN name;',
        'ALTER TABLE users ADD COLUMN shop_only VARCHAR(16);',
      ].join('\n'),
    }
    const reportDdl: MyBatisSource = {
      path: 'report/V1__ddl.sql', language: 'sql', text: [
        'CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64), email VARCHAR(128));',
        'ALTER TABLE users ADD COLUMN report_only VARCHAR(16);',
        'SELECT id, name, email, report_only FROM users;',
      ].join('\n'),
    }
    const data = extractMyBatisData([shopDdl, reportDdl], [], 7, MULTI_CONFIG)
    const columnsOf = (database: string) => data.nodes.filter(node => node.kind === 'column' && node.id.startsWith(`column:${database}:users.`)).map(node => node.name).sort()
    expect(columnsOf('shop')).toEqual(['id', 'legacy', 'shop_only'])
    expect(columnsOf('report')).toEqual(['email', 'id', 'name', 'report_only'])
    expect(data.nodes.some(node => node.id === 'column:shop:users.name')).toBe(false)
    const reportName = data.nodes.find(node => node.id === 'column:report:users.name')!
    expect(reportName).toBeDefined()
    expect(reportName.decorators).toContain('ddl')
    expect(data.nodes.find(node => node.id === 'column:report:users.report_only')?.decorators).toContain('ddl')
    const reportSelect = data.nodes.find(node => node.id === 'statement:report/V1__ddl.sql#sql:1')!
    expect(data.edges.some(edge => edge.source === reportSelect.id && edge.target === 'column:report:users.name' && edge.kind === 'reads')).toBe(true)
    expect(data.edges.some(edge => edge.source === reportSelect.id && edge.target.includes(':shop:'))).toBe(false)
  })

  it('routes Java annotations and XML statements through their own path resolution and dialect', () => {
    const shopMapperPath = 'shop/ShopMapper.java'
    const shopMapper: MyBatisSource = {
      path: shopMapperPath, language: 'java', text: [
        'package shop;',
        'public interface ShopMapper {',
        '  @Select("SELECT id, name FROM users WHERE id = #{id}")',
        '  String findName(Long id);',
        '}',
      ].join('\n'),
    }
    const reportMapperPath = 'report/ReportMapper.java'
    const reportMapper: MyBatisSource = {
      path: reportMapperPath, language: 'java', text: [
        'package report;',
        'public interface ReportMapper {',
        '  @Select("SELECT id, email FROM users WHERE id = #{id}")',
        '  String findEmail(Long id);',
        '}',
      ].join('\n'),
    }
    const reportXmlPath = 'report/mapper/UserMapper.xml'
    const reportXml: MyBatisSource = {
      path: reportXmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="report.ReportMapper">',
        '  <select id="findEmail" resultType="report.User">SELECT id, email FROM users WHERE id = #{id}</select>',
        '  <select id="byTable">SELECT id FROM ${tableName} WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const existing = [
      codeNode(shopMapperPath, 'method', 'findName', 4),
      codeNode(reportMapperPath, 'method', 'findEmail', 4),
    ]
    const shopSchemaSmall: MyBatisSource = {
      path: 'shop/schema.sql', language: 'sql', text: 'CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64));',
    }
    const reportSchemaSmall: MyBatisSource = {
      path: 'report/schema.sql', language: 'sql', text: 'CREATE TABLE users (id BIGINT PRIMARY KEY, email VARCHAR(128));',
    }
    const data = extractMyBatisData([shopSchemaSmall, reportSchemaSmall, shopMapper, reportMapper, reportXml], existing, 11, MULTI_CONFIG)
    const shopStatement = data.nodes.find(node => node.kind === 'statement' && node.filePath === shopMapperPath && node.name === 'findName')!
    const reportStatement = data.nodes.find(node => node.kind === 'statement' && node.filePath === reportMapperPath && node.name === 'findEmail')!
    const xmlStatement = data.nodes.find(node => node.kind === 'statement' && node.filePath === reportXmlPath && node.name === 'findEmail')!
    expect(shopStatement.id).toBe(`statement:${shopMapperPath}#annotation:Select:ShopMapper.findName:3`)
    expect(reportStatement.id).toBe(`statement:${reportMapperPath}#annotation:Select:ReportMapper.findEmail:3`)
    const edge = (statementId: string, target: string) => data.edges.find(e => e.source === statementId && e.target === target && e.kind === 'reads')
    expect(edge(shopStatement.id, 'column:shop:users.name')?.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'mysql' })
    expect(edge(shopStatement.id, 'column:report:users.email')).toBeUndefined()
    expect(edge(reportStatement.id, 'column:report:users.email')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })
    expect(edge(reportStatement.id, 'column:shop:users.name')).toBeUndefined()
    expect(edge(xmlStatement.id, 'column:report:users.email')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })
    const dynamicGap = data.gaps.find(gap => gap.kind === 'dynamic_table_name' && gap.filePath === reportXmlPath)!
    expect(dynamicGap).toMatchObject({ database: 'report', dialect: 'postgres' })
  })

  it('attaches database and dialect to every gap producer from its owning source', () => {
    const shopView: MyBatisSource = { path: 'shop/gaps.sql', language: 'sql', text: 'CREATE VIEW v_users AS SELECT id FROM users;' }
    const reportBroken: MyBatisSource = { path: 'report/broken.sql', language: 'sql', text: "SELECT id FROM users WHERE name = 'unterminated" }
    const entityPath = 'report/entity/BrokenEntity.java'
    const brokenEntity: MyBatisSource = {
      path: entityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName(TABLE_NAME)',
        'public class BrokenEntity {',
        '  private Long id;',
        '}',
      ].join('\n'),
    }
    const constMapperPath = 'report/ConstMapper.java'
    const constMapper: MyBatisSource = {
      path: constMapperPath, language: 'java', text: [
        'package report; public interface ConstMapper {',
        '  @Select(SQL_TEXT)',
        '  int countAll();',
        '}',
      ].join('\n'),
    }
    const servicePath = 'shop/BrokenService.java'
    const brokenService: MyBatisSource = {
      path: servicePath, language: 'java', text: [
        'package shop;',
        'public class BrokenService {',
        '  public void run() {',
        '    LambdaQueryWrapper<Missing> q = new LambdaQueryWrapper<>();',
        '    q.eq(Missing::getId, 1L);',
        '  }',
        '}',
      ].join('\n'),
    }
    const data = extractMyBatisData([shopView, reportBroken, brokenEntity, constMapper, brokenService], [], 3, MULTI_CONFIG)
    expect(data.gaps.length).toBeGreaterThan(0)
    for (const gap of data.gaps) {
      expect(gap.database).toBeTruthy()
      expect(['mysql', 'generic', 'postgres']).toContain(gap.dialect)
    }
    const findGap = (kind: string, filePath: string) => data.gaps.find(gap => gap.kind === kind && gap.filePath === filePath)
    expect(findGap('unsupported_sql_statement', 'shop/gaps.sql')).toMatchObject({ database: 'shop', dialect: 'mysql' })
    expect(findGap('sql_syntax_error', 'report/broken.sql') ?? findGap('sql_parse_error', 'report/broken.sql')).toMatchObject({ database: 'report', dialect: 'postgres' })
    expect(findGap('entity_table_constant', entityPath)).toMatchObject({ database: 'report', dialect: 'postgres' })
    expect(findGap('annotation_sql_constant', constMapperPath)).toMatchObject({ database: 'report', dialect: 'postgres' })
    expect(findGap('wrapper_unknown_table', servicePath)).toMatchObject({ database: 'shop', dialect: 'mysql' })
    expect(findGap('missing_java_method', servicePath)).toMatchObject({ database: 'shop', dialect: 'mysql' })
  })

  it('routes unmatched sources to defaultDatabase with the generic dialect', () => {
    const unmatched: MyBatisSource = {
      path: 'misc/extra.sql', language: 'sql', text: [
        'CREATE TABLE extra (id BIGINT PRIMARY KEY, flag VARCHAR(8));',
        'SELECT id, flag FROM extra;',
      ].join('\n'),
    }
    const data = extractMyBatisData([unmatched], [], 5, MULTI_CONFIG)
    const ids = data.nodes.map(node => node.id)
    expect(ids).toEqual(expect.arrayContaining(['table:default:extra', 'column:default:extra.id', 'column:default:extra.flag']))
    expect(ids.some(id => id.includes(':shop:') || id.includes(':report:'))).toBe(false)
    const statement = data.nodes.find(node => node.kind === 'statement')!
    expect(statement.id).toBe('statement:misc/extra.sql#sql:1')
    const read = data.edges.find(edge => edge.source === statement.id && edge.target === 'column:default:extra.flag' && edge.kind === 'reads')!
    expect(read.metadata).toMatchObject({ certainty: 'certain', database: 'default', dialect: 'generic' })
  })

  it('defaults to the default database and generic dialect when no sqlConfig is supplied', () => {
    const plain: MyBatisSource = {
      path: 'db/plain.sql', language: 'sql', text: [
        'CREATE TABLE plain (id BIGINT PRIMARY KEY, label VARCHAR(16));',
        'SELECT id, label FROM plain;',
      ].join('\n'),
    }
    const data = extractMyBatisData([plain], [], 1)
    const ids = data.nodes.map(node => node.id)
    expect(ids).toEqual(expect.arrayContaining(['table:default:plain', 'column:default:plain.label']))
    const statement = data.nodes.find(node => node.kind === 'statement')!
    expect(data.edges.find(edge => edge.source === statement.id && edge.target === 'column:default:plain.label')?.metadata).toMatchObject({ database: 'default', dialect: 'generic' })
  })
})

const USER_ENTITY_PATH = 'shared/entity/User.java'
const USER_ENTITY: MyBatisSource = {
  path: USER_ENTITY_PATH, language: 'java', text: [
    'package shared.entity;',
    '@TableName("users")',
    'public class User {',
    '  @TableId("id")',
    '  private Long id;',
    '  private String name;',
    '  private String email;',
    '}',
  ].join('\n'),
}

function userNodes(infoPath = USER_ENTITY_PATH, className = 'User'): GraphNode[] {
  return [
    codeNode(infoPath, 'class', className, 3),
    codeNode(infoPath, 'field', 'id', 5),
    codeNode(infoPath, 'field', 'name', 6),
    codeNode(infoPath, 'field', 'email', 7),
  ]
}

describe('MyBatis multi-database entity and mapper ownership', () => {
  it('maps one shared entity into every database group whose mappers reference it', () => {
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopUserMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const reportMapper: MyBatisSource = {
      path: 'report/ReportUserMapper.java', language: 'java', text: [
        'package report;',
        'public interface ReportUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const data = extractMyBatisData([USER_ENTITY, shopMapper, reportMapper], userNodes(), 21, MULTI_CONFIG)
    // Entity and field code nodes are never duplicated by the data layer.
    expect(data.nodes.filter(node => node.kind === 'class' || node.kind === 'field')).toEqual([])
    expect(data.nodes.filter(node => node.kind === 'table' && node.name === 'users').map(node => node.id).sort()).toEqual(['table:report:users', 'table:shop:users'])

    const classId = `${USER_ENTITY_PATH}:3:0`
    const fieldId = (_name: string, line: number) => `${USER_ENTITY_PATH}:${line}:0`
    const mapsFrom = (source: string) => data.edges.filter(edge => edge.kind === 'maps' && edge.source === source)
    const classMaps = mapsFrom(classId)
    expect(classMaps.map(edge => edge.target).sort()).toEqual(['table:report:users', 'table:shop:users'])
    for (const edge of classMaps) {
      const database = edge.target.split(':')[1]!
      expect(edge.metadata?.database).toBe(database)
    }
    const edgeFor = (source: string, target: string) => data.edges.find(edge => edge.kind === 'maps' && edge.source === source && edge.target === target)
    for (const field of [{ name: 'id', line: 5, source: 'annotation' }, { name: 'name', line: 6, source: 'convention' }, { name: 'email', line: 7, source: 'convention' }]) {
      const fieldMaps = mapsFrom(fieldId(field.name, field.line))
      expect(fieldMaps.map(edge => edge.target).sort()).toEqual([`column:report:users.${field.name}`, `column:shop:users.${field.name}`])
      for (const database of ['shop', 'report']) {
        expect(edgeFor(fieldId(field.name, field.line), `column:${database}:users.${field.name}`)?.metadata).toMatchObject({ source: field.source, database })
      }
    }
    expect(data.nodes.some(node => node.id.includes(':default:'))).toBe(false)
  })

  it('falls back to the entity Java path database group when no mapper references it', () => {
    const reportEntityPath = 'report/entity/ReportUser.java'
    const reportEntity: MyBatisSource = {
      path: reportEntityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName("users")',
        'public class ReportUser {',
        '  private Long id;',
        '  private String email;',
        '}',
      ].join('\n'),
    }
    const existing = [
      codeNode(reportEntityPath, 'class', 'ReportUser', 3),
      codeNode(reportEntityPath, 'field', 'id', 4),
      codeNode(reportEntityPath, 'field', 'email', 5),
    ]
    const data = extractMyBatisData([reportEntity], existing, 17, MULTI_CONFIG)
    expect(data.nodes.filter(node => node.kind === 'table').map(node => node.id)).toEqual(['table:report:users'])
    const classMaps = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${reportEntityPath}:3:0`)
    expect(classMaps.map(edge => edge.target)).toEqual(['table:report:users'])
    expect(classMaps[0]?.metadata).toMatchObject({ source: 'annotation', database: 'report' })
    const emailMaps = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${reportEntityPath}:5:0`)
    expect(emailMaps.map(edge => edge.target)).toEqual(['column:report:users.email'])
    expect(emailMaps[0]?.metadata).toMatchObject({ source: 'convention', database: 'report' })
    expect(data.edges.some(edge => edge.target.includes(':shop:') || edge.target.includes(':default:'))).toBe(false)
  })

  it('scopes XML resultMap field mappings to the XML mapper database group', () => {
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopUserMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const reportXml: MyBatisSource = {
      path: 'report/mapper/UserMapper.xml', language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="report.ReportUserMapper">',
        '  <resultMap id="ReportUserMap" type="shared.entity.User">',
        '    <id column="id" property="id"/>',
        '    <result column="contact_email" property="email"/>',
        '  </resultMap>',
        '  <select id="findByEmail" resultMap="ReportUserMap">SELECT id, contact_email FROM users WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const data = extractMyBatisData([USER_ENTITY, shopMapper, reportXml], userNodes(), 23, MULTI_CONFIG)
    const emailFieldId = `${USER_ENTITY_PATH}:7:0`
    const resultMapEdge = data.edges.find(edge => edge.kind === 'maps' && edge.source === emailFieldId && edge.target === 'column:report:users.contact_email')
    expect(resultMapEdge?.metadata).toMatchObject({ source: 'resultMap', resultMap: 'ReportUserMap', database: 'report' })
    const resultMapEdges = data.edges.filter(edge => edge.kind === 'maps' && edge.metadata?.source === 'resultMap')
    expect(resultMapEdges.length).toBeGreaterThan(0)
    expect(resultMapEdges.every(edge => edge.target.startsWith('column:report:'))).toBe(true)
    expect(data.nodes.some(node => node.id === 'column:shop:users.contact_email')).toBe(false)
    expect(data.edges.some(edge => edge.kind === 'maps' && edge.target === 'column:shop:users.contact_email')).toBe(false)
    // The shared entity is still mapped into both groups through its conventions.
    expect(data.edges.some(edge => edge.kind === 'maps' && edge.source === emailFieldId && edge.target === 'column:shop:users.email')).toBe(true)
    expect(data.edges.some(edge => edge.kind === 'maps' && edge.source === emailFieldId && edge.target === 'column:report:users.email')).toBe(true)
    const statement = data.nodes.find(node => node.kind === 'statement' && node.filePath === 'report/mapper/UserMapper.xml')!
    expect(data.edges.find(edge => edge.source === statement.id && edge.target === 'column:report:users.contact_email' && edge.kind === 'reads')?.metadata).toMatchObject({ database: 'report', dialect: 'postgres' })
    expect(data.edges.some(edge => edge.source === statement.id && edge.target.includes(':shop:'))).toBe(false)
  })

  it('maps the entity into the XML group through the namespace mapper interface BaseMapper generic', () => {
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopUserMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const reportXml: MyBatisSource = {
      path: 'report/mapper/ShopUserMapper.xml', language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="shop.ShopUserMapper">',
        '  <select id="findById">SELECT id FROM users WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const data = extractMyBatisData([USER_ENTITY, shopMapper, reportXml], userNodes(), 29, MULTI_CONFIG)
    const classTargets = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${USER_ENTITY_PATH}:3:0`).map(edge => edge.target).sort()
    expect(classTargets).toEqual(['table:report:users', 'table:shop:users'])
  })

  it('attributes Wrapper statements to the declaring Java file database group', () => {
    const orderPath = 'shop/entity/Order.java'
    const orderEntity: MyBatisSource = {
      path: orderPath, language: 'java', text: [
        'package shop.entity;',
        '@TableName("orders")',
        'public class Order {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String status;',
        '}',
      ].join('\n'),
    }
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopOrderMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopOrderMapper extends BaseMapper<Order> {',
        '}',
      ].join('\n'),
    }
    const servicePath = 'report/ReportOrderService.java'
    const reportService: MyBatisSource = {
      path: servicePath, language: 'java', text: [
        'package report;',
        'public class ReportOrderService {',
        '  private ShopOrderMapper orderMapper;',
        '  public int listActive() {',
        '    LambdaQueryWrapper<Order> q = new LambdaQueryWrapper<>();',
        '    q.eq(Order::getStatus, "PAID");',
        '    return orderMapper.selectCount(q);',
        '  }',
        '}',
      ].join('\n'),
    }
    const reportSchema: MyBatisSource = {
      path: 'report/schema.sql', language: 'sql', text: 'CREATE TABLE orders (id BIGINT PRIMARY KEY, status VARCHAR(16));',
    }
    const existing = [
      codeNode(orderPath, 'class', 'Order', 3),
      codeNode(orderPath, 'field', 'id', 5),
      codeNode(orderPath, 'field', 'status', 6),
      codeNode(servicePath, 'class', 'ReportOrderService', 2),
      codeNode(servicePath, 'method', 'listActive', 4),
    ]
    const data = extractMyBatisData([orderEntity, shopMapper, reportService, reportSchema], existing, 31, MULTI_CONFIG)
    const wrapperId = `statement:${servicePath}#wrapper:ReportOrderService.listActive:1`
    const wrapper = data.nodes.find(node => node.id === wrapperId)
    expect(wrapper).toBeDefined()
    expect(wrapper?.name).toBe('listActive#wrapper')
    const reportColumn = data.edges.find(edge => edge.source === wrapperId && edge.target === 'column:report:orders.status' && edge.kind === 'reads')
    expect(reportColumn?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })
    expect(data.edges.find(edge => edge.source === wrapperId && edge.target === 'table:report:orders' && edge.kind === 'reads')).toBeDefined()
    expect(data.edges.some(edge => edge.source === wrapperId && edge.target.includes(':shop:'))).toBe(false)
    // The mapper field type references the shop mapper's entity in the declaring report group too.
    const statusFieldId = `${orderPath}:6:0`
    const statusTargets = data.edges.filter(edge => edge.kind === 'maps' && edge.source === statusFieldId).map(edge => edge.target)
    expect(statusTargets).toEqual(expect.arrayContaining(['column:shop:orders.status', 'column:report:orders.status']))
  })
})

describe('MyBatis multi-database review regressions', () => {
  it('keeps entity maps out of a Wrapper-only group while keeping wrapper statement table and column nodes', () => {
    const orderPath = 'shop/entity/Order.java'
    const orderEntity: MyBatisSource = {
      path: orderPath, language: 'java', text: [
        'package shop.entity;',
        '@TableName("orders")',
        'public class Order {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String status;',
        '}',
      ].join('\n'),
    }
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopOrderMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopOrderMapper extends BaseMapper<Order> {',
        '}',
      ].join('\n'),
    }
    const servicePath = 'report/ReportOrderService.java'
    const reportService: MyBatisSource = {
      path: servicePath, language: 'java', text: [
        'package report;',
        'public class ReportOrderService {',
        '  public int listActive() {',
        '    LambdaQueryWrapper<Order> q = new LambdaQueryWrapper<>();',
        '    q.eq(Order::getStatus, "PAID");',
        '    return 1;',
        '  }',
        '  public int listAll() {',
        '    LambdaQueryWrapper<Order> q = new LambdaQueryWrapper<>();',
        '    return 1;',
        '  }',
        '}',
      ].join('\n'),
    }
    const existing = [
      codeNode(orderPath, 'class', 'Order', 3),
      codeNode(orderPath, 'field', 'id', 5),
      codeNode(orderPath, 'field', 'status', 6),
      codeNode(servicePath, 'class', 'ReportOrderService', 2),
      codeNode(servicePath, 'method', 'listActive', 3),
      codeNode(servicePath, 'method', 'listAll', 8),
    ]
    const data = extractMyBatisData([orderEntity, shopMapper, reportService], existing, 41, MULTI_CONFIG)
    const activeId = `statement:${servicePath}#wrapper:ReportOrderService.listActive:1`
    const allId = `statement:${servicePath}#wrapper:ReportOrderService.listAll:1`
    expect(data.nodes.find(node => node.id === activeId)).toBeDefined()
    expect(data.nodes.find(node => node.id === allId)).toBeDefined()
    expect(data.edges.find(edge => edge.source === activeId && edge.target === 'column:report:orders.status' && edge.kind === 'reads')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })
    expect(data.edges.find(edge => edge.source === activeId && edge.target === 'table:report:orders' && edge.kind === 'reads')).toBeDefined()
    expect(data.edges.some(edge => edge.source === activeId && edge.target.includes(':shop:'))).toBe(false)
    // A Wrapper with no column arguments still carries a table read to an existing table node.
    expect(data.edges.find(edge => edge.source === allId && edge.target === 'table:report:orders' && edge.kind === 'reads')).toBeDefined()
    expect(data.nodes.some(node => node.id === 'table:report:orders')).toBe(true)
    expect(data.nodes.some(node => node.id === 'column:report:orders.status')).toBe(true)
    // The report group is not a mapper owner of Order: no entity maps edges or entity-only columns leak there.
    expect(data.nodes.some(node => node.id === 'column:report:orders.id')).toBe(false)
    expect(data.edges.filter(edge => edge.kind === 'maps' && edge.target.includes(':report:'))).toEqual([])
    expect(data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${orderPath}:3:0`).map(edge => edge.target)).toEqual(['table:shop:orders'])
    expect(data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${orderPath}:6:0`).map(edge => edge.target)).toEqual(['column:shop:orders.status'])
  })

  it('binds same-simple-name entities to their own database group without cross-group leakage', () => {
    const shopEntityPath = 'shop/entity/User.java'
    const shopEntity: MyBatisSource = {
      path: shopEntityPath, language: 'java', text: [
        'package shop.entity;',
        '@TableName("users")',
        'public class User {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String name;',
        '}',
      ].join('\n'),
    }
    const reportEntityPath = 'report/entity/User.java'
    const reportEntity: MyBatisSource = {
      path: reportEntityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName("users")',
        'public class User {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String email;',
        '}',
      ].join('\n'),
    }
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopUserMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopUserMapper extends BaseMapper<User> {',
        '  User findOne(Long id);',
        '}',
      ].join('\n'),
    }
    const reportMapper: MyBatisSource = {
      path: 'report/mapper/ReportUserMapper.java', language: 'java', text: [
        'package report.mapper;',
        'import report.entity.User;',
        'public interface ReportUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const shopXmlPath = 'shop/mapper/ShopUserMapper.xml'
    const shopXml: MyBatisSource = {
      path: shopXmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="shop.ShopUserMapper">',
        '  <resultMap id="ShopUserMap" type="User">',
        '    <id column="id" property="id"/>',
        '    <result column="name" property="name"/>',
        '  </resultMap>',
        '  <select id="findOne" resultMap="ShopUserMap">SELECT id, name FROM users WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const reportXmlPath = 'report/mapper/ReportUserMapper.xml'
    const reportXml: MyBatisSource = {
      path: reportXmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="report.mapper.ReportUserMapper">',
        '  <resultMap id="ReportUserMap" type="User">',
        '    <id column="id" property="id"/>',
        '    <result column="email" property="email"/>',
        '  </resultMap>',
        '  <select id="findAll" resultMap="ReportUserMap">SELECT id, email FROM users</select>',
        '</mapper>',
      ].join('\n'),
    }
    const existing = [
      codeNode(shopEntityPath, 'class', 'User', 3),
      codeNode(shopEntityPath, 'field', 'id', 5),
      codeNode(shopEntityPath, 'field', 'name', 6),
      codeNode(reportEntityPath, 'class', 'User', 3),
      codeNode(reportEntityPath, 'field', 'id', 5),
      codeNode(reportEntityPath, 'field', 'email', 6),
    ]
    const data = extractMyBatisData([shopEntity, reportEntity, shopMapper, reportMapper, shopXml, reportXml], existing, 43, MULTI_CONFIG)
    const shopClassId = `${shopEntityPath}:3:0`
    const reportClassId = `${reportEntityPath}:3:0`
    const shopNameId = `${shopEntityPath}:6:0`
    const reportEmailId = `${reportEntityPath}:6:0`
    const mapsFrom = (source: string) => data.edges.filter(edge => edge.kind === 'maps' && edge.source === source)
    expect(mapsFrom(shopClassId).map(edge => edge.target)).toEqual(['table:shop:users'])
    expect(mapsFrom(reportClassId).map(edge => edge.target)).toEqual(['table:report:users'])
    const shopNameTargets = mapsFrom(shopNameId).map(edge => edge.target)
    const reportEmailTargets = mapsFrom(reportEmailId).map(edge => edge.target)
    expect(shopNameTargets.length).toBeGreaterThan(0)
    expect(shopNameTargets.every(target => target === 'column:shop:users.name')).toBe(true)
    expect(reportEmailTargets.length).toBeGreaterThan(0)
    expect(reportEmailTargets.every(target => target === 'column:report:users.email')).toBe(true)
    expect(mapsFrom(shopClassId).every(edge => !edge.target.includes(':report:'))).toBe(true)
    expect(mapsFrom(reportClassId).every(edge => !edge.target.includes(':shop:'))).toBe(true)
    expect(mapsFrom(shopNameId).every(edge => !edge.target.includes(':report:'))).toBe(true)
    expect(mapsFrom(reportEmailId).every(edge => !edge.target.includes(':shop:'))).toBe(true)
    // resultMap field mappings resolve the qualified/simple type inside the XML's own group.
    const resultMapEdges = data.edges.filter(edge => edge.kind === 'maps' && edge.metadata?.source === 'resultMap')
    expect(resultMapEdges.some(edge => edge.source === shopNameId && edge.target === 'column:shop:users.name' && edge.metadata?.resultMap === 'ShopUserMap')).toBe(true)
    expect(resultMapEdges.some(edge => edge.source === shopNameId && edge.target.includes(':report:'))).toBe(false)
    expect(resultMapEdges.some(edge => edge.source === reportEmailId && edge.target === 'column:report:users.email' && edge.metadata?.resultMap === 'ReportUserMap')).toBe(true)
    expect(resultMapEdges.some(edge => edge.source === reportEmailId && edge.target.includes(':shop:'))).toBe(false)
    expect(data.nodes.some(node => node.id === 'column:report:users.name')).toBe(false)
    expect(data.nodes.some(node => node.id === 'column:shop:users.email')).toBe(false)
  })

  it('attributes an entity to a mapper field typed to an XML-namespace-only mapper', () => {
    const entityPath = 'report/entity/ReportOrder.java'
    const entity: MyBatisSource = {
      path: entityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName("orders")',
        'public class ReportOrder {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String status;',
        '}',
      ].join('\n'),
    }
    const mapperPath = 'shop/mapper/ReportOrderMapper.java'
    const mapperInterface: MyBatisSource = {
      path: mapperPath, language: 'java', text: [
        'package shop.mapper;',
        'public interface ReportOrderMapper {',
        '}',
      ].join('\n'),
    }
    const xmlPath = 'shop/mapper/ReportOrderMapper.xml'
    const mapperXml: MyBatisSource = {
      path: xmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="shop.mapper.ReportOrderMapper">',
        '  <select id="findById" resultType="report.entity.ReportOrder">SELECT id, status FROM orders WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const servicePath = 'report/ReportOrderService.java'
    const service: MyBatisSource = {
      path: servicePath, language: 'java', text: [
        'package report;',
        'import shop.mapper.ReportOrderMapper;',
        'public class ReportOrderService {',
        '  private ReportOrderMapper reportOrderMapper;',
        '}',
      ].join('\n'),
    }
    const existing = [
      codeNode(entityPath, 'class', 'ReportOrder', 3),
      codeNode(entityPath, 'field', 'id', 5),
      codeNode(entityPath, 'field', 'status', 6),
    ]
    const data = extractMyBatisData([entity, mapperInterface, mapperXml, service], existing, 47, MULTI_CONFIG)
    const classMaps = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${entityPath}:3:0`).map(edge => edge.target).sort()
    expect(classMaps).toEqual(['table:report:orders', 'table:shop:orders'])
    const statusMaps = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${entityPath}:6:0`).map(edge => edge.target).sort()
    expect(statusMaps).toEqual(['column:report:orders.status', 'column:shop:orders.status'])
    // The shop ownership comes from the XML mapper source; the report ownership comes from the field type in the service.
    expect(data.edges.some(edge => edge.kind === 'maps' && edge.source === `${entityPath}:3:0` && edge.target === 'table:report:orders')).toBe(true)
  })

  it('attributes an entity through an annotation-only mapper field with a generic collection return', () => {
    const entityPath = 'shop/entity/Order.java'
    const entity: MyBatisSource = {
      path: entityPath, language: 'java', text: [
        'package shop.entity;',
        '@TableName("orders")',
        'public class Order {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String status;',
        '}',
      ].join('\n'),
    }
    const mapperPath = 'shop/OrderAnnotationMapper.java'
    const mapper: MyBatisSource = {
      path: mapperPath, language: 'java', text: [
        'package shop;',
        'import java.util.List;',
        'import shop.entity.Order;',
        'public interface OrderAnnotationMapper {',
        '  @Select("SELECT id, status FROM orders")',
        '  List<Order> findAll();',
        '}',
      ].join('\n'),
    }
    const servicePath = 'report/ReportOrderService.java'
    const service: MyBatisSource = {
      path: servicePath, language: 'java', text: [
        'package report;',
        'import shop.OrderAnnotationMapper;',
        'public class ReportOrderService {',
        '  private OrderAnnotationMapper orderAnnotationMapper;',
        '  public int count() {',
        '    return orderAnnotationMapper.findAll().size();',
        '  }',
        '}',
      ].join('\n'),
    }
    const existing = [
      codeNode(entityPath, 'class', 'Order', 3),
      codeNode(entityPath, 'field', 'id', 5),
      codeNode(entityPath, 'field', 'status', 6),
    ]
    const data = extractMyBatisData([entity, mapper, service], existing, 53, MULTI_CONFIG)
    const classMaps = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${entityPath}:3:0`).map(edge => edge.target).sort()
    expect(classMaps).toEqual(['table:report:orders', 'table:shop:orders'])
    const statusMaps = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${entityPath}:6:0`).map(edge => edge.target).sort()
    expect(statusMaps).toEqual(['column:report:orders.status', 'column:shop:orders.status'])
    expect(data.nodes.some(node => node.id === 'table:shop:list' || node.id === 'table:report:list')).toBe(false)
  })
  it('resolves a convention-only entity beside an annotated same-simple-name entity in the preferred group', () => {
    const shopEntityPath = 'shop/entity/User.java'
    const shopEntity: MyBatisSource = {
      path: shopEntityPath, language: 'java', text: [
        'package shop.entity;',
        '',
        'public class User {',
        '  private Long id;',
        '  private String name;',
        '}',
      ].join('\n'),
    }
    const reportEntityPath = 'report/entity/User.java'
    const reportEntity: MyBatisSource = {
      path: reportEntityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName("users")',
        'public class User {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String email;',
        '}',
      ].join('\n'),
    }
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopUserMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const reportMapper: MyBatisSource = {
      path: 'report/ReportUserMapper.java', language: 'java', text: [
        'package report;',
        'public interface ReportUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const shopXmlPath = 'shop/mapper/ShopUserMapper.xml'
    const shopXml: MyBatisSource = {
      path: shopXmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="shop.ShopUserMapper">',
        '  <resultMap id="ShopUserMap" type="User">',
        '    <id column="id" property="id"/>',
        '    <result column="name" property="name"/>',
        '  </resultMap>',
        '  <select id="findOne" resultMap="ShopUserMap">SELECT id, name FROM user WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const reportXmlPath = 'report/mapper/ReportUserMapper.xml'
    const reportXml: MyBatisSource = {
      path: reportXmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="report.ReportUserMapper">',
        '  <resultMap id="ReportUserMap" type="User">',
        '    <id column="id" property="id"/>',
        '    <result column="email" property="email"/>',
        '  </resultMap>',
        '  <select id="findAll" resultMap="ReportUserMap">SELECT id, email FROM users</select>',
        '</mapper>',
      ].join('\n'),
    }
    const existing = [
      codeNode(shopEntityPath, 'class', 'User', 3),
      codeNode(shopEntityPath, 'field', 'id', 4),
      codeNode(shopEntityPath, 'field', 'name', 5),
      codeNode(reportEntityPath, 'class', 'User', 3),
      codeNode(reportEntityPath, 'field', 'id', 5),
      codeNode(reportEntityPath, 'field', 'email', 6),
    ]
    const data = extractMyBatisData([shopEntity, reportEntity, shopMapper, reportMapper, shopXml, reportXml], existing, 59, MULTI_CONFIG)
    const mapsTargets = (source: string) =>
      [...new Set(data.edges.filter(edge => edge.kind === 'maps' && edge.source === source).map(edge => edge.target))].sort()
    expect(mapsTargets(`${shopEntityPath}:3:0`)).toEqual(['table:shop:user'])
    expect(mapsTargets(`${reportEntityPath}:3:0`)).toEqual(['table:report:users'])
    expect(mapsTargets(`${shopEntityPath}:4:0`)).toEqual(['column:shop:user.id'])
    expect(mapsTargets(`${shopEntityPath}:5:0`)).toEqual(['column:shop:user.name'])
    expect(mapsTargets(`${reportEntityPath}:5:0`)).toEqual(['column:report:users.id'])
    expect(mapsTargets(`${reportEntityPath}:6:0`)).toEqual(['column:report:users.email'])
    expect(data.nodes.some(node => node.id === 'table:shop:users')).toBe(false)
    expect(data.nodes.some(node => node.id.startsWith('column:shop:users.'))).toBe(false)
    expect(data.nodes.some(node => node.id === 'table:report:user')).toBe(false)
    expect(data.nodes.some(node => node.id.startsWith('column:report:user.'))).toBe(false)
    const resultMapEdges = data.edges.filter(edge => edge.kind === 'maps' && edge.metadata?.source === 'resultMap')
    expect(resultMapEdges.some(edge => edge.source === `${shopEntityPath}:5:0` && edge.target === 'column:shop:user.name' && edge.metadata?.resultMap === 'ShopUserMap' && edge.metadata?.database === 'shop')).toBe(true)
    expect(resultMapEdges.some(edge => edge.source === `${reportEntityPath}:6:0` && edge.target === 'column:report:users.email' && edge.metadata?.resultMap === 'ReportUserMap' && edge.metadata?.database === 'report')).toBe(true)
    expect(resultMapEdges.every(edge => edge.target.startsWith('column:shop:user.') || edge.target.startsWith('column:report:users.'))).toBe(true)
    const statementTargets = (path: string) => {
      const statement = data.nodes.find(node => node.kind === 'statement' && node.filePath === path)
      expect(statement).toBeDefined()
      return data.edges.filter(edge => edge.source === statement!.id && (edge.kind === 'reads' || edge.kind === 'writes')).map(edge => edge.target)
    }
    const shopStatementTargets = statementTargets(shopXmlPath)
    expect(shopStatementTargets).toContain('table:shop:user')
    expect(shopStatementTargets).toContain('column:shop:user.name')
    expect(shopStatementTargets.every(target => target.includes(':shop:'))).toBe(true)
    const reportStatementTargets = statementTargets(reportXmlPath)
    expect(reportStatementTargets).toContain('table:report:users')
    expect(reportStatementTargets).toContain('column:report:users.email')
    expect(reportStatementTargets.every(target => target.includes(':report:'))).toBe(true)
  })

  it('resolves a convention-only entity beside an annotated same-simple-name entity when the annotated one is in another group', () => {
    const shopEntityPath = 'shop/entity/User.java'
    const shopEntity: MyBatisSource = {
      path: shopEntityPath, language: 'java', text: [
        'package shop.entity;',
        '@TableName("users")',
        'public class User {',
        '  @TableId("id")',
        '  private Long id;',
        '  private String name;',
        '}',
      ].join('\n'),
    }
    const reportEntityPath = 'report/entity/User.java'
    const reportEntity: MyBatisSource = {
      path: reportEntityPath, language: 'java', text: [
        'package report.entity;',
        '',
        'public class User {',
        '  private Long id;',
        '  private String email;',
        '}',
      ].join('\n'),
    }
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopUserMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const reportMapper: MyBatisSource = {
      path: 'report/ReportUserMapper.java', language: 'java', text: [
        'package report;',
        'public interface ReportUserMapper extends BaseMapper<User> {',
        '}',
      ].join('\n'),
    }
    const shopXmlPath = 'shop/mapper/ShopUserMapper.xml'
    const shopXml: MyBatisSource = {
      path: shopXmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="shop.ShopUserMapper">',
        '  <resultMap id="ShopUserMap" type="User">',
        '    <id column="id" property="id"/>',
        '    <result column="name" property="name"/>',
        '  </resultMap>',
        '  <select id="findOne" resultMap="ShopUserMap">SELECT id, name FROM users WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const reportXmlPath = 'report/mapper/ReportUserMapper.xml'
    const reportXml: MyBatisSource = {
      path: reportXmlPath, language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="report.ReportUserMapper">',
        '  <resultMap id="ReportUserMap" type="User">',
        '    <id column="id" property="id"/>',
        '    <result column="email" property="email"/>',
        '  </resultMap>',
        '  <select id="findAll" resultMap="ReportUserMap">SELECT id, email FROM user WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    }
    const existing = [
      codeNode(shopEntityPath, 'class', 'User', 3),
      codeNode(shopEntityPath, 'field', 'id', 5),
      codeNode(shopEntityPath, 'field', 'name', 6),
      codeNode(reportEntityPath, 'class', 'User', 3),
      codeNode(reportEntityPath, 'field', 'id', 4),
      codeNode(reportEntityPath, 'field', 'email', 5),
    ]
    const data = extractMyBatisData([shopEntity, reportEntity, shopMapper, reportMapper, shopXml, reportXml], existing, 61, MULTI_CONFIG)
    const mapsTargets = (source: string) =>
      [...new Set(data.edges.filter(edge => edge.kind === 'maps' && edge.source === source).map(edge => edge.target))].sort()
    expect(mapsTargets(`${shopEntityPath}:3:0`)).toEqual(['table:shop:users'])
    expect(mapsTargets(`${reportEntityPath}:3:0`)).toEqual(['table:report:user'])
    expect(mapsTargets(`${shopEntityPath}:5:0`)).toEqual(['column:shop:users.id'])
    expect(mapsTargets(`${shopEntityPath}:6:0`)).toEqual(['column:shop:users.name'])
    expect(mapsTargets(`${reportEntityPath}:4:0`)).toEqual(['column:report:user.id'])
    expect(mapsTargets(`${reportEntityPath}:5:0`)).toEqual(['column:report:user.email'])
    expect(data.nodes.some(node => node.id === 'table:report:users')).toBe(false)
    expect(data.nodes.some(node => node.id.startsWith('column:report:users.'))).toBe(false)
    expect(data.nodes.some(node => node.id === 'table:shop:user')).toBe(false)
    expect(data.nodes.some(node => node.id.startsWith('column:shop:user.'))).toBe(false)
    const resultMapEdges = data.edges.filter(edge => edge.kind === 'maps' && edge.metadata?.source === 'resultMap')
    expect(resultMapEdges.some(edge => edge.source === `${shopEntityPath}:6:0` && edge.target === 'column:shop:users.name' && edge.metadata?.resultMap === 'ShopUserMap' && edge.metadata?.database === 'shop')).toBe(true)
    expect(resultMapEdges.some(edge => edge.source === `${reportEntityPath}:5:0` && edge.target === 'column:report:user.email' && edge.metadata?.resultMap === 'ReportUserMap' && edge.metadata?.database === 'report')).toBe(true)
    expect(resultMapEdges.every(edge => edge.target.startsWith('column:shop:users.') || edge.target.startsWith('column:report:user.'))).toBe(true)
    const statementTargets = (path: string) => {
      const statement = data.nodes.find(node => node.kind === 'statement' && node.filePath === path)
      expect(statement).toBeDefined()
      return data.edges.filter(edge => edge.source === statement!.id && (edge.kind === 'reads' || edge.kind === 'writes')).map(edge => edge.target)
    }
    const shopStatementTargets = statementTargets(shopXmlPath)
    expect(shopStatementTargets).toContain('table:shop:users')
    expect(shopStatementTargets).toContain('column:shop:users.name')
    expect(shopStatementTargets.every(target => target.includes(':shop:'))).toBe(true)
    const reportStatementTargets = statementTargets(reportXmlPath)
    expect(reportStatementTargets).toContain('table:report:user')
    expect(reportStatementTargets).toContain('column:report:user.email')
    expect(reportStatementTargets.every(target => target.includes(':report:'))).toBe(true)
  })
})

describe('MyBatis PostgreSQL quoted-identifier mapping regressions', () => {
  it('honors quoted mixed-case table and column annotations per database group', () => {
    const entityPath = 'report/entity/ReportUser.java'
    const entity: MyBatisSource = {
      path: entityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName("\\"Users\\"")',
        'public class ReportUser {',
        '  @TableId("id")',
        '  private Long id;',
        '  @TableField("\\"Name\\"")',
        '  private String name;',
        '  @TableField("Email")',
        '  private String email;',
        '}',
      ].join('\n'),
    }
    const shopMapper: MyBatisSource = {
      path: 'shop/ShopReportUserMapper.java', language: 'java', text: [
        'package shop;',
        'public interface ShopReportUserMapper extends BaseMapper<ReportUser> {',
        '}',
      ].join('\n'),
    }
    const reportMapper: MyBatisSource = {
      path: 'report/ReportUserMapper.java', language: 'java', text: [
        'package report;',
        'public interface ReportUserMapper extends BaseMapper<ReportUser> {',
        '}',
      ].join('\n'),
    }
    const shopSchema: MyBatisSource = {
      path: 'shop/schema.sql', language: 'sql', text: 'CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64), email VARCHAR(128));',
    }
    const reportSchema: MyBatisSource = {
      path: 'report/schema.sql', language: 'sql', text: 'CREATE TABLE "Users" (id bigint PRIMARY KEY, "Name" text, email varchar(128));',
    }
    const existing = [
      codeNode(entityPath, 'class', 'ReportUser', 3),
      codeNode(entityPath, 'field', 'id', 5),
      codeNode(entityPath, 'field', 'name', 7),
      codeNode(entityPath, 'field', 'email', 9),
    ]
    const data = extractMyBatisData([entity, shopMapper, reportMapper, shopSchema, reportSchema], existing, 71, MULTI_CONFIG)
    expect(data.nodes.filter(node => node.kind === 'table').map(node => node.id).sort()).toEqual(['table:report:Users', 'table:shop:users'])
    const columnIds = data.nodes.filter(node => node.kind === 'column').map(node => node.id).sort()
    expect(columnIds).toEqual([
      'column:report:Users.Name', 'column:report:Users.email', 'column:report:Users.id',
      'column:shop:users.email', 'column:shop:users.id', 'column:shop:users.name',
    ])
    const mapsTargets = (source: string) =>
      [...new Set(data.edges.filter(edge => edge.kind === 'maps' && edge.source === source).map(edge => edge.target))].sort()
    expect(mapsTargets(`${entityPath}:3:0`)).toEqual(['table:report:Users', 'table:shop:users'])
    expect(mapsTargets(`${entityPath}:5:0`)).toEqual(['column:report:Users.id', 'column:shop:users.id'])
    expect(mapsTargets(`${entityPath}:7:0`)).toEqual(['column:report:Users.Name', 'column:shop:users.name'])
    expect(mapsTargets(`${entityPath}:9:0`)).toEqual(['column:report:Users.email', 'column:shop:users.email'])
    const nameMaps = data.edges.filter(edge => edge.kind === 'maps' && edge.source === `${entityPath}:7:0`)
    expect(nameMaps.find(edge => edge.target === 'column:report:Users.Name')?.metadata).toMatchObject({ source: 'annotation', database: 'report' })
    expect(nameMaps.find(edge => edge.target === 'column:shop:users.name')?.metadata).toMatchObject({ source: 'annotation', database: 'shop' })
    expect(data.gaps).toEqual([])
  })

  it('honors quoted mixed-case resultMap column names and unquoted folding in PostgreSQL', () => {
    const entityPath = 'report/entity/ReportUser.java'
    const mapperPath = 'report/ReportUserMapper.java'
    const entity: MyBatisSource = {
      path: entityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName("users")',
        'public class ReportUser {',
        '  @TableId("id")',
        '  private Long id;',
        '  @TableField("\\"Name\\"")',
        '  private String name;',
        '  @TableField("Email")',
        '  private String email;',
        '}',
      ].join('\n'),
    }
    const mapper: MyBatisSource = {
      path: mapperPath, language: 'java', text: [
        'package report;',
        'public interface ReportUserMapper {',
        '  ReportUser findAll();',
        '}',
      ].join('\n'),
    }
    const xml: MyBatisSource = {
      path: 'report/mapper/ReportUserMapper.xml', language: 'xml', text: [
        '<?xml version="1.0"?>',
        '<mapper namespace="report.ReportUserMapper">',
        '  <resultMap id="ReportUserMap" type="report.entity.ReportUser">',
        '    <id column="id" property="id"/>',
        '    <result column="&quot;Name&quot;" property="name"/>',
        '    <result column="Email" property="email"/>',
        '  </resultMap>',
        '  <select id="findAll" resultMap="ReportUserMap">SELECT id, "Name", email FROM users</select>',
        '</mapper>',
      ].join('\n'),
    }
    const schema: MyBatisSource = {
      path: 'report/schema.sql', language: 'sql', text: 'CREATE TABLE users (id bigint PRIMARY KEY, "Name" text, email varchar(128));',
    }
    const existing = [
      codeNode(entityPath, 'class', 'ReportUser', 3),
      codeNode(entityPath, 'field', 'id', 5),
      codeNode(entityPath, 'field', 'name', 7),
      codeNode(entityPath, 'field', 'email', 9),
      codeNode(mapperPath, 'class', 'ReportUserMapper', 2),
      codeNode(mapperPath, 'method', 'findAll', 3),
    ]
    const data = extractMyBatisData([entity, mapper, xml, schema], existing, 73, MULTI_CONFIG)
    expect(data.nodes.filter(node => node.kind === 'column').map(node => node.id).sort()).toEqual([
      'column:report:users.Name', 'column:report:users.email', 'column:report:users.id',
    ])
    const resultMapTargets = (source: string) =>
      data.edges.filter(edge => edge.kind === 'maps' && edge.source === source && edge.metadata?.source === 'resultMap')
        .map(edge => `${edge.metadata?.resultMap}:${edge.target}`).sort()
    expect(resultMapTargets(`${entityPath}:5:0`)).toEqual(['ReportUserMap:column:report:users.id'])
    expect(resultMapTargets(`${entityPath}:7:0`)).toEqual(['ReportUserMap:column:report:users.Name'])
    expect(resultMapTargets(`${entityPath}:9:0`)).toEqual(['ReportUserMap:column:report:users.email'])
    expect(data.gaps).toEqual([])
    const statement = data.nodes.find(node => node.kind === 'statement' && node.filePath === 'report/mapper/ReportUserMapper.xml')!
    const targets = data.edges.filter(edge => edge.source === statement.id && edge.kind === 'reads').map(edge => edge.target)
    expect(targets).toEqual(expect.arrayContaining(['column:report:users.id', 'column:report:users.Name', 'column:report:users.email']))
  })

  it('honors quoted mixed-case Wrapper string columns in PostgreSQL', () => {
    const entityPath = 'report/entity/ReportOrder.java'
    const entity: MyBatisSource = {
      path: entityPath, language: 'java', text: [
        'package report.entity;',
        '@TableName("\\"Orders\\"")',
        'public class ReportOrder {',
        '  @TableId("id")',
        '  private Long id;',
        '  @TableField("\\"Status\\"")',
        '  private String status;',
        '}',
      ].join('\n'),
    }
    const servicePath = 'report/ReportOrderService.java'
    const service: MyBatisSource = {
      path: servicePath, language: 'java', text: [
        'package report;',
        'public class ReportOrderService {',
        '  public int listActive() {',
        '    LambdaQueryWrapper<ReportOrder> q = new LambdaQueryWrapper<>();',
        '    q.eq("\\"Status\\"", "PAID");',
        '    return 1;',
        '  }',
        '}',
      ].join('\n'),
    }
    const schema: MyBatisSource = {
      path: 'report/schema.sql', language: 'sql', text: 'CREATE TABLE "Orders" (id bigint PRIMARY KEY, "Status" text);',
    }
    const existing = [
      codeNode(entityPath, 'class', 'ReportOrder', 3),
      codeNode(entityPath, 'field', 'id', 5),
      codeNode(entityPath, 'field', 'status', 7),
      codeNode(servicePath, 'class', 'ReportOrderService', 2),
      codeNode(servicePath, 'method', 'listActive', 3),
    ]
    const data = extractMyBatisData([entity, service, schema], existing, 79, MULTI_CONFIG)
    const wrapperId = `statement:${servicePath}#wrapper:ReportOrderService.listActive:1`
    expect(data.nodes.find(node => node.id === wrapperId)).toBeDefined()
    const wrapperEdges = data.edges.filter(edge => edge.source === wrapperId && (edge.kind === 'reads' || edge.kind === 'writes'))
    const columnEdge = wrapperEdges.find(edge => edge.target === 'column:report:Orders.Status')
    expect(columnEdge?.kind).toBe('reads')
    expect(columnEdge?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'postgres' })
    expect(wrapperEdges.find(edge => edge.target === 'table:report:Orders')?.kind).toBe('reads')
    expect(wrapperEdges.some(edge => edge.target.includes('.status') || edge.target.includes('orders'))).toBe(false)
    expect(data.nodes.some(node => node.id === 'column:report:Orders.status')).toBe(false)
    expect(data.nodes.some(node => node.id === 'table:report:orders')).toBe(false)
    expect(data.gaps).toEqual([])
  })
})
