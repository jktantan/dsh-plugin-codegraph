import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph, { CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../src/index.ts'
import { DATABASE_RELATIVE_PATH, GraphPool, databasePath, openGraph } from '../src/database.ts'
import { toEdge, toFile, toNode } from '../src/rows.ts'
import { ftsPhrase, likeAnywhere, normalizeScope } from '../src/sql.ts'
import { walkImpact, walkTrace } from '../src/traverse.ts'
import { changed, explain, files, impact, node, relations, review, search, status, tests as testsQuery, trace } from '../src/queries.ts'
import { seedProject, writeGraphAt } from './fixture.ts'

const roots: string[] = []
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  // SQLite handles can outlive close() briefly on Windows (antivirus, indexers, or a worker
  // shutting down), so a just-closed database may report EBUSY for a few milliseconds. Retry the
  // temporary-directory cleanup; a real leak still exhausts the bounded retries and fails loudly.
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })))
})

async function project(seed: Parameters<typeof seedProject>[0]): Promise<string> {
  const root = await seedProject(seed)
  roots.push(root)
  return root
}

/** A two-file graph: `main` calls `helper` twice, `orphan` is unreferenced. */
const SEED = {
  nodes: [
    { id: 'file:app', kind: 'file', name: 'app.ts', qualifiedName: 'src/app.ts', filePath: 'src/app.ts' },
    { id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts', startLine: 1, endLine: 4, isExported: true },
    { id: 'fn:helper', kind: 'function', name: 'helper', filePath: 'src/util.ts', startLine: 2, endLine: 4, isExported: true, docstring: 'Does the work.', signature: '(): void' },
    { id: 'import:helper', kind: 'import', name: 'helper', filePath: 'src/app.ts', startLine: 1, endLine: 1 },
    { id: 'fn:orphan', kind: 'function', name: 'orphan', filePath: 'src/util.ts', startLine: 8, endLine: 9 },
    { id: 'py:helper', kind: 'function', name: 'helper', qualifiedName: 'py::helper', filePath: 'tool.py', language: 'python', startLine: 1, endLine: 2 },
  ],
  edges: [
    { source: 'file:app', target: 'fn:main', kind: 'contains' },
    { source: 'fn:main', target: 'fn:helper', kind: 'calls', line: 2 },
    { source: 'fn:main', target: 'fn:helper', kind: 'calls', line: 3 },
    { source: 'fn:helper', target: 'fn:orphan', kind: 'references', line: 3 },
  ],
  files: [
    { path: 'src/app.ts', nodeCount: 3 },
    { path: 'src/util.ts', nodeCount: 2 },
    { path: 'tool.py', language: 'python', nodeCount: 1 },
  ],
}

const AT = (root: string) => ({ projectRoot: root })

describe('graph database', () => {
  it('reports the database path a project root resolves to', () => {
    expect(databasePath('/repo')).toBe(join('/repo', DATABASE_RELATIVE_PATH))
  })

  it('fails as unavailable when the project has no graph', async () => {
    const root = await project({})
    await rm(databasePath(root))
    expect(() => openGraph(root)).toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_UNAVAILABLE' }),
    )
  })

  it('refuses a graph written in another format version', async () => {
    const root = await project({ formatVersion: 3 })
    expect(() => openGraph(root)).toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_UNSUPPORTED_FORMAT' }),
    )
  })

  it('refuses a graph that records no version at all', async () => {
    const root = await project({})
    const db = new DatabaseSync(databasePath(root))
    db.exec('DELETE FROM schema_versions')
    db.close()
    expect(() => openGraph(root)).toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_MALFORMED_INDEX' }),
    )
  })

  it('reuses a pooled connection and evicts the least recently used one', async () => {
    const first = await project(SEED)
    const second = await project(SEED)
    const pool = new GraphPool(1)
    const a = pool.acquire(first)
    // A cache hit returns the same live connection rather than reopening the file.
    expect(pool.acquire(first) === a).toBe(true)
    const b = pool.acquire(second)
    // Eviction CLOSES the connection it drops; a leaked-but-forgotten handle would still work.
    expect(() => a.prepare('SELECT 1')).toThrow(/not open/)
    expect(pool.acquire(first) === a).toBe(false)
    pool.close()
    expect(() => b.prepare('SELECT 1')).toThrow(/not open/)
    expect(() => pool.acquire(first)).toThrow(
      expect.objectContaining<Partial<CodegraphError>>({ code: 'CODEGRAPH_DISPOSED' }),
    )
  })
})

describe('connection identity', () => {
  // These two cases model POSIX unlink semantics: a file can be replaced or removed while a
  // connection to the old inode stays open. Windows refuses both (EBUSY) until every handle is
  // closed. On Windows the store's rootGate write barrier drains pooled readers before the writer
  // replaces the file; explicit release and replacement contracts are pinned by the tests below.
  it.skipIf(process.platform === 'win32')('reopens once the graph on disk is replaced, closing the stale connection', async () => {
    const root = await project(SEED)
    const pool = new GraphPool(4)
    const original = pool.acquire(root)
    expect(node(original, { operation: 'node', ...AT(root), symbol: 'main', limit: 5 }).node).not.toBeNull()

    // A real indexing run replaces the file wholesale (see tree-sitter's writeGraph): same path, new
    // on-disk identity.
    await writeGraphAt(root, { nodes: [{ id: 'fn:only', kind: 'function', name: 'only', filePath: 'src/only.ts' }] })

    const reopened = pool.acquire(root)
    // Compared as booleans, not `expect(reopened).not.toBe(original)`: vitest's failure-message
    // formatter can reach into a DatabaseSync it's printing, and one side of this comparison is
    // already closed by the time the assertion runs.
    expect(reopened === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(node(reopened, { operation: 'node', ...AT(root), symbol: 'only', limit: 5 }).node).not.toBeNull()
    pool.close()
  })

  it.skipIf(process.platform === 'win32')('keeps serving the cached connection when the path is transiently unstatable', async () => {
    const root = await project(SEED)
    const pool = new GraphPool(4)
    const original = pool.acquire(root)

    // The window an indexing run's atomic replace passes through between removing the old file and
    // renaming the new one into place: the path briefly resolves to nothing at all.
    await rm(databasePath(root))

    expect(pool.acquire(root) === original).toBe(true)
    expect(() => original.prepare('SELECT 1')).not.toThrow()
    pool.close()
  })

  it.skipIf(process.platform !== 'win32')('reopens after an explicit forget releases the handle so Windows can replace the graph', async () => {
    const root = await project(SEED)
    const pool = new GraphPool(4)
    const original = pool.acquire(root)

    // The query path returns its lease to the pool; an explicit forget (or the rootGate write barrier
    // used during indexing) closes the idle handle. Without that release the fixture's unlink fails
    // EBUSY on Windows and the writer cannot install a new graph.
    pool.forget(root)
    await writeGraphAt(root, { nodes: [{ id: 'fn:only', kind: 'function', name: 'only', filePath: 'src/only.ts' }] })

    const reopened = pool.acquire(root)
    expect(reopened === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(node(reopened, { operation: 'node', ...AT(root), symbol: 'only', limit: 5 }).node).not.toBeNull()
    pool.close()
  })
})

describe('durable row mapping', () => {
  const base = {
    id: 'n', kind: 'function', name: 'n', qualified_name: 'n', file_path: 'a.ts', language: 'typescript',
    start_line: 1, end_line: 2, start_column: 0, end_column: 0, docstring: null, signature: null,
    visibility: null, is_exported: 1, is_async: 0, is_static: 0, is_abstract: 0,
    decorators: null, type_parameters: null, updated_at: 1,
  }

  it('normalizes absent optional values instead of surfacing null', () => {
    const mapped = toNode(base)
    expect(mapped.docstring).toBeUndefined()
    expect(mapped.decorators).toEqual([])
    expect(mapped.isExported).toBe(true)
    expect(mapped.isAsync).toBe(false)
  })

  it('parses JSON array columns', () => {
    const mapped = toNode({ ...base, decorators: '["@Inject"]', is_async: 1 })
    expect(mapped.decorators).toEqual(['@Inject'])
    expect(mapped.isAsync).toBe(true)
  })

  it.each([
    ['a non-text column', { ...base, name: 7 }, /non-text "name"/],
    ['a non-integer column', { ...base, start_line: 'one' }, /non-integer "start_line"/],
    ['a non-text optional column', { ...base, docstring: 7 }, /non-text "docstring"/],
    ['unparseable JSON', { ...base, decorators: '[' }, /unparseable "decorators"/],
    ['a non-array JSON value', { ...base, decorators: '{}' }, /non-string-array "decorators"/],
    ['a JSON array of non-strings', { ...base, decorators: '[1]' }, /non-string-array "decorators"/],
  ])('fails loud on %s', (_label, row, pattern) => {
    expect(() => toNode(row)).toThrow(pattern)
  })

  it('maps edges and files, treating a NULL site as absent', () => {
    const edge = toEdge({
      edge_source: 'a', edge_target: 'b', edge_kind: 'calls',
      edge_line: null, edge_col: 3, edge_provenance: 'tree-sitter',
    })
    expect(edge).toEqual({ source: 'a', target: 'b', kind: 'calls', column: 3, provenance: 'tree-sitter' })
    expect(toFile({
      path: 'a.ts', language: 'typescript', size: 1, node_count: 2, modified_at: 3, indexed_at: 4,
    })).toEqual({ path: 'a.ts', language: 'typescript', size: 1, nodeCount: 2, modifiedAt: 3, indexedAt: 4 })
  })
})

describe('query text escaping', () => {
  it('makes an arbitrary string one literal FTS phrase', () => {
    expect(ftsPhrase('a AND "b"')).toBe('"a AND ""b"""*')
  })

  it('escapes LIKE wildcards so they match literally', () => {
    expect(likeAnywhere('a_b%c\\d')).toBe('%a\\_b\\%c\\\\d%')
  })

  it('normalizes a project-relative scope and drops whole-project spellings', () => {
    expect(normalizeScope(undefined)).toBeUndefined()
    expect(normalizeScope('')).toBeUndefined()
    expect(normalizeScope('./')).toBeUndefined()
    expect(normalizeScope('.')).toBeUndefined()
    expect(normalizeScope('./src\\util///')).toBe('src/util')
  })
})

describe('graph queries', () => {
  it('ranks a declaration above a same-named import and reports alternatives', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = node(db, { operation: 'node', ...AT(root), symbol: 'helper', limit: 5 })
    expect(result.node?.filePath).toBe('src/util.ts')
    expect(result.node?.kind).toBe('function')
    expect(result.alternatives.map(entry => entry.kind)).toContain('import')
    expect(result.incoming.map(relation => relation.node.name)).toContain('main')
    expect(result.outgoing.map(relation => relation.node.name)).toContain('orphan')
    db.close()
  })

  it('answers a name that matches nothing with a null subject', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    expect(node(db, { operation: 'node', ...AT(root), symbol: 'absent', limit: 5 }).node).toBeNull()
    expect(relations(db, { operation: 'callers', ...AT(root), symbol: 'absent', limit: 5 }).subject).toBeNull()
    expect(impact(db, { operation: 'impact', ...AT(root), symbol: 'absent', depth: 2, limit: 5 },
      (origin, depth) => walkImpact(db, origin, depth, 100)).subject).toBeNull()
    expect(trace(db, { operation: 'trace', ...AT(root), from: 'absent', to: 'main', maxDepth: 3, maxPaths: 2 },
      (from, to, d, p) => walkTrace(db, from, to, d, p, 100)).paths).toEqual([])
    db.close()
  })

  it('collapses repeated call sites into one counted relation', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const callers = relations(db, { operation: 'callers', ...AT(root), symbol: 'helper', limit: 5 })
    expect(callers.relations).toHaveLength(1)
    expect(callers.relations[0]?.siteCount).toBe(2)
    expect(callers.relations[0]?.edge.line).toBe(2)
    expect(callers.total).toBe(1)
    expect(callers.truncated).toBe(false)
    const callees = relations(db, { operation: 'callees', ...AT(root), symbol: 'main', limit: 5 })
    expect(callees.relations.map(relation => relation.node.name)).toEqual(['helper'])
    db.close()
  })

  it('reports truncation when the limit cuts the answer', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = search(db, { operation: 'search', ...AT(root), query: 'helper', limit: 1 })
    expect(result.nodes).toHaveLength(1)
    expect(result.total).toBeGreaterThan(1)
    expect(result.truncated).toBe(true)
    db.close()
  })

  it('filters search by kind and language', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const byKind = search(db, { operation: 'search', ...AT(root), query: 'helper', kind: 'import', limit: 10 })
    expect(byKind.nodes.map(entry => entry.kind)).toEqual(['import'])
    const byLanguage = search(db, { operation: 'search', ...AT(root), query: 'helper', language: 'python', limit: 10 })
    expect(byLanguage.nodes.map(entry => entry.filePath)).toEqual(['tool.py'])
    db.close()
  })

  it('walks dependents outward and stops at the requested depth', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const deep = impact(db, { operation: 'impact', ...AT(root), symbol: 'orphan', depth: 2, limit: 10 },
      (origin, depth) => walkImpact(db, origin, depth, 100))
    expect(deep.entries.map(entry => [entry.node.name, entry.distance]))
      .toEqual([['helper', 1], ['main', 2]])
    const shallow = impact(db, { operation: 'impact', ...AT(root), symbol: 'orphan', depth: 1, limit: 10 },
      (origin, depth) => walkImpact(db, origin, depth, 100))
    expect(shallow.entries.map(entry => entry.node.name)).toEqual(['helper'])
    db.close()
  })

  it('marks an impact answer truncated when the traversal budget runs out', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = impact(db, { operation: 'impact', ...AT(root), symbol: 'orphan', depth: 5, limit: 10 },
      (origin, depth) => walkImpact(db, origin, depth, 1))
    expect(result.truncated).toBe(true)
    db.close()
  })

  it('traces a path, and reports an empty path list for the reverse direction', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const forward = trace(db, { operation: 'trace', ...AT(root), from: 'main', to: 'orphan', maxDepth: 4, maxPaths: 3 },
      (from, to, d, p) => walkTrace(db, from, to, d, p, 100))
    expect(forward.paths).toHaveLength(1)
    expect(forward.paths[0]?.map(hop => hop.node.name)).toEqual(['main', 'helper', 'orphan'])
    const backward = trace(db, { operation: 'trace', ...AT(root), from: 'orphan', to: 'main', maxDepth: 4, maxPaths: 3 },
      (from, to, d, p) => walkTrace(db, from, to, d, p, 100))
    expect(backward.paths).toEqual([])
    db.close()
  })

  it('treats a symbol traced to itself as a zero-hop path', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = trace(db, { operation: 'trace', ...AT(root), from: 'main', to: 'main', maxDepth: 3, maxPaths: 2 },
      (from, to, d, p) => walkTrace(db, from, to, d, p, 100))
    expect(result.paths).toEqual([[{ node: result.from }]])
    db.close()
  })

  it('stops a trace sweep at its visit budget', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const paths = walkTrace(db, CodegraphNodeId('fn:main'), CodegraphNodeId('fn:orphan'), 5, 3, 1)
    expect(paths).toEqual([])
    db.close()
  })

  it('lists files by subtree and by glob', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    expect(files(db, { operation: 'files', ...AT(root), path: 'src/', limit: 10 }).files.map(f => f.path))
      .toEqual(['src/app.ts', 'src/util.ts'])
    expect(files(db, { operation: 'files', ...AT(root), pattern: '*.py', limit: 10 }).files.map(f => f.path))
      .toEqual(['tool.py'])
    const capped = files(db, { operation: 'files', ...AT(root), limit: 1 })
    expect(capped.truncated).toBe(true)
    expect(capped.total).toBe(3)
    db.close()
  })

  it('summarizes index size and freshness, and reports an empty index honestly', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const summary = status(db, root, 100)
    expect(summary.fileCount).toBe(3)
    expect(summary.nodeCount).toBe(6)
    expect(summary.edgeCount).toBe(4)
    expect(summary.formatVersion).toBe(4)
    expect(summary.indexedAt).toBe(20)
    expect(summary.languages[0]).toEqual({ language: 'typescript', fileCount: 2 })
    // None of SEED's files carry `text`, so none exist on disk — every one reads as stale-by-missing.
    expect(summary.staleFileCount).toBe(3)
    expect(summary.staleFileCountTruncated).toBe(false)
    db.close()

    const empty = await project({})
    const emptyDb = openGraph(empty)
    const emptyStatus = status(emptyDb, empty, 100)
    expect(emptyStatus.indexedAt).toBeNull()
    expect(emptyStatus.staleFileCount).toBe(0)
    expect(emptyStatus.staleFileCountTruncated).toBe(false)
    emptyDb.close()
  })
})

/** A change in src/lib.ts at line 12: one exported declaration with direct and transitive tests. */
const REVIEW_SEED = {
  nodes: [
    { id: 'file:lib', kind: 'file', name: 'lib.ts', qualifiedName: 'src/lib.ts', filePath: 'src/lib.ts' },
    { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', startLine: 10, endLine: 20, isExported: true },
    { id: 'fn:other', kind: 'function', name: 'other', filePath: 'src/lib.ts', startLine: 30, endLine: 35 },
    { id: 'fn:prodCaller', kind: 'function', name: 'prodCaller', filePath: 'src/app.ts', startLine: 1, endLine: 5 },
    { id: 'fn:prodWrapper', kind: 'function', name: 'prodWrapper', filePath: 'src/app.ts', startLine: 10, endLine: 12 },
    { id: 'fn:testCaller', kind: 'function', name: 'testCaller', filePath: 'tests/lib.test.ts', startLine: 1, endLine: 5, isTest: true },
    { id: 'fn:testCaller2', kind: 'function', name: 'testCaller2', filePath: 'tests/lib.test.ts', startLine: 8, endLine: 12, isTest: true },
  ],
  edges: [
    { source: 'fn:prodCaller', target: 'fn:target', kind: 'calls', line: 12 },
    { source: 'fn:prodWrapper', target: 'fn:prodCaller', kind: 'calls', line: 11 },
    { source: 'fn:testCaller', target: 'fn:target', kind: 'calls', line: 3 },
    { source: 'fn:testCaller2', target: 'fn:prodWrapper', kind: 'calls', line: 8 },
  ],
  files: [
    { path: 'src/lib.ts', nodeCount: 2 },
    { path: 'src/app.ts', nodeCount: 2 },
    { path: 'tests/lib.test.ts', nodeCount: 2, isTest: true },
  ],
}

/** One production declaration, one production caller and one test caller of it. */
const TEST_SEED = {
  nodes: [
    { id: 'file:lib', kind: 'file', name: 'lib.ts', qualifiedName: 'src/lib.ts', filePath: 'src/lib.ts' },
    { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', isExported: true },
    { id: 'fn:prodCaller', kind: 'function', name: 'prodCaller', filePath: 'src/app.ts' },
    { id: 'file:app', kind: 'file', name: 'app.ts', qualifiedName: 'src/app.ts', filePath: 'src/app.ts' },
    { id: 'file:test', kind: 'file', name: 'lib.test.ts', qualifiedName: 'tests/lib.test.ts', filePath: 'tests/lib.test.ts', isTest: true },
    { id: 'fn:testCaller', kind: 'function', name: 'testCaller', filePath: 'tests/lib.test.ts', isTest: true },
  ],
  edges: [
    { source: 'file:lib', target: 'fn:target', kind: 'contains' },
    { source: 'file:app', target: 'fn:prodCaller', kind: 'contains' },
    { source: 'fn:prodCaller', target: 'fn:target', kind: 'calls', line: 2 },
    { source: 'file:test', target: 'fn:testCaller', kind: 'contains' },
    { source: 'fn:testCaller', target: 'fn:target', kind: 'calls', line: 4 },
  ],
  files: [
    { path: 'src/lib.ts', nodeCount: 1 },
    { path: 'src/app.ts', nodeCount: 1 },
    { path: 'tests/lib.test.ts', nodeCount: 1, isTest: true },
  ],
}

const impactWalk = (db: ReturnType<typeof openGraph>) => (origin: CodegraphNodeId, depth: number, _budget?: number) =>
  walkImpact(db, origin, depth, 100)

describe('test awareness and change surface', () => {
  it('keeps writable seeded projects isolated when they share an in-memory graph template', async () => {
    const first = await project(TEST_SEED)
    const second = await project(TEST_SEED)
    expect(first).not.toBe(second)
    const writer = new DatabaseSync(databasePath(first))
    writer.exec("DROP TABLE test_nodes; DROP TABLE test_files; UPDATE nodes SET name = 'changed' WHERE id = 'fn:target'")
    writer.close()
    const mutated = openGraph(first)
    const untouched = openGraph(second)
    const changedCopy = explain(mutated, { operation: 'explain', ...AT(first), symbol: 'target', depth: 5, limit: 10 }, impactWalk(mutated))
    expect(changedCopy.testMetadata).toBe(false)
    const intactCopy = explain(untouched, { operation: 'explain', ...AT(second), symbol: 'target', depth: 5, limit: 10 }, impactWalk(untouched))
    expect(intactCopy.testMetadata).toBe(true)
    expect(intactCopy.subject?.name).toBe('target')
    mutated.close()
    untouched.close()
  })

  it('exposes test markers on nodes and files', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    expect(node(db, { operation: 'node', ...AT(root), symbol: 'testCaller', limit: 5 }).node?.isTest).toBe(true)
    expect(node(db, { operation: 'node', ...AT(root), symbol: 'target', limit: 5 }).node?.isTest).toBeUndefined()
    const listed = files(db, { operation: 'files', ...AT(root), limit: 10 })
    expect(listed.files.find(file => file.path === 'tests/lib.test.ts')?.isTest).toBe(true)
    expect(listed.files.find(file => file.path === 'src/lib.ts')?.isTest).toBeUndefined()
    db.close()
  })

  it('distinguishes test callers in impact and reports counts', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const result = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    const names = result.entries.map(entry => entry.node.name).sort()
    expect(names).toEqual(['prodCaller', 'testCaller'])
    expect(result.entries.find(entry => entry.node.name === 'testCaller')?.isTest).toBe(true)
    expect(result.entries.find(entry => entry.node.name === 'prodCaller')?.isTest).toBeUndefined()
    expect(result.productionCount).toBe(1)
    expect(result.testCount).toBe(1)
    db.close()
  })

  it('lists only dependent tests through the tests operation', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const result = testsQuery(db, { operation: 'tests', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(result.kind).toBe('tests')
    expect(result.subject?.name).toBe('target')
    expect(result.tests.map(entry => entry.node.name)).toEqual(['testCaller'])
    expect(result.tests[0]?.isTest).toBe(true)
    expect(result.total).toBe(1)
    expect(result.truncated).toBe(false)
    db.close()
  })

  it('briefs a symbol with direct production/test callers, callees and indexed test reach in one query', async () => {
    const root = await project({
      nodes: [
        { id: 'fn:target', kind: 'function', name: 'target', qualifiedName: 'target', filePath: 'src/lib.ts', signature: 'target(): void', docstring: 'The target.', isExported: true },
        { id: 'fn:prodCallerA', kind: 'function', name: 'prodCallerA', filePath: 'src/app.ts' },
        { id: 'fn:prodCallerB', kind: 'function', name: 'prodCallerB', filePath: 'src/app.ts' },
        { id: 'fn:testCallerA', kind: 'function', name: 'testCallerA', filePath: 'tests/lib.test.ts', isTest: true },
        { id: 'fn:testCallerB', kind: 'function', name: 'testCallerB', filePath: 'tests/lib.test.ts', isTest: true },
        { id: 'fn:prodCallee', kind: 'function', name: 'prodCallee', filePath: 'src/helper.ts' },
        { id: 'fn:testCallee', kind: 'function', name: 'testCallee', filePath: 'tests/lib.test.ts', isTest: true },
        { id: 'fn:referenceOnly', kind: 'function', name: 'referenceOnly', filePath: 'src/app.ts' },
      ],
      edges: [
        { source: 'fn:prodCallerA', target: 'fn:target', kind: 'calls', line: 2 },
        { source: 'fn:prodCallerA', target: 'fn:target', kind: 'calls', line: 3 },
        { source: 'fn:prodCallerB', target: 'fn:target', kind: 'calls', line: 4 },
        { source: 'fn:testCallerA', target: 'fn:target', kind: 'calls', line: 5 },
        { source: 'fn:testCallerB', target: 'fn:target', kind: 'calls', line: 6 },
        { source: 'fn:target', target: 'fn:prodCallee', kind: 'calls', line: 7 },
        { source: 'fn:target', target: 'fn:testCallee', kind: 'calls', line: 8 },
        { source: 'fn:referenceOnly', target: 'fn:target', kind: 'references', line: 9 },
      ],
      files: [
        { path: 'src/lib.ts', nodeCount: 1 },
        { path: 'src/app.ts', nodeCount: 3 },
        { path: 'src/helper.ts', nodeCount: 1 },
        { path: 'tests/lib.test.ts', nodeCount: 3, isTest: true },
      ],
    })
    const db = openGraph(root)
    const full = explain(db, { operation: 'explain', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(full.subject).toMatchObject({ id: 'fn:target', name: 'target', signature: 'target(): void', docstring: 'The target.', isExported: true })
    expect(full.ambiguous).toBe(false)
    expect(full.candidates).toEqual([])
    expect(full.testMetadata).toBe(true)
    expect(full.callers.map(relation => relation.node.name)).toEqual(['prodCallerA', 'prodCallerB'])
    expect(full.callers[0]?.siteCount).toBe(2)
    expect(full.callersTotal).toBe(2)
    expect(full.testCallers?.map(relation => relation.node.name)).toEqual(['testCallerA', 'testCallerB'])
    expect(full.testCallersTotal).toBe(2)
    expect(full.callees.map(relation => relation.node.name)).toEqual(['prodCallee'])
    expect(full.calleesTotal).toBe(1)
    expect(full.testCallees?.map(relation => relation.node.name)).toEqual(['testCallee'])
    expect(full.testCalleesTotal).toBe(1)
    expect(full.tests?.map(entry => entry.node.name)).toEqual(['testCallerA', 'testCallerB'])
    expect(full.testsTotal).toBe(2)
    expect(full.testsTruncated).toBe(false)
    expect(full.risk).toEqual({
      testMetadata: true,
      exported: true,
      directProduction: 3,
      transitiveProduction: 0,
      indexedTests: 2,
      directTests: 2,
      transitiveTests: 0,
      directCallersWithoutIndexedTest: 3,
      directCallersChecked: 3,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
    })

    const capped = explain(db, { operation: 'explain', ...AT(root), symbol: 'target', depth: 5, limit: 1 }, impactWalk(db))
    expect(capped.callers.map(relation => relation.node.name)).toEqual(['prodCallerA'])
    expect(capped.callersTotal).toBe(2)
    expect(capped.testCallers?.map(relation => relation.node.name)).toEqual(['testCallerA'])
    expect(capped.testCallersTotal).toBe(2)
    expect(capped.callees).toHaveLength(1)
    expect(capped.testCallees).toHaveLength(1)
    expect(capped.tests?.map(entry => entry.node.name)).toEqual(['testCallerA'])
    expect(capped.testsTotal).toBe(2)
    expect(capped.testsTruncated).toBe(true)
    expect(capped.risk).toMatchObject({ directProduction: 3, indexedTests: 2, directCallersWithoutIndexedTest: 3 })
    db.close()
  })

  it('lists ambiguous explain candidates without guessing and resolves them with path', async () => {
    const root = await project({
      nodes: [
        { id: 'fn:runA', kind: 'function', name: 'run', qualifiedName: 'run', filePath: 'src/a.ts', isExported: true },
        { id: 'fn:runB', kind: 'function', name: 'run', qualifiedName: 'run', filePath: 'src/b.ts', isExported: true },
        { id: 'fn:caller', kind: 'function', name: 'caller', filePath: 'src/use.ts' },
      ],
      edges: [
        { source: 'fn:caller', target: 'fn:runA', kind: 'calls', line: 3 },
      ],
      files: [
        { path: 'src/a.ts', nodeCount: 1 },
        { path: 'src/b.ts', nodeCount: 1 },
        { path: 'src/use.ts', nodeCount: 1 },
      ],
    })
    const db = openGraph(root)
    const ambiguous = explain(db, { operation: 'explain', ...AT(root), symbol: 'run', depth: 5, limit: 10 }, impactWalk(db))
    expect(ambiguous.subject).toBeNull()
    expect(ambiguous.ambiguous).toBe(true)
    expect(ambiguous.candidates.map(candidate => candidate.id).sort()).toEqual(['fn:runA', 'fn:runB'])
    expect(ambiguous.callers).toEqual([])
    expect(ambiguous.callersTotal).toBe(0)
    expect(ambiguous.testCallers).toEqual([])
    expect(ambiguous.testCallersTotal).toBe(0)
    expect(ambiguous.callees).toEqual([])
    expect(ambiguous.calleesTotal).toBe(0)
    expect(ambiguous.testCallees).toEqual([])
    expect(ambiguous.testCalleesTotal).toBe(0)
    expect(ambiguous.tests).toEqual([])
    expect(ambiguous.testsTotal).toBe(0)
    expect(ambiguous.testsTruncated).toBe(false)
    expect(ambiguous.testMetadata).toBe(true)
    expect(ambiguous.risk).toBeUndefined()

    const resolved = explain(db, { operation: 'explain', ...AT(root), symbol: 'run', path: 'src/a.ts', depth: 5, limit: 10 }, impactWalk(db))
    expect(resolved.subject?.id).toBe('fn:runA')
    expect(resolved.ambiguous).toBe(false)
    expect(resolved.callers.map(relation => relation.node.name)).toEqual(['caller'])
    expect(resolved.callersTotal).toBe(1)
    expect(resolved.tests).toEqual([])
    expect(resolved.risk).toMatchObject({ testMetadata: true, exported: true, directProduction: 1, indexedTests: 0 })

    const missing = explain(db, { operation: 'explain', ...AT(root), symbol: 'nowhere', depth: 5, limit: 10 }, impactWalk(db))
    expect(missing.subject).toBeNull()
    expect(missing.ambiguous).toBe(false)
    expect(missing.candidates).toEqual([])
    expect(missing.risk).toBeUndefined()
    db.close()
  })

  it('marks explain test groups and test reach as unknown on a graph without test metadata', async () => {
    const root = await project(TEST_SEED)
    const writer = new DatabaseSync(databasePath(root))
    writer.exec('DROP TABLE test_nodes; DROP TABLE test_files;')
    writer.close()
    const db = openGraph(root)
    const result = explain(db, { operation: 'explain', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(result.subject?.name).toBe('target')
    expect(result.testMetadata).toBe(false)
    expect(result.callers.map(relation => relation.node.name)).toEqual(['prodCaller', 'testCaller'])
    expect(result.callersTotal).toBe(2)
    expect(result.testCallers).toBeNull()
    expect(result.testCallersTotal).toBeNull()
    expect(result.callees).toEqual([])
    expect(result.calleesTotal).toBe(0)
    expect(result.testCallees).toBeNull()
    expect(result.testCalleesTotal).toBeNull()
    expect(result.tests).toBeNull()
    expect(result.testsTotal).toBeNull()
    expect(result.testsTruncated).toBeNull()
    expect(result.risk).toEqual({
      testMetadata: false,
      exported: true,
      directProduction: null,
      transitiveProduction: null,
      indexedTests: null,
      directTests: null,
      transitiveTests: null,
      directCallersWithoutIndexedTest: null,
      directCallersChecked: 0,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
    })
    const missing = explain(db, { operation: 'explain', ...AT(root), symbol: 'nowhere', depth: 5, limit: 10 }, impactWalk(db))
    expect(missing).toMatchObject({
      subject: null, ambiguous: false, candidates: [], testMetadata: false,
      callers: [], testCallers: null, testCallersTotal: null,
      callees: [], testCallees: null, testCalleesTotal: null,
      tests: null, testsTotal: null, testsTruncated: null,
    })
    expect(missing.risk).toBeUndefined()
    db.close()
  })

  it('reports a lower bound when the explain walk is exhausted', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const base = impactWalk(db)
    const partial = (origin: CodegraphNodeId, depth: number, budget?: number) => {
      const result = base(origin, depth, budget)
      return budget === undefined ? { ...result, exhausted: true } : result
    }
    const result = explain(db, { operation: 'explain', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, partial)
    expect(result.tests?.map(entry => entry.node.name)).toEqual(['testCaller'])
    expect(result.testsTotal).toBe(1)
    expect(result.testsTruncated).toBe(true)
    expect(result.risk).toMatchObject({ walkExhausted: true, directCallersChecked: 1, directCallersWithoutIndexedTest: 1 })
    db.close()
  })

  it('maps explicit changed files to declarations and groups their affected callers', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const result = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], source: 'files', depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.kind).toBe('changed')
    expect(result.source).toBe('files')
    expect(result.files).toEqual([
      expect.objectContaining({ path: 'src/lib.ts', indexed: true }),
    ])
    expect(result.files[0]?.symbols.map(symbol => symbol.name)).toEqual(['target'])
    expect(result.entries.map(entry => entry.node.name).sort()).toEqual(['prodCaller', 'testCaller'])
    expect(result.testCount).toBe(1)
    expect(result.productionCount).toBe(1)
    expect(result.total).toBe(2)
    expect(result.ambiguous).toBe(false)
    db.close()
  })

  it('matches review spans to declarations and reports direct callers, reachable tests and risk', async () => {
    const root = await project(REVIEW_SEED)
    const db = openGraph(root)
    const result = review(db, {
      operation: 'review', ...AT(root),
      files: [{ path: 'src/lib.ts', spans: [{ start: 12, end: 14 }] }],
      depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.kind).toBe('review')
    expect(result.files).toEqual([{
      path: 'src/lib.ts', indexed: true,
      symbols: [expect.objectContaining({ name: 'target', startLine: 10, endLine: 20 })],
      spans: [{ start: 12, end: 14 }],
    }])
    expect(result.entries.map(entry => entry.node.name)).toEqual(['prodCaller'])
    expect(result.total).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.tests.map(entry => entry.node.name).sort()).toEqual(['testCaller', 'testCaller2'])
    expect(result.testsTotal).toBe(2)
    expect(result.testsTruncated).toBe(false)
    expect(result.productionCount).toBe(1)
    expect(result.testCount).toBe(2)
    expect(result.risk).toEqual({
      testMetadata: true,
      directProduction: 1,
      transitiveProduction: 1,
      indexedTests: 2,
      directTests: 1,
      transitiveTests: 1,
      directCallersWithoutIndexedTest: 0,
      directCallersChecked: 1,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
      changedSymbols: 1,
      changedExported: 1,
      changedProductionSymbols: 1,
      symbolsWithoutIndexedTest: 0,
    })
    db.close()
  })

  it('caps review callers and tests independently and keeps totals ahead of the caps', async () => {
    const root = await project(REVIEW_SEED)
    const db = openGraph(root)
    const result = review(db, {
      operation: 'review', ...AT(root),
      files: [{ path: 'src/lib.ts', spans: [{ start: 12, end: 14 }] }],
      depth: 5, limit: 1,
    }, impactWalk(db))
    expect(result.entries.map(entry => entry.node.name)).toEqual(['prodCaller'])
    expect(result.total).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.tests).toHaveLength(1)
    expect(result.testsTotal).toBe(2)
    expect(result.testsTruncated).toBe(true)
    expect(result.productionCount).toBe(1)
    expect(result.testCount).toBe(2)
    db.close()
  })

  it('returns an empty review surface when no declaration intersects the supplied spans', async () => {
    const root = await project(REVIEW_SEED)
    const db = openGraph(root)
    const result = review(db, {
      operation: 'review', ...AT(root),
      files: [{ path: 'src/lib.ts', spans: [{ start: 1, end: 2 }] }],
      depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.files[0]?.symbols).toEqual([])
    expect(result.entries).toEqual([])
    expect(result.tests).toEqual([])
    expect(result.total).toBe(0)
    expect(result.testsTotal).toBe(0)
    expect(result.risk).toMatchObject({
      testMetadata: true, changedSymbols: 0, changedExported: 0, changedProductionSymbols: 0,
      symbolsWithoutIndexedTest: 0, directProduction: 0, transitiveProduction: 0, indexedTests: 0,
      directCallersWithoutIndexedTest: 0, directCallersChecked: 0,
    })
    db.close()
  })

  it('marks a reviewed test file as test code', async () => {
    const root = await project(REVIEW_SEED)
    const db = openGraph(root)
    const result = review(db, {
      operation: 'review', ...AT(root),
      files: [{ path: 'tests/lib.test.ts', spans: [{ start: 1, end: 5 }] }],
      depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.files[0]?.isTest).toBe(true)
    expect(result.files[0]?.symbols.map(symbol => symbol.name)).toEqual(['testCaller'])
    db.close()
  })

  it('deduplicates a caller reached from two changed declarations and flags an exhausted walk', async () => {
    const root = await project({
      nodes: [
        { id: 'fn:a', kind: 'function', name: 'a', filePath: 'a.ts', startLine: 1, endLine: 2 },
        { id: 'fn:b', kind: 'function', name: 'b', filePath: 'a.ts', startLine: 3, endLine: 4 },
        { id: 'fn:caller', kind: 'function', name: 'caller', filePath: 'app.ts', startLine: 1, endLine: 2 },
        { id: 'fn:test', kind: 'function', name: 'test', filePath: 'tests/a.spec.ts', startLine: 1, endLine: 2, isTest: true },
      ],
      edges: [
        { source: 'fn:caller', target: 'fn:a', kind: 'calls', line: 1 },
        { source: 'fn:caller', target: 'fn:b', kind: 'calls', line: 2 },
        { source: 'fn:test', target: 'fn:caller', kind: 'calls', line: 3 },
      ],
      files: [
        { path: 'a.ts', nodeCount: 2 },
        { path: 'app.ts', nodeCount: 1 },
        { path: 'tests/a.spec.ts', nodeCount: 1, isTest: true },
      ],
    })
    const db = openGraph(root)
    const request = {
      operation: 'review' as const, ...AT(root),
      files: [{ path: 'a.ts', spans: [{ start: 1, end: 4 }] }],
      depth: 5, limit: 10,
    }
    const result = review(db, request, (origin, depth, budget) => walkImpact(db, origin, depth, budget ?? 100))
    expect(result.entries.map(entry => entry.node.name)).toEqual(['caller'])
    expect(result.tests.map(entry => entry.node.name)).toEqual(['test'])
    expect(result.total).toBe(1)
    expect(result.testsTotal).toBe(1)
    expect(result.risk.walkExhausted).toBe(false)
    expect(result.risk.directCallersWithoutIndexedTest).toBe(0)

    const exhausted = review(db, request, (origin, depth) => walkImpact(db, origin, depth, 1))
    expect(exhausted.entries.map(entry => entry.node.name)).toEqual(['caller'])
    expect(exhausted.truncated).toBe(true)
    expect(exhausted.risk.walkExhausted).toBe(true)
    expect(exhausted.risk.directCallersChecked).toBe(1)
    db.close()
  })

  it('deduplicates review files, drops unnormalizable paths and applies the path scope before risk', async () => {
    const root = await project(REVIEW_SEED)
    const db = openGraph(root)
    const result = review(db, {
      operation: 'review', ...AT(root), path: 'src/app.ts',
      files: [
        { path: 'src/lib.ts', spans: [{ start: 12, end: 14 }] },
        { path: 'src/lib.ts', spans: [{ start: 30, end: 31 }] },
        { path: '.', spans: [{ start: 1, end: 1 }] },
      ],
      depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.files).toEqual([])
    expect(result.entries).toEqual([])
    expect(result.tests).toEqual([])
    expect(result.testsTotal).toBe(0)
    expect(result.risk).toMatchObject({
      testMetadata: true, changedSymbols: 0, changedExported: 0, changedProductionSymbols: 0,
      directProduction: 0, transitiveProduction: 0, indexedTests: 0, symbolsWithoutIndexedTest: 0,
    })

    const scoped = review(db, {
      operation: 'review', ...AT(root), path: 'src',
      files: [
        { path: 'src/lib.ts', spans: [{ start: 12, end: 14 }] },
        { path: 'tests/lib.test.ts', spans: [{ start: 1, end: 5 }] },
      ],
      depth: 5, limit: 10,
    }, impactWalk(db))
    expect(scoped.files.map(file => file.path)).toEqual(['src/lib.ts'])
    expect(scoped.entries.map(entry => entry.node.name)).toEqual(['prodCaller'])
    expect(scoped.tests).toEqual([])
    expect(scoped.testsTotal).toBe(0)
    expect(scoped.risk).toMatchObject({
      testMetadata: true, changedSymbols: 1, changedExported: 1, changedProductionSymbols: 1,
      directProduction: 1, transitiveProduction: 1, indexedTests: 0, directTests: 0, transitiveTests: 0,
      symbolsWithoutIndexedTest: 1, directCallersWithoutIndexedTest: 0, directCallersChecked: 1,
    })
    db.close()
  })

  it('marks review test reach and test symbols as unknown on graphs without test metadata', async () => {
    const root = await project(REVIEW_SEED)
    const writer = new DatabaseSync(databasePath(root))
    writer.exec('DROP TABLE test_nodes; DROP TABLE test_files;')
    writer.close()
    const db = openGraph(root)
    const result = review(db, {
      operation: 'review', ...AT(root),
      files: [{ path: 'src/lib.ts', spans: [{ start: 12, end: 14 }] }],
      depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.entries.map(entry => entry.node.name).sort()).toEqual(['prodCaller', 'testCaller'])
    expect(result.tests).toEqual([])
    expect(result.risk).toEqual({
      testMetadata: false,
      directProduction: null,
      transitiveProduction: null,
      indexedTests: null,
      directTests: null,
      transitiveTests: null,
      directCallersWithoutIndexedTest: null,
      directCallersChecked: 0,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
      changedSymbols: 1,
      changedExported: 1,
      changedProductionSymbols: null,
      symbolsWithoutIndexedTest: null,
    })
    db.close()
  })

  it('attaches graph-only risk facts to impact and tests without changing their entries', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const surface = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(surface.entries.map(entry => entry.node.name).sort()).toEqual(['prodCaller', 'testCaller'])
    expect(surface.risk).toEqual({
      testMetadata: true,
      exported: true,
      directProduction: 1,
      transitiveProduction: 0,
      indexedTests: 1,
      directTests: 1,
      transitiveTests: 0,
      directCallersWithoutIndexedTest: 1,
      directCallersChecked: 1,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
    })
    const related = testsQuery(db, { operation: 'tests', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(related.risk).toEqual(surface.risk)
    expect(related.tests.map(entry => entry.node.name)).toEqual(['testCaller'])

    const local = impact(db, { operation: 'impact', ...AT(root), symbol: 'prodCaller', depth: 5, limit: 10 }, impactWalk(db))
    expect(local.entries).toEqual([])
    expect(local.risk).toMatchObject({
      testMetadata: true, exported: false,
      directProduction: 0, transitiveProduction: 0, indexedTests: 0,
      directTests: 0, transitiveTests: 0,
      directCallersWithoutIndexedTest: 0, directCallersChecked: 0,
      walkExhausted: false,
    })
    db.close()
  })

  it('counts transitive production and test dependents and a test reaching a direct caller', async () => {
    const root = await project({
      nodes: [
        { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', isExported: true },
        { id: 'fn:prodCaller', kind: 'function', name: 'prodCaller', filePath: 'src/app.ts' },
        { id: 'fn:prodWrapper', kind: 'function', name: 'prodWrapper', filePath: 'src/app.ts' },
        { id: 'fn:testCaller', kind: 'function', name: 'testCaller', filePath: 'tests/lib.test.ts', isTest: true },
        { id: 'fn:testCoveringCaller', kind: 'function', name: 'testCoveringCaller', filePath: 'tests/lib.test.ts', isTest: true },
      ],
      edges: [
        { source: 'fn:prodCaller', target: 'fn:target', kind: 'calls', line: 2 },
        { source: 'fn:prodWrapper', target: 'fn:prodCaller', kind: 'calls', line: 3 },
        { source: 'fn:testCaller', target: 'fn:target', kind: 'calls', line: 4 },
        { source: 'fn:testCoveringCaller', target: 'fn:prodCaller', kind: 'calls', line: 5 },
      ],
      files: [
        { path: 'src/lib.ts', nodeCount: 1 },
        { path: 'src/app.ts', nodeCount: 2 },
        { path: 'tests/lib.test.ts', nodeCount: 2, isTest: true },
      ],
    })
    const db = openGraph(root)
    const result = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(result.risk).toEqual({
      testMetadata: true,
      exported: true,
      directProduction: 1,
      transitiveProduction: 1,
      indexedTests: 2,
      directTests: 1,
      transitiveTests: 1,
      directCallersWithoutIndexedTest: 0,
      directCallersChecked: 1,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
    })
    db.close()
  })

  it('checks at most twenty direct production callers and treats an exhausted test walk as unknown', async () => {
    const callers = Array.from({ length: 21 }, (_, index) => `fn:c${index + 1}`)
    const root = await project({
      nodes: [
        { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', isExported: true },
        ...callers.map((id, index) => ({ id, kind: 'function', name: `c${index + 1}`, filePath: 'src/app.ts' })),
      ],
      edges: callers.map((id, index) => ({ source: id, target: 'fn:target', kind: 'calls', line: index + 1 })),
      files: [{ path: 'src/lib.ts', nodeCount: 1 }, { path: 'src/app.ts', nodeCount: 21 }],
    })
    const db = openGraph(root)
    const complete = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(complete.risk).toMatchObject({
      testMetadata: true, exported: true,
      directProduction: 21, indexedTests: 0,
      directCallersChecked: 20, directCallersWithoutIndexedTest: 20,
      walkExhausted: false,
    })

    const baseWalk = impactWalk(db)
    const exhaustedWalk = (origin: CodegraphNodeId, depth: number, budget?: number) => {
      if (String(origin) === 'fn:c1' && budget === 1000) return { hits: [], exhausted: true }
      return baseWalk(origin, depth, budget)
    }
    const partial = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, exhaustedWalk)
    expect(partial.risk).toMatchObject({
      directProduction: 21, directCallersChecked: 19,
      directCallersWithoutIndexedTest: 19, walkExhausted: true,
    })

    const changedPartial = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], source: 'files', depth: 5, limit: 10,
    }, exhaustedWalk)
    expect(changedPartial.risk).toMatchObject({
      directCallersChecked: 19, directCallersWithoutIndexedTest: 19, walkExhausted: true,
    })
    db.close()
  })

  it('scopes changed risk to the path filter and keeps test symbols out of production counts', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const scoped = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], path: 'src', source: 'files', depth: 5, limit: 10,
    }, impactWalk(db))
    expect(scoped.entries.map(entry => entry.node.name)).toEqual(['prodCaller'])
    expect(scoped.productionCount).toBe(1)
    expect(scoped.testCount).toBe(0)
    expect(scoped.risk).toEqual({
      testMetadata: true,
      directProduction: 1,
      transitiveProduction: 0,
      indexedTests: 0,
      directTests: 0,
      transitiveTests: 0,
      directCallersWithoutIndexedTest: 1,
      directCallersChecked: 1,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
      changedSymbols: 1,
      changedExported: 1,
      changedProductionSymbols: 1,
      symbolsWithoutIndexedTest: 1,
    })

    const both = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts', 'tests/lib.test.ts'], source: 'files', depth: 5, limit: 10,
    }, impactWalk(db))
    expect(both.risk).toMatchObject({
      changedSymbols: 2, changedExported: 1,
      changedProductionSymbols: 1, symbolsWithoutIndexedTest: 0,
      directProduction: 1, indexedTests: 1, directTests: 1, transitiveTests: 0,
    })
    db.close()
  })

  it('reports an exhausted changed walk as a lower bound', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const baseWalk = impactWalk(db)
    const exhaustedWalk = (origin: CodegraphNodeId, depth: number, budget?: number) => {
      if (String(origin) === 'fn:target' && budget === undefined) return { hits: [], exhausted: true }
      return baseWalk(origin, depth, budget)
    }
    const result = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], source: 'files', depth: 5, limit: 10,
    }, exhaustedWalk)
    expect(result.truncated).toBe(true)
    expect(result.risk).toMatchObject({
      testMetadata: true,
      directProduction: 0, indexedTests: 0,
      directCallersChecked: 0, directCallersWithoutIndexedTest: 0,
      walkExhausted: true,
      changedSymbols: 1, changedExported: 1,
      changedProductionSymbols: 1, symbolsWithoutIndexedTest: 1,
    })
    db.close()
  })

  it('passes graph-wide likely-internal unresolved counts into risk', async () => {
    const root = await project(TEST_SEED)
    const writer = new DatabaseSync(databasePath(root))
    writer.exec(`CREATE TABLE unresolved_refs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, file_path TEXT NOT NULL,
      callee_name TEXT NOT NULL, line INTEGER, col INTEGER, likely_external INTEGER DEFAULT 0)`)
    const insert = writer.prepare('INSERT INTO unresolved_refs (source, file_path, callee_name, likely_external) VALUES (?, ?, ?, ?)')
    insert.run('fn:prodCaller', 'src/app.ts', 'missingA', 0)
    insert.run('fn:prodCaller', 'src/app.ts', 'missingB', null)
    insert.run('fn:prodCaller', 'src/app.ts', 'external', 1)
    writer.close()
    const db = openGraph(root)
    const result = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(result.risk?.unresolvedLikelyInternal).toBe(2)
    const change = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], source: 'files', depth: 5, limit: 10,
    }, impactWalk(db))
    expect(change.risk?.unresolvedLikelyInternal).toBe(2)
    db.close()
  })

  it('reports an unindexed changed file without inventing symbols', async () => {
    const root = await project(TEST_SEED)
    const db = openGraph(root)
    const result = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/new.ts'], source: 'files', depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.files).toEqual([{ path: 'src/new.ts', indexed: false, symbols: [] }])
    expect(result.entries).toEqual([])
    expect(result.testCount).toBe(0)
    expect(result.productionCount).toBe(0)
    expect(result.risk).toMatchObject({
      testMetadata: true,
      directProduction: 0, transitiveProduction: 0, indexedTests: 0,
      directTests: 0, transitiveTests: 0,
      directCallersWithoutIndexedTest: 0, directCallersChecked: 0,
      walkExhausted: false,
      changedSymbols: 0, changedExported: 0,
      changedProductionSymbols: 0, symbolsWithoutIndexedTest: 0,
    })
    db.close()
  })

  it('falls back to stale indexed files when no changed paths are supplied', async () => {
    const root = await project({
      ...TEST_SEED,
      files: [
        { path: 'src/lib.ts', nodeCount: 1, text: 'export function target() {}\n', modifiedAt: 1 },
        { path: 'src/app.ts', nodeCount: 1, text: 'export function prodCaller() {}\n' },
        { path: 'tests/lib.test.ts', nodeCount: 1, text: 'testCaller()\n', isTest: true },
      ],
    })
    const db = openGraph(root)
    const result = changed(db, { operation: 'changed', ...AT(root), depth: 5, limit: 10 }, impactWalk(db))
    expect(result.source).toBe('staleness')
    expect(result.files.map(file => file.path)).toEqual(['src/lib.ts'])
    expect(result.entries.map(entry => entry.node.name).sort()).toEqual(['prodCaller', 'testCaller'])
    db.close()
  })

  it('lists skipped, excluded and parse-error paths with reasons through files and status', async () => {
    const root = await project({
      ...TEST_SEED,
      issues: [
        { path: 'node_modules/', reason: 'excluded', detail: 'node_modules is excluded', indexed: false },
        { path: 'src/broken.ts', reason: 'parse_error', detail: 'syntax error', indexed: true },
        { path: 'src/huge.ts', reason: 'too_large', detail: 'exceeds maxFileBytes', indexed: false },
      ],
    })
    const db = openGraph(root)
    const all = files(db, { operation: 'files', ...AT(root), limit: 10 })
    expect(all.issueTotal).toBe(3)
    expect(all.issuesTruncated).toBe(false)
    expect(all.issues?.map(issue => [issue.path, issue.reason, issue.indexed]).sort()).toEqual([
      ['node_modules/', 'excluded', false],
      ['src/broken.ts', 'parse_error', true],
      ['src/huge.ts', 'too_large', false],
    ])
    const scoped = files(db, { operation: 'files', ...AT(root), path: 'src/', limit: 10 })
    expect(scoped.issues?.map(issue => issue.path).sort()).toEqual(['src/broken.ts', 'src/huge.ts'])
    const capped = files(db, { operation: 'files', ...AT(root), limit: 1 })
    expect(capped.issueTotal).toBe(3)
    expect(capped.issues).toHaveLength(1)
    expect(capped.issuesTruncated).toBe(true)
    const report = status(db, root, 100)
    expect(report.fileIssueCount).toBe(3)
    expect(report.fileIssueCounts).toEqual({ excluded: 1, parse_error: 1, too_large: 1 })
    db.close()
  })

  it('still serves graphs written before the test and issue tables existed', async () => {
    const root = await project(TEST_SEED)
    const writer = new DatabaseSync(databasePath(root))
    writer.exec('DROP TABLE test_nodes; DROP TABLE test_files; DROP TABLE file_issues;')
    writer.close()
    const db = openGraph(root)
    const listed = files(db, { operation: 'files', ...AT(root), limit: 10 })
    expect(listed.files).toHaveLength(3)
    expect(listed.issues).toBeUndefined()
    expect(node(db, { operation: 'node', ...AT(root), symbol: 'testCaller', limit: 5 }).node?.isTest).toBeUndefined()
    const surface = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(surface.entries).toHaveLength(2)
    expect(surface.testCount).toBe(0)
    expect(surface.risk).toEqual({
      testMetadata: false,
      exported: true,
      directProduction: null,
      transitiveProduction: null,
      indexedTests: null,
      directTests: null,
      transitiveTests: null,
      directCallersWithoutIndexedTest: null,
      directCallersChecked: 0,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
    })
    const related = testsQuery(db, { operation: 'tests', ...AT(root), symbol: 'target', depth: 5, limit: 10 }, impactWalk(db))
    expect(related.tests).toEqual([])
    expect(related.risk).toEqual(surface.risk)
    const change = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], source: 'files', depth: 5, limit: 10,
    }, impactWalk(db))
    expect(change.risk).toEqual({
      testMetadata: false,
      directProduction: null,
      transitiveProduction: null,
      indexedTests: null,
      directTests: null,
      transitiveTests: null,
      directCallersWithoutIndexedTest: null,
      directCallersChecked: 0,
      walkExhausted: false,
      unresolvedLikelyInternal: null,
      changedSymbols: 1,
      changedExported: 1,
      changedProductionSymbols: null,
      symbolsWithoutIndexedTest: null,
    })
    expect(status(db, root, 100).fileIssueCount ?? 0).toBe(0)
    db.close()
  })
})

describe('index staleness', () => {
  it('finds no stale files when disk matches what the index recorded', async () => {
    const root = await project({ files: [{ path: 'a.ts', text: 'export const a = 1\n' }] })
    const db = openGraph(root)
    const summary = status(db, root, 100)
    expect(summary.staleFileCount).toBe(0)
    expect(summary.staleFileCountTruncated).toBe(false)
    db.close()
  })

  it('counts a file modified on disk after indexing as stale', async () => {
    const root = await project({ files: [{ path: 'a.ts', text: 'export const a = 1\n', modifiedAt: 1 }] })
    const db = openGraph(root)
    expect(status(db, root, 100).staleFileCount).toBe(1)
    db.close()
  })

  it('counts an indexed file that no longer exists as stale', async () => {
    const root = await project({ files: [{ path: 'gone.ts' }] })
    const db = openGraph(root)
    expect(status(db, root, 100).staleFileCount).toBe(1)
    db.close()
  })

  it('caps how many files it checks and reports a lower bound once the cap is hit', async () => {
    const root = await project({ files: [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.ts' }] })
    const db = openGraph(root)
    const summary = status(db, root, 1)
    expect(summary.staleFileCount).toBe(1)
    expect(summary.staleFileCountTruncated).toBe(true)
    db.close()
  })

  it('fails loud on a malformed file path', async () => {
    const root = await project({ files: [{ path: 'a.ts' }] })
    const write = new DatabaseSync(databasePath(root))
    // Same BLOB trick as the malformed-language test: TEXT affinity does not convert it, so it
    // survives the NOT NULL/PRIMARY KEY constraints and reaches the mapper as the wrong type.
    write.exec("UPDATE files SET path = x'07' WHERE path = 'a.ts'")
    write.close()
    const db = openGraph(root)
    expect(() => status(db, root, 100)).toThrow(/malformed file path/)
    db.close()
  })

  it('fails loud on a malformed file timestamp', async () => {
    const root = await project({ files: [{ path: 'a.ts' }] })
    const write = new DatabaseSync(databasePath(root))
    write.exec("UPDATE files SET modified_at = x'07' WHERE path = 'a.ts'")
    write.close()
    const db = openGraph(root)
    expect(() => status(db, root, 100)).toThrow(/malformed file timestamp/)
    db.close()
  })
})

describe('the store plugin', () => {
  async function mount(config?: Record<string, unknown>): Promise<Context> {
    const ctx = new Context()
    context = ctx
    await ctx.plugin(Codegraph)
    await ctx.plugin(CodegraphSqlite, config)
    return ctx
  }

  it('serves every operation for a project it indexes', async () => {
    const root = await project(SEED)
    const ctx = await mount()
    await expect(ctx.codegraph.query({ operation: 'status', projectRoot: root })).resolves
      .toMatchObject({ fileCount: 3 })
    await expect(ctx.codegraph.query({ operation: 'search', projectRoot: root, query: 'main', limit: 5 })).resolves
      .toMatchObject({ kind: 'search' })
    await expect(ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'main', limit: 5 })).resolves
      .toMatchObject({ kind: 'node' })
    await expect(ctx.codegraph.query({ operation: 'callers', projectRoot: root, symbol: 'helper', limit: 5 })).resolves
      .toMatchObject({ kind: 'callers' })
    await expect(ctx.codegraph.query({ operation: 'callees', projectRoot: root, symbol: 'main', limit: 5 })).resolves
      .toMatchObject({ kind: 'callees' })
    await expect(ctx.codegraph.query({ operation: 'impact', projectRoot: root, symbol: 'orphan', depth: 2, limit: 5 }))
      .resolves.toMatchObject({ kind: 'impact' })
    await expect(ctx.codegraph.query({ operation: 'trace', projectRoot: root, from: 'main', to: 'helper', maxDepth: 3, maxPaths: 2 }))
      .resolves.toMatchObject({ kind: 'trace' })
    await expect(ctx.codegraph.query({ operation: 'outline', projectRoot: root, file: 'src/app.ts', limit: 5 }))
      .resolves.toMatchObject({ kind: 'outline' })
    await expect(ctx.codegraph.query({ operation: 'symbol_at', projectRoot: root, file: 'src/app.ts', line: 2 }))
      .resolves.toMatchObject({ kind: 'symbol_at' })
    await expect(ctx.codegraph.query({ operation: 'unresolved', projectRoot: root, limit: 5 }))
      .resolves.toMatchObject({ kind: 'unresolved' })
    await expect(ctx.codegraph.query({ operation: 'changed', projectRoot: root, files: ['src/app.ts'], depth: 1, limit: 5 }))
      .resolves.toMatchObject({ kind: 'changed' })
    await expect(ctx.codegraph.query({ operation: 'tests', projectRoot: root, symbol: 'orphan', depth: 2, limit: 5 }))
      .resolves.toMatchObject({ kind: 'tests' })
    await expect(ctx.codegraph.query({ operation: 'files', projectRoot: root, limit: 5 })).resolves
      .toMatchObject({ kind: 'files' })
    await expect(ctx.codegraph.query({ operation: 'overview', projectRoot: root, limit: 5 })).resolves
      .toMatchObject({ kind: 'overview' })
    await expect(ctx.codegraph.query({ operation: 'review', projectRoot: root, files: [{ path: 'src/app.ts', spans: [{ start: 1, end: 5 }] }], depth: 1, limit: 5 })).resolves
      .toMatchObject({ kind: 'review' })
    await expect(ctx.codegraph.query({ operation: 'explain', projectRoot: root, symbol: 'main', depth: 1, limit: 5 })).resolves
      .toMatchObject({ kind: 'explain' })
  })

  it('claims only roots that carry a graph', async () => {
    const root = await project(SEED)
    const ctx = await mount()
    await expect(ctx.codegraph.query({ operation: 'status', projectRoot: root })).resolves.toBeDefined()
    await expect(ctx.codegraph.query({ operation: 'status', projectRoot: join(root, 'nowhere') }))
      .resolves.toMatchObject({ kind: 'status', indexed: false })
    await expect(ctx.codegraph.query({ operation: 'overview', projectRoot: join(root, 'nowhere'), limit: 5 }))
      .rejects.toThrow(/has not been indexed|no code-graph store indexes/)
  })

  it('takes its store id from configuration', async () => {
    const root = await project(SEED)
    const ctx = await mount({ storeId: 'first' })
    await ctx.plugin(CodegraphSqlite, { storeId: 'second' })
    // Two stores now claim the same root, which the seam refuses to arbitrate.
    await expect(ctx.codegraph.query({ operation: 'status', projectRoot: root }))
      .rejects.toThrow(/first, second/)
  })

  it.each([
    ['maxOpenDatabases', { maxOpenDatabases: 0 }],
    ['maxTraversalNodes', { maxTraversalNodes: 1.5 }],
    ['maxStalenessChecks', { maxStalenessChecks: 0 }],
  ])('fails loading when %s is not a positive integer', async (field, config) => {
    await expect(mount(config)).rejects.toThrow(new RegExp(`${field} must be a positive integer`))
  })

  it('closes its connections when the plugin unloads', async () => {
    const root = await project(SEED)
    const ctx = await mount()
    await ctx.codegraph.query({ operation: 'status', projectRoot: root })
    await ctx.fiber.dispose()
    context = undefined
    // The graph file is no longer held open, so the project directory can be removed on Windows too.
    await expect(writeFile(join(root, '.codegraph', 'probe'), 'ok')).resolves.toBeUndefined()
  })
})

describe('graphs that are not internally consistent', () => {
  /** A graph whose edges reach node ids the `nodes` table never defined. */
  const DANGLING = {
    nodes: [
      { id: 'fn:live', kind: 'function', name: 'live', filePath: 'a.ts', startLine: 1, endLine: 2 },
      { id: 'fn:seen', kind: 'function', name: 'seen', filePath: 'a.ts', startLine: 4, endLine: 5 },
    ],
    edges: [
      { source: 'fn:ghost', target: 'fn:live', kind: 'calls', line: 1 },
      { source: 'fn:live', target: 'fn:ghost', kind: 'calls', line: 2 },
      { source: 'fn:ghost', target: 'fn:seen', kind: 'calls', line: 3 },
    ],
    files: [{ path: 'a.ts', nodeCount: 2 }],
  }

  it('skips an affected node whose row is missing rather than failing the walk', async () => {
    const root = await project(DANGLING)
    const db = openGraph(root)
    const result = impact(db, { operation: 'impact', ...AT(root), symbol: 'live', depth: 2, limit: 10 },
      (origin, depth) => walkImpact(db, origin, depth, 100))
    // The walk reached the dangling source, so the count exceeds what could be rendered.
    expect(result.entries).toEqual([])
    expect(result.total).toBe(1)
    expect(result.truncated).toBe(true)
    db.close()
  })

  it('drops dangling review callers and tests while keeping the pre-projection totals', async () => {
    const root = await project(DANGLING)
    const writer = new DatabaseSync(databasePath(root))
    writer.exec("INSERT INTO test_nodes (node_id) VALUES ('fn:ghostTest')")
    writer.exec("INSERT INTO edges (source,target,kind,line) VALUES ('fn:ghostTest','fn:live','calls',4)")
    writer.close()
    const db = openGraph(root)
    const result = review(db, {
      operation: 'review', ...AT(root),
      files: [{ path: 'a.ts', spans: [{ start: 1, end: 2 }] }],
      depth: 1, limit: 10,
    }, (origin, depth) => walkImpact(db, origin, depth, 100))
    expect(result.files[0]?.symbols.map(symbol => symbol.name)).toEqual(['live'])
    expect(result.entries).toEqual([])
    expect(result.total).toBe(1)
    expect(result.truncated).toBe(true)
    expect(result.tests).toEqual([])
    expect(result.testsTotal).toBe(1)
    expect(result.testsTruncated).toBe(true)
    db.close()
  })

  it('drops a traced path that runs through a missing node', async () => {
    const root = await project(DANGLING)
    const db = openGraph(root)
    const result = trace(db, { operation: 'trace', ...AT(root), from: 'live', to: 'seen', maxDepth: 3, maxPaths: 3 },
      (from, to, d, p) => walkTrace(db, from, to, d, p, 100))
    expect(result.from?.name).toBe('live')
    expect(result.paths).toEqual([])
    db.close()
  })

  it('fails loud on a malformed language summary', async () => {
    const root = await project(DANGLING)
    const write = new DatabaseSync(databasePath(root))
    // A BLOB is the one value TEXT affinity does not convert, so it survives the NOT NULL
    // constraint and reaches the mapper as the wrong type — exactly the durable corruption the
    // check exists for.
    write.exec("UPDATE files SET language = x'07' WHERE path = 'a.ts'")
    write.close()
    const db = openGraph(root)
    expect(() => status(db, root, 100)).toThrow(/malformed language summary/)
    db.close()
  })
})

describe('trace sweeps over branching graphs', () => {
  /** Two equally short routes from `start` to `end`, plus a longer detour. */
  const BRANCHES = {
    nodes: [
      { id: 'fn:start', kind: 'function', name: 'start', filePath: 'a.ts', startLine: 1, endLine: 2 },
      { id: 'fn:left', kind: 'function', name: 'left', filePath: 'a.ts', startLine: 4, endLine: 5 },
      { id: 'fn:right', kind: 'function', name: 'right', filePath: 'a.ts', startLine: 7, endLine: 8 },
      { id: 'fn:end', kind: 'function', name: 'end', filePath: 'a.ts', startLine: 10, endLine: 11 },
    ],
    edges: [
      { source: 'fn:start', target: 'fn:left', kind: 'calls', line: 1 },
      { source: 'fn:start', target: 'fn:right', kind: 'calls', line: 2 },
      { source: 'fn:left', target: 'fn:end', kind: 'calls', line: 4 },
      { source: 'fn:right', target: 'fn:end', kind: 'calls', line: 7 },
      // A second arrival at `end` from an already-known node at the same depth.
      { source: 'fn:right', target: 'fn:end', kind: 'references', line: 8 },
      // A back edge to an earlier depth, which the sweep must not follow again.
      { source: 'fn:end', target: 'fn:left', kind: 'calls', line: 10 },
    ],
    files: [{ path: 'a.ts', nodeCount: 4 }],
  }

  it('enumerates every shortest route and stops at maxPaths', async () => {
    const root = await project(BRANCHES)
    const db = openGraph(root)
    const both = walkTrace(db, CodegraphNodeId('fn:start'), CodegraphNodeId('fn:end'), 4, 5, 100)
    expect(both.map(path => path.map(step => step.node)))
      .toEqual([['fn:left', 'fn:end'], ['fn:right', 'fn:end']])
    const capped = walkTrace(db, CodegraphNodeId('fn:start'), CodegraphNodeId('fn:end'), 4, 1, 100)
    expect(capped).toHaveLength(1)
    db.close()
  })

  it('returns the routes it already found when the budget runs out mid-sweep', async () => {
    const root = await project(BRANCHES)
    const db = openGraph(root)
    const paths = walkTrace(db, CodegraphNodeId('fn:start'), CodegraphNodeId('fn:left'), 4, 5, 2)
    expect(paths.map(path => path.map(step => step.node))).toEqual([['fn:left']])
    db.close()
  })
})

describe('values at the edges of the durable format', () => {
  it('carries a declared visibility through', () => {
    expect(toNode({
      id: 'n', kind: 'method', name: 'n', qualified_name: 'C.n', file_path: 'a.ts', language: 'typescript',
      start_line: 1, end_line: 2, start_column: 0, end_column: 0, docstring: null, signature: null,
      visibility: 'private', is_exported: 0, is_async: 0, is_static: 0, is_abstract: 0,
      decorators: null, type_parameters: null, updated_at: 1,
    }).visibility).toBe('private')
  })

  it('refuses to read an index timestamp outside the safe-integer range', async () => {
    const root = await project(SEED)
    const write = new DatabaseSync(databasePath(root))
    write.exec('UPDATE files SET indexed_at = 9007199254740993')
    write.close()
    const db = openGraph(root)
    // node:sqlite raises rather than silently losing precision, because this store reads plain
    // numbers; the store does not dress that up as a graph-format error it cannot distinguish.
    expect(() => status(db, root, 100)).toThrow(RangeError)
    db.close()
  })

  it('resolves an origin but reports a destination that matches nothing', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    const result = trace(db, { operation: 'trace', ...AT(root), from: 'main', to: 'absent', maxDepth: 3, maxPaths: 2 },
      (from, to, d, p) => walkTrace(db, from, to, d, p, 100))
    expect(result.from?.name).toBe('main')
    expect(result.to).toBeNull()
    db.close()
  })

  it('traverses an edge whose site the indexer never recorded', async () => {
    const root = await project({
      nodes: [
        { id: 'file:a', kind: 'file', name: 'a.ts', qualifiedName: 'a.ts', filePath: 'a.ts' },
        { id: 'fn:inner', kind: 'function', name: 'inner', filePath: 'a.ts', startLine: 2, endLine: 3 },
      ],
      // A `contains` edge carries no call site, so both optional site columns are NULL.
      edges: [{ source: 'file:a', target: 'fn:inner', kind: 'contains' }],
      files: [{ path: 'a.ts', nodeCount: 2 }],
    })
    const db = openGraph(root)
    const paths = walkTrace(db, CodegraphNodeId('file:a'), CodegraphNodeId('fn:inner'), 2, 2, 100)
    expect(paths[0]?.[0]?.edge.line).toBeUndefined()
    expect(paths[0]?.[0]?.edge.column).toBeUndefined()
    db.close()
  })
})

describe('trace path budgets at their boundary', () => {
  it('enumerates nothing when asked for zero paths', async () => {
    const root = await project(SEED)
    const db = openGraph(root)
    expect(walkTrace(db, CodegraphNodeId('fn:main'), CodegraphNodeId('fn:helper'), 3, 0, 100)).toEqual([])
    db.close()
  })
})

describe('full-result classification counts under request limits', () => {
  it('keeps production and test counts over the whole filtered surface when impact, changed and review are capped', async () => {
    const production = Array.from({ length: 25 }, (_, index) => 'prod' + String(index).padStart(2, '0'))
    const tests = Array.from({ length: 4 }, (_, index) => 'test' + String(index).padStart(2, '0'))
    const root = await project({
      nodes: [
        { id: 'file:lib', kind: 'file', name: 'lib.ts', qualifiedName: 'src/lib.ts', filePath: 'src/lib.ts' },
        { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', startLine: 10, endLine: 20, isExported: true },
        { id: 'fn:prodWrapper', kind: 'function', name: 'prodWrapper', filePath: 'src/app.ts', startLine: 30, endLine: 35 },
        { id: 'fn:testReach', kind: 'function', name: 'testReach', filePath: 'tests/lib.test.ts', startLine: 20, endLine: 25, isTest: true },
        ...production.map((name, index) => ({ id: 'fn:' + name, kind: 'function', name, filePath: 'src/app.ts', startLine: index + 1, endLine: index + 1 })),
        ...tests.map((name, index) => ({ id: 'fn:' + name, kind: 'function', name, filePath: 'tests/lib.test.ts', startLine: index + 1, endLine: index + 1, isTest: true })),
      ],
      edges: [
        ...production.map((name, index) => ({ source: 'fn:' + name, target: 'fn:target', kind: 'calls', line: index + 1 })),
        ...tests.map((name, index) => ({ source: 'fn:' + name, target: 'fn:target', kind: 'calls', line: index + 1 })),
        { source: 'fn:prodWrapper', target: 'fn:prod00', kind: 'calls', line: 30 },
        { source: 'fn:testReach', target: 'fn:prodWrapper', kind: 'calls', line: 20 },
      ],
      files: [
        { path: 'src/lib.ts', nodeCount: 1 },
        { path: 'src/app.ts', nodeCount: 26 },
        { path: 'tests/lib.test.ts', nodeCount: 5, isTest: true },
      ],
    })
    const db = openGraph(root)
    // 25 direct production callers + one transitive production caller; 4 direct tests + one transitive test.
    const fullImpact = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 100 }, impactWalk(db))
    expect(fullImpact.entries).toHaveLength(31)
    expect(fullImpact).toMatchObject({ total: 31, truncated: false, productionCount: 26, testCount: 5 })
    const cappedImpact = impact(db, { operation: 'impact', ...AT(root), symbol: 'target', depth: 5, limit: 7 }, impactWalk(db))
    expect(cappedImpact.entries).toEqual(fullImpact.entries.slice(0, 7))
    expect(cappedImpact).toMatchObject({ total: 31, truncated: true, productionCount: 26, testCount: 5 })

    const fullChanged = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], source: 'files', depth: 5, limit: 100,
    }, impactWalk(db))
    expect(fullChanged.entries).toHaveLength(31)
    expect(fullChanged).toMatchObject({ total: 31, truncated: false, productionCount: 26, testCount: 5 })
    const cappedChanged = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], source: 'files', depth: 5, limit: 7,
    }, impactWalk(db))
    expect(cappedChanged.entries).toEqual(fullChanged.entries.slice(0, 7))
    expect(cappedChanged).toMatchObject({ total: 31, truncated: true, productionCount: 26, testCount: 5 })

    // Review counts direct production callers (25) and every reachable test (5), each list capped on its own.
    const fullReview = review(db, {
      operation: 'review', ...AT(root), files: [{ path: 'src/lib.ts', spans: [{ start: 10, end: 20 }] }], depth: 5, limit: 100,
    }, impactWalk(db))
    expect(fullReview.entries).toHaveLength(25)
    expect(fullReview.tests).toHaveLength(5)
    expect(fullReview).toMatchObject({
      total: 25, truncated: false, testsTotal: 5, testsTruncated: false, productionCount: 25, testCount: 5,
    })
    const cappedReview = review(db, {
      operation: 'review', ...AT(root), files: [{ path: 'src/lib.ts', spans: [{ start: 10, end: 20 }] }], depth: 5, limit: 3,
    }, impactWalk(db))
    expect(cappedReview.entries).toEqual(fullReview.entries.slice(0, 3))
    expect(cappedReview.tests).toEqual(fullReview.tests.slice(0, 3))
    expect(cappedReview).toMatchObject({
      total: 25, truncated: true, testsTotal: 5, testsTruncated: true, productionCount: 25, testCount: 5,
    })
    db.close()
  })
})
