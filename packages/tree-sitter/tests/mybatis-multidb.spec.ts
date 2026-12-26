import { describe, expect, it } from 'vitest'
import type { GraphEdge, GraphNode } from '../src/resolve.ts'
import { extractMyBatisData } from '../src/mybatis.ts'
import type { MyBatisSource } from '../src/mybatis.ts'
import type { SqlDatabaseConfig } from '../src/sql-config.ts'

const MULTI_CONFIG: SqlDatabaseConfig = {
  rules: [
    { database: 'shop', dialect: 'mysql', include: ['shop/**'] },
    { database: 'report', dialect: 'generic', include: ['report/**'] },
  ],
  defaultDatabase: 'default',
}

function codeNode(path: string, kind: string, name: string, line = 1): GraphNode {
  return {
    id: `${path}:${line}:0`, kind, name,
    qualifiedName: `${path}::${name}`,
    filePath: path, language: path.endsWith('.java') ? 'java' : 'unknown',
    startLine: line, endLine: line, startColumn: 0, endColumn: 0,
    isExported: true, isAsync: false, isStatic: false, isAbstract: false,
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
    'UPDATE users SET email = ? WHERE id = ?;',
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
    expect(readTarget(reportReads, 'column:report:users.email')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'generic' })
    expect(readTarget(reportReads, 'table:report:users')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'generic' })
    const shopWrites = data.edges.filter(edge => edge.source === 'statement:shop/schema.sql#sql:2' && edge.kind === 'writes')
    expect(readTarget(shopWrites, 'column:shop:users.name')?.metadata).toMatchObject({ database: 'shop', dialect: 'mysql' })
    const reportWrites = data.edges.filter(edge => edge.source === 'statement:report/schema.sql#sql:2' && edge.kind === 'writes')
    expect(readTarget(reportWrites, 'column:report:users.email')?.metadata).toMatchObject({ database: 'report', dialect: 'generic' })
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
    expect(edge(reportStatement.id, 'column:report:users.email')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'generic' })
    expect(edge(reportStatement.id, 'column:shop:users.name')).toBeUndefined()
    expect(edge(xmlStatement.id, 'column:report:users.email')?.metadata).toMatchObject({ certainty: 'certain', database: 'report', dialect: 'generic' })
    const dynamicGap = data.gaps.find(gap => gap.kind === 'dynamic_table_name' && gap.filePath === reportXmlPath)!
    expect(dynamicGap).toMatchObject({ database: 'report', dialect: 'generic' })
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
    expect(findGap('sql_syntax_error', 'report/broken.sql') ?? findGap('sql_parse_error', 'report/broken.sql')).toMatchObject({ database: 'report', dialect: 'generic' })
    expect(findGap('entity_table_constant', entityPath)).toMatchObject({ database: 'report', dialect: 'generic' })
    expect(findGap('annotation_sql_constant', constMapperPath)).toMatchObject({ database: 'report', dialect: 'generic' })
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
