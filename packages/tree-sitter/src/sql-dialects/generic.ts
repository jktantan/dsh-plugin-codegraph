/**
 * Generic SQL dialect adapter: lexer, statement splitter and the conservative common-subset
 * profile over the shared parser engine in ./engine.ts. Any dialect-specific or ambiguous
 * construct records an explicit issue and yields zero refs/tables/DDL actions for that
 * statement, so no guessed edge can be produced.
 */
import type { ParsedSql, SqlIssue, SqlSegment, SqlToken, SqlTokenKind } from '../mybatis-sql.ts'
import { parseSqlWithProfile } from './engine.ts'
import type { SqlDialectProfile } from './engine.ts'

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

export function parseGenericSql(sql: string, known: ReadonlyMap<string, ReadonlySet<string>> = new Map()): ParsedSql {
  return parseSqlWithProfile(sql, known, GENERIC_PROFILE, lexGeneric)
}
