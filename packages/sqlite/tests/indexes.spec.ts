// Running the same read queries with and without the writer's optional secondary indexes pins the
// compatibility half of schema v4: a graph built by an older writer has no secondary indexes, and
// adding them must change latency, never an answer or its ordering.
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { databasePath, openGraph } from '../src/database.ts'
import { changed, files, impact, node, outline, relations, search, status, symbolAt, tests, trace } from '../src/queries.ts'
import { walkImpact, walkTrace } from '../src/traverse.ts'
import { seedProject } from './fixture.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

// Keep in sync with the secondary-index DDL in packages/tree-sitter/src/schema.ts.
const SECONDARY_INDEXES = `
CREATE INDEX idx_nodes_qualified_name ON nodes(qualified_name);
CREATE INDEX idx_nodes_name ON nodes(name);
CREATE INDEX idx_nodes_name_nocase ON nodes(lower(name));
CREATE INDEX idx_nodes_file_line ON nodes(file_path, start_line, start_column);
CREATE INDEX idx_edges_source_kind ON edges(source, kind);
CREATE INDEX idx_edges_target_kind ON edges(target, kind);
`

const SEED = {
  nodes: [
    { id: 'file:a', kind: 'file', name: 'app.ts', qualifiedName: 'src/app.ts', filePath: 'src/app.ts', startLine: 1, endLine: 9 },
    { id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts', startLine: 2, endLine: 5, isExported: true, signature: 'function main(): void' },
    { id: 'fn:entry', kind: 'function', name: 'entry', filePath: 'src/app.ts', startLine: 7, endLine: 9 },
    { id: 'file:b', kind: 'file', name: 'util.ts', qualifiedName: 'src/util.ts', filePath: 'src/util.ts', startLine: 1, endLine: 10 },
    { id: 'fn:helper', kind: 'function', name: 'helper', filePath: 'src/util.ts', startLine: 2, endLine: 4, isExported: true, docstring: 'Helper for entry points.', signature: 'function helper(): void' },
    { id: 'fn:render', kind: 'function', name: 'render', filePath: 'src/util.ts', startLine: 8, endLine: 10 },
    { id: 'file:c', kind: 'file', name: 'dep.ts', qualifiedName: 'src/dep.ts', filePath: 'src/dep.ts' },
    { id: 'fn:orphan', kind: 'function', name: 'orphan', filePath: 'src/dep.ts', startLine: 1, endLine: 2 },
    { id: 'file:test', kind: 'file', name: 'app.test.ts', qualifiedName: 'src/app.test.ts', filePath: 'src/app.test.ts' },
    { id: 'fn:test-main', kind: 'function', name: 'testMain', filePath: 'src/app.test.ts', startLine: 2, endLine: 5, isTest: true },
  ],
  edges: [
    { source: 'file:a', target: 'fn:main', kind: 'contains' },
    { source: 'file:a', target: 'fn:entry', kind: 'contains' },
    { source: 'file:b', target: 'fn:helper', kind: 'contains' },
    { source: 'file:b', target: 'fn:render', kind: 'contains' },
    { source: 'file:c', target: 'fn:orphan', kind: 'contains' },
    { source: 'file:test', target: 'fn:test-main', kind: 'contains' },
    { source: 'fn:main', target: 'fn:helper', kind: 'calls', line: 3 },
    { source: 'fn:main', target: 'fn:helper', kind: 'calls', line: 4 },
    { source: 'fn:main', target: 'fn:render', kind: 'calls', line: 5 },
    { source: 'fn:entry', target: 'fn:render', kind: 'calls', line: 8 },
    { source: 'fn:helper', target: 'fn:orphan', kind: 'references', line: 3 },
    { source: 'fn:render', target: 'fn:orphan', kind: 'calls', line: 9 },
    { source: 'fn:test-main', target: 'fn:main', kind: 'calls', line: 3 },
  ],
  files: [
    { path: 'src/app.ts', nodeCount: 2 },
    { path: 'src/util.ts', nodeCount: 2 },
    { path: 'src/dep.ts', nodeCount: 1 },
    { path: 'src/app.test.ts', nodeCount: 1, isTest: true },
  ],
}

/** Run the full read surface through one fresh connection, exactly as a tool call opens the store. */
function answerSnapshot(root: string): Record<string, unknown> {
  const db = openGraph(root)
  try {
    const at = { projectRoot: root }
    const impactWalk = (origin: CodegraphNodeId, depth: number) => walkImpact(db, origin, depth, 20000)
    const traceWalk = (from: CodegraphNodeId, to: CodegraphNodeId, maxDepth: number, maxPaths: number) => walkTrace(db, from, to, maxDepth, maxPaths, 20000)
    return {
      search: search(db, { operation: 'search', ...at, query: 'helper', limit: 10 }),
      searchCommon: search(db, { operation: 'search', ...at, query: 'e', limit: 10 }),
      node: node(db, { operation: 'node', ...at, symbol: 'main', limit: 10 }),
      callers: relations(db, { operation: 'callers', ...at, symbol: 'orphan', limit: 10 }),
      callees: relations(db, { operation: 'callees', ...at, symbol: 'main', limit: 10 }),
      impact: impact(db, { operation: 'impact', ...at, symbol: 'orphan', depth: 2, limit: 20 }, impactWalk),
      // Two equal-length routes main -> helper -> orphan and main -> render -> orphan must come
      // back in the same order, as must the equal-depth hits in impact and changed.
      trace: trace(db, { operation: 'trace', ...at, from: 'main', to: 'orphan', maxDepth: 4, maxPaths: 5 }, traceWalk),
      outline: outline(db, { operation: 'outline', ...at, file: 'src/app.ts', limit: 10 }),
      symbolAt: symbolAt(db, { operation: 'symbol_at', ...at, file: 'src/app.ts', line: 3, column: 2 }),
      files: files(db, { operation: 'files', ...at, limit: 10 }),
      tests: tests(db, { operation: 'tests', ...at, symbol: 'orphan', depth: 3, limit: 10 }, impactWalk),
      changed: changed(db, { operation: 'changed', ...at, files: ['src/app.ts'], depth: 2, limit: 20 }, impactWalk),
      status: status(db, root, 100),
    }
  } finally {
    db.close()
  }
}

function installSecondaryIndexes(root: string): void {
  const db = new DatabaseSync(databasePath(root))
  try {
    db.exec(SECONDARY_INDEXES)
  } finally {
    db.close()
  }
}

describe('optional secondary indexes', () => {
  it('leave every read answer and its ordering unchanged on an older unindexed graph', async () => {
    const root = await seedProject(SEED)
    roots.push(root)
    const unindexed = answerSnapshot(root)
    // The fixture mirrors an older schema-v4 writer: no secondary index exists before we add them.
    const before = new DatabaseSync(databasePath(root), { readOnly: true })
    expect(before.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").get()).toEqual({ c: 0 })
    before.close()

    installSecondaryIndexes(root)
    const indexed = answerSnapshot(root)

    // No `toMatchObject`: this asserts every field and every array order is identical.
    expect(indexed).toEqual(unindexed)
    // Guard against a vacuous comparison: the snapshot reaches the interesting graph shapes.
    expect((unindexed['trace'] as { paths: unknown[] }).paths).toHaveLength(2)
    expect((unindexed['tests'] as { tests: Array<{ node: { name: string } }> }).tests.map(entry => entry.node.name)).toEqual(['testMain'])
    expect((unindexed['impact'] as { entries: unknown[] }).entries.length).toBeGreaterThan(2)
    expect((unindexed['changed'] as { entries: unknown[] }).entries.length).toBeGreaterThan(0)
  })
})
