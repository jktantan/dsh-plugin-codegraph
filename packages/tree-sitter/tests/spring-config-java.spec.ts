import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveWorkspace } from '../src/resolve.ts'
import { extractSpringConfigJavaBindings } from '../src/spring-config-java.ts'
import { walkAndExtract } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function extract(files: Record<string, string>, dropName?: string) {
  const root = await writeProject(files)
  roots.push(root)
  const walked = await walkAndExtract(root, {
    exclude: [], maxFileBytes: 2_000_000, maxFiles: 1000, concurrency: 1, languages: ['java'],
    engine: 'js', skipMinified: true, respectGitignore: false, reuseParsedCache: false, cacheVerify: 'stat',
  }, {} as never)
  const graph = resolveWorkspace(walked.files, 1700000000000)
  const nodes = dropName === undefined ? graph.nodes : graph.nodes.filter(n => n.name !== dropName)
  return { walked, nodes, result: extractSpringConfigJavaBindings(walked.auxiliarySources, nodes) }
}

const IMP_VALUE = 'import org.springframework.beans.factory.annotation.Value;'
const IMP_CP = 'import org.springframework.boot.context.properties.ConfigurationProperties;'
const IMP_BEAN = 'import org.springframework.context.annotation.Bean;'

describe('Spring configuration Java binding scanner', () => {
  it('J-01 accepts provable explicit imports and fully qualified names only', async () => {
    const { result } = await extract({
      'src/A.java': [
        'package demo;', IMP_VALUE + ' ' + IMP_CP,
        'public class A {',
        '  @Value("${a}") private String a;',
        '  @org.springframework.beans.factory.annotation.Value("${b}") private String b;',
        '}',
      ].join('\n'),
      'src/Wild.java': [
        'package demo;',
        'import org.springframework.beans.factory.annotation.*;',
        'public class Wild {',
        '  @Value("${wild}") private String wild;',
        '}',
      ].join('\n'),
      'src/Custom.java': [
        'package demo;',
        'public class Custom {',
        '  @Value("${custom}") private String custom;',
        '  @interface Value { String value(); }',
        '}',
      ].join('\n'),
    })
    expect(result.bindings.map(b => b.lookup).sort()).toEqual(['a', 'b'])
    expect(result.gaps).toEqual([])
  })

  it('J-02 maps @Value fields, methods, constructors and parameters but not classes, and CP only on class/record/@Bean methods', async () => {
    const { result, nodes } = await extract({
      'src/Targets.java': [
        'package demo;', IMP_VALUE + ' ' + IMP_CP + ' ' + IMP_BEAN,
        'public class Targets {',
        '  @Value("${f}") private String f;',
        '  @Value("${m}") void m(@Value("${mp}") String p) {}',
        '  @Value("${c}") Targets() {}',
        '  @Value("${bad.class}") class Inner {}',
        '}',
        '@ConfigurationProperties(prefix="cp") class Cp {}',
        '@ConfigurationProperties(prefix="rec") record Rec(String x) {}',
        '@ConfigurationProperties(prefix="iface") interface Iface {}',
        '@ConfigurationProperties(prefix="enum") enum En { X }',
        'class Holder {',
        '  @ConfigurationProperties(prefix="field") private Object p;',
        '  @Bean @ConfigurationProperties(prefix="bean") Object method() { return null; }',
        '  @ConfigurationProperties(prefix="plain") void plain() {}',
        '}',
      ].join('\n'),
      'src/Abstract.java': [
        'package demo;', IMP_VALUE,
        'public abstract class Abstract {',
        '  @Value("${abs}") abstract void run();',
        '}',
      ].join('\n'),
    })
    expect(result.bindings.map(b => [b.bindingKind, b.lookup, b.match]).sort()).toEqual([
      ['configuration-properties', 'bean', 'prefix'],
      ['configuration-properties', 'cp', 'prefix'],
      ['configuration-properties', 'rec', 'prefix'],
      ['value', 'abs', 'exact'],
      ['value', 'c', 'exact'],
      ['value', 'f', 'exact'],
      ['value', 'm', 'exact'],
      ['value', 'mp', 'exact'],
    ])
    expect(nodes.some(n => n.name === 'm' && n.kind === 'method')).toBe(true)
    expect(result.gaps.filter(g => g.kind === 'config_binding_unsupported')).toHaveLength(5)
  })

  it('J-02 reports a gap instead of guessing when the declaration node is absent', async () => {
    const { result } = await extract({
      'src/Missing.java': [
        'package demo;', IMP_VALUE,
        'public class Missing {',
        '  @Value("${missing}") private String field;',
        '}',
      ].join('\n'),
    }, 'field')
    expect(result.bindings).toEqual([])
    expect(result.gaps.map(g => g.kind)).toEqual(['config_binding_unsupported'])
  })

  it('J-03 accepts only literal string concatenation for @Value', async () => {
    const { result } = await extract({
      'src/Literals.java': [
        'package demo;', IMP_VALUE,
        'public class Literals {',
        '  static final String KEY = "${const}";',
        '  @Value("${a}") String a;',
        '  @Value(value="${b}") String b;',
        '  @Value("${c}" + "${d}") String cd;',
        '  @Value("plain") String plain;',
        '  @Value("#{1 + 2}") String spel;',
        '  @Value(KEY) String constant;',
        '  @Value(key()) String call;',
        '  @Value String empty;',
        '  @Value(other="${x}") String extra;',
        '  String key() { return "${call}"; }',
        '}',
      ].join('\n'),
    })
    expect(result.bindings.map(b => b.lookup).sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(result.gaps.map(g => g.kind)).toEqual(expect.arrayContaining(['config_binding_unsupported']))
    expect(result.gaps.every(g => g.kind === 'config_binding_unsupported')).toBe(true)
  })

  it('J-04 splits placeholders and keeps valid keys beside invalid ones', async () => {
    const { result } = await extract({
      'src/Placeholders.java': [
        'package demo;', IMP_VALUE,
        'public class Placeholders {',
        '  @Value("${one} ${two}") String multi;',
        '  @Value("${dup} ${dup}") String dup;',
        '  @Value("${app.port:8080}") String def;',
        '  @Value("${outer:${inner:1}}") String nested;',
        '  @Value("${good} ${bad key}") String mixed;',
        '  @Value("${unclosed") String broken;',
        '  @Value("${}") String empty;',
        '  @Value("${ Case.Key }") String spaced;',
        '}',
      ].join('\n'),
    })
    expect(result.bindings.map(b => b.lookup).sort()).toEqual(['app.port', 'dup', 'good', 'one', 'outer', 'two'])
    expect(result.gaps.map(g => g.kind)).toEqual(expect.arrayContaining(['config_placeholder_unsupported']))
  })

  it('J-05 validates prefix literals and ignores non-prefix attributes', async () => {
    const { result } = await extract({
      'src/Prefixes.java': [
        'package demo;', IMP_CP + ' ' + IMP_BEAN,
        'public class Prefixes {',
        '  @Bean @ConfigurationProperties(prefix="app.server") Object p1() { return null; }',
        '  @Bean @ConfigurationProperties("app.value") Object p2() { return null; }',
        '  @Bean @ConfigurationProperties(value="app.explicit", ignoreUnknownFields=false) Object p3() { return null; }',
        '  @ConfigurationProperties(prefix="app.both", value="app.value2") void p4() {}',
        '  @ConfigurationProperties void p5() {}',
        '  @ConfigurationProperties(prefix="") void p6() {}',
        '  @ConfigurationProperties(prefix="app..server") void p7() {}',
        '  @ConfigurationProperties(prefix="app server") void p8() {}',
        '  @ConfigurationProperties(prefix=CONST) void p9() {}',
        '  static final String CONST = "app.const";',
        '}',
      ].join('\n'),
    })
    expect(result.bindings.map(b => b.lookup).sort()).toEqual(['app.explicit', 'app.server', 'app.value'])
    expect(result.gaps.length).toBeGreaterThanOrEqual(6)
    expect(result.gaps.every(g => g.kind === 'config_binding_unsupported')).toBe(true)
  })
})