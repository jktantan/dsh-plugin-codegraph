/**
 * PostgreSQL SQL dialect adapter: lexer, statement splitter and dialect profile.
 *
 * The lexer handles double-quoted identifiers (with "" escapes), standard and E'' strings,
 * dollar-quoted strings/bodies, -- comments without a required space, nested block comments,
 * $n positional parameters, :: casts and PostgreSQL operators. '#' is an ordinary symbol,
 * never a line comment. The shared parser engine in ./generic.ts resolves names against
 * tables/columns for the PostgreSQL profile; anything unrecognized yields zero refs with a gap.
 */
import type { ParsedSql, SqlIssue, SqlSegment, SqlToken, SqlTokenKind } from '../mybatis-sql.ts'
import { GENERIC_PROFILE } from './generic.ts'
import { parseSqlWithProfile } from './engine.ts'
import type { SqlDialectProfile, SqlLexResult } from './engine.ts'

/** Keywords and operators PostgreSQL adds on top of the generic reserved-word set. */
const PG_EXTRA_RESERVED = ['ILIKE', 'SIMILAR']
/** Dialect-specific words that the PostgreSQL adapter understands and therefore accepts. */
const PG_SUPPORTED_DIALECT_WORDS = new Set(['ILIKE', 'SIMILAR', 'NULLS', 'CONFLICT', 'RETURNING', 'EXCLUDED', 'MATERIALIZED', 'RECURSIVE', 'FETCH', 'INTERVAL'])
const PG_EXTRA_TYPES = [
  'BIGSERIAL', 'SMALLSERIAL', 'SERIAL2', 'SERIAL4', 'SERIAL8', 'SERIAL', 'FLOAT4', 'FLOAT8', 'BOOL', 'BYTEA',
  'JSONB', 'TIMETZ', 'INET', 'CIDR', 'MACADDR', 'MACADDR8', 'INTERVAL', 'POINT', 'LSEG', 'POLYGON', 'CIRCLE',
  'TSVECTOR', 'TSQUERY', 'REGCLASS', 'HSTORE', 'CITEXT', 'LTREE', 'INT2', 'INT4', 'INT8', 'VARCHAR', 'NUMERIC',
  'DECIMAL', 'TIMESTAMPTZ', 'TIMESTAMP', 'TEXT', 'UUID', 'XML', 'MONEY', 'CHARACTER', 'PRECISION', 'VARYING',
]
/** Functions from the generic dialect deny list that PostgreSQL also accepts with ordinary call syntax. */
const PG_ALLOWED_FUNCTIONS = new Set(['CONVERT', 'LPAD', 'MD5', 'RAND', 'RPAD', 'VERSION'])
const PG_DIALECT_FUNCTIONS = new Set([...GENERIC_PROFILE.dialectFunctions].filter(name => !PG_ALLOWED_FUNCTIONS.has(name)))

/** PostgreSQL parser profile: the shared engine with PG keyword/type sets and PG branches enabled. */
export const POSTGRES_PROFILE: SqlDialectProfile = {
  name: 'postgres',
  postgres: true,
  quotedIdentifiers: true,
  reservedWords: new Set([...GENERIC_PROFILE.reservedWords, ...PG_EXTRA_RESERVED]),
  dialectAmbiguousWords: new Set([...GENERIC_PROFILE.dialectAmbiguousWords].filter(word => !PG_SUPPORTED_DIALECT_WORDS.has(word))),
  typeWords: new Set([...GENERIC_PROFILE.typeWords, ...PG_EXTRA_TYPES]),
  dialectFunctions: PG_DIALECT_FUNCTIONS,
  allowedSymbols: GENERIC_PROFILE.allowedSymbols,
}

const PG_MULTI_OPERATORS = [
  '!~*', '#>>', '->>', '<=', '>=', '<>', '!=', '||', '&&', '<<', '>>', '->', '#>', '@>', '<@', '!~', '~*', '::', ':=', '=>', '#-', '?|', '?&', '!!', '^@', '@?',
]

function isDollarTagStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch)
}

function isDollarTagPart(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch)
}

/** Lex one PostgreSQL statement; lexical problems are reported as issues (zero-ref safety). */
function lexPostgres(sql: string): { tokens: SqlToken[]; issues: SqlIssue[] } {
  const tokens: SqlToken[] = []
  const issues: SqlIssue[] = []
  const len = sql.length
  let line = 1
  let i = 0
  const push = (kind: SqlTokenKind, value: string, atLine: number = line): void => {
    tokens.push({ kind, value, upper: kind === 'word' ? value.toUpperCase() : '', line: atLine })
  }
  const report = (kind: string, detail: string, atLine: number): void => {
    issues.push({ kind, detail, line: atLine })
  }
  while (i < len) {
    const ch = sql.charAt(i)
    const next = sql.charAt(i + 1)
    if (ch === '\n') { line++; i++; continue }
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '-' && next === '-') {
      while (i < len && sql.charAt(i) !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      const startLine = line
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (sql.charAt(i) === '/' && sql.charAt(i + 1) === '*') { depth++; i += 2; continue }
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
      let closed = false
      while (j < len) {
        if (sql.charAt(j) === '}') { closed = true; break }
        if (sql.charAt(j) === '\n') line++
        j++
      }
      if (!closed) { report('sql_syntax_error', 'unterminated dynamic fragment', startLine); i = len; continue }
      push('dynamic', sql.slice(i + 2, j), startLine)
      i = j + 1
      continue
    }
    if (ch === '#' && next === '{') {
      const startLine = line
      let j = i + 2
      let closed = false
      while (j < len) {
        if (sql.charAt(j) === '}') { closed = true; break }
        if (sql.charAt(j) === '\n') line++
        j++
      }
      if (!closed) { report('sql_syntax_error', 'unterminated parameter placeholder', startLine); i = len; continue }
      push('param', sql.slice(i + 2, j), startLine)
      i = j + 1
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
      let tagEnd = -1
      if (next === '$') tagEnd = i + 1
      else if (isDollarTagStart(next)) {
        let j = i + 2
        while (j < len && isDollarTagPart(sql.charAt(j))) j++
        if (sql.charAt(j) === '$') tagEnd = j
      }
      if (tagEnd >= 0) {
        const startLine = line
        const delimiter = sql.slice(i, tagEnd + 1)
        const bodyStart = tagEnd + 1
        const close = sql.indexOf(delimiter, bodyStart)
        if (close < 0) {
          const body = sql.slice(bodyStart)
          for (let k = 0; k < body.length; k++) if (body.charAt(k) === '\n') line++
          push('string', body, startLine)
          report('sql_syntax_error', 'unterminated dollar-quoted string', startLine)
          i = len
          continue
        }
        const body = sql.slice(bodyStart, close)
        push('string', body, startLine)
        for (let k = 0; k < body.length; k++) if (body.charAt(k) === '\n') line++
        i = close + delimiter.length
        continue
      }
      report('dialect_ambiguous_syntax', 'dollar sign is not a recognized parameter or dollar-quote delimiter', line)
      push('symbol', '$')
      i++
      continue
    }
    if ((ch === 'E' || ch === 'e') && next === "'") {
      // E'...' escape string: backslash escapes the following character; '' is a literal quote.
      const startLine = line
      let value = ''
      let closed = false
      i += 2
      while (i < len) {
        const c = sql.charAt(i)
        if (c === '\\') {
          const escaped = sql.charAt(i + 1)
          if (escaped === '') break
          if (escaped === 'n') value += '\n'
          else if (escaped === 't') value += '\t'
          else if (escaped === 'r') value += '\r'
          else if (escaped === 'b') value += '\b'
          else if (escaped === 'f') value += '\f'
          else value += escaped
          if (escaped === '\n') line++
          i += 2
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
      if (!closed) report('sql_syntax_error', 'unterminated string literal', startLine)
      push('string', value, startLine)
      continue
    }
    if (ch === "'") {
      const startLine = line
      let value = ''
      let closed = false
      i++
      while (i < len) {
        const c = sql.charAt(i)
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
      if (!closed) report('sql_syntax_error', 'unterminated string literal', startLine)
      push('string', value, startLine)
      continue
    }
    if (ch === '"') {
      const startLine = line
      let value = ''
      let closed = false
      i++
      while (i < len) {
        const c = sql.charAt(i)
        if (c === '"') {
          if (sql.charAt(i + 1) === '"') { value += '"'; i += 2; continue }
          i++
          closed = true
          break
        }
        if (c === '\n') line++
        value += c
        i++
      }
      if (!closed) report('sql_syntax_error', 'unterminated quoted identifier', startLine)
      push('quoted', value, startLine)
      continue
    }
    if (/[A-Za-z_\u0080-\uFFFF]/.test(ch)) {
      let j = i + 1
      while (j < len && /[A-Za-z0-9_\u0080-\uFFFF]/.test(sql.charAt(j))) j++
      push('word', sql.slice(i, j))
      i = j
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(next))) {
      let j = i
      if (ch === '.') j++
      while (j < len && /[0-9]/.test(sql.charAt(j))) j++
      if (sql.charAt(j) === '.' && /[0-9]/.test(sql.charAt(j + 1))) {
        j++
        while (j < len && /[0-9]/.test(sql.charAt(j))) j++
      }
      const exp = sql.charAt(j)
      if (exp === 'e' || exp === 'E') {
        let k = j + 1
        if (sql.charAt(k) === '+' || sql.charAt(k) === '-') k++
        if (/[0-9]/.test(sql.charAt(k))) {
          j = k
          while (j < len && /[0-9]/.test(sql.charAt(j))) j++
        }
      }
      push('number', sql.slice(i, j))
      i = j
      continue
    }
    let matchedOp = ''
    for (const op of PG_MULTI_OPERATORS) {
      if (sql.startsWith(op, i)) { matchedOp = op; break }
    }
    if (matchedOp !== '') {
      push('symbol', matchedOp)
      i += matchedOp.length
      continue
    }
    if ('(),.=<>+-*/%&|^~[]#?:;'.includes(ch)) {
      push('symbol', ch)
      i++
      continue
    }
    report('dialect_ambiguous_syntax', 'character ' + JSON.stringify(ch) + ' is not part of the PostgreSQL SQL subset', line)
    push('symbol', ch)
    i++
  }
  return { tokens, issues }
}

export function tokenizePostgresSql(sql: string): readonly SqlToken[] {
  return lexPostgres(sql).tokens
}

export function splitPostgresStatements(sql: string): readonly SqlSegment[] {
  const segments: SqlSegment[] = []
  const len = sql.length
  let start = 0
  let line = 1
  let startLine = 1
  let malformed = false
  let i = 0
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
  const skipQuoted = (quote: string, escapeBackslash: boolean): void => {
    i++
    let closed = false
    while (i < len) {
      const c = sql.charAt(i)
      if (escapeBackslash && c === '\\') {
        if (sql.charAt(i + 1) === '\n') line++
        i += 2
        continue
      }
      if (c === quote) {
        if (sql.charAt(i + 1) === quote) { i += 2; continue }
        i++
        closed = true
        break
      }
      if (c === '\n') line++
      i++
    }
    if (!closed) malformed = true
  }
  while (i < len) {
    const ch = sql.charAt(i)
    const next = sql.charAt(i + 1)
    if (ch === '\n') { line++; i++; continue }
    if (ch === '-' && next === '-') {
      while (i < len && sql.charAt(i) !== '\n') i++
      continue
    }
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
    if ((ch === 'E' || ch === 'e') && next === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(sql.charAt(i - 1)))) {
      i++
      skipQuoted("'", true)
      continue
    }
    if (ch === "'" || ch === '"') {
      skipQuoted(ch, false)
      continue
    }
    if (ch === '$' && next === '{') {
      i += 2
      let closed = false
      while (i < len) {
        if (sql.charAt(i) === '}') { closed = true; i++; break }
        if (sql.charAt(i) === '\n') line++
        i++
      }
      if (!closed) malformed = true
      continue
    }
    if (ch === '#' && next === '{') {
      i += 2
      let closed = false
      while (i < len) {
        if (sql.charAt(i) === '}') { closed = true; i++; break }
        if (sql.charAt(i) === '\n') line++
        i++
      }
      if (!closed) malformed = true
      continue
    }
    if (ch === '$') {
      let tagEnd = -1
      if (next === '$') tagEnd = i + 1
      else if (isDollarTagStart(next)) {
        let j = i + 2
        while (j < len && isDollarTagPart(sql.charAt(j))) j++
        if (sql.charAt(j) === '$') tagEnd = j
      }
      if (tagEnd >= 0) {
        const delimiter = sql.slice(i, tagEnd + 1)
        const bodyStart = tagEnd + 1
        const close = sql.indexOf(delimiter, bodyStart)
        if (close < 0) {
          for (let k = bodyStart; k < len; k++) if (sql.charAt(k) === '\n') line++
          i = len
          malformed = true
          continue
        }
        const body = sql.slice(bodyStart, close)
        for (let k = 0; k < body.length; k++) if (body.charAt(k) === '\n') line++
        i = close + delimiter.length
        continue
      }
      i++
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

export function parsePostgresSql(sql: string, known: ReadonlyMap<string, ReadonlySet<string>> = new Map()): ParsedSql {
  return parseSqlWithProfile(sql, known, POSTGRES_PROFILE, (text): SqlLexResult => lexPostgres(text))
}
