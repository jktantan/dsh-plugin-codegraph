import { describe, expect, it } from 'vitest'
import { extractSpringConfigJavaBindings, type SpringBindingNode } from '../src/spring-config-java.ts'
import type { MyBatisSource } from '../src/mybatis.ts'

const IMP_VALUE = 'import org.springframework.beans.factory.annotation.Value;'
const IMP_CP = 'import org.springframework.boot.context.properties.ConfigurationProperties;'
const IMP_BEAN = 'import org.springframework.context.annotation.Bean;'

function java(path: string, lines: string[] | string): MyBatisSource {
  return { path, language: 'java', text: Array.isArray(lines) ? lines.join('\n') : lines }
}

function node(id: string, kind: string, name: string, path: string, startLine: number, endLine = startLine): SpringBindingNode {
  return { id, kind, name, filePath: path, startLine, endLine }
}

function run(sources: MyBatisSource[], nodes: SpringBindingNode[] = []) {
  return extractSpringConfigJavaBindings(sources, nodes)
}

describe('Spring Java configuration coverage', () => {
  it('handles annotation argument edge cases, prefixes, missing nodes and findNode ordering', () => {
    const path = 'src/Args.java'
    const lines = [
      IMP_VALUE,
      IMP_CP,
      'class Args {',
      '  @Value(value=) String emptyValue;',
      '  @Value("a" "b") String even;',
      '  @Value("a" "b" "c") String noPlus;',
      '  @Value(,) String emptyPart;',
      '  @Value("a", "b") String twoPos;',
      '  @Value(prefix="p") String namedPrefix;',
      '  @Value("${one}") String ok;',
      '  @Value("${one}") String missingNode;',
      '}',
      '@ConfigurationProperties(,) class CpNull {}',
      '@ConfigurationProperties("a", "b") class CpDupPos {}',
      '@ConfigurationProperties(prefix="a", prefix="b") class CpDupPrefix {}',
      '@ConfigurationProperties(value="a", value="b") class CpDupValue {}',
      '@ConfigurationProperties(prefix="app._") class CpBadSegment {}',
      '@ConfigurationProperties(prefix="good") class CpGood {}',
      '@ConfigurationProperties(prefix="gone") class CpGone {}',
    ]
    const nodes = [
      node('wide', 'field', 'ok', path, 10, 18),
      node('short-late', 'field', 'ok', path, 10, 12),
      node('short-early', 'field', 'ok', path, 9, 11),
      node('cp-good', 'class', 'CpGood', path, 18),
    ]
    const result = run([java(path, lines)], nodes)
    expect(result.bindings).toEqual([
      { sourceNodeId: 'short-early', filePath: path, line: 10, column: 2, bindingKind: 'value', lookup: 'one', match: 'exact' },
      { sourceNodeId: 'cp-good', filePath: path, line: 18, column: 0, bindingKind: 'configuration-properties', lookup: 'good', match: 'prefix' },
    ])
    expect(result.gaps.every(g => g.kind === 'config_binding_unsupported')).toBe(true)
    expect(result.gaps.map(g => g.line)).toEqual([4, 5, 6, 7, 8, 9, 11, 13, 14, 15, 16, 17, 19])
  })

  it('deduplicates repeated source gaps and covers all sorted source comparisons', () => {
    const bad = [IMP_VALUE, '@Value("${x}") class Bad {}']
    const result = run([
      java('src/z/Bad.java', bad),
      java('src/a/Bad.java', bad),
      java('src/a/Bad.java', bad),
      { path: 'src/ignore.txt', language: 'text', text: '@Value("${x}") class Bad {}' },
    ])
    expect(result.bindings).toEqual([])
    expect(result.gaps.map(g => [g.kind, g.filePath, g.line, g.column])).toEqual([
      ['config_binding_unsupported', 'src/a/Bad.java', 2, 0],
      ['config_binding_unsupported', 'src/z/Bad.java', 2, 0],
    ])
  })

  it('covers malformed, generic, unclosed and annotation-only type declarations', () => {
    const trailingPath = 'src/trailing.java'
    const result = run([
      java('src/a1.java', '@'),
      java('src/a2.java', [IMP_VALUE, '@Value("x"']),
      java('src/a3.java', 'import .; class X {}'),
      java('src/a4.java', 'class Empty { ;; }'),
      java('src/a5.java', 'class Generic<T> {}'),
      java('src/a6.java', 'class NoBody;'),
      java('src/a7.java', 'class Open'),
      java('src/a8.java', 'class Unclosed {'),
      java('src/a9.java', 'class InnerOpen { {'),
      java('src/a10.java', 'class Block { { int a; } }'),
      java('src/a11.java', [IMP_VALUE, 'class AnnotatedBlock {', '  @Value("${b}") { int a; }', '}']),
      java('src/a12.java', [IMP_VALUE, 'class MethodUnclosed { void m() {']),
      java('src/a13.java', [IMP_VALUE, 'class Trailing {', '  @Value("${x}")', '}']),
      java(trailingPath, [IMP_VALUE, '@Value("${tail}")']),
      java('src/statement.java', 'foo bar'),
      java('src/annotatedStatement.java', [IMP_VALUE, '@Value("${top}") foo bar;']),
    ])
    expect(result.bindings).toEqual([])
    expect(result.gaps.map(g => [g.filePath, g.line, g.column, g.kind]).sort()).toEqual([
      ['src/a11.java', 3, 2, 'config_binding_unsupported'],
      ['src/a13.java', 3, 2, 'config_binding_unsupported'],
      ['src/annotatedStatement.java', 2, 0, 'config_binding_unsupported'],
      [trailingPath, 2, 0, 'config_binding_unsupported'],
    ].sort())
  })

  it('covers parameter annotations, malformed parameters and method bodies', () => {
    const path = 'src/Methods.java'
    const lines = [
      IMP_VALUE, IMP_CP, IMP_BEAN,
      'class Methods {',
      '  @Value("${m}") void m(@ConfigurationProperties(prefix="p") String cp, @Bean String bean, @Other String other, @Value("${mp}") String val, @) { }',
      '  @Value("${semi}") void semi();',
      '  @Value("${nosemi}") void nosemi()',
      '  int [] () { }',
      '  int [ foo(bar) ] baz;',
      '  List<String> generic;',
      '}',
    ]
    const nodes = [
      node('m-node', 'method', 'm', path, 5),
      node('semi-node', 'method', 'semi', path, 6),
    ]
    const result = run([java(path, lines)], nodes)
    expect(result.bindings.map(b => [b.sourceNodeId, b.lookup, b.match])).toEqual([
      ['m-node', 'm', 'exact'],
      ['m-node', 'mp', 'exact'],
      ['semi-node', 'semi', 'exact'],
    ])
    expect(result.gaps.map(g => [g.line, g.column, g.kind])).toEqual([
      [5, 24, 'config_binding_unsupported'],
      [7, 2, 'config_binding_unsupported'],
    ])
  })

  it('covers field declarations, initializers, blocks and missing names', () => {
    const path = 'src/Fields.java'
    const lines = [
      IMP_VALUE,
      'class Fields {',
      '  @Value("${f}") String field = foo(1) + new int[]{2} + list[0];',
      '  @Value("${p}") private = 1;',
      '  @Value("${brace}") String brace { }',
      '  @Value("${nosemi}") String nosemi',
      '}',
      'class UnclosedField { @Value("${x}") String f {',
    ]
    const nodes = [node('field-node', 'field', 'field', path, 3)]
    const result = run([java(path, lines)], nodes)
    expect(result.bindings).toEqual([
      { sourceNodeId: 'field-node', filePath: path, line: 3, column: 2, bindingKind: 'value', lookup: 'f', match: 'exact' },
    ])
    expect(result.gaps.map(g => [g.line, g.column, g.kind])).toEqual([
      [4, 2, 'config_binding_unsupported'],
      [5, 2, 'config_binding_unsupported'],
      [6, 2, 'config_binding_unsupported'],
      [8, 22, 'config_binding_unsupported'],
    ])
  })

  it('reports unhandled local Spring annotations and skips malformed ones', () => {
    const path = 'src/Local.java'
    const lines = [
      IMP_VALUE, IMP_CP,
      'class Local {',
      '  void m() {',
      '    @Value("${local}")',
      '    String x = "y";',
      '    @ConfigurationProperties(prefix="localp")',
      '    Object y = null;',
      '    @Other',
      '    Object z = null;',
      '    @;',
      '  }',
      '}',
    ]
    const result = run([java(path, lines)])
    expect(result.bindings).toEqual([])
    expect(result.gaps.map(g => [g.line, g.column, g.kind])).toEqual([
      [5, 4, 'config_binding_unsupported'],
      [7, 4, 'config_binding_unsupported'],
    ])
  })

  it('skips top-level annotation type declarations without looping and keeps scanning later classes', () => {
    const path = 'src/AnnotationType.java'
    const result = run([java(path, [
      IMP_VALUE,
      '@interface Ann {',
      '  String value() default "x";',
      '  class Nested { void m() { if (true) { } } }',
      '}',
      'class After {',
      '  @Value("${after}") String field;',
      '}',
    ])], [node('after-node', 'field', 'field', path, 7)])
    expect(result.gaps).toEqual([])
    expect(result.bindings).toEqual([
      { sourceNodeId: 'after-node', filePath: path, line: 7, column: 2, bindingKind: 'value', lookup: 'after', match: 'exact' },
    ])
  })
})
