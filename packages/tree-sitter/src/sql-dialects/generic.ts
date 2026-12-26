/**
 * Conservative generic SQL dialect: lexer, statement splitter and parser for the
 * unambiguous common subset shared by the supported SQL dialects. Any dialect-specific
 * or ambiguous construct records an explicit issue and yields zero refs/tables/DDL actions
 * for that statement, so no guessed edge can be produced.
 */
import type { ParsedSql, SqlDdlAction, SqlIssue, SqlReference, SqlSegment, SqlToken, SqlTokenKind } from '../mybatis-sql.ts'

/**
 * Behaviour profile that lets the shared parser engine serve a dialect adapter.
 * `generic` keeps the conservative common-subset behaviour; the PostgreSQL adapter
 * supplies its own keyword/type/operator sets and enables the PG branches.
 */
export interface SqlDialectProfile {
  readonly name: string
  readonly postgres: boolean
  readonly quotedIdentifiers: boolean
  readonly reservedWords: ReadonlySet<string>
  readonly dialectAmbiguousWords: ReadonlySet<string>
  readonly typeWords: ReadonlySet<string>
  readonly dialectFunctions: ReadonlySet<string>
  readonly allowedSymbols: ReadonlySet<string>
}

const DIALECT_AMBIGUOUS_WORDS = new Set([
  'ILIKE', 'RLIKE', 'REGEXP', 'SIMILAR', 'NULLS', 'IGNORE',
  'AUTO_INCREMENT', 'UNSIGNED', 'ZEROFILL', 'STRAIGHT_JOIN',
  'SQL_CALC_FOUND_ROWS', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'SQL_NO_CACHE',
  'HIGH_PRIORITY', 'LOW_PRIORITY', 'DELAYED', 'DISTINCTROW',
  'ENGINE', 'CHARSET', 'COLLATE', 'CONFLICT', 'DUPLICATE', 'RETURNING', 'EXCLUDED',
  'MATERIALIZED', 'LATERAL', 'RECURSIVE', 'FETCH', 'INTERVAL',
  'MODIFY', 'CHANGE', 'FULLTEXT', 'SPATIAL',
  'DUAL', 'ROWNUM', 'SYSDATE', 'SYSTIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP',
])

const ALLOWED_SYMBOLS = new Set(['(', ')', ',', '.', '=', '<', '>', '<=', '>=', '<>', '!=', '+', '-', '*', '/', '%', '||', '&', '|', '^', '~'])

const DIALECT_FUNCTIONS = new Set([
  'IF', 'IFNULL', 'CONVERT', 'VALUES', 'DATE_FORMAT', 'STR_TO_DATE', 'DATE_ADD', 'DATE_SUB',
  'DATEDIFF', 'TIMESTAMPDIFF', 'TIMESTAMPADD', 'UNIX_TIMESTAMP', 'FROM_UNIXTIME',
  'JSON_EXTRACT', 'JSON_OBJECT', 'JSON_ARRAY', 'JSON_UNQUOTE', 'JSON_CONTAINS',
  'GROUP_CONCAT', 'FIND_IN_SET', 'LAST_INSERT_ID', 'ROW_COUNT', 'DATABASE', 'VERSION',
  'UUID', 'MD5', 'SHA1', 'SHA2', 'RAND', 'LPAD', 'RPAD', 'LOCATE', 'INSTR', 'EXTRACT',
])

const TYPE_WORDS = new Set([
  'BIGINT', 'BINARY', 'BIT', 'BLOB', 'BOOL', 'BOOLEAN', 'BYTEA', 'CHAR', 'CHARACTER', 'CLOB',
  'DATE', 'DATETIME', 'DEC', 'DECIMAL', 'DOUBLE', 'ENUM', 'FLOAT', 'INT', 'INT2', 'INT4', 'INT8',
  'INTEGER', 'JSON', 'LONGTEXT', 'MEDIUMINT', 'MEDIUMTEXT', 'MONEY', 'NCHAR', 'NUMERIC', 'NVARCHAR',
  'PRECISION', 'REAL', 'SERIAL', 'SMALLINT', 'TEXT', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'TINYINT',
  'TINYTEXT', 'UUID', 'VARBINARY', 'VARCHAR', 'VARYING', 'XML', 'YEAR', 'ZONE',
])

const RESERVED_WORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET',
  'FOR', 'LOCK', 'SHARE', 'MODE', 'NOWAIT', 'SKIP', 'LOCKED',
  'UNION', 'INTERSECT', 'EXCEPT', 'DISTINCT', 'ALL', 'AS', 'INTO', 'VALUES', 'VALUE', 'SET',
  'UPDATE', 'DELETE', 'INSERT', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'REPLACE', 'WITH', 'RECURSIVE',
  'TABLE', 'COLUMN', 'ADD', 'MODIFY', 'CHANGE', 'RENAME', 'TO', 'IF', 'EXISTS', 'TEMPORARY', 'TEMP',
  'CONSTRAINT', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE', 'INDEX', 'CHECK', 'DEFAULT',
  'NULL', 'NOT', 'AND', 'OR', 'XOR', 'IS', 'IN', 'LIKE', 'ILIKE', 'BETWEEN', 'ESCAPE',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CAST', 'CONVERT', 'TRUE', 'FALSE', 'UNKNOWN',
  'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_USER', 'LOCALTIME', 'LOCALTIMESTAMP',
  'SESSION_USER', 'SYSTEM_USER',
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING', 'STRAIGHT_JOIN', 'LATERAL',
  'OVER', 'PARTITION', 'WINDOW', 'ROWS', 'RANGE', 'PRECEDING', 'FOLLOWING', 'UNBOUNDED', 'CURRENT', 'ROW',
  'FILTER', 'GROUPS', 'TIES', 'OTHERS',
  'FETCH', 'FIRST', 'NEXT', 'ONLY', 'NULLS', 'LAST',
  'DO', 'NOTHING', 'CONFLICT', 'RETURNING', 'EXCLUDED', 'MATERIALIZED',
  'VIEW', 'FUNCTION', 'PROCEDURE', 'TRIGGER', 'DATABASE', 'SCHEMA', 'OR',
  'USE', 'SHOW', 'DESCRIBE', 'EXPLAIN', 'ANALYZE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'START', 'TRANSACTION',
  'SAVEPOINT', 'RELEASE', 'GRANT', 'REVOKE', 'CALL', 'EXECUTE', 'PREPARE', 'DEALLOCATE', 'LOAD', 'HANDLER',
  'MERGE', 'COPY', 'VACUUM', 'PRAGMA', 'DECLARE', 'CURSOR', 'OPEN', 'CLOSE', 'RETURN', 'RETURNS', 'LANGUAGE',
  'ISNULL', 'NOTNULL', 'REGEXP', 'RLIKE', 'SOUNDS', 'DIV', 'MOD',
])

const LITERAL_WORDS = new Set([
  'NULL', 'TRUE', 'FALSE', 'UNKNOWN', 'DEFAULT', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME',
  'CURRENT_USER', 'CURRENT_ROLE', 'CURRENT_SCHEMA', 'CURRENT_CATALOG', 'USER',
  'LOCALTIME', 'LOCALTIMESTAMP', 'SESSION_USER', 'SYSTEM_USER',
])

const NILABLE_VALUE_WORDS = new Set([
  'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_USER', 'CURRENT_ROLE', 'CURRENT_SCHEMA',
  'CURRENT_CATALOG', 'USER', 'LOCALTIME', 'LOCALTIMESTAMP', 'SESSION_USER', 'SYSTEM_USER',
])

const PRECISION_NILABLE_WORDS = new Set(['CURRENT_TIMESTAMP', 'CURRENT_TIME', 'LOCALTIME', 'LOCALTIMESTAMP'])

const CLAUSE_WORDS = new Set(['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'FOR', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'LOCK', 'WINDOW', 'INTO', 'RETURNING'])
const WHERE_STOP_WORDS = new Set(['GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'FOR', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'LOCK', 'WINDOW', 'INTO', 'RETURNING'])
const GROUP_STOP_WORDS = new Set(['HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'FOR', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'LOCK', 'WINDOW', 'INTO', 'RETURNING'])
const HAVING_STOP_WORDS = new Set(['ORDER', 'LIMIT', 'OFFSET', 'FOR', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'LOCK', 'WINDOW', 'INTO', 'RETURNING'])
const ORDER_STOP_WORDS = new Set(['LIMIT', 'OFFSET', 'FOR', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'LOCK', 'WINDOW', 'INTO', 'RETURNING'])
const LIMIT_STOP_WORDS = new Set(['OFFSET', 'FOR', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'LOCK', 'WINDOW', 'INTO', 'RETURNING'])
const OFFSET_STOP_WORDS = new Set(['LIMIT', 'FOR', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'LOCK', 'WINDOW', 'INTO', 'RETURNING'])
const UPDATE_STOP_WORDS = new Set(['WHERE', 'ORDER', 'LIMIT', 'RETURNING', 'FROM', 'JOIN', 'UNION', 'INTERSECT', 'EXCEPT', 'FOR'])
const UPDATE_WHERE_STOP_WORDS = new Set(['ORDER', 'LIMIT', 'RETURNING', 'FROM', 'JOIN', 'UNION', 'INTERSECT', 'EXCEPT', 'FOR'])

/** Base profile: the conservative common subset. Dialect adapters extend it. */
export const GENERIC_PROFILE: SqlDialectProfile = {
  name: 'generic',
  postgres: false,
  quotedIdentifiers: false,
  reservedWords: RESERVED_WORDS,
  dialectAmbiguousWords: DIALECT_AMBIGUOUS_WORDS,
  typeWords: TYPE_WORDS,
  dialectFunctions: DIALECT_FUNCTIONS,
  allowedSymbols: ALLOWED_SYMBOLS,
}

const TABLE_CONSTRAINT_STARTS = new Set(['PRIMARY', 'KEY', 'INDEX', 'UNIQUE', 'CONSTRAINT', 'FOREIGN', 'CHECK', 'FULLTEXT', 'SPATIAL'])
const ALTER_ADD_SKIP = new Set(['CONSTRAINT', 'INDEX', 'KEY', 'UNIQUE', 'PRIMARY', 'FOREIGN', 'FULLTEXT', 'SPATIAL', 'PARTITION', 'CHECK'])
const ALTER_DROP_SKIP = new Set(['PRIMARY', 'INDEX', 'KEY', 'FOREIGN', 'CONSTRAINT', 'CHECK', 'PARTITION'])

function lexGeneric(sql: string): { tokens: SqlToken[]; issues: SqlIssue[] } {
  const tokens: SqlToken[] = []
  const issues: SqlIssue[] = []
  let line = 1
  let i = 0
  const len = sql.length
  const push = (kind: SqlTokenKind, value: string): void => {
    tokens.push({ kind, value, upper: kind === 'word' ? value.toUpperCase() : '', line })
  }
  const report = (kind: string, detail: string, atLine = line): void => {
    issues.push({ kind, detail, line: atLine })
  }
  while (i < len) {
    const ch = sql.charAt(i)
    const next = sql.charAt(i + 1)
    if (ch === '\n') { line++; i++; continue }
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '-' && next === '-') { while (i < len && sql.charAt(i) !== '\n') i++; continue }
    if (ch === '/' && next === '*') {
      const startLine = line
      const marker = sql.charAt(i + 2)
      if (marker === '!') {
        report('dialect_ambiguous_syntax', 'MySQL executable comments /*! ... */ are dialect-specific', startLine)
      } else if (marker === '+') {
        report('dialect_ambiguous_syntax', 'optimizer hints /*+ ... */ are dialect-specific', startLine)
      }
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (sql.charAt(i) === '/' && sql.charAt(i + 1) === '*') {
          report('dialect_ambiguous_syntax', 'nested block comments are dialect-specific', line)
          depth++
          i += 2
          continue
        }
        if (sql.charAt(i) === '*' && sql.charAt(i + 1) === '/') { depth--; i += 2; continue }
        if (sql.charAt(i) === '\n') line++
        i++
      }
      if (depth > 0) report('sql_syntax_error', 'unterminated block comment', startLine)
      continue
    }
    if (ch === '$' && next === '{') {
      const startLine = line
      let j = i + 2
      while (j < len && sql.charAt(j) !== '}') { if (sql.charAt(j) === '\n') line++; j++ }
      if (j >= len) { report('sql_syntax_error', 'unterminated dynamic fragment', startLine); i = j; continue }
      push('dynamic', sql.slice(i + 2, j))
      i = j + 1
      continue
    }
    if (ch === '#' && next === '{') {
      const startLine = line
      let j = i + 2
      while (j < len && sql.charAt(j) !== '}') { if (sql.charAt(j) === '\n') line++; j++ }
      if (j >= len) { report('sql_syntax_error', 'unterminated parameter placeholder', startLine); i = j; continue }
      push('param', sql.slice(i + 2, j))
      i = j + 1
      continue
    }
    if (ch === '#') {
      report('dialect_ambiguous_syntax', '# comments or operators are not in the generic SQL common subset', line)
      while (i < len && sql.charAt(i) !== '\n') i++
      continue
    }
    if (ch === '?') { push('param', '?'); i++; continue }
    if (ch === ':' && next === ':') { push('symbol', '::'); i += 2; continue }
    if (ch === ':' && next === '=') { push('symbol', ':='); i += 2; continue }
    if (ch === ':' && /[A-Za-z_]/.test(next)) {
      let j = i + 2
      while (j < len && /[A-Za-z0-9_]/.test(sql.charAt(j))) j++
      push('param', sql.slice(i, j))
      i = j
      continue
    }
    if (ch === '$') {
      if (/[0-9]/.test(next)) {
        let j = i + 1
        while (j < len && /[0-9]/.test(sql.charAt(j))) j++
        push('param', sql.slice(i, j))
        i = j
        continue
      }
      report('dialect_ambiguous_syntax', 'dollar-quoted or dollar-prefixed syntax is dialect-specific', line)
      push('symbol', '$')
      i++
      continue
    }
    if (ch === "'") {
      const startLine = line
      let value = ''
      let closed = false
      i++
      while (i < len) {
        const c = sql.charAt(i)
        if (c === '\\') {
          report('dialect_ambiguous_syntax', 'backslash escapes in string literals are dialect-specific', line)
          value += c
          i++
          continue
        }
        if (c === "'") {
          if (sql.charAt(i + 1) === "'") { value += "'"; i += 2; continue }
          i++
          closed = true
          break
        }
        if (c === '\n') line++
        value += c
        i++
      }
      if (!closed) { report('sql_syntax_error', 'unterminated string literal', startLine); i = len }
      push('string', value)
      continue
    }
    if (ch === '"' || ch === '`') {
      const q = ch
      const startLine = line
      let value = ''
      let closed = false
      i++
      while (i < len) {
        const c = sql.charAt(i)
        if (c === q) {
          if (sql.charAt(i + 1) === q) { value += q; i += 2; continue }
          i++
          closed = true
          break
        }
        if (c === '\n') line++
        value += c
        i++
      }
      report('dialect_ambiguous_syntax', q === '"' ? 'double-quoted identifiers or strings are dialect-specific; generic accepts unquoted identifiers only' : 'backtick-quoted identifiers are MySQL-specific', startLine)
      if (!closed) i = len
      push('quoted', value)
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < len && /[A-Za-z0-9_]/.test(sql.charAt(j))) j++
      push('word', sql.slice(i, j))
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < len && /[0-9]/.test(sql.charAt(j))) j++
      if (sql.charAt(j) === '.' && /[0-9]/.test(sql.charAt(j + 1))) { j++; while (j < len && /[0-9]/.test(sql.charAt(j))) j++ }
      const exp = sql.charAt(j)
      if (exp === 'e' || exp === 'E') {
        let k = j + 1
        if (sql.charAt(k) === '+' || sql.charAt(k) === '-') k++
        if (/[0-9]/.test(sql.charAt(k))) { j = k + 1; while (j < len && /[0-9]/.test(sql.charAt(j))) j++ }
      }
      if (j < len && /[A-Za-z0-9_]/.test(sql.charAt(j))) {
        while (j < len && /[A-Za-z0-9_]/.test(sql.charAt(j))) j++
        report('dialect_ambiguous_syntax', 'non-decimal numeric literals are dialect-specific', line)
      }
      push('number', sql.slice(i, j))
      i = j
      continue
    }
    const two = sql.slice(i, i + 2)
    if (['<=', '>=', '<>', '!=', '||', '&&', '<<', '>>', '->'].includes(two)) { push('symbol', two); i += 2; continue }
    if ('(),.=<>+-*/%&|^~;'.includes(ch)) { push('symbol', ch); i++; continue }
    report('dialect_ambiguous_syntax', 'character ' + JSON.stringify(ch) + ' is not part of the generic SQL common subset', line)
    push('symbol', ch)
    i++
  }
  return { tokens, issues }
}

function balancedParens(tokens: readonly SqlToken[]): boolean {
  let depth = 0
  for (const token of tokens) {
    if (token.kind !== 'symbol') continue
    if (token.value === '(') depth++
    else if (token.value === ')') { depth--; if (depth < 0) return false }
  }
  return depth === 0
}

export function tokenizeGenericSql(sql: string): readonly SqlToken[] {
  return lexGeneric(sql).tokens
}

export function splitGenericStatements(sql: string): readonly SqlSegment[] {
  const segments: SqlSegment[] = []
  let start = 0
  let line = 1
  let startLine = 1
  let malformed = false
  let i = 0
  const len = sql.length
  const push = (end: number): void => {
    let text = sql.slice(start, end)
    let sl = startLine
    const leading = /^\s+/.exec(text)
    if (leading !== null) {
      sl += (leading[0].match(/\n/g) ?? []).length
      text = text.slice(leading[0].length)
    }
    text = text.replace(/\s+$/, '')
    if (text.length > 0) segments.push({ text, startLine: sl, malformed })
    malformed = false
  }
  while (i < len) {
    const ch = sql.charAt(i)
    const next = sql.charAt(i + 1)
    if (ch === '\n') { line++; i++; continue }
    if (ch === '-' && next === '-') { while (i < len && sql.charAt(i) !== '\n') i++; continue }
    if (ch === '#' && next === '{') {
      i += 2
      while (i < len && sql.charAt(i) !== '}') { if (sql.charAt(i) === '\n') line++; i++ }
      if (i < len) i++
      else malformed = true
      continue
    }
    if (ch === '#') { while (i < len && sql.charAt(i) !== '\n') i++; continue }
    if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (sql.charAt(i) === '/' && sql.charAt(i + 1) === '*') { depth++; i += 2; continue }
        if (sql.charAt(i) === '*' && sql.charAt(i + 1) === '/') { depth--; i += 2; continue }
        if (sql.charAt(i) === '\n') line++
        i++
      }
      if (depth > 0) malformed = true
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      let closed = false
      i++
      while (i < len) {
        const c = sql.charAt(i)
        if (c === q) {
          if (sql.charAt(i + 1) === q) { i += 2; continue }
          i++
          closed = true
          break
        }
        if (c === '\n') line++
        i++
      }
      if (!closed) malformed = true
      continue
    }
    if (ch === '$') {
      if (next === '{') {
        i += 2
        while (i < len && sql.charAt(i) !== '}') { if (sql.charAt(i) === '\n') line++; i++ }
        if (i < len) i++
        else malformed = true
        continue
      }
      let j = i + 1
      if (next === '$') j = i + 2
      else if (/[A-Za-z_]/.test(next)) {
        j = i + 2
        while (j < len && /[A-Za-z0-9_]/.test(sql.charAt(j))) j++
        if (sql.charAt(j) !== '$') { i++; continue }
        j++
      } else { i++; continue }
      const delimiter = sql.slice(i, j)
      let k = j
      let closed = false
      let regionLine = line
      while (k < len) {
        if (sql.startsWith(delimiter, k)) { k += delimiter.length; closed = true; break }
        if (sql.charAt(k) === '\n') regionLine++
        k++
      }
      line = regionLine
      i = k
      if (!closed) malformed = true
      continue
    }
    if (ch === ';') {
      push(i)
      start = i + 1
      startLine = line
      malformed = false
      i++
      continue
    }
    i++
  }
  push(len)
  return segments
}

interface TableRef {
  readonly table: string
  readonly alias?: string
  readonly fromCte?: boolean
  readonly virtual?: boolean
  /** Exact output columns exposed by a direct-projection CTE (a projected subset of the physical table). */
  readonly columns?: ReadonlySet<string>
}

interface CteOutput {
  readonly table: string
  readonly columns: ReadonlySet<string>
}

interface ExprContext {
  readonly tables: readonly TableRef[]
  /** ORDER BY / DISTINCT ON alias precedence: skip a bare output name even when an input column has that name. */
  readonly skip?: ReadonlySet<string>
  /** PostgreSQL GROUP BY: resolve an input column first; skip an output alias only when every input's columns are known and lack it. */
  readonly aliasFallback?: ReadonlySet<string>
  readonly excludedTable?: string
}

interface ParseState {
  readonly known: ReadonlyMap<string, ReadonlySet<string>>
  readonly refs: SqlReference[]
  readonly issues: SqlIssue[]
  readonly profile: SqlDialectProfile
  readonly cteTables: Map<string, CteOutput | null>
  readonly ctePhysicalTables: string[]
}

interface Cursor { readonly tokens: readonly SqlToken[]; pos: number }

class ParseAbort {}

function fail(state: ParseState, kind: string, detail: string, line: number): never {
  state.issues.push({ kind, detail, line })
  throw new ParseAbort()
}

function isWord(token: SqlToken | undefined, upper: string): boolean {
  return token !== undefined && token.kind === 'word' && token.upper === upper
}

function isSymbol(token: SqlToken | undefined, value: string): boolean {
  return token !== undefined && token.kind === 'symbol' && token.value === value
}

/** Any unquoted name that is not a grammar keyword: table names, aliases, DDL column names. A quoted identifier is a name only for dialects that include quoted identifiers in their profile. */
function isNameToken(token: SqlToken | undefined, profile: SqlDialectProfile): boolean {
  if (token === undefined) return false
  if (token.kind === 'quoted') return profile.quotedIdentifiers
  return token.kind === 'word' && !profile.reservedWords.has(token.upper)
}

/** Names fold to lower case only when unquoted; double-quoted identifiers keep their exact case. */
function sqlIdentifierName(token: SqlToken): string {
  return token.kind === 'quoted' ? token.value : token.value.toLowerCase()
}

/** Identifier in a column chain: reserved words never act as columns; type words may appear after a dot. */
function isChainPart(token: SqlToken | undefined, profile: SqlDialectProfile): boolean {
  if (token === undefined) return false
  if (token.kind === 'quoted') return profile.quotedIdentifiers
  return token.kind === 'word' && !profile.reservedWords.has(token.upper)
}

function peek(cur: Cursor): SqlToken | undefined {
  return cur.tokens[cur.pos]
}

function peekAt(cur: Cursor, offset: number): SqlToken | undefined {
  return cur.tokens[cur.pos + offset]
}

function atEnd(cur: Cursor): boolean {
  return cur.pos >= cur.tokens.length
}

function lineOf(cur: Cursor, fallback = 1): number {
  const token = cur.tokens[cur.pos] ?? cur.tokens[cur.tokens.length - 1]
  return token?.line ?? fallback
}

function findTopLevel(tokens: readonly SqlToken[], from: number, to: number, predicate: (token: SqlToken, index: number) => boolean): number {
  let depth = 0
  for (let i = from; i < to; i++) {
    const token = tokens[i]!
    if (token.kind === 'symbol' && token.value === '(') { depth++; continue }
    if (token.kind === 'symbol' && token.value === ')') { depth--; continue }
    if (depth === 0 && predicate(token, i)) return i
  }
  return -1
}

function nextClauseIndex(tokens: readonly SqlToken[], from: number, stopWords: ReadonlySet<string>): number {
  const index = findTopLevel(tokens, from, tokens.length, token => token.kind === 'word' && stopWords.has(token.upper))
  return index < 0 ? tokens.length : index
}

function splitTopLevelParts(tokens: readonly SqlToken[]): SqlToken[][] {
  const parts: SqlToken[][] = []
  let current: SqlToken[] = []
  let depth = 0
  for (const token of tokens) {
    if (token.kind === 'symbol' && token.value === '(') depth++
    else if (token.kind === 'symbol' && token.value === ')') depth--
    if (depth === 0 && token.kind === 'symbol' && token.value === ',') {
      parts.push(current)
      current = []
      continue
    }
    current.push(token)
  }
  parts.push(current)
  return parts
}

function makeTableRef(table: string, alias: string | undefined): TableRef {
  return alias === undefined ? { table } : { table, alias }
}

function resolveColumn(state: ParseState, ctx: ExprContext, qualifier: string | null, column: string, access: 'reads' | 'writes', line: number): void {
  if (column === '' || column === '*') return
  if (qualifier === null && ctx.skip?.has(column) === true) return
  if (qualifier === null && ctx.aliasFallback?.has(column) === true) {
    let anyUnknown = false
    let present = false
    for (const table of ctx.tables) {
      if (table.virtual === true) { anyUnknown = true; continue }
      const columns = table.columns ?? state.known.get(table.table)
      if (columns === undefined) { anyUnknown = true; continue }
      if (columns.has(column)) { present = true; break }
    }
    if (!present && !anyUnknown) return
  }
  if (qualifier === null && ctx.tables.some(table => table.virtual === true)) {
    fail(state, 'ambiguous_column', 'unqualified column ' + column + ' cannot be resolved while the FROM clause contains an unresolved CTE', line)
  }
  let candidates: string[]
  const physicalTables = ctx.tables.filter(table => table.virtual !== true)
  if (qualifier !== null) {
    const found = ctx.tables.find(table => table.alias === qualifier || table.table === qualifier)
    if (found === undefined) {
      fail(state, 'unknown_column_qualifier', 'qualifier ' + qualifier + ' does not match a table in this statement', line)
    }
    if (found.virtual === true) {
      fail(state, 'ambiguous_column', 'qualifier ' + qualifier + ' names a CTE that does not map to a single physical table', line)
    }
    if (found.columns !== undefined && !found.columns.has(column)) {
      fail(state, 'ambiguous_column', 'column ' + column + ' is not projected by CTE ' + (found.alias ?? found.table), line)
    }
    candidates = [found.table]
  } else if (physicalTables.length === 1) {
    const only = physicalTables[0]!
    if (only.columns !== undefined && !only.columns.has(column)) {
      fail(state, 'ambiguous_column', 'column ' + column + ' is not projected by CTE ' + (only.alias ?? only.table), line)
    }
    candidates = [only.table]
  } else if (physicalTables.length > 1) {
    candidates = [...new Set(physicalTables
      .filter(table => table.columns !== undefined ? table.columns.has(column) : state.known.get(table.table)?.has(column) === true)
      .map(table => table.table))]
    if (candidates.length === 0) {
      fail(state, 'ambiguous_column', 'unqualified column ' + column + ' matches no known column of the joined tables', line)
    }
    if (candidates.length > 1) {
      fail(state, 'ambiguous_column', 'unqualified column ' + column + ' exists in multiple joined tables', line)
    }
  } else {
    fail(state, 'unknown_table_for_column', 'column ' + column + ' has no resolved table', line)
  }
  for (const table of candidates) state.refs.push({ target: 'column', table, column, access })
}

function parseExpressionSlice(tokens: readonly SqlToken[], state: ParseState, ctx: ExprContext, fallbackLine: number): void {
  if (tokens.length === 0) fail(state, 'sql_syntax_error', 'expected an expression', fallbackLine)
  const cur: Cursor = { tokens, pos: 0 }
  parseExpr(cur, state, ctx)
  if (!atEnd(cur)) {
    const token = peek(cur)!
    if (token.kind === 'word' && state.profile.dialectAmbiguousWords.has(token.upper)) {
      fail(state, 'dialect_ambiguous_syntax', 'keyword ' + token.upper + ' is dialect-specific and not supported in this SQL dialect subset', token.line)
    }
    if (token.kind === 'word' && (token.upper === 'UNION' || token.upper === 'INTERSECT' || token.upper === 'EXCEPT')) {
      fail(state, 'unsupported_sql', 'set operations are not supported by this SQL dialect subset', token.line)
    }
    fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' in expression', token.line)
  }
}

function parseExpr(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  parseOr(cur, state, ctx)
}

function parseOr(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  parseAnd(cur, state, ctx)
  while (isWord(peek(cur), 'OR')) { cur.pos++; parseAnd(cur, state, ctx) }
}

function parseAnd(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  parseNot(cur, state, ctx)
  while (isWord(peek(cur), 'AND')) { cur.pos++; parseNot(cur, state, ctx) }
}

function parseNot(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  if (isWord(peek(cur), 'NOT')) { cur.pos++; parseNot(cur, state, ctx); return }
  parseComparison(cur, state, ctx)
}

function parseComparison(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  parseAdditive(cur, state, ctx)
  while (true) {
    const token = peek(cur)
    if (token === undefined) return
    if (token.kind === 'symbol' && (['=', '<>', '!=', '<', '>', '<=', '>='].includes(token.value) || (state.profile.postgres && ['~', '~*', '!~', '!~*'].includes(token.value)))) {
      cur.pos++
      parseAdditive(cur, state, ctx)
      continue
    }
    if (token.kind !== 'word') return
    let op = token.upper
    if (op === 'NOT') {
      const after = peekAt(cur, 1)
      if (after?.kind === 'word' && (after.upper === 'IN' || after.upper === 'BETWEEN' || after.upper === 'LIKE' || (state.profile.postgres && (after.upper === 'ILIKE' || after.upper === 'SIMILAR')))) {
        cur.pos++
        op = after.upper
      } else return
    }
    if (op === 'IS') {
      cur.pos++
      if (isWord(peek(cur), 'NOT')) cur.pos++
      const after = peek(cur)
      if (state.profile.postgres && isWord(after, 'DISTINCT') && isWord(peekAt(cur, 1), 'FROM')) {
        cur.pos += 2
        parseAdditive(cur, state, ctx)
        continue
      }
      if (isWord(after, 'NULL') || isWord(after, 'TRUE') || isWord(after, 'FALSE') || isWord(after, 'UNKNOWN')) { cur.pos++; continue }
      fail(state, 'unsupported_sql', 'IS predicate form is not in the generic SQL common subset', token.line)
    }
    if (op === 'IN') {
      cur.pos++
      if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'expected ( after IN', token.line)
      const inner = peekAt(cur, 1)
      if (isWord(inner, 'SELECT') || isWord(inner, 'WITH')) {
        fail(state, 'subquery_or_derived_table', 'subqueries are not resolved by the generic SQL subset', token.line)
      }
      cur.pos++
      parseExpr(cur, state, ctx)
      while (isSymbol(peek(cur), ',')) { cur.pos++; parseExpr(cur, state, ctx) }
      if (!isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'expected ) to close IN list', token.line)
      cur.pos++
      continue
    }
    if (op === 'BETWEEN') {
      cur.pos++
      parseAdditive(cur, state, ctx)
      if (!isWord(peek(cur), 'AND')) fail(state, 'sql_syntax_error', 'BETWEEN requires AND', token.line)
      cur.pos++
      parseAdditive(cur, state, ctx)
      continue
    }
    if (op === 'LIKE' || op === 'ILIKE') {
      cur.pos++
      parseAdditive(cur, state, ctx)
      if (isWord(peek(cur), 'ESCAPE')) { cur.pos++; parseAdditive(cur, state, ctx) }
      continue
    }
    if (op === 'SIMILAR') {
      cur.pos++
      if (!isWord(peek(cur), 'TO')) fail(state, 'sql_syntax_error', 'SIMILAR requires TO', token.line)
      cur.pos++
      parseAdditive(cur, state, ctx)
      if (isWord(peek(cur), 'ESCAPE')) { cur.pos++; parseAdditive(cur, state, ctx) }
      continue
    }
    return
  }
}

function parseAdditive(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  parseMultiplicative(cur, state, ctx)
  while (true) {
    const token = peek(cur)
    if (token === undefined || token.kind !== 'symbol' || !['+', '-', '||', '&', '|', '^'].includes(token.value)) return
    cur.pos++
    parseMultiplicative(cur, state, ctx)
  }
}

function parseMultiplicative(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  parseUnary(cur, state, ctx)
  while (true) {
    const token = peek(cur)
    if (token === undefined || token.kind !== 'symbol' || !['*', '/', '%'].includes(token.value)) return
    cur.pos++
    parseUnary(cur, state, ctx)
  }
}

function parseUnary(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  const token = peek(cur)
  if (token !== undefined && token.kind === 'symbol' && (token.value === '+' || token.value === '-' || token.value === '~')) {
    cur.pos++
    parseUnary(cur, state, ctx)
    return
  }
  parsePrimary(cur, state, ctx)
  if (state.profile.postgres) parsePostgresCasts(cur, state)
}

/** PostgreSQL postfix type casts (`expr::type`): the type is not a column or table reference. */
function parsePostgresCasts(cur: Cursor, state: ParseState): void {
  while (isSymbol(peek(cur), '::')) {
    const cast = peek(cur)!
    cur.pos++
    parsePostgresTypeName(cur, state, cast.line)
  }
}

function parsePostgresTypeName(cur: Cursor, state: ParseState, line: number): void {
  const first = peek(cur)
  const typeStart = first !== undefined && (first.kind === 'word' || (first.kind === 'quoted' && state.profile.quotedIdentifiers))
  if (!typeStart) fail(state, 'sql_syntax_error', 'expected a type name after ::', line)
  cur.pos++
  while (isSymbol(peek(cur), '.')) {
    const part = peekAt(cur, 1)
    if (part === undefined || (part.kind !== 'word' && !(part.kind === 'quoted' && state.profile.quotedIdentifiers))) {
      fail(state, 'sql_syntax_error', 'expected a type name after .', line)
    }
    cur.pos += 2
  }
  while (true) {
    const token = peek(cur)
    if (token === undefined) break
    if (isSymbol(token, '(')) {
      let depth = 0
      while (true) {
        const inner = peek(cur)
        if (inner === undefined) fail(state, 'sql_syntax_error', 'unclosed type modifier', line)
        cur.pos++
        if (isSymbol(inner, '(')) depth++
        else if (isSymbol(inner, ')')) { depth--; if (depth === 0) break }
      }
      continue
    }
    if (isSymbol(token, '[')) {
      while (isSymbol(peek(cur), '[')) {
        cur.pos++
        if (isSymbol(peek(cur), ']')) cur.pos++
      }
      continue
    }
    if (token.kind === 'word' && ['PRECISION', 'VARYING', 'WITH', 'WITHOUT', 'TIME', 'ZONE'].includes(token.upper)) {
      cur.pos++
      continue
    }
    break
  }
}

function parsePrimary(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  const token = peek(cur)
  if (token === undefined) { fail(state, 'sql_syntax_error', 'unexpected end of expression', lineOf(cur)) }
  if (token.kind === 'param' || token.kind === 'string' || token.kind === 'number') { cur.pos++; return }
  if (token.kind === 'dynamic') { fail(state, 'dynamic_identifier', 'dynamic SQL expression {' + token.value + '} is not guessed as a column', token.line) }
  if (token.kind === 'quoted' && !state.profile.quotedIdentifiers) { fail(state, 'dialect_ambiguous_syntax', 'quoted identifiers are not in the generic SQL common subset', token.line) }
  if (token.kind === 'symbol') {
    if (token.value === '(') {
      const inner = peekAt(cur, 1)
      if (isWord(inner, 'SELECT') || isWord(inner, 'WITH')) {
        fail(state, 'subquery_or_derived_table', 'subqueries are not resolved by this SQL dialect subset', token.line)
      }
      cur.pos++
      parseExpr(cur, state, ctx)
      while (isSymbol(peek(cur), ',')) { cur.pos++; parseExpr(cur, state, ctx) }
      if (!isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'expected ) to close parenthesized expression', token.line)
      cur.pos++
      return
    }
    fail(state, 'sql_syntax_error', 'unexpected operator ' + token.value + ' in expression', token.line)
  }
  if (token.kind !== 'word' && !(token.kind === 'quoted' && state.profile.quotedIdentifiers)) {
    fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' in expression', token.line)
  }
  const isWordToken = token.kind === 'word'
  const upper = isWordToken ? token.upper : ''
  // ON CONFLICT DO UPDATE exposes the proposed row as EXCLUDED.<column>; it is a pseudo-table
  // referring to the INSERT target's column, never a physical table or a fake column name.
  if (state.profile.postgres && isWordToken && ctx.excludedTable !== undefined && upper === 'EXCLUDED' && isSymbol(peekAt(cur, 1), '.') && isChainPart(peekAt(cur, 2), state.profile)) {
    const columnToken = peekAt(cur, 2)!
    resolveColumn(state, ctx, ctx.excludedTable, sqlIdentifierName(columnToken), 'reads', columnToken.line)
    cur.pos += 3
    return
  }
  // Standard niladics such as USER and CURRENT_SCHEMA are literal values when bare, but
  // they remain ordinary identifiers for qualified names like `u.user` or `user.id`.
  const qualifiedName = isWordToken && !state.profile.reservedWords.has(upper) && isSymbol(peekAt(cur, 1), '.')
  if (isWordToken && LITERAL_WORDS.has(upper) && !qualifiedName) {
    cur.pos++
    if (NILABLE_VALUE_WORDS.has(upper) && isSymbol(peek(cur), '(')) {
      const arg = peekAt(cur, 1)
      if (isSymbol(arg, ')')) { cur.pos += 2; return }
      if (PRECISION_NILABLE_WORDS.has(upper) && arg?.kind === 'number' && isSymbol(peekAt(cur, 2), ')')) { cur.pos += 3; return }
      fail(state, 'sql_syntax_error', 'literal keyword ' + upper + ' does not accept these arguments', token.line)
    }
    return
  }
  if (isWordToken && upper === 'CASE') { parseCase(cur, state, ctx); return }
  if (isWordToken && upper === 'CAST') { parseCast(cur, state, ctx); return }
  if (isWordToken && upper === 'EXISTS') { fail(state, 'subquery_or_derived_table', 'EXISTS subqueries are not resolved by this SQL dialect subset', token.line) }
  if (isWordToken && upper === 'NOT') { cur.pos++; parseUnary(cur, state, ctx); return }
  const next = peekAt(cur, 1)
  if (isSymbol(next, '(')) {
    if (isWordToken && state.profile.dialectFunctions.has(upper)) {
      fail(state, 'dialect_ambiguous_syntax', 'function ' + upper + ' is dialect-specific or has dialect-dependent syntax', token.line)
    }
    if (isWordToken && !state.profile.postgres && state.profile.typeWords.has(upper)) {
      fail(state, 'dialect_ambiguous_syntax', 'type-named function ' + upper + ' is dialect-specific', token.line)
    }
    cur.pos++
    parseFunctionArgs(cur, state, ctx, token.line)
    return
  }
  if (isWordToken && state.profile.typeWords.has(upper)) {
    if (next?.kind === 'string') { cur.pos += 2; return }
    if (!state.profile.postgres) fail(state, 'unsupported_sql', 'type keyword ' + upper + ' is not a column reference in the generic SQL subset', token.line)
  }
  if (isWordToken && state.profile.reservedWords.has(upper)) {
    fail(state, 'unsupported_sql', 'keyword ' + upper + ' is not supported in an expression of this SQL dialect subset', token.line)
  }
  cur.pos++
  const parts: string[] = [sqlIdentifierName(token)]
  while (isSymbol(peek(cur), '.')) {
    const part = peekAt(cur, 1)
    if (part === undefined || !isChainPart(part, state.profile)) fail(state, 'sql_syntax_error', 'expected an identifier after .', token.line)
    parts.push(sqlIdentifierName(part))
    cur.pos += 2
  }
  if (isSymbol(peek(cur), '(')) { parseFunctionArgs(cur, state, ctx, token.line); return }
  if (parts.length === 1) {
    if (state.profile.postgres && ctx.tables.some(table => (table.alias ?? table.table) === parts[0])) {
      fail(state, 'unsupported_sql', 'bare table reference ' + parts[0] + ' (whole-row reference) is not resolved by the PostgreSQL adapter', token.line)
    }
    resolveColumn(state, ctx, null, parts[0]!, 'reads', token.line)
  } else resolveColumn(state, ctx, parts[parts.length - 2]!, parts[parts.length - 1]!, 'reads', token.line)
}

function parseFunctionArgs(cur: Cursor, state: ParseState, ctx: ExprContext, line: number): void {
  if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'expected ( after function name', line)
  cur.pos++
  if (isSymbol(peek(cur), ')')) { cur.pos++; return }
  if (isSymbol(peek(cur), '*') && isSymbol(peekAt(cur, 1), ')')) { cur.pos += 2; return }
  if (isWord(peek(cur), 'DISTINCT') || isWord(peek(cur), 'ALL')) cur.pos++
  while (true) {
    parseExpr(cur, state, ctx)
    if (isSymbol(peek(cur), ',')) { cur.pos++; continue }
    break
  }
  if (!isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'expected ) to close function arguments', line)
  cur.pos++
}

function parseCase(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  const start = peek(cur)!
  cur.pos++
  if (!isWord(peek(cur), 'WHEN')) parseExpr(cur, state, ctx)
  let branches = 0
  while (isWord(peek(cur), 'WHEN')) {
    cur.pos++
    parseExpr(cur, state, ctx)
    if (!isWord(peek(cur), 'THEN')) fail(state, 'sql_syntax_error', 'CASE WHEN requires THEN', start.line)
    cur.pos++
    parseExpr(cur, state, ctx)
    branches++
  }
  if (isWord(peek(cur), 'ELSE')) { cur.pos++; parseExpr(cur, state, ctx) }
  if (branches === 0) fail(state, 'sql_syntax_error', 'CASE requires at least one WHEN branch', start.line)
  if (!isWord(peek(cur), 'END')) fail(state, 'sql_syntax_error', 'CASE without END', start.line)
  cur.pos++
}

function parseCast(cur: Cursor, state: ParseState, ctx: ExprContext): void {
  const start = peek(cur)!
  cur.pos++
  if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'expected ( after CAST', start.line)
  cur.pos++
  parseExpr(cur, state, ctx)
  if (!isWord(peek(cur), 'AS')) fail(state, 'sql_syntax_error', 'CAST requires AS type', start.line)
  cur.pos++
  let depth = 1
  let sawType = false
  while (true) {
    const token = peek(cur)
    if (token === undefined) fail(state, 'sql_syntax_error', 'unclosed CAST expression', start.line)
    if (isSymbol(token, '(')) { depth++; sawType = true; cur.pos++; continue }
    if (isSymbol(token, ')')) {
      depth--
      cur.pos++
      if (depth === 0) break
      continue
    }
    if (token.kind === 'dynamic') { fail(state, 'dynamic_identifier', 'dynamic SQL expression {' + token.value + '} is not guessed as a column', token.line) }
    if (token.kind === 'param') fail(state, 'sql_syntax_error', 'parameters are not valid in a CAST type', token.line)
    if (token.kind === 'quoted') {
      if (!state.profile.quotedIdentifiers) fail(state, 'dialect_ambiguous_syntax', 'quoted identifiers are not in the generic SQL common subset', token.line)
      sawType = true
      cur.pos++
      continue
    }
    if (token.kind === 'word') { sawType = true; cur.pos++; continue }
    if (token.kind === 'number' || isSymbol(token, ',')) { cur.pos++; continue }
    fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' in CAST type', token.line)
  }
  if (!sawType) fail(state, 'sql_syntax_error', 'CAST requires a type name', start.line)
}

interface FromCondition {
  readonly kind: 'on' | 'using'
  readonly tokens: readonly SqlToken[]
  readonly columns: readonly { readonly name: string; readonly line: number }[]
  readonly tables: readonly TableRef[]
  readonly line: number
}

function isDistinctFromKeyword(tokens: readonly SqlToken[], index: number): boolean {
  if (!isWord(tokens[index], 'FROM')) return false
  if (!isWord(tokens[index - 1], 'DISTINCT')) return false
  return isWord(tokens[index - 2], 'IS') || (isWord(tokens[index - 2], 'NOT') && isWord(tokens[index - 3], 'IS'))
}

function isTopLevelJoinStart(tokens: readonly SqlToken[], index: number): boolean {
  const token = tokens[index]
  if (token === undefined) return false
  if (isSymbol(token, ',')) return true
  if (token.kind !== 'word') return false
  if (token.upper === 'JOIN' || token.upper === 'INNER' || token.upper === 'CROSS' || token.upper === 'NATURAL' || token.upper === 'STRAIGHT_JOIN') return true
  if (token.upper === 'LEFT' || token.upper === 'RIGHT' || token.upper === 'FULL') {
    const after = tokens[index + 1]
    if (isWord(after, 'JOIN')) return true
    if (isWord(after, 'OUTER') && isWord(tokens[index + 2], 'JOIN')) return true
  }
  return false
}

function parseTableFactor(cur: Cursor, state: ParseState): TableRef {
  const token = peek(cur)
  if (token === undefined) fail(state, 'sql_syntax_error', 'expected a table name', lineOf(cur))
  if (token.kind === 'dynamic') fail(state, 'dynamic_table_name', 'table name is dynamic: {' + token.value + '}', token.line)
  if (isSymbol(token, '(')) fail(state, 'subquery_or_derived_table', 'derived tables/subqueries are not resolved to physical tables', token.line)
  if (!isNameToken(token, state.profile)) fail(state, 'sql_syntax_error', 'expected a table name, found ' + token.value, token.line)
  const first = sqlIdentifierName(token)
  let table = first
  let qualified = false
  cur.pos++
  while (isSymbol(peek(cur), '.')) {
    const part = peekAt(cur, 1)
    if (part === undefined || !isNameToken(part, state.profile)) fail(state, 'sql_syntax_error', 'expected a table name after .', token.line)
    table = sqlIdentifierName(part)
    qualified = true
    cur.pos += 2
  }
  let alias: string | undefined
  if (isWord(peek(cur), 'AS')) {
    const aliasToken = peekAt(cur, 1)
    if (aliasToken === undefined || !isNameToken(aliasToken, state.profile)) fail(state, 'sql_syntax_error', 'expected a table alias after AS', token.line)
    alias = sqlIdentifierName(aliasToken)
    cur.pos += 2
  } else if (isNameToken(peek(cur), state.profile)) {
    alias = sqlIdentifierName(peek(cur)!)
    cur.pos++
  }
  if (!qualified && state.profile.postgres) {
    const cte = state.cteTables.get(first)
    if (cte !== undefined) {
      if (cte !== null) return { table: cte.table, alias: alias ?? first, fromCte: true, columns: cte.columns }
      return { table: first, alias: alias ?? first, fromCte: true, virtual: true }
    }
  }
  return makeTableRef(table, alias)
}

function parseFromClause(tokens: readonly SqlToken[], state: ParseState): { tables: TableRef[]; conditions: FromCondition[] } {
  const cur: Cursor = { tokens, pos: 0 }
  const tables: TableRef[] = []
  const conditions: FromCondition[] = []
  tables.push(parseTableFactor(cur, state))
  while (!atEnd(cur)) {
    const token = peek(cur)!
    if (isSymbol(token, ',')) {
      cur.pos++
      tables.push(parseTableFactor(cur, state))
      continue
    }
    let joinKind: 'inner' | 'left' | 'right' | 'full' | 'cross'
    let consumed: number
    if (isWord(token, 'JOIN')) { joinKind = 'inner'; consumed = 1 }
    else if (isWord(token, 'INNER')) {
      if (!isWord(peekAt(cur, 1), 'JOIN')) fail(state, 'sql_syntax_error', 'expected JOIN after INNER', token.line)
      joinKind = 'inner'
      consumed = 2
    } else if (isWord(token, 'LEFT') || isWord(token, 'RIGHT') || isWord(token, 'FULL')) {
      const kind = token.upper === 'LEFT' ? 'left' : token.upper === 'RIGHT' ? 'right' : 'full'
      let k = 1
      if (isWord(peekAt(cur, k), 'OUTER')) k++
      if (!isWord(peekAt(cur, k), 'JOIN')) fail(state, 'dialect_ambiguous_syntax', 'join form ' + token.upper + ' without JOIN is not in the generic SQL common subset', token.line)
      joinKind = kind
      consumed = k + 1
    } else if (isWord(token, 'CROSS')) {
      if (!isWord(peekAt(cur, 1), 'JOIN')) fail(state, 'sql_syntax_error', 'expected JOIN after CROSS', token.line)
      joinKind = 'cross'
      consumed = 2
    } else if (isWord(token, 'NATURAL')) {
      fail(state, 'dialect_ambiguous_syntax', 'NATURAL JOIN is not in the generic SQL common subset', token.line)
    } else {
      fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' in FROM clause', token.line)
    }
    cur.pos += consumed
    tables.push(parseTableFactor(cur, state))
    const snapshot = [...tables]
    if (isWord(peek(cur), 'ON')) {
      const onToken = peek(cur)!
      cur.pos++
      const start = cur.pos
      let end = start
      let depth = 0
      while (end < cur.tokens.length) {
        const tok = cur.tokens[end]!
        if (isSymbol(tok, '(')) { depth++; end++; continue }
        if (isSymbol(tok, ')')) { depth--; end++; continue }
        if (depth === 0 && isTopLevelJoinStart(cur.tokens, end)) break
        end++
      }
      if (end === start) fail(state, 'sql_syntax_error', 'ON requires a condition', onToken.line)
      conditions.push({ kind: 'on', tokens: cur.tokens.slice(start, end), columns: [], tables: snapshot, line: onToken.line })
      cur.pos = end
    } else if (isWord(peek(cur), 'USING')) {
      const usingToken = peek(cur)!
      cur.pos++
      if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'USING requires a parenthesized column list', usingToken.line)
      cur.pos++
      const columns: { name: string; line: number }[] = []
      while (true) {
        const col = peek(cur)
        if (col === undefined || !isNameToken(col, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name in USING', col?.line ?? usingToken.line)
        columns.push({ name: sqlIdentifierName(col), line: col.line })
        cur.pos++
        if (isSymbol(peek(cur), ',')) { cur.pos++; continue }
        break
      }
      if (!isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'unclosed USING column list', usingToken.line)
      cur.pos++
      conditions.push({ kind: 'using', tokens: [], columns, tables: snapshot, line: usingToken.line })
    } else if (joinKind !== 'cross') {
      fail(state, 'sql_syntax_error', joinKind.toUpperCase() + ' JOIN requires ON or USING', token.line)
    }
  }
  return { tables, conditions }
}

function resolveFromConditions(conditions: readonly FromCondition[], state: ParseState): void {
  for (const condition of conditions) {
    if (condition.kind === 'on') {
      parseExpressionSlice(condition.tokens, state, { tables: condition.tables }, condition.line)
      continue
    }
    for (const column of condition.columns) {
      const columnName = column.name
      const seenTables = new Set<string>()
      for (const table of condition.tables) {
        if (seenTables.has(table.table)) continue
        seenTables.add(table.table)
        const hasColumn = table.virtual !== true && (table.columns !== undefined ? table.columns.has(columnName) : state.known.get(table.table)?.has(columnName) === true)
        if (hasColumn) {
          state.refs.push({ target: 'column', table: table.table, column: columnName, access: 'reads' })
        } else {
          fail(state, 'ambiguous_column', 'USING column ' + columnName + ' is not provably present in table ' + table.table, column.line)
        }
      }
    }
  }
}

function qualifiedStarQualifier(item: readonly SqlToken[], profile: SqlDialectProfile): string | null {
  if (item.length < 3 || item.length % 2 === 0) return null
  if (!isSymbol(item[item.length - 1], '*')) return null
  if (!isSymbol(item[item.length - 2], '.')) return null
  for (let i = 0; i < item.length - 1; i += 2) {
    const part = item[i]
    if (!isNameToken(part, profile)) return null
    if (i + 1 < item.length - 1 && !isSymbol(item[i + 1], '.')) return null
  }
  return sqlIdentifierName(item[item.length - 3]!)
}

/** Expand `*` for one table: CTE stars expose only the CTE's declared output columns. */
function pushStarColumns(state: ParseState, table: TableRef, line: number): void {
  if (table.virtual === true) {
    fail(state, 'ambiguous_column', 'star expansion over CTE ' + (table.alias ?? table.table) + ' cannot be resolved to physical columns', line)
  }
  const columns = table.columns ?? state.known.get(table.table)
  if (columns === undefined) return
  for (const column of columns) {
    if (state.refs.some(ref => ref.target === 'column' && ref.table === table.table && ref.column === column && ref.access === 'reads')) continue
    state.refs.push({ target: 'column', table: table.table, column, access: 'reads' })
  }
}

/** Expand `qualifier.*` for one table alias or name, limited to a CTE's output columns. */
function pushQualifiedStarColumns(state: ParseState, tables: readonly TableRef[], qualifier: string, line: number): void {
  const found = tables.find(table => table.alias === qualifier || table.table === qualifier)
  if (found === undefined) fail(state, 'unknown_column_qualifier', 'star qualifier ' + qualifier + ' does not match a table in this statement', line)
  if (found.virtual === true) fail(state, 'ambiguous_column', 'star qualifier ' + qualifier + ' names a CTE that does not map to a single physical table', line)
  const columns = found.columns ?? state.known.get(found.table)
  if (columns === undefined) return
  for (const column of columns) {
    if (state.refs.some(ref => ref.target === 'column' && ref.table === found.table && ref.column === column && ref.access === 'reads')) continue
    state.refs.push({ target: 'column', table: found.table, column, access: 'reads' })
  }
}

function parsePostgresLockingClause(tokens: readonly SqlToken[], idx: number, state: ParseState): number {
  const forToken = tokens[idx]!
  let k = idx + 1
  if (isWord(tokens[k], 'NO') && isWord(tokens[k + 1], 'KEY')) k += 2
  if (isWord(tokens[k], 'KEY') && isWord(tokens[k + 1], 'SHARE')) k += 2
  else if (isWord(tokens[k], 'UPDATE') || isWord(tokens[k], 'SHARE')) k++
  else fail(state, 'unsupported_sql', 'FOR locking clause form is not supported by the PostgreSQL adapter', forToken.line)
  if (isWord(tokens[k], 'OF')) {
    k++
    while (true) {
      let names = 0
      while (tokens[k] !== undefined && isNameToken(tokens[k], state.profile)) {
        names++
        k++
        if (isSymbol(tokens[k], '.')) { k++; continue }
        break
      }
      if (names === 0) fail(state, 'sql_syntax_error', 'FOR ... OF requires a table name', forToken.line)
      if (isSymbol(tokens[k], ',')) { k++; continue }
      break
    }
  }
  if (isWord(tokens[k], 'NOWAIT')) k++
  else if (isWord(tokens[k], 'SKIP') && isWord(tokens[k + 1], 'LOCKED')) k += 2
  return k
}

function parseProjectionItem(cur: Cursor, state: ParseState, ctx: ExprContext): string | undefined {
  parseExpr(cur, state, ctx)
  let alias: string | undefined
  if (isWord(peek(cur), 'AS')) {
    const asToken = peek(cur)!
    const aliasToken = peekAt(cur, 1)
    if (aliasToken === undefined || !isNameToken(aliasToken, state.profile)) fail(state, 'sql_syntax_error', 'expected an alias after AS', asToken.line)
    alias = sqlIdentifierName(aliasToken)
    cur.pos += 2
  } else if (!atEnd(cur)) {
    const aliasToken = peek(cur)!
    if (!isNameToken(aliasToken, state.profile)) fail(state, 'sql_syntax_error', 'unexpected token ' + aliasToken.value + ' in SELECT list item', aliasToken.line)
    alias = sqlIdentifierName(aliasToken)
    cur.pos++
  }
  if (!atEnd(cur)) {
    const extra = peek(cur)!
    fail(state, 'sql_syntax_error', 'unexpected token ' + extra.value + ' in SELECT list item', extra.line)
  }
  return alias
}

function parseSelect(tokens: readonly SqlToken[], state: ParseState, fromTablesOut?: TableRef[]): string[] {
  const line = tokens[0]?.line ?? 1
  let p = 1
  let distinctOn: readonly SqlToken[] | null = null
  if (isWord(tokens[p], 'DISTINCT')) {
    p++
    if (state.profile.postgres && isWord(tokens[p], 'ON')) {
      const onToken = tokens[p]!
      p++
      if (!isSymbol(tokens[p], '(')) fail(state, 'sql_syntax_error', 'DISTINCT ON requires a parenthesized expression list', onToken.line)
      let depth = 0
      let closeIdx = -1
      for (let k = p; k < tokens.length; k++) {
        if (isSymbol(tokens[k], '(')) depth++
        else if (isSymbol(tokens[k], ')')) { depth--; if (depth === 0) { closeIdx = k; break } }
      }
      if (closeIdx < 0) fail(state, 'sql_syntax_error', 'unclosed DISTINCT ON expression list', onToken.line)
      distinctOn = tokens.slice(p + 1, closeIdx)
      p = closeIdx + 1
    }
  } else if (isWord(tokens[p], 'ALL')) p++
  const firstClause = findTopLevel(tokens, p, tokens.length, token => token.kind === 'word' && CLAUSE_WORDS.has(token.upper))
  const fromIdx = findTopLevel(tokens, p, tokens.length, (token, index) => isWord(token, 'FROM') && !(state.profile.postgres && isDistinctFromKeyword(tokens, index)))
  const hasFrom = fromIdx >= 0 && (firstClause < 0 || fromIdx < firstClause)
  const listEnd = hasFrom ? fromIdx : firstClause < 0 ? tokens.length : firstClause
  let tables: TableRef[] = []
  let clauseStart: number
  if (hasFrom) {
    const fromEnd = nextClauseIndex(tokens, fromIdx + 1, CLAUSE_WORDS)
    const fromTokens = tokens.slice(fromIdx + 1, fromEnd)
    if (fromTokens.length === 0) fail(state, 'sql_syntax_error', 'FROM requires a table', tokens[fromIdx]!.line)
    const parsedFrom = parseFromClause(fromTokens, state)
    tables = parsedFrom.tables
    const seenTables = new Set<string>()
    for (const table of tables) {
      if (table.virtual === true || table.fromCte === true) continue
      if (seenTables.has(table.table)) continue
      seenTables.add(table.table)
      state.refs.push({ target: 'table', table: table.table, access: 'reads' })
    }
    resolveFromConditions(parsedFrom.conditions, state)
    clauseStart = fromEnd
  } else {
    clauseStart = firstClause < 0 ? tokens.length : firstClause
  }
  const columnCtx: ExprContext = { tables }
  const selectAliases = new Set<string>()
  const parseDistinctOn = (skip: ReadonlySet<string> | undefined): void => {
    if (distinctOn === null) return
    for (const part of splitTopLevelParts(distinctOn)) {
      if (part.length === 0) fail(state, 'sql_syntax_error', 'DISTINCT ON requires a list of expressions', line)
      const first = part[0]
      // PostgreSQL output-alias precedence applies only when the whole item is that bare alias.
      const bareAlias = skip !== undefined && part.length === 1 && first !== undefined && isNameToken(first, state.profile) && skip.has(sqlIdentifierName(first))
      parseExpressionSlice(part, state, bareAlias ? { tables, skip } : columnCtx, line)
    }
  }
  // PostgreSQL resolves output aliases in DISTINCT ON (ORDER BY rules), so the projection is
  // scanned first; generic keeps its original column-only resolution order.
  if (!state.profile.postgres) parseDistinctOn(undefined)
  const itemTokens = tokens.slice(p, listEnd)
  if (itemTokens.length === 0) fail(state, 'sql_syntax_error', 'SELECT requires a projection list', line)
  const expandAll: { table: TableRef; line: number }[] = []
  for (const item of splitTopLevelParts(itemTokens)) {
    if (item.length === 0) fail(state, 'sql_syntax_error', 'empty item in SELECT projection list', itemTokens[0]!.line)
    if (item.length === 1 && isSymbol(item[0], '*')) {
      for (const table of tables) expandAll.push({ table, line: item[0]!.line })
      continue
    }
    const qualifier = qualifiedStarQualifier(item, state.profile)
    if (qualifier !== null) {
      pushQualifiedStarColumns(state, tables, qualifier, item[0]!.line)
      continue
    }
    const cur: Cursor = { tokens: item, pos: 0 }
    const alias = parseProjectionItem(cur, state, { tables })
    if (alias !== undefined) selectAliases.add(alias)
  }
  if (state.profile.postgres) parseDistinctOn(selectAliases)
  for (const entry of expandAll) pushStarColumns(state, entry.table, entry.line)
  const seenClauses = new Set<string>()
  // SELECT aliases are only clearly portable in ORDER BY; WHERE/GROUP BY/HAVING name table columns,
  // except PostgreSQL also accepts output names in DISTINCT ON and GROUP BY. ORDER BY/DISTINCT ON
  // prefer the output alias only when the whole item is one bare identifier (optionally followed
  // by ASC/DESC/NULLS); inside an expression the identifier names an input column, while GROUP BY
  // prefers an input column when one exists and treats a bare name as an output alias only when
  // the input columns are known and none has that name.
  let idx = clauseStart
  while (idx < tokens.length) {
    const token = tokens[idx]!
    if (token.kind !== 'word') fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' after SELECT clauses', token.line)
    const upper = token.upper
    if (upper === 'WHERE') {
      if (seenClauses.has(upper)) fail(state, 'sql_syntax_error', 'duplicate WHERE clause', token.line)
      seenClauses.add(upper)
      const next = nextClauseIndex(tokens, idx + 1, WHERE_STOP_WORDS)
      const slice = tokens.slice(idx + 1, next)
      if (slice.length === 0) fail(state, 'sql_syntax_error', 'WHERE requires a condition', token.line)
      parseExpressionSlice(slice, state, columnCtx, token.line)
      idx = next
      continue
    }
    if (upper === 'GROUP') {
      if (seenClauses.has(upper)) fail(state, 'sql_syntax_error', 'duplicate GROUP BY clause', token.line)
      seenClauses.add(upper)
      if (!isWord(tokens[idx + 1], 'BY')) fail(state, 'sql_syntax_error', 'GROUP requires BY', token.line)
      const next = nextClauseIndex(tokens, idx + 2, GROUP_STOP_WORDS)
      const parts = splitTopLevelParts(tokens.slice(idx + 2, next))
      if (parts.some(part => part.length === 0)) fail(state, 'sql_syntax_error', 'GROUP BY requires a list of expressions', token.line)
      for (const part of parts) {
        const alias = state.profile.postgres && part.length === 1 && isNameToken(part[0], state.profile) ? sqlIdentifierName(part[0]!) : null
        const partCtx: ExprContext = alias !== null && selectAliases.has(alias) ? { tables, aliasFallback: new Set([alias]) } : columnCtx
        parseExpressionSlice(part, state, partCtx, token.line)
      }
      idx = next
      continue
    }
    if (upper === 'HAVING') {
      if (seenClauses.has(upper)) fail(state, 'sql_syntax_error', 'duplicate HAVING clause', token.line)
      seenClauses.add(upper)
      const next = nextClauseIndex(tokens, idx + 1, HAVING_STOP_WORDS)
      const slice = tokens.slice(idx + 1, next)
      if (slice.length === 0) fail(state, 'sql_syntax_error', 'HAVING requires a condition', token.line)
      parseExpressionSlice(slice, state, columnCtx, token.line)
      idx = next
      continue
    }
    if (upper === 'ORDER') {
      if (seenClauses.has(upper)) fail(state, 'sql_syntax_error', 'duplicate ORDER BY clause', token.line)
      seenClauses.add(upper)
      if (!isWord(tokens[idx + 1], 'BY')) fail(state, 'sql_syntax_error', 'ORDER requires BY', token.line)
      const next = nextClauseIndex(tokens, idx + 2, ORDER_STOP_WORDS)
      const parts = splitTopLevelParts(tokens.slice(idx + 2, next))
      if (parts.some(part => part.length === 0)) fail(state, 'sql_syntax_error', 'ORDER BY requires a list of expressions', token.line)
      for (const part of parts) {
        const cur: Cursor = { tokens: part, pos: 0 }
        const head = part[0]
        const suffix = part[1]
        const bareAlias = head !== undefined && isNameToken(head, state.profile) && selectAliases.has(sqlIdentifierName(head))
          && (suffix === undefined || (suffix.kind === 'word' && (suffix.upper === 'ASC' || suffix.upper === 'DESC' || suffix.upper === 'NULLS')))
        parseExpr(cur, state, bareAlias ? { tables, skip: selectAliases } : columnCtx)
        if (isWord(peek(cur), 'ASC') || isWord(peek(cur), 'DESC')) cur.pos++
        if (state.profile.postgres && isWord(peek(cur), 'NULLS')) {
          cur.pos++
          if (!isWord(peek(cur), 'FIRST') && !isWord(peek(cur), 'LAST')) fail(state, 'sql_syntax_error', 'NULLS requires FIRST or LAST', lineOf(cur, token.line))
          cur.pos++
        }
        if (!atEnd(cur)) {
          const extra = peek(cur)!
          if (isWord(extra, 'NULLS')) fail(state, 'dialect_ambiguous_syntax', 'NULLS FIRST/LAST ordering is dialect-specific', extra.line)
          fail(state, 'sql_syntax_error', 'unexpected token ' + extra.value + ' in ORDER BY', extra.line)
        }
      }
      idx = next
      continue
    }
    if (upper === 'LIMIT') {
      if (seenClauses.has(upper)) fail(state, 'sql_syntax_error', 'duplicate LIMIT clause', token.line)
      seenClauses.add(upper)
      const next = nextClauseIndex(tokens, idx + 1, LIMIT_STOP_WORDS)
      const slice = tokens.slice(idx + 1, next)
      const comma = slice.find(part => isSymbol(part, ','))
      if (comma !== undefined) fail(state, 'dialect_ambiguous_syntax', 'LIMIT offset, count is MySQL-specific', comma.line)
      const value = slice[0]
      const limitAll = state.profile.postgres && slice.length === 1 && isWord(value, 'ALL')
      if (!limitAll && (slice.length !== 1 || value === undefined || (value.kind !== 'number' && value.kind !== 'param'))) {
        fail(state, 'sql_syntax_error', 'LIMIT requires a single numeric literal or parameter in the generic subset', token.line)
      }
      idx = next
      continue
    }
    if (upper === 'OFFSET') {
      if (seenClauses.has(upper)) fail(state, 'sql_syntax_error', 'duplicate OFFSET clause', token.line)
      seenClauses.add(upper)
      const next = nextClauseIndex(tokens, idx + 1, OFFSET_STOP_WORDS)
      const slice = tokens.slice(idx + 1, next)
      const value = slice[0]
      const second = slice[1]
      const firstOk = value !== undefined && (value.kind === 'number' || value.kind === 'param')
      const secondOk = slice.length === 1 || (slice.length === 2 && second !== undefined && second.kind === 'word' && (second.upper === 'ROW' || second.upper === 'ROWS'))
      if (!firstOk || !secondOk) fail(state, 'sql_syntax_error', 'OFFSET requires a numeric literal or parameter', token.line)
      idx = next
      continue
    }
    if (upper === 'FETCH') {
      if (!state.profile.postgres) fail(state, 'dialect_ambiguous_syntax', 'FETCH clause is dialect-specific', token.line)
      let k = idx + 1
      if (!isWord(tokens[k], 'FIRST') && !isWord(tokens[k], 'NEXT')) fail(state, 'sql_syntax_error', 'FETCH requires FIRST or NEXT', token.line)
      k++
      if (tokens[k] !== undefined && (tokens[k]!.kind === 'number' || tokens[k]!.kind === 'param')) k++
      if (!isWord(tokens[k], 'ROW') && !isWord(tokens[k], 'ROWS')) fail(state, 'sql_syntax_error', 'FETCH requires ROW or ROWS', token.line)
      k++
      if (isWord(tokens[k], 'ONLY')) k++
      else if (isWord(tokens[k], 'WITH') && isWord(tokens[k + 1], 'TIES')) k += 2
      else fail(state, 'sql_syntax_error', 'FETCH requires ONLY', token.line)
      idx = k
      continue
    }
    if (upper === 'FOR') {
      if (state.profile.postgres) { idx = parsePostgresLockingClause(tokens, idx, state); continue }
      fail(state, 'dialect_ambiguous_syntax', 'FOR UPDATE/SHARE locking clauses are dialect-specific', token.line)
    }
    if (upper === 'LOCK') fail(state, 'dialect_ambiguous_syntax', 'LOCK clauses are MySQL-specific', token.line)
    if (upper === 'INTO') fail(state, 'dialect_ambiguous_syntax', 'SELECT ... INTO is dialect-specific', token.line)
    if (upper === 'UNION' || upper === 'INTERSECT' || upper === 'EXCEPT') fail(state, 'unsupported_sql', 'set operations are not supported by this SQL dialect subset', token.line)
    if (upper === 'WINDOW') fail(state, 'unsupported_sql', 'WINDOW clauses are not supported by this SQL dialect subset', token.line)
    if (upper === 'RETURNING') fail(state, 'dialect_ambiguous_syntax', 'RETURNING is dialect-specific', token.line)
    fail(state, 'sql_syntax_error', 'unexpected keyword ' + upper + ' after SELECT clauses', token.line)
  }
  fromTablesOut?.push(...tables)
  return [...new Set(tables.filter(table => table.virtual !== true).map(table => table.table))]
}

function parseDmlTarget(tokens: readonly SqlToken[], start: number, state: ParseState, clause: string): { table: string; alias: string | undefined; next: number } {
  const token = tokens[start]
  if (token === undefined || !isNameToken(token, state.profile)) fail(state, 'sql_syntax_error', clause + ' requires a table name', token?.line ?? tokens[0]?.line ?? 1)
  let table = sqlIdentifierName(token)
  let p = start + 1
  while (isSymbol(tokens[p], '.')) {
    const part = tokens[p + 1]
    if (part === undefined || !isNameToken(part, state.profile)) fail(state, 'sql_syntax_error', 'expected a table name after .', tokens[p]!.line)
    table = sqlIdentifierName(part)
    p += 2
  }
  let alias: string | undefined
  if (isWord(tokens[p], 'AS')) {
    const aliasToken = tokens[p + 1]
    if (aliasToken === undefined || !isNameToken(aliasToken, state.profile)) fail(state, 'sql_syntax_error', 'expected a table alias after AS', tokens[p]!.line)
    alias = sqlIdentifierName(aliasToken)
    p += 2
  } else if (isNameToken(tokens[p], state.profile)) {
    alias = sqlIdentifierName(tokens[p]!)
    p++
  }
  return { table, alias, next: p }
}

function parseInsert(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  let p = 1
  if (!isWord(tokens[p], 'INTO')) fail(state, 'sql_syntax_error', 'INSERT requires INTO in the generic subset', tokens[p]?.line ?? line)
  const targets = parseDmlTarget(tokens, 2, state, 'INSERT')
  if (targets.alias !== undefined) fail(state, 'dialect_ambiguous_syntax', 'INSERT table aliases are dialect-specific', tokens[2]!.line)
  const table = targets.table
  const tableRef: TableRef = { table }
  state.refs.push({ target: 'table', table, access: 'writes' })
  p = targets.next
  let hasColumnList = false
  if (isSymbol(tokens[p], '(')) {
    const afterOpen = tokens[p + 1]
    if (isWord(afterOpen, 'SELECT') || isWord(afterOpen, 'WITH')) fail(state, 'unsupported_sql', 'parenthesized INSERT ... SELECT is not supported by the generic subset', tokens[p]!.line)
    hasColumnList = true
    p++
    while (true) {
      const col = tokens[p]
      if (col === undefined || !isNameToken(col, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name in INSERT column list', col?.line ?? line)
      resolveColumn(state, { tables: [tableRef] }, null, sqlIdentifierName(col), 'writes', col.line)
      p++
      if (isSymbol(tokens[p], ',')) { p++; continue }
      break
    }
    if (!isSymbol(tokens[p], ')')) fail(state, 'sql_syntax_error', 'unclosed INSERT column list', tokens[p]?.line ?? line)
    p++
  }
  if (isWord(tokens[p], 'VALUES')) {
    p++
    const cur: Cursor = { tokens: tokens.slice(p), pos: 0 }
    const ctx: ExprContext = { tables: [tableRef] }
    if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'VALUES requires parenthesized row tuples', peek(cur)?.line ?? line)
    while (true) {
      if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'expected a VALUES row tuple', lineOf(cur, line))
      cur.pos++
      if (isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'empty VALUES tuple', lineOf(cur, line))
      parseExpr(cur, state, ctx)
      while (isSymbol(peek(cur), ',')) { cur.pos++; parseExpr(cur, state, ctx) }
      if (!isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'unclosed VALUES tuple', lineOf(cur, line))
      cur.pos++
      if (isSymbol(peek(cur), ',')) { cur.pos++; continue }
      break
    }
    if (!atEnd(cur)) {
      const extra = peek(cur)!
      fail(state, 'sql_syntax_error', 'unexpected token ' + extra.value + ' after VALUES', extra.line)
    }
    if (!hasColumnList) {
      for (const column of state.known.get(table) ?? []) state.refs.push({ target: 'column', table, column, access: 'writes' })
    }
    return [table]
  }
  if (isWord(tokens[p], 'SELECT')) {
    const sub = parseGenericTokens(tokens.slice(p), state.known)
    if (sub.issues.length > 0) {
      state.issues.push(...sub.issues)
      throw new ParseAbort()
    }
    if (sub.kind !== 'dml') {
      state.issues.push({ kind: 'unsupported_sql', detail: 'INSERT ... SELECT source must be a SELECT statement in the generic subset', line: tokens[p]!.line })
      throw new ParseAbort()
    }
    state.refs.push(...sub.refs)
    const tables = [table]
    for (const sourceTable of sub.tables) if (!tables.includes(sourceTable)) tables.push(sourceTable)
    return tables
  }
  const at = tokens[p]
  if (isWord(at, 'DEFAULT')) fail(state, 'unsupported_sql', 'INSERT ... DEFAULT VALUES is not supported by the generic subset', at?.line ?? line)
  if (isWord(at, 'SET')) fail(state, 'dialect_ambiguous_syntax', 'INSERT ... SET is MySQL-specific', at?.line ?? line)
  if (isWord(at, 'VALUE')) fail(state, 'dialect_ambiguous_syntax', 'VALUE is a MySQL synonym for VALUES', at?.line ?? line)
  fail(state, 'sql_syntax_error', 'INSERT requires VALUES or SELECT', at?.line ?? line)
}

function parseUpdate(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  const target = parseDmlTarget(tokens, 1, state, 'UPDATE')
  const tableRef = makeTableRef(target.table, target.alias)
  let p = target.next
  if (!isWord(tokens[p], 'SET')) {
    const at = tokens[p]
    if (at !== undefined && (isWord(at, 'JOIN') || isWord(at, 'INNER') || isWord(at, 'LEFT') || isWord(at, 'RIGHT') || isWord(at, 'FULL') || isWord(at, 'CROSS') || isWord(at, 'FROM') || isSymbol(at, ','))) {
      fail(state, 'dialect_ambiguous_syntax', 'multi-table UPDATE is not in the generic SQL common subset', at.line)
    }
    fail(state, 'sql_syntax_error', 'UPDATE requires SET', at?.line ?? line)
  }
  p++
  state.refs.push({ target: 'table', table: target.table, access: 'writes' })
  const clauseIndex = findTopLevel(tokens, p, tokens.length, token => token.kind === 'word' && UPDATE_STOP_WORDS.has(token.upper))
  const assignmentsEnd = clauseIndex < 0 ? tokens.length : clauseIndex
  for (const part of splitTopLevelParts(tokens.slice(p, assignmentsEnd))) {
    if (part.length === 0) fail(state, 'sql_syntax_error', 'empty UPDATE assignment', line)
    const eq = findTopLevel(part, 0, part.length, token => isSymbol(token, '='))
    if (eq <= 0) fail(state, 'sql_syntax_error', 'malformed UPDATE assignment', part[0]!.line)
    const lhs = part.slice(0, eq)
    if (lhs.length === 0 || lhs.length % 2 === 0) fail(state, 'sql_syntax_error', 'UPDATE assignment target must be a column', part[0]!.line)
    const names: SqlToken[] = []
    for (let i = 0; i < lhs.length; i++) {
      const tok = lhs[i]!
      if (i % 2 === 0) {
        if (!isNameToken(tok, state.profile)) fail(state, 'sql_syntax_error', 'UPDATE assignment target must be a column', tok.line)
        names.push(tok)
      } else if (!isSymbol(tok, '.')) {
        fail(state, 'sql_syntax_error', 'UPDATE assignment target must be a column', tok.line)
      }
    }
    const col = names[names.length - 1]!
    const qualifier = names.length >= 2 ? sqlIdentifierName(names[names.length - 2]!) : null
    resolveColumn(state, { tables: [tableRef] }, qualifier, sqlIdentifierName(col), 'writes', col.line)
    const rhs = part.slice(eq + 1)
    if (rhs.length === 0) fail(state, 'sql_syntax_error', 'UPDATE assignment requires a value', col.line)
    parseExpressionSlice(rhs, state, { tables: [tableRef] }, col.line)
  }
  let idx = assignmentsEnd
  while (idx < tokens.length) {
    const token = tokens[idx]!
    if (isWord(token, 'WHERE')) {
      const next = nextClauseIndex(tokens, idx + 1, UPDATE_WHERE_STOP_WORDS)
      const slice = tokens.slice(idx + 1, next)
      if (slice.length === 0) fail(state, 'sql_syntax_error', 'WHERE requires a condition', token.line)
      parseExpressionSlice(slice, state, { tables: [tableRef] }, token.line)
      idx = next
      continue
    }
    if (isWord(token, 'ORDER') || isWord(token, 'LIMIT')) fail(state, 'dialect_ambiguous_syntax', 'UPDATE ... ' + token.upper + ' is MySQL-specific', token.line)
    if (isWord(token, 'FROM') || isWord(token, 'JOIN')) fail(state, 'dialect_ambiguous_syntax', 'UPDATE ... ' + token.upper + ' is not in the generic SQL common subset', token.line)
    if (isWord(token, 'RETURNING')) fail(state, 'dialect_ambiguous_syntax', 'RETURNING is dialect-specific', token.line)
    fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' after UPDATE', token.line)
  }
  return [target.table]
}

function parseDelete(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  if (!isWord(tokens[1], 'FROM')) {
    const at = tokens[1]
    if (at !== undefined && isNameToken(at, state.profile)) fail(state, 'dialect_ambiguous_syntax', 'multi-table DELETE is not in the generic SQL common subset', at.line)
    fail(state, 'sql_syntax_error', 'DELETE requires FROM', at?.line ?? line)
  }
  const target = parseDmlTarget(tokens, 2, state, 'DELETE')
  const tableRef = makeTableRef(target.table, target.alias)
  state.refs.push({ target: 'table', table: target.table, access: 'writes' })
  state.refs.push({ target: 'table', table: target.table, access: 'reads' })
  const idx = target.next
  if (idx < tokens.length) {
    const token = tokens[idx]!
    if (isWord(token, 'WHERE')) {
      const slice = tokens.slice(idx + 1)
      if (slice.length === 0) fail(state, 'sql_syntax_error', 'WHERE requires a condition', token.line)
      parseExpressionSlice(slice, state, { tables: [tableRef] }, token.line)
      return [target.table]
    }
    if (isWord(token, 'USING') || isWord(token, 'JOIN') || isWord(token, 'ORDER') || isWord(token, 'LIMIT')) {
      fail(state, 'dialect_ambiguous_syntax', 'DELETE ... ' + token.upper + ' is not in the generic SQL common subset', token.line)
    }
    if (isWord(token, 'RETURNING')) fail(state, 'dialect_ambiguous_syntax', 'RETURNING is dialect-specific', token.line)
    fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' after DELETE', token.line)
  }
  return [target.table]
}

function parseTruncate(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  let p = 1
  if (isWord(tokens[p], 'TABLE')) p++
  const token = tokens[p]
  if (token === undefined || !isNameToken(token, state.profile)) fail(state, 'sql_syntax_error', 'TRUNCATE requires a table name', token?.line ?? line)
  let table = token.value.toLowerCase()
  p++
  while (isSymbol(tokens[p], '.')) {
    const part = tokens[p + 1]
    if (part === undefined || !isNameToken(part, state.profile)) fail(state, 'sql_syntax_error', 'expected a table name after .', tokens[p]!.line)
    table = part.value.toLowerCase()
    p += 2
  }
  if (p < tokens.length) {
    const extra = tokens[p]!
    if (extra.kind === 'word' && (state.profile.dialectAmbiguousWords.has(extra.upper) || ['RESTART', 'CONTINUE', 'IDENTITY', 'CASCADE', 'RESTRICT'].includes(extra.upper))) {
      fail(state, 'dialect_ambiguous_syntax', 'TRUNCATE option ' + extra.upper + ' is dialect-specific', extra.line)
    }
    fail(state, 'sql_syntax_error', 'TRUNCATE accepts a single table in the generic subset', extra.line)
  }
  state.refs.push({ target: 'table', table, access: 'writes' })
  return [table]
}

function validateDdlTokens(tokens: readonly SqlToken[], state: ParseState): void {
  for (const token of tokens) {
    if (token.kind === 'dynamic') fail(state, 'dynamic_identifier', 'dynamic SQL expression {' + token.value + '} is not guessed as a column', token.line)
    if (token.kind === 'param') fail(state, 'sql_syntax_error', 'parameters are not valid in DDL definitions', token.line)
    if (token.kind === 'quoted' && !state.profile.quotedIdentifiers) fail(state, 'dialect_ambiguous_syntax', 'quoted identifiers are not in the generic SQL common subset', token.line)
  }
}

function validateDdlTail(tail: readonly SqlToken[], state: ParseState, context: 'CREATE' | 'ADD' | 'TYPE'): void {
  validateDdlTokens(tail, state)
  // PostgreSQL column definitions (types, defaults, GENERATED ... AS IDENTITY, CHECK, REFERENCES,
  // collations, ...) never contribute columns or references here; the parser only needs the column
  // names and table constraints, so the tail is accepted as opaque DDL syntax.
  if (state.profile.postgres) return
  for (let i = 0; i < tail.length; i++) {
    const token = tail[i]!
    if (token.kind !== 'word') continue
    const upper = token.upper
    if (state.profile.dialectAmbiguousWords.has(upper)) fail(state, 'dialect_ambiguous_syntax', 'keyword ' + upper + ' is dialect-specific', token.line)
    if (upper === 'USING') fail(state, 'dialect_ambiguous_syntax', 'USING cast expressions are not in the generic SQL common subset', token.line)
    if (upper === 'IF') fail(state, 'dialect_ambiguous_syntax', 'IF [NOT] EXISTS in a column action is dialect-specific', token.line)
    if (upper === 'COMMENT') fail(state, 'dialect_ambiguous_syntax', 'inline COMMENT is MySQL-specific', token.line)
    if (upper === 'GENERATED') fail(state, 'dialect_ambiguous_syntax', 'GENERATED column syntax is dialect-specific', token.line)
    if ((upper === 'FIRST' || upper === 'AFTER') && context === 'ADD') fail(state, 'dialect_ambiguous_syntax', 'column positioning (' + upper + ') is MySQL-specific', token.line)
    if (upper === 'ON' && isWord(tail[i + 1], 'UPDATE')) {
      const after = tail[i + 2]
      if (after === undefined || !(isWord(after, 'CASCADE') || isWord(after, 'RESTRICT') || isWord(after, 'SET') || isWord(after, 'NO'))) {
        fail(state, 'dialect_ambiguous_syntax', 'ON UPDATE column clauses are MySQL-specific', token.line)
      }
    }
    if (upper === 'CHARACTER' && isWord(tail[i + 1], 'SET')) fail(state, 'dialect_ambiguous_syntax', 'CHARACTER SET is MySQL-specific', token.line)
    if (i === 0 && (upper === 'ENUM' || upper === 'SET') && isSymbol(tail[i + 1], '(')) fail(state, 'dialect_ambiguous_syntax', upper + ' column type is MySQL-specific', token.line)
  }
}

function parseCreateTable(tokens: readonly SqlToken[], state: ParseState): ParsedSql {
  const line = tokens[0]?.line ?? 1
  let p = 1
  if (state.profile.postgres) {
    while (isWord(tokens[p], 'TEMPORARY') || isWord(tokens[p], 'TEMP') || isWord(tokens[p], 'UNLOGGED')) p++
  } else if (isWord(tokens[p], 'TEMPORARY')) p++
  p++
  if (isWord(tokens[p], 'IF')) {
    if (!isWord(tokens[p + 1], 'NOT') || !isWord(tokens[p + 2], 'EXISTS')) fail(state, 'sql_syntax_error', 'expected IF NOT EXISTS after CREATE TABLE', tokens[p]!.line)
    p += 3
  }
  const nameToken = tokens[p]
  if (nameToken === undefined || !isNameToken(nameToken, state.profile)) fail(state, 'sql_syntax_error', 'missing table name after CREATE TABLE', nameToken?.line ?? line)
  let table = sqlIdentifierName(nameToken)
  p++
  while (isSymbol(tokens[p], '.')) {
    const part = tokens[p + 1]
    if (part === undefined || !isNameToken(part, state.profile)) fail(state, 'sql_syntax_error', 'expected a table name after .', tokens[p]!.line)
    table = sqlIdentifierName(part)
    p += 2
  }
  const open = tokens[p]
  if (!isSymbol(open, '(')) {
    if (open !== undefined && open.kind === 'word' && (open.upper === 'AS' || open.upper === 'LIKE' || open.upper === 'SELECT')) {
      fail(state, 'unsupported_sql', 'CREATE TABLE ... ' + open.upper + ' is not analysed by the generic subset', open.line)
    }
    fail(state, 'sql_syntax_error', 'CREATE TABLE requires a column list', open?.line ?? line)
  }
  let depth = 0
  let close = -1
  for (let i = p; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (isSymbol(tok, '(')) depth++
    else if (isSymbol(tok, ')')) {
      depth--
      if (depth === 0) { close = i; break }
    }
  }
  if (close < 0) fail(state, 'sql_syntax_error', 'unclosed CREATE TABLE column list', line)
  if (close < tokens.length - 1) {
    const rest = tokens[close + 1]!
    fail(state, 'dialect_ambiguous_syntax', 'CREATE TABLE options or queries after the column list (' + rest.value + ') are dialect-specific or unsupported', rest.line)
  }
  const inner = tokens.slice(p + 1, close)
  if (inner.length === 0) fail(state, 'sql_syntax_error', 'CREATE TABLE has no column definitions', line)
  const actions: SqlDdlAction[] = []
  for (const part of splitTopLevelParts(inner)) {
    if (part.length === 0) fail(state, 'sql_syntax_error', 'empty column definition in CREATE TABLE', line)
    validateDdlTokens(part, state)
    const first = part[0]!
    if (first.kind === 'word' && TABLE_CONSTRAINT_STARTS.has(first.upper)) continue
    if (state.profile.postgres && first.kind === 'word' && (first.upper === 'EXCLUDE' || first.upper === 'LIKE')) continue
    if (!isNameToken(first, state.profile)) fail(state, 'sql_syntax_error', 'unrecognized column definition', first.line)
    validateDdlTail(part.slice(1), state, 'CREATE')
    actions.push({ kind: 'add', column: sqlIdentifierName(first) })
  }
  if (actions.length === 0) fail(state, 'sql_syntax_error', 'CREATE TABLE has no column definitions', line)
  return { kind: 'ddl', type: 'CREATE_TABLE', ddl: { table, actions }, tables: [table], refs: [], issues: [] }
}

function parseCreate(tokens: readonly SqlToken[], state: ParseState): ParsedSql {
  const first = tokens[0]!
  if (isWord(tokens[1], 'TABLE') || (isWord(tokens[1], 'TEMPORARY') && isWord(tokens[2], 'TABLE'))) return parseCreateTable(tokens, state)
  if (state.profile.postgres && (isWord(tokens[1], 'TEMP') || isWord(tokens[1], 'UNLOGGED')) && isWord(tokens[2], 'TABLE')) return parseCreateTable(tokens, state)
  if (isWord(tokens[1], 'TEMP')) fail(state, 'dialect_ambiguous_syntax', 'CREATE TEMP TABLE is dialect-specific', tokens[1]!.line)
  return unsupportedStatement(state, first, state.profile.postgres ? 'CREATE statement is not supported by the PostgreSQL adapter' : 'CREATE statement is not supported by the generic SQL subset')
}

function parsePostgresAlterAction(part: readonly SqlToken[], state: ParseState): SqlDdlAction | null {
  const first = part[0]!
  if (first.kind !== 'word') fail(state, 'sql_syntax_error', 'ALTER TABLE action must start with a keyword', first.line)
  const keyword = first.upper
  if (keyword === 'ADD') {
    let j = 1
    if (isWord(part[j], 'COLUMN')) j++
    let next = part[j]
    if (next === undefined) fail(state, 'sql_syntax_error', 'ADD requires a column name or constraint', first.line)
    if (isWord(next, 'IF')) {
      if (!isWord(part[j + 1], 'NOT') || !isWord(part[j + 2], 'EXISTS')) fail(state, 'sql_syntax_error', 'expected IF NOT EXISTS after ADD COLUMN', next.line)
      j += 3
      next = part[j]
      if (next === undefined) fail(state, 'sql_syntax_error', 'ADD COLUMN IF NOT EXISTS requires a column name', first.line)
    }
    if (next.kind === 'word' && (ALTER_ADD_SKIP.has(next.upper) || next.upper === 'EXCLUDE')) return null
    if (isSymbol(next, '(')) fail(state, 'unsupported_sql', 'ALTER TABLE ADD (...) with multiple columns is not supported by the PostgreSQL adapter', next.line)
    if (!isNameToken(next, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name after ADD [COLUMN]', next.line)
    validateDdlTail(part.slice(j + 1), state, 'ADD')
    return { kind: 'add', column: sqlIdentifierName(next) }
  }
  if (keyword === 'DROP') {
    let j = 1
    if (isWord(part[j], 'COLUMN')) j++
    let next = part[j]
    if (next === undefined) fail(state, 'sql_syntax_error', 'DROP requires a column name or constraint', first.line)
    if (next.kind === 'word' && ALTER_DROP_SKIP.has(next.upper)) return null
    if (isWord(next, 'IF')) {
      if (!isWord(part[j + 1], 'EXISTS')) fail(state, 'sql_syntax_error', 'expected IF EXISTS after DROP COLUMN', next.line)
      j += 2
      next = part[j]
      if (next === undefined) fail(state, 'sql_syntax_error', 'DROP COLUMN IF EXISTS requires a column name', first.line)
    }
    if (!isNameToken(next, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name after DROP [COLUMN]', next.line)
    let k = j + 1
    if (isWord(part[k], 'CASCADE') || isWord(part[k], 'RESTRICT')) k++
    if (k < part.length) fail(state, 'sql_syntax_error', 'unexpected token ' + part[k]!.value + ' after DROP COLUMN', part[k]!.line)
    return { kind: 'drop', column: sqlIdentifierName(next) }
  }
  if (keyword === 'RENAME') {
    let j = 1
    if (isWord(part[j], 'COLUMN')) j++
    if (isWord(part[1], 'TO') || isWord(part[1], 'CONSTRAINT')) fail(state, 'unsupported_sql', 'ALTER TABLE RENAME ' + (part[1]?.upper ?? '') + ' is not supported by the PostgreSQL adapter', first.line)
    const oldToken = part[j]
    const toToken = part[j + 1]
    const newToken = part[j + 2]
    if (oldToken === undefined || !isNameToken(oldToken, state.profile) || !isWord(toToken, 'TO') || newToken === undefined || !isNameToken(newToken, state.profile)) {
      fail(state, 'sql_syntax_error', 'RENAME COLUMN requires old_name TO new_name', first.line)
    }
    if (part.length > j + 3) fail(state, 'sql_syntax_error', 'unexpected trailing tokens after RENAME COLUMN', part[j + 3]!.line)
    return { kind: 'change', column: sqlIdentifierName(oldToken), newColumn: sqlIdentifierName(newToken) }
  }
  if (keyword === 'ALTER') {
    let j = 1
    if (isWord(part[j], 'COLUMN')) j++
    const next = part[j]
    if (next === undefined) fail(state, 'sql_syntax_error', 'ALTER requires a column or constraint name', first.line)
    if (isWord(next, 'CONSTRAINT') || isWord(next, 'INDEX')) return null
    if (!isNameToken(next, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name after ALTER [COLUMN]', next.line)
    const k = j + 1
    if (isWord(part[k], 'SET') && isWord(part[k + 1], 'DATA') && isWord(part[k + 2], 'TYPE')) {
      if (part[k + 3] === undefined) fail(state, 'sql_syntax_error', 'ALTER COLUMN SET DATA TYPE requires a type', first.line)
      return { kind: 'modify', column: sqlIdentifierName(next) }
    }
    if (isWord(part[k], 'TYPE') || isWord(part[k], 'SET') || isWord(part[k], 'DROP') || isWord(part[k], 'RESET') || isWord(part[k], 'ADD')) {
      if (isWord(part[k], 'TYPE')) {
        if (part[k + 1] === undefined) fail(state, 'sql_syntax_error', 'ALTER COLUMN TYPE requires a type', first.line)
        return { kind: 'modify', column: sqlIdentifierName(next) }
      }
      // SET/DROP DEFAULT, SET/DROP NOT NULL, SET STATISTICS/STORAGE, identity maintenance and
      // RESET options change column attributes, never the set of columns or their type.
      if (isWord(part[k], 'SET') && isWord(part[k + 1], 'DEFAULT')) {
        if (part[k + 2] === undefined) fail(state, 'sql_syntax_error', 'ALTER COLUMN SET DEFAULT requires an expression', first.line)
        return null
      }
      if (isWord(part[k], 'SET') && (isWord(part[k + 1], 'NOT') || isWord(part[k + 1], 'STATISTICS') || isWord(part[k + 1], 'STORAGE'))) return null
      if (isWord(part[k], 'DROP') && (isWord(part[k + 1], 'DEFAULT') || isWord(part[k + 1], 'NOT') || isWord(part[k + 1], 'EXPRESSION') || isWord(part[k + 1], 'IDENTITY'))) return null
      if (isWord(part[k], 'ADD') && isWord(part[k + 1], 'GENERATED')) return null
      if (isWord(part[k], 'RESET')) return null
    }
    fail(state, 'unsupported_sql', 'ALTER COLUMN action is not supported by the PostgreSQL adapter', part[k]?.line ?? next.line)
  }
  fail(state, 'unsupported_sql', 'ALTER TABLE action ' + keyword + ' is not supported by the PostgreSQL adapter', first.line)
}

function parseAlterAction(part: readonly SqlToken[], state: ParseState): SqlDdlAction | null {
  if (state.profile.postgres) return parsePostgresAlterAction(part, state)
  const first = part[0]!
  if (first.kind !== 'word') fail(state, 'sql_syntax_error', 'ALTER TABLE action must start with a keyword', first.line)
  const keyword = first.upper
  if (keyword === 'ADD') {
    let j = 1
    if (isWord(part[j], 'COLUMN')) j++
    const next = part[j]
    if (next === undefined) fail(state, 'sql_syntax_error', 'ADD requires a column name or constraint', first.line)
    if (next.kind === 'word' && ALTER_ADD_SKIP.has(next.upper)) return null
    if (isSymbol(next, '(')) fail(state, 'dialect_ambiguous_syntax', 'ALTER TABLE ADD (...), a multiple-column list, is MySQL-specific', next.line)
    if (isWord(next, 'IF')) fail(state, 'dialect_ambiguous_syntax', 'ADD COLUMN IF NOT EXISTS is dialect-specific', next.line)
    if (!isNameToken(next, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name after ADD [COLUMN]', next.line)
    validateDdlTail(part.slice(j + 1), state, 'ADD')
    return { kind: 'add', column: next.value.toLowerCase() }
  }
  if (keyword === 'DROP') {
    let j = 1
    if (isWord(part[j], 'COLUMN')) j++
    const next = part[j]
    if (next === undefined) fail(state, 'sql_syntax_error', 'DROP requires a column name or constraint', first.line)
    if (next.kind === 'word' && ALTER_DROP_SKIP.has(next.upper)) return null
    if (isWord(next, 'IF')) fail(state, 'dialect_ambiguous_syntax', 'DROP COLUMN IF EXISTS is dialect-specific', next.line)
    if (!isNameToken(next, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name after DROP [COLUMN]', next.line)
    const rest = part.slice(j + 1)
    if (rest.length > 0) {
      const extra = rest[0]!
      if (extra.kind === 'word' && (extra.upper === 'CASCADE' || extra.upper === 'RESTRICT')) {
        fail(state, 'dialect_ambiguous_syntax', 'DROP COLUMN ' + extra.upper + ' is dialect-specific', extra.line)
      }
      fail(state, 'sql_syntax_error', 'unexpected token ' + extra.value + ' after DROP COLUMN', extra.line)
    }
    return { kind: 'drop', column: next.value.toLowerCase() }
  }
  if (keyword === 'RENAME') {
    if (isWord(part[1], 'COLUMN')) {
      const oldToken = part[2]
      const toToken = part[3]
      const newToken = part[4]
      if (oldToken === undefined || !isNameToken(oldToken, state.profile) || !isWord(toToken, 'TO') || newToken === undefined || !isNameToken(newToken, state.profile)) fail(state, 'sql_syntax_error', 'RENAME COLUMN requires old_name TO new_name', first.line)
      if (part.length > 5) fail(state, 'sql_syntax_error', 'unexpected trailing tokens after RENAME COLUMN', part[5]!.line)
      return { kind: 'change', column: oldToken.value.toLowerCase(), newColumn: newToken.value.toLowerCase() }
    }
    if (isWord(part[1], 'TO') || isWord(part[1], 'AS')) fail(state, 'dialect_ambiguous_syntax', 'ALTER TABLE RENAME TO (table rename) is not in the generic SQL common subset', first.line)
    fail(state, 'dialect_ambiguous_syntax', 'ALTER TABLE RENAME ' + (part[1]?.upper ?? '') + ' is dialect-specific', first.line)
  }
  if (keyword === 'ALTER') {
    let j = 1
    if (isWord(part[j], 'COLUMN')) j++
    const next = part[j]
    if (next === undefined) fail(state, 'sql_syntax_error', 'ALTER requires a column name', first.line)
    if (isWord(next, 'INDEX') || isWord(next, 'CONSTRAINT')) return null
    if (!isNameToken(next, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name after ALTER [COLUMN]', next.line)
    let k = j + 1
    let isType = false
    if (isWord(part[k], 'TYPE')) { isType = true; k++ }
    else if (isWord(part[k], 'SET') && isWord(part[k + 1], 'DATA') && isWord(part[k + 2], 'TYPE')) { isType = true; k += 3 }
    if (!isType) {
      const at = part[k]
      if (at !== undefined && (isWord(at, 'SET') || isWord(at, 'DROP') || isWord(at, 'RESET') || isWord(at, 'ADD'))) {
        fail(state, 'unsupported_sql', 'ALTER COLUMN ' + at.upper + ' is not a type change supported by the generic subset', at.line)
      }
      fail(state, 'sql_syntax_error', 'ALTER COLUMN supports only TYPE changes in the generic subset', at?.line ?? next.line)
    }
    const tail = part.slice(k)
    if (tail.length === 0) fail(state, 'sql_syntax_error', 'ALTER COLUMN TYPE requires a type', first.line)
    validateDdlTail(tail, state, 'TYPE')
    return { kind: 'modify', column: next.value.toLowerCase() }
  }
  if (keyword === 'MODIFY' || keyword === 'CHANGE') fail(state, 'dialect_ambiguous_syntax', 'ALTER TABLE ' + keyword + ' is MySQL-specific', first.line)
  fail(state, 'unsupported_sql', 'ALTER TABLE action ' + keyword + ' is not in the generic subset', first.line)
}

function parseAlterTable(tokens: readonly SqlToken[], state: ParseState): ParsedSql {
  const line = tokens[0]?.line ?? 1
  let p = 2
  const nameToken = tokens[p]
  if (nameToken === undefined || !isNameToken(nameToken, state.profile)) fail(state, 'sql_syntax_error', 'ALTER TABLE requires a table name', nameToken?.line ?? line)
  let table = sqlIdentifierName(nameToken)
  p++
  while (isSymbol(tokens[p], '.')) {
    const part = tokens[p + 1]
    if (part === undefined || !isNameToken(part, state.profile)) fail(state, 'sql_syntax_error', 'expected a table name after .', tokens[p]!.line)
    table = sqlIdentifierName(part)
    p += 2
  }
  const remaining = tokens.slice(p)
  if (remaining.length === 0) fail(state, 'sql_syntax_error', 'ALTER TABLE requires at least one action', line)
  const actions: SqlDdlAction[] = []
  for (const part of splitTopLevelParts(remaining)) {
    if (part.length === 0) fail(state, 'sql_syntax_error', 'empty ALTER TABLE action', line)
    validateDdlTokens(part, state)
    const action = parseAlterAction(part, state)
    if (action !== null) actions.push(action)
  }
  if (actions.length === 0) {
    if (state.profile.postgres) return { kind: 'ddl', type: 'ALTER_TABLE', ddl: { table, actions }, tables: [table], refs: [], issues: [] }
    return unsupportedStatement(state, tokens[0]!, 'ALTER TABLE without supported column actions is not analysed by the generic SQL subset')
  }
  return { kind: 'ddl', type: 'ALTER_TABLE', ddl: { table, actions }, tables: [table], refs: [], issues: [] }
}

function unsupportedStatement(state: ParseState, token: SqlToken, detail: string): ParsedSql {
  state.issues.push({ kind: 'unsupported_sql_statement', detail, line: token.line })
  return { kind: 'invalid', tables: [], refs: [], issues: state.issues }
}

function invalidResult(state: ParseState): ParsedSql {
  return { kind: 'invalid', tables: [], refs: [], issues: state.issues }
}

function preScan(tokens: readonly SqlToken[], state: ParseState): void {
  for (const token of tokens) {
    if (token.kind === 'quoted' && !state.profile.quotedIdentifiers) fail(state, 'dialect_ambiguous_syntax', 'quoted identifiers are not in the generic SQL common subset', token.line)
    if (token.kind === 'word' && state.profile.dialectAmbiguousWords.has(token.upper)) {
      fail(state, 'dialect_ambiguous_syntax', 'keyword ' + token.upper + ' is dialect-specific and not supported in this SQL dialect subset', token.line)
    }
    if (token.kind === 'symbol') {
      if (token.value === ';') fail(state, 'sql_syntax_error', 'unexpected semicolon inside a single SQL statement', token.line)
      if (!state.profile.postgres && !state.profile.allowedSymbols.has(token.value)) fail(state, 'dialect_ambiguous_syntax', 'operator ' + token.value + ' is not in the generic SQL common subset', token.line)
    }
  }
}

function parsePostgresReturning(tokens: readonly SqlToken[], state: ParseState, tables: readonly TableRef[], line: number): void {
  if (tokens.length === 0) fail(state, 'sql_syntax_error', 'RETURNING requires a list of columns or expressions', line)
  const ctx: ExprContext = { tables }
  for (const item of splitTopLevelParts(tokens)) {
    if (item.length === 0) fail(state, 'sql_syntax_error', 'empty item in RETURNING list', line)
    if (item.length === 1 && isSymbol(item[0], '*')) {
      for (const table of tables) pushStarColumns(state, table, item[0]!.line)
      continue
    }
    const qualifier = qualifiedStarQualifier(item, state.profile)
    if (qualifier !== null) {
      pushQualifiedStarColumns(state, tables, qualifier, item[0]!.line)
      continue
    }
    const cur: Cursor = { tokens: item, pos: 0 }
    parseExpr(cur, state, ctx)
    if (isWord(peek(cur), 'AS')) {
      const asToken = peek(cur)!
      const aliasToken = peekAt(cur, 1)
      if (aliasToken === undefined || !isNameToken(aliasToken, state.profile)) fail(state, 'sql_syntax_error', 'expected an alias after AS', asToken.line)
      cur.pos += 2
    } else if (isNameToken(peek(cur), state.profile)) {
      cur.pos++
    }
    if (!atEnd(cur)) {
      const extra = peek(cur)!
      fail(state, 'sql_syntax_error', 'unexpected token ' + extra.value + ' in RETURNING list', extra.line)
    }
  }
}

function parsePostgresInsert(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  let p = 1
  if (!isWord(tokens[p], 'INTO')) fail(state, 'sql_syntax_error', 'INSERT requires INTO', tokens[p]?.line ?? line)
  const targets = parseDmlTarget(tokens, p + 1, state, 'INSERT')
  const table = targets.table
  const targetRef = makeTableRef(table, targets.alias)
  state.refs.push({ target: 'table', table, access: 'writes' })
  p = targets.next
  let hasColumnList = false
  if (isSymbol(tokens[p], '(')) {
    const afterOpen = tokens[p + 1]
    if (isWord(afterOpen, 'SELECT') || isWord(afterOpen, 'WITH')) fail(state, 'unsupported_sql', 'parenthesized INSERT ... SELECT is not supported by the PostgreSQL adapter', tokens[p]!.line)
    hasColumnList = true
    p++
    while (true) {
      const col = tokens[p]
      if (col === undefined || !isNameToken(col, state.profile)) fail(state, 'sql_syntax_error', 'expected a column name in INSERT column list', col?.line ?? line)
      resolveColumn(state, { tables: [targetRef] }, null, sqlIdentifierName(col), 'writes', col.line)
      p++
      if (isSymbol(tokens[p], ',')) { p++; continue }
      break
    }
    if (!isSymbol(tokens[p], ')')) fail(state, 'sql_syntax_error', 'unclosed INSERT column list', tokens[p]?.line ?? line)
    p++
  }
  const tailStart = findTopLevel(tokens, p, tokens.length, (token, index) => (isWord(token, 'ON') && isWord(tokens[index + 1], 'CONFLICT')) || isWord(token, 'RETURNING'))
  const sourceEnd = tailStart < 0 ? tokens.length : tailStart
  const sourceTokens = tokens.slice(p, sourceEnd)
  if (sourceTokens.length === 0) fail(state, 'sql_syntax_error', 'INSERT requires VALUES or SELECT', tokens[p]?.line ?? line)
  const tables = [table]
  const sourceFirst = sourceTokens[0]!
  if (isWord(sourceFirst, 'VALUES')) {
    const cur: Cursor = { tokens: sourceTokens.slice(1), pos: 0 }
    const ctx: ExprContext = { tables: [targetRef] }
    if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'VALUES requires parenthesized row tuples', peek(cur)?.line ?? line)
    while (true) {
      if (!isSymbol(peek(cur), '(')) fail(state, 'sql_syntax_error', 'expected a VALUES row tuple', lineOf(cur, line))
      cur.pos++
      if (isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'empty VALUES tuple', lineOf(cur, line))
      parseExpr(cur, state, ctx)
      while (isSymbol(peek(cur), ',')) { cur.pos++; parseExpr(cur, state, ctx) }
      if (!isSymbol(peek(cur), ')')) fail(state, 'sql_syntax_error', 'unclosed VALUES tuple', lineOf(cur, line))
      cur.pos++
      if (isSymbol(peek(cur), ',')) { cur.pos++; continue }
      break
    }
    if (!atEnd(cur)) {
      const extra = peek(cur)!
      fail(state, 'sql_syntax_error', 'unexpected token ' + extra.value + ' after VALUES', extra.line)
    }
    if (!hasColumnList) {
      for (const column of state.known.get(table) ?? []) state.refs.push({ target: 'column', table, column, access: 'writes' })
    }
  } else if (isWord(sourceFirst, 'SELECT')) {
    const sourceTables = parseSelect(sourceTokens, state)
    for (const sourceTable of sourceTables) if (!tables.includes(sourceTable)) tables.push(sourceTable)
  } else if (isWord(sourceFirst, 'DEFAULT') && isWord(sourceTokens[1], 'VALUES')) {
    fail(state, 'unsupported_sql', 'INSERT ... DEFAULT VALUES is not analysed by the PostgreSQL adapter', sourceFirst.line)
  } else if (isWord(sourceFirst, 'TABLE') || isWord(sourceFirst, 'WITH')) {
    fail(state, 'unsupported_sql', 'INSERT ... ' + sourceFirst.upper + ' is not supported by the PostgreSQL adapter', sourceFirst.line)
  } else {
    fail(state, 'sql_syntax_error', 'INSERT requires VALUES or SELECT', sourceFirst.line)
  }
  let idx = tailStart < 0 ? tokens.length : tailStart
  while (idx < tokens.length) {
    const token = tokens[idx]!
    if (isWord(token, 'ON') && isWord(tokens[idx + 1], 'CONFLICT')) {
      idx += 2
      if (isSymbol(tokens[idx], '(')) {
        const open = idx
        idx++
        while (true) {
          const col = tokens[idx]
          if (col === undefined || !isNameToken(col, state.profile)) fail(state, 'sql_syntax_error', 'expected a conflict target column', col?.line ?? token.line)
          resolveColumn(state, { tables: [targetRef] }, null, sqlIdentifierName(col), 'reads', col.line)
          idx++
          if (isSymbol(tokens[idx], ',')) { idx++; continue }
          break
        }
        if (!isSymbol(tokens[idx], ')')) fail(state, 'sql_syntax_error', 'unclosed ON CONFLICT target list', tokens[open]!.line)
        idx++
      } else if (isWord(tokens[idx], 'ON') && isWord(tokens[idx + 1], 'CONSTRAINT')) {
        idx += 2
        if (!isNameToken(tokens[idx], state.profile)) fail(state, 'sql_syntax_error', 'ON CONFLICT ON CONSTRAINT requires a constraint name', tokens[idx]?.line ?? token.line)
        idx++
      }
      if (!isWord(tokens[idx], 'DO')) fail(state, 'unsupported_sql', 'ON CONFLICT requires DO NOTHING or DO UPDATE', tokens[idx]?.line ?? token.line)
      idx++
      if (isWord(tokens[idx], 'NOTHING')) { idx++; continue }
      if (!isWord(tokens[idx], 'UPDATE')) fail(state, 'sql_syntax_error', 'ON CONFLICT DO requires NOTHING or UPDATE', tokens[idx]?.line ?? token.line)
      idx++
      if (!isWord(tokens[idx], 'SET')) fail(state, 'sql_syntax_error', 'ON CONFLICT DO UPDATE requires SET', tokens[idx]?.line ?? token.line)
      idx++
      const whereIdx = findTopLevel(tokens, idx, tokens.length, t => isWord(t, 'WHERE'))
      const returningIdx = findTopLevel(tokens, idx, tokens.length, t => isWord(t, 'RETURNING'))
      let assignEnd = tokens.length
      if (whereIdx >= 0 && whereIdx < assignEnd) assignEnd = whereIdx
      if (returningIdx >= 0 && returningIdx < assignEnd) assignEnd = returningIdx
      if (assignEnd <= idx) fail(state, 'sql_syntax_error', 'ON CONFLICT DO UPDATE SET requires assignments', token.line)
      for (const part of splitTopLevelParts(tokens.slice(idx, assignEnd))) {
        if (part.length === 0) fail(state, 'sql_syntax_error', 'empty ON CONFLICT UPDATE assignment', token.line)
        const eq = findTopLevel(part, 0, part.length, t => isSymbol(t, '='))
        if (eq <= 0) fail(state, 'sql_syntax_error', 'malformed ON CONFLICT UPDATE assignment', part[0]!.line)
        const lhs = part.slice(0, eq)
        if (lhs.length !== 1 || !isNameToken(lhs[0], state.profile)) fail(state, 'sql_syntax_error', 'ON CONFLICT UPDATE target must be a column', lhs[0]?.line ?? token.line)
        const col = lhs[0]!
        resolveColumn(state, { tables: [targetRef] }, null, sqlIdentifierName(col), 'writes', col.line)
        const rhs = part.slice(eq + 1)
        if (rhs.length === 0) fail(state, 'sql_syntax_error', 'ON CONFLICT UPDATE assignment requires a value', col.line)
        parseExpressionSlice(rhs, state, { tables: [targetRef], excludedTable: table }, col.line)
      }
      idx = assignEnd
      if (idx < tokens.length && isWord(tokens[idx], 'WHERE')) {
        const next = returningIdx >= 0 ? returningIdx : tokens.length
        const slice = tokens.slice(idx + 1, next)
        if (slice.length === 0) fail(state, 'sql_syntax_error', 'WHERE requires a condition', tokens[idx]!.line)
        parseExpressionSlice(slice, state, { tables: [targetRef], excludedTable: table }, tokens[idx]!.line)
        idx = next
      }
      continue
    }
    if (isWord(token, 'RETURNING')) {
      parsePostgresReturning(tokens.slice(idx + 1), state, [targetRef], token.line)
      idx = tokens.length
      continue
    }
    fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' after INSERT', token.line)
  }
  return tables
}

function parsePostgresUpdate(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  const target = parseDmlTarget(tokens, 1, state, 'UPDATE')
  const tableRef = makeTableRef(target.table, target.alias)
  let p = target.next
  if (!isWord(tokens[p], 'SET')) {
    const at = tokens[p]
    if (at !== undefined && (isWord(at, 'JOIN') || isWord(at, 'INNER') || isWord(at, 'LEFT') || isWord(at, 'RIGHT') || isWord(at, 'FULL') || isWord(at, 'CROSS') || isSymbol(at, ','))) {
      fail(state, 'dialect_ambiguous_syntax', 'UPDATE ... JOIN is not PostgreSQL syntax; use UPDATE ... SET ... FROM', at.line)
    }
    fail(state, 'sql_syntax_error', 'UPDATE requires SET', at?.line ?? line)
  }
  p++
  const whereIdx = findTopLevel(tokens, p, tokens.length, t => isWord(t, 'WHERE'))
  const returningIdx = findTopLevel(tokens, p, tokens.length, t => isWord(t, 'RETURNING'))
  const searchEnd = whereIdx >= 0 ? whereIdx : returningIdx >= 0 ? returningIdx : tokens.length
  const fromIdx = findTopLevel(tokens, p, searchEnd, (t, index) => isWord(t, 'FROM') && !isDistinctFromKeyword(tokens, index))
  const assignmentsEnd = fromIdx >= 0 ? fromIdx : whereIdx >= 0 ? whereIdx : returningIdx >= 0 ? returningIdx : tokens.length
  if (assignmentsEnd <= p) fail(state, 'sql_syntax_error', 'UPDATE SET requires assignments', tokens[p]?.line ?? line)
  state.refs.push({ target: 'table', table: target.table, access: 'writes' })
  let fromTables: TableRef[] = []
  if (fromIdx >= 0) {
    const fromEnd = whereIdx >= 0 ? whereIdx : returningIdx >= 0 ? returningIdx : tokens.length
    const fromTokens = tokens.slice(fromIdx + 1, fromEnd)
    if (fromTokens.length === 0) fail(state, 'sql_syntax_error', 'UPDATE ... FROM requires a table', tokens[fromIdx]!.line)
    const parsedFrom = parseFromClause(fromTokens, state)
    fromTables = parsedFrom.tables
    const seen = new Set<string>()
    for (const table of fromTables) {
      if (table.virtual === true || table.fromCte === true) continue
      if (seen.has(table.table)) continue
      seen.add(table.table)
      state.refs.push({ target: 'table', table: table.table, access: 'reads' })
    }
    resolveFromConditions(parsedFrom.conditions, state)
  }
  const allTables: TableRef[] = [tableRef, ...fromTables]
  for (const part of splitTopLevelParts(tokens.slice(p, assignmentsEnd))) {
    if (part.length === 0) fail(state, 'sql_syntax_error', 'empty UPDATE assignment', line)
    const eq = findTopLevel(part, 0, part.length, t => isSymbol(t, '='))
    if (eq <= 0) fail(state, 'sql_syntax_error', 'malformed UPDATE assignment', part[0]!.line)
    const lhs = part.slice(0, eq)
    if (lhs.length === 0 || lhs.length % 2 === 0) fail(state, 'sql_syntax_error', 'UPDATE assignment target must be a column', part[0]!.line)
    const names: SqlToken[] = []
    for (let i = 0; i < lhs.length; i++) {
      const tok = lhs[i]!
      if (i % 2 === 0) {
        if (!isNameToken(tok, state.profile)) fail(state, 'sql_syntax_error', 'UPDATE assignment target must be a column', tok.line)
        names.push(tok)
      } else if (!isSymbol(tok, '.')) {
        fail(state, 'sql_syntax_error', 'UPDATE assignment target must be a column', tok.line)
      }
    }
    const col = names[names.length - 1]!
    const qualifier = names.length >= 2 ? sqlIdentifierName(names[names.length - 2]!) : null
    if (qualifier !== null) {
      if (!(tableRef.alias === qualifier || tableRef.table === qualifier)) fail(state, 'unknown_column_qualifier', 'UPDATE assignment qualifier ' + qualifier + ' does not name the target table', col.line)
    }
    resolveColumn(state, { tables: [tableRef] }, null, sqlIdentifierName(col), 'writes', col.line)
    const rhs = part.slice(eq + 1)
    if (rhs.length === 0) fail(state, 'sql_syntax_error', 'UPDATE assignment requires a value', col.line)
    parseExpressionSlice(rhs, state, { tables: allTables }, col.line)
  }
  if (whereIdx >= 0) {
    const next = returningIdx >= 0 ? returningIdx : tokens.length
    const slice = tokens.slice(whereIdx + 1, next)
    if (slice.length === 0) fail(state, 'sql_syntax_error', 'WHERE requires a condition', tokens[whereIdx]!.line)
    parseExpressionSlice(slice, state, { tables: allTables }, tokens[whereIdx]!.line)
  }
  if (returningIdx >= 0) parsePostgresReturning(tokens.slice(returningIdx + 1), state, allTables, tokens[returningIdx]!.line)
  const tables = [target.table]
  for (const table of fromTables) if (table.virtual !== true && !tables.includes(table.table)) tables.push(table.table)
  return tables
}

function parsePostgresDelete(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  if (!isWord(tokens[1], 'FROM')) fail(state, 'sql_syntax_error', 'DELETE requires FROM', tokens[1]?.line ?? line)
  const target = parseDmlTarget(tokens, 2, state, 'DELETE')
  const tableRef = makeTableRef(target.table, target.alias)
  state.refs.push({ target: 'table', table: target.table, access: 'writes' })
  state.refs.push({ target: 'table', table: target.table, access: 'reads' })
  let p = target.next
  const whereIdx = findTopLevel(tokens, p, tokens.length, t => isWord(t, 'WHERE'))
  const returningIdx = findTopLevel(tokens, p, tokens.length, t => isWord(t, 'RETURNING'))
  let usingTables: TableRef[] = []
  if (isWord(tokens[p], 'USING')) {
    const usingEnd = whereIdx >= 0 ? whereIdx : returningIdx >= 0 ? returningIdx : tokens.length
    const usingTokens = tokens.slice(p + 1, usingEnd)
    if (usingTokens.length === 0) fail(state, 'sql_syntax_error', 'DELETE ... USING requires a table', tokens[p]!.line)
    const parsedFrom = parseFromClause(usingTokens, state)
    usingTables = parsedFrom.tables
    const seen = new Set<string>()
    for (const table of usingTables) {
      if (table.virtual === true || table.fromCte === true) continue
      if (seen.has(table.table)) continue
      seen.add(table.table)
      state.refs.push({ target: 'table', table: table.table, access: 'reads' })
    }
    resolveFromConditions(parsedFrom.conditions, state)
    p = usingEnd
  }
  if (p < tokens.length && !isWord(tokens[p], 'WHERE') && !isWord(tokens[p], 'RETURNING')) {
    fail(state, 'unsupported_sql', 'DELETE ... ' + tokens[p]!.value + ' is not supported by the PostgreSQL adapter', tokens[p]!.line)
  }
  if (p < tokens.length && isWord(tokens[p], 'WHERE')) {
    const next = returningIdx >= 0 ? returningIdx : tokens.length
    const slice = tokens.slice(p + 1, next)
    if (slice.length === 0) fail(state, 'sql_syntax_error', 'WHERE requires a condition', tokens[p]!.line)
    parseExpressionSlice(slice, state, { tables: [tableRef, ...usingTables] }, tokens[p]!.line)
  }
  if (returningIdx >= 0) parsePostgresReturning(tokens.slice(returningIdx + 1), state, [tableRef, ...usingTables], tokens[returningIdx]!.line)
  const tables = [target.table]
  for (const table of usingTables) if (table.virtual !== true && !tables.includes(table.table)) tables.push(table.table)
  return tables
}

function parsePostgresTruncate(tokens: readonly SqlToken[], state: ParseState): string[] {
  const line = tokens[0]?.line ?? 1
  let p = 1
  if (isWord(tokens[p], 'TABLE')) p++
  const tables: string[] = []
  while (true) {
    if (isWord(tokens[p], 'ONLY')) p++
    const nameToken = tokens[p]
    if (nameToken === undefined || !isNameToken(nameToken, state.profile)) fail(state, 'sql_syntax_error', 'TRUNCATE requires a table name', nameToken?.line ?? line)
    let table = sqlIdentifierName(nameToken)
    p++
    while (isSymbol(tokens[p], '.') && tokens[p + 1] !== undefined && isNameToken(tokens[p + 1], state.profile)) {
      table = sqlIdentifierName(tokens[p + 1]!)
      p += 2
    }
    if (isSymbol(tokens[p], '*')) p++
    if (!tables.includes(table)) tables.push(table)
    state.refs.push({ target: 'table', table, access: 'writes' })
    if (isSymbol(tokens[p], ',')) { p++; continue }
    break
  }
  while (p < tokens.length) {
    const token = tokens[p]!
    if (isWord(token, 'RESTART') || isWord(token, 'CONTINUE')) {
      p++
      if (isWord(tokens[p], 'IDENTITY')) p++
      continue
    }
    if (isWord(token, 'CASCADE') || isWord(token, 'RESTRICT')) { p++; continue }
    fail(state, 'sql_syntax_error', 'unexpected token ' + token.value + ' in TRUNCATE', token.line)
  }
  return tables
}

/**
 * Analyze a single-table CTE body. Only direct column projections with their own names (or `*`)
 * expose physical columns to the outer query. Returns the exact output column set, `null` when a
 * `*` projection cannot be expanded because the source columns are unknown/unresolved, or
 * `undefined` when the projection is computed/renamed/otherwise not direct (the CTE stays virtual).
 * `starSourceColumns` is the resolved input column set of the single FROM source: the physical
 * table's known columns or an upstream CTE's projected subset, so chained stars keep the subset.
 */
function directCteColumns(
  tokens: readonly SqlToken[],
  profile: SqlDialectProfile,
  starSourceColumns: ReadonlySet<string> | null | undefined,
): ReadonlySet<string> | null | undefined {
  if (!isWord(tokens[0], 'SELECT')) return undefined
  let p = 1
  if (isWord(tokens[p], 'DISTINCT') || isWord(tokens[p], 'ALL')) p++
  let depth = 0
  let fromIdx = -1
  for (let i = p; i < tokens.length; i++) {
    const token = tokens[i]!
    if (isSymbol(token, '(')) depth++
    else if (isSymbol(token, ')')) depth--
    else if (depth === 0 && isWord(token, 'FROM')) { fromIdx = i; break }
  }
  if (fromIdx < 0) return undefined
  let sawStar = false
  const columns = new Set<string>()
  for (const item of splitTopLevelParts(tokens.slice(p, fromIdx))) {
    if (item.length === 0) return undefined
    if (item.length === 1 && isSymbol(item[0], '*')) { sawStar = true; continue }
    let expr: readonly SqlToken[] = item
    depth = 0
    let asIdx = -1
    for (let i = 0; i < item.length; i++) {
      const token = item[i]!
      if (isSymbol(token, '(')) depth++
      else if (isSymbol(token, ')')) depth--
      else if (depth === 0 && isWord(token, 'AS')) { asIdx = i; break }
    }
    let outputName: string
    if (asIdx >= 0) {
      const aliasToken = item[asIdx + 1]
      if (asIdx !== item.length - 2 || aliasToken === undefined || !isNameToken(aliasToken, profile)) return undefined
      expr = item.slice(0, asIdx)
      const sourceColumn = expr[expr.length - 1]
      if (sourceColumn === undefined || !isNameToken(sourceColumn, profile)) return undefined
      if (sqlIdentifierName(sourceColumn) !== sqlIdentifierName(aliasToken)) return undefined
      outputName = sqlIdentifierName(aliasToken)
    } else {
      const sourceColumn = expr[expr.length - 1]
      if (sourceColumn === undefined || !isNameToken(sourceColumn, profile)) return undefined
      outputName = sqlIdentifierName(sourceColumn)
    }
    if (expr.length === 0 || expr.length % 2 === 0) return undefined
    for (let i = 0; i < expr.length; i++) {
      if (i % 2 === 0) {
        if (!isNameToken(expr[i], profile)) return undefined
      } else if (!isSymbol(expr[i], '.')) return undefined
    }
    columns.add(outputName)
  }
  if (sawStar) {
    if (starSourceColumns === null || starSourceColumns === undefined) return null
    for (const column of starSourceColumns) columns.add(column)
  }
  return columns
}

function parsePostgresWith(tokens: readonly SqlToken[], state: ParseState): ParsedSql {
  const line = tokens[0]?.line ?? 1
  let p = 1
  if (isWord(tokens[p], 'RECURSIVE')) p++
  while (true) {
    const nameToken = tokens[p]
    if (nameToken === undefined || !isNameToken(nameToken, state.profile)) fail(state, 'sql_syntax_error', 'WITH requires a CTE name', nameToken?.line ?? line)
    const name = sqlIdentifierName(nameToken)
    p++
    let hasColumnAliases = false
    if (isSymbol(tokens[p], '(')) {
      hasColumnAliases = true
      let depth = 0
      let close = -1
      for (let k = p; k < tokens.length; k++) {
        if (isSymbol(tokens[k], '(')) depth++
        else if (isSymbol(tokens[k], ')')) { depth--; if (depth === 0) { close = k; break } }
      }
      if (close < 0) fail(state, 'sql_syntax_error', 'unclosed CTE column list', tokens[p]!.line)
      p = close + 1
    }
    if (!isWord(tokens[p], 'AS')) fail(state, 'sql_syntax_error', 'WITH CTE requires AS', tokens[p]?.line ?? nameToken.line)
    p++
    if (isWord(tokens[p], 'NOT')) p++
    if (isWord(tokens[p], 'MATERIALIZED')) p++
    if (!isSymbol(tokens[p], '(')) fail(state, 'sql_syntax_error', 'WITH CTE requires a parenthesized query', tokens[p]?.line ?? nameToken.line)
    const open = p
    let depth = 0
    let close = -1
    for (let k = open; k < tokens.length; k++) {
      if (isSymbol(tokens[k], '(')) depth++
      else if (isSymbol(tokens[k], ')')) { depth--; if (depth === 0) { close = k; break } }
    }
    if (close < 0) fail(state, 'sql_syntax_error', 'unclosed WITH CTE query', tokens[open]!.line)
    const body = tokens.slice(open + 1, close)
    if (body.length === 0) fail(state, 'sql_syntax_error', 'empty WITH CTE query', tokens[open]!.line)
    // Register the CTE name before parsing its body so a recursive self-reference is never
    // mistaken for a physical table; null marks it virtual/unresolved until the output is known.
    state.cteTables.set(name, null)
    const bodyFirst = body[0]!
    let bodyTables: string[]
    let bodyFromTables: TableRef[] | undefined
    if (isWord(bodyFirst, 'SELECT')) {
      bodyFromTables = []
      bodyTables = parseSelect(body, state, bodyFromTables)
    } else if (isWord(bodyFirst, 'WITH')) {
      const nested = parsePostgresWith(body, state)
      bodyTables = [...nested.tables]
    } else {
      fail(state, 'unsupported_sql', 'WITH CTE body must be a SELECT supported by the PostgreSQL adapter', bodyFirst.line)
    }
    const physical = [...new Set(bodyTables)]
    let output: CteOutput | null = null
    if (physical.length === 1 && !hasColumnAliases && isWord(bodyFirst, 'SELECT')) {
      let starSourceColumns: ReadonlySet<string> | null | undefined
      if (bodyFromTables !== undefined && bodyFromTables.length === 1) {
        const source = bodyFromTables[0]!
        starSourceColumns = source.virtual === true ? null : source.columns ?? state.known.get(source.table)
      }
      const columns = directCteColumns(body, state.profile, starSourceColumns)
      if (columns !== null && columns !== undefined) output = { table: physical[0]!, columns }
    }
    state.cteTables.set(name, output)
    for (const table of physical) if (!state.ctePhysicalTables.includes(table)) state.ctePhysicalTables.push(table)
    p = close + 1
    if (isSymbol(tokens[p], ',')) { p++; continue }
    break
  }
  const main = tokens.slice(p)
  if (main.length === 0) fail(state, 'sql_syntax_error', 'WITH requires a following statement', line)
  const parsed = parseStatementTokens(main, state)
  const merged = [...new Set([...state.ctePhysicalTables, ...parsed.tables])]
  return { ...parsed, tables: merged }
}

function parseStatementTokens(tokens: readonly SqlToken[], state: ParseState): ParsedSql {
  const first = tokens[0]!
  if (first.kind !== 'word') fail(state, 'sql_syntax_error', 'unsupported statement start ' + first.value, first.line)
  const upper = first.upper
  if (upper === 'WITH') {
    if (state.profile.postgres) return parsePostgresWith(tokens, state)
    return unsupportedStatement(state, first, 'WITH common table expressions are not supported by the generic SQL subset')
  }
  if (upper === 'SELECT') {
    const tables = parseSelect(tokens, state)
    return { kind: 'dml', type: 'SELECT', tables, refs: state.refs, issues: state.issues }
  }
  if (upper === 'INSERT') {
    const tables = state.profile.postgres ? parsePostgresInsert(tokens, state) : parseInsert(tokens, state)
    return { kind: 'dml', type: 'INSERT', tables, refs: state.refs, issues: state.issues }
  }
  if (upper === 'UPDATE') {
    const tables = state.profile.postgres ? parsePostgresUpdate(tokens, state) : parseUpdate(tokens, state)
    return { kind: 'dml', type: 'UPDATE', tables, refs: state.refs, issues: state.issues }
  }
  if (upper === 'DELETE') {
    const tables = state.profile.postgres ? parsePostgresDelete(tokens, state) : parseDelete(tokens, state)
    return { kind: 'dml', type: 'DELETE', tables, refs: state.refs, issues: state.issues }
  }
  if (upper === 'TRUNCATE') {
    const tables = state.profile.postgres ? parsePostgresTruncate(tokens, state) : parseTruncate(tokens, state)
    return { kind: 'dml', type: 'TRUNCATE', tables, refs: state.refs, issues: state.issues }
  }
  if (upper === 'CREATE') return parseCreate(tokens, state)
  if (upper === 'ALTER') {
    if (!isWord(tokens[1], 'TABLE')) return unsupportedStatement(state, first, state.profile.postgres ? 'ALTER statement is not supported by the PostgreSQL adapter' : 'ALTER statement is not supported by the generic SQL subset')
    return parseAlterTable(tokens, state)
  }
  if (upper === 'REPLACE') {
    if (state.profile.postgres) return unsupportedStatement(state, first, 'REPLACE is not supported by the PostgreSQL adapter')
    fail(state, 'dialect_ambiguous_syntax', 'REPLACE INTO is MySQL-specific', first.line)
  }
  return unsupportedStatement(state, first, state.profile.postgres ? 'SQL statement shape ' + upper + ' is not supported by the PostgreSQL adapter' : 'SQL statement shape ' + upper + ' is not supported by the generic SQL subset')
}

function parseGenericTokens(tokens: readonly SqlToken[], known: ReadonlyMap<string, ReadonlySet<string>>, profile: SqlDialectProfile = GENERIC_PROFILE): ParsedSql {
  const state: ParseState = { known, refs: [], issues: [], profile, cteTables: new Map(), ctePhysicalTables: [] }
  if (tokens.length === 0) return { kind: 'other', tables: [], refs: [], issues: [] }
  try {
    preScan(tokens, state)
    return parseStatementTokens(tokens, state)
  } catch (error) {
    if (error instanceof ParseAbort) return invalidResult(state)
    throw error
  }
}

export interface SqlLexResult {
  readonly tokens: readonly SqlToken[]
  readonly issues: readonly SqlIssue[]
}

/**
 * Shared entry for dialect adapters: strip a trailing statement terminator, lex with the
 * adapter's own lexer, then run the profile-aware parser. Lexer issues become an invalid
 * result with zero refs/tables so no guessed edge can escape.
 */
export function parseSqlWithProfile(
  sql: string,
  known: ReadonlyMap<string, ReadonlySet<string>>,
  profile: SqlDialectProfile,
  lex: (text: string) => SqlLexResult,
): ParsedSql {
  const text = sql.replace(/;\s*$/, '')
  const lexed = lex(text)
  if (lexed.issues.length > 0) {
    const seen = new Set<string>()
    const issues: SqlIssue[] = []
    for (const issue of lexed.issues) {
      const key = issue.kind + '|' + issue.detail + '|' + issue.line
      if (seen.has(key)) continue
      seen.add(key)
      issues.push(issue)
    }
    return { kind: 'invalid', tables: [], refs: [], issues }
  }
  if (lexed.tokens.length === 0) return { kind: 'other', tables: [], refs: [], issues: [] }
  if (!balancedParens(lexed.tokens)) {
    return { kind: 'invalid', tables: [], refs: [], issues: [{ kind: 'sql_syntax_error', detail: 'unbalanced parentheses', line: lexed.tokens[0]!.line }] }
  }
  return parseGenericTokens(lexed.tokens, known, profile)
}

export function parseGenericSql(sql: string, known: ReadonlyMap<string, ReadonlySet<string>> = new Map()): ParsedSql {
  return parseSqlWithProfile(sql, known, GENERIC_PROFILE, lexGeneric)
}
