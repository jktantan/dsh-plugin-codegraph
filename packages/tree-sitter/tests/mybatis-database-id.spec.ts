import { describe, expect, it } from 'vitest'
import type { GraphEdge } from '../src/resolve.ts'
import { extractMyBatisData } from '../src/mybatis.ts'
import type { MyBatisData, MyBatisSource } from '../src/mybatis.ts'
import { parseMapperXml } from '../src/mybatis-xml.ts'
import type { SqlDatabaseConfig } from '../src/sql-config.ts'

const DIALECT_CONFIG: SqlDatabaseConfig = {
  rules: [
    { database: 'shop', dialect: 'mysql', include: ['shop/**'] },
    { database: 'legacy', dialect: 'generic', include: ['legacy/**'] },
  ],
  defaultDatabase: 'default',
}

const SHOP_SCHEMA: MyBatisSource = {
  path: 'shop/schema.sql',
  language: 'sql',
  text: 'CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64));',
}

const LEGACY_SCHEMA: MyBatisSource = {
  path: 'legacy/schema.sql',
  language: 'sql',
  text: 'CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64));',
}

function xmlSource(path: string, lines: readonly string[]): MyBatisSource {
  return { path, language: 'xml', text: lines.join('\n') }
}

function statementNodes(data: MyBatisData, filePath: string): MyBatisData['nodes'] {
  return data.nodes.filter(node => node.kind === 'statement' && node.filePath === filePath)
}

function refEdges(data: MyBatisData, statementId: string): GraphEdge[] {
  return data.edges.filter(edge => edge.source === statementId && (edge.kind === 'reads' || edge.kind === 'writes'))
}

function allRefTargets(data: MyBatisData, statementId: string): string[] {
  return refEdges(data, statementId).map(edge => edge.target).sort()
}

describe('MyBatis XML databaseId parsing', () => {
  it('preserves databaseId on statement elements and keeps same-id variants', () => {
    const parsed = parseMapperXml('shop/mapper/UserMapper.xml', [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <select id="findMysql" databaseId="mysql">SELECT id FROM users</select>',
      '  <select id="findPg" databaseId="postgresql">SELECT id FROM users</select>',
      '  <select id="findPlain">SELECT id FROM users</select>',
      '  <select id="findEmpty" databaseId="">SELECT id FROM users</select>',
      '  <select id="findMysql" databaseId="mysql">SELECT name FROM users</select>',
      '</mapper>',
    ].join('\n'))
    expect(parsed.statements.map(statement => [statement.id, statement.databaseId])).toEqual([
      ['findMysql', 'mysql'],
      ['findPg', 'postgresql'],
      ['findPlain', undefined],
      ['findEmpty', undefined],
    ])
    expect(parsed.statements[2]).not.toHaveProperty('databaseId')
    expect(parsed.statements[3]).not.toHaveProperty('databaseId')
    expect(parsed.gaps).toEqual([expect.objectContaining({ kind: 'duplicate_statement_id', line: 7, symbol: 'findMysql' })])
  })
})

describe('MyBatis statement databaseId dialect override', () => {
  it('applies databaseId="mysql" to a statement in a mysql-routed XML', () => {
    const path = 'shop/mapper/UserMapper.xml'
    const data = extractMyBatisData([SHOP_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <select id="findMysql" databaseId="mysql">SELECT id, name FROM users WHERE id = #{id}</select>',
      '  <select id="findDefault">SELECT id, name FROM users WHERE id = #{id}</select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const statements = statementNodes(data, path)
    expect(statements.map(statement => statement.id)).toEqual([
      'statement:shop/mapper/UserMapper.xml#xml:findMysql:1',
      'statement:shop/mapper/UserMapper.xml#xml:findDefault:2',
    ])
    for (const statement of statements) {
      const edges = refEdges(data, statement.id)
      expect(edges.map(edge => edge.target).sort()).toEqual(['column:shop:users.id', 'column:shop:users.name', 'table:shop:users'])
      for (const edge of edges) {
        expect(edge.kind).toBe('reads')
        expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'mysql' })
      }
    }
    expect(data.gaps.filter(gap => ['unsupported_database_id', 'unsupported_sql_database_id', 'unsupported_sql_dialect'].includes(gap.kind))).toEqual([])
  })

  it('maps databaseId="mysql" to mysql even when the XML path resolves to generic', () => {
    const path = 'legacy/mapper/LegacyMapper.xml'
    const data = extractMyBatisData([LEGACY_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="legacy.LegacyMapper">',
      '  <select id="findMysql" databaseId="mysql">SELECT `id`, `name` FROM `users` WHERE `id` = #{id}</select>',
      '  <select id="findGeneric">SELECT `id` FROM `users`</select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const statements = statementNodes(data, path)
    expect(statements.map(statement => statement.id)).toEqual([
      'statement:legacy/mapper/LegacyMapper.xml#xml:findMysql:1',
      'statement:legacy/mapper/LegacyMapper.xml#xml:findGeneric:2',
    ])
    const mysqlStatement = statements[0]!
    const mysqlEdges = refEdges(data, mysqlStatement.id)
    expect(mysqlEdges.map(edge => edge.target).sort()).toEqual(['column:legacy:users.id', 'column:legacy:users.name', 'table:legacy:users'])
    for (const edge of mysqlEdges) {
      expect(edge.kind).toBe('reads')
      expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'legacy', dialect: 'mysql' })
    }
    // Control: without an override the same backtick SQL is generic-ambiguous and yields no edges.
    const genericStatement = statements[1]!
    expect(refEdges(data, genericStatement.id)).toEqual([])
    expect(data.gaps).toContainEqual(expect.objectContaining({
      kind: 'dialect_ambiguous_syntax', filePath: path, symbol: 'findGeneric', database: 'legacy', dialect: 'generic',
    }))
    expect(data.gaps.filter(gap => ['unsupported_database_id', 'unsupported_sql_database_id', 'unsupported_sql_dialect'].includes(gap.kind))).toEqual([])
    expect(data.nodes.every(node => !node.id.startsWith('table:shop:') && !node.id.startsWith('column:shop:'))).toBe(true)
  })

  it('maps databaseId postgresql/postgres to the postgres adapter within the XML database group', () => {
    const path = 'shop/mapper/UserMapper.xml'
    const data = extractMyBatisData([SHOP_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <select id="findPgLong" databaseId="postgresql">SELECT id, name FROM users WHERE id = $1</select>',
      '  <select id="findPgShort" databaseId="postgres">SELECT id, name FROM users WHERE id = $1</select>',
      '  <select id="findMysql" databaseId="mysql">SELECT id FROM users</select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const statements = statementNodes(data, path)
    expect(statements.map(statement => statement.id)).toEqual([
      'statement:shop/mapper/UserMapper.xml#xml:findPgLong:1',
      'statement:shop/mapper/UserMapper.xml#xml:findPgShort:2',
      'statement:shop/mapper/UserMapper.xml#xml:findMysql:3',
    ])
    const variants: readonly (readonly [string, MyBatisData['nodes'][number]])[] = [
      ['findPgLong', statements[0]!],
      ['findPgShort', statements[1]!],
    ]
    for (const [symbol, statement] of variants) {
      expect(allRefTargets(data, statement.id)).toEqual(['column:shop:users.id', 'column:shop:users.name', 'table:shop:users'])
      for (const edge of refEdges(data, statement.id)) {
        expect(edge.kind).toBe('reads')
        expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'postgres' })
      }
      expect(data.gaps.filter(gap => gap.filePath === path && gap.symbol === symbol && ['unsupported_sql_dialect', 'unsupported_sql_statement', 'sql_syntax_error'].includes(gap.kind))).toEqual([])
      expect(data.gaps.some(gap => gap.kind === 'unsupported_database_id' && gap.symbol === symbol)).toBe(false)
    }
    // The control statement still resolves through its own effective dialect.
    const mysqlStatement = statements[2]!
    expect(allRefTargets(data, mysqlStatement.id)).toEqual(['column:shop:users.id', 'table:shop:users'])
    for (const edge of refEdges(data, mysqlStatement.id)) {
      expect(edge.metadata).toMatchObject({ database: 'shop', dialect: 'mysql' })
    }
    // The dialect override does not move nodes out of the XML path's database group.
    expect(data.nodes.some(node => node.id === 'table:shop:users')).toBe(true)
    expect(data.nodes.some(node => node.id === 'column:shop:users.name')).toBe(true)
    expect(data.edges.filter(edge => edge.metadata?.dialect === 'postgres').every(edge => edge.metadata?.database === 'shop')).toBe(true)
  })

  it('falls back to generic for unknown databaseId values and records the original value', () => {
    const path = 'shop/mapper/UserMapper.xml'
    const data = extractMyBatisData([SHOP_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <select id="findOracle" databaseId="oracle">SELECT id, name FROM users WHERE id = #{id}</select>',
      '  <select id="findOracleAmbiguous" databaseId="oracle">SELECT id FROM users WHERE name ILIKE #{pattern}</select>',
      '  <select id="findSqlServer" databaseId="sqlserver 2022">SELECT `id` FROM `users`</select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const byName = new Map(statementNodes(data, path).map(statement => [statement.name, statement]))
    expect([...byName.keys()].sort()).toEqual(['findOracle', 'findOracleAmbiguous', 'findSqlServer'])
    const findOracle = byName.get('findOracle')!
    expect(allRefTargets(data, findOracle.id)).toEqual(['column:shop:users.id', 'column:shop:users.name', 'table:shop:users'])
    for (const edge of refEdges(data, findOracle.id)) {
      expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'generic' })
    }
    const unknownGap = (symbol: string) => data.gaps.find(gap => gap.kind === 'unsupported_database_id' && gap.symbol === symbol)
    expect(unknownGap('findOracle')).toMatchObject({ filePath: path, line: 3, database: 'shop', dialect: 'generic' })
    expect(unknownGap('findOracle')!.detail).toContain('oracle')
    expect(unknownGap('findOracleAmbiguous')).toMatchObject({ filePath: path, line: 4, database: 'shop', dialect: 'generic' })
    expect(unknownGap('findOracleAmbiguous')!.detail).toContain('oracle')
    expect(unknownGap('findSqlServer')).toMatchObject({ filePath: path, line: 5, database: 'shop', dialect: 'generic' })
    expect(unknownGap('findSqlServer')!.detail).toContain('sqlserver 2022')
    // Generic ambiguity safety: unknown databaseId falls back to generic and ambiguous SQL yields no edges.
    for (const symbol of ['findOracleAmbiguous', 'findSqlServer']) {
      const statement = byName.get(symbol)!
      expect(refEdges(data, statement.id)).toEqual([])
      expect(data.edges.some(edge => edge.source === statement.id)).toBe(false)
      const issueGaps = data.gaps.filter(gap => gap.filePath === path && gap.symbol === symbol && gap.kind !== 'unsupported_database_id' && gap.kind !== 'missing_mapper_method')
      expect(issueGaps.length).toBeGreaterThan(0)
      for (const gap of issueGaps) {
        expect(gap.database).toBe('shop')
        expect(gap.dialect).toBe('generic')
      }
      expect(data.gaps.some(gap => gap.kind === 'dialect_ambiguous_syntax' && gap.symbol === symbol && gap.database === 'shop' && gap.dialect === 'generic')).toBe(true)
    }
    expect(data.nodes.every(node => !node.id.includes('oracle') && !node.id.includes('sqlserver'))).toBe(true)
  })

  it('records unsupported_sql_database_id for sql/include databaseId and keeps flattening without variant selection', () => {
    const path = 'shop/mapper/UserMapper.xml'
    const data = extractMyBatisData([SHOP_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <sql id="baseCols" databaseId="mysql">id, name</sql>',
      '  <sql id="plainCols">id</sql>',
      '  <select id="findAll">',
      '    SELECT <include refid="baseCols" databaseId="mysql"/> FROM users WHERE id = #{id}',
      '  </select>',
      '  <select id="findAllWithPgInclude">',
      '    SELECT <include refid="plainCols" databaseId="postgresql"/> , name FROM users',
      '  </select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const sqlGaps = data.gaps.filter(gap => gap.kind === 'unsupported_sql_database_id')
    expect(sqlGaps).toHaveLength(3)
    const sqlGap = sqlGaps.find(gap => gap.line === 3)!
    expect(sqlGap).toMatchObject({ filePath: path, line: 3, symbol: 'baseCols', database: 'shop', dialect: 'mysql' })
    expect(sqlGap.detail).toContain('mysql')
    const includeMysql = sqlGaps.find(gap => gap.line === 6)!
    expect(includeMysql).toMatchObject({ filePath: path, line: 6, symbol: 'findAll', database: 'shop', dialect: 'mysql' })
    expect(includeMysql.detail).toContain('mysql')
    const includePg = sqlGaps.find(gap => gap.line === 9)!
    expect(includePg).toMatchObject({ filePath: path, line: 9, symbol: 'findAllWithPgInclude', database: 'shop', dialect: 'mysql' })
    expect(includePg.detail).toContain('postgresql')
    const statements = statementNodes(data, path)
    expect(statements.map(statement => statement.name)).toEqual(['findAll', 'findAllWithPgInclude'])
    // Flattening still inlines the referenced fragment; include databaseId neither selects a variant nor
    // switches the statement's dialect away from the source-resolved mysql.
    for (const statement of statements) {
      const edges = refEdges(data, statement.id)
      expect(edges.map(edge => edge.target).sort()).toEqual(['column:shop:users.id', 'column:shop:users.name', 'table:shop:users'])
      for (const edge of edges) {
        expect(edge.kind).toBe('reads')
        expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'mysql' })
      }
    }
    expect(data.gaps.some(gap => gap.kind === 'unsupported_sql_dialect' || gap.kind === 'unsupported_database_id')).toBe(false)
  })

  it('does not select sql/include variants by databaseId; keeps first-fragment flattening', () => {
    const path = 'shop/mapper/UserMapper.xml'
    const data = extractMyBatisData([SHOP_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <sql id="cols" databaseId="mysql">id</sql>',
      '  <sql id="cols" databaseId="postgresql">id, name</sql>',
      '  <select id="findPgInclude">',
      '    SELECT <include refid="cols" databaseId="postgresql"/> FROM users',
      '  </select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const statement = statementNodes(data, path)[0]!
    expect(statement.id).toBe('statement:shop/mapper/UserMapper.xml#xml:findPgInclude:1')
    // The first fragment with id "cols" is inlined; databaseId does not select the postgresql variant.
    expect(allRefTargets(data, statement.id)).toEqual(['column:shop:users.id', 'table:shop:users'])
    for (const edge of refEdges(data, statement.id)) {
      expect(edge.metadata).toMatchObject({ database: 'shop', dialect: 'mysql' })
    }
    const unsupported = data.gaps.filter(gap => gap.kind === 'unsupported_sql_database_id')
    expect(unsupported.map(gap => gap.line).sort()).toEqual([3, 4, 6])
    for (const gap of unsupported) {
      expect(gap.database).toBe('shop')
      expect(gap.dialect).toBe('mysql')
    }
    expect(data.gaps).toContainEqual(expect.objectContaining({ kind: 'duplicate_fragment_id', line: 4, database: 'shop', dialect: 'mysql' }))
    expect(data.gaps.some(gap => gap.kind === 'unsupported_sql_dialect' || gap.kind === 'unsupported_database_id')).toBe(false)
  })

  it('keeps and processes multiple statements with the same id when databaseId differs', () => {
    const path = 'shop/mapper/UserMapper.xml'
    const data = extractMyBatisData([SHOP_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <select id="findUser" databaseId="mysql">SELECT id, name FROM users WHERE id = #{id}</select>',
      '  <select id="findUser" databaseId="postgresql">SELECT id, name FROM users WHERE id = $1</select>',
      '  <select id="findUser">SELECT id FROM users WHERE id = #{id}</select>',
      '  <select id="findUser" databaseId="oracle">SELECT id FROM users</select>',
      '  <select id="findUser" databaseId="mysql">SELECT name FROM users</select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const statements = statementNodes(data, path)
    expect(statements.map(statement => statement.name)).toEqual(['findUser', 'findUser', 'findUser', 'findUser'])
    expect(statements.map(statement => statement.id)).toEqual([
      'statement:shop/mapper/UserMapper.xml#xml:findUser:1',
      'statement:shop/mapper/UserMapper.xml#xml:findUser:2',
      'statement:shop/mapper/UserMapper.xml#xml:findUser:3',
      'statement:shop/mapper/UserMapper.xml#xml:findUser:4',
    ])
    const [mysqlVariant, pgVariant, plainVariant, oracleVariant] = statements
    expect(allRefTargets(data, mysqlVariant!.id)).toEqual(['column:shop:users.id', 'column:shop:users.name', 'table:shop:users'])
    for (const edge of refEdges(data, mysqlVariant!.id)) expect(edge.metadata).toMatchObject({ database: 'shop', dialect: 'mysql' })
    expect(allRefTargets(data, pgVariant!.id)).toEqual(['column:shop:users.id', 'column:shop:users.name', 'table:shop:users'])
    for (const edge of refEdges(data, pgVariant!.id)) expect(edge.metadata).toMatchObject({ certainty: 'certain', database: 'shop', dialect: 'postgres' })
    expect(data.gaps.some(gap => gap.kind === 'unsupported_sql_dialect')).toBe(false)
    expect(allRefTargets(data, plainVariant!.id)).toEqual(['column:shop:users.id', 'table:shop:users'])
    for (const edge of refEdges(data, plainVariant!.id)) expect(edge.metadata).toMatchObject({ database: 'shop', dialect: 'mysql' })
    expect(allRefTargets(data, oracleVariant!.id)).toEqual(['column:shop:users.id', 'table:shop:users'])
    for (const edge of refEdges(data, oracleVariant!.id)) expect(edge.metadata).toMatchObject({ database: 'shop', dialect: 'generic' })
    expect(data.gaps).toContainEqual(expect.objectContaining({
      kind: 'unsupported_database_id', line: 6, symbol: 'findUser', database: 'shop', dialect: 'generic',
    }))
    // The identical id+databaseId duplicate on line 7 is still ignored.
    expect(data.gaps).toContainEqual(expect.objectContaining({
      kind: 'duplicate_statement_id', line: 7, symbol: 'findUser', database: 'shop', dialect: 'mysql',
    }))
  })

  it('treats an empty databaseId attribute as absent', () => {
    const path = 'shop/mapper/UserMapper.xml'
    const data = extractMyBatisData([SHOP_SCHEMA, xmlSource(path, [
      '<?xml version="1.0"?>',
      '<mapper namespace="shop.UserMapper">',
      '  <select id="findEmpty" databaseId="">SELECT id, name FROM users</select>',
      '  <select id="findBlank" databaseId="   ">SELECT id, name FROM users</select>',
      '</mapper>',
    ])], [], 100, DIALECT_CONFIG)
    const statements = statementNodes(data, path)
    expect(statements.map(statement => statement.id)).toEqual([
      'statement:shop/mapper/UserMapper.xml#xml:findEmpty:1',
      'statement:shop/mapper/UserMapper.xml#xml:findBlank:2',
    ])
    for (const statement of statements) {
      const edges = refEdges(data, statement.id)
      expect(edges.map(edge => edge.target).sort()).toEqual(['column:shop:users.id', 'column:shop:users.name', 'table:shop:users'])
      for (const edge of edges) expect(edge.metadata).toMatchObject({ database: 'shop', dialect: 'mysql' })
    }
    expect(data.gaps.some(gap => gap.kind === 'unsupported_database_id')).toBe(false)
  })
})
