/**
 * Dialect registry: one adapter per SqlDialect, each exposing the same three entry points.
 * Adding a dialect means adding its adapter file and one entry below; Record<SqlDialect, ...>
 * makes an unregistered dialect a type error instead of a silent fallback.
 */
import type { SqlDialect } from '../sql-config.ts'
import type { ParsedSql, SqlSegment, SqlToken } from '../mybatis-sql.ts'
import { parseGenericSql, splitGenericStatements, tokenizeGenericSql } from './generic.ts'
import { parseMysqlSql, splitMysqlStatements, tokenizeMysqlSql } from './mysql.ts'
import { parsePostgresSql, splitPostgresStatements, tokenizePostgresSql } from './postgres.ts'

/** Uniform entry points every dialect adapter exposes. */
export interface SqlDialectAdapter {
  readonly parse: (sql: string, known: ReadonlyMap<string, ReadonlySet<string>>) => ParsedSql
  readonly split: (sql: string) => readonly SqlSegment[]
  readonly tokenize: (sql: string) => readonly SqlToken[]
}

/** One adapter per SqlDialect. */
export const SQL_DIALECTS: Record<SqlDialect, SqlDialectAdapter> = {
  mysql: { parse: parseMysqlSql, split: splitMysqlStatements, tokenize: tokenizeMysqlSql },
  generic: { parse: parseGenericSql, split: splitGenericStatements, tokenize: tokenizeGenericSql },
  postgres: { parse: parsePostgresSql, split: splitPostgresStatements, tokenize: tokenizePostgresSql },
}
