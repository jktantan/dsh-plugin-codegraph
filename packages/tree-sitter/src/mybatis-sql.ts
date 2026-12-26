/**
 * SQL tokenizer/parser entry points for the MyBatis data layer.
 *
 * The MySQL 8 implementation below keeps the v1 behaviour unchanged (unknown constructs produce
 * an explicit issue and no guessed edge). `parseSql`/`splitSqlStatements`/`tokenizeSql` dispatch
 * by dialect; `generic` lives in `./sql-dialects/generic.ts` and accepts only the conservative
 * common SQL subset, while `postgres` lives in `./sql-dialects/postgres.ts` (its own lexer and
 * splitter over the shared parser engine).
 */
import type { SqlDialect } from './sql-config.ts'
import { parseGenericSql, splitGenericStatements, tokenizeGenericSql } from './sql-dialects/generic.ts'
import { parsePostgresSql, splitPostgresStatements, tokenizePostgresSql } from './sql-dialects/postgres.ts'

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

const SQL_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'DISTINCTROW', 'ALL', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'SQL_NO_CACHE', 'SQL_CALC_FOUND_ROWS',
  'FROM', 'WHERE', 'AND', 'OR', 'XOR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'REGEXP', 'RLIKE', 'BETWEEN', 'EXISTS', 'ESCAPE', 'SOUNDS',
  'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'OVER', 'PARTITION', 'ROWS', 'RANGE',
  'JOIN', 'STRAIGHT', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING', 'FULL', 'LATERAL',
  'AS', 'SET', 'VALUES', 'VALUE', 'INSERT', 'INTO', 'UPDATE', 'DELETE', 'REPLACE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'TABLE', 'TEMPORARY', 'COLUMN', 'ADD', 'MODIFY', 'CHANGE',
  'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'CONSTRAINT', 'UNIQUE', 'INDEX', 'FULLTEXT', 'SPATIAL', 'CHECK', 'DEFAULT', 'AUTO_INCREMENT', 'UNSIGNED', 'ZEROFILL', 'CHARACTER', 'CHARSET', 'COLLATE',
  'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'TRUE', 'FALSE', 'UNKNOWN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'IF', 'BEGIN',
  'ASC', 'DESC', 'FOR', 'LOCK', 'SHARE', 'MODE', 'NOWAIT', 'SKIP', 'LOCKED', 'LOW_PRIORITY', 'DELAYED', 'IGNORE', 'QUICK', 'DUPLICATE', 'CONFLICT', 'RETURNING', 'WITH', 'RECURSIVE', 'MATERIALIZED',
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'NOW', 'COALESCE', 'IFNULL', 'NULLIF', 'UPPER', 'LOWER', 'LENGTH', 'CHAR_LENGTH', 'CONCAT', 'CONCAT_WS', 'SUBSTRING', 'SUBSTR', 'TRIM', 'LTRIM', 'RTRIM', 'ROUND', 'FLOOR', 'CEIL', 'CEILING', 'ABS', 'DATE_FORMAT', 'STR_TO_DATE', 'DATE_ADD', 'DATE_SUB', 'DATEDIFF', 'TIMESTAMPDIFF', 'UNIX_TIMESTAMP', 'FROM_UNIXTIME', 'CAST', 'CONVERT', 'JSON_EXTRACT', 'JSON_OBJECT', 'JSON_ARRAY', 'JSON_UNQUOTE', 'BINARY', 'INTERVAL', 'EXTRACT', 'POSITION', 'LOCATE', 'INSTR', 'LPAD', 'RPAD', 'REVERSE', 'RAND', 'UUID', 'MD5', 'SHA1', 'SHA2', 'ROW_COUNT', 'LAST_INSERT_ID', 'DATABASE', 'VERSION',
  'YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'MICROSECOND', 'WEEK', 'QUARTER', 'YEAR_MONTH', 'DAY_HOUR', 'HOUR_MINUTE', 'SIGNED', 'CHAR', 'DECIMAL', 'DATE', 'DATETIME', 'TIME', 'JSON',
  'ANY', 'SOME', 'ARRAY', 'MEMBER', 'OF', 'PROCEDURE', 'OUTFILE', 'DUMPFILE', 'FIELDS', 'LINES', 'TERMINATED', 'ENCLOSED', 'OPTIONALLY', 'STARTING', 'ESCAPED',
])

export function canonicalSqlName(raw: string, dialect: SqlDialect = 'mysql'): string {
  if (dialect === 'postgres') return canonicalPostgresSqlName(raw)
  let value = raw.trim()
  if ((value.startsWith('\u0060') && value.endsWith('\u0060')) || (value.startsWith('"') && value.endsWith('"'))) value = value.slice(1, -1)
  const parts = value.split('.').map(part => part.replace(/[\u0060"]/g, '').trim()).filter(Boolean)
  return (parts[parts.length - 1] ?? value).toLowerCase()
}

/**
 * PostgreSQL entity/mapping name normalization: a double-quoted segment keeps its exact case
 * (with doubled quotes unescaped to one quote), while unquoted and legacy back-quoted segments
 * fold to lowercase. Qualified names resolve to their last non-empty segment.
 */
function canonicalPostgresSqlName(raw: string): string {
  const value = raw.trim()
  if (value === '') return ''
  const backtick = String.fromCharCode(96)
  const segments: string[] = []
  let i = 0
  while (i < value.length) {
    while (i < value.length && (value.charAt(i) === '.' || /\s/.test(value.charAt(i)))) i++
    if (i >= value.length) break
    let segment = ''
    let quoted = false
    let started = false
    while (i < value.length) {
      const ch = value.charAt(i)
      if (ch === '.') break
      if (/\s/.test(ch)) { i++; continue }
      if (ch === '"') {
        quoted = true
        started = true
        i++
        while (i < value.length) {
          const c = value.charAt(i)
          if (c === '"') {
            if (value.charAt(i + 1) === '"') { segment += '"'; i += 2; continue }
            i++
            break
          }
          segment += c
          i++
        }
        continue
      }
      if (ch === backtick) {
        started = true
        i++
        while (i < value.length && value.charAt(i) !== backtick) { segment += value.charAt(i); i++ }
        if (i < value.length) i++
        continue
      }
      segment += ch
      started = true
      i++
    }
    if (started) segments.push(quoted ? segment : segment.toLowerCase())
    if (i < value.length && value.charAt(i) === '.') i++
  }
  if (segments.length === 0) return value.toLowerCase()
  return segments[segments.length - 1]!
}

export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

export function splitMysqlStatements(sql: string): readonly SqlSegment[] {
  const segments: SqlSegment[] = []
  let start = 0
  let line = 1
  let startLine = 1
  let quote: string | null = null
  let backtick = false
  let lineComment = false
  let blockComment = false
  let malformed = false
  const push = (end: number) => {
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
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (ch === '\n') { line++; lineComment = false; continue }
    if (lineComment) continue
    if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i++ } continue }
    if (quote !== null) {
      if (backtick) {
        if (ch === '\u0060') { if (next === '\u0060') i++; else quote = null }
      } else {
        if (ch === '\\') { i++; continue }
        if (ch === quote) { if (next === quote) i++; else quote = null }
      }
      continue
    }
    if (ch === '-' && next === '-' && (sql[i + 2] === undefined || /\s/.test(sql[i + 2]!))) { lineComment = true; i++; continue }
    if (ch === '#' && next !== '{') { lineComment = true; continue }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue }
    if (ch === '\u0060') { quote = '\u0060'; backtick = true; continue }
    if (ch === "'" || ch === '"') { quote = ch; backtick = false; continue }
    if (ch === ';') { push(i); start = i + 1; startLine = line; malformed = false }
  }
  if (quote !== null) malformed = true
  if (blockComment) malformed = true
  push(sql.length)
  return segments
}

export function tokenizeMysqlSql(sql: string): SqlToken[] {
  const out: SqlToken[] = []
  let line = 1
  let i = 0
  const push = (kind: SqlTokenKind, value: string) => {
    out.push({ kind, value, upper: kind === 'word' ? value.toUpperCase() : '', line })
  }
  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    if (ch === '\n') { line++; i++; continue }
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '-' && next === '-' && (sql[i + 2] === undefined || /\s/.test(sql[i + 2]!))) { while (i < sql.length && sql[i] !== '\n') i++; continue }
    if (ch === '#' && next !== '{') { while (i < sql.length && sql[i] !== '\n') i++; continue }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) { if (sql[i] === '\n') line++; i++ }
      i += 2
      continue
    }
    if (ch === '$' && next === '{') {
      let j = i + 2
      while (j < sql.length && sql[j] !== '}') { if (sql[j] === '\n') line++; j++ }
      push('dynamic', sql.slice(i + 2, j))
      i = j < sql.length ? j + 1 : j
      continue
    }
    if (ch === '#' && next === '{') {
      let j = i + 2
      while (j < sql.length && sql[j] !== '}') { if (sql[j] === '\n') line++; j++ }
      push('param', sql.slice(i + 2, j))
      i = j < sql.length ? j + 1 : j
      continue
    }
    if (ch === '?') { push('param', '?'); i++; continue }
    if (ch === '\u0060') {
      let value = ''
      i++
      while (i < sql.length) {
        if (sql[i] === '\u0060') { if (sql[i + 1] === '\u0060') { value += '\u0060'; i += 2; continue } i++; break }
        if (sql[i] === '\n') line++
        value += sql[i]; i++
      }
      push('quoted', value)
      continue
    }
    if (ch === "'" || ch === '"') {
      const q = ch
      let value = ''
      i++
      while (i < sql.length) {
        if (sql[i] === '\\') { value += sql[i + 1] ?? ''; i += 2; continue }
        if (sql[i] === q) { if (sql[i + 1] === q) { value += q; i += 2; continue } i++; break }
        if (sql[i] === '\n') line++
        value += sql[i]; i++
      }
      push('string', value)
      continue
    }
    if (/[A-Za-z_$@]/.test(ch)) {
      let j = i + 1
      while (j < sql.length && /[A-Za-z0-9_$@]/.test(sql[j]!)) j++
      push('word', sql.slice(i, j))
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < sql.length && /[0-9A-Fa-fxX._]/.test(sql[j]!)) j++
      push('number', sql.slice(i, j))
      i = j
      continue
    }
    const two = sql.slice(i, i + 2)
    if (['<=', '>=', '<>', '!=', '||', '&&', ':='].includes(two)) { push('symbol', two); i += 2; continue }
    push('symbol', ch)
    i++
  }
  return out
}

function isName(t: SqlToken | undefined): t is SqlToken {
  return t !== undefined && ((t.kind === 'word' && !SQL_KEYWORDS.has(t.upper)) || t.kind === 'quoted')
}

function topLevelParensBalanced(tokens: readonly SqlToken[]): boolean {
  let depth = 0
  for (const t of tokens) {
    if (t.value === '(') depth++
    else if (t.value === ')') { depth--; if (depth < 0) return false }
  }
  return depth === 0
}

function splitTopLevel(tokens: readonly SqlToken[], separator = ','): SqlToken[][] {
  const parts: SqlToken[][] = []
  let current: SqlToken[] = []
  let depth = 0
  for (const t of tokens) {
    if (t.value === '(') depth++
    else if (t.value === ')') depth--
    if (depth === 0 && t.value === separator) { parts.push(current); current = [] }
    else current.push(t)
  }
  if (current.length > 0) parts.push(current)
  return parts
}

function parseDdl(tokens: readonly SqlToken[], issues: SqlIssue[]): ParsedSql {
  const line = tokens[0]?.line ?? 1
  if (tokens[0]?.upper === 'CREATE') {
    let i = 1
    if (tokens[i]?.upper === 'TEMPORARY') i++
    if (tokens[i]?.upper !== 'TABLE') return { kind: 'other', tables: [], refs: [], issues }
    i++
    if (tokens[i]?.upper === 'IF') {
      if (tokens[i + 1]?.upper === 'NOT' && tokens[i + 2]?.upper === 'EXISTS') i += 3
      else { issues.push({ kind: 'sql_syntax_error', detail: 'expected IF NOT EXISTS after CREATE TABLE', line }); return { kind: 'invalid', tables: [], refs: [], issues } }
    }
    const tableTok = tokens[i]
    if (tableTok === undefined || !isName(tableTok)) { issues.push({ kind: 'sql_syntax_error', detail: 'missing table name after CREATE TABLE', line }); return { kind: 'invalid', tables: [], refs: [], issues } }
    let tableName = canonicalSqlName(tableTok.value)
    i++
    while (tokens[i]?.value === '.' && isName(tokens[i + 1])) { tableName = canonicalSqlName(tokens[i + 1]!.value); i += 2 }
    if (tokens[i]?.value !== '(') { issues.push({ kind: 'unsupported_sql', detail: 'CREATE TABLE without a column list is not analysed', line }); return { kind: 'other', tables: [], refs: [], issues } }
    let depth = 0
    let close = -1
    for (let j = i; j < tokens.length; j++) {
      if (tokens[j]!.value === '(') depth++
      else if (tokens[j]!.value === ')') { depth--; if (depth === 0) { close = j; break } }
    }
    if (close < 0) { issues.push({ kind: 'sql_syntax_error', detail: 'unclosed CREATE TABLE column list', line }); return { kind: 'invalid', tables: [], refs: [], issues } }
    const actions: SqlDdlAction[] = []
    for (const part of splitTopLevel(tokens.slice(i + 1, close))) {
      const first = part[0]
      if (first === undefined) continue
      if (first.kind === 'word' && ['PRIMARY', 'KEY', 'INDEX', 'UNIQUE', 'CONSTRAINT', 'FOREIGN', 'CHECK', 'FULLTEXT', 'SPATIAL'].includes(first.upper)) continue
      if (!isName(first)) { issues.push({ kind: 'sql_syntax_error', detail: 'unrecognized column definition', line }); continue }
      actions.push({ kind: 'add', column: canonicalSqlName(first.value) })
    }
    if (actions.length === 0) issues.push({ kind: 'sql_syntax_error', detail: 'CREATE TABLE has no column definitions', line })
    return { kind: 'ddl', type: 'CREATE_TABLE', ddl: { table: tableName, actions }, tables: [tableName], refs: [], issues }
  }
  if (tokens[0]?.upper === 'ALTER' && tokens[1]?.upper === 'TABLE') {
    let i = 2
    const tableTok = tokens[i]
    if (tableTok === undefined || !isName(tableTok)) { issues.push({ kind: 'sql_syntax_error', detail: 'missing table name after ALTER TABLE', line }); return { kind: 'invalid', tables: [], refs: [], issues } }
    let tableName = canonicalSqlName(tableTok.value)
    i++
    while (tokens[i]?.value === '.' && isName(tokens[i + 1])) { tableName = canonicalSqlName(tokens[i + 1]!.value); i += 2 }
    const actions: SqlDdlAction[] = []
    const addColumnDefs = (part: readonly SqlToken[]) => {
      const first = part[0]
      if (first !== undefined && isName(first)) actions.push({ kind: 'add', column: canonicalSqlName(first.value) })
    }
    for (const part of splitTopLevel(tokens.slice(i))) {
      const kw = part[0]?.upper ?? ''
      let j = 1
      if (kw === 'ADD') {
        if (part[j]?.upper === 'COLUMN') j++
        const next = part[j]
        if (next === undefined) continue
        if (next.kind === 'word' && ['CONSTRAINT', 'INDEX', 'KEY', 'UNIQUE', 'PRIMARY', 'FOREIGN', 'FULLTEXT', 'SPATIAL', 'PARTITION', 'CHECK'].includes(next.upper)) continue
        if (next.value === '(') {
          let depth = 1
          let startPart = j + 1
          for (let k = j + 1; k < part.length; k++) {
            if (part[k]!.value === '(') depth++
            else if (part[k]!.value === ')') { depth--; if (depth === 0) { addColumnDefs(part.slice(startPart, k)); break } }
            if (depth === 1 && part[k]!.value === ',' && k > startPart) { addColumnDefs(part.slice(startPart, k)); startPart = k + 1 }
          }
          continue
        }
        if (isName(next)) actions.push({ kind: 'add', column: canonicalSqlName(next.value) })
      } else if (kw === 'MODIFY') {
        if (part[j]?.upper === 'COLUMN') j++
        const col = part[j]
        if (isName(col)) actions.push({ kind: 'modify', column: canonicalSqlName(col.value) })
      } else if (kw === 'CHANGE') {
        if (part[j]?.upper === 'COLUMN') j++
        const oldCol = part[j]
        const newCol = part[j + 1]
        if (isName(oldCol) && isName(newCol)) actions.push({ kind: 'change', column: canonicalSqlName(oldCol.value), newColumn: canonicalSqlName(newCol.value) })
      } else if (kw === 'RENAME' && part[j]?.upper === 'COLUMN') {
        j++
        const oldCol = part[j]
        if (isName(oldCol) && part[j + 1]?.upper === 'TO' && isName(part[j + 2])) actions.push({ kind: 'change', column: canonicalSqlName(oldCol.value), newColumn: canonicalSqlName(part[j + 2]!.value) })
      } else if (kw === 'DROP') {
        if (part[j]?.upper === 'COLUMN') j++
        const col = part[j]
        if (isName(col) && !(col.kind === 'word' && ['PRIMARY', 'INDEX', 'KEY', 'FOREIGN', 'CONSTRAINT', 'CHECK', 'PARTITION'].includes(col.upper))) actions.push({ kind: 'drop', column: canonicalSqlName(col.value) })
      } else if (kw === 'ALTER' && part[j]?.upper !== 'INDEX' && part[j]?.upper !== 'CONSTRAINT') {
        if (part[j]?.upper === 'COLUMN') j++
        const col = part[j]
        if (isName(col)) actions.push({ kind: 'modify', column: canonicalSqlName(col.value) })
      }
    }
    if (actions.length === 0) return { kind: 'other', tables: [tableName], refs: [], issues }
    return { kind: 'ddl', type: 'ALTER_TABLE', ddl: { table: tableName, actions }, tables: [tableName], refs: [], issues }
  }
  return { kind: 'other', tables: [], refs: [], issues }
}

interface TableRef {
  readonly table: string
  readonly alias?: string
}

interface RefContext {
  readonly refs: SqlReference[]
  readonly issues: SqlIssue[]
  readonly known: ReadonlyMap<string, ReadonlySet<string>>
}

function resolveColumn(ctx: RefContext, rawQualifier: string | null, rawColumn: string, access: 'reads' | 'writes', tables: readonly TableRef[], line: number, skipNames?: ReadonlySet<string>): void {
  const column = canonicalSqlName(rawColumn)
  if (column === '' || column === '*') return
  if (rawQualifier === null && skipNames?.has(column) === true) return
  let candidates: string[]
  if (rawQualifier !== null) {
    const q = canonicalSqlName(rawQualifier)
    const found = tables.find(t => t.alias?.toLowerCase() === q || t.table === q)
    if (found === undefined) { ctx.issues.push({ kind: 'unknown_column_qualifier', detail: 'qualifier ' + rawQualifier + ' does not match a table in this statement', line }); return }
    candidates = [found.table]
  } else if (tables.length === 1) {
    candidates = [tables[0]!.table]
  } else if (tables.length > 1) {
    candidates = tables.map(t => t.table).filter(table => ctx.known.get(table)?.has(column) === true)
    if (candidates.length === 0) { ctx.issues.push({ kind: 'ambiguous_column', detail: 'unqualified column ' + column + ' matches no known column of the joined tables', line }); return }
    candidates = [...new Set(candidates)]
    if (candidates.length > 1) { ctx.issues.push({ kind: 'ambiguous_column', detail: 'unqualified column ' + column + ' exists in multiple joined tables', line }); return }
  } else {
    ctx.issues.push({ kind: 'unknown_table_for_column', detail: 'column ' + column + ' has no resolved table', line })
    return
  }
  for (const table of candidates) ctx.refs.push({ target: 'column', table, column, access })
}

function collectExprRefs(tokens: readonly SqlToken[], start: number, end: number, ctx: RefContext, tables: readonly TableRef[], skip?: ReadonlySet<number>, skipNames?: ReadonlySet<string>): void {
  let i = start
  while (i < end) {
    if (skip?.has(i) === true) { i++; continue }
    const t = tokens[i]!
    if (t.kind === 'dynamic') { ctx.issues.push({ kind: 'dynamic_identifier', detail: 'dynamic SQL expression {' + t.value + '} is not guessed as a column', line: t.line }); i++; continue }
    if (t.kind !== 'word' && t.kind !== 'quoted') { i++; continue }
    const upper = t.kind === 'word' ? t.upper : ''
    if (upper === 'AS') { i += 2; continue }
    if (upper === 'COLLATE') { i += 2; continue }
    if (upper !== '' && SQL_KEYWORDS.has(upper)) { i++; continue }
    const next = tokens[i + 1]
    if (next?.value === '(') { i++; continue }
    const parts: string[] = [t.value]
    let j = i
    while (j + 2 < end && tokens[j + 1]?.value === '.' && tokens[j + 2] !== undefined) {
      const part = tokens[j + 2]!
      if (part.kind !== 'word' && part.kind !== 'quoted') break
      parts.push(part.value)
      j += 2
    }
    if (j + 1 < end && tokens[j + 1]?.value === '(') { i = j + 1; continue }
    if (parts.length >= 2) resolveColumn(ctx, parts[parts.length - 2]!, parts[parts.length - 1]!, 'reads', tables, t.line, skipNames)
    else resolveColumn(ctx, null, parts[0]!, 'reads', tables, t.line, skipNames)
    i = j + 1
  }
}

function parseTableFactor(tokens: readonly SqlToken[], i: number, end: number, ctx: RefContext, consumed: Set<number>): { ref: TableRef | null; next: number } {
  const t = tokens[i]
  if (t === undefined || i >= end) return { ref: null, next: i }
  if (t.kind === 'dynamic') {
    ctx.issues.push({ kind: 'dynamic_table_name', detail: 'table name is dynamic: {' + t.value + '}', line: t.line })
    consumed.add(i)
    return { ref: null, next: i + 1 }
  }
  if (t.value === '(') {
    let depth = 0
    let j = i
    for (; j < end; j++) {
      if (tokens[j]!.value === '(') depth++
      else if (tokens[j]!.value === ')') { depth--; if (depth === 0) { j++; break } }
      consumed.add(j)
    }
    ctx.issues.push({ kind: 'subquery_or_derived_table', detail: 'derived tables/subqueries are not resolved to physical tables', line: t.line })
    return { ref: null, next: j }
  }
  if (!isName(t)) return { ref: null, next: i }
  let table = canonicalSqlName(t.value)
  let j = i + 1
  consumed.add(i)
  while (tokens[j]?.value === '.' && isName(tokens[j + 1])) {
    table = canonicalSqlName(tokens[j + 1]!.value)
    consumed.add(j); consumed.add(j + 1)
    j += 2
  }
  let alias: string | undefined
  if (tokens[j]?.upper === 'AS' && isName(tokens[j + 1]) && j + 1 < end) {
    consumed.add(j); consumed.add(j + 1)
    alias = tokens[j + 1]!.value
    j += 2
  } else if (isName(tokens[j]) && j < end) {
    consumed.add(j)
    alias = tokens[j]!.value
    j++
  }
  return { ref: { table, ...alias === undefined ? {} : { alias } }, next: j }
}

function readTables(tokens: readonly SqlToken[], start: number, end: number, ctx: RefContext, initialExpect: boolean): { tables: TableRef[]; consumed: Set<number> } {
  const tables: TableRef[] = []
  const consumed = new Set<number>()
  let expect = initialExpect
  let inCondition = false
  let i = start
  let depth = 0
  while (i < end) {
    const t = tokens[i]!
    if (t.value === '(') { depth++; i++; continue }
    if (t.value === ')') { depth--; i++; continue }
    if (depth !== 0) { i++; continue }
    if (expect) {
      const { ref, next } = parseTableFactor(tokens, i, end, ctx, consumed)
      if (ref !== null) tables.push(ref)
      expect = false
      inCondition = false
      i = next > i ? next : i + 1
      continue
    }
    if (t.upper === 'JOIN' || t.upper === 'STRAIGHT_JOIN') { expect = true; inCondition = false; i++; continue }
    if (t.value === ',' && !inCondition) { expect = true; i++; continue }
    if (['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'UNION', 'WINDOW', 'FOR', 'SET', 'VALUES', 'RETURNING'].includes(t.upper)) break
    if (t.upper === 'ON' || t.upper === 'USING') { inCondition = true; i++; continue }
    i++
  }
  return { tables, consumed }
}

function parseSelect(tokens: readonly SqlToken[], ctx: RefContext, start = 0, end = tokens.length): readonly string[] {
  let selectIdx = -1
  for (let i = start; i < end; i++) if (tokens[i]?.upper === 'SELECT') { selectIdx = i; break }
  if (selectIdx < 0) return []
  let depth = 0
  let fromIdx = -1
  for (let i = selectIdx + 1; i < end; i++) {
    const t = tokens[i]!
    if (t.value === '(') depth++
    else if (t.value === ')') depth--
    else if (depth === 0 && t.upper === 'FROM') { fromIdx = i; break }
  }
  let listEnd = fromIdx < 0 ? end : fromIdx
  depth = 0
  for (let i = selectIdx + 1; i < listEnd; i++) {
    const t = tokens[i]!
    if (t.value === '(') depth++
    else if (t.value === ')') depth--
    else if (depth === 0 && ['UNION', 'WHERE', 'GROUP', 'ORDER', 'LIMIT', 'FOR'].includes(t.upper)) { listEnd = i; break }
  }
  let listStart = selectIdx + 1
  while (listStart < listEnd && ['DISTINCT', 'DISTINCTROW', 'ALL', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'SQL_NO_CACHE', 'SQL_CALC_FOUND_ROWS'].includes(tokens[listStart]?.upper ?? '')) listStart++
  let tables: TableRef[] = []
  let consumed = new Set<number>()
  if (fromIdx >= 0) {
    const r = readTables(tokens, fromIdx + 1, end, ctx, true)
    tables = r.tables
    consumed = r.consumed
  }
  const seen = new Set<string>()
  for (const table of tables) if (!seen.has(table.table)) { seen.add(table.table); ctx.refs.push({ target: 'table', table: table.table, access: 'reads' }) }
  const starTables = new Set<string>()
  const selectAliases = new Set<string>()
  for (const item of splitTopLevel(tokens.slice(listStart, listEnd))) {
    if (item.length === 0) continue
    let expr = item
    depth = 0
    let asIdx = -1
    for (let k = 0; k < item.length; k++) {
      const tok = item[k]!
      if (tok.value === '(') depth++
      else if (tok.value === ')') depth--
      else if (depth === 0 && tok.upper === 'AS') { asIdx = k; break }
    }
    if (asIdx >= 0) {
      const alias = item[asIdx + 1]
      if (alias !== undefined) selectAliases.add(alias.value.toLowerCase())
      expr = item.slice(0, asIdx)
    } else if (item.length >= 2) {
      const last = item[item.length - 1]!
      const prev = item[item.length - 2]!
      if (((last.kind === 'word' && !SQL_KEYWORDS.has(last.upper)) || last.kind === 'quoted') && prev.value !== '.' && prev.value !== '::') {
        selectAliases.add(last.value.toLowerCase())
        expr = item.slice(0, -1)
      }
    }
    if (expr.some(t => t.value === '*')) {
      if (expr.length === 1 && expr[0]!.value === '*') {
        for (const table of tables) starTables.add(table.table)
      } else {
        const dot = expr.findIndex(t => t.value === '.')
        const before = dot > 0 ? expr[dot - 1] : undefined
        if (before !== undefined) {
          const found = tables.find(t => t.alias?.toLowerCase() === before.value.toLowerCase() || t.table === before.value.toLowerCase())
          if (found !== undefined) starTables.add(found.table)
          else ctx.issues.push({ kind: 'unknown_column_qualifier', detail: 'star qualifier ' + before.value + ' does not match a table in this statement', line: before.line })
        }
      }
      continue
    }
    collectExprRefs(expr, 0, expr.length, ctx, tables)
  }
  for (const table of starTables) {
    for (const col of ctx.known.get(table) ?? []) ctx.refs.push({ target: 'column', table, column: col, access: 'reads' })
  }
  if (fromIdx >= 0) collectExprRefs(tokens, fromIdx + 1, end, ctx, tables, consumed, selectAliases)
  return [...new Set(tables.map(t => t.table))]
}

function parseUpdate(tokens: readonly SqlToken[], ctx: RefContext): string[] {
  let start = 1
  while (['LOW_PRIORITY', 'IGNORE'].includes(tokens[start]?.upper ?? '')) start++
  let depth = 0
  let setIdx = -1
  let whereIdx = -1
  let orderIdx = -1
  let limitIdx = -1
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.value === '(') depth++
    else if (t.value === ')') depth--
    else if (depth === 0) {
      if (t.upper === 'SET' && setIdx < 0) setIdx = i
      else if (t.upper === 'WHERE' && whereIdx < 0) whereIdx = i
      else if (t.upper === 'ORDER' && orderIdx < 0) orderIdx = i
      else if (t.upper === 'LIMIT' && limitIdx < 0) limitIdx = i
    }
  }
  if (setIdx < 0) { ctx.issues.push({ kind: 'sql_syntax_error', detail: 'UPDATE without SET clause', line: tokens[0]?.line ?? 1 }); return [] }
  const r = readTables(tokens, start, setIdx, ctx, true)
  const tables = r.tables
  for (const table of tables) ctx.refs.push({ target: 'table', table: table.table, access: 'writes' })
  for (const table of tables.slice(1)) ctx.refs.push({ target: 'table', table: table.table, access: 'reads' })
  let assignmentsEnd = tokens.length
  for (const idx of [whereIdx, orderIdx, limitIdx]) if (idx >= 0 && idx < assignmentsEnd) assignmentsEnd = idx
  for (const part of splitTopLevel(tokens.slice(setIdx + 1, assignmentsEnd))) {
    depth = 0
    let eq = -1
    for (let k = 0; k < part.length; k++) {
      const t = part[k]!
      if (t.value === '(') depth++
      else if (t.value === ')') depth--
      else if (depth === 0 && t.value === '=') { eq = k; break }
    }
    if (eq <= 0) { ctx.issues.push({ kind: 'sql_syntax_error', detail: 'malformed UPDATE assignment', line: part[0]?.line ?? tokens[0]?.line ?? 1 }); continue }
    const lhs = part.slice(0, eq).filter(t => t.value !== '(' && t.value !== ')')
    const names = lhs.filter(t => t.kind === 'word' || t.kind === 'quoted')
    if (names.length === 0) { ctx.issues.push({ kind: 'sql_syntax_error', detail: 'UPDATE assignment has no column', line: part[0]?.line ?? tokens[0]?.line ?? 1 }); continue }
    const col = names[names.length - 1]!
    const qualifier = names.length >= 2 ? names[names.length - 2]!.value : null
    resolveColumn(ctx, qualifier, col.value, 'writes', tables, col.line)
    collectExprRefs(part, eq + 1, part.length, ctx, tables)
  }
  if (whereIdx >= 0) collectExprRefs(tokens, whereIdx + 1, tokens.length, ctx, tables)
  return tables.map(t => t.table)
}

function parseInsert(tokens: readonly SqlToken[], ctx: RefContext): string[] {
  let i = 1
  while (['LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY', 'IGNORE'].includes(tokens[i]?.upper ?? '')) i++
  if (tokens[i]?.upper === 'INTO') i++
  const consumed = new Set<number>()
  const parsed = parseTableFactor(tokens, i, tokens.length, ctx, consumed)
  if (parsed.ref === null) return []
  const table = parsed.ref.table
  ctx.refs.push({ target: 'table', table, access: 'writes' })
  let j = parsed.next
  let hasColumnList = false
  if (tokens[j]?.value === '(') {
    hasColumnList = true
    let depth = 0
    let close = -1
    for (let k = j; k < tokens.length; k++) {
      if (tokens[k]!.value === '(') depth++
      else if (tokens[k]!.value === ')') { depth--; if (depth === 0) { close = k; break } }
    }
    if (close < 0) { ctx.issues.push({ kind: 'sql_syntax_error', detail: 'unclosed INSERT column list', line: tokens[j]?.line ?? 1 }); return [table] }
    for (const part of splitTopLevel(tokens.slice(j + 1, close))) {
      const col = part.find(t => t.kind === 'word' || t.kind === 'quoted')
      if (col !== undefined) resolveColumn(ctx, null, col.value, 'writes', [parsed.ref], col.line)
    }
    j = close + 1
  }
  let depth = 0
  let selectIdx = -1
  let valuesIdx = -1
  let duplicateIdx = -1
  for (let k = j; k < tokens.length; k++) {
    const t = tokens[k]!
    if (t.value === '(') depth++
    else if (t.value === ')') depth--
    else if (depth === 0) {
      if (t.upper === 'SELECT' && selectIdx < 0 && valuesIdx < 0) selectIdx = k
      else if ((t.upper === 'VALUES' || t.upper === 'VALUE') && valuesIdx < 0) valuesIdx = k
      else if (t.upper === 'ON' && tokens[k + 1]?.upper === 'DUPLICATE') duplicateIdx = k
    }
  }
  if (selectIdx >= 0) {
    parseSelect(tokens, ctx, selectIdx, duplicateIdx >= 0 ? duplicateIdx : tokens.length)
  } else if (valuesIdx >= 0) {
    const end = duplicateIdx >= 0 ? duplicateIdx : tokens.length
    const local: RefContext = { refs: [], issues: ctx.issues, known: ctx.known }
    collectExprRefs(tokens, valuesIdx + 1, end, local, [parsed.ref])
    ctx.refs.push(...local.refs)
    if (!hasColumnList) for (const col of ctx.known.get(table) ?? []) ctx.refs.push({ target: 'column', table, column: col, access: 'writes' })
  } else if (!hasColumnList) {
    ctx.issues.push({ kind: 'unsupported_sql', detail: 'INSERT without column list, VALUES or SELECT is not analysed', line: tokens[0]?.line ?? 1 })
  }
  if (duplicateIdx >= 0) {
    let setIdx = -1
    for (let k = duplicateIdx; k < tokens.length; k++) if (tokens[k]?.upper === 'UPDATE') { setIdx = k; break }
    if (setIdx >= 0) {
      for (const part of splitTopLevel(tokens.slice(setIdx + 1))) {
        const eq = part.findIndex(t => t.value === '=')
        if (eq <= 0) continue
        const lhs = part.slice(0, eq).filter(t => t.kind === 'word' || t.kind === 'quoted')
        const col = lhs[lhs.length - 1]
        if (col !== undefined) resolveColumn(ctx, null, col.value, 'writes', [parsed.ref], col.line)
        collectExprRefs(part, eq + 1, part.length, ctx, [parsed.ref])
      }
    }
  }
  return [table]
}

function parseDelete(tokens: readonly SqlToken[], ctx: RefContext): string[] {
  let depth = 0
  let fromIdx = -1
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.value === '(') depth++
    else if (t.value === ')') depth--
    else if (depth === 0 && t.upper === 'FROM') { fromIdx = i; break }
  }
  if (fromIdx < 0) { ctx.issues.push({ kind: 'sql_syntax_error', detail: 'DELETE without FROM', line: tokens[0]?.line ?? 1 }); return [] }
  const r = readTables(tokens, fromIdx + 1, tokens.length, ctx, true)
  for (const table of r.tables) ctx.refs.push({ target: 'table', table: table.table, access: 'writes' })
  for (const table of r.tables) ctx.refs.push({ target: 'table', table: table.table, access: 'reads' })
  collectExprRefs(tokens, fromIdx + 1, tokens.length, ctx, r.tables, r.consumed)
  return r.tables.map(t => t.table)
}

export function parseMysqlSql(sql: string, known: ReadonlyMap<string, ReadonlySet<string>> = new Map()): ParsedSql {
  const tokens = tokenizeMysqlSql(sql)
  const issues: SqlIssue[] = []
  // An unterminated string, quoted identifier or block comment swallows the rest of the input.
  // Tokenizing alone would still yield a plausible prefix (and therefore plausible-looking
  // columns), so reject the statement before any refs are derived from it.
  const malformed = splitMysqlStatements(sql).find(segment => segment.malformed)
  if (malformed !== undefined) {
    issues.push({ kind: 'sql_syntax_error', detail: 'unterminated SQL string, quoted identifier or block comment', line: malformed.startLine })
    return { kind: 'invalid', tables: [], refs: [], issues }
  }
  if (tokens.length === 0) return { kind: 'other', tables: [], refs: [], issues }
  if (!topLevelParensBalanced(tokens)) { issues.push({ kind: 'sql_syntax_error', detail: 'unbalanced parentheses', line: tokens[0]!.line }); return { kind: 'invalid', tables: [], refs: [], issues } }
  const first = tokens[0]!.upper
  if (first === 'CREATE' || first === 'ALTER') {
    const ddl = parseDdl(tokens, issues)
    if (ddl.kind !== 'other' || ddl.tables.length > 0) return ddl
  }
  if (['INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'SELECT'].includes(first)) {
    if (first === 'SELECT' && tokens.some(t => t.upper === 'UNION')) {
      const branches: SqlToken[][] = []
      let current: SqlToken[] = []
      let depth = 0
      for (const t of tokens) {
        if (t.value === '(') depth++
        else if (t.value === ')') depth--
        if (depth === 0 && t.upper === 'UNION') { branches.push(current); current = []; continue }
        if (current.length === 0 && ['ALL', 'DISTINCT'].includes(t.upper)) continue
        current.push(t)
      }
      if (current.length > 0) branches.push(current)
      if (branches.length > 1) {
        const refs: SqlReference[] = []
        const tables: string[] = []
        for (const branch of branches) {
          const local: RefContext = { refs, issues, known }
          tables.push(...parseSelect(branch, local))
        }
        return { kind: 'dml', type: 'SELECT', tables: [...new Set(tables)], refs, issues }
      }
    }
    const ctx: RefContext = { refs: [], issues, known }
    let tables: string[] = []
    if (first === 'SELECT') tables = [...parseSelect(tokens, ctx)]
    else if (first === 'UPDATE') tables = parseUpdate(tokens, ctx)
    else if (first === 'INSERT' || first === 'REPLACE') tables = parseInsert(tokens, ctx)
    else tables = parseDelete(tokens, ctx)
    return { kind: 'dml', type: first, tables, refs: ctx.refs, issues }
  }
  if (first === 'TRUNCATE') {
    let i = 1
    if (tokens[i]?.upper === 'TABLE') i++
    const t = tokens[i]
    if (isName(t)) { const table = canonicalSqlName(t.value); return { kind: 'dml', type: 'TRUNCATE', tables: [table], refs: [{ target: 'table', table, access: 'writes' }], issues } }
  }
  return { kind: 'other', tables: [], refs: [], issues }
}

/** Dialect plus optional known-column map for {@link parseSql}. */
export interface ParseSqlOptions {
  readonly dialect: SqlDialect
  readonly known?: ReadonlyMap<string, ReadonlySet<string>>
}

/**
 * Split a SQL script into statements. The optional dialect defaults to `mysql` so existing v1
 * callers keep their exact behaviour; `generic` uses the conservative common-subset lexer and
 * `postgres` uses the PostgreSQL lexer (dollar-quoted bodies, E-strings and nested comments
 * stay within one statement).
 */
export function splitSqlStatements(sql: string, dialect: SqlDialect = 'mysql'): readonly SqlSegment[] {
  if (dialect === 'generic') return splitGenericStatements(sql)
  if (dialect === 'postgres') return splitPostgresStatements(sql)
  return splitMysqlStatements(sql)
}

/**
 * Tokenize one SQL statement. The optional dialect defaults to `mysql` so existing v1 callers
 * keep their exact behaviour; `generic` recognises `?`, `:name`, `$n`, `#{...}` as parameters
 * and `${...}` as a dynamic fragment. `postgres` recognises `$n` and MyBatis `#{...}`/`${...}`
 * placeholders, quoted identifiers, dollar-quoted strings and PostgreSQL operators.
 */
export function tokenizeSql(sql: string, dialect: SqlDialect = 'mysql'): readonly SqlToken[] {
  if (dialect === 'generic') return tokenizeGenericSql(sql)
  if (dialect === 'postgres') return tokenizePostgresSql(sql)
  return tokenizeMysqlSql(sql)
}

/**
 * Parse one SQL statement for the requested dialect. `mysql` is field-for-field identical to the
 * v1 parser; `generic` only accepts the unambiguous common subset and returns zero refs for any
 * statement that records an issue; `postgres` accepts the documented PostgreSQL subset and also
 * returns zero refs for any statement that records an issue.
 */
export function parseSql(sql: string, options: ParseSqlOptions): ParsedSql {
  if (options.dialect === 'mysql') return parseMysqlSql(sql, options.known ?? new Map())
  if (options.dialect === 'generic') return parseGenericSql(sql, options.known ?? new Map())
  return parsePostgresSql(sql, options.known ?? new Map())
}
