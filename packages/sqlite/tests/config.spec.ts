// The config report is a pure read over the four configuration side tables: these tests pin its
// complete shape, field filters, independent limits, unavailable/malformed legacy graphs and
// the guarantee that querying never mutates the graph file.
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { CodegraphConfigRequest, CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { rootId as workspaceRootId, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import { queryConfig } from '../src/config.ts'
import { legacyScopeForRoot, openLegacyV4Graph } from '../src/legacy-v4.ts'
import { readWorkspaceContext } from '../src/workspace.ts'
import { writeWorkspaceGraph } from '../../tree-sitter/src/schema-v5.ts'
import type { WorkspaceNodeRow, WorkspaceSpringConfigFacts, WorkspaceWriteInput } from '../../tree-sitter/src/schema-v5.ts'
import type { GraphEdge } from '../../tree-sitter/src/resolve.ts'
import { seedProject } from './fixture.ts'

const NOW = 1700000000000
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function keyId(rootId: string, key: string): string {
  return `${rootId}:config-key:` + JSON.stringify(key)
}

function node(rootId: string, id: string, kind: string, name: string, filePath: string, language: string, line = 1, column = 0): WorkspaceNodeRow {
  return {
    id: `${rootId}:${id}`, rootId, kind, name, qualifiedName: name, filePath, language, startLine: line, endLine: line,
    startColumn: column, endColumn: column + 1, isExported: false, isAsync: false, isStatic: false,
    isAbstract: false, visibility: null, signature: null, docstring: null, typeParameters: [],
    decorators: [], updatedAt: NOW, isTest: false,
  }
}

const KEYS = [
  'app', 'app.flag', 'app.server', 'app.server.host', 'app.server.port', 'app.server[0].name',
  'application.foo', 'appx.foo', 'zeta.key',
]

function rootRecords(rootId: string, scope: CodegraphScope): WorkspaceWriteInput['roots'] {
  return [{ rootId, path: scope.roots[0]!, label: 'root', position: 0, available: true }]
}

function fixture(rootId: string, scope: CodegraphScope): WorkspaceWriteInput {
  const sources: WorkspaceSpringConfigFacts['sources'] = [
    { rootId, path: 'application.yml', origins: [{ kind: 'start' }], status: 'indexed' },
    { rootId, path: 'application-dev.yml', origins: [{ kind: 'import', declaredBy: { filePath: 'application.yml', line: 1, column: 0 } }], status: 'partial' },
    { rootId, path: 'extra.yml', origins: [{ kind: 'import', declaredBy: { filePath: 'application.yml', line: 1, column: 0 } }], status: 'indexed' },
    { rootId, path: 'zzz.yml', origins: [{ kind: 'location', declaredBy: { filePath: 'application.yml', line: 1, column: 8 } }], status: 'indexed' },
  ]
  const definitions: WorkspaceSpringConfigFacts['definitions'] = [
    { rootId, key: 'app', filePath: 'application.yml', line: 2, column: 0, document: 0 },
    { rootId, key: 'app.flag', filePath: 'application.yml', line: 3, column: 0, document: 0 },
    { rootId, key: 'app.server', filePath: 'extra.yml', line: 9, column: 1, document: 1 },
    { rootId, key: 'app.server', filePath: 'application.yml', line: 4, column: 2, document: 0, fileProfile: 'application', onProfile: ['dev', 'cloud'] },
    { rootId, key: 'app.server.host', filePath: 'application-dev.yml', line: 8, column: 2, document: 0, fileProfile: 'dev' },
    { rootId, key: 'app.server.host', filePath: 'application.yml', line: 5, column: 2, document: 0, onProfile: ['dev'] },
    { rootId, key: 'app.server.port', filePath: 'application.yml', line: 6, column: 2, document: 0 },
    { rootId, key: 'app.server[0].name', filePath: 'application.yml', line: 15, column: 4, document: 0 },
    { rootId, key: 'application.foo', filePath: 'application.yml', line: 20, column: 0, document: 0 },
    { rootId, key: 'appx.foo', filePath: 'application.yml', line: 21, column: 0, document: 0 },
    { rootId, key: 'zeta.key', filePath: 'zzz.yml', line: 1, column: 0, document: 0 },
  ]
  const references: WorkspaceSpringConfigFacts['references'] = [
    { rootId, sourceNodeId: `${rootId}:fn:1`, targetNodeId: keyId(rootId, 'app.server.host'), bindingKind: 'value', match: 'exact', lookup: '${app.server.host}', filePath: 'src/main/java/com/acme/App.java', line: 4, column: 6 },
    { rootId, sourceNodeId: `${rootId}:fn:2`, targetNodeId: keyId(rootId, 'app.server'), bindingKind: 'configuration-properties', match: 'prefix', lookup: 'app.server', filePath: 'src/main/java/com/acme/AppProps.java', line: 10, column: 4 },
    { rootId, sourceNodeId: `${rootId}:fn:3`, targetNodeId: keyId(rootId, 'app.server'), bindingKind: 'configuration-properties', match: 'prefix', lookup: 'app.server', filePath: 'src/main/java/com/acme/Other.java', line: 12, column: 4 },
    { rootId, sourceNodeId: `${rootId}:fn:4`, targetNodeId: null, bindingKind: 'value', match: 'exact', lookup: '${app.unknown}', filePath: 'src/main/java/com/acme/Missing.java', line: 7, column: 1 },
    { rootId, sourceNodeId: `${rootId}:fn:5`, targetNodeId: null, bindingKind: 'configuration-properties', match: 'prefix', lookup: 'app.unknown', filePath: 'src/main/java/com/acme/Missing.java', line: 8, column: 1 },
    { rootId, sourceNodeId: `${rootId}:fn:6`, targetNodeId: null, bindingKind: 'value', match: 'exact', lookup: '${zeta.key}', filePath: 'src/other/Unmatched.java', line: 3, column: 0 },
  ]
  const gaps: WorkspaceSpringConfigFacts['gaps'] = [
    { rootId, kind: 'config_limit_exceeded', detail: 'global budget' },
    { rootId, kind: 'yaml_unsupported_construct', filePath: 'application.yml', line: 9, column: 4, detail: 'unsupported tag' },
    { rootId, kind: 'yaml_parse_error', filePath: 'extra.yml', line: 2, column: 1, detail: 'second detail' },
    { rootId, kind: 'yaml_parse_error', filePath: 'extra.yml', line: 2, column: 1, detail: 'first detail' },
    { rootId, kind: 'config_import_missing', filePath: 'extra.yml', line: 1, column: 0, detail: 'missing optional' },
  ]
  const nodes: WorkspaceNodeRow[] = [
    node(rootId, 'fn:1', 'method', 'readHost', 'src/main/java/com/acme/App.java', 'java', 4, 6),
    node(rootId, 'fn:2', 'class', 'AppProps', 'src/main/java/com/acme/AppProps.java', 'java', 10, 4),
    node(rootId, 'fn:3', 'class', 'Other', 'src/main/java/com/acme/Other.java', 'java', 12, 4),
    node(rootId, 'fn:4', 'method', 'missing', 'src/main/java/com/acme/Missing.java', 'java', 7, 1),
    node(rootId, 'fn:5', 'class', 'MissingProps', 'src/main/java/com/acme/Missing.java', 'java', 8, 1),
    node(rootId, 'fn:6', 'method', 'other', 'src/other/Unmatched.java', 'java', 3, 0),
    ...KEYS.map(key => node(rootId, 'config-key:' + JSON.stringify(key), 'config_key', key, 'application.yml', 'yaml', 2, 0)),
  ]
  const edges: GraphEdge[] = references.map(reference => ({
    source: reference.sourceNodeId, target: reference.targetNodeId ?? keyId(rootId, 'app'), kind: 'references',
    line: reference.line, col: reference.column, provenance: 'spring-config',
    metadata: { bindingKind: reference.bindingKind, match: reference.match, lookup: reference.lookup },
  })).filter(edge => edge.target !== keyId(rootId, 'app') || references.some(reference => reference.targetNodeId === edge.target))
  const files: WorkspaceWriteInput['files'] = [
    { rootId, path: 'src/main/java/com/acme/App.java', language: 'java', size: 100, modifiedAt: NOW, contentHash: 'h1' },
  ]
  return { graphId: scope.graphId, roots: rootRecords(rootId, scope), files, nodes, edges, unresolved: [], indexedAt: NOW, springConfig: { sources, definitions, references, gaps } }
}

interface ConfigGraph { path: string; scope: CodegraphScope; rootId: string }

async function graphWith(make: (rootId: string, scope: CodegraphScope) => WorkspaceWriteInput = fixture): Promise<ConfigGraph> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codegraph-config-query-'))
  roots.push(root)
  const base = scopeForRoots([root], join(root, '.store'))
  const scope: CodegraphScope = base
  const rootId = workspaceRootId(base.roots[0]!)
  const path = workspaceGraphPaths(base.storeDir, base.graphId).database
  await writeWorkspaceGraph(path, make(rootId, scope))
  return { path, scope, rootId }
}

function open(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true })
}

function errorCode(callback: () => unknown): string | undefined {
  try { callback() } catch (error) { return (error as { code?: string }).code }
  return undefined
}

describe('queryConfig complete report and limits', () => {
  it('Q-04 returns the complete shape, stable sorting and independent list limits', async () => {
    const graph = await graphWith()
    const db = open(graph.path)
    const context = readWorkspaceContext(db, graph.scope)
    const stamp = { rootId: graph.rootId, rootLabel: 'root' }
    try {
      const full = queryConfig(db, { operation: 'config', projectRoot: '/unused', limit: 100 }, context)
      expect(full.available).toBe(true)
      expect(full.coverage).toBe('partial')
      expect(full.scope).toEqual({
        kind: 'graph', graphId: graph.scope.graphId, legacy: false, partial: false,
        roots: [{ rootId: graph.rootId, label: 'root', path: graph.scope.roots[0]!, coverage: 'indexed', filesIndexed: 1 }],
      })
      expect(full.totalSources).toBe(4)
      expect(full.sources.map(source => source.path)).toEqual(['application-dev.yml', 'application.yml', 'extra.yml', 'zzz.yml'])
      expect(full.sources[0]!.origins).toEqual([{ kind: 'import', declaredBy: { filePath: 'application.yml', line: 1, column: 0 } }])
      expect(full.sources[0]!.status).toBe('partial')
      expect(full.totalKeys).toBe(9)
      expect(full.keys.map(key => key.key)).toEqual([...KEYS].sort())
      const server = full.keys.find(key => key.key === 'app.server')!
      expect(server.node).toMatchObject({ id: keyId(graph.rootId, 'app.server'), kind: 'config_key', name: 'app.server', language: 'yaml', ...stamp })
      expect('isTest' in server.node).toBe(false)
      expect(server.definitions).toEqual([
        { ...stamp, filePath: 'application.yml', line: 4, column: 2, document: 0, fileProfile: 'application', onProfile: ['dev', 'cloud'] },
        { ...stamp, filePath: 'extra.yml', line: 9, column: 1, document: 1 },
      ])
      expect(server.bindings.map(binding => binding.source.id)).toEqual([`${graph.rootId}:fn:2`, `${graph.rootId}:fn:3`])
      expect(server.bindings[0]).toMatchObject({ filePath: 'src/main/java/com/acme/AppProps.java', line: 10, column: 4, bindingKind: 'configuration-properties', match: 'prefix', lookup: 'app.server' })
      const host = full.keys.find(key => key.key === 'app.server.host')!
      expect(host.definitions[0]!.filePath).toBe('application-dev.yml')
      expect(host.definitions[1]!.onProfile).toEqual(['dev'])
      expect(host.bindings).toHaveLength(1)
      expect(full.totalUnmatchedReferences).toBe(3)
      expect(full.unmatchedReferences.map(unmatched => unmatched.source.id)).toEqual([`${graph.rootId}:fn:4`, `${graph.rootId}:fn:5`, `${graph.rootId}:fn:6`])
      expect(full.unmatchedReferences[0]).toMatchObject({ lookup: '${app.unknown}', filePath: 'src/main/java/com/acme/Missing.java', line: 7, column: 1, bindingKind: 'value' })
      expect(full.totalGaps).toBe(5)
      expect(full.gaps.map(gap => [gap.filePath ?? null, gap.line ?? null, gap.kind, gap.detail])).toEqual([
        ['application.yml', 9, 'yaml_unsupported_construct', 'unsupported tag'],
        ['extra.yml', 1, 'config_import_missing', 'missing optional'],
        ['extra.yml', 2, 'yaml_parse_error', 'first detail'],
        ['extra.yml', 2, 'yaml_parse_error', 'second detail'],
        [null, null, 'config_limit_exceeded', 'global budget'],
      ])
      expect(full.sourcesTruncated).toBe(false)
      expect(full.truncated).toBe(false)
      expect(full.unmatchedReferencesTruncated).toBe(false)
      expect(full.gapsTruncated).toBe(false)

      const limited = queryConfig(db, { operation: 'config', projectRoot: '/unused', limit: 1 }, context)
      expect(limited.sources).toHaveLength(1)
      expect(limited.keys).toHaveLength(1)
      expect(limited.unmatchedReferences).toHaveLength(1)
      expect(limited.gaps).toHaveLength(1)
      expect(limited.totalSources).toBe(4)
      expect(limited.totalKeys).toBe(9)
      expect(limited.totalUnmatchedReferences).toBe(3)
      expect(limited.totalGaps).toBe(5)
      expect(limited.sourcesTruncated).toBe(true)
      expect(limited.truncated).toBe(true)
      expect(limited.unmatchedReferencesTruncated).toBe(true)
      expect(limited.gapsTruncated).toBe(true)
      expect(limited.coverage).toBe('partial')

      const serverOnly = queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'app.server', limit: 1 }, context)
      expect(serverOnly.keys).toHaveLength(1)
      expect(serverOnly.keys[0]!.key).toBe('app.server')
      expect(serverOnly.keys[0]!.definitions).toHaveLength(2)
      expect(serverOnly.keys[0]!.bindings).toHaveLength(2)
      expect(serverOnly.totalKeys).toBe(4)
      expect(serverOnly.truncated).toBe(true)

      const empty = queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'does.not.exist', limit: 5 }, context)
      expect(empty.available).toBe(true)
      expect(empty.coverage).toBe('partial')
      expect(empty.keys).toEqual([])
      expect(empty.totalKeys).toBe(0)
      expect(empty.truncated).toBe(false)
      expect(empty.gaps).toHaveLength(5)
    } finally { db.close() }
  })

  it('reports an indexed graph with no configuration as available and empty', async () => {
    const graph = await graphWith((rootId, scope) => ({
      graphId: scope.graphId, roots: rootRecords(rootId, scope), files: [], nodes: [], edges: [], unresolved: [], indexedAt: NOW,
    }))
    const db = open(graph.path)
    const context = readWorkspaceContext(db, graph.scope)
    try {
      const result = queryConfig(db, { operation: 'config', projectRoot: '/unused', limit: 20 }, context)
      expect(result).toEqual({
        kind: 'config', available: true, coverage: 'complete', sources: [], totalSources: 0, sourcesTruncated: false,
        keys: [], totalKeys: 0, truncated: false, unmatchedReferences: [], totalUnmatchedReferences: 0,
        unmatchedReferencesTruncated: false, gaps: [], totalGaps: 0, gapsTruncated: false,
        scope: {
          kind: 'graph', graphId: graph.scope.graphId, legacy: false, partial: false,
          roots: [{ rootId: graph.rootId, label: 'root', path: graph.scope.roots[0]!, coverage: 'indexed', filesIndexed: 0 }],
        },
      })
    } finally { db.close() }
  })
})

describe('queryConfig filters and unavailable graphs', () => {
  it('Q-05 applies key segment boundaries and path scopes while echoing normalized filters', async () => {
    const graph = await graphWith()
    const db = open(graph.path)
    const context = readWorkspaceContext(db, graph.scope)
    try {
      const keys = queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'app', limit: 100 }, context)
      expect(keys.key).toBe('app')
      expect(keys.keys.map(key => key.key)).toEqual(['app', 'app.flag', 'app.server', 'app.server.host', 'app.server.port', 'app.server[0].name'])
      expect(keys.keys.some(key => key.key === 'application.foo')).toBe(false)
      expect(keys.keys.some(key => key.key === 'appx.foo')).toBe(false)
      expect(keys.totalKeys).toBe(6)
      expect(keys.sources).toHaveLength(4)
      expect(keys.gaps).toHaveLength(5)

      const arrayBoundary = queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'app.server[0]', limit: 100 }, context)
      expect(arrayBoundary.keys.map(key => key.key)).toEqual(['app.server[0].name'])
      const prefixOnly = queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'app.server.host.extra', limit: 100 }, context)
      expect(prefixOnly.keys).toEqual([])

      const dir = queryConfig(db, { operation: 'config', projectRoot: '/unused', path: './src/main/', limit: 100 }, context)
      expect(dir.path).toBe('src/main')
      expect(dir.keys.map(key => key.key)).toEqual(['app.server', 'app.server.host'])
      expect(dir.keys.find(key => key.key === 'app.server')!.definitions).toHaveLength(2)
      expect(dir.keys.find(key => key.key === 'app.server')!.bindings).toHaveLength(2)
      expect(dir.totalUnmatchedReferences).toBe(2)
      expect(dir.gaps).toEqual([])
      expect(dir.totalSources).toBe(0)
      expect(dir.coverage).toBe('partial')

      const file = queryConfig(db, { operation: 'config', projectRoot: '/unused', path: 'application.yml', limit: 100 }, context)
      expect(file.sources.map(source => source.path)).toEqual(['application.yml'])
      expect(file.keys.find(key => key.key === 'app.server')!.bindings.map(binding => binding.source.id)).toEqual([`${graph.rootId}:fn:2`, `${graph.rootId}:fn:3`])
      expect(file.gaps.map(gap => gap.filePath ?? null)).toEqual(['application.yml'])
      expect(file.totalSources).toBe(1)

      const combined = queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'app.server', path: 'src/main/java/com/acme', limit: 100 }, context)
      expect(combined.key).toBe('app.server')
      expect(combined.path).toBe('src/main/java/com/acme')
      expect(combined.keys.map(key => key.key)).toEqual(['app.server', 'app.server.host'])
      expect(combined.totalKeys).toBe(2)
      const combinedFile = queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'app.server', path: 'other', limit: 100 }, context)
      expect(combinedFile.keys).toEqual([])
      expect(combinedFile.totalKeys).toBe(0)
      expect(combinedFile.unmatchedReferences).toEqual([])
      expect(combinedFile.totalUnmatchedReferences).toBe(0)
      expect(combinedFile.gaps).toEqual([])
      expect(combinedFile.totalGaps).toBe(0)
      expect(combinedFile.coverage).toBe('partial')

      const limited = queryConfig(db, { operation: 'config', projectRoot: '/unused', path: 'src', limit: 1 }, context)
      expect(limited.gaps).toEqual([])
      expect(limited.coverage).toBe('partial')
      expect(limited.totalGaps).toBe(0)
    } finally { db.close() }
  })

  it('Q-06 reports config-not-indexed for legacy graphs missing any or all side tables', async () => {
    const root = await seedProject({})
    roots.push(root)
    const scope = legacyScopeForRoot(root, join(root, '.store'))
    const db = openLegacyV4Graph(scope)
    try {
      const context = readWorkspaceContext(db, scope)
      const request: CodegraphConfigRequest = { operation: 'config', projectRoot: '/unused', key: 'app.server', path: './src/main/', limit: 1 }
      const result = queryConfig(db, request, context)
      const { scope: answerScope, ...report } = result
      expect(report).toEqual({
        kind: 'config', available: false, reason: 'config-not-indexed', key: 'app.server', path: 'src/main',
        sources: [], totalSources: 0, sourcesTruncated: false, keys: [], totalKeys: 0, truncated: false,
        unmatchedReferences: [], totalUnmatchedReferences: 0, unmatchedReferencesTruncated: false,
        gaps: [], totalGaps: 0, gapsTruncated: false,
      })
      expect(answerScope).toEqual(context.scopeInfo)
      expect(answerScope).toMatchObject({ kind: 'graph', graphId: scope.graphId, legacy: true, partial: false })
      expect(answerScope?.roots).toHaveLength(1)
      expect(answerScope?.roots[0]).toMatchObject({ coverage: 'indexed' })
      expect('coverage' in result).toBe(false)
    } finally { db.close() }
  })

  it('E-05 rejects malformed existing tables with CODEGRAPH_MALFORMED_INDEX', async () => {
    const baseGraph = await graphWith()
    const base = baseGraph.path
    const cases: Array<{ name: string; mutate: (db: DatabaseSync) => void }> = [
      { name: 'missing column', mutate: db => db.exec('ALTER TABLE config_references DROP COLUMN lookup') },
      { name: 'bad origins json', mutate: db => db.prepare("UPDATE config_sources SET origins_json = '{' WHERE path = 'application.yml'").run() },
      { name: 'non-array origins', mutate: db => db.prepare("UPDATE config_sources SET origins_json = '{}' WHERE path = 'application.yml'").run() },
      { name: 'invalid origin kind', mutate: db => db.prepare("UPDATE config_sources SET origins_json = '[{\"kind\":\"bogus\"}]' WHERE path = 'application.yml'").run() },
      { name: 'invalid source status', mutate: db => db.prepare("UPDATE config_sources SET status = 'bogus' WHERE path = 'application.yml'").run() },
      { name: 'bad profile json', mutate: db => db.prepare("UPDATE config_definitions SET on_profile_json = '[' WHERE key = 'app'").run() },
      { name: 'invalid gap kind', mutate: db => db.prepare("UPDATE config_gaps SET kind = 'bogus' WHERE id = 1").run() },
      { name: 'missing source node', mutate: db => db.prepare('UPDATE config_references SET source_node_id = ? WHERE id = 1').run(`${baseGraph.rootId}:fn:missing`) },
      { name: 'missing target key node', mutate: db => db.prepare('UPDATE config_references SET target_node_id = ? WHERE id = 1').run(keyId(baseGraph.rootId, 'missing')) },
      { name: 'definition without key node', mutate: db => db.prepare("INSERT INTO config_definitions (id, root_id, key, file_path, line, column, document, file_profile, on_profile_json) VALUES (99, ?, 'orphan.key', 'x.yml', 1, 0, 0, NULL, NULL)").run(baseGraph.rootId) },
      { name: 'duplicate config key node', mutate: db => db.prepare("INSERT INTO nodes (id, root_id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, is_exported, is_async, is_static, is_abstract, decorators, type_parameters, updated_at) VALUES (?, ?, 'config_key', 'app', 'app', 'x.yml', 'yaml', 1, 1, 0, 0, 0, 0, 0, 0, '[]', '[]', 1)").run(`${baseGraph.rootId}:config-key:"dup"`, baseGraph.rootId) },
    ]
    for (const [index, entry] of cases.entries()) {
      const path = join(base, '..', `mutated-${index}.db`)
      await copyFile(base, path)
      const writer = new DatabaseSync(path)
      entry.mutate(writer)
      writer.close()
      const db = open(path)
      try {
        const context = readWorkspaceContext(db, baseGraph.scope)
        const code = errorCode(() => queryConfig(db, { operation: 'config', projectRoot: '/unused', limit: 20 }, context))
        expect(code, entry.name).toBe('CODEGRAPH_MALFORMED_INDEX')
      } finally { db.close() }
    }
  })

  it('validates limit, key and path request fields', async () => {
    const graph = await graphWith()
    const db = open(graph.path)
    const context = readWorkspaceContext(db, graph.scope)
    const bad: Array<Partial<CodegraphConfigRequest>> = [
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: Number.NaN }, { limit: Number.POSITIVE_INFINITY },
      { limit: 5, key: 7 as unknown as string },
      { limit: 5, path: '' }, { limit: 5, path: '.' }, { limit: 5, path: './' }, { limit: 5, path: 'a/../b' },
      { limit: 5, path: '/abs' }, { limit: 5, path: 'C:/win' }, { limit: 5, path: 'a\\b' }, { limit: 5, path: 'a//b' },
      { limit: 5, path: 'a/./b' }, { limit: 5, path: 'a\0b' }, { limit: 5, path: 'a/..' },
    ]
    try {
      for (const fields of bad) {
        const request = { operation: 'config', projectRoot: '/unused', ...fields } as CodegraphConfigRequest
        const code = errorCode(() => queryConfig(db, request, context))
        expect(code, JSON.stringify(fields)).toBe('CODEGRAPH_INVALID_REQUEST')
      }
    } finally { db.close() }
  })

  it('never mutates the graph file while querying', async () => {
    const graph = await graphWith()
    const before = await readFile(graph.path)
    const db = open(graph.path)
    const context = readWorkspaceContext(db, graph.scope)
    try {
      queryConfig(db, { operation: 'config', projectRoot: '/unused', limit: 1 }, context)
      queryConfig(db, { operation: 'config', projectRoot: '/unused', key: 'app', path: 'src/main', limit: 2 }, context)
    } finally { db.close() }
    expect(await readFile(graph.path)).toEqual(before)
  })
})
