import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { SCHEMA_VERSION, writeGraph } from '../src/schema.ts'
import type { ExtractedFile, GraphEdge, GraphNode, UnresolvedRef } from '../src/resolve.ts'
import type { WriteInput } from '../src/schema.ts'

const NOW = 1700000000000

const FILE: ExtractedFile = {
  path: 'a.ts',
  language: 'typescript',
  size: 42,
  modifiedAt: NOW,
  contentHash: 'deadbeef',
  lineCount: 3,
  extraction: { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] },
}

const NODES: GraphNode[] = [
  {
    id: 'file:a.ts', kind: 'file', name: 'a.ts', qualifiedName: 'a.ts', filePath: 'a.ts', language: 'typescript',
    startLine: 1, endLine: 3, startColumn: 0, endColumn: 0, isExported: false, isAsync: false, isStatic: false,
    isAbstract: false, visibility: null, signature: null, docstring: null, typeParameters: [], decorators: [], updatedAt: NOW,
  },
  {
    id: 'a.ts:1:0', kind: 'function', name: 'foo', qualifiedName: 'a.ts::foo', filePath: 'a.ts', language: 'typescript',
    startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, isExported: true, isAsync: true, isStatic: true,
    isAbstract: true, visibility: 'protected', signature: 'function foo<T>(value: T): T', docstring: 'Return the given value.', typeParameters: ['T extends object'], decorators: ['staticmethod'], updatedAt: NOW,
  },
]

const EDGES: GraphEdge[] = [
  { source: 'file:a.ts', target: 'a.ts:1:0', kind: 'contains', provenance: 'tree-sitter' },
]

const UNRESOLVED: UnresolvedRef[] = [
  { source: 'file:a.ts', filePath: 'a.ts', calleeName: 'mystery', line: 5, col: 1 },
]

// The six legacy secondary indexes plus the two unresolved-refs expression indexes shipped with
// the optional graph accelerators. The full list is kept as a literal so an accidental DDL drift is
// visible here rather than inferred from the writer's own constants.
const SECONDARY_INDEXES = [
  'idx_edges_source_kind',
  'idx_edges_target_kind',
  'idx_nodes_file_line',
  'idx_nodes_name',
  'idx_nodes_name_nocase',
  'idx_nodes_qualified_name',
  'idx_unresolved_order',
  'idx_unresolved_scope_order',
]

async function tempDatabasePath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-structgraph-tree-sitter-schema-'))
  return join(root, '.structgraph', 'structgraph.db')
}

/** Build just enough distinct rows to exercise the writer's index-size boundaries. */
function sizedGraph(nodeCount: number, edgeCount: number): Pick<WriteInput, 'nodes' | 'edges'> {
  const nodes = Array.from({ length: nodeCount }, (_, index) => ({
    ...NODES[0]!, id: `file:${index}.ts`, name: `${index}.ts`, qualifiedName: `${index}.ts`, filePath: `${index}.ts`,
  }))
  const edges = Array.from({ length: edgeCount }, (_, index) => ({
    ...EDGES[0]!, source: `file:${index}.ts`, target: `file:${(index + 1) % Math.max(nodeCount, 1)}.ts`,
  }))
  return { nodes, edges }
}

function secondaryIndexes(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map(row => (row as { name: string }).name)
  } finally {
    db.close()
  }
}

describe('writeGraph', () => {
  it('creates the parent directory and writes a readable schema-v4 database', async () => {
    const path = await tempDatabasePath()
    await writeGraph(path, { files: [FILE], nodes: NODES, edges: EDGES, unresolved: UNRESOLVED, filesMinified: 0, indexedAt: NOW })
    const db = new DatabaseSync(path, { readOnly: true })
    const version = db.prepare('SELECT MAX(version) AS v FROM schema_versions').get() as { v: number }
    expect(version.v).toBe(SCHEMA_VERSION)
    db.close()
  })

  it('writes every node, edge, file, and unresolved-ref row', async () => {
    const path = await tempDatabasePath()
    await writeGraph(path, { files: [FILE], nodes: NODES, edges: EDGES, unresolved: UNRESOLVED, filesMinified: 0, indexedAt: NOW })
    const db = new DatabaseSync(path, { readOnly: true })
    expect(db.prepare('SELECT count(*) AS c FROM nodes').get()).toEqual({ c: 2 })
    expect(db.prepare('SELECT count(*) AS c FROM edges').get()).toEqual({ c: 1 })
    expect(db.prepare('SELECT count(*) AS c FROM files').get()).toEqual({ c: 1 })
    expect(db.prepare('SELECT count(*) AS c FROM unresolved_refs').get()).toEqual({ c: 1 })
    const file = db.prepare('SELECT content_hash, node_count FROM files WHERE path = ?').get('a.ts') as
      { content_hash: string; node_count: number }
    // The file node itself is not counted; only the one declaration node is.
    expect(file).toEqual({ content_hash: 'deadbeef', node_count: 1 })
    const contract = db.prepare(
      'SELECT docstring, signature, visibility, is_abstract, decorators, type_parameters FROM nodes WHERE id = ?',
    ).get('a.ts:1:0') as {
      docstring: string | null; signature: string | null; visibility: string | null
      is_abstract: number; decorators: string; type_parameters: string
    }
    expect(contract).toEqual({
      docstring: 'Return the given value.', signature: 'function foo<T>(value: T): T', visibility: 'protected',
      is_abstract: 1, decorators: JSON.stringify(['staticmethod']), type_parameters: JSON.stringify(['T extends object']),
    })
    const fileNode = db.prepare(
      'SELECT docstring, signature, visibility, is_abstract, decorators, type_parameters FROM nodes WHERE id = ?',
    ).get('file:a.ts') as {
      docstring: string | null; signature: string | null; visibility: string | null
      is_abstract: number; decorators: string; type_parameters: string
    }
    expect(fileNode).toEqual({
      docstring: null, signature: null, visibility: null, is_abstract: 0, decorators: '[]', type_parameters: '[]',
    })
    db.close()
  })

  it('is queryable through FTS5 by name', async () => {
    const path = await tempDatabasePath()
    await writeGraph(path, { files: [FILE], nodes: NODES, edges: EDGES, unresolved: [], filesMinified: 0, indexedAt: NOW })
    const db = new DatabaseSync(path, { readOnly: true })
    const match = db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'foo'").get() as { id: string }
    expect(match.id).toBe('a.ts:1:0')
    const documented = db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'given'").get() as { id: string }
    expect(documented.id).toBe('a.ts:1:0')
    const signed = db.prepare("SELECT id FROM nodes_fts WHERE nodes_fts MATCH 'function'").get() as { id: string }
    expect(signed.id).toBe('a.ts:1:0')
    db.close()
  })

  it('replaces whatever was at the path on a second run', async () => {
    const path = await tempDatabasePath()
    await writeGraph(path, { files: [FILE], nodes: NODES, edges: EDGES, unresolved: UNRESOLVED, filesMinified: 0, indexedAt: NOW })
    await writeGraph(path, { files: [], nodes: [], edges: [], unresolved: [], filesMinified: 0, indexedAt: NOW + 1 })
    const db = new DatabaseSync(path, { readOnly: true })
    expect(db.prepare('SELECT count(*) AS c FROM nodes').get()).toEqual({ c: 0 })
    expect(db.prepare('SELECT MAX(applied_at) AS a FROM schema_versions').get()).toEqual({ a: NOW + 1 })
    db.close()
  })

  it('records node_count 0 for a file with no declaration nodes', async () => {
    const path = await tempDatabasePath()
    const emptyFile = { ...FILE, path: 'empty.ts' }
    await writeGraph(path, { files: [emptyFile], nodes: [], edges: [], unresolved: [], filesMinified: 0, indexedAt: NOW })
    const db = new DatabaseSync(path, { readOnly: true })
    expect(db.prepare('SELECT node_count FROM files WHERE path = ?').get('empty.ts')).toEqual({ node_count: 0 })
    db.close()
  })

  it('rethrows when a write violates the schema, leaving no file behind on a first write', async () => {
    const path = await tempDatabasePath()
    const duplicateNodes = [NODES[0]!, NODES[0]!]
    await expect(writeGraph(path, { files: [FILE], nodes: duplicateNodes, edges: [], unresolved: [], filesMinified: 0, indexedAt: NOW }))
      .rejects.toThrow()
    // The build happens on a temp file that is only renamed into place on success; a failed first
    // write never creates `path` at all, rather than leaving a schema-only, zero-row database there.
    await expect(readdir(dirname(path))).resolves.toEqual([])
  })

  it('leaves a previously written graph untouched when a later write fails', async () => {
    const path = await tempDatabasePath()
    await writeGraph(path, { files: [FILE], nodes: NODES, edges: EDGES, unresolved: UNRESOLVED, filesMinified: 0, indexedAt: NOW })
    const duplicateNodes = [NODES[0]!, NODES[0]!]
    await expect(writeGraph(path, { files: [FILE], nodes: duplicateNodes, edges: [], unresolved: [], filesMinified: 0, indexedAt: NOW + 1 }))
      .rejects.toThrow()
    const db = new DatabaseSync(path, { readOnly: true })
    // The failed write built and discarded its own temp file; it never touched the live database.
    expect(db.prepare('SELECT count(*) AS c FROM nodes').get()).toEqual({ c: 2 })
    expect(db.prepare('SELECT MAX(applied_at) AS a FROM schema_versions').get()).toEqual({ a: NOW })
    db.close()
  })

  it('lets two runs on one workspace overlap without failing on the status sidecar', async () => {
    // A session-start build and an explicit `structgraph_index` are allowed to race. The graph itself
    // stages under a unique name, so the only shared file was `status.json` — and a fixed
    // `status.json.tmp` made the loser's rename fail with ENOENT after the winner moved it, turning a
    // harmless duplicate run into a failed tool call.
    const path = await tempDatabasePath()
    const write = (indexedAt: number) =>
      writeGraph(path, { files: [FILE], nodes: NODES, edges: EDGES, unresolved: UNRESOLVED, filesMinified: 0, indexedAt })

    const results = await Promise.allSettled([write(NOW), write(NOW + 1)])

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
    const entries = await readdir(dirname(path))
    // Nothing of either run is left staged, and exactly one sidecar remains — whichever finished last.
    expect(entries.sort()).toEqual(['status.json', 'structgraph.db'])
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS c FROM nodes').get()).toEqual({ c: 2 })
    } finally {
      db.close()
    }
  })

  it('leaves no temp file behind after a successful write or a failed one', async () => {
    const path = await tempDatabasePath()
    await writeGraph(path, { files: [FILE], nodes: NODES, edges: EDGES, unresolved: UNRESOLVED, filesMinified: 0, indexedAt: NOW })
    const duplicateNodes = [NODES[0]!, NODES[0]!]
    await expect(writeGraph(path, { files: [FILE], nodes: duplicateNodes, edges: [], unresolved: [], filesMinified: 0, indexedAt: NOW + 1 }))
      .rejects.toThrow()
    const entries = await readdir(dirname(path))
    expect(entries.sort()).toEqual(['status.json', 'structgraph.db'])
  })

  it('defaults legacy optional columns and records test and issue rows', async () => {
    const path = await tempDatabasePath()
    const withoutOptionals = (node: GraphNode, extra: Partial<GraphNode>): GraphNode => {
      const copy = { ...node, ...extra } as Record<string, unknown>
      delete copy.decorators
      delete copy.typeParameters
      return copy as unknown as GraphNode
    }
    const nodes = [
      withoutOptionals(NODES[0]!, { isTest: true }),
      withoutOptionals(NODES[1]!, { isTest: true }),
    ]
    await writeGraph(path, {
      files: [FILE], nodes, edges: EDGES, unresolved: [], filesMinified: 0, indexedAt: NOW,
      issues: [
        { path: 't.ts', reason: 'excluded', indexed: true },
        { path: 'u.ts', reason: 'too_large', detail: 'big', indexed: false },
      ],
    })
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT decorators, type_parameters FROM nodes WHERE id = ?').get('a.ts:1:0')).toEqual({
        decorators: '[]', type_parameters: '[]',
      })
      expect(db.prepare('SELECT node_id FROM test_nodes ORDER BY node_id').all()).toEqual([
        { node_id: 'a.ts:1:0' }, { node_id: 'file:a.ts' },
      ])
      expect(db.prepare('SELECT path FROM test_files').all()).toEqual([{ path: 'a.ts' }])
      expect(db.prepare('SELECT path, reason, detail, indexed FROM file_issues ORDER BY path').all()).toEqual([
        { path: 't.ts', reason: 'excluded', detail: null, indexed: 1 },
        { path: 'u.ts', reason: 'too_large', detail: 'big', indexed: 0 },
      ])
    } finally {
      db.close()
    }
  })

  it('omits secondary indexes below both size thresholds', async () => {
    const path = await tempDatabasePath()
    const graph = sizedGraph(999, 4999)
    await writeGraph(path, { files: [], ...graph, unresolved: [], filesMinified: 0, indexedAt: NOW })
    expect(secondaryIndexes(path)).toEqual([])
  })

  it('creates secondary indexes at the node threshold, even with no edges', async () => {
    const path = await tempDatabasePath()
    const graph = sizedGraph(1000, 0)
    await writeGraph(path, { files: [], ...graph, unresolved: [], filesMinified: 0, indexedAt: NOW })
    expect(secondaryIndexes(path)).toEqual(SECONDARY_INDEXES)
  })

  it('creates secondary indexes at the edge threshold, even below the node threshold', async () => {
    const path = await tempDatabasePath()
    const graph = sizedGraph(999, 5000)
    await writeGraph(path, { files: [], ...graph, unresolved: [], filesMinified: 0, indexedAt: NOW })
    expect(secondaryIndexes(path)).toEqual(SECONDARY_INDEXES)
  })
})

describe('writeGraph lock', () => {
  const input = (indexedAt: number) =>
    ({ files: [FILE], nodes: NODES, edges: EDGES, unresolved: UNRESOLVED, filesMinified: 0, indexedAt })

  /** A temp database path whose `.structgraph` directory already exists, plus that directory. */
  async function preparedPath(): Promise<{ path: string; dir: string; lockPath: string }> {
    const path = await tempDatabasePath()
    const dir = dirname(path)
    await mkdir(dir, { recursive: true })
    return { path, dir, lockPath: join(dir, '.graph.lock') }
  }

  it('steals a lock whose recorded process no longer exists', async () => {
    // macOS pids cap well below 999999, so this one cannot be running: the lock is debris from a
    // crashed run, and an index must not wait 10 s for a process that will never release it.
    const { path, dir, lockPath } = await preparedPath()
    await writeFile(lockPath, '999999')
    await writeGraph(path, input(NOW))
    expect((await readdir(dir)).sort()).toEqual(['status.json', 'structgraph.db'])
  })

  it('treats an empty lock file as a dead holder', async () => {
    // A process that died between the exclusive create and the pid write leaves this behind.
    const { path, dir, lockPath } = await preparedPath()
    await writeFile(lockPath, '')
    await writeGraph(path, input(NOW))
    expect((await readdir(dir)).sort()).toEqual(['status.json', 'structgraph.db'])
  })

  it('treats a non-positive pid as a dead holder', async () => {
    const { path, dir, lockPath } = await preparedPath()
    await writeFile(lockPath, '-1')
    await writeGraph(path, input(NOW))
    expect((await readdir(dir)).sort()).toEqual(['status.json', 'structgraph.db'])
  })

  it('waits for a live holder instead of stealing its lock', async () => {
    const { path, lockPath } = await preparedPath()
    await writeFile(lockPath, String(process.pid))
    const release = setTimeout(() => { void rm(lockPath, { force: true }) }, 60)
    try {
      await writeGraph(path, input(NOW))
    } finally {
      clearTimeout(release)
    }
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS c FROM nodes').get()).toEqual({ c: 2 })
    } finally {
      db.close()
    }
  })

  it('fails instead of waiting forever when a live holder never releases', async () => {
    const { path, lockPath } = await preparedPath()
    await writeFile(lockPath, String(process.pid))
    // Jump the clock past the acquire budget so the assertion does not wait out a real 10 s.
    const now = vi.spyOn(Date, 'now')
    let clock = 1_000
    now.mockImplementation(() => { clock += 20_000; return clock })
    try {
      await expect(writeGraph(path, input(NOW))).rejects.toThrow('another index run holds')
    } finally {
      now.mockRestore()
      await rm(lockPath, { force: true })
    }
  })
})
