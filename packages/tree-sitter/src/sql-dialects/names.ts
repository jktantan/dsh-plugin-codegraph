/**
 * SQL identifier normalization shared by the dialect entry points and the mapping layer.
 * MySQL/generic fold every segment to lowercase; PostgreSQL keeps double-quoted segments' exact
 * case (with "" unescaped to one quote) while unquoted and legacy back-quoted segments fold.
 */
import type { SqlDialect } from '../sql-config.ts'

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
