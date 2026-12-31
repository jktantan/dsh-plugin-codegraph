// Coverage for the read-only architecture overview: production/test scoping, directory modules,
// edge-family separation, hub ranking, truncation and graceful degradation on older graphs.
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { databasePath, openGraph } from '../src/database.ts'
import { overview } from '../src/queries.ts'
import { legacyRootStamp, seedProject } from './fixture.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function project(seed: Parameters<typeof seedProject>[0]): Promise<string> {
  const root = await seedProject(seed)
  roots.push(root)
  return root
}

const AT = (root: string) => ({ projectRoot: root })

const SEED = {
  nodes: [
    { id: 'file:a', kind: 'file', name: 'a.ts', filePath: 'packages/tool/src/a.ts' },
    { id: 'fn:a', kind: 'function', name: 'alpha', filePath: 'packages/tool/src/a.ts', isExported: true },
    { id: 'fn:a2', kind: 'function', name: 'alphaTwo', filePath: 'packages/tool/src/a2.ts' },
    { id: 'fn:b', kind: 'function', name: 'beta', filePath: 'packages/sqlite/src/b.ts' },
    { id: 'fn:c', kind: 'class', name: 'gamma', filePath: 'crates/indexer-rust/src/lib.rs', isExported: true },
    { id: 'fn:d', kind: 'function', name: 'delta', filePath: 'root.ts' },
    { id: 'fn:e', kind: 'function', name: 'epsilon', filePath: 'apps/web/src/e.tsx' },
    { id: 'fn:t', kind: 'function', name: 'tester', filePath: 'packages/tool/tests/a.spec.ts', isTest: true },
    { id: 'fn:t2', kind: 'function', name: 'testerTwo', filePath: 'packages/tool/tests/a.spec.ts', isTest: true },
  ],
  edges: [
    { source: 'file:a', target: 'fn:a', kind: 'contains' },
    { source: 'fn:a2', target: 'fn:a', kind: 'calls' },
    { source: 'fn:a', target: 'fn:b', kind: 'calls' },
    { source: 'fn:b', target: 'fn:c', kind: 'imports' },
    { source: 'fn:c', target: 'fn:a', kind: 'references' },
    { source: 'fn:a', target: 'fn:d', kind: 'type_of' },
    { source: 'fn:d', target: 'fn:e', kind: 'instantiates' },
    { source: 'fn:t', target: 'fn:a', kind: 'calls' },
    { source: 'fn:t', target: 'fn:b', kind: 'imports' },
    { source: 'fn:t', target: 'fn:c', kind: 'references' },
    { source: 'fn:t', target: 'fn:t2', kind: 'calls' },
    { source: 'fn:t2', target: 'fn:a', kind: 'calls' },
  ],
  files: [
    { path: 'packages/tool/src/a.ts', nodeCount: 2 },
    { path: 'packages/tool/src/a2.ts', nodeCount: 1 },
    { path: 'packages/sqlite/src/b.ts', nodeCount: 1 },
    { path: 'crates/indexer-rust/src/lib.rs', nodeCount: 1 },
    { path: 'root.ts', nodeCount: 1 },
    { path: 'apps/web/src/e.tsx', nodeCount: 1 },
    { path: 'packages/tool/tests/a.spec.ts', nodeCount: 2, isTest: true },
  ],
}

describe('overview', () => {
  it('groups directory modules, separates edge families and excludes test code by default', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = overview(db, { operation: 'overview', ...AT(root), limit: 10 })
    expect(result).toMatchObject({
      kind: 'overview', testMetadata: true, symbolScope: 'production',
      scope: { kind: 'graph', legacy: true, partial: false },
      graphFiles: 7, graphNodes: 9, graphEdges: 12,
      files: 6, symbols: 6, exported: 2,
      moduleTotal: 5, modulesTruncated: false,
      hubTotal: 6, hubsTruncated: false, limit: 10,
      tests: { files: 1, symbols: 2, productionTargets: 3, edges: 4 },
      unresolvedTotal: null, unresolvedLikelyInternal: null,
    })
    expect(result.modules).toEqual([
      { module: 'packages/tool', files: 2, symbols: 2, exported: 1, ...legacyRootStamp(root),
        outCalls: 1, outImports: 0, outReferences: 0, outTypeOf: 1, outOther: 0,
        inCalls: 0, inImports: 0, inReferences: 1, inTypeOf: 0, inOther: 0 },
      { module: '.', files: 1, symbols: 1, exported: 0, ...legacyRootStamp(root),
        outCalls: 0, outImports: 0, outReferences: 0, outTypeOf: 0, outOther: 1,
        inCalls: 0, inImports: 0, inReferences: 0, inTypeOf: 1, inOther: 0 },
      { module: 'apps/web', files: 1, symbols: 1, exported: 0, ...legacyRootStamp(root),
        outCalls: 0, outImports: 0, outReferences: 0, outTypeOf: 0, outOther: 0,
        inCalls: 0, inImports: 0, inReferences: 0, inTypeOf: 0, inOther: 1 },
      { module: 'crates/indexer-rust', files: 1, symbols: 1, exported: 1, ...legacyRootStamp(root),
        outCalls: 0, outImports: 0, outReferences: 1, outTypeOf: 0, outOther: 0,
        inCalls: 0, inImports: 1, inReferences: 0, inTypeOf: 0, inOther: 0 },
      { module: 'packages/sqlite', files: 1, symbols: 1, exported: 0, ...legacyRootStamp(root),
        outCalls: 0, outImports: 1, outReferences: 0, outTypeOf: 0, outOther: 0,
        inCalls: 1, inImports: 0, inReferences: 0, inTypeOf: 0, inOther: 0 },
    ])
    expect(result.hubs.map(hub => [hub.name, hub.incoming, hub.incomingCalls, hub.outgoing])).toEqual([
      ['alpha', 2, 1, 2],
      ['beta', 1, 1, 1],
      ['delta', 1, 0, 1],
      ['epsilon', 1, 0, 0],
      ['gamma', 1, 0, 1],
      ['alphaTwo', 0, 0, 1],
    ])
    expect(result.hubs.every(hub => hub.isTest === undefined)).toBe(true)
    expect(result.hubs[0]).toEqual({
      name: 'alpha', qualifiedName: 'alpha', kind: 'function', filePath: 'packages/tool/src/a.ts',
      startLine: 1, exported: true, incoming: 2, incomingCalls: 1, outgoing: 2,
      ...legacyRootStamp(root),
    })
    db.close()
  })

  it('caps modules and hubs independently and reports both totals', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = overview(db, { operation: 'overview', ...AT(root), limit: 2 })
    expect(result.modules).toHaveLength(2)
    expect(result.hubs).toHaveLength(2)
    expect(result.moduleTotal).toBe(5)
    expect(result.hubsTruncated).toBe(true)
    expect(result.modulesTruncated).toBe(true)
    expect(result.limit).toBe(2)
    db.close()
  })

  it('includes test code in modules, hubs and test flags when asked', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = overview(db, { operation: 'overview', ...AT(root), includeTests: true, limit: 20 })
    expect(result.symbolScope).toBe('all')
    expect(result.scope).toMatchObject({ kind: 'graph', legacy: true, partial: false })
    expect(result.files).toBe(7)
    expect(result.symbols).toBe(8)
    expect(result.moduleTotal).toBe(5)
    const tool = result.modules.find(module => module.module === 'packages/tool')!
    expect(tool).toMatchObject({ files: 3, symbols: 4, inCalls: 0, outCalls: 1, inReferences: 1, inImports: 0, outImports: 1, outReferences: 1 })
    const testHubs = result.hubs.filter(hub => hub.isTest === true)
    expect(testHubs.map(hub => hub.name).sort()).toEqual(['tester', 'testerTwo'])
    expect(testHubs.every(hub => hub.exported === false)).toBe(true)
    expect(result.hubTotal).toBe(8)
    expect(result.tests).toEqual({ files: 1, symbols: 2, productionTargets: 3, edges: 4 })
    db.close()
  })

  it('degrades to the whole graph when test metadata is absent', async () => {
    const root = await project({ nodes: SEED.nodes, edges: SEED.edges, files: SEED.files })
    const write = new DatabaseSync(databasePath(root))
    write.exec('DROP TABLE test_nodes; DROP TABLE test_files;')
    write.close()
    const db = openGraph(root)
    const result = overview(db, { operation: 'overview', ...AT(root), limit: 20 })
    expect(result.testMetadata).toBe(false)
    expect(result.symbolScope).toBe('all')
    expect(result.scope).toMatchObject({ kind: 'graph', legacy: true, partial: false })
    expect(result.tests).toBeNull()
    expect(result.symbols).toBe(8)
    expect(result.files).toBe(7)
    expect(result.hubs.every(hub => hub.isTest === undefined)).toBe(true)
    db.close()
  })

  it('reports an empty graph without inventing modules or hubs', async () => {
    const root = await project({})
    const db = openGraph(root)
    const result = overview(db, { operation: 'overview', ...AT(root), limit: 10 })
    expect(result).toMatchObject({
      files: 0, symbols: 0, exported: 0, modules: [], moduleTotal: 0, modulesTruncated: false,
      hubs: [], hubTotal: 0, hubsTruncated: false, tests: { files: 0, symbols: 0, productionTargets: 0, edges: 0 },
    })
    db.close()
  })
})

describe('overview unresolved counts', () => {
  function addUnresolved(root: string, legacy: boolean): void {
    const write = new DatabaseSync(databasePath(root))
    write.exec(legacy
      ? `CREATE TABLE unresolved_refs (
          id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, file_path TEXT NOT NULL,
          callee_name TEXT NOT NULL, line INTEGER, col INTEGER)`
      : `CREATE TABLE unresolved_refs (
          id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, file_path TEXT NOT NULL,
          callee_name TEXT NOT NULL, line INTEGER, col INTEGER, likely_external INTEGER DEFAULT 0)`
    )
    if (legacy) {
      write.prepare('INSERT INTO unresolved_refs (source, file_path, callee_name) VALUES (?, ?, ?)').run('fn:a', 'a.ts', 'x')
    } else {
      const insert = write.prepare('INSERT INTO unresolved_refs (source, file_path, callee_name, likely_external) VALUES (?, ?, ?, ?)')
      insert.run('fn:a', 'a.ts', 'x', 0)
      insert.run('fn:a', 'a.ts', 'y', 1)
      insert.run('fn:a', 'a.ts', 'z', null)
    }
    write.close()
  }

  it('counts likely-internal unresolved sites and tolerates a missing likely_external column', async () => {
    const modern = await project({})
    addUnresolved(modern, false)
    const db = openGraph(modern)
    expect(overview(db, { operation: 'overview', ...AT(modern), limit: 10 })).toMatchObject({
      unresolvedTotal: 3, unresolvedLikelyInternal: 2,
    })
    db.close()

    const legacy = await project({})
    addUnresolved(legacy, true)
    const legacyDb = openGraph(legacy)
    expect(overview(legacyDb, { operation: 'overview', ...AT(legacy), limit: 10 })).toMatchObject({
      unresolvedTotal: 1, unresolvedLikelyInternal: 1,
    })
    legacyDb.close()
  })
})
