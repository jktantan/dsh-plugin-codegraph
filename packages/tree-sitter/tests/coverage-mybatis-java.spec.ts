import { describe, expect, it } from 'vitest'
import {
  annotationBoolean,
  annotationHasArgument,
  annotationString,
  parseAnnotations,
  scanJavaFile,
  tokenizeJava,
} from '../src/mybatis-java.ts'

describe('mybatis-java lexer and unescaping coverage', () => {
  it('tokenizes comments, strings, chars, numbers, symbols and text blocks', () => {
    const lines = [
      '// line comment',
      '/* block comment */',
      '@Ann(value = "a\\n\\t\\r\\b\\f\\u0041\\u12\\uZZ\\q\\"", other = \'\\n\', n = 123L, f = 1.5e3)',
      '"""text \\n block"""',
      '"tail\\',
    ]
    const tokens = tokenizeJava(lines.join('\n'))
    expect(tokens.map(t => t.kind)).toEqual(expect.arrayContaining(['word', 'string', 'char', 'number', 'symbol']))
    const strings = tokens.filter(t => t.kind === 'string')
    expect(strings.map(t => t.value)).toEqual([
      expect.stringContaining('A'),
      'text \n block',
      'tail',
    ])
    expect(strings[0]!.value).toBe('a\n\t\r\b\fAu12uZZq"')
    expect(tokens.filter(t => t.kind === 'char').map(t => t.value)).toEqual(['\\n'])
    expect(tokens.filter(t => t.kind === 'number').map(t => t.value)).toEqual(['123L', '1.5e3'])
    const symbols = tokens.filter(t => t.kind === 'symbol').map(t => t.value)
    expect(symbols).toEqual(expect.arrayContaining(['@', '(', ')', '=', ',']))
    expect(tokens[0]).toMatchObject({ kind: 'symbol', value: '@', line: 3, column: 0 })
    expect(tokens[1]).toMatchObject({ kind: 'word', value: 'Ann', line: 3, column: 1 })
  })

  it('tokenizes every two-char and single-char symbol', () => {
    const tokens = tokenizeJava(':: -> == != <= >= && || ++ -- += -= + - * / % ! < > = & | ^ ~ ? : . , ; ( ) { } [ ]')
    expect(tokens.every(t => t.kind === 'symbol')).toBe(true)
    expect(tokens.slice(0, 12).map(t => t.value)).toEqual(['::', '->', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-='])
    expect(tokens.slice(12).map(t => t.value)).toEqual(['+', '-', '*', '/', '%', '!', '<', '>', '=', '&', '|', '^', '~', '?', ':', '.', ',', ';', '(', ')', '{', '}', '[', ']'])
    // Unterminated block comment runs to EOF.
    expect(tokenizeJava('a /* never closed').map(t => t.value)).toEqual(['a'])
  })

  it('handles annotations with dotted names, args and @interface', () => {
    const tokens = tokenizeJava('@alpha.beta.Gamma(value = "x", flag = true) @interface Marker @Unclosed(x = 1')
    const parsed = parseAnnotations(tokens, 0)
    expect(parsed.annotations).toHaveLength(1)
    expect(parsed.annotations[0]).toMatchObject({ name: 'Gamma', line: 1 })
    expect(annotationString(parsed.annotations[0]!)).toEqual({ value: 'x', constant: false })
    expect(annotationBoolean(parsed.annotations[0]!, 'flag')).toBe(true)
    const atInterface = parseAnnotations(tokenizeJava('@interface Marker'), 0)
    expect(atInterface).toEqual({ annotations: [], next: 1 })
    const unclosed = parseAnnotations(tokenizeJava('@Unclosed(x = 1'), 0)
    expect(unclosed.annotations).toEqual([])
    expect(unclosed.next).toBe(tokenizeJava('@Unclosed(x = 1').length)
  })

  it('reads annotation strings and booleans with constants and argument shapes', () => {
    const ann = (src: string, index = 0) => parseAnnotations(tokenizeJava(src), 0).annotations[index]!
    expect(annotationString(ann('@A(value = "x" + "y")'))).toEqual({ value: 'xy', constant: false })
    expect(annotationString(ann('@A({"a", "b"})'))).toEqual({ value: 'a\nb', constant: false })
    expect(annotationString(ann('@A("x" + value + true + false)'))).toEqual({ value: 'x', constant: false })
    expect(annotationString(ann('@A(value = true)'))).toEqual({ value: null, constant: true })
    expect(annotationString(ann('@A(value = 1)'))).toEqual({ value: null, constant: true })
    expect(annotationString(ann('@A(name = "x")'))).toEqual({ value: null, constant: false })
    expect(annotationString(ann('@A(value = "a", other = "b")'), 'other')).toEqual({ value: 'b', constant: false })
    expect(annotationString(ann('@A'))).toEqual({ value: null, constant: false })

    expect(annotationBoolean(ann('@A(flag = true)'), 'flag')).toBe(true)
    expect(annotationBoolean(ann('@A(flag = false)'), 'flag')).toBe(false)
    expect(annotationBoolean(ann('@A(flag = "true")'), 'flag')).toBeUndefined()
    expect(annotationBoolean(ann('@A(flag = true false)'), 'flag')).toBeUndefined()
    expect(annotationBoolean(ann('@A(flag = nope)'), 'flag')).toBeUndefined()
    expect(annotationBoolean(ann('@A'), 'flag')).toBeUndefined()
    expect(annotationHasArgument(ann('@A(flag = true)'), 'flag')).toBe(true)
    expect(annotationHasArgument(ann('@A("x")'), 'flag')).toBe(false)
  })
})

describe('mybatis-java declaration scanner coverage', () => {
  it('scans packages, imports, annotations, fields and methods of a rich class', () => {
    const source = [
      'package com.demo;',
      'import java.util.List;',
      'import static java.util.Collections.emptyList;',
      'import com.demo.*;',
      'import ;',
      '',
      '@Deprecated',
      '@com.demo.Ann(value = "entity")',
      'public class Order<T extends Base<T>> extends Parent<X> implements A, B<C> permits D {',
      '  ;',
      '  private static final long serialVersionUID = 1L;',
      '  private transient String ignoredField;',
      '  static final String STATIC = "x";',
      '  @Ann("name") private String name = "a;b";',
      '  private java.util.Map<String, List<Order>> map = new java.util.HashMap<>();',
      '  private int[] ids = new int[]{1, 2};',
      '  private int[] vals = {1, 2};',
      '  private List<Order> orders = load(1, 2);',
      '  final String plain;',
      '  private void noop() { }',
      '  public static int add(final @Ann(value = (1)) int a, String b) { return a; }',
      '  abstract void abstractMethod();',
      '  public <T extends Comparable<T>> T pick(@Deprecated String s, java.util.List<T> xs) { return null; }',
      '  @Ann("m") void annotated(@Deprecated final String q) {}',
      '  void odd(String) {}',
      '  void noargs() {}',
      '  private void nested() { if (true) { int x = 1; } }',
      '  {',
      '    int blocked = 1;',
      '  }',
      '  class Inner extends Base { int y; }',
      '  enum Color { RED; }',
      '  interface Api { void x(); }',
      '  record Point(int x, int y) {}',
      '  Order() {}',
      '  void throwsy() throws Exception {}',
      '  Weird Ret weird() {}',
      '  void weird2(String & value) {}',
      '  void emptyType(:: x) {}',
      '  void arrayParam(String names[]) {}',
      '  Map<(String), Integer> weirdRet() {}',
      '  Foo Bar baz;',
      '  int x +;',
      '  int weird final;',
      '  void dangling()',
      '}',
      'class NoBody;',
      'class 123 { }',
      'class UnclosedGeneric extends Base<? extends { }',
      'class GenericHeader < { }',
      'class GenericClose < B { } >',
      'class Weird extends < { }',
      'class WildEnd extends Base<? { }',
      'class Permits extends A, permits B {}',
      'class NestedNoBody { class Inner; }',
      'class Wild extends Base<? super Foo, ? extends Bar<? super Baz>, Empty<>, Comma<, B, C>, Bad<123>, Space<E F>, Halt<H,>> {}',
      'interface OrderMapper extends BaseMapper<com.example.Order> {}',
      'interface NestedMapper extends BaseMapper<Outer.Inner> {}',
      'interface MapMapper extends BaseMapper<Map<String, Order>> {}',
      'interface OddMapper extends BaseMapper<Foo Bar> {}',
      'record Point(int x, int y) {}',
      'class IncompleteField { int bad }',
      'class DanglingParen { void broken( }',
      'class IncompleteInit { int x = 1 }',
      'class WeirdMember { () {} }',
      'class OpenOnly {',
    ].join('\n')
    const info = scanJavaFile('src/Order.java', source)
    expect(info.packageName).toBe('com.demo')
    expect(info.lineCount).toBe(source.split('\n').length)
    expect(info.imports).toEqual(['java.util.List', 'com.demo.*'])
    expect(info.tokens.length).toBeGreaterThan(0)

    const order = info.classes.find(c => c.name === 'Order')!
    expect(order.fqn).toBe('com.demo.Order')
    expect(order.kind).toBe('class')
    expect(order.annotations.map(a => a.name)).toEqual(['Deprecated', 'Ann'])
    expect(order.supertypes).toEqual([
      { name: 'Parent', typeArguments: [{ name: 'X', typeArguments: [] }] },
      { name: 'A', typeArguments: [] },
      { name: 'B', typeArguments: [{ name: 'C', typeArguments: [] }] },
    ])
    expect(order.fields.map(f => [f.name, f.typeName, f.line])).toEqual(expect.arrayContaining([
      ['name', 'String', 14],
      ['map', 'Map', 15],
      ['ids', null, 16],
      ['vals', null, 17],
      ['orders', 'List', 18],
      ['plain', 'String', 19],
    ]))
    expect(order.fields.map(f => f.name)).not.toContain('serialVersionUID')
    expect(order.fields.map(f => f.name)).not.toContain('ignoredField')
    expect(order.fields.map(f => f.name)).not.toContain('STATIC')
    expect(order.fields.find(f => f.name === 'name')!.annotations.map(a => a.name)).toEqual(['Ann'])

    const methods = Object.fromEntries(order.methods.map(m => [m.name, m]))
    expect(methods.noop).toMatchObject({ returnType: 'void', parameterTypes: [] })
    expect(methods.noop!.bodyStart).toBeGreaterThan(0)
    expect(methods.noop!.bodyEnd).toBe(methods.noop!.bodyStart)
    expect(methods.add).toMatchObject({ returnType: 'int', parameterTypes: ['int', 'String'] })
    expect(methods.abstractMethod).toMatchObject({ returnType: 'void', parameterTypes: [], bodyStart: null, bodyEnd: null })
    expect(methods.pick).toMatchObject({ returnType: 'T', parameterTypes: ['java.util.List<T>'] })
    expect(methods.annotated).toMatchObject({ returnType: 'void', parameterTypes: [] })
    expect(methods.odd).toMatchObject({ returnType: 'void', parameterTypes: [] })
    expect(methods.noargs).toMatchObject({ returnType: 'void', parameterTypes: [] })
    expect(methods.dangling).toMatchObject({ returnType: 'void', parameterTypes: [], bodyStart: null, bodyEnd: null })

    expect(methods.Order).toMatchObject({ returnType: null, parameterTypes: [] })
    expect(methods.weird2).toMatchObject({ returnType: 'void', parameterTypes: ['String'] })
    expect(methods.arrayParam).toMatchObject({ returnType: 'void', parameterTypes: ['String'] })

    const mapper = info.classes.find(c => c.name === 'OrderMapper')!
    expect(mapper.baseMapperEntity).toBe('com.example.Order')
    expect(info.classes.find(c => c.name === 'NestedMapper')!.baseMapperEntity).toBe('Outer.Inner')
    expect(info.classes.find(c => c.name === 'MapMapper')!.baseMapperEntity).toBe('Map')
    expect(info.classes.find(c => c.name === 'OddMapper')!.baseMapperEntity).toBe('Foo')
    expect(info.classes.some(c => c.name === 'Inner')).toBe(true)
    expect(info.classes.some(c => c.name === 'Point')).toBe(true)
  })
  it('scans a source with no package and a leading semicolon', () => {
    const info = scanJavaFile('Bare.java', '; class Bare {}')
    expect(info.packageName).toBe('')
    expect(info.classes.map(c => [c.name, c.fqn])).toEqual([['Bare', 'Bare']])
    const bare = scanJavaFile('NoPkg.java', 'class NoPkg {}')
    expect(bare.packageName).toBe('')
    expect(bare.classes.map(c => [c.name, c.fqn])).toEqual([['NoPkg', 'NoPkg']])
  })
})
