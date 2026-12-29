import { describe, expect, it } from 'vitest'
import { canonicalSqlName } from '../src/sql-dialects/names.ts'

describe('canonicalSqlName', () => {
  it('folds MySQL and legacy quoting to lowercase last segments', () => {
    expect(canonicalSqlName('`Foo`.`Bar`')).toBe('bar')
    expect(canonicalSqlName('"Foo"."Bar"')).toBe('bar')
    expect(canonicalSqlName('  `MixedCase`  ')).toBe('mixedcase')
    expect(canonicalSqlName('"Foo".Bar')).toBe('bar')
    expect(canonicalSqlName('A B.C D')).toBe('c d')
  })

  it('keeps empty fallbacks when no segment remains', () => {
    expect(canonicalSqlName('""')).toBe('')
    expect(canonicalSqlName(' . ')).toBe('.')
    expect(canonicalSqlName('` `')).toBe(' ')
  })

  it('normalizes postgres names keeping double-quoted case', () => {
    expect(canonicalSqlName('   ', 'postgres')).toBe('')
    expect(canonicalSqlName(' . foo', 'postgres')).toBe('foo')
    expect(canonicalSqlName('foo..', 'postgres')).toBe('foo')
    expect(canonicalSqlName('foo bar', 'postgres')).toBe('foobar')
    expect(canonicalSqlName('"MixedCase"."Col"', 'postgres')).toBe('Col')
    expect(canonicalSqlName('"a""b"', 'postgres')).toBe('a"b')
    expect(canonicalSqlName('`Back`', 'postgres')).toBe('back')
    expect(canonicalSqlName('`Unclosed', 'postgres')).toBe('unclosed')
    expect(canonicalSqlName('a.b', 'postgres')).toBe('b')
    expect(canonicalSqlName('.', 'postgres')).toBe('.')
    expect(canonicalSqlName('..', 'postgres')).toBe('..')
    expect(canonicalSqlName('"Foo', 'postgres')).toBe('Foo')
  })
})
