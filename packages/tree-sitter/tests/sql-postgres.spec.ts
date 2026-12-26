import { describe, expect, it } from 'vitest'
import { canonicalSqlName, parseSql, splitSqlStatements, tokenizeSql } from '../src/mybatis-sql.ts'
import type { ParsedSql } from '../src/mybatis-sql.ts'

const pg = { dialect: 'postgres' as const }

function columnRefs(parsed: ParsedSql): string[] {
  return [...new Set(parsed.refs.filter(ref => ref.target === 'column').map(ref => `${ref.table}.${ref.column}:${ref.access}`))].sort()
}

function tableRefs(parsed: ParsedSql): string[] {
  return parsed.refs.filter(ref => ref.target === 'table').map(ref => `${ref.table}:${ref.access}`).sort()
}

function columnNames(parsed: ParsedSql): string[] {
  return parsed.refs.filter(ref => ref.target === 'column').map(ref => ref.column ?? '')
}

describe('parseSql postgres dialect — SELECT', () => {
  it('parses quoted identifiers, schema qualification, positional parameters and ILIKE without fake columns', () => {
    const q = parseSql('SELECT u.id, u.name FROM "public"."users" u WHERE u.id = $1 AND u.name ILIKE $2', pg)
    expect(q.kind).toBe('dml')
    expect(q.type).toBe('SELECT')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['users'])
    expect(q.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'reads' },
      { target: 'column', table: 'users', column: 'id', access: 'reads' },
      { target: 'column', table: 'users', column: 'name', access: 'reads' },
    ]))
    for (const fake of ['$1', '$2', 'ilike', 'u', 'public', 'users']) {
      expect(columnNames(q), fake).not.toContain(fake)
    }
  })

  it('handles :: casts and type modifiers without treating type names as columns', () => {
    const q = parseSql("SELECT id::text, amount::numeric(10, 2), created_at::timestamp(3) with time zone AS ts FROM payments WHERE id = $1::bigint AND status::text = 'paid'", pg)
    expect(q.kind).toBe('dml')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['payments'])
    expect(columnRefs(q)).toEqual([
      'payments.amount:reads',
      'payments.created_at:reads',
      'payments.id:reads',
      'payments.status:reads',
    ])
    const falsy = ['text', 'numeric', 'bigint', 'timestamp', 'time', 'zone', 'ts', '10', '2', '3']
    for (const fake of falsy) expect(columnNames(q), fake).not.toContain(fake)
  })

  it('accepts IS [NOT] DISTINCT FROM, SIMILAR TO, ILIKE and regex operators', () => {
    const q = parseSql("SELECT id FROM users WHERE email IS DISTINCT FROM $1 AND backup_email IS NOT DISTINCT FROM 'x' AND name SIMILAR TO '%a%' AND nickname NOT ILIKE 'bot%' AND code ~* '^x' AND slug !~ 'y$'", pg)
    expect(q.kind).toBe('dml')
    expect(q.issues).toEqual([])
    expect(columnRefs(q)).toEqual([
      'users.backup_email:reads',
      'users.code:reads',
      'users.email:reads',
      'users.id:reads',
      'users.name:reads',
      'users.nickname:reads',
      'users.slug:reads',
    ])
    for (const fake of ['distinct', 'from', 'similar', 'to', 'ilike', 'not', 'regex']) {
      expect(columnNames(q), fake).not.toContain(fake)
    }
    // FROM inside a projection's IS DISTINCT FROM must not be mistaken for the FROM clause.
    const projected = parseSql("SELECT a IS DISTINCT FROM b AS changed, id FROM events WHERE created_at > now() - INTERVAL '1 day'", pg)
    expect(projected.kind).toBe('dml')
    expect(projected.issues).toEqual([])
    expect(projected.tables).toEqual(['events'])
    expect(columnRefs(projected)).toEqual(['events.a:reads', 'events.b:reads', 'events.created_at:reads', 'events.id:reads'])
  })

  it('parses DISTINCT ON, ORDER BY NULLS LAST and FETCH FIRST n ROWS ONLY', () => {
    const q = parseSql('SELECT DISTINCT ON (u.email) u.id, u.email FROM users u WHERE u.active = TRUE ORDER BY u.email ASC NULLS LAST, u.id DESC FETCH FIRST 10 ROWS ONLY', pg)
    expect(q.kind).toBe('dml')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['users'])
    expect(columnRefs(q)).toEqual(['users.active:reads', 'users.email:reads', 'users.id:reads'])
    const fetched = parseSql('SELECT id FROM users FETCH NEXT 5 ROWS ONLY', pg)
    expect(fetched.issues).toEqual([])
    expect(columnRefs(fetched)).toEqual(['users.id:reads'])
    for (const fake of ['first', 'only', 'next', 'rows', 'nulls', 'last', 'distinct', 'on']) {
      expect(columnNames(q), fake).not.toContain(fake)
      expect(columnNames(fetched), fake).not.toContain(fake)
    }
  })

  it('accepts standard locking clauses without inventing columns', () => {
    const q = parseSql('SELECT id FROM users WHERE id = $1 FOR UPDATE', pg)
    expect(q.issues).toEqual([])
    expect(columnRefs(q)).toEqual(['users.id:reads'])
    const share = parseSql('SELECT id FROM users FOR SHARE NOWAIT', pg)
    expect(share.issues).toEqual([])
    expect(columnRefs(share)).toEqual(['users.id:reads'])
  })

  it('preserves quoted identifier case and folds only unquoted identifiers', () => {
    const quoted = parseSql('SELECT "ID" FROM "Users"', pg)
    expect(quoted.kind).toBe('dml')
    expect(quoted.issues).toEqual([])
    expect(quoted.tables).toEqual(['Users'])
    expect(quoted.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'Users', access: 'reads' },
      { target: 'column', table: 'Users', column: 'ID', access: 'reads' },
    ]))
    expect(columnRefs(quoted)).toEqual(['Users.ID:reads'])

    const unquoted = parseSql('SELECT id FROM users', pg)
    expect(unquoted.issues).toEqual([])
    expect(unquoted.tables).toEqual(['users'])
    expect(columnRefs(unquoted)).toEqual(['users.id:reads'])

    const known = new Map([['Users', new Set(['ID'])]]) as ReadonlyMap<string, ReadonlySet<string>>
    const aliased = parseSql('SELECT "U"."ID" FROM "Users" "U"', { dialect: 'postgres', known })
    expect(aliased.issues).toEqual([])
    expect(columnRefs(aliased)).toEqual(['Users.ID:reads'])
    const wrongAliasCase = parseSql('SELECT u."ID" FROM "Users" "U"', pg)
    expect(wrongAliasCase.refs).toEqual([])
    expect(wrongAliasCase.issues.some(issue => issue.kind === 'unknown_column_qualifier')).toBe(true)

    const quotedInsert = parseSql('INSERT INTO "Users" ("ID", "Name") VALUES ($1, $2) RETURNING "ID"', pg)
    expect(quotedInsert.issues).toEqual([])
    expect(columnRefs(quotedInsert)).toEqual(['Users.ID:reads', 'Users.ID:writes', 'Users.Name:writes'])
  })

  it('resolves stars through known columns and joins like the common subset', () => {
    const known = new Map([['users', new Set(['id', 'name'])], ['orders', new Set(['id', 'user_id'])]])
    const star = parseSql('SELECT * FROM "public"."users"', { dialect: 'postgres', known })
    expect(star.issues).toEqual([])
    expect(columnRefs(star)).toEqual(['users.id:reads', 'users.name:reads'])
    const joined = parseSql('SELECT u.id, o.total FROM users u JOIN orders o ON o.user_id = u.id WHERE u.id = $1', { dialect: 'postgres', known })
    expect(joined.issues).toEqual([])
    expect(joined.tables).toEqual(['users', 'orders'])
    expect(columnRefs(joined)).toEqual(['orders.total:reads', 'orders.user_id:reads', 'users.id:reads'])
  })
})

describe('parseSql postgres dialect — CTE', () => {
  it('reads inner tables but does not treat the CTE name as a physical table', () => {
    const known = new Map([['orders', new Set(['id', 'user_id'])]])
    const q = parseSql('WITH recent AS (SELECT * FROM orders) SELECT * FROM recent', { dialect: 'postgres', known })
    expect(q.kind).toBe('dml')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['orders'])
    expect(tableRefs(q)).toContain('orders:reads')
    expect(q.refs.some(ref => ref.table === 'recent')).toBe(false)
    expect(columnRefs(q)).toEqual(['orders.id:reads', 'orders.user_id:reads'])
  })

  it('resolves outer columns through a single-table CTE and chains CTE definitions', () => {
    const q = parseSql('WITH RECURSIVE anchors AS (SELECT id FROM roots), recent AS (SELECT id, user_id FROM orders WHERE user_id = $1) SELECT id FROM recent', pg)
    expect(q.kind).toBe('dml')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['roots', 'orders'])
    expect(columnRefs(q)).toEqual(['orders.id:reads', 'orders.user_id:reads', 'roots.id:reads'])
    expect(q.refs.some(ref => ref.table === 'anchors' || ref.table === 'recent')).toBe(false)
  })

  it('keeps computed and renamed CTE projections from creating fake physical columns', () => {
    for (const sql of [
      'WITH totals AS (SELECT SUM(amount) AS total FROM orders) SELECT total FROM totals',
      'WITH recent (order_id) AS (SELECT id FROM orders) SELECT order_id FROM recent',
      'WITH recent AS (SELECT id AS order_id FROM orders) SELECT order_id FROM recent',
    ]) {
      const q = parseSql(sql, pg)
      expect(q.refs, sql).toEqual([])
      expect(q.tables, sql).toEqual([])
      expect(q.issues.length, sql).toBeGreaterThan(0)
    }
    // A direct-column CTE can still resolve an outer reference to the physical column.
    const direct = parseSql('WITH recent AS (SELECT id, user_id FROM orders WHERE user_id = $1) SELECT id FROM recent', pg)
    expect(direct.issues).toEqual([])
    expect(direct.tables).toEqual(['orders'])
    expect(columnRefs(direct)).toEqual(['orders.id:reads', 'orders.user_id:reads'])
  })

  it('restricts outer CTE stars to the projected columns and rejects non-projected columns', () => {
    const known = new Map([['orders', new Set(['id', 'user_id', 'amount', 'email'])]])
    const star = parseSql('WITH recent AS (SELECT id FROM orders) SELECT * FROM recent', { dialect: 'postgres', known })
    expect(star.kind).toBe('dml')
    expect(star.issues).toEqual([])
    expect(star.tables).toEqual(['orders'])
    expect(columnRefs(star)).toEqual(['orders.id:reads'])
    expect(star.refs.filter(ref => ref.target === 'column')).toHaveLength(1)

    const qualified = parseSql('WITH recent AS (SELECT id FROM orders) SELECT recent.* FROM recent', { dialect: 'postgres', known })
    expect(qualified.issues).toEqual([])
    expect(columnRefs(qualified)).toEqual(['orders.id:reads'])
    expect(qualified.refs.filter(ref => ref.target === 'column')).toHaveLength(1)

    const subset = parseSql('WITH recent AS (SELECT id, user_id FROM orders) SELECT * FROM recent', { dialect: 'postgres', known })
    expect(subset.issues).toEqual([])
    expect(columnRefs(subset)).toEqual(['orders.id:reads', 'orders.user_id:reads'])

    for (const sql of [
      'WITH recent AS (SELECT id FROM orders) SELECT user_id FROM recent',
      'WITH recent AS (SELECT id FROM orders) SELECT recent.user_id FROM recent',
    ]) {
      const missing = parseSql(sql, { dialect: 'postgres', known })
      expect(missing.refs, sql).toEqual([])
      expect(missing.tables, sql).toEqual([])
      expect(missing.issues.some(issue => issue.kind === 'ambiguous_column'), sql).toBe(true)
    }
  })

  it('records a gap with zero refs for a star over an unresolved or computed CTE', () => {
    const known = new Map([['orders', new Set(['id', 'user_id', 'amount', 'email'])]])
    for (const sql of [
      'WITH totals AS (SELECT SUM(amount) AS total FROM orders) SELECT * FROM totals',
      'WITH totals AS (SELECT SUM(amount) AS total FROM orders) SELECT totals.* FROM totals',
    ]) {
      const q = parseSql(sql, { dialect: 'postgres', known })
      expect(q.refs, sql).toEqual([])
      expect(q.tables, sql).toEqual([])
      expect(q.issues.length, sql).toBeGreaterThan(0)
    }
    const unresolved = parseSql('WITH recent AS (SELECT * FROM orders) SELECT * FROM recent', pg)
    expect(unresolved.refs).toEqual([])
    expect(unresolved.tables).toEqual([])
    expect(unresolved.issues.some(issue => issue.kind === 'ambiguous_column')).toBe(true)
    const mixed = parseSql('WITH totals AS (SELECT SUM(amount) AS total FROM orders) UPDATE users SET name = $1 FROM totals WHERE total > 0', { dialect: 'postgres', known })
    expect(mixed.refs).toEqual([])
    expect(mixed.tables).toEqual([])
    expect(mixed.issues.some(issue => issue.kind === 'ambiguous_column')).toBe(true)
  })

  it('propagates the projected column subset through chained CTE stars', () => {
    const known = new Map([['orders', new Set(['id', 'user_id', 'amount', 'email'])]])
    const chained = parseSql('WITH a AS (SELECT id FROM orders), b AS (SELECT * FROM a) SELECT * FROM b', { dialect: 'postgres', known })
    expect(chained.kind).toBe('dml')
    expect(chained.issues).toEqual([])
    expect(chained.tables).toEqual(['orders'])
    expect(columnRefs(chained)).toEqual(['orders.id:reads'])
    expect(chained.refs.filter(ref => ref.target === 'column')).toHaveLength(1)

    const deeper = parseSql('WITH a AS (SELECT id, user_id FROM orders WHERE amount > 0), b AS (SELECT * FROM a), c AS (SELECT * FROM b) SELECT * FROM c', { dialect: 'postgres', known })
    expect(deeper.issues).toEqual([])
    expect(deeper.tables).toEqual(['orders'])
    expect(columnRefs(deeper)).toEqual(['orders.amount:reads', 'orders.id:reads', 'orders.user_id:reads'])

    const physical = parseSql('WITH a AS (SELECT * FROM orders), b AS (SELECT * FROM a) SELECT * FROM b', { dialect: 'postgres', known })
    expect(physical.issues).toEqual([])
    expect(columnRefs(physical)).toEqual(['orders.amount:reads', 'orders.email:reads', 'orders.id:reads', 'orders.user_id:reads'])

    const missing = parseSql('WITH a AS (SELECT id FROM orders), b AS (SELECT * FROM a) SELECT user_id FROM b', { dialect: 'postgres', known })
    expect(missing.refs).toEqual([])
    expect(missing.tables).toEqual([])
    expect(missing.issues.some(issue => issue.kind === 'ambiguous_column')).toBe(true)
  })

  it('rejects an unsupported CTE body without producing any refs', () => {
    const bad = parseSql('WITH recent AS (SELECT id FROM orders WHERE id IN (SELECT order_id FROM items)) SELECT * FROM recent', pg)
    expect(bad.refs).toEqual([])
    expect(bad.tables).toEqual([])
    expect(bad.issues.some(issue => issue.kind === 'subquery_or_derived_table')).toBe(true)
  })
})

describe('parseSql postgres dialect — alias and whole-row references', () => {
  it('does not guess SELECT output aliases as physical columns in DISTINCT ON or GROUP BY', () => {
    const distinct = parseSql('SELECT DISTINCT ON (lower_email) lower(email) AS lower_email, id FROM users', pg)
    expect(distinct.kind).toBe('dml')
    expect(distinct.issues).toEqual([])
    expect(distinct.tables).toEqual(['users'])
    expect(columnRefs(distinct)).toEqual(['users.email:reads', 'users.id:reads'])

    const known = new Map([['orders', new Set(['id', 'amount'])]])
    const grouped = parseSql('SELECT amount * 2 AS doubled FROM orders GROUP BY doubled', { dialect: 'postgres', known })
    expect(grouped.kind).toBe('dml')
    expect(grouped.issues).toEqual([])
    expect(grouped.tables).toEqual(['orders'])
    expect(columnRefs(grouped)).toEqual(['orders.amount:reads'])

    const realColumn = parseSql('SELECT o.amount AS total FROM orders o GROUP BY o.amount ORDER BY total', pg)
    expect(realColumn.issues).toEqual([])
    expect(columnRefs(realColumn)).toEqual(['orders.amount:reads'])
  })

  it('resolves bare GROUP BY names to input columns before output aliases', () => {
    const known = new Map([
      ['users', new Set(['id', 'email', 'name'])],
      ['orders', new Set(['id', 'amount'])],
    ])
    for (const sql of [
      'SELECT count(*) AS id FROM users GROUP BY id',
      'SELECT 1 AS id FROM users GROUP BY id',
    ]) {
      const unknownSchema = parseSql(sql, pg)
      expect(unknownSchema.kind, sql).toBe('dml')
      expect(unknownSchema.issues, sql).toEqual([])
      expect(unknownSchema.tables, sql).toEqual(['users'])
      expect(columnRefs(unknownSchema), sql).toEqual(['users.id:reads'])

      const knownSchema = parseSql(sql, { dialect: 'postgres', known })
      expect(knownSchema.issues, sql).toEqual([])
      expect(knownSchema.tables, sql).toEqual(['users'])
      expect(columnRefs(knownSchema), sql).toEqual(['users.id:reads'])
    }
    const inputWins = parseSql('SELECT 1 AS amount FROM orders GROUP BY amount', { dialect: 'postgres', known })
    expect(inputWins.issues).toEqual([])
    expect(columnRefs(inputWins)).toEqual(['orders.amount:reads'])
    const aliasOnly = parseSql('SELECT id AS total FROM orders GROUP BY total', { dialect: 'postgres', known })
    expect(aliasOnly.issues).toEqual([])
    expect(columnRefs(aliasOnly)).toEqual(['orders.id:reads'])
  })

  it('fails closed on bare table aliases used as whole-row references', () => {
    for (const sql of [
      'SELECT row_to_json(o) FROM orders o',
      'SELECT o FROM orders o',
      'SELECT row_to_json(orders) FROM orders',
    ]) {
      const q = parseSql(sql, pg)
      expect(q.refs, sql).toEqual([])
      expect(q.tables, sql).toEqual([])
      expect(q.issues.some(issue => issue.kind === 'unsupported_sql'), sql).toBe(true)
    }
  })

  it('treats a table name hidden by an alias as a column name, not a whole-row reference', () => {
    const known = new Map([
      ['users', new Set(['id', 'orders'])],
      ['orders', new Set(['id', 'user_id'])],
    ])
    const q = parseSql('SELECT u.id FROM users u JOIN orders o ON o.user_id = u.id WHERE orders > 0', { dialect: 'postgres', known })
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['users', 'orders'])
    expect(columnRefs(q)).toEqual(['orders.user_id:reads', 'users.id:reads', 'users.orders:reads'])
  })
})

describe('parseSql postgres dialect — INSERT/UPDATE/DELETE', () => {
  it('handles INSERT ... ON CONFLICT DO UPDATE with EXCLUDED reads, SET writes and RETURNING reads', () => {
    const q = parseSql('INSERT INTO users (id, name, email) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = now() RETURNING id, email', pg)
    expect(q.kind).toBe('dml')
    expect(q.type).toBe('INSERT')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['users'])
    expect(columnRefs(q)).toEqual([
      'users.email:reads',
      'users.email:writes',
      'users.id:reads',
      'users.id:writes',
      'users.name:reads',
      'users.name:writes',
      'users.updated_at:writes',
    ])
    expect(tableRefs(q)).toEqual(['users:writes'])
    for (const fake of ['do', 'excluded', 'conflict', 'nothing', 'returning', 'now', 'on']) {
      expect(columnNames(q), fake).not.toContain(fake)
    }
  })

  it('handles ON CONFLICT DO NOTHING and INSERT ... SELECT ... RETURNING', () => {
    const nothing = parseSql("INSERT INTO users (id, name) VALUES ($1, 'a') ON CONFLICT DO NOTHING", pg)
    expect(nothing.issues).toEqual([])
    expect(columnRefs(nothing)).toEqual(['users.id:writes', 'users.name:writes'])
    for (const fake of ['do', 'nothing', 'conflict', 'on']) expect(columnNames(nothing), fake).not.toContain(fake)

    const select = parseSql('INSERT INTO archive_users (id, name) SELECT u.id, u.name FROM users u WHERE u.status = $1 ON CONFLICT (id) DO NOTHING RETURNING id', pg)
    expect(select.kind).toBe('dml')
    expect(select.issues).toEqual([])
    expect(select.tables).toEqual(['archive_users', 'users'])
    expect(columnRefs(select)).toEqual([
      'archive_users.id:reads',
      'archive_users.id:writes',
      'archive_users.name:writes',
      'users.id:reads',
      'users.name:reads',
      'users.status:reads',
    ])
  })

  it('parses UPDATE ... FROM ... RETURNING as multi-table reads and target writes', () => {
    const q = parseSql('UPDATE users u SET name = o.label, updated_at = now() FROM orders o WHERE o.user_id = u.id AND u.id = $1 RETURNING u.id, u.name', pg)
    expect(q.kind).toBe('dml')
    expect(q.type).toBe('UPDATE')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['users', 'orders'])
    expect(q.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'writes' },
      { target: 'table', table: 'orders', access: 'reads' },
      { target: 'column', table: 'users', column: 'name', access: 'writes' },
      { target: 'column', table: 'users', column: 'updated_at', access: 'writes' },
      { target: 'column', table: 'orders', column: 'label', access: 'reads' },
      { target: 'column', table: 'orders', column: 'user_id', access: 'reads' },
      { target: 'column', table: 'users', column: 'id', access: 'reads' },
      { target: 'column', table: 'users', column: 'name', access: 'reads' },
    ]))
    expect(columnRefs(q)).toEqual([
      'orders.label:reads',
      'orders.user_id:reads',
      'users.id:reads',
      'users.name:reads',
      'users.name:writes',
      'users.updated_at:writes',
    ])
    for (const fake of ['from', 'now', 'returning', 'o', 'u']) expect(columnNames(q), fake).not.toContain(fake)
  })

  it('parses DELETE ... USING ... RETURNING as multi-table reads and target writes', () => {
    const q = parseSql("DELETE FROM users u USING orders o WHERE o.user_id = u.id AND u.status = $1 RETURNING u.id", pg)
    expect(q.kind).toBe('dml')
    expect(q.type).toBe('DELETE')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['users', 'orders'])
    expect(q.refs).toEqual(expect.arrayContaining([
      { target: 'table', table: 'users', access: 'writes' },
      { target: 'table', table: 'users', access: 'reads' },
      { target: 'table', table: 'orders', access: 'reads' },
      { target: 'column', table: 'users', column: 'id', access: 'reads' },
      { target: 'column', table: 'users', column: 'status', access: 'reads' },
      { target: 'column', table: 'orders', column: 'user_id', access: 'reads' },
    ]))
    for (const fake of ['using', 'returning', 'o', 'u']) expect(columnNames(q), fake).not.toContain(fake)
  })

  it('parses simple UPDATE with RETURNING and TRUNCATE', () => {
    const upd = parseSql('UPDATE users SET name = $1 WHERE id = $2 RETURNING id', pg)
    expect(upd.issues).toEqual([])
    expect(columnRefs(upd)).toEqual(['users.id:reads', 'users.name:writes'])
    const trunc = parseSql('TRUNCATE TABLE audit_logs, sessions RESTART IDENTITY CASCADE', pg)
    expect(trunc.kind).toBe('dml')
    expect(trunc.type).toBe('TRUNCATE')
    expect(trunc.issues).toEqual([])
    expect(trunc.tables).toEqual(['audit_logs', 'sessions'])
    expect(tableRefs(trunc)).toEqual(['audit_logs:writes', 'sessions:writes'])
  })
})

describe('parseSql postgres dialect — DDL', () => {
  it('creates PG tables with quoted identifiers, serial/bigserial, defaults and constraints', () => {
    const q = parseSql('CREATE TABLE public.users (id bigserial PRIMARY KEY, "name" varchar(255), created_at timestamptz DEFAULT now())', pg)
    expect(q.kind).toBe('ddl')
    expect(q.type).toBe('CREATE_TABLE')
    expect(q.issues).toEqual([])
    expect(q.tables).toEqual(['users'])
    expect(q.ddl).toEqual({
      table: 'users',
      actions: [
        { kind: 'add', column: 'id' },
        { kind: 'add', column: 'name' },
        { kind: 'add', column: 'created_at' },
      ],
    })
    expect(q.refs).toEqual([])
    const quotedCase = parseSql('CREATE TABLE "Users" ("ID" bigserial PRIMARY KEY, "Name" varchar(255))', pg)
    expect(quotedCase.issues).toEqual([])
    expect(quotedCase.tables).toEqual(['Users'])
    expect(quotedCase.ddl).toEqual({ table: 'Users', actions: [
      { kind: 'add', column: 'ID' },
      { kind: 'add', column: 'Name' },
    ] })
    const generated = parseSql("CREATE TABLE IF NOT EXISTS audit_logs (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, payload jsonb DEFAULT '{}'::jsonb, created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP, amount numeric(12, 2) CHECK (amount >= 0), CONSTRAINT fk_user FOREIGN KEY (id) REFERENCES users (id))", pg)
    expect(generated.kind).toBe('ddl')
    expect(generated.issues).toEqual([])
    expect(generated.ddl).toEqual({ table: 'audit_logs', actions: [
      { kind: 'add', column: 'id' },
      { kind: 'add', column: 'payload' },
      { kind: 'add', column: 'created_at' },
      { kind: 'add', column: 'amount' },
    ] })
    expect(generated.refs).toEqual([])
  })

  it('parses ALTER TABLE ADD/DROP/RENAME/ALTER TYPE with PG options', () => {
    expect(parseSql('ALTER TABLE users DROP COLUMN IF EXISTS old_col', pg)).toMatchObject({
      kind: 'ddl', type: 'ALTER_TABLE', issues: [], tables: ['users'],
      ddl: { table: 'users', actions: [{ kind: 'drop', column: 'old_col' }] },
    })
    expect(parseSql('ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname VARCHAR(64)', pg).ddl).toEqual({ table: 'users', actions: [{ kind: 'add', column: 'nickname' }] })
    expect(parseSql('ALTER TABLE "public"."users" RENAME COLUMN name TO full_name', pg)).toMatchObject({
      kind: 'ddl', issues: [], tables: ['users'],
      ddl: { table: 'users', actions: [{ kind: 'change', column: 'name', newColumn: 'full_name' }] },
    })
    expect(parseSql('ALTER TABLE users RENAME name TO full_name', pg).ddl).toEqual({ table: 'users', actions: [{ kind: 'change', column: 'name', newColumn: 'full_name' }] })
    expect(parseSql('ALTER TABLE users ALTER COLUMN name TYPE VARCHAR(255)', pg).ddl).toEqual({ table: 'users', actions: [{ kind: 'modify', column: 'name' }] })
    expect(parseSql('ALTER TABLE users ALTER COLUMN name SET DATA TYPE VARCHAR(255)', pg).ddl).toEqual({ table: 'users', actions: [{ kind: 'modify', column: 'name' }] })
    expect(parseSql('ALTER TABLE users ALTER COLUMN name TYPE TEXT USING name::text', pg).ddl).toEqual({ table: 'users', actions: [{ kind: 'modify', column: 'name' }] })
    const quotedAlter = parseSql('ALTER TABLE "Users" ADD COLUMN "Email" text, RENAME COLUMN "Name" TO "FullName", ALTER COLUMN "ID" TYPE bigint', pg)
    expect(quotedAlter.issues).toEqual([])
    expect(quotedAlter.tables).toEqual(['Users'])
    expect(quotedAlter.ddl).toEqual({ table: 'Users', actions: [
      { kind: 'add', column: 'Email' },
      { kind: 'change', column: 'Name', newColumn: 'FullName' },
      { kind: 'modify', column: 'ID' },
    ] })
    const multiple = parseSql('ALTER TABLE users ADD COLUMN nickname VARCHAR(64), DROP COLUMN IF EXISTS legacy, RENAME COLUMN name TO full_name, ALTER COLUMN email TYPE TEXT', pg)
    expect(multiple.issues).toEqual([])
    expect(multiple.ddl).toEqual({ table: 'users', actions: [
      { kind: 'add', column: 'nickname' },
      { kind: 'drop', column: 'legacy' },
      { kind: 'change', column: 'name', newColumn: 'full_name' },
      { kind: 'modify', column: 'email' },
    ] })
  })

  it('keeps SET/DROP DEFAULT and ADD CONSTRAINT out of the column set', () => {
    for (const sql of [
      'ALTER TABLE users ALTER COLUMN created_at SET DEFAULT now()',
      'ALTER TABLE users ALTER COLUMN created_at DROP DEFAULT',
      'ALTER TABLE users ALTER COLUMN email SET NOT NULL',
      'ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email)',
    ]) {
      const q = parseSql(sql, pg)
      expect(q.issues, sql).toEqual([])
      expect(q.tables, sql).toEqual(['users'])
      expect(q.ddl, sql).toEqual({ table: 'users', actions: [] })
      expect(q.refs, sql).toEqual([])
    }
  })

  it('records a gap with zero refs for unsupported PG DDL and other statements', () => {
    for (const sql of [
      'CREATE INDEX idx_users_email ON users (email)',
      'DROP TABLE users',
      'CREATE VIEW active_users AS SELECT id FROM users',
      'ALTER TABLE users OWNER TO admin',
    ]) {
      const q = parseSql(sql, pg)
      expect(q.refs, sql).toEqual([])
      expect(q.tables, sql).toEqual([])
      expect(q.ddl, sql).toBeUndefined()
      expect(q.issues.length, sql).toBeGreaterThan(0)
      expect(q.issues.every(issue => typeof issue.kind === 'string' && issue.kind !== ''), sql).toBe(true)
      expect(['invalid', 'other']).toContain(q.kind)
    }
  })
})

describe('parseSql postgres dialect — dollar quoting and safety', () => {
  it('treats dollar-quoted strings and tagged dollar quotes as string literals, not columns', () => {
    const simple = parseSql('SELECT $$hello$$ FROM users', pg)
    expect(simple.kind).toBe('dml')
    expect(simple.issues).toEqual([])
    expect(simple.tables).toEqual(['users'])
    expect(simple.refs.some(ref => ref.target === 'column')).toBe(false)
    for (const fake of ['hello', '$$hello$$', '$hello$']) expect(columnNames(simple), fake).not.toContain(fake)

    const tagged = parseSql("SELECT $tag$it's; -- still body$tag$ AS body, id FROM users", pg)
    expect(tagged.issues).toEqual([])
    expect(columnRefs(tagged)).toEqual(['users.id:reads'])
    const escaped = parseSql("SELECT E'it\\'s' AS s, id FROM users", pg)
    expect(escaped.issues).toEqual([])
    expect(columnRefs(escaped)).toEqual(['users.id:reads'])
  })

  it('treats a CREATE FUNCTION with a dollar-quoted body as one unsupported statement with zero refs', () => {
    const sql = 'CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql'
    const q = parseSql(sql, pg)
    expect(q.kind === 'invalid' || q.kind === 'other').toBe(true)
    expect(q.refs).toEqual([])
    expect(q.tables).toEqual([])
    expect(q.ddl).toBeUndefined()
    expect(q.issues).toEqual([expect.objectContaining({ kind: 'unsupported_sql_statement' })])
    expect(splitSqlStatements(sql + ';', 'postgres')).toHaveLength(1)
    expect(splitSqlStatements(sql + ';', 'postgres')[0]).toMatchObject({ startLine: 1, malformed: false })
  })

  it('keeps the safety invariant for unsupported PG constructs and malformed input', () => {
    for (const sql of [
      'SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)',
      'SELECT id FROM (SELECT id FROM users) x',
      'SELECT id FROM users WHERE id = ?',
      'SELECT id, SUM(total) OVER (PARTITION BY user_id) FROM orders',
    ]) {
      const q = parseSql(sql, pg)
      expect(q.refs, sql).toEqual([])
      expect(q.tables, sql).toEqual([])
      expect(q.issues.length, sql).toBeGreaterThan(0)
    }
    for (const sql of [
      "SELECT id FROM users WHERE name = 'unterminated",
      'SELECT id FROM users /* unterminated',
      'SELECT id FROM users WHERE name = $$unterminated',
      'SELECT (id FROM users',
    ]) {
      const q = parseSql(sql, pg)
      expect(q.refs, sql).toEqual([])
      expect(q.tables, sql).toEqual([])
      expect(q.issues.some(issue => issue.kind === 'sql_syntax_error'), sql).toBe(true)
    }
  })
})

describe('splitSqlStatements postgres dialect', () => {
  it('does not split at semicolons inside dollar-quoted function bodies and strings', () => {
    const sql = [
      'CREATE OR REPLACE FUNCTION f() RETURNS int AS $body$ BEGIN RETURN 1; SELECT id FROM secrets; END; $body$ LANGUAGE plpgsql;',
      'SELECT id FROM users;',
    ].join('\n')
    const segments = splitSqlStatements(sql, 'postgres')
    expect(segments).toHaveLength(2)
    expect(segments[0]!.startLine).toBe(1)
    expect(segments[0]!.text).toContain('$body$ BEGIN RETURN 1; SELECT id FROM secrets; END; $body$')
    expect(segments[0]!.malformed).toBe(false)
    expect(segments[1]!.startLine).toBe(2)
    expect(parseSql(segments[1]!.text, pg).tables).toEqual(['users'])

    const strings = splitSqlStatements("SELECT 'a;b' AS s, E'c\\';d' AS e, $$e;f$$ AS d FROM users; SELECT id FROM orders", 'postgres')
    expect(strings).toHaveLength(2)
    expect(parseSql(strings[0]!.text, pg).issues).toEqual([])
    expect(parseSql(strings[1]!.text, pg).issues).toEqual([])
  })

  it('recognises -- comments without a following space, nested block comments, and # as a plain symbol', () => {
    const comments = splitSqlStatements('--comment; with semicolon\nSELECT id FROM users;\n/* outer /* inner; */ still outer; */ SELECT name FROM users;', 'postgres')
    expect(comments).toHaveLength(2)
    expect(comments[0]!.startLine).toBe(1)
    expect(parseSql(comments[0]!.text, pg).issues).toEqual([])
    expect(columnRefs(parseSql(comments[0]!.text, pg))).toEqual(['users.id:reads'])
    expect(comments[1]!.startLine).toBe(3)
    expect(parseSql(comments[1]!.text, pg).issues).toEqual([])
    expect(columnRefs(parseSql(comments[1]!.text, pg))).toEqual(['users.name:reads'])

    const hash = splitSqlStatements('SELECT id FROM users # hash; SELECT name FROM users', 'postgres')
    expect(hash).toHaveLength(2)
    const first = parseSql(hash[0]!.text, pg)
    expect(first.refs).toEqual([])
    expect(first.tables).toEqual([])
    expect(first.issues.some(issue => issue.kind === 'sql_syntax_error')).toBe(true)
    expect(parseSql(hash[1]!.text, pg).issues).toEqual([])
  })

  it('handles doubled quotes in identifiers and strings and marks unterminated regions malformed', () => {
    const quoted = parseSql('SELECT "weird""name" FROM "my""table" WHERE label = \'it\'\'s\'', pg)
    expect(quoted.issues).toEqual([])
    expect(quoted.tables).toEqual(['my"table'])
    expect(quoted.refs).toEqual(expect.arrayContaining([
      { target: 'column', table: 'my"table', column: 'weird"name', access: 'reads' },
      { target: 'column', table: 'my"table', column: 'label', access: 'reads' },
    ]))
    const malformed = splitSqlStatements("SELECT id FROM users WHERE name = 'open; SELECT name FROM orders", 'postgres')
    expect(malformed).toHaveLength(1)
    expect(malformed[0]!.malformed).toBe(true)
    const nested = splitSqlStatements('SELECT id FROM users /* open /* still */', 'postgres')
    expect(nested[0]!.malformed).toBe(true)
    const dollar = splitSqlStatements('SELECT $$open; SELECT id FROM users', 'postgres')
    expect(dollar).toHaveLength(1)
    expect(dollar[0]!.malformed).toBe(true)
  })
})

describe('tokenizeSql postgres dialect', () => {
  it('classifies $n parameters, ILIKE as an operator keyword, casts and quoted identifiers', () => {
    const tokens = tokenizeSql('SELECT u.id::text, "weird""name" FROM "public"."users" u WHERE u.id = $1 AND u.name ILIKE $2', 'postgres')
    expect(tokens.filter(token => token.kind === 'param').map(token => token.value)).toEqual(['$1', '$2'])
    const ilike = tokens.find(token => token.upper === 'ILIKE')
    expect(ilike).toBeDefined()
    expect(ilike?.kind === 'word' || ilike?.kind === 'symbol').toBe(true)
    expect(ilike?.upper).toBe('ILIKE')
    expect(tokens.some(token => token.kind === 'symbol' && token.value === '::')).toBe(true)
    expect(tokens.filter(token => token.kind === 'word' && token.upper === 'TEXT')).toHaveLength(1)
    expect(tokens.some(token => token.kind === 'param' && token.value === 'text')).toBe(false)
    expect(tokens.some(token => token.kind === 'quoted' && token.value === 'weird"name')).toBe(true)
    expect(tokens.some(token => token.kind === 'quoted' && token.value === 'public')).toBe(true)
    expect(tokens.some(token => token.kind === 'quoted' && token.value === 'users')).toBe(true)
  })

  it('tokenizes E-strings, dollar quotes, # symbols, -- comments and $n parameters distinctly', () => {
    const tokens = tokenizeSql("SELECT E'it\\'s' AS e, $$a;b$$ AS d, $tag$c$tag$ AS t FROM users --comment\nWHERE id = $1 AND x # y", 'postgres')
    expect(tokens.filter(token => token.kind === 'string').map(token => token.value)).toEqual(["it\'s", 'a;b', 'c'])
    expect(tokens.some(token => token.kind === 'symbol' && token.value === '#')).toBe(true)
    expect(tokens.some(token => token.kind === 'param' && token.value === '$1')).toBe(true)
    expect(tokens.some(token => token.upper === 'WHERE')).toBe(true)
    expect(tokens.some(token => token.value === 'comment')).toBe(false)
    const comment = tokenizeSql('SELECT id FROM users --no-space; SELECT secret FROM hidden', 'postgres')
    expect(comment.some(token => token.upper === 'SECRET' || token.value === 'hidden')).toBe(false)
  })
})

describe('parseSql postgres dialect — final review regressions', () => {
  it('normalizes mapping names with PostgreSQL quoted case preserved and unquoted names folded', () => {
    expect(canonicalSqlName('"Name"', 'postgres')).toBe('Name')
    expect(canonicalSqlName('"a""b"', 'postgres')).toBe('a"b')
    expect(canonicalSqlName('"public"."Users"', 'postgres')).toBe('Users')
    expect(canonicalSqlName('Email', 'postgres')).toBe('email')
    expect(canonicalSqlName('`Name`', 'postgres')).toBe('name')
    expect(canonicalSqlName('"Name"')).toBe('name')
    expect(canonicalSqlName('"Name"', 'mysql')).toBe('name')
    expect(canonicalSqlName('"Name"', 'generic')).toBe('name')
  })

  it('applies output alias precedence only to bare ORDER BY and DISTINCT ON items', () => {
    const known = new Map([['users', new Set(['id', 'name', 'other'])]])
    const options = { dialect: 'postgres' as const, known }
    const expression = parseSql('SELECT upper(other) AS name FROM users ORDER BY lower(name)', options)
    expect(expression.kind).toBe('dml')
    expect(expression.issues).toEqual([])
    expect(expression.tables).toEqual(['users'])
    expect(columnRefs(expression)).toEqual(['users.name:reads', 'users.other:reads'])

    const operatorExpression = parseSql("SELECT upper(other) AS name FROM users ORDER BY name || 'x'", options)
    expect(operatorExpression.issues).toEqual([])
    expect(columnRefs(operatorExpression)).toEqual(['users.name:reads', 'users.other:reads'])

    const bare = parseSql('SELECT upper(other) AS name FROM users ORDER BY name DESC NULLS LAST', options)
    expect(bare.issues).toEqual([])
    expect(columnRefs(bare)).toEqual(['users.other:reads'])

    const distinctExpression = parseSql('SELECT DISTINCT ON (lower(name)) upper(other) AS name FROM users', options)
    expect(distinctExpression.issues).toEqual([])
    expect(columnRefs(distinctExpression)).toEqual(['users.name:reads', 'users.other:reads'])

    const distinctBare = parseSql('SELECT DISTINCT ON (name) upper(other) AS name FROM users', options)
    expect(distinctBare.issues).toEqual([])
    expect(columnRefs(distinctBare)).toEqual(['users.other:reads'])
  })

  it('accepts standard/PostgreSQL functions previously over-rejected while keeping MySQL-only names conservative', () => {
    const calls = parseSql("SELECT version(), lpad(name, 10), rpad(name, 10, '.'), md5(name), rand(), convert(name, 'UTF8') FROM users WHERE lpad(name, 10) = $1", pg)
    expect(calls.kind).toBe('dml')
    expect(calls.issues).toEqual([])
    expect(calls.tables).toEqual(['users'])
    expect(columnRefs(calls)).toEqual(['users.name:reads'])
    const version = parseSql('SELECT version()', pg)
    expect(version.kind).toBe('dml')
    expect(version.issues).toEqual([])
    expect(version.refs).toEqual([])
    expect(version.tables).toEqual([])
    for (const sql of [
      "SELECT ifnull(name, 'x') FROM users",
      "SELECT date_format(created_at, '%Y') FROM users",
      'SELECT group_concat(name) FROM users',
      'SELECT uuid()',
      'SELECT extract(year FROM created_at) FROM users',
    ]) {
      const rejected = parseSql(sql, pg)
      expect(rejected.refs, sql).toEqual([])
      expect(rejected.tables, sql).toEqual([])
      expect(rejected.issues.some(issue => issue.kind === 'dialect_ambiguous_syntax'), sql).toBe(true)
    }
  })
})
