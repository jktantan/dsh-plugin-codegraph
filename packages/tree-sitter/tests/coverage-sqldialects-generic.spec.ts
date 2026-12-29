import { describe, expect, it } from 'vitest'
import { parseGenericSql, splitGenericStatements, tokenizeGenericSql } from '../src/sql-dialects/generic.ts'

describe('generic lexer edge cases', () => {
  it('handles comments, nested comments and multiline block comments', () => {
    const nested = parseGenericSql('SELECT 1 /* outer /* inner */ still */')
    expect(nested.kind).toBe('invalid')
    expect(nested.tables).toEqual([])
    expect(nested.issues).toContainEqual({ kind: 'dialect_ambiguous_syntax', detail: 'nested block comments are dialect-specific', line: 1 })
    const tokens = tokenizeGenericSql('/* a\nb */ SELECT x')
    expect(tokens.map(t => [t.kind, t.value, t.line])).toEqual([['word', 'SELECT', 2], ['word', 'x', 2]])
    const unterminated = parseGenericSql('SELECT 1 /* never closed')
    expect(unterminated.kind).toBe('invalid')
    expect(unterminated.issues).toContainEqual({ kind: 'sql_syntax_error', detail: 'unterminated block comment', line: 1 })
    const slash = tokenizeGenericSql('/* a/b */ SELECT y')
    expect(slash.map(t => t.value)).toEqual(['SELECT', 'y'])
    const nestedUnterminated = parseGenericSql('SELECT 1 /* a /* b */')
    expect(nestedUnterminated.issues.map(i => i.detail)).toEqual(['nested block comments are dialect-specific', 'unterminated block comment'])
  })

  it('tokenizes dynamic fragments and MyBatis placeholders across lines', () => {
    const tokens = tokenizeGenericSql('SELECT ${a\nb}, #{p\nq} FROM t')
    expect(tokens.map(t => [t.kind, t.value, t.line])).toEqual([
      ['word', 'SELECT', 1],
      ['dynamic', 'a\nb', 2],
      ['symbol', ',', 2],
      ['param', 'p\nq', 3],
      ['word', 'FROM', 3],
      ['word', 't', 3],
    ])
    const unterminatedDynamic = parseGenericSql('SELECT ${oops')
    expect(unterminatedDynamic.kind).toBe('invalid')
    expect(unterminatedDynamic.issues).toContainEqual({ kind: 'sql_syntax_error', detail: 'unterminated dynamic fragment', line: 1 })
    const unterminatedParam = parseGenericSql('SELECT #{oops')
    expect(unterminatedParam.kind).toBe('invalid')
    expect(unterminatedParam.issues).toContainEqual({ kind: 'sql_syntax_error', detail: 'unterminated parameter placeholder', line: 1 })
  })

  it('recognizes := as a symbol', () => {
    const tokens = tokenizeGenericSql('a := b')
    expect(tokens.map(t => [t.kind, t.value])).toEqual([['word', 'a'], ['symbol', ':='], ['word', 'b']])
  })

  it('reports backslash escapes and handles multiline string literals', () => {
    const escaped = parseGenericSql("SELECT 'a\\nb'")
    expect(escaped.kind).toBe('invalid')
    expect(escaped.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'backslash escapes in string literals are dialect-specific', line: 1 }])
    const tokens = tokenizeGenericSql("SELECT 'a\nb', x")
    expect(tokens.map(t => [t.kind, t.value, t.line])).toEqual([
      ['word', 'SELECT', 1],
      ['string', 'a\nb', 2],
      ['symbol', ',', 2],
      ['word', 'x', 2],
    ])
    const doubled = tokenizeGenericSql("SELECT 'it''s'")
    expect(doubled[1]).toMatchObject({ kind: 'string', value: "it's" })
    const unterminated = parseGenericSql("SELECT 'oops")
    expect(unterminated.kind).toBe('invalid')
    expect(unterminated.issues).toContainEqual({ kind: 'sql_syntax_error', detail: 'unterminated string literal', line: 1 })
  })

  it('handles quoted identifiers with doubled quotes, multiline content and EOF', () => {
    const tokens = tokenizeGenericSql('SELECT "a""b", `c``d`, "e\nf"')
    expect(tokens.map(t => [t.kind, t.value, t.line])).toEqual([
      ['word', 'SELECT', 1],
      ['quoted', 'a"b', 1],
      ['symbol', ',', 1],
      ['quoted', 'c`d', 1],
      ['symbol', ',', 1],
      ['quoted', 'e\nf', 2],
    ])
    const multiline = tokenizeGenericSql('"e\nf" x')
    expect(multiline.map(t => [t.kind, t.value, t.line])).toEqual([['quoted', 'e\nf', 2], ['word', 'x', 2]])
    const unterminatedDouble = parseGenericSql('SELECT "oops')
    expect(unterminatedDouble.kind).toBe('invalid')
    expect(unterminatedDouble.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'double-quoted identifiers or strings are dialect-specific; generic accepts unquoted identifiers only', line: 1 }])
    const unterminatedBacktick = parseGenericSql('SELECT `oops')
    expect(unterminatedBacktick.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'backtick-quoted identifiers are MySQL-specific', line: 1 }])
  })

  it('lexes numeric literals and reports dialect-specific forms', () => {
    expect(tokenizeGenericSql('SELECT 1.23, 1., 42').map(t => [t.kind, t.value])).toEqual([
      ['word', 'SELECT'], ['number', '1.23'], ['symbol', ','], ['number', '1'], ['symbol', '.'], ['symbol', ','], ['number', '42'],
    ])
    expect(tokenizeGenericSql('SELECT 1e5, 2e+5, 3e-5').map(t => t.value)).toEqual(['SELECT', '1e5', ',', '2e+5', ',', '3e-5'])
    const noDigits = parseGenericSql('SELECT 1e')
    expect(noDigits.kind).toBe('invalid')
    expect(noDigits.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'non-decimal numeric literals are dialect-specific', line: 1 }])
    const signedNoDigits = parseGenericSql('SELECT 1e+')
    expect(signedNoDigits.issues.map(i => i.detail)).toEqual(['non-decimal numeric literals are dialect-specific'])
    const nonDecimal = parseGenericSql('SELECT 123abc')
    expect(nonDecimal.kind).toBe('invalid')
    expect(nonDecimal.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'non-decimal numeric literals are dialect-specific', line: 1 }])
    expect(tokenizeGenericSql('SELECT 123abc').map(t => [t.kind, t.value])).toEqual([
      ['word', 'SELECT'], ['number', '123abc'],
    ])
  })

  it('handles hint comments, hash comments, parameters and dollar prefixes', () => {
    expect(tokenizeGenericSql('\nSELECT 1')[0]).toMatchObject({ kind: 'word', value: 'SELECT', line: 2 })
    const executable = parseGenericSql('SELECT 1 /*! hint */')
    expect(executable.kind).toBe('invalid')
    expect(executable.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'MySQL executable comments /*! ... */ are dialect-specific', line: 1 }])
    const hint = parseGenericSql('SELECT 1 /*+ hint */')
    expect(hint.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'optimizer hints /*+ ... */ are dialect-specific', line: 1 }])
    const hash = tokenizeGenericSql('SELECT 1 # comment\nFROM t')
    expect(hash.map(t => [t.value, t.line])).toEqual([['SELECT', 1], ['1', 1], ['FROM', 2], ['t', 2]])
    const hashOnly = parseGenericSql('SELECT 1 # trailing')
    expect(hashOnly.kind).toBe('invalid')
    expect(hashOnly.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: '# comments or operators are not in the generic SQL common subset', line: 1 }])
    expect(tokenizeGenericSql('a ? b :name_1 c').map(t => [t.kind, t.value])).toEqual([
      ['word', 'a'], ['param', '?'], ['word', 'b'], ['param', ':name_1'], ['word', 'c'],
    ])
    expect(tokenizeGenericSql('a::b := c').map(t => [t.kind, t.value])).toEqual([
      ['word', 'a'], ['symbol', '::'], ['word', 'b'], ['symbol', ':='], ['word', 'c'],
    ])
    expect(tokenizeGenericSql('SELECT $1, $12').map(t => [t.kind, t.value])).toEqual([
      ['word', 'SELECT'], ['param', '$1'], ['symbol', ','], ['param', '$12'],
    ])
    expect(tokenizeGenericSql('SELECT $x').map(t => [t.kind, t.value])).toEqual([
      ['word', 'SELECT'], ['symbol', '$'], ['word', 'x'],
    ])
    const dollar = parseGenericSql('SELECT $x')
    expect(dollar.kind).toBe('invalid')
    expect(dollar.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'dollar-quoted or dollar-prefixed syntax is dialect-specific', line: 1 }])
    expect(tokenizeGenericSql('SELECT :').length).toBeGreaterThan(0)
    const colon = parseGenericSql('SELECT :')
    expect(colon.kind).toBe('invalid')
    expect(colon.issues.map(i => i.detail)).toEqual(['character ":" is not part of the generic SQL common subset'])
    expect(tokenizeGenericSql('SELECT 1e52').map(t => [t.kind, t.value])).toEqual([['word', 'SELECT'], ['number', '1e52']])
  })

  it('reports illegal characters and supports symbol operators', () => {
    const illegal = parseGenericSql('SELECT @x FROM t')
    expect(illegal.kind).toBe('invalid')
    expect(illegal.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'character "@" is not part of the generic SQL common subset', line: 1 }])
    expect(tokenizeGenericSql('a >= b <= c <> d != e || f && g << h >> i -> j').map(t => t.value)).toEqual([
      'a', '>=', 'b', '<=', 'c', '<>', 'd', '!=', 'e', '||', 'f', '&&', 'g', '<<', 'h', '>>', 'i', '->', 'j',
    ])
  })
})

describe('generic statement splitter', () => {
  it('splits on semicolons and tracks lines and malformed placeholders', () => {
    expect(splitGenericStatements('SELECT 1; SELECT 2')).toEqual([
      { text: 'SELECT 1', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitGenericStatements('SELECT 1;;  ; SELECT 2').map(s => s.text)).toEqual(['SELECT 1', 'SELECT 2'])
    expect(splitGenericStatements('#{a\nb}; SELECT 2')).toEqual([
      { text: '#{a\nb}', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 2, malformed: false },
    ])
    expect(splitGenericStatements('SELECT 1; #{abc')).toEqual([
      { text: 'SELECT 1', startLine: 1, malformed: false },
      { text: '#{abc', startLine: 1, malformed: true },
    ])
    expect(splitGenericStatements('SELECT ${a}; SELECT 2').map(s => s.text)).toEqual(['SELECT ${a}', 'SELECT 2'])
    expect(splitGenericStatements('${a\nb}; SELECT 2')[1]).toEqual({ text: 'SELECT 2', startLine: 2, malformed: false })
    expect(splitGenericStatements('SELECT 1; ${abc').at(-1)).toEqual({ text: '${abc', startLine: 1, malformed: true })
  })

  it('handles nested, multiline and unterminated block comments', () => {
    expect(splitGenericStatements('/* a\n/* b */ c */ SELECT 1; SELECT 2')[1]).toEqual({ text: 'SELECT 2', startLine: 2, malformed: false })
    expect(splitGenericStatements('/* a\nb */ SELECT 1; SELECT 2')[1]).toEqual({ text: 'SELECT 2', startLine: 2, malformed: false })
    expect(splitGenericStatements('SELECT 1; /* unterminated').at(-1)).toEqual({ text: '/* unterminated', startLine: 1, malformed: true })
    expect(splitGenericStatements('SELECT 1; /* unterminated')).toHaveLength(2)
    expect(splitGenericStatements('SELECT 1; /* unterminated /* nested */').at(-1)?.malformed).toBe(true)
    expect(splitGenericStatements('/* only comment */ SELECT 1')[0]).toEqual({ text: '/* only comment */ SELECT 1', startLine: 1, malformed: false })
  })

  it('handles quotes with escapes, newlines and unterminated literals', () => {
    expect(splitGenericStatements("SELECT 'a\nb'; SELECT 2")[1]).toEqual({ text: 'SELECT 2', startLine: 2, malformed: false })
    expect(splitGenericStatements("SELECT 'a''b'; SELECT 2")[1]).toEqual({ text: 'SELECT 2', startLine: 1, malformed: false })
    expect(splitGenericStatements('SELECT "a""b"; SELECT 2')[1]).toEqual({ text: 'SELECT 2', startLine: 1, malformed: false })
    expect(splitGenericStatements('SELECT `a``b\nc`; SELECT 2')[1]).toEqual({ text: 'SELECT 2', startLine: 2, malformed: false })
    expect(splitGenericStatements("SELECT 1; 'oops").at(-1)).toEqual({ text: "'oops", startLine: 1, malformed: true })
    expect(splitGenericStatements('SELECT 1; "oops').at(-1)?.malformed).toBe(true)
    expect(splitGenericStatements('SELECT 1; `oops').at(-1)?.malformed).toBe(true)
  })

  it('handles dollar-quoted regions and invalid tags', () => {
    expect(splitGenericStatements('$tag$ a\nb $tag$; SELECT 2')[1]).toEqual({ text: 'SELECT 2', startLine: 2, malformed: false })
    expect(splitGenericStatements('SELECT $$ x $$; SELECT 2').map(s => s.text)).toEqual(['SELECT $$ x $$', 'SELECT 2'])
    expect(splitGenericStatements('SELECT $1; SELECT 2').map(s => s.text)).toEqual(['SELECT $1', 'SELECT 2'])
    expect(splitGenericStatements('SELECT $ ; SELECT 2').map(s => s.text)).toEqual(['SELECT $', 'SELECT 2'])
    expect(splitGenericStatements('SELECT $abc def; SELECT 2').map(s => s.text)).toEqual(['SELECT $abc def', 'SELECT 2'])
    expect(splitGenericStatements('SELECT 1; $tag$ unterminated').at(-1)).toEqual({ text: '$tag$ unterminated', startLine: 1, malformed: true })
    expect(splitGenericStatements('SELECT 1; $tag$ unterminated')).toHaveLength(2)
    const unclosed = splitGenericStatements('SELECT 1;$tag$ a\nb')
    expect(unclosed[0]).toEqual({ text: 'SELECT 1', startLine: 1, malformed: false })
    expect(splitGenericStatements('$tag$ a\nb')).toEqual([{ text: '$tag$ a\nb', startLine: 1, malformed: true }])
  })

  it('skips line comments and trims leading and trailing whitespace', () => {
    expect(splitGenericStatements('SELECT 1; -- comment\n  SELECT 2')).toEqual([
      { text: 'SELECT 1', startLine: 1, malformed: false },
      { text: '-- comment\n  SELECT 2', startLine: 1, malformed: false },
    ])
    expect(splitGenericStatements('  SELECT 1  ;\n\n  SELECT 2  ')).toEqual([
      { text: 'SELECT 1', startLine: 1, malformed: false },
      { text: 'SELECT 2', startLine: 3, malformed: false },
    ])
    expect(splitGenericStatements('SELECT 1; # comment\n SELECT 2')[1]).toEqual({ text: '# comment\n SELECT 2', startLine: 1, malformed: false })
  })
})

describe('generic parse entry edge cases', () => {
  it('returns other for empty and comment-only input', () => {
    expect(parseGenericSql('')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
    expect(parseGenericSql('   -- just a comment')).toEqual({ kind: 'other', tables: [], refs: [], issues: [] })
  })

  it('rejects MySQL-only statements and unknown starts', () => {
    const replace = parseGenericSql('REPLACE INTO t VALUES (1)')
    expect(replace.kind).toBe('invalid')
    expect(replace.tables).toEqual([])
    expect(replace.issues).toEqual([{ kind: 'dialect_ambiguous_syntax', detail: 'REPLACE INTO is MySQL-specific', line: 1 }])
    const alter = parseGenericSql('ALTER VIEW v AS SELECT 1')
    expect(alter.kind).toBe('invalid')
    expect(alter.issues).toEqual([{ kind: 'unsupported_sql_statement', detail: 'ALTER statement is not supported by the generic SQL subset', line: 1 }])
    const unknown = parseGenericSql('GRANT SELECT ON t TO u')
    expect(unknown.kind).toBe('invalid')
    expect(unknown.issues).toEqual([{ kind: 'unsupported_sql_statement', detail: 'SQL statement shape GRANT is not supported by the generic SQL subset', line: 1 }])
  })

  it('reports unbalanced parentheses as invalid', () => {
    const unbalanced = parseGenericSql('SELECT (1')
    expect(unbalanced).toEqual({ kind: 'invalid', tables: [], refs: [], issues: [{ kind: 'sql_syntax_error', detail: 'unbalanced parentheses', line: 1 }] })
    expect(parseGenericSql('SELECT 1)')).toEqual({ kind: 'invalid', tables: [], refs: [], issues: [{ kind: 'sql_syntax_error', detail: 'unbalanced parentheses', line: 1 }] })
  })
})
