// The large-graph writer diffs in place inside one transaction; these tests compare that result
// table-for-table with a fresh full build and pin its compatibility/rollback boundaries.
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { writeGraph } from '../src/schema.ts'
import type { WriteInput } from '../src/schema.ts'
import type { ExtractedFile, GraphEdge, GraphNode, UnresolvedRef } from '../src/resolve.ts'

const NOW = 1700000000000
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function graphPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-structgraph-incremental-'))
  roots.push(root)
  return join(root, '.structgraph', 'structgraph.db')
}

function makeFile(index: number, overrides: Partial<ExtractedFile> = {}): ExtractedFile {
  return {
    path: `src/file${index}.ts`, language: 'typescript', size: 100 + index, modifiedAt: NOW + index,
    contentHash: `hash-${index}`, lineCount: 10,
    extraction: { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] },
    ...overrides,
  }
}

function makeNode(index: number, overrides: Partial<GraphNode> = {}): GraphNode {
  const fileIndex = index % 20
  return {
    id: `fn:${index}`, kind: 'function', name: `symbol_${index}`, qualifiedName: `src/file${fileIndex}.ts::symbol_${index}`,
    filePath: `src/file${fileIndex}.ts`, language: 'typescript', startLine: 1 + (index % 50), endLine: 2 + (index % 50),
    startColumn: 0, endColumn: 1, isExported: index % 3 === 0, isAsync: index % 5 === 0, isStatic: false,
    isAbstract: false, visibility: null, signature: `function symbol_${index}(): void`,
    docstring: index % 11 === 0 ? `documentation for group ${index}` : null,
    typeParameters: index % 13 === 0 ? ['T'] : [], decorators: index % 17 === 0 ? ['pure'] : [],
    updatedAt: NOW, isTest: index % 29 === 0,
    ...overrides,
  }
}

function makeInput(): WriteInput {
  const files = Array.from({ length: 24 }, (_, index) => makeFile(index))
  const fileNodes: GraphNode[] = files.map((file, index) => ({
    id: `file:${index}`, kind: 'file', name: `file${index}.ts`, qualifiedName: file.path, filePath: file.path,
    language: 'typescript', startLine: 1, endLine: 10, startColumn: 0, endColumn: 0, isExported: false,
    isAsync: false, isStatic: false, isAbstract: false, visibility: null, signature: null, docstring: null,
    typeParameters: [], decorators: [], updatedAt: NOW, isTest: index === 21,
  }))
  const functions = Array.from({ length: 990 }, (_, index) => makeNode(index))
  const nodes = [...fileNodes, ...functions]
  const byId = new Map(nodes.map(node => [node.id, node]))
  const edges: GraphEdge[] = []
  for (const fn of functions) {
    edges.push({ source: `file:${Number(fn.id.slice('fn:'.length)) % 20}`, target: fn.id, kind: 'contains', provenance: 'tree-sitter' })
  }
  for (let index = 0; index < functions.length; index += 1) {
    const source = functions[index]!
    const target = functions[(index + 1) % functions.length]!
    edges.push({
      source: source.id, target: target.id, kind: 'calls', line: 10 + (index % 100), col: index % 7,
      provenance: 'tree-sitter', ...(index % 41 === 0 ? { metadata: { certainty: 'certain' } } : {}),
    })
  }
  const unresolved: UnresolvedRef[] = Array.from({ length: 300 }, (_, index) => ({
    source: functions[index]!.id, filePath: functions[index]!.filePath, calleeName: `missing_${index % 37}`,
    line: index + 1, col: index % 4, likelyExternal: index % 3 === 0,
  }))
  if (byId.size !== nodes.length) throw new Error('test graph ids must be unique')
  return {
    files, nodes, edges, unresolved, filesMinified: 7, indexedAt: NOW,
    issues: [
      { path: 'src/file0.ts', reason: 'parse_error', detail: 'first detail', indexed: true },
      { path: 'dist/app.min.js', reason: 'minified', detail: 'generated file', indexed: false },
      { path: 'src/file0.ts', reason: 'parse_error', detail: 'last detail wins', indexed: true },
    ],
    dataGaps: [
      { kind: 'unsupported_sql', filePath: 'src/mapper0.xml', detail: 'dynamic', line: 4, symbol: 'findAll', database: 'orders', dialect: 'mysql' },
      { kind: 'dynamic_table', filePath: 'src/mapper1.xml', detail: 'table name', database: 'default', dialect: 'generic' },
      { kind: 'unsupported_sql_statement', filePath: 'src/file2.sql', detail: 'view', line: 9, database: 'analytics', dialect: 'postgres' },
    ],
  }
}

/** A graph after edits that touch nodes, FTS columns, files, tests, issues, gaps and every sequence tail. */
function makeChanged(base: WriteInput): WriteInput {
  const removed = new Set(['fn:500', 'file:23'])
  const files = [...base.files.filter(file => file.path !== 'src/file23.ts').map((file, index) => index === 0 ? { ...file, contentHash: 'hash-0-changed', size: 999 } : file), makeFile(24), makeFile(25, { language: 'javascript' })]
  const functions = base.nodes.filter(node => node.kind === 'function' && !removed.has(node.id) && node.id !== 'fn:519').map(node => {
    if (node.id === 'fn:100') return { ...node, docstring: 'zebra refreshed documentation', updatedAt: NOW + 1 }
    if (node.id === 'fn:200') return { ...node, name: 'renamed_symbol_twohundred', qualifiedName: 'src/file0.ts::renamed_symbol_twohundred', updatedAt: NOW + 1 }
    if (node.id === 'fn:201') return { ...node, isExported: !node.isExported }
    return node
  })
  const newFunction = makeNode(4242, { filePath: 'src/file20.ts', qualifiedName: 'src/file20.ts::brand_new_symbol', name: 'brand_new_symbol', docstring: 'quokka fresh doc', isTest: true, updatedAt: NOW + 1 })
  functions.push(newFunction)
  const fileNodes = base.nodes.filter(node => node.kind === 'file' && !removed.has(node.id)).map(node => node.id === 'file:0' ? { ...node, isTest: true, updatedAt: NOW + 1 } : node)
  fileNodes.push({ ...base.nodes[0]!, id: 'file:24', name: 'file24.ts', qualifiedName: 'src/file24.ts', filePath: 'src/file24.ts', isTest: false })
  fileNodes.push({ ...base.nodes[0]!, id: 'file:25', name: 'file25.ts', qualifiedName: 'src/file25.ts', filePath: 'src/file25.ts', isTest: false })
  const nodes = [...fileNodes, ...functions]
  const ids = new Set(nodes.map(node => node.id))
  const edges: GraphEdge[] = []
  for (const fn of functions) edges.push({ source: `file:${fn.id === 'fn:4242' ? 20 : Number(fn.id.slice('fn:'.length)) % 20}`, target: fn.id, kind: 'contains', provenance: 'tree-sitter' })
  for (let index = 0; index < 990; index += 1) {
    const source = `fn:${index}`
    const target = `fn:${(index + 1) % 990}`
    if (!ids.has(source) || !ids.has(target)) continue
    edges.push({ source, target, kind: 'calls', line: index === 300 ? 9999 : 10 + (index % 100), col: index % 7, provenance: 'tree-sitter' })
  }
  const unresolved: UnresolvedRef[] = base.unresolved!.filter((_, index) => index < 250).map((ref, index) => index === 150 ? { ...ref, likelyExternal: !ref.likelyExternal, calleeName: 'shifted_missing' } : ref)
  unresolved.push({ source: 'fn:4242', filePath: 'src/file20.ts', calleeName: 'tail_missing', line: 1, col: 0, likelyExternal: false })
  return {
    files, nodes, edges, unresolved, filesMinified: 3, indexedAt: NOW + 1,
    issues: [
      { path: 'dist/app.min.js', reason: 'minified', detail: 'generated file', indexed: false },
      { path: 'src/file25.ts', reason: 'too_large', detail: 'size limit', indexed: false },
    ],
    dataGaps: base.dataGaps!.slice(0, 2),
  }
}

function tableSnapshot(path: string): Record<string, unknown> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const all = (sql: string) => db.prepare(sql).all()
    return {
      nodes: all('SELECT * FROM nodes ORDER BY id'), edges: all('SELECT * FROM edges ORDER BY id'),
      files: all('SELECT * FROM files ORDER BY path'), unresolved: all('SELECT * FROM unresolved_refs ORDER BY id'),
      testNodes: all('SELECT * FROM test_nodes ORDER BY node_id'), testFiles: all('SELECT * FROM test_files ORDER BY path'),
      issues: all('SELECT * FROM file_issues ORDER BY path, reason'), gaps: all('SELECT * FROM data_gaps ORDER BY id'),
      versions: all('SELECT * FROM schema_versions ORDER BY version'), stats: all('SELECT * FROM sg_graph_stats ORDER BY id'),
      sequences: all('SELECT name, seq FROM sqlite_sequence ORDER BY name'),
    }
  } finally { db.close() }
}

function checkFts(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  try {
    db.exec("INSERT INTO nodes_fts(nodes_fts) VALUES('integrity-check')")
    db.exec("INSERT INTO nodes_trigram(nodes_trigram) VALUES('integrity-check')")
    return db
  } catch (error) { db.close(); throw error }
}

describe('in-place large-graph writes', () => {
  it('diff every table, FTS index and sequence to the same result as a fresh full build', async () => {
    const path = await graphPath()
    const freshPath = join(await graphPath())
    const base = makeInput()
    const changed = makeChanged(base)
    await writeGraph(path, base)
    const before = checkFts(path)
    const beforeRowids = new Map((before.prepare("SELECT rowid, id FROM nodes WHERE kind = 'function'").all() as Array<{ rowid: number; id: string }>).map(row => [row.id, row.rowid]))
    before.close()
    const inoBefore = (await stat(path)).ino
    await writeGraph(path, changed)
    const inoAfter = (await stat(path)).ino
    await writeGraph(freshPath, changed)
    expect(inoAfter).toBe(inoBefore)
    expect(tableSnapshot(path)).toEqual(tableSnapshot(freshPath))
    expect((await readdir(join(path, '..'))).sort()).toEqual(['status.json', 'structgraph.db'])

    const db = checkFts(path)
    try {
      // In-place UPDATE/DELETE keep surviving node rowids stable; a rename from a full build would repack them.
      const afterRowids = new Map((db.prepare("SELECT rowid, id FROM nodes WHERE kind = 'function'").all() as Array<{ rowid: number; id: string }>).map(row => [row.id, row.rowid]))
      expect(afterRowids.get('fn:900')).toBe(beforeRowids.get('fn:900'))
      expect(afterRowids.has('fn:500')).toBe(false)
      expect(afterRowids.has('fn:519')).toBe(false)
      expect(afterRowids.has('fn:4242')).toBe(true)
      // A changed docstring is removed from the old FTS entry and searchable under the new one.
      expect(db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'zebra'").all()).toEqual([{ id: 'fn:100' }])
      expect(db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'quokka'").all()).toEqual([{ id: 'fn:4242' }])
      expect(db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'documentation AND group'").all().length).toBeGreaterThan(0)
      // The renamed node's old trigram/name entry is gone and its new name is searchable.
      expect(db.prepare("SELECT rowid FROM nodes_trigram WHERE nodes_trigram MATCH 'renamed_symbol_twohundred'").all()).toHaveLength(1)
      expect(db.prepare("SELECT rowid FROM nodes_trigram WHERE nodes_trigram MATCH 'symbol_200'").all()).toHaveLength(0)
      expect(db.prepare("SELECT rowid FROM nodes_trigram WHERE nodes_trigram MATCH 'symbol_500'").all()).toHaveLength(0)
      expect(db.prepare("SELECT rowid FROM nodes_trigram WHERE nodes_trigram MATCH 'brand_new_symbol'").all()).toHaveLength(1)
      const stats = db.prepare('SELECT nodes, edges, files, indexed_at, unresolved_total, unresolved_likely_internal, file_issue_total, file_issue_counts, language_counts FROM sg_graph_stats').get() as Record<string, unknown>
      expect(stats['nodes']).toBe(changed.nodes.length)
      expect(stats['edges']).toBe(changed.edges.length)
      expect(stats['files']).toBe(changed.files.length)
      expect(stats['indexed_at']).toBe(changed.indexedAt)
      expect(stats['unresolved_total']).toBe(changed.unresolved.length)
      expect(stats['file_issue_total']).toBe(2)
      expect(JSON.parse(String(stats['language_counts']))).toEqual([{ language: 'typescript', fileCount: 24 }, { language: 'javascript', fileCount: 1 }])
    } finally { db.close() }
  })

  it('rolls back an error after validation and leaves the previous file, rows and sidecar intact', async () => {
    const path = await graphPath()
    const base = makeInput()
    await writeGraph(path, base)
    const inoBefore = (await stat(path)).ino
    const before = tableSnapshot(path)
    const beforeStatus = await readFile(join(path, '..', 'status.json'), 'utf8')
    // Removing fn:0 makes the writer delete a row before it reaches the deliberately unbound name.
    const nodes = base.nodes.filter(node => node.id !== 'fn:0')
    nodes.push({ ...base.nodes[1]!, id: 'fn:bad', name: undefined as unknown as string })
    await expect(writeGraph(path, { ...base, nodes, indexedAt: NOW + 99 })).rejects.toThrow(/cannot be bound|NOT NULL|constraint/i)
    expect((await stat(path)).ino).toBe(inoBefore)
    expect(tableSnapshot(path)).toEqual(before)
    expect(await readFile(join(path, '..', 'status.json'), 'utf8')).toBe(beforeStatus)
    checkFts(path).close()
  })

  it('replaces an older large v4 graph that lacks the optional accelerators, then accelerates it', async () => {
    const path = await graphPath()
    const base = makeInput()
    const changed = makeChanged(base)
    await writeGraph(path, base)
    const legacy = new DatabaseSync(path)
    legacy.exec('DROP TRIGGER nodes_trigram_ai; DROP TRIGGER nodes_trigram_au; DROP TRIGGER nodes_trigram_ad; DROP TABLE nodes_trigram;')
    legacy.exec('DROP INDEX idx_unresolved_order; DROP INDEX idx_unresolved_scope_order; DROP TABLE sg_graph_stats;')
    legacy.close()
    const inoBefore = (await stat(path)).ino
    await writeGraph(path, changed)
    expect((await stat(path)).ino).not.toBe(inoBefore)
    const freshPath = await graphPath()
    await writeGraph(freshPath, changed)
    expect(tableSnapshot(path)).toEqual(tableSnapshot(freshPath))
    const db = checkFts(path)
    try {
      expect(db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE name IN ('nodes_trigram', 'sg_graph_stats', 'idx_unresolved_order', 'idx_unresolved_scope_order')").get()).toEqual({ c: 4 })
      expect(db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'zebra'").get()).toEqual({ id: 'fn:100' })
    } finally { db.close() }
  })

  it('serializes two overlapping large writes and ends at exactly one whole input', async () => {
    const path = await graphPath()
    const base = makeInput()
    await writeGraph(path, base)
    const first: WriteInput = { ...base, indexedAt: NOW + 10, nodes: base.nodes.map(node => node.id === 'fn:100' ? { ...node, docstring: 'alpha concurrent doc' } : node) }
    const second: WriteInput = { ...base, indexedAt: NOW + 20, nodes: base.nodes.map(node => node.id === 'fn:200' ? { ...node, docstring: 'beta concurrent doc' } : node) }
    const results = await Promise.allSettled([writeGraph(path, first), writeGraph(path, second)])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
    const firstFresh = await graphPath()
    const secondFresh = await graphPath()
    await writeGraph(firstFresh, first)
    await writeGraph(secondFresh, second)
    const finalSnapshot = tableSnapshot(path)
    expect([tableSnapshot(firstFresh), tableSnapshot(secondFresh)]).toContainEqual(finalSnapshot)
    expect((await readdir(join(path, '..'))).sort()).toEqual(['status.json', 'structgraph.db'])
  })
})
