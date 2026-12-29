import { describe, expect, it } from 'vitest'
import { parsePostgresSql, splitPostgresStatements, tokenizePostgresSql } from '../src/sql-dialects/postgres.ts'

function tokenView(sql: string): { kind: string; value: string; line: number }[] {
  return tokenizePostgresSql(sql).map(token => ({ kind: token.kind, value: token.value, line: token.line }))
}

function expectInvalid(sql: string, kind: string, detail: string, line = 1): void {
  const parsed = parsePostgresSql(sql)
  expect(parsed.kind).toBe('invalid')
  expect(parsed.tables).toEqual([])
  expect(parsed.refs).toEqual([])
  expect(parsed.issues).toContainEqual({ kind, detail, line })
}

describe('postgres lexer edge cases', () => {
  it('tracks line numbers across multiline block comments, dynamic fragments and placeholders', () => {
    expect(tokenView('/* a\nb */ SELECT x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT ${a\nb}, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'dynamic', value: 'a\nb', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT #{a\nb}, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'param', value: 'a\nb', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
  })

  it('reports unterminated dynamic fragments and parameter placeholders', () => {
    expectInvalid('SELECT ${oops', 'sql_syntax_error', 'unterminated dynamic fragment', 1)
    expectInvalid('SELECT 1\n${oops', 'sql_syntax_error', 'unterminated dynamic fragment', 2)
    expectInvalid('SELECT #{oops', 'sql_syntax_error', 'unterminated parameter placeholder', 1)
    expectInvalid('SELECT 1\n#{oops', 'sql_syntax_error', 'unterminated parameter placeholder', 2)
  })

  it('lexes terminated and unterminated dollar-quoted strings with line tracking', () => {
    expect(tokenView('SELECT $tag$ a\nb $tag$, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: ' a\nb ', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT $$body$$, x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: 'body', line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'word', value: 'x', line: 1 },
    ])
    expectInvalid('SELECT $tag$ a\nb', 'sql_syntax_error', 'unterminated dollar-quoted string', 1)
    expectInvalid('SELECT 1\n$tag$ a', 'sql_syntax_error', 'unterminated dollar-quoted string', 2)
  })

  it('flags unrecognized dollar signs while still emitting positional parameters', () => {
    expectInvalid('SELECT $ x', 'dialect_ambiguous_syntax', 'dollar sign is not a recognized parameter or dollar-quote delimiter', 1)
    expectInvalid('SELECT $abc def', 'dialect_ambiguous_syntax', 'dollar sign is not a recognized parameter or dollar-quote delimiter', 1)
    expect(tokenView('SELECT $ x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'symbol', value: '$', line: 1 },
      { kind: 'word', value: 'x', line: 1 },
    ])
    expect(tokenView('SELECT $1, $22 FROM t')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'param', value: '$1', line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'param', value: '$22', line: 1 },
      { kind: 'word', value: 'FROM', line: 1 },
      { kind: 'word', value: 't', line: 1 },
    ])
  })

  it('decodes every E-string escape, doubled quotes and escaped or literal newlines', () => {
    const escapes = 'a\\nb\\tc\\rd\\be\\ff\\\\g\\q'
    const decoded = 'a' + '\n' + 'b' + '\t' + 'c' + '\r' + 'd' + '\b' + 'e' + '\f' + 'f' + '\\' + 'g' + 'q'
    expect(tokenView("SELECT E'" + escapes + "', x")).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: decoded, line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'word', value: 'x', line: 1 },
    ])
    expect(tokenView("SELECT E'it''s', x")).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: "it's", line: 1 },
      { kind: 'symbol', value: ',', line: 1 },
      { kind: 'word', value: 'x', line: 1 },
    ])
    expect(tokenView("SELECT E'a\nb', x")).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: 'a\nb', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView("SELECT E'a\\\nb', x")).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: 'a\nb', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
  })

  it('reports E-strings unterminated at a trailing backslash or at end of input', () => {
    expect(tokenizePostgresSql("SELECT E'abc\\")[1]).toMatchObject({ kind: 'string', value: 'abc', line: 1 })
    expectInvalid("SELECT E'abc\\", 'sql_syntax_error', 'unterminated string literal', 1)
    expectInvalid("SELECT E'abc", 'sql_syntax_error', 'unterminated string literal', 1)
  })

  it('tracks newlines in ordinary strings and quoted identifiers', () => {
    expect(tokenView("SELECT 'a\nb', x")).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'string', value: 'a\nb', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expect(tokenView('SELECT "a\nb", x')).toEqual([
      { kind: 'word', value: 'SELECT', line: 1 },
      { kind: 'quoted', value: 'a\nb', line: 1 },
      { kind: 'symbol', value: ',', line: 2 },
      { kind: 'word', value: 'x', line: 2 },
    ])
    expectInvalid('SELECT "abc', 'sql_syntax_error', 'unterminated quoted identifier', 1)
  })

  it('tokenizes numeric forms with leading dots, decimals and exponents', () => {
    expect(tokenizePostgresSql('SELECT .5, 1.5, 1., 1e5, 2e+5, 3e-5, 4e, 5e+').map(token => [token.kind, token.value])).toEqual([
      ['word', 'SELECT'],
      ['number', '.5'],
      ['symbol', ','],
      ['number', '1.5'],
      ['symbol', ','],
      ['number', '1'],
      ['symbol', '.'],
      ['symbol', ','],
      ['number', '1e5'],
      ['symbol', ','],
      ['number', '2e+5'],
      ['symbol', ','],
      ['number', '3e-5'],
      ['symbol', ','],
      ['number', '4'],
      ['word', 'e'],
      ['symbol', ','],
      ['number', '5'],
      ['word', 'e'],
      ['symbol', '+'],
    ])
  })

  it('reports characters outside the PostgreSQL subset', () => {
    expectInvalid('SELECT @', 'dialect_ambiguous_syntax', 'character "@" is not part of the PostgreSQL SQL subset', 1)
    expectInvalid('SELECT 1\n= `', 'dialect_ambiguous_syntax', 'character "`" is not part of the PostgreSQL SQL subset', 2)
  })
})

describe('postgres splitter edge cases', () => {
  it('counts lines inside E-strings, escaped newlines and doubled quotes', () => {
    expect(splitPostgresStatements("SELECT E'a\\\nb'; SELECT 2")).toEqual([
      { text: "SELECT E'a\\\nb'", startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitPostgresStatements("SELECT E'it''s'; SELECT 2")).toEqual([
      { text: "SELECT E'it''s'", startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
  })

  it('counts lines inside ordinary strings and block comments', () => {
    expect(splitPostgresStatements("SELECT 'a\nb'; SELECT 2")).toEqual([
      { text: "SELECT 'a\nb'", startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitPostgresStatements('/* a\nb */ SELECT 1; SELECT 2')).toEqual([
      { text: '/* a\nb */ SELECT 1', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
  })

  it('skips balanced and reports unterminated dynamic fragments and placeholders', () => {
    expect(splitPostgresStatements('SELECT ${a}; SELECT 2')).toEqual([
      { text: 'SELECT ${a}', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitPostgresStatements('${a\nb}; SELECT 2')).toEqual([
      { text: '${a\nb}', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitPostgresStatements('SELECT 1; ${abc')).toEqual([
      { text: 'SELECT 1', startLine: 1, malformed: false },
      { text: '${abc', startLine: 1, malformed: true },
    ])
    expect(splitPostgresStatements('SELECT #{a}; SELECT 2')).toEqual([
      { text: 'SELECT #{a}', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitPostgresStatements('#{a\nb}; SELECT 2')).toEqual([
      { text: '#{a\nb}', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitPostgresStatements('SELECT 1; #{abc')).toEqual([
      { text: 'SELECT 1', startLine: 1, malformed: false },
      { text: '#{abc', startLine: 1, malformed: true },
    ])
  })

  it('handles dollar tags, positional parameters and unterminated dollar quotes', () => {
    expect(splitPostgresStatements('SELECT $abc def; SELECT 2')).toEqual([
      { text: 'SELECT $abc def', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitPostgresStatements('SELECT $1; SELECT 2')).toEqual([
      { text: 'SELECT $1', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitPostgresStatements('SELECT $$ x $$; SELECT 2')).toEqual([
      { text: 'SELECT $$ x $$', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitPostgresStatements('SELECT 1; $tag$ a\nb')).toEqual([
      { text: 'SELECT 1', startLine: 1, malformed: false },
      { text: '$tag$ a\nb', startLine: 1, malformed: true },
    ])
    expect(splitPostgresStatements('$tag$ a\nb $tag$; SELECT 2')).toEqual([
      { text: '$tag$ a\nb $tag$', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
  })
})

describe('postgres parse edge cases', () => {
  it('returns other for an empty statement', () => {
    expect(parsePostgresSql('')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
  })

  it('returns invalid with issues and no refs for lexer failures', () => {
    expectInvalid('SELECT @', 'dialect_ambiguous_syntax', 'character "@" is not part of the PostgreSQL SQL subset', 1)
    expectInvalid('SELECT $ tag', 'dialect_ambiguous_syntax', 'dollar sign is not a recognized parameter or dollar-quote delimiter', 1)
  })
})
