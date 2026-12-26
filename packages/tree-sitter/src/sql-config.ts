import type { SqlDialect } from '@jktantan/dsh-plugin-structgraph-service'

export type { SqlDialect }

/** One database group's dialect and the workspace-relative globs that route sources into it. */
export interface SqlDatabaseRule {
  /** Database group identifier: lowercase letters, digits, `_` and `-`, starting with a letter or digit. */
  readonly database: string
  /** SQL dialect used to parse every source routed to this database group. */
  readonly dialect: SqlDialect
  /** Workspace-relative POSIX path globs; `*`, `**` and `?` are supported. */
  readonly include: readonly string[]
}

/** SQL source routing configuration shared by every extraction phase. */
export interface SqlDatabaseConfig {
  /** Rules evaluated in array order; the first rule with a matching include glob wins. */
  readonly rules: readonly SqlDatabaseRule[]
  /** Database group for sources no rule matches; always parsed with the `generic` dialect. */
  readonly defaultDatabase: string
}

/** Database group that receives SQL sources matching no configured rule. */
export const DEFAULT_SQL_DATABASE = 'default'

/** Naming policy for JPA table/column defaults that have no explicit annotation name. */
export type JpaNaming = 'snake' | 'literal'

export const DEFAULT_JPA_NAMING: JpaNaming = 'snake'

/** Configuration with no rules: every SQL source belongs to `default` and uses `generic`. */
export const DEFAULT_SQL_CONFIG: SqlDatabaseConfig = {
  rules: [],
  defaultDatabase: DEFAULT_SQL_DATABASE,
}

/** Lowercase identifier safe for use as a database segment in a node id (no `:` separator). */
const DATABASE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

function assertDatabaseName(label: string, value: string): void {
  if (!DATABASE_NAME_PATTERN.test(value)) {
    throw new Error(`Invalid SQL ${label} "${value}": must match ${DATABASE_NAME_PATTERN}`)
  }
}

/**
 * Reject a SQL routing configuration that would make a source's database or dialect ambiguous.
 * Validation is deterministic and throws on the first problem found.
 */
export function validateSqlConfig(config: SqlDatabaseConfig): void {
  assertDatabaseName('defaultDatabase', config.defaultDatabase)
  const dialectByDatabase = new Map<string, SqlDialect>()
  for (const rule of config.rules) {
    assertDatabaseName('database', rule.database)
    if (rule.database === config.defaultDatabase) {
      throw new Error(
        `SQL rule database "${rule.database}" conflicts with defaultDatabase "${config.defaultDatabase}"`,
      )
    }
    if (rule.include.length === 0) {
      throw new Error(`SQL rule database "${rule.database}" must declare at least one include pattern`)
    }
    for (const pattern of rule.include) {
      if (pattern.length === 0) {
        throw new Error(`SQL rule database "${rule.database}" include patterns must be non-empty`)
      }
    }
    const existing = dialectByDatabase.get(rule.database)
    if (existing !== undefined && existing !== rule.dialect) {
      throw new Error(
        `SQL database "${rule.database}" has conflicting dialects: "${existing}" and "${rule.dialect}"`,
      )
    }
    dialectByDatabase.set(rule.database, rule.dialect)
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}

/**
 * Compile one include glob to an anchored regular expression over a POSIX path: `*` and `?` stay
 * within one path segment, a double star crosses segments, and a double star followed by `/` also
 * matches zero directories.
 */
function globToRegExp(glob: string): RegExp {
  let source = '^'
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!
    if (char === '*') {
      if (glob[index + 1] === '*') {
        while (glob[index + 1] === '*') index++
        if (glob[index + 1] === '/') {
          index++
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(char)
    }
  }
  return new RegExp(source + '$')
}

/**
 * Resolve one workspace-relative source path to the database group and dialect that own it.
 * Backslash separators are normalized to `/`; rules are tried in array order (first match wins),
 * and an unmatched path falls back to `defaultDatabase` with the `generic` dialect.
 */
export function resolveSqlSource(
  relativePath: string,
  config: SqlDatabaseConfig,
): { readonly database: string; readonly dialect: SqlDialect } {
  const normalizedPath = relativePath.replaceAll('\\', '/')
  for (const rule of config.rules) {
    if (rule.include.some(pattern => globToRegExp(pattern).test(normalizedPath))) {
      return { database: rule.database, dialect: rule.dialect }
    }
  }
  return { database: config.defaultDatabase, dialect: 'generic' }
}
