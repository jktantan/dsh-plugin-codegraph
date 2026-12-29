import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveWorkspace } from '../src/resolve.ts'
import { discoverSpringConfig } from '../src/spring-config-discovery.ts'
import { extractSpringConfig, springConfigKeyId } from '../src/spring-config.ts'
import { walkAndExtract } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const roots: string[] = []
const NOW = 1700000000000
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function extract(files: Record<string, string>) {
  const root = await writeProject(files)
  roots.push(root)
  const discovery = await discoverSpringConfig(root)
  const walked = await walkAndExtract(root, {
    exclude: [], maxFileBytes: 2_000_000, maxFiles: 1000, concurrency: 1, languages: ['java'],
    engine: 'js', skipMinified: true, respectGitignore: false, reuseParsedCache: false, cacheVerify: 'stat',
  }, {} as never)
  const graph = resolveWorkspace(walked.files, NOW)
  return { root, discovery, graph, extraction: extractSpringConfig(discovery, walked.auxiliarySources, graph.nodes, NOW) }
}

describe('Spring configuration extraction', () => {
  it('Q-01 and Y-03 merge one key across files and documents with a single representative node and no YAML file nodes', async () => {
    const { extraction } = await extract({
      'application.yml': [
        'spring.config.import: file:./extra.yml',
        'app:',
        '  x: 1',
        '---',
        'app:',
        '  x: 2',
        'app.xy: 4',
      ].join('\n'),
      'extra.yml': 'app:\n  x: 3\n',
    })
    expect(extraction.nodes.map(n => [n.id, n.kind, n.name, n.qualifiedName, n.filePath, n.language, n.startLine, n.startColumn, n.updatedAt])).toEqual([
      ['config-key:"app.x"', 'config_key', 'app.x', 'app.x', 'application.yml', 'yaml', 3, 2, NOW],
      ['config-key:"app.xy"', 'config_key', 'app.xy', 'app.xy', 'application.yml', 'yaml', 7, 0, NOW],
    ])
    expect(springConfigKeyId('app.x')).toBe('config-key:"app.x"')
    expect(extraction.facts.definitions.filter(d => d.key === 'app.x')).toHaveLength(3)
    expect(extraction.nodes.every(n => n.kind === 'config_key' && !('isTest' in n))).toBe(true)
    expect(extraction.edges).toEqual([])
  })

  it('returns empty facts when no discovery phase ran', () => {
    expect(extractSpringConfig(undefined, undefined, [], NOW)).toEqual({
      nodes: [], edges: [], facts: { sources: [], definitions: [], references: [], gaps: [] },
    })
  })

  it('J-06 matches relaxed configuration-properties prefixes by canonical mapping segments', async () => {
    const { extraction } = await extract({
      'application.yml': [
        'app:',
        '  serverName:',
        '    - host: h1',
        '  server_name: b',
        '  servername:',
        '    extra: c',
        '  servernames: d',
        'application.foo: z',
      ].join('\n'),
      'src/App.java': [
        'package demo;',
        'import org.springframework.boot.context.properties.ConfigurationProperties;',
        'public class App {',
        '  @ConfigurationProperties(prefix="app.server-name")',
        '  static class Props {}',
        '}',
      ].join('\n'),
    })
    const prefixRefs = extraction.facts.references.filter(r => r.bindingKind === 'configuration-properties')
    expect(prefixRefs.map(r => r.targetNodeId).sort()).toEqual([
      springConfigKeyId('app.serverName[0].host'),
      springConfigKeyId('app.server_name'),
      springConfigKeyId('app.servername.extra'),
    ])
    expect(extraction.edges).toHaveLength(3)
    expect(extraction.edges.every(e => e.kind === 'references' && e.provenance === 'spring-config')).toBe(true)
  })

  it('J-07 keeps unmatched value and prefix bindings as facts without creating edges', async () => {
    const { extraction } = await extract({
      'application.yml': ['app:', '  server_name: b', '  servername:', '    extra: c'].join('\n'),
      'src/App.java': [
        'package demo;',
        'import org.springframework.beans.factory.annotation.Value;',
        'import org.springframework.boot.context.properties.ConfigurationProperties;',
        'public class App {',
        '  @Value("${app.server_name}") String hit;',
        '  @Value("${missing.key}") String miss;',
        '  @Value("${app.servername.extra} ${nope}") String mixed;',
        '  @Value("${app.server_name} ${app.server_name}") String duplicate;',
        '  @ConfigurationProperties(prefix="nosuch") static class NoProps {}',
        '}',
      ].join('\n'),
    })
    const refs = extraction.facts.references.map(r => [r.bindingKind, r.lookup, r.targetNodeId === null ? null : r.targetNodeId])
    expect(refs).toEqual(expect.arrayContaining([
      ['configuration-properties', 'nosuch', null],
      ['value', 'app.server_name', springConfigKeyId('app.server_name')],
      ['value', 'missing.key', null],
      ['value', 'app.servername.extra', springConfigKeyId('app.servername.extra')],
      ['value', 'nope', null],
    ]))
    expect(refs.filter(r => r[0] === 'value' && r[1] === 'app.server_name')).toHaveLength(2)
    expect(extraction.edges.map(e => e.target).sort()).toEqual([
      springConfigKeyId('app.server_name'),
      springConfigKeyId('app.server_name'),
      springConfigKeyId('app.servername.extra'),
    ])
  })
})