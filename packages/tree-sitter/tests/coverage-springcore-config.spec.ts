import { describe, expect, it } from 'vitest'
import type { MyBatisSource } from '../src/mybatis.ts'
import { extractSpringConfig } from '../src/spring-config.ts'
import type { SpringConfigDefinitionFact, SpringConfigDiscovery, SpringConfigGapFact } from '../src/spring-config-model.ts'
import type { SpringBindingNode } from '../src/spring-config-java.ts'

const NOW = 1_700_000_000_000

function def(overrides: Partial<SpringConfigDefinitionFact> = {}): SpringConfigDefinitionFact {
  return { key: 'app.name', filePath: 'a.yml', line: 1, column: 0, document: 0, ...overrides }
}

function gap(overrides: Partial<SpringConfigGapFact>): SpringConfigGapFact {
  return { kind: 'yaml_unsupported_construct', detail: 'detail', ...overrides }
}

function discovery(overrides: Partial<SpringConfigDiscovery> = {}): SpringConfigDiscovery {
  return { sources: [], definitions: [], gaps: [], ...overrides }
}

function javaSource(text: string, path = 'src/AppProps.java'): MyBatisSource {
  return { path, language: 'java', text }
}

function node(id: string, kind: string, name: string, startLine: number, endLine = startLine): SpringBindingNode {
  return { id, kind, name, filePath: 'src/AppProps.java', startLine, endLine }
}

describe('spring-config aggregation coverage', () => {
  it('sorts definitions on every tie-breaker and keeps the earliest definition as representative', () => {
    const pairs: SpringConfigDefinitionFact[][] = [
      [def({ filePath: 'b.yml' }), def({ filePath: 'a.yml' })],
      [def({ line: 2 }), def({ line: 1 })],
      [def({ column: 1 }), def({ column: 0 })],
      [def({ document: 1 }), def({ document: 0 })],
      [def({ key: 'b' }), def({ key: 'a' })],
      [def({ key: 'a', line: 1 }), def({ key: 'a', line: 2 })],
    ]
    const compare = (a: SpringConfigDefinitionFact, b: SpringConfigDefinitionFact): number =>
      a.filePath.localeCompare(b.filePath) || a.line - b.line || a.column - b.column || a.document - b.document || a.key.localeCompare(b.key)
    for (const pair of pairs) {
      for (const input of [pair, [...pair].reverse()]) {
        const result = extractSpringConfig(discovery({ definitions: input }), undefined, [], NOW)
        expect(result.facts.definitions).toEqual([...pair].sort(compare))
        const first = result.facts.definitions[0]!
        expect(result.nodes.find(item => item.name === first.key)?.filePath).toBe(first.filePath)
      }
    }
    const duplicate = def()
    const result = extractSpringConfig(discovery({ definitions: [duplicate, { ...duplicate }] }), [], [], NOW)
    expect(result.nodes).toHaveLength(1)
    expect(result.facts.definitions).toHaveLength(2)
  })

  it('sorts and deduplicates gaps across optional path, line and column, and across Java and discovery facts', () => {
    const pairs: SpringConfigGapFact[][] = [
      [gap({ kind: 'yaml_unsupported_construct', detail: 'z' }), gap({ kind: 'config_limit_exceeded', detail: 'a' })],
      [gap({ filePath: 'b.yml' }), gap({})],
      [gap({ filePath: 'a.yml', line: 2 }), gap({ filePath: 'a.yml' })],
      [gap({ filePath: 'a.yml', line: 2 }), gap({ filePath: 'a.yml', line: 1 })],
      [gap({ filePath: 'a.yml', line: 1, column: 2 }), gap({ filePath: 'a.yml', line: 1, column: 1 })],
      [gap({ filePath: 'a.yml', line: 1, column: 0, kind: 'config_limit_exceeded' }), gap({ filePath: 'a.yml', line: 1, column: 0 })],
    ]
    const compareOptional = (a: string | number | undefined, b: string | number | undefined): number => {
      if (a === undefined && b === undefined) return 0
      if (a === undefined) return 1
      if (b === undefined) return -1
      return a < b ? -1 : a > b ? 1 : 0
    }
    const compare = (a: SpringConfigGapFact, b: SpringConfigGapFact): number =>
      compareOptional(a.filePath, b.filePath) || compareOptional(a.line, b.line) || compareOptional(a.column, b.column)
      || a.kind.localeCompare(b.kind) || a.detail.localeCompare(b.detail)
    for (const pair of pairs) {
      for (const input of [pair, [...pair].reverse()]) {
        const result = extractSpringConfig(discovery({ gaps: input }), [], [], NOW)
        expect(result.facts.gaps).toEqual([...pair].sort(compare))
      }
    }
    const first = gap({ filePath: 'a.yml', line: 1, column: 2, detail: 'same' })
    const duplicate = gap({ filePath: 'a.yml', line: 1, column: 2, detail: 'other' })
    const deduped = extractSpringConfig(discovery({ gaps: [first, duplicate] }), [], [], NOW)
    expect(deduped.facts.gaps).toEqual([first])
  })

  it('ignores sequence-only mapping segments and skips empty normalized prefixes', () => {
    const definitions = [
      def({ key: '[0]', line: 1 }),
      def({ key: '_', line: 2 }),
      def({ key: 'app.[0].name', line: 3 }),
    ]
    const result = extractSpringConfig(discovery({ definitions }), [], [], NOW)
    expect(result.nodes.map(item => item.name).sort()).toEqual(['[0]', '_', 'app.[0].name'])
    expect(result.facts.definitions.map(item => item.key)).toEqual(['[0]', '_', 'app.[0].name'])
  })

  it('ignores non-Java sources and deduplicates repeated Java bindings and gaps', () => {
    const sourceText = [
      'class AppProps {',
      '  @org.springframework.beans.factory.annotation.Value("${app.name}")',
      '  private String name;',
      '  @org.springframework.beans.factory.annotation.Value(123)',
      '  private String bad;',
      '}',
    ].join('\n')
    const java = javaSource(sourceText, 'src/AppProps.java')
    const nodes = [
      { ...node('field:name', 'field', 'name', 3), filePath: 'src/AppProps.java' },
      { ...node('field:bad', 'field', 'bad', 5), filePath: 'src/AppProps.java' },
    ]
    const result = extractSpringConfig(
      discovery({ definitions: [def({ key: 'app.name', line: 2, column: 2 })] }),
      [{ path: 'README.md', language: 'markdown', text: 'ignored' }, java, java],
      nodes,
      NOW,
    )
    expect(result.facts.references).toHaveLength(1)
    expect(result.facts.references[0]).toMatchObject({ lookup: 'app.name', sourceNodeId: 'field:name' })
    expect(result.facts.gaps).toEqual([
      { kind: 'config_binding_unsupported', filePath: 'src/AppProps.java', line: 4, column: 2, detail: 'Unsupported Spring configuration binding' },
    ])
  })

  it('binds exact, prefix and unmatched Java lookups with sorted references and edges', () => {
    const text = [
      '@org.springframework.boot.context.properties.ConfigurationProperties(prefix = "app")',
      'public class AppProps {',
      '  @Autowired',
      '  @org.springframework.beans.factory.annotation.Value("${app.name}")',
      '  private String name;',
      '  @org.springframework.beans.factory.annotation.Value("${missing.key}")',
      '  private String missing;',
      '  @org.springframework.beans.factory.annotation.Value("${app.list[0]}")',
      '  private String item;',
      '}',
    ].join('\n')
    const definitions = [
      def({ key: 'app.title', line: 1, column: 0 }),
      def({ key: 'app.name', line: 2, column: 0 }),
      def({ key: 'app.list[0]', line: 3, column: 0 }),
    ]
    const nodes = [
      node('class:AppProps', 'class', 'AppProps', 2, 10),
      node('field:name', 'field', 'name', 5),
      node('field:missing', 'field', 'missing', 7),
      node('field:item', 'field', 'item', 9),
    ]
    const result = extractSpringConfig(discovery({ definitions }), [javaSource(text)], nodes, NOW, 'root-a')
    expect(result.nodes.map(item => item.id)).toEqual([
      'root-a:config-key:"app.list[0]"',
      'root-a:config-key:"app.name"',
      'root-a:config-key:"app.title"',
    ])
    const unmatched = result.facts.references.filter(ref => ref.targetNodeId === null)
    expect(unmatched.map(ref => ref.lookup)).toEqual(['missing.key'])
    expect(result.edges).toHaveLength(5)
    expect(result.edges.every(edge => edge.kind === 'references' && edge.provenance === 'spring-config')).toBe(true)
    expect(result.facts.references.map(ref => [ref.line, ref.bindingKind, ref.lookup, ref.match, ref.targetNodeId])).toEqual([
      [1, 'configuration-properties', 'app', 'prefix', 'root-a:config-key:"app.list[0]"'],
      [1, 'configuration-properties', 'app', 'prefix', 'root-a:config-key:"app.name"'],
      [1, 'configuration-properties', 'app', 'prefix', 'root-a:config-key:"app.title"'],
      [4, 'value', 'app.name', 'exact', 'root-a:config-key:"app.name"'],
      [6, 'value', 'missing.key', 'exact', null],
      [8, 'value', 'app.list[0]', 'exact', 'root-a:config-key:"app.list[0]"'],
    ])
    const prefix = result.facts.references.filter(ref => ref.match === 'prefix')
    expect(prefix).toHaveLength(3)
    expect(new Set(prefix.map(ref => ref.targetNodeId)).size).toBe(3)
  })

  it('sorts configuration sources by path and records unmatched configuration-properties prefixes', () => {
    const discoveryWithSources: SpringConfigDiscovery = discovery({
      sources: [
        { path: 'b.yml', origins: [], status: 'indexed' },
        { path: 'a.yml', origins: [], status: 'indexed' },
      ],
      definitions: [def({ key: 'app.name' })],
    })
    const sorted = extractSpringConfig(discoveryWithSources, [], [], NOW)
    expect(sorted.facts.sources.map(source => source.path)).toEqual(['a.yml', 'b.yml'])
    const text = [
      '@org.springframework.boot.context.properties.ConfigurationProperties(prefix = "missing")',
      'public class MissingProps {}',
    ].join('\n')
    const result = extractSpringConfig(
      discovery({ definitions: [def({ key: 'app.name' })] }),
      [javaSource(text)],
      [node('class:MissingProps', 'class', 'MissingProps', 2)],
      NOW,
    )
    expect(result.facts.references).toEqual([
      {
        sourceNodeId: 'class:MissingProps',
        targetNodeId: null,
        bindingKind: 'configuration-properties',
        match: 'prefix',
        lookup: 'missing',
        filePath: 'src/AppProps.java',
        line: 1,
        column: 0,
      },
    ])
    expect(result.edges).toEqual([])
  })

  it('returns empty facts without discovery and accepts an empty auxiliary source list', () => {
    const empty = extractSpringConfig(undefined, [], [], NOW)
    expect(empty).toEqual({ nodes: [], edges: [], facts: { sources: [], definitions: [], references: [], gaps: [] } })
    const result = extractSpringConfig(discovery({ definitions: [def({ key: 'only' })] }), undefined, [], NOW)
    expect(result.nodes.map(item => item.name)).toEqual(['only'])
    expect(result.facts.references).toEqual([])
  })
})
