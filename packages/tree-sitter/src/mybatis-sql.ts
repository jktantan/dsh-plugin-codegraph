/**
 * Public SQL data-layer facade: shared token/parse types, dialect-neutral helpers and the
 * dialect-dispatched entry points. Each dialect lives in its own adapter under ./sql-dialects/
 * and is registered in SQL_DIALECTS; mysql stays the default so v1 callers keep their exact
 * behaviour. Dialect-owned names (splitMysqlStatements, parseMysqlSql, ...) and canonicalSqlName
 * are re-exported here for backwards compatibility.
 */
import type { SqlDialect } from './sql-config.ts'
import { SQL_DIALECTS } from './sql-dialects/index.ts'

export type SqlTokenKind = 'word' | 'quoted' | 'string' | 'number' | 'param' | 'dynamic' | 'symbol'

export interface SqlToken {
  readonly kind: SqlTokenKind
  readonly value: string
  readonly upper: string
  readonly line: number
}

export interface SqlSegment {
  readonly text: string
  readonly startLine: number
  readonly malformed: boolean
}

export interface SqlIssue {
  readonly kind: string
  readonly detail: string
  readonly line: number
}

export interface SqlReference {
  readonly target: 'table' | 'column'
  readonly table: string
  readonly column?: string
  readonly access: 'reads' | 'writes'
}

export interface SqlDdlAction {
  readonly kind: 'add' | 'modify' | 'change' | 'drop'
  readonly column: string
  readonly newColumn?: string
}

export interface SqlDdl {
  readonly table: string
  readonly actions: readonly SqlDdlAction[]
}

export interface ParsedSql {
  readonly kind: 'ddl' | 'dml' | 'other' | 'invalid'
  readonly type?: string
  readonly ddl?: SqlDdl
  readonly tables: readonly string[]
  readonly refs: readonly SqlReference[]
  readonly issues: readonly SqlIssue[]
}

export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

/** Dialect plus optional known-column map for {@link parseSql}. */
export interface ParseSqlOptions {
  readonly dialect: SqlDialect
  readonly known?: ReadonlyMap<string, ReadonlySet<string>>
}

/**
 * Split a SQL script into statements. The optional dialect defaults to `mysql` so existing v1
 * callers keep their exact behaviour; every dialect adapter follows its own lexer rules.
 */
export function splitSqlStatements(sql: string, dialect: SqlDialect = 'mysql'): readonly SqlSegment[] {
  return SQL_DIALECTS[dialect].split(sql)
}

/**
 * Tokenize one SQL statement. The optional dialect defaults to `mysql` so existing v1 callers
 * keep their exact behaviour; every dialect adapter follows its own lexer rules.
 */
export function tokenizeSql(sql: string, dialect: SqlDialect = 'mysql'): readonly SqlToken[] {
  return SQL_DIALECTS[dialect].tokenize(sql)
}

/**
 * Parse one SQL statement for the requested dialect. `mysql` is field-for-field identical to the
 * v1 parser; `generic` only accepts the unambiguous common subset; `postgres` accepts the
 * documented PostgreSQL subset. A statement that records an issue yields zero refs/tables.
 */
export function parseSql(sql: string, options: ParseSqlOptions): ParsedSql {
  return SQL_DIALECTS[options.dialect].parse(sql, options.known ?? new Map())
}

// Backwards-compatible re-exports: these names used to be declared in this module.
export { canonicalSqlName } from './sql-dialects/names.ts'
export { parseMysqlSql, splitMysqlStatements, tokenizeMysqlSql } from './sql-dialects/mysql.ts'
