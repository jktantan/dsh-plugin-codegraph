import { describe, expect, it } from 'vitest'
import { createSpringConfigLimitState, DEFAULT_SPRING_CONFIG_LIMITS } from '../src/spring-config-model.ts'
import type { SpringConfigLimits } from '../src/spring-config-model.ts'
import { parseSpringYaml } from '../src/spring-config-yaml.ts'

function parse(text: string, profile?: string, limits: Partial<SpringConfigLimits> = {}) {
  return parseSpringYaml(text, profile, createSpringConfigLimitState({ ...DEFAULT_SPRING_CONFIG_LIMITS, ...limits }))
}

describe('Spring YAML key definitions', () => {
  it('Y-01 defines nested, sequence, quoted and empty scalar leaves without retaining values', () => {
    const text = [
      'app:',
      '  name: "demo"',
      '  empty: ""',
      '  nothing:',
      '  "quoted_key": 1',
      '  block: |',
      '    first',
      '    second',
      '  list:',
      '    - one',
      '    - two: 2',
      '    - - inner',
      '  flow: {a: 1, b: [x, y]}',
    ].join('\n')
    const result = parse(text, 'dev')
    expect(result.status).toBe('indexed')
    expect(result.definitions).toEqual([
      { key: 'app.name', line: 2, column: 2, document: 0, fileProfile: 'dev' },
      { key: 'app.empty', line: 3, column: 2, document: 0, fileProfile: 'dev' },
      { key: 'app.nothing', line: 4, column: 2, document: 0, fileProfile: 'dev' },
      { key: 'app.quoted_key', line: 5, column: 2, document: 0, fileProfile: 'dev' },
      { key: 'app.block', line: 6, column: 2, document: 0, fileProfile: 'dev' },
      { key: 'app.list[0]', line: 10, column: 6, document: 0, fileProfile: 'dev' },
      { key: 'app.list[1].two', line: 11, column: 6, document: 0, fileProfile: 'dev' },
      { key: 'app.list[2][0]', line: 12, column: 8, document: 0, fileProfile: 'dev' },
      { key: 'app.flow.a', line: 13, column: 9, document: 0, fileProfile: 'dev' },
      { key: 'app.flow.b[0]', line: 13, column: 19, document: 0, fileProfile: 'dev' },
      { key: 'app.flow.b[1]', line: 13, column: 22, document: 0, fileProfile: 'dev' },
    ])
    expect(JSON.stringify(result)).not.toContain('first')
    expect(JSON.stringify(result)).not.toContain('second')
  })

  it('Y-02 treats empty documents and empty containers as no keys but keeps null leaves', () => {
    const result = parse(['---','# only comment','---','{}','---','key:','list: []','map: {}','items:','  - ','  - x',''].join('\n'))
    expect(result.status).toBe('indexed')
    expect(result.definitions).toEqual([
      { key: 'key', line: 6, column: 0, document: 2 },
      { key: 'items[0]', line: 10, column: 4, document: 2 },
      { key: 'items[1]', line: 11, column: 4, document: 2 },
    ])
    expect(parse('').definitions).toEqual([])
    expect(parse('# comment only\n').definitions).toEqual([])
  })

  it('Y-03/Y-05 keeps documents and profile labels and skips a non-mapping root document', () => {
    const text = [
      'spring:',
      '  config:',
      '    activate:',
      '      on-profile: [prod, " cloud "]',
      'app.name: one',
      '---',
      '- not-a-map',
      '---',
      'spring.config.activate.on-profile: dev',
      'app.name: two',
      '---',
      'app:',
      '  name: three',
    ].join('\n')
    const result = parse(text, 'local')
    expect(result.definitions).toEqual([
      { key: 'app.name', line: 5, column: 0, document: 0, fileProfile: 'local', onProfile: ['prod', 'cloud'] },
      { key: 'app.name', line: 10, column: 0, document: 2, fileProfile: 'local', onProfile: ['dev'] },
      { key: 'app.name', line: 13, column: 2, document: 3, fileProfile: 'local' },
    ])
    expect(result.status).toBe('partial')
    expect(result.gaps).toEqual([{ kind: 'yaml_unsupported_construct', line: 7, column: 0, detail: 'Root YAML node is not a mapping' }])
  })

  it('Y-04 excludes exact control keys and spring.profiles subtree but keeps nested lookalikes', () => {
    const result = parse([
      'spring.config.import: file:./extra.yml',
      'spring.config.location: file:./extra.yml',
      'spring.config.additional-location: file:./extra.yml',
      'spring.config.activate.on-profile: dev',
      'spring.profiles.active: dev',
      'spring.profiles.group.x: a',
      'foo.spring.config.import: nope',
      'spring.profilesX: nope',
      'spring:',
      '  profiles:',
      '    include: x',
    ].join('\n'))
    expect(result.definitions.map(d => d.key)).toEqual(['foo.spring.config.import', 'spring.profilesX'])
    expect(result.declarations).toEqual([
      { key: 'spring.config.import', line: 1, column: 0, value: 'file:./extra.yml' },
      { key: 'spring.config.location', line: 2, column: 0, value: 'file:./extra.yml' },
      { key: 'spring.config.additional-location', line: 3, column: 0, value: 'file:./extra.yml' },
    ])
  })

  it('Y-06 skips unsupported constructs locally and retains valid siblings', () => {
    const text = [
      'base: &base',
      '  x: 1',
      'app:',
      '  <<: *base',
      '  good: ok',
      '  bad: &v tagged',
      '  alias: *base',
      '  "dot.key": no',
      '  "": no',
      '  _: no',
      '1: no',
      '  - no',
      'ok: yes',
    ].join('\n')
    const result = parse(text)
    expect(result.status).toBe('partial')
    const keys = result.definitions.map(d => d.key)
    expect(keys).toContain('app.good')
    expect(keys).toContain('ok')
    expect(keys).not.toContain('app.<<')
    expect(keys).not.toContain('app.bad')
    expect(keys).not.toContain('app.alias')
    expect(result.gaps.length).toBeGreaterThanOrEqual(4)
    for (const gap of result.gaps) expect(gap.kind).toBe('yaml_unsupported_construct')
  })

  it('Y-07 fails a duplicate-key or syntax-error file as a whole including declarations', () => {
    const dup = parse('spring.config.import: file:./a.yml\na: 1\na: 2\n---\nb: 3\n')
    expect(dup.status).toBe('failed')
    expect(dup.definitions).toEqual([])
    expect(dup.declarations).toEqual([])
    expect(dup.gaps[0]?.kind).toBe('yaml_parse_error')
    const bad = parse('a: [\n')
    expect(bad.status).toBe('failed')
    expect(bad.gaps[0]?.kind).toBe('yaml_parse_error')
    expect(bad.gaps[0]?.detail).not.toContain('a:')
  })

  it('E-02 applies nesting, node and definition limits while keeping earlier definitions', () => {
    const nesting = parse('a:\n  b:\n    c: 1\n  d: 2\n', undefined, { maxNesting: 2 })
    expect(nesting.definitions.map(d => d.key)).toEqual(['a.d'])
    expect(nesting.gaps.some(g => g.kind === 'config_limit_exceeded')).toBe(true)
    const nodes = parse('a: 1\nb: 2\n', undefined, { maxNodes: 1 })
    expect(nodes.definitions.map(d => d.key)).toEqual(['a'])
    expect(nodes.status).toBe('partial')
    const definitions = parse('a: 1\nb: 2\n', undefined, { maxDefinitions: 1 })
    expect(definitions.definitions.map(d => d.key)).toEqual(['a'])
    expect(definitions.gaps).toHaveLength(1)
    const zero = parse('a: 1\n', undefined, { maxNesting: 0 })
    expect(zero.definitions).toEqual([])
    expect(zero.gaps[0]?.kind).toBe('config_limit_exceeded')
  })
})