import { describe, expect, it } from 'vitest'
import type { ParsedSql } from '../src/mybatis-sql.ts'
import { parseMysqlSql, splitMysqlStatements, tokenizeMysqlSql } from '../src/sql-dialects/mysql.ts'

const known: ReadonlyMap<string, ReadonlySet<string>> = new Map<string, ReadonlySet<string>>([
  ['a', new Set(['id', 'x'])],
  ['b', new Set(['id', 'y'])],
  ['orders', new Set(['id', 'customer', 'total'])],
  ['users', new Set(['id', 'name'])],
])

function tokenView(sql: string): { kind: string; value: string; line: number }[] {
  return tokenizeMysqlSql(sql).map(token => ({ kind: token.kind, value: token.value, line: token.line }))
}

function refStrings(parsed: ParsedSql): string[] {
  return parsed.refs.map(ref => ref.target === 'table' ? `table:${ref.table}:${ref.access}` : `column:${ref.table}.${ref.column}:${ref.access}`)
}

function issueStrings(parsed: ParsedSql): string[] {
  return parsed.issues.map(issue => `${issue.kind}|${issue.detail}|${issue.line}`)
}

describe('mysql splitter edge cases', () => {
  it('handles line comments and block comments with and without terminators', () => {
    expect(splitMysqlStatements('SELECT 1 -- note\n; SELECT 2')).toEqual([
      { text: 'SELECT 1 -- note', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitMysqlStatements('SELECT 1 --')).toEqual([
      { text: 'SELECT 1 --', startLine: 1, malformed: false },
    ])
    expect(splitMysqlStatements('SELECT 1 --x; SELECT 2')).toEqual([
      { text: 'SELECT 1 --x', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitMysqlStatements('/* * x */ SELECT 1; SELECT 2')).toEqual([
      { text: '/* * x */ SELECT 1', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitMysqlStatements('SELECT 1 /* open')).toEqual([
      { text: 'SELECT 1 /* open', startLine: 1, malformed: true },
    ])
    expect(splitMysqlStatements('SELECT 1 # note\n; SELECT 2')).toEqual([
      { text: 'SELECT 1 # note', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitMysqlStatements('SELECT #{a}; SELECT 2')).toEqual([
      { text: 'SELECT #{a}', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
  })

  it('handles quotes, backticks, escapes and newlines inside quoted values', () => {
    expect(splitMysqlStatements('SELECT `a``b`; SELECT 2')).toEqual([
      { text: 'SELECT `a``b`', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitMysqlStatements('SELECT `a\nb`; SELECT 2')).toEqual([
      { text: 'SELECT `a\nb`', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitMysqlStatements("SELECT 'a\\'b'; SELECT 2")).toEqual([
      { text: "SELECT 'a\\'b'", startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitMysqlStatements("SELECT 'it''s'; SELECT 2")).toEqual([
      { text: "SELECT 'it''s'", startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitMysqlStatements("SELECT 'open")).toEqual([
      { text: "SELECT 'open", startLine: 1, malformed: true },
    ])
  })
})

describe('mysql lexer edge cases', () => {
  it('skips line and block comments and counts their newlines', () => {
    expect(tokenView('SELECT /* a\nb */ x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT /**/, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'word', value: 'x', line: 1 },
    ])
    expect(tokenView('SELECT 1 -- nose\n, 2')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'number', value: '1', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'number', value: '2', line: 2 },
    ])
    expect(tokenView('SELECT 1 --')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'number', value: '1', line: 1 },
    ])
    expect(tokenView('SELECT 1 --x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'number', value: '1', line: 1 },
      { kind: 'symbol', value: '-', line: 1 },
      { kind: 'symbol', value: '-', line: 1 },
      { kind: 'word', value: 'x', line: 1 },
    ])
    expect(tokenView('SELECT 1 # nose\n, 2')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'number', value: '1', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'number', value: '2', line: 2 },
    ])
  })

  it('lexes dynamic fragments and placeholders with and without closing braces', () => {
    expect(tokenView('SELECT ${a\nb}, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'dynamic', value: 'a\nb', line: 2 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT ${abc')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'dynamic', value: 'abc', line: 1 },
    ])
    expect(tokenView('SELECT #{a\nb}, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'param', value: 'a\nb', line: 2 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT #{abc')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'param', value: 'abc', line: 1 },
    ])
  })

  it('lexes backtick identifiers with doubled backticks and embedded newlines', () => {
    expect(tokenView('SELECT `a``b`, `c\nd`, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'quoted', value: 'a`b', line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'quoted', value: 'c\nd', line: 2 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT `abc')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'quoted', value: 'abc', line: 1 },
    ])
  })

  it('lexes strings with backslash escapes, doubled quotes and newlines', () => {
    const sql = "SELECT 'a\\\\b', 'c''d', \"e\"\"f\", x"
    expect(tokenView(sql)).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: 'a\\b', line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'string', value: "c'd", line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'string', value: 'e"f', line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'word', value: 'x', line: 1 },
    ])
    expect(tokenView("SELECT 'g\nh', x")).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: 'g\nh', line: 2 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView("SELECT 'a\\")).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: 'a', line: 1 },
    ])
  })

  it('lexes two-character operators', () => {
    expect(tokenizeMysqlSql('a <= b >= c <> d != e || f && g := h').map(token => [token.kind, token.value])).toEqual([
      ['word', 'a'], ['symbol', '<='],
      ['word', 'b'], ['symbol', '>='],
      ['word', 'c'], ['symbol', '<>'],
      ['word', 'd'], ['symbol', '!='],
      ['word', 'e'], ['symbol', '||'],
      ['word', 'f'], ['symbol', '&&'],
      ['word', 'g'], ['symbol', ':='],
      ['word', 'h'],
    ])
  })
})

describe('mysql CREATE TABLE parsing', () => {
  it('parses temporary tables, IF NOT EXISTS, schema qualifiers and constraints', () => {
    const parsed = parseMysqlSql('CREATE TEMPORARY TABLE IF NOT EXISTS db.orders (id INT, PRIMARY KEY (id), KEY idx (id))')
    expect(parsed).toEqual({
      kind: 'ddl',
      type: 'CREATE_TABLE',
      ddl: { table: 'orders', actions: [{ kind: 'add', column: 'id' }] },
      tables: ['orders'],
      refs: [],
      issues: [],
    })
  })

  it('rejects malformed IF NOT EXISTS and missing table names', () => {
    for (const sql of ['CREATE TABLE IF NOT orders (id INT)', 'CREATE TABLE IF x (id INT)']) {
      const parsed = parseMysqlSql(sql)
      expect(parsed.kind).toBe('invalid')
      expect(parsed.tables).toEqual([])
      expect(issueStrings(parsed)).toEqual(['sql_syntax_error|expected IF NOT EXISTS after CREATE TABLE|1'])
    }
    for (const sql of ['CREATE TABLE', 'CREATE TABLE (id INT)']) {
      const parsed = parseMysqlSql(sql)
      expect(parsed.kind).toBe('invalid')
      expect(issueStrings(parsed)).toEqual(['sql_syntax_error|missing table name after CREATE TABLE|1'])
    }
  })

  it('requires a column list and records unsupported definitions', () => {
    const noList = parseMysqlSql('CREATE TABLE db.orders.')
    expect(noList.kind).toBe('other')
    expect(noList.tables).toEqual([])
    expect(issueStrings(noList)).toEqual(['unsupported_sql|CREATE TABLE without a column list is not analysed|1'])
    const noList2 = parseMysqlSql('CREATE TABLE orders')
    expect(noList2.kind).toBe('other')
    expect(issueStrings(noList2)).toEqual(['unsupported_sql|CREATE TABLE without a column list is not analysed|1'])

    const badColumn = parseMysqlSql('CREATE TABLE orders (123 INT)')
    expect(badColumn.kind).toBe('ddl')
    expect(badColumn.ddl).toEqual({ table: 'orders', actions: [] })
    expect(issueStrings(badColumn)).toEqual([
      'sql_syntax_error|unrecognized column definition|1',
      'sql_syntax_error|CREATE TABLE has no column definitions|1',
    ])

    const empty = parseMysqlSql('CREATE TABLE orders ()')
    expect(empty.ddl).toEqual({ table: 'orders', actions: [] })
    expect(issueStrings(empty)).toEqual(['sql_syntax_error|CREATE TABLE has no column definitions|1'])

    const constraintOnly = parseMysqlSql('CREATE TABLE orders (PRIMARY KEY (id))')
    expect(constraintOnly.ddl).toEqual({ table: 'orders', actions: [] })
    expect(issueStrings(constraintOnly)).toEqual(['sql_syntax_error|CREATE TABLE has no column definitions|1'])

    const doubleComma = parseMysqlSql('CREATE TABLE orders (id INT,, name INT)')
    expect(doubleComma.kind).toBe('ddl')
    expect(doubleComma.ddl).toEqual({ table: 'orders', actions: [{ kind: 'add', column: 'id' }, { kind: 'add', column: 'name' }] })
    expect(doubleComma.issues).toEqual([])
  })
})

describe('mysql ALTER TABLE parsing', () => {
  it('parses ADD COLUMN, parenthesized column lists and nested parentheses', () => {
    const parsed = parseMysqlSql('ALTER TABLE db.orders ADD COLUMN c INT, ADD (a INT, b DECIMAL(10,2)), ADD `quoted` INT')
    expect(parsed.kind).toBe('ddl')
    expect(parsed.type).toBe('ALTER_TABLE')
    expect(parsed.ddl).toEqual({
      table: 'orders',
      actions: [
        { kind: 'add', column: 'c' },
        { kind: 'add', column: 'a' },
        { kind: 'add', column: 'b' },
        { kind: 'add', column: 'quoted' },
      ],
    })
    expect(parsed.tables).toEqual(['orders'])
    expect(parsed.issues).toEqual([])
  })

  it('ignores constraints and malformed ADD column definitions', () => {
    const skipped = parseMysqlSql('ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES users(id), ADD INDEX idx (a), ADD')
    expect(skipped.kind).toBe('other')
    expect(skipped.tables).toEqual(['orders'])
    expect(skipped.issues).toEqual([])

    const edge = parseMysqlSql('ALTER TABLE orders ADD (d INT,), ADD (, x INT), ADD (123)')
    expect(edge.kind).toBe('ddl')
    expect(edge.ddl).toEqual({ table: 'orders', actions: [{ kind: 'add', column: 'd' }] })
    expect(edge.issues).toEqual([])
  })

  it('parses MODIFY, RENAME COLUMN, ALTER COLUMN and skips index/constraint ALTER', () => {
    const modify = parseMysqlSql('ALTER TABLE orders MODIFY COLUMN a INT, MODIFY b TEXT, MODIFY')
    expect(modify.kind).toBe('ddl')
    expect(modify.ddl).toEqual({ table: 'orders', actions: [{ kind: 'modify', column: 'a' }, { kind: 'modify', column: 'b' }] })

    const rename = parseMysqlSql('ALTER TABLE orders RENAME COLUMN a TO b, RENAME COLUMN a TO 1, RENAME COLUMN 1 TO b, RENAME a TO b, RENAME COLUMN a b')
    expect(rename.kind).toBe('ddl')
    expect(rename.ddl).toEqual({ table: 'orders', actions: [{ kind: 'change', column: 'a', newColumn: 'b' }] })

    const alter = parseMysqlSql('ALTER TABLE orders ALTER COLUMN a SET DEFAULT 1, ALTER b DROP DEFAULT, ALTER COLUMN SET DEFAULT 1, ALTER INDEX idx DISABLED, ALTER CONSTRAINT c')
    expect(alter.kind).toBe('ddl')
    expect(alter.ddl).toEqual({ table: 'orders', actions: [{ kind: 'modify', column: 'a' }, { kind: 'modify', column: 'b' }] })

    const change = parseMysqlSql('ALTER TABLE orders CHANGE COLUMN a b, CHANGE a 1')
    expect(change.kind).toBe('ddl')
    expect(change.ddl).toEqual({ table: 'orders', actions: [{ kind: 'change', column: 'a', newColumn: 'b' }] })
    expect(change.issues).toEqual([])

    const drop = parseMysqlSql('ALTER TABLE orders DROP a, DROP PRIMARY KEY, DROP 123, ADD 123')
    expect(drop.kind).toBe('ddl')
    expect(drop.ddl).toEqual({ table: 'orders', actions: [{ kind: 'drop', column: 'a' }] })
    expect(drop.issues).toEqual([])

    const emptyPart = parseMysqlSql('ALTER TABLE orders ADD a INT, , DROP b')
    expect(emptyPart.kind).toBe('ddl')
    expect(emptyPart.ddl).toEqual({ table: 'orders', actions: [{ kind: 'add', column: 'a' }, { kind: 'drop', column: 'b' }] })
    expect(emptyPart.issues).toEqual([])
  })

  it('rejects missing ALTER table names and returns other without actions', () => {
    for (const sql of ['ALTER TABLE', 'ALTER TABLE ADD c INT']) {
      const parsed = parseMysqlSql(sql)
      expect(parsed.kind).toBe('invalid')
      expect(issueStrings(parsed)).toEqual(['sql_syntax_error|missing table name after ALTER TABLE|1'])
    }
    const noActions = parseMysqlSql('ALTER TABLE orders')
    expect(noActions).toEqual({ kind: 'other', tables: ['orders'], refs: [], issues: [] })
    const onlyIgnored = parseMysqlSql('ALTER TABLE orders ADD')
    expect(onlyIgnored).toEqual({ kind: 'other', tables: ['orders'], refs: [], issues: [] })
  })
})

describe('mysql DDL fallthrough', () => {
  it('returns other for CREATE and ALTER statements that are not tables', () => {
    expect(parseMysqlSql('CREATE INDEX idx ON orders (id)')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
    expect(parseMysqlSql('ALTER VIEW v AS SELECT 1')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
  })
})

describe('mysql SELECT resolution edge cases', () => {
  it('expands stars against known columns and ignores unknown or malformed qualifiers', () => {
    const withKnown = parseMysqlSql('SELECT * FROM orders', known)
    expect(withKnown.tables).toEqual(['orders'])
    expect(withKnown.issues).toEqual([])
    expect(refStrings(withKnown)).toEqual(['table:orders:reads', 'column:orders.id:reads', 'column:orders.customer:reads', 'column:orders.total:reads'])

    const withoutKnown = parseMysqlSql('SELECT * FROM orders')
    expect(withoutKnown.tables).toEqual(['orders'])
    expect(refStrings(withoutKnown)).toEqual(['table:orders:reads'])

    const aliased = parseMysqlSql('SELECT o.* FROM orders o', known)
    expect(aliased.issues).toEqual([])
    expect(refStrings(aliased)).toContain('column:orders.total:reads')
    const tableQualified = parseMysqlSql('SELECT orders.* FROM orders o', known)
    expect(tableQualified.issues).toEqual([])
    expect(refStrings(tableQualified)).toContain('column:orders.id:reads')

    const unknown = parseMysqlSql('SELECT x.* FROM orders')
    expect(unknown.issues).toEqual([{ kind: 'unknown_column_qualifier', detail: 'star qualifier x does not match a table in this statement', line: 1 }])
    expect(unknown.tables).toEqual(['orders'])

    const dotFirst = parseMysqlSql('SELECT *.a FROM orders')
    expect(issueStrings(dotFirst)).toEqual(['unknown_column_qualifier|star qualifier * does not match a table in this statement|1'])
    expect(refStrings(dotFirst)).toEqual(['table:orders:reads'])
    const noDot = parseMysqlSql('SELECT * + a FROM orders')
    expect(noDot.issues).toEqual([])
    expect(refStrings(noDot)).toEqual(['table:orders:reads'])

    const dynamic = parseMysqlSql('SELECT ${col} FROM orders')
    expect(dynamic.issues).toEqual([{ kind: 'dynamic_identifier', detail: 'dynamic SQL expression {col} is not guessed as a column', line: 1 }])
    expect(refStrings(dynamic)).toEqual(['table:orders:reads'])
  })

  it('resolves qualified columns via aliases and reports unknown qualifiers', () => {
    const parsed = parseMysqlSql('SELECT u.id\nFROM users u\nWHERE x.id = 1')
    expect(parsed.tables).toEqual(['users'])
    expect(refStrings(parsed)).toContain('column:users.id:reads')
    expect(issueStrings(parsed)).toContain('unknown_column_qualifier|qualifier x does not match a table in this statement|3')
    const byTable = parseMysqlSql('SELECT users.id FROM users')
    expect(refStrings(byTable)).toContain('column:users.id:reads')
    expect(byTable.issues).toEqual([])
  })

  it('disambiguates unqualified columns across joined tables using known columns', () => {
    const unique = parseMysqlSql('SELECT x FROM a JOIN b ON a.x = b.y', known)
    expect(unique.tables).toEqual(['a', 'b'])
    expect(unique.issues).toEqual([])
    expect(refStrings(unique)).toContain('column:a.x:reads')
    expect(refStrings(unique)).toContain('column:b.y:reads')

    const missing = parseMysqlSql('SELECT z FROM a JOIN b ON a.id = b.id', known)
    expect(issueStrings(missing)).toContain('ambiguous_column|unqualified column z matches no known column of the joined tables|1')

    const ambiguous = parseMysqlSql('SELECT id FROM a JOIN b ON a.id = b.id', known)
    expect(issueStrings(ambiguous)).toContain('ambiguous_column|unqualified column id exists in multiple joined tables|1')

    const selfJoin = parseMysqlSql('SELECT x FROM a a1 JOIN a a2 ON a1.id = a2.id', known)
    expect(selfJoin.issues).toEqual([])
    expect(selfJoin.tables).toEqual(['a'])
    expect(refStrings(selfJoin)).toContain('column:a.x:reads')

    const noKnown = parseMysqlSql('SELECT x FROM a JOIN b ON a.id = b.id')
    expect(issueStrings(noKnown)).toContain('ambiguous_column|unqualified column x matches no known column of the joined tables|1')
  })

  it('handles dotted names, functions, collations and alias skipping', () => {
    const func = parseMysqlSql('SELECT db.myfunc(a) FROM orders')
    expect(func.issues).toEqual([])
    expect(refStrings(func)).toContain('column:orders.a:reads')

    const nonNameAfterDot = parseMysqlSql('SELECT a.1 FROM orders')
    expect(nonNameAfterDot.issues).toEqual([])
    expect(refStrings(nonNameAfterDot)).toContain('column:orders.a:reads')

    const qualifier = parseMysqlSql('SELECT t.a FROM orders t')
    expect(qualifier.issues).toEqual([])
    expect(refStrings(qualifier)).toContain('column:orders.a:reads')

    const collate = parseMysqlSql('SELECT a COLLATE utf8mb4, b AS total FROM orders')
    expect(collate.issues).toEqual([])
    expect(refStrings(collate)).toEqual(['table:orders:reads', 'column:orders.a:reads', 'column:orders.b:reads'])

    const aliasSkip = parseMysqlSql('SELECT a AS total FROM orders WHERE total > 1')
    expect(aliasSkip.issues).toEqual([])
    expect(refStrings(aliasSkip)).not.toContain('column:orders.total:reads')
    expect(refStrings(aliasSkip)).toContain('column:orders.a:reads')

    const asSkip = parseMysqlSql('SELECT a FROM orders WHERE x AS y')
    expect(asSkip.issues).toEqual([])
    expect(refStrings(asSkip)).toEqual(['table:orders:reads', 'column:orders.a:reads', 'column:orders.x:reads'])

    const emptyName = parseMysqlSql('SELECT a FROM orders WHERE `` = 1')
    expect(emptyName.issues).toEqual([])
    expect(refStrings(emptyName)).toEqual(['table:orders:reads', 'column:orders.a:reads'])

    const starName = parseMysqlSql('SELECT a FROM orders WHERE `*` = 1')
    expect(starName.issues).toEqual([])
    expect(refStrings(starName)).toEqual(['table:orders:reads', 'column:orders.a:reads'])
  })

  it('skips empty select items and handles AS aliases inside and outside parentheses', () => {
    const emptyItems = parseMysqlSql('SELECT a,, b FROM orders')
    expect(emptyItems.issues).toEqual([])
    expect(refStrings(emptyItems)).toEqual(['table:orders:reads', 'column:orders.a:reads', 'column:orders.b:reads'])

    const missingAlias = parseMysqlSql('SELECT a AS FROM orders')
    expect(missingAlias.issues).toEqual([])
    expect(refStrings(missingAlias)).toEqual(['table:orders:reads', 'column:orders.a:reads'])

    const parensAndAs = parseMysqlSql('SELECT f(a) AS total, (b) FROM orders')
    expect(parensAndAs.issues).toEqual([])
    expect(refStrings(parensAndAs)).toContain('column:orders.a:reads')
    expect(refStrings(parensAndAs)).toContain('column:orders.b:reads')

    const asInsideParens = parseMysqlSql('SELECT f(a AS b) FROM orders')
    expect(asInsideParens.issues).toEqual([])
    expect(refStrings(asInsideParens)).toEqual(['table:orders:reads', 'column:orders.a:reads'])
  })

  it('handles implicit aliases and rejects aliasing keyword or dotted lookalikes', () => {
    const implicit = parseMysqlSql('SELECT a x FROM orders WHERE x = 1')
    expect(implicit.issues).toEqual([])
    expect(refStrings(implicit)).toEqual(['table:orders:reads', 'column:orders.a:reads'])

    const keywordLast = parseMysqlSql('SELECT a DESC FROM orders')
    expect(keywordLast.issues).toEqual([])
    expect(refStrings(keywordLast)).toEqual(['table:orders:reads', 'column:orders.a:reads'])

    const dotted = parseMysqlSql('SELECT orders.a FROM orders')
    expect(dotted.issues).toEqual([])
    expect(refStrings(dotted)).toEqual(['table:orders:reads', 'column:orders.a:reads'])

    const doubleColon = parseMysqlSql('SELECT `::` b FROM orders')
    expect(doubleColon.issues).toEqual([])
    expect(refStrings(doubleColon)).toEqual(['table:orders:reads', 'column:orders.:::reads', 'column:orders.b:reads'])
  })

  it('parses SELECT without FROM or select-list items', () => {
    expect(parseMysqlSql('SELECT 1')).toEqual({ kind: 'dml', type: 'SELECT', tables: [], refs: [], issues: [] })
    for (const sql of ['SELECT 1 WHERE 1 = 1', 'SELECT 1 ORDER BY 1', 'SELECT 1 GROUP BY 1', 'SELECT 1 LIMIT 1', 'SELECT 1 FOR UPDATE']) {
      expect(parseMysqlSql(sql)).toEqual({ kind: 'dml', type: 'SELECT', tables: [], refs: [], issues: [] })
    }
    const noItems = parseMysqlSql('SELECT FROM orders')
    expect(noItems.issues).toEqual([])
    expect(noItems.tables).toEqual(['orders'])
    expect(refStrings(noItems)).toEqual(['table:orders:reads'])
    const noTable = parseMysqlSql('SELECT a WHERE a = 1')
    expect(issueStrings(noTable)).toContain('unknown_table_for_column|column a has no resolved table|1')
  })

  it('skips select modifiers before the select list', () => {
    const parsed = parseMysqlSql('SELECT SQL_NO_CACHE DISTINCT HIGH_PRIORITY a FROM orders')
    expect(parsed.issues).toEqual([])
    expect(refStrings(parsed)).toEqual(['table:orders:reads', 'column:orders.a:reads'])
    const all = parseMysqlSql('SELECT ALL a FROM orders')
    expect(refStrings(all)).toEqual(['table:orders:reads', 'column:orders.a:reads'])
  })
})

describe('mysql FROM clause edge cases', () => {
  it('parses aliases, schema-qualified tables and alias-less table factors', () => {
    const asAlias = parseMysqlSql('SELECT o.id FROM orders AS o WHERE o.id = 1')
    expect(asAlias.issues).toEqual([])
    expect(refStrings(asAlias)).toContain('column:orders.id:reads')
    const implicitAlias = parseMysqlSql('SELECT id FROM db.orders o')
    expect(implicitAlias.issues).toEqual([])
    expect(implicitAlias.tables).toEqual(['orders'])
    expect(refStrings(implicitAlias)).toContain('column:orders.id:reads')
    const noAlias = parseMysqlSql('SELECT id FROM orders 123')
    expect(noAlias.issues).toEqual([])
    expect(refStrings(noAlias)).toEqual(['table:orders:reads', 'column:orders.id:reads'])
    const brokenAs = parseMysqlSql('SELECT id FROM orders AS WHERE')
    expect(brokenAs.issues).toEqual([])
    expect(refStrings(brokenAs)).toEqual(['table:orders:reads', 'column:orders.id:reads'])
    const nonName = parseMysqlSql('SELECT 1 FROM WHERE')
    expect(nonName.kind).toBe('dml')
    expect(nonName.tables).toEqual([])
    expect(nonName.refs).toEqual([])
    expect(nonName.issues).toEqual([])
  })

  it('handles JOIN, STRAIGHT_JOIN, comma joins and ON/USING conditions', () => {
    const join = parseMysqlSql('SELECT a.id FROM a JOIN b ON a.id = b.id')
    expect(join.issues).toEqual([])
    expect(join.tables).toEqual(['a', 'b'])
    expect(refStrings(join)).toContain('column:b.id:reads')
    const straight = parseMysqlSql('SELECT a.id FROM a STRAIGHT_JOIN b ON a.id = b.id')
    expect(straight.tables).toEqual(['a', 'b'])
    const comma = parseMysqlSql('SELECT a.id FROM a, b WHERE a.id = b.id')
    expect(comma.tables).toEqual(['a', 'b'])
    const joinUsing = parseMysqlSql('SELECT * FROM a JOIN b USING (id)', known)
    expect(issueStrings(joinUsing)).toContain('ambiguous_column|unqualified column id exists in multiple joined tables|1')
    expect(joinUsing.tables).toEqual(['a', 'b'])
    const commaInCondition = parseMysqlSql('SELECT a.id FROM a JOIN b ON a.id = b.id, c', known)
    expect(commaInCondition.tables).toEqual(['a', 'b'])
    const parenCondition = parseMysqlSql('SELECT * FROM a JOIN b ON (a.x = b.y) WHERE a.id = 1')
    expect(parenCondition.issues).toEqual([])
    expect(parenCondition.tables).toEqual(['a', 'b'])
    expect(refStrings(parenCondition)).toContain('column:a.x:reads')
    expect(refStrings(parenCondition)).toContain('column:b.y:reads')
  })

  it('skips parenthesized FROM subqueries until the alias and keeps reading later tables', () => {
    const derived = parseMysqlSql('SELECT * FROM (SELECT a FROM t) d JOIN u ON d.a = u.id')
    expect(derived.tables).toEqual(['d', 'u'])
    expect(issueStrings(derived)).toEqual([
      'ambiguous_column|unqualified column a matches no known column of the joined tables|1',
      'ambiguous_column|unqualified column t matches no known column of the joined tables|1',
    ])
    expect(refStrings(derived)).toContain('column:d.a:reads')
    expect(refStrings(derived)).toContain('column:u.id:reads')
    const nested = parseMysqlSql('SELECT * FROM (SELECT a FROM (SELECT 1) x) d')
    expect(nested.tables).toEqual(['d'])
    expect(nested.issues).toEqual([])
    const deleteDerived = parseMysqlSql('DELETE FROM (SELECT 1) x')
    expect(deleteDerived.kind).toBe('dml')
    expect(deleteDerived.type).toBe('DELETE')
    expect(deleteDerived.tables).toEqual(['x'])
    expect(refStrings(deleteDerived)).toEqual(['table:x:writes', 'table:x:reads'])
    expect(deleteDerived.issues).toEqual([])
  })
})

describe('mysql UPDATE parsing', () => {
  it('parses modifiers, assignments, qualifiers and WHERE references', () => {
    const parsed = parseMysqlSql('UPDATE LOW_PRIORITY IGNORE orders SET total = 1 WHERE id = 2')
    expect(parsed.kind).toBe('dml')
    expect(parsed.type).toBe('UPDATE')
    expect(parsed.tables).toEqual(['orders'])
    expect(parsed.issues).toEqual([])
    expect(refStrings(parsed)).toEqual(['table:orders:writes', 'column:orders.total:writes', 'column:orders.id:reads'])
    const qualified = parseMysqlSql('UPDATE orders o SET o.total = o.total + 1 WHERE o.id = 1')
    expect(qualified.issues).toEqual([])
    expect(refStrings(qualified)).toContain('column:orders.total:writes')
    expect(refStrings(qualified)).toContain('column:orders.total:reads')
    const plain = parseMysqlSql('UPDATE orders SET total = 1')
    expect(plain.issues).toEqual([])
    expect(refStrings(plain)).toContain('column:orders.total:writes')
  })

  it('reports malformed assignments and missing SET clauses', () => {
    const malformed = parseMysqlSql('UPDATE orders SET total 1')
    expect(malformed.tables).toEqual(['orders'])
    expect(issueStrings(malformed)).toContain('sql_syntax_error|malformed UPDATE assignment|1')
    const emptyLhs = parseMysqlSql('UPDATE orders SET = 1')
    expect(issueStrings(emptyLhs)).toContain('sql_syntax_error|malformed UPDATE assignment|1')
    const noColumn = parseMysqlSql('UPDATE orders SET 1 = 2')
    expect(issueStrings(noColumn)).toContain('sql_syntax_error|UPDATE assignment has no column|1')
    const noSet = parseMysqlSql('UPDATE orders WHERE id = 1')
    expect(noSet.kind).toBe('dml')
    expect(noSet.tables).toEqual([])
    expect(noSet.refs).toEqual([])
    expect(issueStrings(noSet)).toEqual(['sql_syntax_error|UPDATE without SET clause|1'])
    const bare = parseMysqlSql('UPDATE')
    expect(bare).toEqual({ kind: 'dml', type: 'UPDATE', tables: [], refs: [], issues: [{ kind: 'sql_syntax_error', detail: 'UPDATE without SET clause', line: 1 }] })
    const emptyPart = parseMysqlSql('UPDATE orders SET , total = 1')
    expect(emptyPart.tables).toEqual(['orders'])
    expect(issueStrings(emptyPart)).toEqual(['sql_syntax_error|malformed UPDATE assignment|1'])
    expect(refStrings(emptyPart)).toEqual(['table:orders:writes', 'column:orders.total:writes'])
  })

  it('handles parenthesized assignments, subqueries and ORDER/LIMIT clauses', () => {
    const parens = parseMysqlSql('UPDATE orders SET (total) = (1), (id) = 2')
    expect(parens.issues).toEqual([])
    expect(refStrings(parens)).toContain('column:orders.total:writes')
    expect(refStrings(parens)).toContain('column:orders.id:writes')
    const subquery = parseMysqlSql('UPDATE orders SET total = (SELECT sum(x) FROM a) WHERE id = 1')
    expect(subquery.issues).toEqual([])
    expect(subquery.tables).toEqual(['orders'])
    expect(refStrings(subquery)).toContain('column:orders.total:writes')
    const ordered = parseMysqlSql('UPDATE orders SET total = 1 ORDER BY total LIMIT 5 ORDER BY id LIMIT 2')
    expect(ordered.issues).toEqual([])
    expect(ordered.tables).toEqual(['orders'])
    expect(refStrings(ordered)).toContain('column:orders.total:writes')
    const whereOrder = parseMysqlSql('UPDATE orders SET total = 1 WHERE id = 2 ORDER BY id LIMIT 1')
    expect(whereOrder.issues).toEqual([])
    expect(refStrings(whereOrder)).toContain('column:orders.id:reads')
  })

  it('handles joined and comma-separated multi-table updates', () => {
    const joined = parseMysqlSql('UPDATE a JOIN b ON a.id = b.id SET a.x = 1')
    expect(joined.tables).toEqual(['a', 'b'])
    expect(joined.issues).toEqual([])
    expect(refStrings(joined)).toContain('table:a:writes')
    expect(refStrings(joined)).toContain('table:b:writes')
    expect(refStrings(joined)).toContain('table:b:reads')
    expect(refStrings(joined)).toContain('column:a.x:writes')
    const comma = parseMysqlSql('UPDATE a, b SET a.x = 1')
    expect(comma.tables).toEqual(['a', 'b'])
    expect(comma.issues).toEqual([])
    expect(refStrings(comma)).toContain('table:b:reads')
  })
})

describe('mysql INSERT parsing', () => {
  it('parses modifiers, column lists, VALUES and known-column writes', () => {
    const parsed = parseMysqlSql("INSERT LOW_PRIORITY DELAYED HIGH_PRIORITY IGNORE INTO orders (customer, total) VALUES ('c', 10)")
    expect(parsed.kind).toBe('dml')
    expect(parsed.type).toBe('INSERT')
    expect(parsed.tables).toEqual(['orders'])
    expect(parsed.issues).toEqual([])
    expect(refStrings(parsed)).toEqual(['table:orders:writes', 'column:orders.customer:writes', 'column:orders.total:writes'])
    const withKnown = parseMysqlSql('INSERT INTO orders VALUES (customer, 10)', known)
    expect(withKnown.issues).toEqual([])
    expect(refStrings(withKnown)).toContain('column:orders.customer:reads')
    expect(refStrings(withKnown)).toContain('column:orders.id:writes')
    expect(refStrings(withKnown)).toContain('column:orders.total:writes')
    const withoutKnown = parseMysqlSql('INSERT INTO orders VALUES (1)')
    expect(withoutKnown.issues).toEqual([])
    expect(refStrings(withoutKnown)).toEqual(['table:orders:writes'])
    const plainInsert = parseMysqlSql('INSERT INTO orders (customer) VALUES (1)')
    expect(plainInsert.issues).toEqual([])
    expect(refStrings(plainInsert)).toEqual(['table:orders:writes', 'column:orders.customer:writes'])
  })

  it('handles numeric column-list items, missing column list metadata and empty value lists', () => {
    const numericCols = parseMysqlSql('INSERT INTO orders (1, 2) VALUES (3)')
    expect(numericCols.issues).toEqual([])
    expect(refStrings(numericCols)).toEqual(['table:orders:writes'])
    const noSources = parseMysqlSql('INSERT INTO orders')
    expect(noSources.kind).toBe('dml')
    expect(noSources.tables).toEqual(['orders'])
    expect(issueStrings(noSources)).toEqual(['unsupported_sql|INSERT without column list, VALUES or SELECT is not analysed|1'])
    const onlyColumns = parseMysqlSql('INSERT INTO orders (customer)')
    expect(onlyColumns.issues).toEqual([])
    expect(refStrings(onlyColumns)).toEqual(['table:orders:writes', 'column:orders.customer:writes'])
    const bare = parseMysqlSql('INSERT INTO')
    expect(bare.kind).toBe('dml')
    expect(bare.tables).toEqual([])
    expect(bare.refs).toEqual([])
    expect(bare.issues).toEqual([])
    const derived = parseMysqlSql('INSERT INTO (SELECT 1) VALUES (1)')
    expect(derived.tables).toEqual([])
    expect(issueStrings(derived)).toEqual(['subquery_or_derived_table|derived tables/subqueries are not resolved to physical tables|1'])
    const nestedDerived = parseMysqlSql('INSERT INTO (SELECT (1)) VALUES (1)')
    expect(nestedDerived.tables).toEqual([])
    expect(nestedDerived.refs).toEqual([])
    expect(issueStrings(nestedDerived)).toEqual(['subquery_or_derived_table|derived tables/subqueries are not resolved to physical tables|1'])
    const bareInsert = parseMysqlSql('INSERT')
    expect(bareInsert).toEqual({ kind: 'dml', type: 'INSERT', tables: [], refs: [], issues: [] })
    const nestedColumn = parseMysqlSql('INSERT INTO orders (total DECIMAL(10,2)) VALUES (1)')
    expect(nestedColumn.issues).toEqual([])
    expect(refStrings(nestedColumn)).toEqual(['table:orders:writes', 'column:orders.total:writes'])
  })

  it('handles INSERT ... SELECT and ON DUPLICATE KEY UPDATE', () => {
    const selectInsert = parseMysqlSql('INSERT INTO orders (customer) SELECT a FROM a')
    expect(selectInsert.tables).toEqual(['orders'])
    expect(selectInsert.issues).toEqual([])
    expect(refStrings(selectInsert)).toContain('table:a:reads')
    expect(refStrings(selectInsert)).toContain('column:orders.customer:writes')
    const selectWithDuplicate = parseMysqlSql('INSERT INTO orders (customer) SELECT a FROM a ON DUPLICATE KEY UPDATE total = 1')
    expect(selectWithDuplicate.issues).toEqual([])
    expect(refStrings(selectWithDuplicate)).toContain('table:a:reads')
    expect(refStrings(selectWithDuplicate)).toContain('column:orders.total:writes')
    const duplicateValues = parseMysqlSql('INSERT INTO orders (customer) VALUES (1) ON DUPLICATE KEY UPDATE total = VALUES(total)')
    expect(duplicateValues.issues).toEqual([])
    expect(refStrings(duplicateValues)).toContain('column:orders.total:writes')
    expect(refStrings(duplicateValues)).toContain('column:orders.total:reads')
    const nestedValues = parseMysqlSql('INSERT INTO orders (customer) VALUES ((SELECT 1))')
    expect(nestedValues.issues).toEqual([])
    expect(nestedValues.tables).toEqual(['orders'])
  })

  it('ignores malformed ON DUPLICATE assignment parts and selects without UPDATE', () => {
    const malformed = parseMysqlSql('INSERT INTO orders (customer) VALUES (1) ON DUPLICATE KEY UPDATE customer, = 2, 1 = 2')
    expect(malformed.issues).toEqual([])
    expect(refStrings(malformed)).toEqual(['table:orders:writes', 'column:orders.customer:writes'])
    const noUpdate = parseMysqlSql('INSERT INTO orders (customer) VALUES (1) ON DUPLICATE KEY INSERT')
    expect(noUpdate.issues).toEqual([])
    expect(refStrings(noUpdate)).toEqual(['table:orders:writes', 'column:orders.customer:writes'])
  })
})

describe('mysql DELETE parsing', () => {
  it('records write and read table refs plus WHERE columns', () => {
    const parsed = parseMysqlSql('DELETE FROM orders WHERE id = 1')
    expect(parsed.kind).toBe('dml')
    expect(parsed.type).toBe('DELETE')
    expect(parsed.tables).toEqual(['orders'])
    expect(parsed.issues).toEqual([])
    expect(refStrings(parsed)).toEqual(['table:orders:writes', 'table:orders:reads', 'column:orders.id:reads'])
    const parens = parseMysqlSql('DELETE (FROM) FROM orders WHERE (id = 1)')
    expect(parens.tables).toEqual(['orders'])
    expect(parens.issues).toEqual([])
    expect(refStrings(parens)).toContain('column:orders.id:reads')
  })

  it('reports DELETE without FROM', () => {
    const parsed = parseMysqlSql('DELETE orders')
    expect(parsed.kind).toBe('dml')
    expect(parsed.tables).toEqual([])
    expect(parsed.refs).toEqual([])
    expect(issueStrings(parsed)).toEqual(['sql_syntax_error|DELETE without FROM|1'])
    const bare = parseMysqlSql('DELETE')
    expect(issueStrings(bare)).toEqual(['sql_syntax_error|DELETE without FROM|1'])
  })
})

describe('mysql UNION, TRUNCATE and fallthrough', () => {
  it('splits top-level UNION branches and merges refs', () => {
    const parsed = parseMysqlSql('SELECT (a) FROM t UNION ALL SELECT b FROM u')
    expect(parsed.kind).toBe('dml')
    expect(parsed.type).toBe('SELECT')
    expect(parsed.tables).toEqual(['t', 'u'])
    expect(parsed.issues).toEqual([])
    expect(refStrings(parsed)).toContain('column:t.a:reads')
    expect(refStrings(parsed)).toContain('column:u.b:reads')
    const distinct = parseMysqlSql('SELECT a FROM t UNION DISTINCT SELECT b FROM u')
    expect(distinct.tables).toEqual(['t', 'u'])
    const sameTable = parseMysqlSql('SELECT a FROM t UNION SELECT b FROM t')
    expect(sameTable.tables).toEqual(['t'])
    expect(refStrings(sameTable)).toContain('column:t.a:reads')
    expect(refStrings(sameTable)).toContain('column:t.b:reads')
  })

  it('falls back to a single SELECT for nested or trailing UNIONs and missing SELECT branches', () => {
    const nested = parseMysqlSql('SELECT a FROM t WHERE x IN (SELECT b FROM u UNION SELECT c FROM v)')
    expect(nested.kind).toBe('dml')
    expect(nested.tables).toEqual(['t'])
    const trailing = parseMysqlSql('SELECT a FROM t UNION')
    expect(trailing.kind).toBe('dml')
    expect(trailing.tables).toEqual(['t'])
    const missingBranchSelect = parseMysqlSql('SELECT a FROM t UNION 1')
    expect(missingBranchSelect.tables).toEqual(['t'])
    expect(refStrings(missingBranchSelect)).toEqual(['table:t:reads', 'column:t.a:reads'])
  })

  it('parses TRUNCATE with optional TABLE and returns other for missing names', () => {
    expect(parseMysqlSql('TRUNCATE TABLE Orders')).toEqual({
      kind: 'dml',
      type: 'TRUNCATE',
      tables: ['orders'],
      refs: [{ target: 'table', table: 'orders', access: 'writes' }],
      issues: [],
    })
    expect(parseMysqlSql('TRUNCATE orders')).toEqual({
      kind: 'dml',
      type: 'TRUNCATE',
      tables: ['orders'],
      refs: [{ target: 'table', table: 'orders', access: 'writes' }],
      issues: [],
    })
    expect(parseMysqlSql('TRUNCATE TABLE')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
    expect(parseMysqlSql('SHOW TABLES')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
  })

  it('returns other or invalid for empty, commented and malformed input', () => {
    expect(parseMysqlSql('')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
    expect(parseMysqlSql('   ')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
    expect(parseMysqlSql('-- comment')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
    for (const sql of ['SELECT )', 'SELECT (1']) {
      const parsed = parseMysqlSql(sql)
      expect(parsed.kind).toBe('invalid')
      expect(parsed.tables).toEqual([])
      expect(issueStrings(parsed)).toEqual(['sql_syntax_error|unbalanced parentheses|1'])
    }
    for (const sql of ["SELECT 'abc", 'SELECT 1 /* open']) {
      const parsed = parseMysqlSql(sql)
      expect(parsed.kind).toBe('invalid')
      expect(parsed.tables).toEqual([])
      expect(parsed.refs).toEqual([])
      expect(issueStrings(parsed)).toEqual(['sql_syntax_error|unterminated SQL string, quoted identifier or block comment|1'])
    }
  })
})
