import { describe, expect, it, vi } from 'vitest'
import { createSpringConfigLimitState, DEFAULT_SPRING_CONFIG_LIMITS } from '../src/spring-config-model.ts'
import type { SpringConfigLimits } from '../src/spring-config-model.ts'

const yamlControl = vi.hoisted(() => ({ throwOnParse: false }))

vi.mock('yaml', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('yaml')
  return {
    ...actual,
    parseAllDocuments: ((...args: Parameters<typeof actual.parseAllDocuments>) => {
      if (yamlControl.throwOnParse) throw new Error('synthetic yaml crash')
      return actual.parseAllDocuments(...args)
    }) as typeof actual.parseAllDocuments,
  }
})

const { parseSpringYaml } = await import('../src/spring-config-yaml.ts')

function parse(text: string, profile?: string, limits: Partial<SpringConfigLimits> = {}) {
  const state = createSpringConfigLimitState({ ...DEFAULT_SPRING_CONFIG_LIMITS, ...limits })
  return { state, result: parseSpringYaml(text, profile, state) }
}

describe('Spring YAML parser failure paths', () => {
  it('returns a value-free failed result when the YAML parser throws', () => {
    yamlControl.throwOnParse = true
    try {
      const { result } = parse('secretKey: secretValue', 'application.yml')
      expect(result).toEqual({
        status: 'failed',
        definitions: [],
        declarations: [],
        gaps: [{ kind: 'yaml_parse_error', detail: 'Invalid YAML syntax or duplicate key' }],
      })
      expect(JSON.stringify(result)).not.toContain('secretKey')
      expect(JSON.stringify(result)).not.toContain('secretValue')
    } finally {
      yamlControl.throwOnParse = false
    }
  })

  it('reports every parser error position without retaining source text', () => {
    const text = 'a: [1, 2\nb: {x: 1\n'
    const { result } = parse(text, 'dev')
    expect(result).toEqual({
      status: 'failed',
      definitions: [],
      declarations: [],
      gaps: [
        { kind: 'yaml_parse_error', line: 2, column: 0, detail: 'Invalid YAML syntax or duplicate key' },
        { kind: 'yaml_parse_error', line: 3, column: 0, detail: 'Invalid YAML syntax or duplicate key' },
      ],
    })
    expect(JSON.stringify(result)).not.toContain('{x: 1')
  })
})

describe('Spring YAML root handling', () => {
  it('skips null root scalars and rejects scalar, sequence and decorated roots', () => {
    expect(parse('null\n', 'application.yml').result).toEqual({
      status: 'indexed',
      definitions: [],
      declarations: [],
      gaps: [],
    })
    expect(parse('hello\n').result.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 1, column: 0, detail: 'Root YAML node is not a mapping' },
    ])
    expect(parse('- a\n- b\n').result.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 1, column: 0, detail: 'Root YAML node is not a mapping' },
    ])
    const decoratedNull = parse('!t null\n').result
    expect(decoratedNull.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 1, column: 3, detail: 'Root YAML node is not a mapping' },
    ])
    expect(decoratedNull.definitions).toEqual([])
    expect(parse('!t\na: 1\n').result.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 2, column: 0, detail: 'Unsupported YAML construct' },
    ])
    expect(parse('&a\nb: 1\n').result.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 2, column: 0, detail: 'Unsupported YAML construct' },
    ])
  })

  it('rejects an aliased root document after a prior document anchor', () => {
    const { result } = parse('spring.profiles.x: &x 1\n---\n*x\n', 'application.yml')
    expect(result).toEqual({
      status: 'partial',
      definitions: [],
      declarations: [],
      gaps: [{ kind: 'yaml_unsupported_construct', line: 3, column: 0, detail: 'Unsupported YAML construct' }],
    })
  })

  it('applies root and nested nesting limits', () => {
    const rootLimit = parse('a: 1\n', undefined, { maxNesting: 0 })
    expect(rootLimit.result).toEqual({
      status: 'partial',
      definitions: [],
      declarations: [],
      gaps: [{
        kind: 'config_limit_exceeded',
        line: 1,
        column: 0,
        detail: 'Spring configuration nesting limit exceeded',
      }],
    })
    expect(rootLimit.state.stopped).toBe(true)

    const mapLimit = parse('a:\n  b: 1\n', undefined, { maxNesting: 1 }).result
    expect(mapLimit.definitions).toEqual([])
    expect(mapLimit.gaps).toEqual([{
      kind: 'config_limit_exceeded',
      line: 2,
      column: 2,
      detail: 'Spring configuration nesting limit exceeded',
    }])

    const seqLimit = parse('a:\n  - [b, c]\n', undefined, { maxNesting: 2 }).result
    expect(seqLimit.definitions).toEqual([])
    expect(seqLimit.gaps).toEqual([{
      kind: 'config_limit_exceeded',
      line: 2,
      column: 4,
      detail: 'Spring configuration nesting limit exceeded',
    }])
    expect(seqLimit.status).toBe('partial')
  })
})

describe('Spring YAML limits and defensive stops', () => {
  it('stops across documents and returns on the first map item past the node limit', () => {
    const zero = parse('a: 1\n---\nb: 2\n', undefined, { maxNodes: 0 })
    expect(zero.result).toEqual({
      status: 'partial',
      definitions: [],
      declarations: [],
      gaps: [{
        kind: 'config_limit_exceeded',
        line: 1,
        column: 0,
        detail: 'Spring configuration limit exceeded',
      }],
    })
    expect(zero.state).toMatchObject({ nodes: 0, definitions: 0, stopped: true })

    const seq = parse('a:\n  - x\n', undefined, { maxNodes: 1 })
    expect(seq.result.definitions).toEqual([])
    expect(seq.result.gaps).toEqual([{
      kind: 'config_limit_exceeded',
      line: 2,
      column: 4,
      detail: 'Spring configuration limit exceeded',
    }])
    expect(seq.state).toMatchObject({ nodes: 1, stopped: true })

    const defs = parse('a: 1\nb: 2\n', undefined, { maxDefinitions: 0 })
    expect(defs.result.definitions).toEqual([])
    expect(defs.result.gaps).toEqual([{
      kind: 'config_limit_exceeded',
      line: 1,
      column: 0,
      detail: 'Spring configuration limit exceeded',
    }])
    expect(defs.state).toMatchObject({ nodes: 1, definitions: 0, stopped: true })
  })

  it('stops between sequence items after a definition limit', () => {
    const { state, result } = parse('a:\n  - x\n  - y\n', undefined, { maxDefinitions: 0 })
    expect(result.definitions).toEqual([])
    expect(result.gaps).toEqual([{
      kind: 'config_limit_exceeded',
      line: 2,
      column: 4,
      detail: 'Spring configuration limit exceeded',
    }])
    expect(state).toMatchObject({ nodes: 2, definitions: 0, stopped: true })
  })
})

describe('Spring YAML control values', () => {
  it('keeps static string list items and drops unsupported scalar items', () => {
    const text = [
      'spring.config.import:',
      '  - file:a.yml',
      '  - 123',
    ].join('\n')
    const { result } = parse(text, 'application.yml')
    expect(result).toEqual({
      status: 'indexed',
      definitions: [],
      declarations: [{
        key: 'spring.config.import',
        line: 1,
        column: 0,
        value: ['file:a.yml'],
      }],
      gaps: [],
    })
  })

  it('returns a static string list directly when every sequence item is a string', () => {
    const text = 'spring.config.location:\n  - file:a.yml\n  - file:b.yml\n'
    const { result } = parse(text)
    expect(result.declarations).toEqual([{
      key: 'spring.config.location',
      line: 1,
      column: 0,
      value: ['file:a.yml', 'file:b.yml'],
    }])
    expect(result.gaps).toEqual([])
    expect(result.status).toBe('indexed')
  })

  it('turns unsupported scalar and mapping controls into undefined declarations', () => {
    const numeric = parse('spring.config.import: 123\n').result
    expect(numeric).toEqual({
      status: 'indexed',
      definitions: [],
      declarations: [{ key: 'spring.config.import', line: 1, column: 0 }],
      gaps: [],
    })
    expect('value' in numeric.declarations[0]!).toBe(true)

    const map = parse('spring.config.import:\n  k: v\n').result
    expect(map.declarations).toEqual([{
      key: 'spring.config.import',
      line: 1,
      column: 0,
      value: undefined,
    }])
    expect(map.gaps).toEqual([])
    expect(map.status).toBe('indexed')
  })

  it('rejects aliased and decorated declaration controls with key-positioned gaps', () => {
    const alias = parse('spring.profiles.x: &a file:a.yml\nspring.config.import: *a\n', 'application.yml').result
    expect(alias).toEqual({
      status: 'partial',
      definitions: [],
      declarations: [],
      gaps: [{ kind: 'yaml_unsupported_construct', line: 2, column: 0, detail: 'Unsupported YAML construct' }],
    })

    const taggedScalar = parse('spring.config.import: !t file:a.yml\n').result
    expect(taggedScalar.declarations).toEqual([])
    expect(taggedScalar.gaps).toEqual([{
      kind: 'yaml_unsupported_construct',
      line: 1,
      column: 0,
      detail: 'Unsupported YAML construct',
    }])

    const anchoredSeq = parse('spring.config.import: &s\n  - file:a.yml\n').result
    expect(anchoredSeq.declarations).toEqual([])
    expect(anchoredSeq.gaps).toEqual([{
      kind: 'yaml_unsupported_construct',
      line: 1,
      column: 0,
      detail: 'Unsupported YAML construct',
    }])
  })

  it('records aliased, decorated and nested objects inside control sequences', () => {
    const text = [
      'spring.profiles.x: &a file:a.yml',
      'spring.config.import:',
      '  - *a',
      '  - !t file:b.yml',
      '  - [file:c.yml]',
      '  - 123',
    ].join('\n')
    const { result } = parse(text, 'application.yml')
    expect(result.declarations).toEqual([{
      key: 'spring.config.import',
      line: 2,
      column: 0,
      value: undefined,
    }])
    expect(result.definitions).toEqual([])
    expect(result.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 3, column: 4, detail: 'Unsupported YAML construct' },
      { kind: 'yaml_unsupported_construct', line: 4, column: 7, detail: 'Unsupported YAML construct' },
      { kind: 'yaml_unsupported_construct', line: 5, column: 4, detail: 'Unsupported YAML construct' },
    ])
    expect(result.status).toBe('partial')

    const mixed = parse('spring.profiles.x: &a file:a.yml\nspring.config.import:\n  - *a\n  - file:ok.yml\n').result
    expect(mixed.declarations).toEqual([{
      key: 'spring.config.import',
      line: 2,
      column: 0,
      value: ['file:ok.yml'],
    }])
    expect(mixed.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 3, column: 4, detail: 'Unsupported YAML construct' },
    ])
  })
})

describe('Spring YAML profiles and key validation', () => {
  it('rejects aliased and non-string profile labels', () => {
    const alias = parse(
      'spring.profiles.x: &p dev\nspring.config.activate.on-profile: *p\na: 1\n',
    ).result
    expect(alias.definitions).toEqual([{ key: 'a', line: 3, column: 0, document: 0 }])
    expect(alias.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 2, column: 0, detail: 'Unsupported YAML construct' },
    ])

    const numericText = 'spring.config.activate.on-profile: 123\na: 1\n'
    const numeric = parse(numericText).result
    expect(numeric.definitions).toEqual([{ key: 'a', line: 2, column: 0, document: 0 }])
    expect(numeric.gaps).toEqual([{
      kind: 'yaml_unsupported_construct',
      line: 1,
      column: numericText.indexOf('123'),
      detail: 'Invalid profile label',
    }])
    expect(numeric.status).toBe('partial')

    const empty = parse('spring.config.activate.on-profile:\na: 1\n').result
    expect(empty.definitions).toEqual([{ key: 'a', line: 2, column: 0, document: 0 }])
    expect(empty.gaps).toEqual([{
      kind: 'yaml_unsupported_construct',
      line: 1,
      column: 34,
      detail: 'Invalid profile label',
    }])
  })

  it('trims profile labels and ignores empty labels', () => {
    const text = [
      'spring.config.activate.on-profile:',
      '  - "  "',
      '  - dev',
      '  - ""',
      'a: 1',
      '',
    ].join('\n')
    const { result } = parse(text, 'application.yml')
    expect(result.status).toBe('indexed')
    expect(result.gaps).toEqual([])
    expect(result.definitions).toEqual([{
      key: 'a',
      line: 5,
      column: 0,
      document: 0,
      fileProfile: 'application.yml',
      onProfile: ['dev'],
    }])
  })

  it('rejects non-scalar, decorated, non-string and punctuated keys', () => {
    const text = [
      '[a, b]: 1',
      '!t key: 1',
      '1: 1',
      '"a.b": 1',
    ].join('\n')
    const { result } = parse(text)
    expect(result.definitions).toEqual([])
    expect(result.declarations).toEqual([])
    expect(result.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 1, column: 0, detail: 'Unsupported YAML key or construct' },
      { kind: 'yaml_unsupported_construct', line: 2, column: 3, detail: 'Unsupported YAML key or construct' },
      { kind: 'yaml_unsupported_construct', line: 3, column: 0, detail: 'Unsupported YAML key or construct' },
      { kind: 'yaml_unsupported_construct', line: 4, column: 0, detail: 'Unsupported YAML key or construct' },
    ])
    expect(result.status).toBe('partial')
  })
})

describe('Spring YAML container gaps', () => {
  it('rejects decorated maps, sequences and scalar values', () => {
    const anchoredMap = parse('a: &m\n  b: 1\n').result
    expect(anchoredMap.definitions).toEqual([])
    expect(anchoredMap.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 1, column: 0, detail: 'Unsupported YAML construct' },
    ])

    const taggedSeq = parse('a: !t\n  - b\n').result
    expect(taggedSeq.definitions).toEqual([])
    expect(taggedSeq.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 1, column: 0, detail: 'Unsupported YAML construct' },
    ])

    const taggedScalar = parse('a: !t 1\n').result
    expect(taggedScalar.definitions).toEqual([])
    expect(taggedScalar.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 1, column: 0, detail: 'Unsupported YAML construct' },
    ])
  })

  it('records aliased, decorated scalar and decorated container sequence items', () => {
    const alias = parse('spring.profiles.x: &x 1\nb:\n  - *x\n').result
    expect(alias.definitions).toEqual([])
    expect(alias.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 3, column: 4, detail: 'Unsupported YAML construct' },
    ])

    const decoratedScalar = parse('b:\n  - !t x\n').result
    expect(decoratedScalar.definitions).toEqual([])
    expect(decoratedScalar.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 2, column: 7, detail: 'Unsupported YAML construct' },
    ])

    const decoratedContainer = parse('b:\n  - !t [x]\n').result
    expect(decoratedContainer.definitions).toEqual([])
    expect(decoratedContainer.gaps).toEqual([
      { kind: 'yaml_unsupported_construct', line: 2, column: 7, detail: 'Unsupported YAML construct' },
    ])
  })

  it('keeps ordinary nested sequence maps and null scalar items as definitions', () => {
    const nested = parse('a:\n  - b: 1\n').result
    expect(nested.status).toBe('indexed')
    expect(nested.gaps).toEqual([])
    expect(nested.definitions).toEqual([
      { key: 'a[0].b', line: 2, column: 4, document: 0 },
    ])

    const nullItem = parse('b:\n  - \n').result
    expect(nullItem.status).toBe('indexed')
    expect(nullItem.gaps).toEqual([])
    expect(nullItem.definitions).toEqual([
      { key: 'b[0]', line: 2, column: 4, document: 0 },
    ])
  })
})
