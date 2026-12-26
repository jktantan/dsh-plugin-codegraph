import { describe, expect, it } from 'vitest'
import { parseSql, splitSqlStatements, tokenizeSql } from '../src/mybatis-sql.ts'
import type { ParsedSql } from '../src/mybatis-sql.ts'

const generic = { dialect: 'generic' as const }
const mysql = { dialect: 'mysql' as const }

function columnSet(parsed: ParsedSql): string[] {
  return [...new Set(parsed.refs.filter(ref => ref.target === 'column').map(ref => `${ref.table}.${ref.column}:${ref.access}`))].sort()
}

describe('parseSql generic dialect', () => {
  it('parses the common SELECT subset with parameters that are not columns', () => {
    const ok = parseSql('SELECT u.id, u.name FROM users u JOIN orders o ON o.user_id = u.id WHERE u.status = ? AND u.id = $1', generic)
    expect(ok.kind).toBe('dml')
    expect(ok.tables).toEqual(['users', 'orders'])
    expect(ok.issues).toEqual([])
    expect(ok.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'reads' },
      { target: 'table', table: 'orders', access: 'reads' },
      { target: 'column', table: 'users', column: 'id', access: 'reads' },
      { target: 'column', table: 'orders', column: 'user_id', access: 'reads' },
      { target: 'column', table: 'users', column: 'status', access: 'reads' },
    ]))
    expect(ok.refs.some(ref => ref.target === 'column' && ref.column === '$1')).toBe(false)
    expect(ok.refs.filter(ref => ref.target === 'column').every(ref => ref.table === 'users' || ref.table === 'orders')).toBe(true)
  })

  it('treats named, positional and MyBatis parameters as values rather than columns', () => {
    const parsed = parseSql('SELECT id FROM users WHERE id = :id AND name = #{name} AND status = ? AND tenant_id = $2', generic)
    expect(parsed.kind).toBe('dml')
    expect(parsed.issues).toEqual([])
    expect(columnSet(parsed)).toEqual(['users.id:reads', 'users.name:reads', 'users.status:reads', 'users.tenant_id:reads'])
    const columns = parsed.refs.filter(ref => ref.target === 'column').map(ref => ref.column)
    expect(columns).not.toContain(':id')
    expect(columns).not.toContain('$2')
    expect(columns).not.toContain('?')
  })

  it('does not treat keywords, types, function names or operators as columns', () => {
    const parsed = parseSql('SELECT COUNT(*), COALESCE(u.name, ?), CAST(u.id AS VARCHAR(20)) FROM users u WHERE u.id BETWEEN ? AND ? AND u.name LIKE ? ORDER BY u.name DESC LIMIT 10 OFFSET 5', generic)
    expect(parsed.kind).toBe('dml')
    expect(parsed.issues).toEqual([])
    expect(columnSet(parsed)).toEqual(['users.id:reads', 'users.name:reads'])
    expect(parsed.refs.filter(ref => ref.target === 'column').every(ref => ref.table === 'users' && (ref.column === 'id' || ref.column === 'name'))).toBe(true)
  })

  it('expands stars from known columns and resolves only provably unique unqualified columns across joins', () => {
    const known = new Map([['users', new Set(['id', 'name'])], ['orders', new Set(['id', 'user_id'])]])
    const star = parseSql('SELECT * FROM users', { dialect: 'generic', known })
    expect(star.issues).toEqual([])
    expect(columnSet(star)).toEqual(['users.id:reads', 'users.name:reads'])
    const countStar = parseSql('SELECT COUNT(*) FROM orders', { dialect: 'generic', known })
    expect(countStar.issues).toEqual([])
    expect(columnSet(countStar)).toEqual([])
    const unique = parseSql('SELECT user_id FROM orders o JOIN users u ON o.user_id = u.id', { dialect: 'generic', known })
    expect(unique.issues).toEqual([])
    expect(columnSet(unique)).toContain('orders.user_id:reads')
    const ambiguous = parseSql('SELECT id FROM orders o JOIN users u ON o.user_id = u.id', { dialect: 'generic', known })
    expect(ambiguous.issues.some(issue => issue.kind === 'ambiguous_column')).toBe(true)
    expect(ambiguous.refs).toEqual([])
    expect(ambiguous.tables).toEqual([])
    const unknown = parseSql('SELECT id FROM orders o JOIN users u ON o.user_id = u.id', generic)
    expect(unknown.issues.some(issue => issue.kind === 'ambiguous_column')).toBe(true)
    expect(unknown.refs).toEqual([])
    expect(unknown.tables).toEqual([])
  })

  it('parses GROUP BY, HAVING and LEFT JOIN without counting select aliases as columns', () => {
    const known = new Map([['users', new Set(['id', 'status'])], ['orders', new Set(['id', 'user_id', 'total'])]])
    const parsed = parseSql('SELECT u.status, COUNT(o.id) AS order_count, SUM(o.total) total_amount FROM users u LEFT JOIN orders o ON o.user_id = u.id GROUP BY u.status HAVING COUNT(o.id) > ? ORDER BY order_count DESC LIMIT 5', { dialect: 'generic', known })
    expect(parsed.kind).toBe('dml')
    expect(parsed.issues).toEqual([])
    expect(parsed.tables).toEqual(['users', 'orders'])
    expect(columnSet(parsed)).toEqual(['orders.id:reads', 'orders.total:reads', 'orders.user_id:reads', 'users.id:reads', 'users.status:reads'])
  })

  it('parses JOIN ... USING only when the joined tables provably have the column', () => {
    const known = new Map([['orders', new Set(['id', 'user_id'])], ['users', new Set(['id', 'name'])]])
    const parsed = parseSql('SELECT o.id, u.name, o.user_id FROM orders o JOIN users u USING (id)', { dialect: 'generic', known })
    expect(parsed.kind).toBe('dml')
    expect(parsed.issues).toEqual([])
    expect(columnSet(parsed)).toEqual(['orders.id:reads', 'orders.user_id:reads', 'users.id:reads', 'users.name:reads'])
    const unproven = parseSql('SELECT o.id, u.name FROM orders o JOIN users u USING (id)', generic)
    expect(unproven.refs).toEqual([])
    expect(unproven.issues.some(issue => issue.kind === 'ambiguous_column')).toBe(true)
  })

  it('parses INSERT VALUES with a column list and multi-row tuples', () => {
    const ins = parseSql("INSERT INTO users (id, name, status) VALUES (?, ?, 'active'), (?, ?, 'disabled')", generic)
    expect(ins.kind).toBe('dml')
    expect(ins.issues).toEqual([])
    expect(ins.tables).toEqual(['users'])
    expect(ins.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'writes' },
      { target: 'column', table: 'users', column: 'id', access: 'writes' },
      { target: 'column', table: 'users', column: 'name', access: 'writes' },
      { target: 'column', table: 'users', column: 'status', access: 'writes' },
    ]))
    expect(ins.refs.filter(ref => ref.target === 'column').every(ref => ref.access === 'writes')).toBe(true)
    const known = new Map([['users', new Set(['id', 'name'])]])
    const withoutColumns = parseSql("INSERT INTO users VALUES (1, 'a')", { dialect: 'generic', known })
    expect(withoutColumns.issues).toEqual([])
    expect(columnSet(withoutColumns)).toEqual(['users.id:writes', 'users.name:writes'])
  })

  it('parses INSERT ... SELECT as target writes plus source reads', () => {
    const ins = parseSql('INSERT INTO archive_users (id, name) SELECT u.id, u.name FROM users u WHERE u.status = ?', generic)
    expect(ins.kind).toBe('dml')
    expect(ins.issues).toEqual([])
    expect(ins.tables).toEqual(['archive_users', 'users'])
    expect(ins.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'archive_users', access: 'writes' },
      { target: 'column', table: 'archive_users', column: 'id', access: 'writes' },
      { target: 'column', table: 'archive_users', column: 'name', access: 'writes' },
      { target: 'table', table: 'users', access: 'reads' },
      { target: 'column', table: 'users', column: 'id', access: 'reads' },
      { target: 'column', table: 'users', column: 'name', access: 'reads' },
      { target: 'column', table: 'users', column: 'status', access: 'reads' },
    ]))
  })

  it('parses UPDATE SET as writes and the CASE/WHERE expressions as reads', () => {
    const upd = parseSql('UPDATE users u SET u.name = ?, status = CASE WHEN u.status = ? THEN ? ELSE ? END, updated_at = CURRENT_TIMESTAMP WHERE u.id = :id', generic)
    expect(upd.kind).toBe('dml')
    expect(upd.issues).toEqual([])
    expect(upd.tables).toEqual(['users'])
    expect(upd.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'writes' },
      { target: 'column', table: 'users', column: 'name', access: 'writes' },
      { target: 'column', table: 'users', column: 'status', access: 'writes' },
      { target: 'column', table: 'users', column: 'updated_at', access: 'writes' },
      { target: 'column', table: 'users', column: 'status', access: 'reads' },
      { target: 'column', table: 'users', column: 'id', access: 'reads' },
    ]))
    expect(upd.refs.filter(ref => ref.target === 'column' && ref.access === 'writes').map(ref => ref.column).sort()).toEqual(['name', 'status', 'updated_at'])
    const fake = ['CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CURRENT_TIMESTAMP']
    expect(upd.refs.some(ref => ref.target === 'column' && fake.includes((ref.column ?? '').toUpperCase()))).toBe(false)
    const arithmetic = parseSql('UPDATE counters SET total = total + 1 WHERE id = ?', generic)
    expect(arithmetic.issues).toEqual([])
    expect(columnSet(arithmetic)).toEqual(['counters.id:reads', 'counters.total:reads', 'counters.total:writes'])
  })

  it('parses DELETE and TRUNCATE', () => {
    const del = parseSql('DELETE FROM users WHERE id = ? AND status = :status', generic)
    expect(del.kind).toBe('dml')
    expect(del.issues).toEqual([])
    expect(del.tables).toEqual(['users'])
    expect(del.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'writes' },
      { target: 'table', table: 'users', access: 'reads' },
      { target: 'column', table: 'users', column: 'id', access: 'reads' },
      { target: 'column', table: 'users', column: 'status', access: 'reads' },
    ]))
    const trunc = parseSql('TRUNCATE TABLE audit_log', generic)
    expect(trunc).toEqual({ kind: 'dml', type: 'TRUNCATE', tables: ['audit_log'], refs: [{ target: 'table', table: 'audit_log', access: 'writes' }], issues: [] })
  })

  it('parses CREATE TABLE IF NOT EXISTS and skips table-level constraints', () => {
    const ddl = parseSql('CREATE TABLE IF NOT EXISTS users (id BIGINT PRIMARY KEY, name VARCHAR(64) NOT NULL, email VARCHAR(128), UNIQUE (email), CONSTRAINT fk_org FOREIGN KEY (org_id) REFERENCES orgs (id))', generic)
    expect(ddl.kind).toBe('ddl')
    expect(ddl.type).toBe('CREATE_TABLE')
    expect(ddl.ddl).toEqual({ table: 'users', actions: [{ kind: 'add', column: 'id' }, { kind: 'add', column: 'name' }, { kind: 'add', column: 'email' }] })
    expect(ddl.tables).toEqual(['users'])
    expect(ddl.refs).toEqual([])
    expect(ddl.issues).toEqual([])
    const plain = parseSql('CREATE TABLE simple_users (id BIGINT, name VARCHAR(64))', generic)
    expect(plain.ddl).toEqual({ table: 'simple_users', actions: [{ kind: 'add', column: 'id' }, { kind: 'add', column: 'name' }] })
  })

  it('parses ALTER TABLE ADD/DROP/RENAME/ALTER TYPE column actions as DDL actions', () => {
    const add = parseSql('ALTER TABLE users ADD COLUMN nickname VARCHAR(64)', generic)
    expect(add.kind).toBe('ddl')
    expect(add.type).toBe('ALTER_TABLE')
    expect(add.ddl).toEqual({ table: 'users', actions: [{ kind: 'add', column: 'nickname' }] })
    expect(add.tables).toEqual(['users'])
    expect(add.refs).toEqual([])
    expect(add.issues).toEqual([])
    expect(parseSql('ALTER TABLE users ADD nickname VARCHAR(64)', generic).ddl).toEqual({ table: 'users', actions: [{ kind: 'add', column: 'nickname' }] })
    expect(parseSql('ALTER TABLE users DROP COLUMN legacy', generic).ddl).toEqual({ table: 'users', actions: [{ kind: 'drop', column: 'legacy' }] })
    expect(parseSql('ALTER TABLE users RENAME COLUMN name TO full_name', generic).ddl).toEqual({ table: 'users', actions: [{ kind: 'change', column: 'name', newColumn: 'full_name' }] })
    expect(parseSql('ALTER TABLE users ALTER COLUMN name TYPE VARCHAR(255)', generic).ddl).toEqual({ table: 'users', actions: [{ kind: 'modify', column: 'name' }] })
    expect(parseSql('ALTER TABLE users ALTER COLUMN name SET DATA TYPE VARCHAR(255)', generic).ddl).toEqual({ table: 'users', actions: [{ kind: 'modify', column: 'name' }] })
    expect(parseSql('ALTER TABLE users ALTER name TYPE VARCHAR(255)', generic).ddl).toEqual({ table: 'users', actions: [{ kind: 'modify', column: 'name' }] })
    const multiple = parseSql('ALTER TABLE users ADD COLUMN nickname VARCHAR(64), DROP COLUMN legacy, RENAME COLUMN name TO full_name, ALTER COLUMN email TYPE TEXT', generic)
    expect(multiple.issues).toEqual([])
    expect(multiple.ddl).toEqual({ table: 'users', actions: [{ kind: 'add', column: 'nickname' }, { kind: 'drop', column: 'legacy' }, { kind: 'change', column: 'name', newColumn: 'full_name' }, { kind: 'modify', column: 'email' }] })
  })

  it('rejects dialect-specific DDL forms without guessing columns', () => {
    const autoIncrement = parseSql('CREATE TABLE users (id BIGINT AUTO_INCREMENT PRIMARY KEY)', generic)
    expect(autoIncrement.refs).toEqual([])
    expect(autoIncrement.tables).toEqual([])
    expect(autoIncrement.ddl).toBeUndefined()
    expect(autoIncrement.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
    const ifNotExists = parseSql('ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname VARCHAR(64)', generic)
    expect(ifNotExists.refs).toEqual([])
    expect(ifNotExists.ddl).toBeUndefined()
    expect(ifNotExists.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
    const usingCast = parseSql('ALTER TABLE users ALTER COLUMN name TYPE VARCHAR(255) USING name::text', generic)
    expect(usingCast.refs).toEqual([])
    expect(usingCast.ddl).toBeUndefined()
    expect(usingCast.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
  })

  it('rejects dialect-specific/ambiguous syntax from the brief with zero refs and an explicit issue', () => {
    for (const sql of [
      "SELECT id FROM users WHERE name ILIKE '%a%'",
      'SELECT id::text FROM users WHERE id = $1',
      'SELECT $$hello$$ FROM users',
      'SELECT "name" FROM users',
      'SELECT `name` FROM users',
      'SELECT id FROM users # comment',
    ]) {
      const bad = parseSql(sql, { dialect: 'generic' })
      expect(bad.refs).toEqual([])
      expect(bad.tables).toEqual([])
      expect(bad.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
    }
  })

  it('rejects dialect-specific DML/DDL forms beyond the brief with zero refs', () => {
    for (const sql of [
      "INSERT INTO users (id, name) VALUES (1, 'a') ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name",
      "INSERT INTO users (id, name) VALUES (1, 'a') ON DUPLICATE KEY UPDATE name = VALUES(name)",
      'INSERT INTO users (id) VALUES (1) RETURNING id',
      'SELECT id FROM users FETCH FIRST 10 ROWS ONLY',
      'SELECT id FROM users LIMIT 10, 20',
      'REPLACE INTO users (id) VALUES (1)',
      'ALTER TABLE users MODIFY COLUMN name VARCHAR(64)',
      'ALTER TABLE users CHANGE COLUMN name full_name VARCHAR(64)',
      'SELECT id FROM users FOR UPDATE',
    ]) {
      const bad = parseSql(sql, { dialect: 'generic' })
      expect(bad.refs).toEqual([])
      expect(bad.tables).toEqual([])
      expect(bad.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
    }
  })

  it('keeps WITH, views, indexes, DROP and session statements as unsupported_sql_statement gaps with zero refs', () => {
    for (const sql of [
      'WITH recent AS (SELECT id FROM orders) SELECT id FROM recent',
      'CREATE VIEW v AS SELECT id FROM users',
      'CREATE INDEX idx_users_name ON users (name)',
      'DROP TABLE users',
      'SET NAMES utf8mb4',
      'BEGIN',
      'COMMIT',
    ]) {
      const parsed = parseSql(sql, { dialect: 'generic' })
      expect(parsed.refs).toEqual([])
      expect(parsed.tables).toEqual([])
      expect(parsed.kind === 'invalid' || parsed.kind === 'other').toBe(true)
      expect(parsed.issues).toEqual([expect.objectContaining({ kind: 'unsupported_sql_statement' })])
    }
  })

  it('records dynamic fragments as gaps instead of columns and emits no refs for that statement', () => {
    const expr = parseSql('SELECT id, ${extra} FROM users WHERE id = #{id}', generic)
    expect(expr.refs).toEqual([])
    expect(expr.tables).toEqual([])
    expect(expr.issues.some(issue => issue.kind === 'dynamic_identifier')).toBe(true)
    const table = parseSql('SELECT id FROM ${tableName} WHERE id = ?', generic)
    expect(table.refs).toEqual([])
    expect(table.tables).toEqual([])
    expect(table.issues.some(issue => issue.kind === 'dynamic_table_name')).toBe(true)
  })

  it('rejects unterminated literals/comments, unbalanced parentheses and truncated expressions without refs', () => {
    for (const sql of [
      "SELECT id FROM users WHERE name = 'unterminated",
      'SELECT id FROM users /* unterminated',
      'SELECT (id FROM users',
      'SELECT id) FROM users',
      'SELECT id FROM users WHERE id = ? AND',
    ]) {
      const bad = parseSql(sql, { dialect: 'generic' })
      expect(bad.refs).toEqual([])
      expect(bad.tables).toEqual([])
      expect(bad.issues.some(issue => issue.kind === 'sql_syntax_error')).toBe(true)
    }
  })

  it('routes mysql to the unchanged v1 parser', () => {
    const ins = parseSql("INSERT INTO users (id, name) VALUES (1, 'a') ON DUPLICATE KEY UPDATE name = VALUES(name)", mysql)
    expect(ins.kind).toBe('dml')
    expect(ins.tables).toEqual(['users'])
    expect(ins.issues).toEqual([])
    expect(ins.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'writes' },
      { target: 'column', table: 'users', column: 'id', access: 'writes' },
      { target: 'column', table: 'users', column: 'name', access: 'writes' },
    ]))
    const hash = parseSql('SELECT id FROM users # comment', mysql)
    expect(hash.kind).toBe('dml')
    expect(hash.issues).toEqual([])
    expect(hash.tables).toEqual(['users'])
    const backtick = parseSql('SELECT `id` FROM `users` WHERE `id` = #{id}', mysql)
    expect(backtick.kind).toBe('dml')
    expect(backtick.issues).toEqual([])
    expect(columnSet(backtick)).toEqual(['users.id:reads'])
  })

  it('routes postgres to the PostgreSQL adapter instead of the generic parser', () => {
    const pg = parseSql('SELECT id FROM users WHERE name ILIKE $1', { dialect: 'postgres' })
    expect(pg.kind).toBe('dml')
    expect(pg.tables).toEqual(['users'])
    expect(pg.issues).toEqual([])
    expect(columnSet(pg)).toEqual(['users.id:reads', 'users.name:reads'])
    // The same ILIKE syntax stays conservative ambiguity under generic.
    const genericIlike = parseSql('SELECT id FROM users WHERE name ILIKE $1', generic)
    expect(genericIlike.refs).toEqual([])
    expect(genericIlike.tables).toEqual([])
    expect(genericIlike.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
  })
})

describe('SQL dialect split/tokenize entry points', () => {
  it('keeps omitted dialect equivalent to mysql for splitSqlStatements and tokenizeSql', () => {
    const mysqlSql = "SELECT `id` FROM `users` WHERE `id` = #{id}; INSERT INTO `users` (`id`, `name`) VALUES (1, 'a') ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);"
    expect(splitSqlStatements(mysqlSql)).toEqual(splitSqlStatements(mysqlSql, 'mysql'))
    expect(tokenizeSql(mysqlSql)).toEqual(tokenizeSql(mysqlSql, 'mysql'))
    expect(splitSqlStatements(mysqlSql)).toHaveLength(2)
    const tokens = tokenizeSql('SELECT `id` FROM `users` WHERE `id` = #{id}')
    expect(tokens.some(token => token.kind === 'quoted' && token.value === 'id')).toBe(true)
    expect(tokens.some(token => token.kind === 'param' && token.value === 'id')).toBe(true)
  })

  it('splits generic statements on --, /* */ and single-quoted strings but not inside # lines or dollar quotes', () => {
    const genericSql = [
      "SELECT 'a;b' AS s FROM users -- trailing; comment",
      'WHERE id = :id;',
      'SELECT id FROM orders /* block; comment */ WHERE user_id = $1;',
      "SELECT id FROM logs WHERE name = 'it''s'",
    ].join('\n')
    const segments = splitSqlStatements(genericSql, 'generic')
    expect(segments).toHaveLength(3)
    expect(segments[0]!.text).toContain('-- trailing; comment')
    expect(segments[0]!.startLine).toBe(1)
    expect(segments[1]!.startLine).toBe(3)
    expect(segments[2]!.startLine).toBe(4)
    expect(segments[1]!.text).toContain('/* block; comment */')
    const first = parseSql(segments[0]!.text, generic)
    expect(first.issues).toEqual([])
    expect(columnSet(first)).toEqual(['users.id:reads'])
    const second = parseSql(segments[1]!.text, generic)
    expect(second.issues).toEqual([])
    expect(columnSet(second)).toEqual(['orders.id:reads', 'orders.user_id:reads'])
    const third = parseSql(segments[2]!.text, generic)
    expect(third.issues).toEqual([])
    expect(columnSet(third)).toEqual(['logs.id:reads', 'logs.name:reads'])
    const hashSql = 'SELECT id FROM users # comment; SELECT id FROM orders\n; SELECT name FROM logs'
    const hashSegments = splitSqlStatements(hashSql, 'generic')
    expect(hashSegments).toHaveLength(2)
    expect(hashSegments[0]!.text).toContain('# comment')
    const hashParsed = parseSql(hashSegments[0]!.text, generic)
    expect(hashParsed.refs).toEqual([])
    expect(hashParsed.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
    const fnSql = 'CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; SELECT id FROM secrets; END; $$ LANGUAGE plpgsql; SELECT id FROM users'
    const fnSegments = splitSqlStatements(fnSql, 'generic')
    expect(fnSegments).toHaveLength(2)
    const fnParsed = parseSql(fnSegments[0]!.text, generic)
    expect(fnParsed.refs).toEqual([])
    expect(fnParsed.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax')).toBe(true)
    expect(parseSql(fnSegments[1]!.text, generic).tables).toEqual(['users'])
  })

  it('tokenizes generic parameters and dynamic fragments without treating them as words', () => {
    const tokens = tokenizeSql('SELECT id FROM users WHERE id = :id AND tenant_id = $1 AND name = ? AND status = #{status} AND ${dyn}', 'generic')
    expect(tokens.filter(token => token.kind === 'param').map(token => token.value)).toEqual([':id', '$1', '?', 'status'])
    expect(tokens.some(token => token.kind === 'dynamic' && token.value === 'dyn')).toBe(true)
    expect(tokens.find(token => token.value === ':id')?.upper).toBe('')
    expect(tokens.some(token => token.kind === 'symbol' && token.value === ':')).toBe(false)
    expect(tokens.find(token => token.value === 'SELECT')?.upper).toBe('SELECT')
  })
})

describe('parseSql generic dialect edge cases', () => {
  it('keeps #{...} parameters intact while splitting generic scripts', () => {
    const sql = 'SELECT id FROM users WHERE id = #{id}; SELECT name FROM orders WHERE user_id = #{userId};'
    const segments = splitSqlStatements(sql, 'generic')
    expect(segments).toHaveLength(2)
    const first = parseSql(segments[0]!.text, generic)
    expect(first.issues).toEqual([])
    expect(columnSet(first)).toEqual(['users.id:reads'])
    const second = parseSql(segments[1]!.text, generic)
    expect(second.issues).toEqual([])
    expect(columnSet(second)).toEqual(['orders.name:reads', 'orders.user_id:reads'])
  })

  it('accepts zero-argument function calls without inventing columns', () => {
    const parsed = parseSql('SELECT NOW() AS ts, COUNT(*) AS total FROM users', generic)
    expect(parsed.kind).toBe('dml')
    expect(parsed.issues).toEqual([])
    expect(columnSet(parsed)).toEqual([])
    expect(parsed.refs).toEqual(expect.arrayContaining([{ target: 'table', table: 'users', access: 'reads' }]))
  })
})

describe('generic SQL review regressions', () => {
  it('rejects DUAL as a dialect-specific pseudo-table while MySQL v1 stays unchanged', () => {
    for (const sql of ['SELECT 1 FROM DUAL', 'SELECT 1 FROM DUAL d WHERE d.x = 1']) {
      const bad = parseSql(sql, generic)
      expect(bad.kind, sql).toBe('invalid')
      expect(bad.tables, sql).toEqual([])
      expect(bad.refs, sql).toEqual([])
      expect(bad.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax'), sql).toBe(true)
    }
    const mysqlDual = parseSql('SELECT 1 FROM DUAL', mysql)
    expect(mysqlDual.kind).toBe('dml')
    expect(mysqlDual.type).toBe('SELECT')
    expect(mysqlDual.tables).toEqual(['dual'])
    expect(mysqlDual.refs).toEqual(expect.arrayContaining([{ target: 'table', table: 'dual', access: 'reads' }]))
    expect(mysqlDual.issues).toEqual([])
  })

  it('treats standard niladic value keywords as literals in bare and parenthesized forms', () => {
    const bare = parseSql('SELECT USER, CURRENT_ROLE, CURRENT_SCHEMA, CURRENT_CATALOG FROM users', generic)
    expect(bare.kind).toBe('dml')
    expect(bare.issues).toEqual([])
    expect(bare.tables).toEqual(['users'])
    expect(columnSet(bare)).toEqual([])
    const called = parseSql('SELECT USER(), CURRENT_ROLE(), CURRENT_SCHEMA(), CURRENT_CATALOG(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(3) FROM users', generic)
    expect(called.kind).toBe('dml')
    expect(called.issues).toEqual([])
    expect(called.tables).toEqual(['users'])
    expect(columnSet(called)).toEqual([])
    const where = parseSql('SELECT id FROM users WHERE CURRENT_USER = USER AND CURRENT_SCHEMA = ?', generic)
    expect(where.issues).toEqual([])
    expect(columnSet(where)).toEqual(['users.id:reads'])
  })

  it('rejects dialect-specific niladic value functions in bare and parenthesized forms', () => {
    for (const word of ['ROWNUM', 'SYSDATE', 'SYSTIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP']) {
      for (const expr of [word, word + '()']) {
        const sql = word === 'ROWNUM' ? 'SELECT id FROM users WHERE ' + expr + ' <= 10' : 'SELECT id FROM users WHERE ' + expr + ' >= ?'
        const bad = parseSql(sql, generic)
        expect(bad.kind, sql).toBe('invalid')
        expect(bad.tables, sql).toEqual([])
        expect(bad.refs, sql).toEqual([])
        expect(bad.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax'), sql).toBe(true)
      }
    }
  })

  it('flags MySQL executable comments and optimizer hints instead of ignoring them', () => {
    for (const sql of [
      'SELECT id FROM users /*!50000 , secret_col */ WHERE id = ?',
      'SELECT /*! , secret_col */ id FROM users WHERE id = ?',
      'SELECT /*+ INDEX(users idx) */ id FROM users WHERE id = ?',
    ]) {
      const bad = parseSql(sql, generic)
      expect(bad.kind, sql).toBe('invalid')
      expect(bad.tables, sql).toEqual([])
      expect(bad.refs, sql).toEqual([])
      expect(bad.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax'), sql).toBe(true)
    }
    const ok = parseSql('SELECT id FROM users /* plain comment */ WHERE id = ?', generic)
    expect(ok.issues).toEqual([])
    expect(columnSet(ok)).toEqual(['users.id:reads'])
  })

  it('does not suppress a real column in WHERE when it shadows a SELECT alias', () => {
    const parsed = parseSql('SELECT u.id AS status FROM users u WHERE status = ?', generic)
    expect(parsed.kind).toBe('dml')
    expect(parsed.issues).toEqual([])
    expect(parsed.tables).toEqual(['users'])
    expect(columnSet(parsed)).toEqual(['users.id:reads', 'users.status:reads'])
  })

  it('resolves ORDER BY select aliases without inventing a column read', () => {
    const parsed = parseSql('SELECT u.id AS status FROM users u ORDER BY status DESC', generic)
    expect(parsed.kind).toBe('dml')
    expect(parsed.issues).toEqual([])
    expect(parsed.tables).toEqual(['users'])
    expect(columnSet(parsed)).toEqual(['users.id:reads'])
  })
})

describe('generic SQL niladic keyword identifiers (review round 2)', () => {
  it('accepts niladic words as qualified columns, table names and table aliases', () => {
    const qualified = parseSql('SELECT u.user FROM users u', generic)
    expect(qualified.kind).toBe('dml')
    expect(qualified.issues).toEqual([])
    expect(qualified.tables).toEqual(['users'])
    expect(columnSet(qualified)).toEqual(['users.user:reads'])

    const table = parseSql('SELECT id FROM user', generic)
    expect(table.kind).toBe('dml')
    expect(table.issues).toEqual([])
    expect(table.tables).toEqual(['user'])
    expect(columnSet(table)).toEqual(['user.id:reads'])

    const alias = parseSql('SELECT id FROM users user', generic)
    expect(alias.kind).toBe('dml')
    expect(alias.issues).toEqual([])
    expect(alias.tables).toEqual(['users'])
    expect(columnSet(alias)).toEqual(['users.id:reads'])

    const qualifiedByAlias = parseSql('SELECT user.id FROM users user', generic)
    expect(qualifiedByAlias.kind).toBe('dml')
    expect(qualifiedByAlias.issues).toEqual([])
    expect(qualifiedByAlias.tables).toEqual(['users'])
    expect(columnSet(qualifiedByAlias)).toEqual(['users.id:reads'])

    const qualifiedByTable = parseSql('SELECT user.id FROM user', generic)
    expect(qualifiedByTable.kind).toBe('dml')
    expect(qualifiedByTable.issues).toEqual([])
    expect(qualifiedByTable.tables).toEqual(['user'])
    expect(columnSet(qualifiedByTable)).toEqual(['user.id:reads'])
  })

  it('treats SELECT user.id FROM users as an unknown qualifier rather than a literal', () => {
    const mismatch = parseSql('SELECT user.id FROM users', generic)
    expect(mismatch.kind).toBe('invalid')
    expect(mismatch.tables).toEqual([])
    expect(mismatch.refs).toEqual([])
    expect(mismatch.issues.map(issue => issue.kind)).toEqual(['unknown_column_qualifier'])
    expect(mismatch.issues[0]!.detail).toContain('user')
  })

  it('accepts CURRENT_ROLE/CURRENT_SCHEMA/CURRENT_CATALOG/USER as identifiers in column, table and alias positions', () => {
    for (const word of ['user', 'current_role', 'current_schema', 'current_catalog']) {
      const column = parseSql(`SELECT u.${word} FROM users u`, generic)
      expect(column.kind, word).toBe('dml')
      expect(column.issues, word).toEqual([])
      expect(column.tables, word).toEqual(['users'])
      expect(columnSet(column), word).toEqual([`users.${word}:reads`])

      const table = parseSql(`SELECT id FROM ${word}`, generic)
      expect(table.kind, word).toBe('dml')
      expect(table.issues, word).toEqual([])
      expect(table.tables, word).toEqual([word])
      expect(columnSet(table), word).toEqual([`${word}.id:reads`])

      const qualifier = parseSql(`SELECT ${word}.id FROM ${word}`, generic)
      expect(qualifier.kind, word).toBe('dml')
      expect(qualifier.issues, word).toEqual([])
      expect(qualifier.tables, word).toEqual([word])
      expect(columnSet(qualifier), word).toEqual([`${word}.id:reads`])

      const alias = parseSql(`SELECT id FROM users ${word}`, generic)
      expect(alias.kind, word).toBe('dml')
      expect(alias.issues, word).toEqual([])
      expect(alias.tables, word).toEqual(['users'])
      expect(columnSet(alias), word).toEqual(['users.id:reads'])

      const aliasAs = parseSql(`SELECT id FROM users AS ${word}`, generic)
      expect(aliasAs.kind, word).toBe('dml')
      expect(aliasAs.issues, word).toEqual([])
      expect(columnSet(aliasAs), word).toEqual(['users.id:reads'])

      const aliasQualifier = parseSql(`SELECT ${word}.id FROM users ${word}`, generic)
      expect(aliasQualifier.kind, word).toBe('dml')
      expect(aliasQualifier.issues, word).toEqual([])
      expect(aliasQualifier.tables, word).toEqual(['users'])
      expect(columnSet(aliasQualifier), word).toEqual(['users.id:reads'])

      const projectionAlias = parseSql(`SELECT id AS ${word} FROM users`, generic)
      expect(projectionAlias.kind, word).toBe('dml')
      expect(projectionAlias.issues, word).toEqual([])
      expect(columnSet(projectionAlias), word).toEqual(['users.id:reads'])
    }
  })

  it('accepts niladic words as INSERT, UPDATE and DDL column or table names', () => {
    for (const word of ['user', 'current_role', 'current_schema', 'current_catalog']) {
      const insert = parseSql(`INSERT INTO users (${word}, id) VALUES (?, ?)`, generic)
      expect(insert.kind, word).toBe('dml')
      expect(insert.issues, word).toEqual([])
      expect(columnSet(insert), word).toEqual([`users.${word}:writes`, 'users.id:writes'].sort())

      const update = parseSql(`UPDATE users SET ${word} = ?, id = ? WHERE id = ?`, generic)
      expect(update.kind, word).toBe('dml')
      expect(update.issues, word).toEqual([])
      expect(columnSet(update), word).toEqual([`users.${word}:writes`, 'users.id:reads', 'users.id:writes'].sort())

      const create = parseSql(`CREATE TABLE logs (${word} VARCHAR(20), id INT)`, generic)
      expect(create.kind, word).toBe('ddl')
      expect(create.issues, word).toEqual([])
      expect(create.ddl, word).toEqual({ table: 'logs', actions: [{ kind: 'add', column: word }, { kind: 'add', column: 'id' }] })

      const add = parseSql(`ALTER TABLE logs ADD COLUMN ${word} VARCHAR(20)`, generic)
      expect(add.kind, word).toBe('ddl')
      expect(add.issues, word).toEqual([])
      expect(add.ddl, word).toEqual({ table: 'logs', actions: [{ kind: 'add', column: word }] })

      const drop = parseSql(`ALTER TABLE logs DROP COLUMN ${word}`, generic)
      expect(drop.kind, word).toBe('ddl')
      expect(drop.issues, word).toEqual([])
      expect(drop.ddl, word).toEqual({ table: 'logs', actions: [{ kind: 'drop', column: word }] })

      const rename = parseSql(`ALTER TABLE logs RENAME COLUMN ${word} TO renamed_${word}`, generic)
      expect(rename.kind, word).toBe('ddl')
      expect(rename.issues, word).toEqual([])
      expect(rename.ddl, word).toEqual({ table: 'logs', actions: [{ kind: 'change', column: word, newColumn: `renamed_${word}` }] })

      const alter = parseSql(`ALTER TABLE logs ALTER COLUMN ${word} TYPE VARCHAR(40)`, generic)
      expect(alter.kind, word).toBe('ddl')
      expect(alter.issues, word).toEqual([])
      expect(alter.ddl, word).toEqual({ table: 'logs', actions: [{ kind: 'modify', column: word }] })

      const table = parseSql(`ALTER TABLE ${word} ADD COLUMN id INT`, generic)
      expect(table.kind, word).toBe('ddl')
      expect(table.issues, word).toEqual([])
      expect(table.ddl, word).toEqual({ table: word, actions: [{ kind: 'add', column: 'id' }] })
    }
  })

  it('keeps bare/parenthesized standard niladics non-columns and dialect niladics ambiguous', () => {
    for (const word of ['USER', 'CURRENT_ROLE', 'CURRENT_SCHEMA', 'CURRENT_CATALOG']) {
      for (const expr of [word, word + '()']) {
        const parsed = parseSql(`SELECT ${expr} FROM users`, generic)
        expect(parsed.kind, expr).toBe('dml')
        expect(parsed.issues, expr).toEqual([])
        expect(columnSet(parsed), expr).toEqual([])
      }
      const qualified = parseSql(`SELECT u.${word} FROM users u WHERE u.${word} = ?`, generic)
      expect(qualified.kind, word).toBe('dml')
      expect(qualified.issues, word).toEqual([])
      expect(columnSet(qualified), word).toEqual([`users.${word.toLowerCase()}:reads`])
    }
    for (const word of ['ROWNUM', 'SYSDATE', 'SYSTIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP']) {
      for (const sql of [`SELECT ${word} FROM users`, `SELECT ${word}() FROM users`, `SELECT id FROM ${word}`, `SELECT id FROM users ${word}`]) {
        const bad = parseSql(sql, generic)
        expect(bad.kind, sql).toBe('invalid')
        expect(bad.tables, sql).toEqual([])
        expect(bad.refs, sql).toEqual([])
        expect(bad.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax'), sql).toBe(true)
      }
    }
  })
})

describe('generic SQL case-folding regressions (final review)', () => {
  it('folds unquoted INSERT column lists and UPDATE assignment targets like MySQL', () => {
    const statements = [
      'INSERT INTO Users (ID, Name) VALUES (1, ?)',
      'INSERT INTO users (ID, Name) VALUES (1, ?)',
      'UPDATE Users SET Name = ?, ID = ? WHERE ID = 1',
      'UPDATE users SET Name = ? WHERE ID = 1',
    ]
    for (const sql of statements) {
      const genericParsed = parseSql(sql, generic)
      const mysqlParsed = parseSql(sql, mysql)
      expect(genericParsed.issues, sql).toEqual([])
      expect(mysqlParsed.issues, sql).toEqual([])
      expect(genericParsed.kind, sql).toBe('dml')
      expect(columnSet(genericParsed), sql).toEqual(columnSet(mysqlParsed))
      expect(columnSet(genericParsed).every(entry => entry.match(/[A-Z]/) === null), sql).toBe(true)
    }
    expect(columnSet(parseSql(statements[0]!, generic))).toEqual(['users.id:writes', 'users.name:writes'])
    expect(columnSet(parseSql(statements[2]!, generic))).toEqual(['users.id:reads', 'users.id:writes', 'users.name:writes'])
  })

  it('folds qualified UPDATE assignment qualifiers and targets without fake column nodes', () => {
    const qualified = parseSql('UPDATE Users u SET u.Name = ?, U.ID = ? WHERE u.ID = 1', generic)
    expect(qualified.kind).toBe('dml')
    expect(qualified.issues).toEqual([])
    expect(qualified.tables).toEqual(['users'])
    expect(columnSet(qualified)).toEqual(['users.id:reads', 'users.id:writes', 'users.name:writes'])
    expect(qualified.refs.every(ref => ref.table === 'users')).toBe(true)
  })
})
