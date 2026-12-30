import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph, { rootId } from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphTreeSitter from '../src/index.ts'
import { graphPaths, workspaceStore, writeProject } from './fixture.ts'
import { writeGraphAt } from '../../sqlite/tests/fixture.ts'

const roots: string[] = []
const contexts: Context[] = []
const stores: string[] = []

async function removeDirectory(path: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 19) throw error
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(roots.splice(0).map(removeDirectory))
  await Promise.all(stores.splice(0).map(removeDirectory))
})

const APPLICATION_YML = [
  'spring:',
  '  config:',
  '    import: optional:file:src/main/resources/extra.yml',
  'app:',
  '  server:',
  '    host: localhost',
  '    port: 8080',
  '  feature:',
  '    enabled: true',
].join('\n')

const EXTRA_YML = [
  'app:',
  '  server:',
  '    user: admin',
].join('\n')

const APP_JAVA = [
  'package com.acme;',
  'import org.springframework.beans.factory.annotation.Value;',
  'public class App {',
  '  @Value("${app.server.host}")',
  '  public void setHost(String value) {}',
  '  public String expose() {',
  '    setHost("x");',
  '    return "y";',
  '  }',
  '}',
].join('\n')

const PROPS_JAVA = [
  'package com.acme;',
  'import org.springframework.boot.context.properties.ConfigurationProperties;',
  '@ConfigurationProperties(prefix = "app.server")',
  'public class ServerProperties {',
  '  private String host;',
  '  public String getHost() { return host; }',
  '}',
].join('\n')

async function indexFiles(files: Record<string, string>, config: Record<string, unknown> = {}) {
  const root = await writeProject(files)
  roots.push(root)
  const store = await workspaceStore()
  stores.push(store)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Codegraph, { workspaceStoreDir: store })
  await ctx.plugin(LocalFileSystem, {})
  await ctx.plugin(CodegraphTreeSitter, { watch: false, engine: 'js', ...config })
  const report = await ctx.codegraph.index(root)
  const CodegraphSqlite = await import('../../sqlite/src/index.ts')
  await ctx.plugin(CodegraphSqlite)
  return { root, ctx, report, store, paths: graphPaths(root, store) }
}

function indexedProject() {
  return indexFiles({
    'src/main/resources/application.yml': APPLICATION_YML,
    'src/main/resources/extra.yml': EXTRA_YML,
    'src/main/java/com/acme/App.java': APP_JAVA,
    'src/main/java/com/acme/ServerProperties.java': PROPS_JAVA,
  })
}

describe('Spring configuration graph queries end-to-end', () => {
  it('Q-02 exposes config_key nodes in search/node/impact/trace while YAML stays out of files', async () => {
    const { root, ctx, report } = await indexedProject()
    // Only Java sources are parsed as files; YAML stays an auxiliary configuration source.
    expect(report.filesIndexed).toBe(2)
    const files = await ctx.codegraph.query({ operation: 'files', projectRoot: root, pattern: '*.yml', limit: 20 })
    expect(files.kind).toBe('files')
    expect(files.files.map(file => file.path)).toEqual([])
    expect(files.total).toBe(0)

    const config = await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })
    expect(config).toMatchObject({ kind: 'config', available: true, coverage: 'complete' })
    expect(config.keys.map(entry => entry.key).sort()).toEqual([
      'app.feature.enabled',
      'app.server.host',
      'app.server.port',
      'app.server.user',
    ])
    const hostKey = config.keys.find(entry => entry.key === 'app.server.host')!
    expect(hostKey.node).toMatchObject({ kind: 'config_key', name: 'app.server.host', language: 'yaml' })
    expect(hostKey.bindings.map(binding => `${binding.bindingKind}:${binding.lookup}`).sort()).toEqual([
      'configuration-properties:app.server',
      'value:app.server.host',
    ])
    expect(config.sources.map(source => source.path).sort()).toEqual([
      'src/main/resources/application.yml',
      'src/main/resources/extra.yml',
    ])
    expect(config.unmatchedReferences).toEqual([])

    const search = await ctx.codegraph.query({ operation: 'search', projectRoot: root, query: 'app.server.host', limit: 20 })
    expect(search.nodes[0]).toMatchObject({ kind: 'config_key', name: 'app.server.host', language: 'yaml' })

    const node = await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'app.server.host', limit: 50 })
    expect(node.node).toMatchObject({ kind: 'config_key', name: 'app.server.host', language: 'yaml' })
    const incomingNames = node.incoming.map(relation => relation.node.name)
    expect(incomingNames).toEqual(expect.arrayContaining(['setHost', 'ServerProperties']))
    const valueRelation = node.incoming.find(relation => relation.node.name === 'setHost')!
    expect(valueRelation.edge).toMatchObject({ kind: 'references', provenance: 'spring-config' })
    expect(node.outgoing).toEqual([])

    const impact = await ctx.codegraph.query({
      operation: 'impact', projectRoot: root, symbol: 'app.server.host', depth: 4, limit: 100,
    })
    expect(impact.subject).toMatchObject({ kind: 'config_key', name: 'app.server.host' })
    const reached = impact.entries.map(entry => `${entry.node.kind}:${entry.node.name}`)
    expect(reached).toEqual(expect.arrayContaining([
      'method:setHost',
      'class:ServerProperties',
      'method:expose',
    ]))
    const expose = impact.entries.find(entry => entry.node.name === 'expose')!
    expect(expose.distance).toBe(2)
    expect(expose.via).toBe('calls')

    const trace = await ctx.codegraph.query({
      operation: 'trace', projectRoot: root, from: 'setHost', to: 'app.server.host', maxDepth: 4, maxPaths: 4,
    })
    expect(trace.ambiguous).toBe(false)
    expect(trace.paths).toHaveLength(1)
    expect(trace.paths[0]!.map(hop => hop.node.name)).toEqual(['setHost', 'app.server.host'])
    expect(trace.paths[0]![1]!.edge).toMatchObject({ kind: 'references', provenance: 'spring-config' })
    // Trace follows directed edges only: a configuration key does not point back to Java.
    const reverse = await ctx.codegraph.query({
      operation: 'trace', projectRoot: root, from: 'app.server.host', to: 'setHost', maxDepth: 4, maxPaths: 4,
    })
    expect(reverse.paths).toEqual([])

    // callers/callees stay on call edges and never mix in spring-config references.
    const callers = await ctx.codegraph.query({ operation: 'callers', projectRoot: root, symbol: 'setHost', limit: 20 })
    expect(callers.relations.map(relation => `${relation.node.kind}:${relation.node.name}`)).toEqual(['method:expose'])
    expect(callers.relations.every(relation => relation.edge.kind === 'calls')).toBe(true)
    const callees = await ctx.codegraph.query({ operation: 'callees', projectRoot: root, symbol: 'setHost', limit: 20 })
    expect(callees.relations).toEqual([])
    const keyCallers = await ctx.codegraph.query({ operation: 'callers', projectRoot: root, symbol: 'app.server.host', limit: 20 })
    // A config key only has references edges, so no callers answer is produced.
    expect(keyCallers.relations).toEqual([])

    const filesList = await ctx.codegraph.query({ operation: 'files', projectRoot: root, limit: 50 })
    expect(filesList.files.every(file => !file.path.endsWith('.yml') && !file.path.endsWith('.yaml'))).toBe(true)
    const overview = await ctx.codegraph.query({ operation: 'overview', projectRoot: root, limit: 20 })
    expect(overview.files).toBe(2)
  })

  it('Q-07 keeps all graph answers and the database byte-identical after sources change without a rebuild', async () => {
    const { root, ctx, paths } = await indexedProject()
    const configBefore = await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })
    const nodeBefore = await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'app.server.host', limit: 50 })
    const impactBefore = await ctx.codegraph.query({ operation: 'impact', projectRoot: root, symbol: 'app.server.host', depth: 4, limit: 100 })
    const traceBefore = await ctx.codegraph.query({ operation: 'trace', projectRoot: root, from: 'setHost', to: 'app.server.host', maxDepth: 4, maxPaths: 4 })
    const dbPath = paths.database
    const statusPath = paths.status
    const dbBefore = await readFile(dbPath)
    const statusBefore = await readFile(statusPath)

    await rm(join(root, 'src/main/resources/application.yml'))
    await writeFile(join(root, 'src/main/resources/extra.yml'), 'app:\n  server:\n    user: changed\n  extra: yes\n')
    await rm(join(root, 'src/main/java/com/acme/ServerProperties.java'))
    await writeFile(join(root, 'src/main/java/com/acme/App.java'), APP_JAVA.replace('${app.server.host}', '${app.server.user}') + '\n// changed\n')

    expect(await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })).toEqual(configBefore)
    expect(await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'app.server.host', limit: 50 })).toEqual(nodeBefore)
    expect(await ctx.codegraph.query({ operation: 'impact', projectRoot: root, symbol: 'app.server.host', depth: 4, limit: 100 })).toEqual(impactBefore)
    expect(await ctx.codegraph.query({ operation: 'trace', projectRoot: root, from: 'setHost', to: 'app.server.host', maxDepth: 4, maxPaths: 4 })).toEqual(traceBefore)
    expect(await readFile(dbPath)).toEqual(dbBefore)
    expect(await readFile(statusPath)).toEqual(statusBefore)
  })

  it('Q-08 isolates YAML/config gaps and edges from MyBatis SQL data gaps and table/column data', async () => {
    const { root, ctx, paths } = await indexFiles({
      'application.yml': 'app:\n  name: demo\n"dot.key": unsupported\n',
      'src/App.java': [
        'package demo;',
        'import org.springframework.beans.factory.annotation.Value;',
        'public class App {',
        '  @Value("${app.name}")',
        '  private String name;',
        '}',
      ].join('\n'),
      'db/V1__init.sql': 'CREATE TABLE t_order (id bigint NOT NULL, order_status varchar(32), PRIMARY KEY (id));',
      'src/main/resources/DynMapper.xml': [
        '<mapper namespace="demo.DynMapper">',
        '  <select id="byTable">SELECT id FROM ${tableName}</select>',
        '</mapper>',
      ].join('\n'),
    }, { sqlDatabases: [{ database: 'mysql', dialect: 'mysql', include: ['**'] }] })

    const config = await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })
    expect(config.keys.map(entry => entry.key)).toEqual(['app.name'])
    expect(config.gaps.map(gap => gap.kind)).toEqual(['yaml_unsupported_construct'])
    expect(config.gaps.every(gap => gap.kind.startsWith('yaml_') || gap.kind.startsWith('config_'))).toBe(true)

    const mapping = await ctx.codegraph.query({ operation: 'mapping', projectRoot: root, limit: 50 })
    expect(mapping.gaps.some(gap => gap.kind === 'dynamic_table_name')).toBe(true)
    expect(mapping.gaps.every(gap => !gap.kind.startsWith('yaml_') && !gap.kind.startsWith('config_'))).toBe(true)
    expect(mapping.tables.map(table => table.table)).toContain('t_order')
    expect(mapping.tables.map(table => table.table)).not.toContain('app')
    expect(mapping.tables.map(table => table.table)).not.toContain('app.name')

    const db = new DatabaseSync(paths.database, { readOnly: true })
    try {
      const dataGaps = db.prepare('SELECT kind FROM data_gaps').all().map(row => String(row.kind))
      expect(dataGaps).toContain('dynamic_table_name')
      expect(dataGaps.every(kind => !kind.startsWith('yaml_') && !kind.startsWith('config_'))).toBe(true)
      const configGaps = db.prepare('SELECT kind FROM config_gaps').all().map(row => String(row.kind))
      expect(configGaps).toEqual(['yaml_unsupported_construct'])
      expect(configGaps.every(kind => kind.startsWith('yaml_') || kind.startsWith('config_'))).toBe(true)
      expect(db.prepare("SELECT id FROM nodes WHERE kind IN ('table', 'column') AND (name = 'app' OR name = 'app.name' OR id LIKE '%app.name%')").all()).toEqual([])
      const keyNodeId = `${rootId(root)}:config-key:` + JSON.stringify('app.name')
      const nonReferenceEdges = db.prepare("SELECT id, kind FROM edges WHERE (source = ? OR target = ?) AND kind <> 'references'").all(keyNodeId, keyNodeId)
      expect(nonReferenceEdges).toEqual([])
      const referenceEdges = db.prepare("SELECT count(*) AS c FROM edges WHERE target = ? AND kind = 'references' AND provenance = 'spring-config'").get(keyNodeId)
      expect(referenceEdges).toEqual({ c: 1 })
    } finally {
      db.close()
    }
  })

  it('E-01 keeps valid facts from failed and partial sources and reports parse, construct and binding gaps', async () => {
    const { root, ctx, report } = await indexFiles({
      'application.yml': 'spring.config.import: file:./shared.yml\napp:\n  good: yes\n',
      'shared.yml': 'shared:\n  value: 1\n',
      'application-broken.yml': 'spring.config.import: file:./hidden.yml\nbroken: [\n',
      'hidden.yml': 'hidden:\n  secret: 1\n',
      'application-partial.yml': 'app:\n  "dot.key": nope\n  kept: yes\n',
      'src/App.java': [
        'package demo;',
        'import org.springframework.beans.factory.annotation.Value;',
        'public class App {',
        '  private static final String KEY = "${constant}";',
        '  @Value(KEY)',
        '  private String unsupported;',
        '  @Value("${app.good}")',
        '  private String good;',
        '  @Value("${app.kept}")',
        '  private String kept;',
        '}',
      ].join('\n'),
    })
    expect(report.filesIndexed).toBe(1)
    const config = await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })
    expect(config).toMatchObject({ kind: 'config', available: true, coverage: 'partial' })
    expect(config.keys.map(entry => entry.key).sort()).toEqual(['app.good', 'app.kept', 'shared.value'])
    expect(config.sources.map(source => `${source.path}:${source.status}`)).toEqual([
      'application-broken.yml:failed',
      'application-partial.yml:partial',
      'application.yml:indexed',
      'shared.yml:indexed',
    ])
    expect(config.sources.map(source => source.path)).not.toContain('hidden.yml')
    expect(config.sources.find(source => source.path === 'application-broken.yml')!.origins).toEqual([
      { kind: 'start' },
    ])
    expect(config.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'yaml_parse_error', filePath: 'application-broken.yml' }),
      expect.objectContaining({ kind: 'yaml_unsupported_construct', filePath: 'application-partial.yml' }),
      expect.objectContaining({ kind: 'config_binding_unsupported', filePath: 'src/App.java' }),
    ]))
    const goodKey = config.keys.find(entry => entry.key === 'app.good')!
    expect(goodKey.bindings).toHaveLength(1)
    expect(goodKey.bindings[0]).toMatchObject({ bindingKind: 'value', match: 'exact', lookup: 'app.good' })
    const keptKey = config.keys.find(entry => entry.key === 'app.kept')!
    expect(keptKey.bindings).toHaveLength(1)
    expect(config.keys.some(entry => entry.key.includes('hidden'))).toBe(false)
  })

  it('S-02 reads legacy v4 graphs without config tables, restores them on reindex, and keeps the old graph after a failed rebuild', async () => {
    const root = await writeProject({
      'src/main/resources/application.yml': APPLICATION_YML,
      'src/main/resources/extra.yml': EXTRA_YML,
      'src/main/java/com/acme/App.java': APP_JAVA,
      'src/main/java/com/acme/ServerProperties.java': PROPS_JAVA,
    })
    roots.push(root)
    const store = await workspaceStore()
    stores.push(store)
    // A genuine schema-v4 graph from the old layout: no config tables and no unifier metadata.
    await writeGraphAt(root, {
      nodes: [{
        id: 'method:setHost',
        kind: 'method',
        name: 'setHost',
        qualifiedName: 'com.acme.App.setHost',
        filePath: 'src/main/java/com/acme/App.java',
        language: 'java',
        startLine: 4,
      }],
      files: [
        { path: 'src/main/java/com/acme/App.java', language: 'java' },
        { path: 'src/main/java/com/acme/ServerProperties.java', language: 'java' },
      ],
    })
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Codegraph, { workspaceStoreDir: store })
    await ctx.plugin(LocalFileSystem, {})
    await ctx.plugin(CodegraphTreeSitter, { watch: false, engine: 'js' })
    const CodegraphSqlite = await import('../../sqlite/src/index.ts')
    await ctx.plugin(CodegraphSqlite)
    const paths = graphPaths(root, store)
    const legacyDbPath = join(root, '.codegraph', 'codegraph.db')
    const legacyBytes = await readFile(legacyDbPath)
    await expect(access(paths.database)).rejects.toThrow()
    const legacyStatus = await ctx.codegraph.query({ operation: 'status', projectRoot: root })
    expect(legacyStatus).toMatchObject({ indexed: true, scope: { kind: 'graph', legacy: true } })
    const legacyConfig = await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })
    expect(legacyConfig).toMatchObject({ kind: 'config', available: false, reason: 'config-not-indexed' })
    expect(legacyConfig.scope).toMatchObject({ kind: 'graph', legacy: true })
    expect(legacyConfig.keys).toEqual([])
    expect(legacyConfig.sources).toEqual([])
    expect(legacyConfig.gaps).toEqual([])
    const legacyFiles = await ctx.codegraph.query({ operation: 'files', projectRoot: root, limit: 50 })
    expect(legacyFiles.files.map(file => file.path).sort()).toEqual([
      'src/main/java/com/acme/App.java',
      'src/main/java/com/acme/ServerProperties.java',
    ])
    const legacyNode = await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'setHost', limit: 20 })
    expect(legacyNode.node).toMatchObject({ kind: 'method', name: 'setHost' })
    expect(await readFile(legacyDbPath)).toEqual(legacyBytes)

    await ctx.codegraph.index(root)
    // Reindex detects the legacy directory as stale data, removes it, and writes the unified graph in the central store.
    await expect(access(paths.database)).resolves.toBeUndefined()
    await expect(access(legacyDbPath)).rejects.toThrow()
    const rebuilt = await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })
    expect(rebuilt).toMatchObject({ kind: 'config', available: true, coverage: 'complete' })
    expect(rebuilt.scope).toMatchObject({ kind: 'graph', legacy: false })
    expect(rebuilt.keys.map(entry => entry.key).sort()).toEqual([
      'app.feature.enabled',
      'app.server.host',
      'app.server.port',
      'app.server.user',
    ])
    const restoredNode = await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'setHost', limit: 20 })
    expect(restoredNode.node).toMatchObject({ kind: 'method', name: 'setHost' })
    expect(restoredNode.outgoing.map(relation => relation.node.kind)).toContain('config_key')
    expect(restoredNode.outgoing.find(relation => relation.node.kind === 'config_key')!.edge).toMatchObject({ kind: 'references', provenance: 'spring-config' })

    const bytesAfterRebuild = await readFile(paths.database)
    const statusAfterRebuild = await readFile(paths.status)
    const controller = new AbortController()
    controller.abort(new Error('cancelled during test'))
    await expect(ctx.codegraph.index(root, controller.signal)).rejects.toThrow('the workspace index was aborted')
    expect(await readFile(paths.database)).toEqual(bytesAfterRebuild)
    expect(await readFile(paths.status)).toEqual(statusAfterRebuild)
    await expect(access(legacyDbPath)).rejects.toThrow()
    expect(await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit: 50 })).toEqual(rebuilt)
  })
})
