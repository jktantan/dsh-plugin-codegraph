// Schema-v5 Spring configuration reads: per-root identity, root filters, path scoping, malformed
// cross-root links and the v5-only rule that a missing side table is malformed rather than legacy.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeRootPath, rootId as workspaceRootId, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphConfigRequest, CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph } from '../../tree-sitter/src/schema-v5.ts'
import type { WorkspaceNodeRow, WorkspaceWriteInput } from '../../tree-sitter/src/schema-v5.ts'
import { queryConfig } from '../src/config.ts'
import { readWorkspaceContext } from '../src/workspace.ts'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

function node(rootId: string, id: string, kind: string, name: string, filePath: string): WorkspaceNodeRow {
  return {
    id: `${rootId}:${id}`, rootId, kind, name, qualifiedName: name, filePath, language: kind === 'config_key' ? 'yaml' : 'java',
    startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, isExported: false, isAsync: false, isStatic: false,
    isAbstract: false, visibility: null, signature: null, docstring: null, typeParameters: [], decorators: [],
    updatedAt: 1, isTest: false,
  }
}

const key = (rootId: string, name: string) => `${rootId}:config-key:${JSON.stringify(name)}`

interface Fixture {
  scope: CodegraphScope
  database: string
  rootIds: [string, string]
}

async function createFixture(): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), 'cg-v5-config-'))
  dirs.push(base)
  const roots: [string, string] = [normalizeRootPath(join(base, 'a')), normalizeRootPath(join(base, 'b'))]
  const rootIds: [string, string] = [workspaceRootId(roots[0]), workspaceRootId(roots[1])]
  const [a, b] = rootIds
  const storeDir = join(base, 'store')
  const graphId = workspaceGraphId(rootIds)
  const scope: CodegraphScope = { kind: 'graph', roots, graphId, storeDir }
  const database = workspaceGraphPaths(storeDir, graphId).database
  const sourceA = node(a, 'fn:1', 'method', 'readUrl', 'src/main/java/A.java')
  const sourceB = node(b, 'fn:1', 'method', 'readUrl', 'src/main/java/B.java')
  const input: WorkspaceWriteInput = {
    graphId,
    roots: [
      { rootId: a, path: roots[0], label: 'a', position: 0, available: true },
      { rootId: b, path: roots[1], label: 'b', position: 1, available: true },
    ],
    files: [
      { rootId: a, path: 'src/main/java/A.java', contentHash: 'ha', language: 'java', size: 10, modifiedAt: 4_000_000_000_000 },
      { rootId: b, path: 'src/main/java/B.java', contentHash: 'hb', language: 'java', size: 10, modifiedAt: 4_000_000_000_000 },
    ],
    nodes: [
      sourceA, sourceB,
      node(a, `config-key:${JSON.stringify('app.url')}`, 'config_key', 'app.url', 'application.yml'),
      node(a, `config-key:${JSON.stringify('app.port')}`, 'config_key', 'app.port', 'application.yml'),
      node(b, `config-key:${JSON.stringify('app.url')}`, 'config_key', 'app.url', 'application.yml'),
      node(b, `config-key:${JSON.stringify('app.onlyB')}`, 'config_key', 'app.onlyB', 'application.yml'),
    ],
    edges: [
      { source: sourceA.id, target: key(a, 'app.url'), kind: 'references', provenance: 'spring-config' },
      { source: sourceB.id, target: key(b, 'app.url'), kind: 'references', provenance: 'spring-config' },
    ],
    unresolved: [],
    indexedAt: 100,
    springConfig: {
      sources: [
        { rootId: a, path: 'application.yml', origins: [{ kind: 'start' }], status: 'indexed' },
        { rootId: b, path: 'application.yml', origins: [{ kind: 'start' }], status: 'indexed' },
        { rootId: b, path: 'application-dev.yml', origins: [{ kind: 'import', declaredBy: { filePath: 'application.yml', line: 1, column: 0 } }], status: 'partial' },
      ],
      definitions: [
        { rootId: a, key: 'app.url', filePath: 'application.yml', line: 2, column: 0, document: 0 },
        { rootId: a, key: 'app.port', filePath: 'application.yml', line: 3, column: 0, document: 0 },
        { rootId: b, key: 'app.url', filePath: 'application.yml', line: 2, column: 0, document: 0 },
        { rootId: b, key: 'app.onlyB', filePath: 'application.yml', line: 4, column: 0, document: 0 },
      ],
      references: [
        { rootId: a, sourceNodeId: sourceA.id, targetNodeId: key(a, 'app.url'), bindingKind: 'value', match: 'exact', lookup: '${app.url}', filePath: 'src/main/java/A.java', line: 2, column: 0 },
        { rootId: b, sourceNodeId: sourceB.id, targetNodeId: key(b, 'app.url'), bindingKind: 'value', match: 'exact', lookup: '${app.url}', filePath: 'src/main/java/B.java', line: 2, column: 0 },
        { rootId: b, sourceNodeId: sourceB.id, targetNodeId: null, bindingKind: 'value', match: 'exact', lookup: '${shared.key}', filePath: 'src/main/java/B.java', line: 3, column: 0 },
      ],
      gaps: [
        { rootId: a, kind: 'yaml_parse_error', filePath: 'application.yml', line: 9, column: 1, detail: 'bad yaml' },
        { rootId: a, kind: 'config_limit_exceeded', detail: 'root a budget' },
      ],
    },
  }
  await writeWorkspaceGraph(database, input)
  return { scope, database, rootIds }
}

function request(extra: Partial<CodegraphConfigRequest> = {}): CodegraphConfigRequest {
  return { operation: 'config', limit: 10, ...extra }
}

function withDb<T>(database: string, _scope: CodegraphScope, callback: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(database)
  try { return callback(db) } finally { db.close() }
}

describe('schema-v5 workspace config queries', () => {
  it('returns stamped per-root keys, bindings, sources, unmatched references and gaps', async () => {
    const fixture = await createFixture()
    withDb(fixture.database, fixture.scope, db => {
      const result = queryConfig(db, request(), readWorkspaceContext(db, fixture.scope))
      expect(result.available).toBe(true)
      expect(result.coverage).toBe('partial')
      expect(result.scope).toMatchObject({ kind: 'graph', graphId: fixture.scope.graphId, partial: false })
      expect(result.sources.map(source => [source.rootLabel, source.path, source.status])).toEqual([
        ['a', 'application.yml', 'indexed'],
        ['b', 'application-dev.yml', 'partial'],
        ['b', 'application.yml', 'indexed'],
      ])
      expect(result.keys.map(entry => [entry.rootLabel, entry.key])).toEqual([
        ['a', 'app.port'], ['a', 'app.url'], ['b', 'app.onlyB'], ['b', 'app.url'],
      ])
      const aUrl = result.keys.find(entry => entry.key === 'app.url' && entry.rootId === fixture.rootIds[0])!
      expect(aUrl.node.id).toBe(key(fixture.rootIds[0], 'app.url'))
      expect(aUrl.node.rootId).toBe(fixture.rootIds[0])
      expect(aUrl.bindings).toEqual([expect.objectContaining({ rootId: fixture.rootIds[0], rootLabel: 'a', lookup: '${app.url}', match: 'exact' })])
      expect(aUrl.bindings[0]!.source.id).toBe(`${fixture.rootIds[0]}:fn:1`)
      expect(aUrl.bindings[0]!.source.rootLabel).toBe('a')
      expect(result.unmatchedReferences).toEqual([expect.objectContaining({ rootId: fixture.rootIds[1], rootLabel: 'b', lookup: '${shared.key}' })])
      expect(result.gaps.map(gap => [gap.rootLabel, gap.kind, gap.filePath])).toEqual([
        ['a', 'yaml_parse_error', 'application.yml'],
        ['a', 'config_limit_exceeded', undefined],
      ])
      expect(result.totalKeys).toBe(4)
      expect(result.totalSources).toBe(3)
      expect(result.totalUnmatchedReferences).toBe(1)
      expect(result.totalGaps).toBe(2)
    })
  })

  it('filters by root id or label without changing same-root bindings and computes coverage per root', async () => {
    const fixture = await createFixture()
    withDb(fixture.database, fixture.scope, db => {
      const context = readWorkspaceContext(db, fixture.scope)
      const onlyB = queryConfig(db, request({ root: 'b' }), context)
      expect(onlyB.coverage).toBe('complete')
      expect(onlyB.keys.map(entry => entry.key)).toEqual(['app.onlyB', 'app.url'])
      expect(onlyB.keys.every(entry => entry.rootId === fixture.rootIds[1] && entry.rootLabel === 'b')).toBe(true)
      expect(onlyB.keys[1]!.bindings).toHaveLength(1)
      expect(onlyB.sources.map(source => source.path)).toEqual(['application-dev.yml', 'application.yml'])
      expect(onlyB.unmatchedReferences).toHaveLength(1)
      expect(onlyB.gaps).toEqual([])
      const byId = queryConfig(db, request({ root: fixture.rootIds[0] }), context)
      expect(byId.coverage).toBe('partial')
      expect(byId.keys.map(entry => entry.key)).toEqual(['app.port', 'app.url'])
      expect(byId.unmatchedReferences).toEqual([])
      expect(byId.gaps).toHaveLength(2)
      expect(byId.keys[1]!.bindings).toHaveLength(1)
    })
  })

  it('requires a root for path filters and keeps key/path filters root-local', async () => {
    const fixture = await createFixture()
    withDb(fixture.database, fixture.scope, db => {
      const context = readWorkspaceContext(db, fixture.scope)
      expect(() => queryConfig(db, request({ path: 'src/main/java' }), context)).toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
      const byBinding = queryConfig(db, request({ root: 'a', path: 'src/main/java' }), context)
      expect(byBinding.keys.map(entry => entry.key)).toEqual(['app.url'])
      expect(byBinding.keys[0]!.bindings).toHaveLength(1)
      expect(byBinding.keys[0]!.definitions).toHaveLength(1)
      expect(byBinding.sources).toEqual([])
      expect(byBinding.gaps).toEqual([])
      expect(byBinding.coverage).toBe('partial')
      const byDef = queryConfig(db, request({ root: 'b', path: 'application.yml' }), context)
      expect(byDef.keys.map(entry => entry.key)).toEqual(['app.onlyB', 'app.url'])
      expect(byDef.sources.map(source => source.path)).toEqual(['application.yml'])
      expect(byDef.unmatchedReferences).toEqual([])
      const prefixed = queryConfig(db, request({ key: 'app.url' }), context)
      expect(prefixed.keys.map(entry => [entry.rootLabel, entry.key])).toEqual([['a', 'app.url'], ['b', 'app.url']])
      const limited = queryConfig(db, request({ limit: 1 }), context)
      expect(limited.keys).toHaveLength(1)
      expect(limited.totalKeys).toBe(4)
      expect(limited.truncated).toBe(true)
    })
  })

  it('treats a missing side table, unresolved root or cross-root binding in v5 as malformed', async () => {
    const missing = await createFixture()
    withDb(missing.database, missing.scope, db => {
      db.exec('DROP TABLE config_gaps')
      expect(() => queryConfig(db, request(), readWorkspaceContext(db, missing.scope))).toThrow(expect.objectContaining({ code: 'CODEGRAPH_MALFORMED_INDEX' }))
    })
    const crossRoot = await createFixture()
    withDb(crossRoot.database, crossRoot.scope, db => {
      db.prepare('UPDATE config_references SET target_node_id = ? WHERE target_node_id = ?').run(key(crossRoot.rootIds[1], 'app.url'), key(crossRoot.rootIds[0], 'app.url'))
      expect(() => queryConfig(db, request(), readWorkspaceContext(db, crossRoot.scope))).toThrow(expect.objectContaining({ code: 'CODEGRAPH_MALFORMED_INDEX' }))
    })
    const unknownRoot = await createFixture()
    withDb(unknownRoot.database, unknownRoot.scope, db => {
      db.prepare('UPDATE config_sources SET root_id = ? WHERE root_id = ?').run('r-deadbeef', unknownRoot.rootIds[0])
      expect(() => queryConfig(db, request(), readWorkspaceContext(db, unknownRoot.scope))).toThrow(expect.objectContaining({ code: 'CODEGRAPH_MALFORMED_INDEX' }))
    })
  })
})
