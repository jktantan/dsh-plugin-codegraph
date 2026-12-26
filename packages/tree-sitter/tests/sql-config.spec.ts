import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import {
  DEFAULT_SQL_CONFIG,
  DEFAULT_SQL_DATABASE,
  resolveSqlSource,
  validateSqlConfig,
} from '../src/sql-config.ts'
import type { SqlDatabaseConfig } from '../src/sql-config.ts'

const config: SqlDatabaseConfig = {
  rules: [
    { database: 'shop', dialect: 'mysql', include: ['db/shop/**'] },
    { database: 'report', dialect: 'postgres', include: ['report/**/*.sql', 'report/**/*.xml'] },
  ],
  defaultDatabase: 'default',
}

describe('resolveSqlSource', () => {
  it('resolves matching sources to their configured database and dialect', () => {
    expect(resolveSqlSource('db/shop/001.sql', config)).toEqual({ database: 'shop', dialect: 'mysql' })
    expect(resolveSqlSource('report/mapper/ReportMapper.xml', config)).toEqual({ database: 'report', dialect: 'postgres' })
  })

  it('falls back to defaultDatabase with the generic dialect when no rule matches', () => {
    expect(resolveSqlSource('other/notes.sql', config)).toEqual({ database: 'default', dialect: 'generic' })
    expect(resolveSqlSource('other/notes.sql', { rules: [], defaultDatabase: 'warehouse' })).toEqual({
      database: 'warehouse',
      dialect: 'generic',
    })
  })

  it('normalizes Windows-style backslash paths before matching', () => {
    expect(resolveSqlSource('report\\nested\\x.sql', config)).toEqual({ database: 'report', dialect: 'postgres' })
    expect(resolveSqlSource('db\\shop\\001.sql', config)).toEqual({ database: 'shop', dialect: 'mysql' })
  })

  it('uses the first matching rule in array order (first-match-wins)', () => {
    const ordered: SqlDatabaseConfig = {
      rules: [
        { database: 'a', dialect: 'mysql', include: ['db/**'] },
        { database: 'b', dialect: 'mysql', include: ['db/legacy/**'] },
      ],
      defaultDatabase: 'default',
    }
    expect(resolveSqlSource('db/legacy/x.sql', ordered).database).toBe('a')
  })

  it('matches **/ across zero or more directories and matches any of a rule\'s include patterns', () => {
    expect(resolveSqlSource('report/top.sql', config)).toEqual({ database: 'report', dialect: 'postgres' })
    expect(resolveSqlSource('report/nested/deep/x.sql', config)).toEqual({ database: 'report', dialect: 'postgres' })
    expect(resolveSqlSource('report/mapper/ReportMapper.xml', config)).toEqual({ database: 'report', dialect: 'postgres' })
  })

  it('keeps * within one path segment and lets ? match exactly one non-slash character', () => {
    const globs: SqlDatabaseConfig = {
      rules: [
        { database: 'flat', dialect: 'mysql', include: ['flat/*.sql'] },
        { database: 'single', dialect: 'postgres', include: ['single/?/x.sql'] },
      ],
      defaultDatabase: 'default',
    }
    expect(resolveSqlSource('flat/x.sql', globs)).toEqual({ database: 'flat', dialect: 'mysql' })
    expect(resolveSqlSource('flat/sub/x.sql', globs)).toEqual({ database: 'default', dialect: 'generic' })
    expect(resolveSqlSource('single/a/x.sql', globs)).toEqual({ database: 'single', dialect: 'postgres' })
    expect(resolveSqlSource('single/ab/x.sql', globs)).toEqual({ database: 'default', dialect: 'generic' })
    expect(resolveSqlSource('single//x.sql', globs)).toEqual({ database: 'default', dialect: 'generic' })
  })

  it('treats regex metacharacters in include patterns as literals', () => {
    const literal: SqlDatabaseConfig = {
      rules: [{ database: 'shop', dialect: 'mysql', include: ['db/shop/001.sql'] }],
      defaultDatabase: 'default',
    }
    expect(resolveSqlSource('db/shop/001.sql', literal)).toEqual({ database: 'shop', dialect: 'mysql' })
    expect(resolveSqlSource('db/shop/001Xsql', literal)).toEqual({ database: 'default', dialect: 'generic' })
    expect(resolveSqlSource('db/shop/001.sql.bak', literal)).toEqual({ database: 'default', dialect: 'generic' })
  })
})

describe('validateSqlConfig', () => {
  it('accepts a valid configuration and repeated rules for one database with the same dialect', () => {
    expect(() => validateSqlConfig(config)).not.toThrow()
    expect(() =>
      validateSqlConfig({
        rules: [
          { database: 'shop-1_a', dialect: 'mysql', include: ['a/**'] },
          { database: 'shop-1_a', dialect: 'mysql', include: ['b/**'] },
          { database: '9lives', dialect: 'generic', include: ['c/**'] },
        ],
        defaultDatabase: 'default_1',
      }),
    ).not.toThrow()
  })

  it.each(['Shop', '_shop', '-shop', 'shop:db', 'shop db', ''])(
    'rejects invalid database name %j',
    (database) => {
      expect(() =>
        validateSqlConfig({
          rules: [{ database, dialect: 'mysql', include: ['**'] }],
          defaultDatabase: 'default',
        }),
      ).toThrow(/database/i)
    },
  )

  it.each(['Default', '_default', '-default', 'default:db', 'default db', ''])(
    'rejects invalid defaultDatabase name %j',
    (defaultDatabase) => {
      expect(() => validateSqlConfig({ rules: [], defaultDatabase })).toThrow(/defaultDatabase/)
    },
  )

  it('rejects an empty include list', () => {
    expect(() =>
      validateSqlConfig({
        rules: [{ database: 'shop', dialect: 'mysql', include: [] }],
        defaultDatabase: 'default',
      }),
    ).toThrow(/include/)
  })

  it('rejects an empty include pattern', () => {
    expect(() =>
      validateSqlConfig({
        rules: [{ database: 'shop', dialect: 'mysql', include: [''] }],
        defaultDatabase: 'default',
      }),
    ).toThrow(/include/)
  })

  it('rejects conflicting dialects for the same database and names both dialect values', () => {
    expect(() =>
      validateSqlConfig({
        rules: [
          { database: 'shop', dialect: 'mysql', include: ['a/**'] },
          { database: 'shop', dialect: 'postgres', include: ['b/**'] },
        ],
        defaultDatabase: 'default',
      }),
    ).toThrow(/shop.*mysql.*postgres/)
  })

  it('rejects a rule whose database equals defaultDatabase', () => {
    expect(() =>
      validateSqlConfig({
        rules: [{ database: 'shop', dialect: 'mysql', include: ['**'] }],
        defaultDatabase: 'shop',
      }),
    ).toThrow(/defaultDatabase/)
  })

  it('rejects a rule whose database equals defaultDatabase even when the dialect is the same generic', () => {
    expect(() =>
      validateSqlConfig({
        rules: [{ database: 'default', dialect: 'generic', include: ['**'] }],
        defaultDatabase: 'default',
      }),
    ).toThrow(/defaultDatabase/)
    expect(() =>
      validateSqlConfig({
        rules: [{ database: 'warehouse', dialect: 'generic', include: ['**'] }],
        defaultDatabase: 'warehouse',
      }),
    ).toThrow(/defaultDatabase/)
  })
})

describe('SQL configuration defaults', () => {
  it('exposes the default database name and empty default config', () => {
    expect(DEFAULT_SQL_DATABASE).toBe('default')
    expect(DEFAULT_SQL_CONFIG).toEqual({ rules: [], defaultDatabase: 'default' })
  })

  it('parses the plugin Config defaults for SQL databases', () => {
    expect(Config({})).toMatchObject({ sqlDatabases: [], defaultDatabase: 'default' })
  })

  it('keeps configured SQL rules through the plugin Config schema', () => {
    expect(
      Config({
        sqlDatabases: [
          { database: 'shop', dialect: 'mysql', include: ['db/shop/**'] },
          { database: 'report', dialect: 'postgres', include: ['report/**/*.sql', 'report/**/*.xml'] },
        ],
        defaultDatabase: 'warehouse',
      }),
    ).toMatchObject({
      sqlDatabases: [
        { database: 'shop', dialect: 'mysql', include: ['db/shop/**'] },
        { database: 'report', dialect: 'postgres', include: ['report/**/*.sql', 'report/**/*.xml'] },
      ],
      defaultDatabase: 'warehouse',
    })
  })
})
