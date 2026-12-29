import { describe, expect, it } from 'vitest'
import { parseDerivedQuery, parseJpql, type JpqlEntity } from '../src/spring-data.ts'

const fields = ['id', 'name', 'age', 'email', 'createdAt', 'veryLongFieldName']

const entity: JpqlEntity = {
  name: 'Order',
  table: 'orders',
  resolveColumn(property: string) {
    if (property === 'missing') return null
    const known: Record<string, string> = { id: 'id', name: 'name', age: 'age', customer: 'customer_id', tags: 'tags', createdAt: 'created_at' }
    return known[property] ?? 'col_' + property
  },
}

const resolveEntity = (name: string): JpqlEntity | null | 'ambiguous' => {
  if (name === 'Order' || name === 'app.Order') return entity
  if (name === 'Dup') return 'ambiguous'
  return null
}

const okSelect = (text: string) => {
  const result = parseJpql(text, resolveEntity)
  expect(result.issues).toEqual([])
  return result
}

const rejected = (text: string) => {
  const result = parseJpql(text, resolveEntity)
  expect(result.refs).toEqual([])
  expect(result.issues).toHaveLength(1)
  return result
}

describe('spring-data derived queries', () => {
  it('returns null plans for non-derived names', () => {
    expect(parseDerivedQuery('loadByName', fields)).toEqual({ plan: null, issues: [] })
    expect(parseDerivedQuery('FindByName', fields)).toEqual({ plan: null, issues: [] })
    expect(parseDerivedQuery('finderByName', fields)).toEqual({ plan: null, issues: [] })
    expect(parseDerivedQuery('findAll', fields)).toEqual({ plan: null, issues: [] })
    expect(parseDerivedQuery('findById', fields).plan).toEqual({ operation: 'read', properties: ['id'], issues: [] })
    for (const prefix of ['read', 'get', 'query', 'search', 'stream', 'count', 'exists']) {
      expect(parseDerivedQuery(prefix + 'ById', fields).plan?.operation).toBe('read')
    }
  })

  it('parses read and write operations with field matching and deduplication', () => {
    expect(parseDerivedQuery('deleteByName', fields).plan).toEqual({ operation: 'write', properties: ['name'], issues: [] })
    expect(parseDerivedQuery('removeByName', fields).plan?.operation).toBe('write')
    expect(parseDerivedQuery('findByNameAndName', fields).plan?.properties).toEqual(['name'])
    expect(parseDerivedQuery('findByNameAndAgeOrEmail', fields).plan?.properties).toEqual(['name', 'age', 'email'])
    expect(parseDerivedQuery('findByNameOrderByAgeDescEmailAsc', fields).plan?.properties).toEqual(['name', 'age', 'email'])
    expect(parseDerivedQuery('findByNameOrderByAge', fields).plan?.properties).toEqual(['name', 'age'])
    expect(parseDerivedQuery('findByOrderByAgeAsc', fields).plan?.properties).toEqual(['age'])
    expect(parseDerivedQuery('findByIdAndVeryLongFieldName', fields).plan?.properties).toEqual(['id', 'veryLongFieldName'])
    expect(parseDerivedQuery('findByVeryLongFieldNameContaining', fields).plan?.properties).toEqual(['veryLongFieldName'])
  })

  it('reports unsupported limiting, empty clauses, malformed criteria and unknown names', () => {
    expect(parseDerivedQuery('findTopByName', fields).issues).toEqual([{ kind: 'spring_data_unsupported_query', detail: 'Top/First result limiting is not supported in derived query "findTopByName"' }])
    expect(parseDerivedQuery('findFirstByName', fields).issues.map(i => i.kind)).toEqual(['spring_data_unsupported_query'])
    expect(parseDerivedQuery('findByOrderBy', fields).issues).toEqual([{ kind: 'spring_data_unsupported_query', detail: 'empty OrderBy clause in derived query "findByOrderBy"' }])
    expect(parseDerivedQuery('findBy', fields).issues).toEqual([{ kind: 'spring_data_unsupported_query', detail: 'empty criteria in derived query "findBy"' }])
    expect(parseDerivedQuery('findByNameOrderBy', fields).issues).toEqual([{ kind: 'spring_data_unsupported_query', detail: 'empty OrderBy clause in derived query "findByNameOrderBy"' }])
    expect(parseDerivedQuery('findByAndName', fields).issues).toEqual([{ kind: 'spring_data_unsupported_query', detail: 'malformed criteria in derived query "findByAndName"' }])
    expect(parseDerivedQuery('findByNameAnd', fields).issues).toEqual([{ kind: 'spring_data_unsupported_query', detail: 'malformed criteria in derived query "findByNameAnd"' }])
    expect(parseDerivedQuery('findByNameAndAndAge', fields).issues.map(i => i.kind)).toEqual(['spring_data_unsupported_query'])
    expect(parseDerivedQuery('findByAndroid', fields).issues).toEqual([{ kind: 'spring_data_unknown_property', detail: 'unknown property "Android" (android) in derived query "findByAndroid"' }])
    expect(parseDerivedQuery('findByUnknown', fields).issues).toEqual([{ kind: 'spring_data_unknown_property', detail: 'unknown property "Unknown" (unknown) in derived query "findByUnknown"' }])
    expect(parseDerivedQuery('findByNameAndNope', fields).issues.map(i => i.kind)).toEqual(['spring_data_unknown_property'])
    expect(parseDerivedQuery('findByNameOrderByUnknownAsc', fields).issues.map(i => i.kind)).toEqual(['spring_data_unknown_property'])
    expect(parseDerivedQuery('findByNameOrderByAgeFoo', fields).issues.map(i => i.kind)).toEqual(['spring_data_unknown_property'])
  })

  it('reports unsupported operators and accepts every operator word', () => {
    expect(parseDerivedQuery('findByNameFoo', fields).issues).toEqual([{
      kind: 'spring_data_unsupported_query',
      detail: 'unsupported operator "Foo" for property "name" in derived query "findByNameFoo"',
    }])
    expect(parseDerivedQuery('findByNamefoo', fields).issues[0]?.kind).toBe('spring_data_unsupported_query')
    expect(parseDerivedQuery('findByName_', fields).issues[0]?.kind).toBe('spring_data_unsupported_query')
    expect(parseDerivedQuery('findByNameIsNull', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameIsNotNull', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameIn', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameLike', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameBetween', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameGreaterThanEqual', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameLessThan', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameContaining', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameStartingWith', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameEndingWith', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameAfter', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameBefore', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameTrue', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameFalse', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameEmpty', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameIgnoreCase', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameIgnoringCase', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameRegex', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameNear', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findByNameWithin', fields).plan?.issues).toEqual([])
    expect(parseDerivedQuery('findHTTP2ServerByName', fields).plan?.properties).toEqual(['name'])
    expect(parseDerivedQuery('findByName2X', fields).issues[0]?.kind).toBe('spring_data_unsupported_query')
  })
})

describe('spring-data JPQL lexer and select parsing', () => {
  it('parses SELECT with distinct, aliases, expressions, functions and clauses', () => {
    const result = okSelect("SELECT DISTINCT o AS ord, o.name alias, COUNT(o.id), * FROM Order AS o WHERE o.name = 'O''Brien' AND o.id <> 1 OR o.age >= 18 GROUP BY o.name, o.age HAVING COUNT(*) > 1 ORDER BY o.name DESC NULLS LAST, o.age ASC NULLS FIRST, o.id")
    expect(result.kind).toBe('select')
    expect(result.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'orders', access: 'reads' },
      { target: 'column', table: 'orders', column: 'name', access: 'reads' },
      { target: 'column', table: 'orders', column: 'id', access: 'reads' },
      { target: 'column', table: 'orders', column: 'age', access: 'reads' },
    ]))
  })

  it('selects tables and columns including duplicate references', () => {
    const result = okSelect('SELECT o.id, o.id FROM app.Order o WHERE o.customer = 1')
    expect(result.refs).toEqual([
      { target: 'table', table: 'orders', access: 'reads' },
      { target: 'column', table: 'orders', column: 'id', access: 'reads' },
      { target: 'column', table: 'orders', column: 'customer_id', access: 'reads' },
    ])
    expect(okSelect('SELECT * FROM Order').refs).toEqual([{ target: 'table', table: 'orders', access: 'reads' }])
    expect(okSelect('SELECT o FROM Order o').refs).toEqual([{ target: 'table', table: 'orders', access: 'reads' }])
    expect(okSelect('SELECT o FROM Order o WHERE o IS NULL').refs).toEqual([{ target: 'table', table: 'orders', access: 'reads' }])
  })

  it('parses predicates, operators and literals', () => {
    const result = okSelect("SELECT o FROM Order o WHERE (o.id = 1 OR o.id != 2 OR o.id <= 3 OR o.id >= 4 OR o.id > 5 OR o.id < 6) AND o.name IS NOT NULL AND o.name LIKE 'a%' ESCAPE '!' AND o.id BETWEEN 1 AND 10 AND o.id IN (1, 2, 3) AND o.id NOT IN ?1 AND o.name NOT LIKE 'x%' AND NOT o.id = 0 AND o.name = ?name AND o.id IN :ids AND -o.id < +5 AND o.id * 2 / 3 > 1 AND o.id + 1 - 2 || 'x' = 'y' AND o.name IS UNKNOWN AND o.id IS EMPTY AND o.id IS TRUE AND o.id IS FALSE AND o.id IS NULL AND o.id NOT IN (1, 2) AND o.name IS NOT EMPTY AND o.name IS UNKNOWN")
    expect(result.kind).toBe('select')
    expect(result.issues).toEqual([])
  })

  it('handles built-in functions and literal primary expressions', () => {
    const result = okSelect("SELECT o FROM Order o WHERE CAST(o.id AS VARCHAR) = '1' AND CAST(o.id AS com.Type) = 'x' AND EXTRACT(YEAR FROM o.createdAt) = 2020 AND TRIM(BOTH FROM o.name) = 'a' AND TRIM(LEADING o.name) = 'b' AND TRIM(o.name FROM 'x') = 'c' AND TRIM(TRAILING FROM o.name) = 'd' AND COUNT(DISTINCT o.id) > 0 AND COUNT(ALL o.id) > 0 AND COUNT(o.id, *) > 0 AND COALESCE(o.name, 'x') = 'y' AND NOW() = CURRENT_TIMESTAMP AND o.id IN :ids AND o.name = TRUE AND o.name = FALSE AND o.name = NULL AND o.name = CURRENT_DATE AND o.name = CURRENT_TIME AND o.name = CURRENT_TIMESTAMP AND EXISTS (o.name)")
    expect(result.kind).toBe('select')
    expect(result.issues).toEqual([])
  })

  it('lexes comments, strings, numbers, parameters and symbols', () => {
    const result = okSelect("SELECT o FROM Order o WHERE /* a * b */ o.id = 1.5 -- trailing comment\nAND o.name = 'it''s' AND o.name2$ = ?1 AND o.name = ?name AND o.name = 12 AND o.name = :var AND o.name = 'x'")
    expect(result.issues).toEqual([])
    expect(rejected('SELECT o FROM Order o WHERE o.name = ?').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o WHERE o.name = : ').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(okSelect("SELECT o FROM Order o -- trailing").issues).toEqual([])
    expect(rejected('SELECT o FROM Order o WHERE o.id = /* unclosed').issues[0]?.kind).toBe('jpql_syntax_error')
  })

  it('parses UPDATE and DELETE statements with aliases and clauses', () => {
    const update = okSelect("UPDATE Order o SET o.name = 'x', o.id = 1 WHERE o.id = 2")
    expect(update.kind).toBe('update')
    expect(update.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'orders', access: 'writes' },
      { target: 'column', table: 'orders', column: 'name', access: 'writes' },
      { target: 'column', table: 'orders', column: 'id', access: 'writes' },
      { target: 'column', table: 'orders', column: 'id', access: 'reads' },
    ]))
    const updateNoWhere = okSelect("UPDATE Order SET name = 'x'")
    expect(updateNoWhere.refs).toEqual([
      { target: 'table', table: 'orders', access: 'writes' },
      { target: 'column', table: 'orders', column: 'name', access: 'writes' },
    ])
    const del = okSelect('DELETE FROM Order o WHERE o.id = 1')
    expect(del.kind).toBe('delete')
    expect(del.refs).toEqual([
      { target: 'table', table: 'orders', access: 'writes' },
      { target: 'column', table: 'orders', column: 'id', access: 'reads' },
    ])
    expect(okSelect('DELETE Order').refs).toEqual([{ target: 'table', table: 'orders', access: 'writes' }])
    expect(okSelect('DELETE FROM Order').refs).toEqual([{ target: 'table', table: 'orders', access: 'writes' }])
  })
})

describe('spring-data JPQL rejected statements', () => {
  it('reports empty, non-word and unsupported statements', () => {
    expect(rejected('').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'JPQL statement is empty' })
    expect(rejected('123').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('INSERT INTO Order').issues[0]).toEqual({ kind: 'jpql_unsupported_statement', detail: 'unsupported JPQL statement "INSERT"' })
    expect(rejected("SELECT o FROM Order o WHERE o.name = 'unterminated").issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unterminated string literal in JPQL' })
    expect(rejected('SELECT o FROM Order o WHERE').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected end of JPQL expression' })
    expect(rejected('SELECT o FROM Order o WHERE @ = 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected token "@" in JPQL expression' })
    expect(rejected('SELECT o FROM Order o WHERE o.id = 1 && o.id = 2').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected JPQL token "&&"' })
    expect(rejected('SELECT o FROM Order o WHERE o.id = 1.').issues[0]?.kind).toBe('jpql_syntax_error')
    const overshoot = parseJpql('SELECT o + FROM IN x', name => name === 'IN' ? entity : null)
    expect(overshoot.issues).toEqual([{ kind: 'jpql_syntax_error', detail: 'unexpected token in JPQL SELECT list near "end"' }])
    expect(overshoot.kind).toBe('select')
  })

  it('reports entity resolution and FROM clause errors', () => {
    expect(rejected('SELECT o FROM Dup o').issues[0]).toEqual({ kind: 'jpql_ambiguous_entity', detail: 'ambiguous JPQL entity name "Dup"' })
    expect(rejected('SELECT o FROM Missing o').issues[0]).toEqual({ kind: 'jpql_unknown_entity', detail: 'unknown JPQL entity "Missing"' })
    expect(rejected('SELECT o FROM').issues[0]).toEqual({ kind: 'jpql_unknown_entity', detail: 'expected an entity name in JPQL' })
    expect(rejected('SELECT o FROM 123').issues[0]?.kind).toBe('jpql_unknown_entity')
    expect(rejected('SELECT o FROM com..Order').issues[0]?.kind).toBe('jpql_unknown_entity')
    expect(rejected('SELECT o FROM Order AS').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected an alias after AS in JPQL FROM clause' })
    expect(rejected('SELECT o FROM Order AS WHERE').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'JPQL SELECT without a FROM clause is not supported' })
    expect(rejected('SELECT FROM Order').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'JPQL SELECT list must not be empty' })
  })

  it('reports SELECT list errors', () => {
    expect(rejected('SELECT o AS 1 FROM Order').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected a SELECT item alias in JPQL' })
    expect(rejected('SELECT o ORDER FROM Order').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected token in JPQL SELECT list near "ORDER"' })
    expect(rejected('SELECT o 1 FROM Order').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT (o.id FROM Order').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'JPQL SELECT without a FROM clause is not supported' })
    expect(rejected('SELECT o FROM Order o WHERE (o.id = 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected ")" in JPQL near "end"' })
    expect(rejected('SELECT o FROM Order o JOIN o.tags').issues[0]).toEqual({ kind: 'jpql_join_unsupported', detail: 'JPQL joins are not supported near "JOIN"' })
    expect(rejected('SELECT o FROM Order o, Order x').issues[0]).toEqual({ kind: 'jpql_join_unsupported', detail: 'JPQL joins are not supported near ","' })
    expect(rejected('SELECT o FROM Order o UNION SELECT o FROM Order o').issues[0]).toEqual({ kind: 'jpql_unsupported_statement', detail: 'JPQL set operations are not supported' })
    expect(rejected('SELECT o FROM Order o INTERSECT SELECT o FROM Order o').issues[0]?.kind).toBe('jpql_unsupported_statement')
    expect(rejected('SELECT o FROM Order o EXCEPT SELECT o FROM Order o').issues[0]?.kind).toBe('jpql_unsupported_statement')
    expect(rejected('SELECT o FROM Order o LIMIT 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected JPQL token "LIMIT"' })
    expect(rejected('SELECT o FROM Order o;').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected JPQL token ";"' })
  })

  it('reports malformed clauses and duplicates', () => {
    expect(rejected('SELECT o FROM Order o WHERE o.id = 1 WHERE o.id = 2').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o GROUP').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected BY in JPQL near "end"' })
    expect(rejected('SELECT o FROM Order o GROUP id').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o GROUP BY o.id GROUP BY o.name').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o HAVING COUNT(*) > 1 HAVING COUNT(*) > 2').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o ORDER id').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o ORDER BY o.id ORDER BY o.name').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o ORDER BY o.id NULLS').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected FIRST or LAST after NULLS in JPQL ORDER BY' })
    expect(rejected('SELECT o FROM Order o ORDER BY o.id NULLS MIDDLE').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o WHERE').issues[0]?.kind).toBe('jpql_syntax_error')
  })

  it('reports expression errors for paths, aliases and properties', () => {
    expect(rejected('SELECT o FROM Order o WHERE nosuch.name = 1').issues[0]).toEqual({ kind: 'jpql_unknown_property', detail: 'unknown JPQL alias or property "nosuch.name"' })
    expect(rejected('SELECT o FROM Order o WHERE o.missing = 1').issues[0]).toEqual({ kind: 'jpql_unknown_property', detail: 'unknown property "missing" on JPQL entity "Order"' })
    expect(rejected('SELECT o FROM Order o WHERE o.missing').issues[0]?.kind).toBe('jpql_unknown_property')
    expect(rejected('SELECT o FROM Order o WHERE missing = 1').issues[0]?.detail).toContain('unknown property "missing"')
    expect(rejected('SELECT o FROM Order o WHERE o.a.b = 1').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'nested JPQL property paths are not supported: "o.a.b"' })
    expect(rejected('SELECT o FROM Order o WHERE o. = 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'invalid property path in JPQL' })
    expect(rejected('SELECT o FROM Order o WHERE o = ').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('UPDATE Order SET = 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected a property path in JPQL near "="' })
    expect(rejected('UPDATE Order SET').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected a property path in JPQL near "end"' })
    expect(rejected('UPDATE Order SET name').issues[0]?.kind).toBe('jpql_syntax_error')
  })

  it('reports comparison, IS, IN, LIKE, BETWEEN and unary errors', () => {
    expect(rejected('SELECT o FROM Order o WHERE o.id IS FOO').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'unsupported JPQL IS predicate near "FOO"' })
    expect(rejected('SELECT o FROM Order o WHERE o.id IS').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'unsupported JPQL IS predicate near "end"' })
    expect(rejected('SELECT o FROM Order o WHERE o.name NOT MEMBER OF o.tags').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'JPQL MEMBER OF is not supported' })
    expect(rejected('SELECT o FROM Order o WHERE o.name MEMBER OF o.tags').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'JPQL MEMBER OF is not supported' })
    expect(rejected('SELECT o FROM Order o WHERE o.name NOT NOT o.id').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected NOT in JPQL predicate' })
    expect(rejected('SELECT o FROM Order o WHERE o.id BETWEEN 1 OR 2').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o WHERE o.id IN ()').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o WHERE o.id IN (SELECT 1 FROM Order)').issues[0]).toEqual({ kind: 'jpql_subquery_unsupported', detail: 'JPQL subqueries are not supported' })
    expect(rejected('SELECT o FROM Order o WHERE EXISTS (SELECT 1 FROM Order)').issues[0]?.kind).toBe('jpql_subquery_unsupported')
    expect(rejected('SELECT o FROM Order o WHERE (SELECT 1 FROM Order)').issues[0]?.kind).toBe('jpql_subquery_unsupported')
    expect(rejected('SELECT o FROM Order o WHERE CASE WHEN o.id = 1 THEN 1 END = 1').issues[0]).toEqual({ kind: 'jpql_unsupported', detail: 'JPQL CASE expressions are not supported' })
    expect(rejected('SELECT o FROM Order o WHERE SELECT = 1').issues[0]?.kind).toBe('jpql_subquery_unsupported')
    expect(rejected('SELECT o FROM Order o WHERE ().x').issues[0]?.kind).toBe('jpql_syntax_error')
  })

  it('reports function argument and grammar errors', () => {
    expect(rejected('SELECT o FROM Order o WHERE CAST(o.id 123) = 1').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o WHERE CAST(o.id AS 123) = 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected a CAST target type in JPQL' })
    expect(rejected('SELECT o FROM Order o WHERE EXTRACT(123 FROM o.createdAt) = 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected an EXTRACT field in JPQL' })
    expect(rejected('SELECT o FROM Order o WHERE EXTRACT(YEAR o.createdAt) = 1').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected FROM in JPQL near "o"' })
    expect(rejected('SELECT o FROM Order o WHERE TRIM() = 1').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o WHERE COUNT(o.id, ) = 1').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('SELECT o FROM Order o WHERE TRIM(o.name').issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'expected ")" in JPQL near "end"' })
  })

  it('reports malformed UPDATE/DELETE leftovers and callback failures', () => {
    expect(rejected("UPDATE Order SET name = 'x' JOIN x").issues[0]).toEqual({ kind: 'jpql_join_unsupported', detail: 'JPQL joins are not supported near "JOIN"' })
    expect(rejected("UPDATE Order SET name = 'x' UNION SELECT 1").issues[0]).toEqual({ kind: 'jpql_unsupported_statement', detail: 'JPQL set operations are not supported' })
    expect(rejected("UPDATE Order SET name = 'x' ;").issues[0]).toEqual({ kind: 'jpql_syntax_error', detail: 'unexpected JPQL token ";"' })
    expect(rejected('DELETE FROM Order ;').issues[0]?.kind).toBe('jpql_syntax_error')
    expect(rejected('DELETE FROM Order UNION SELECT 1').issues[0]?.kind).toBe('jpql_unsupported_statement')
    expect(() => parseJpql('SELECT o FROM Order o', () => { throw new Error('boom') })).toThrow('boom')
  })
})
