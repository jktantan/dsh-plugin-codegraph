import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { GraphNode } from '../src/resolve.ts'
import {
  isWorkspaceDatabaseV5, WORKSPACE_FORMAT, WORKSPACE_SCHEMA_VERSION, writeWorkspaceGraph,
  type WorkspaceWriteInput,
} from '../src/schema-v5.ts'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function tempDir(): Promise<string> { const dir = await mkdtemp(join(tmpdir(), 'cg-v5-')); dirs.push(dir); return dir }

function node(id: string, name: string, filePath: string, rootId: string | null, extra: Partial<GraphNode> = {}): GraphNode & { rootId: string | null } {
  return {
    id, rootId, kind: 'function', name, qualifiedName: `${filePath}::${name}`, filePath, language: 'typescript',
    startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, isExported: true, isAsync: false, isStatic: false,
    isAbstract: false, visibility: null, signature: null, docstring: null, typeParameters: [], decorators: [],
    updatedAt: 1, isTest: false, ...extra,
  }
}

function input(overrides: Partial<WorkspaceWriteInput> = {}): WorkspaceWriteInput {
  const roots = [
    { rootId: 'r-aaa', path: '/ws/a', label: 'a', position: 0, available: true },
    { rootId: 'r-bbb', path: '/ws/b', label: 'b', position: 1, available: false, unavailableReason: 'missing' as const },
  ]
  const files = [
    { rootId: 'r-aaa', path: 'src/index.ts', contentHash: 'h1', language: 'typescript', size: 10, modifiedAt: 1 },
    { rootId: 'r-bbb', path: 'src/index.ts', contentHash: 'h2', language: 'typescript', size: 20, modifiedAt: 2 },
  ]
  const nodes = [
    node('r-aaa:src/index.ts:1:0', 'Alpha', 'src/index.ts', 'r-aaa', { isTest: false }),
    node('r-bbb:src/index.ts:1:0', 'Beta', 'src/index.ts', 'r-bbb'),
    node('table:default:users', 'users', '', null, { kind: 'table', language: 'sql', isTest: false }),
  ]
  return {
    graphId: 'g-test', roots, files, nodes,
    edges: [
      { source: 'r-aaa:src/index.ts:1:0', target: 'r-bbb:src/index.ts:1:0', kind: 'calls', provenance: 'test' },
      { source: 'r-aaa:src/index.ts:1:0', target: 'table:default:users', kind: 'reads', provenance: 'test' },
    ],
    unresolved: [{ rootId: 'r-bbb', source: 'r-bbb:src/index.ts:1:0', filePath: 'src/index.ts', calleeName: 'Gamma', line: 3, col: 2, likelyExternal: false }],
    testFiles: [{ rootId: 'r-aaa', path: 'src/index.ts' }],
    testNodes: ['r-aaa:src/index.ts:1:0'],
    issues: [{ rootId: 'r-bbb', path: 'src/index.ts', reason: 'unsupported_language', detail: 'x', indexed: false }],
    dataGaps: [{ rootId: 'r-bbb', kind: 'dynamic_sql', filePath: 'src/index.ts', detail: 'd', database: 'default', dialect: 'generic' }],
    filesMinified: [],
    indexedAt: 1000,
    springConfig: {
      sources: [{ rootId: 'r-aaa', path: 'application.yml', origins: [{ kind: 'start' }], status: 'indexed' }],
      definitions: [{ rootId: 'r-aaa', key: 'app.name', filePath: 'application.yml', line: 1, column: 0, document: 0 }],
      references: [{ rootId: 'r-aaa', sourceNodeId: 'r-aaa:src/index.ts:1:0', targetNodeId: null, bindingKind: 'value', match: 'exact', lookup: 'app.name', filePath: 'application.yml', line: 1, column: 0 }],
      gaps: [{ rootId: 'r-bbb', kind: 'yaml_parse_error', detail: 'bad' }],
    },
    ...overrides,
  }
}

describe('schema v5 workspace writer', () => {
  it('writes the full v5 layout, roots, config tables, FTS indexes and stats', async () => {
    const dbPath = join(await tempDir(), 'codegraph.db')
    await writeWorkspaceGraph(dbPath, input())
    expect(await readdir(join(dbPath, '..'))).toEqual(['codegraph.db'])
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(isWorkspaceDatabaseV5(db)).toBe(true)
      expect(WORKSPACE_SCHEMA_VERSION).toBe(5)
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(5)
      const objects = new Set((db.prepare('SELECT type, name FROM sqlite_master').all() as { type: string; name: string }[]).map(row => row.type + ':' + row.name))
      for (const table of ['graph_roots', 'workspace_meta', 'sg_root_stats', 'config_sources', 'config_definitions', 'config_references', 'config_gaps', 'nodes_fts', 'nodes_trigram']) expect(objects.has('table:' + table)).toBe(true)
      for (const trigger of ['nodes_ai', 'nodes_au', 'nodes_ad', 'nodes_trigram_ai', 'nodes_trigram_au', 'nodes_trigram_ad']) expect(objects.has('trigger:' + trigger)).toBe(true)
      const meta = Object.fromEntries((db.prepare('SELECT key, value FROM workspace_meta').all() as { key: string; value: string }[]).map(row => [row.key, row.value]))
      expect(meta).toEqual({ schema_version: '5', graph_id: 'g-test', format: WORKSPACE_FORMAT })
      const roots = db.prepare('SELECT root_id, available, unavailable_reason, file_count, symbol_count FROM graph_roots ORDER BY position').all() as Record<string, unknown>[]
      expect(roots).toEqual([
        { root_id: 'r-aaa', available: 1, unavailable_reason: null, file_count: 1, symbol_count: 1 },
        { root_id: 'r-bbb', available: 0, unavailable_reason: 'missing', file_count: 1, symbol_count: 1 },
      ])
      const files = db.prepare('SELECT root_id, path, node_count FROM files ORDER BY root_id').all() as Record<string, unknown>[]
      expect(files).toEqual([{ root_id: 'r-aaa', path: 'src/index.ts', node_count: 1 }, { root_id: 'r-bbb', path: 'src/index.ts', node_count: 1 }])
      const nodeRows = db.prepare('SELECT id, root_id FROM nodes ORDER BY id').all() as Record<string, unknown>[]
      expect(nodeRows).toEqual([
        { id: 'r-aaa:src/index.ts:1:0', root_id: 'r-aaa' },
        { id: 'r-bbb:src/index.ts:1:0', root_id: 'r-bbb' },
        { id: 'table:default:users', root_id: null },
      ])
      expect(db.prepare('SELECT root_id, path FROM test_files').all()).toEqual([{ root_id: 'r-aaa', path: 'src/index.ts' }])
      expect(db.prepare('SELECT node_id FROM test_nodes').all()).toEqual([{ node_id: 'r-aaa:src/index.ts:1:0' }])
      expect(db.prepare('SELECT root_id, path FROM file_issues').all()).toEqual([{ root_id: 'r-bbb', path: 'src/index.ts' }])
      expect(db.prepare('SELECT root_id, kind FROM data_gaps').all()).toEqual([{ root_id: 'r-bbb', kind: 'dynamic_sql' }])
      expect(db.prepare('SELECT root_id, path FROM config_sources').all()).toEqual([{ root_id: 'r-aaa', path: 'application.yml' }])
      expect(db.prepare('SELECT id, root_id, key FROM config_definitions').all()).toEqual([{ id: 1, root_id: 'r-aaa', key: 'app.name' }])
      expect(db.prepare('SELECT id, root_id, source_node_id FROM config_references').all()).toEqual([{ id: 1, root_id: 'r-aaa', source_node_id: 'r-aaa:src/index.ts:1:0' }])
      expect(db.prepare('SELECT id, root_id, kind FROM config_gaps').all()).toEqual([{ id: 1, root_id: 'r-bbb', kind: 'yaml_parse_error' }])
      const rootStats = db.prepare('SELECT * FROM sg_root_stats ORDER BY root_id').all() as Record<string, unknown>[]
      expect(rootStats[0]).toMatchObject({ root_id: 'r-aaa', files: 1, nodes: 1, edges: 2, unresolved_refs: 0, data_gaps: 0, file_issues: 0 })
      expect(rootStats[1]).toMatchObject({ root_id: 'r-bbb', files: 1, nodes: 1, edges: 0, unresolved_refs: 1, data_gaps: 1, file_issues: 1 })
      const stats = db.prepare('SELECT * FROM sg_graph_stats').get() as Record<string, unknown>
      expect(stats).toMatchObject({ nodes: 3, edges: 2, files: 2, unresolved_total: 1, unresolved_likely_internal: 1, file_issue_total: 1 })
      expect(JSON.parse(String(stats['file_issue_counts']))).toEqual({ unsupported_language: 1 })
      const fts = db.prepare('SELECT id FROM nodes_fts WHERE nodes_fts MATCH ? ORDER BY id').all('Alpha') as { id: string }[]
      expect(fts.map(row => row.id)).toEqual(['r-aaa:src/index.ts:1:0'])
      const trigram = db.prepare('SELECT n.id FROM nodes_trigram JOIN nodes n ON n.rowid = nodes_trigram.rowid WHERE nodes_trigram MATCH ? ORDER BY n.id').all('Beta') as { id: string }[]
      expect(trigram.map(row => row.id)).toEqual(['r-bbb:src/index.ts:1:0'])
    } finally { db.close() }
  })

  it('adds root-aware unresolved indexes while keeping older v5 graphs without them valid and writable', async () => {
    const dbPath = join(await tempDir(), 'codegraph.db')
    await writeWorkspaceGraph(dbPath, input())
    const added = ['idx_unresolved_root_order', 'idx_unresolved_root_scope_order', 'idx_unresolved_root_path']
    const indexNames = (db: DatabaseSync): string[] => (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_unresolved_%' ORDER BY name",
    ).all() as { name: string }[]).map(row => row.name)
    const db = new DatabaseSync(dbPath)
    try {
      expect(indexNames(db)).toEqual([
        'idx_unresolved_order', 'idx_unresolved_root_order', 'idx_unresolved_root_path',
        'idx_unresolved_root_scope_order', 'idx_unresolved_scope_order',
      ])
      // Emulate a schema-v5 graph written before the additive root-aware indexes existed.
      for (const name of added) db.exec('DROP INDEX ' + name)
      expect(isWorkspaceDatabaseV5(db)).toBe(true)
    } finally { db.close() }

    // The older graph stays updatable in place: the writer does not demand or silently add optional
    // indexes, and existing/new unresolved rows retain their root and ordering columns.
    const changed = input({
      indexedAt: 2000,
      unresolved: [
        ...input().unresolved,
        { rootId: 'r-aaa', source: 'r-aaa:src/index.ts:1:0', filePath: 'src/index.ts', calleeName: 'Delta', line: 4, col: 1, likelyExternal: true },
      ],
    })
    await writeWorkspaceGraph(dbPath, changed)
    const after = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(isWorkspaceDatabaseV5(after)).toBe(true)
      expect(indexNames(after)).toEqual(['idx_unresolved_order', 'idx_unresolved_scope_order'])
      expect(after.prepare('SELECT root_id, callee_name, likely_external FROM unresolved_refs ORDER BY callee_name').all()).toEqual([
        { root_id: 'r-aaa', callee_name: 'Delta', likely_external: 1 },
        { root_id: 'r-bbb', callee_name: 'Gamma', likely_external: 0 },
      ])
    } finally { after.close() }
  })

  it('keeps both FTS tables synchronized through update and delete triggers', async () => {
    const dbPath = join(await tempDir(), 'codegraph.db')
    await writeWorkspaceGraph(dbPath, input())
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare('UPDATE nodes SET name = ?, qualified_name = ? WHERE id = ?').run('RenamedAlpha', 'src/index.ts::RenamedAlpha', 'r-aaa:src/index.ts:1:0')
      expect((db.prepare('SELECT id FROM nodes_fts WHERE nodes_fts MATCH ?').all('RenamedAlpha') as { id: string }[]).map(r => r.id)).toEqual(['r-aaa:src/index.ts:1:0'])
      expect((db.prepare('SELECT id FROM nodes_fts WHERE nodes_fts MATCH ?').all('Alpha') as { id: string }[]).length).toBe(0)
      expect((db.prepare('SELECT n.id FROM nodes_trigram JOIN nodes n ON n.rowid = nodes_trigram.rowid WHERE nodes_trigram MATCH ?').all('RenamedAlpha') as { id: string }[]).map(r => r.id)).toEqual(['r-aaa:src/index.ts:1:0'])
      db.prepare('DELETE FROM nodes WHERE id = ?').run('r-bbb:src/index.ts:1:0')
      expect((db.prepare('SELECT id FROM nodes_fts WHERE nodes_fts MATCH ?').all('Beta') as { id: string }[]).length).toBe(0)
      expect((db.prepare('SELECT n.id FROM nodes_trigram JOIN nodes n ON n.rowid = nodes_trigram.rowid WHERE nodes_trigram MATCH ?').all('Beta') as { id: string }[]).length).toBe(0)
    } finally { db.close() }
  })

  it.each(['table', 'trigger', 'user_version', 'stats', 'config_table'])('rejects a v5 database with damaged %s', async (damage) => {
    const dir = await tempDir()
    const dbPath = join(dir, 'codegraph.db')
    await writeWorkspaceGraph(dbPath, input())
    const db = new DatabaseSync(dbPath)
    try {
      if (damage === 'table') db.exec('DROP TABLE graph_roots')
      if (damage === 'trigger') db.exec('DROP TRIGGER nodes_trigram_ai')
      if (damage === 'user_version') db.exec('PRAGMA user_version = 4')
      if (damage === 'stats') db.exec("UPDATE sg_graph_stats SET file_issue_counts = 'not-json'")
      if (damage === 'config_table') db.exec('DROP TABLE config_gaps')
      expect(isWorkspaceDatabaseV5(db)).toBe(false)
    } finally { db.close() }
  })

  it('leaves the previous graph untouched and cleans temp files when a rewrite fails', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'codegraph.db')
    await writeWorkspaceGraph(dbPath, input())
    const bad = input({ nodes: [...input().nodes, node('r-unknown:x:1:0', 'Bad', 'x.ts', 'r-unknown')] })
    await expect(writeWorkspaceGraph(dbPath, bad)).rejects.toThrow(/unknown root/)
    expect(await readdir(dir)).toEqual(['codegraph.db'])
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(isWorkspaceDatabaseV5(db)).toBe(true)
      expect((db.prepare('SELECT name FROM nodes WHERE id = ?').get('r-aaa:src/index.ts:1:0') as { name: string }).name).toBe('Alpha')
    } finally { db.close() }
  })

  it('writes no database when the first workspace build fails', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'codegraph.db')
    const bad = input({ files: [{ rootId: 'r-unknown', path: 'x.ts', contentHash: 'h', language: 'typescript', size: 1, modifiedAt: 1 }] })
    await expect(writeWorkspaceGraph(dbPath, bad)).rejects.toThrow(/unknown root/)
    expect(await readdir(dir)).toEqual([])
  })

  it('updates an existing v5 graph in place and matches a fresh full build', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'codegraph.db')
    const base = input({
      nodes: [...input().nodes, node('r-aaa:src/index.ts:5:0', 'Old', 'src/index.ts', 'r-aaa')],
    })
    await writeWorkspaceGraph(dbPath, base)
    const beforeFile = await stat(dbPath)
    const beforeRows = openRows(dbPath, db => nodeRowsWithRowid(db))

    const availableRoot = { ...base.roots[1]!, available: true }
    delete availableRoot.unavailableReason
    const changed = input({
      roots: [
        { ...base.roots[0]! },
        availableRoot,
      ],
      files: [
        { rootId: 'r-aaa', path: 'src/index.ts', contentHash: 'h1-changed', language: 'typescript', size: 12, modifiedAt: 3 },
        { rootId: 'r-bbb', path: 'src/index.ts', contentHash: 'h2', language: 'typescript', size: 20, modifiedAt: 2 },
        { rootId: 'r-bbb', path: 'src/new.ts', contentHash: 'h3', language: 'typescript', size: 5, modifiedAt: 4 },
      ],
      nodes: [
        { ...base.nodes[0]! },
        { ...base.nodes[1]!, name: 'BetaRenamed', qualifiedName: 'src/index.ts::BetaRenamed', docstring: 'updated doc', updatedAt: 2000 },
        { ...base.nodes[2]! },
        node('r-bbb:src/new.ts:1:0', 'Delta', 'src/new.ts', 'r-bbb', { updatedAt: 2000 }),
      ],
      edges: [
        base.edges[0]!,
        { ...base.edges[1]!, line: 7 },
        { source: 'r-bbb:src/new.ts:1:0', target: 'r-aaa:src/index.ts:1:0', kind: 'calls', provenance: 'test' },
      ],
      unresolved: [
        ...base.unresolved,
        { rootId: 'r-aaa', source: 'r-aaa:src/index.ts:1:0', filePath: 'src/index.ts', calleeName: 'Other', line: 9, col: 1, likelyExternal: true },
      ],
      testFiles: [...base.testFiles!, { rootId: 'r-bbb', path: 'src/new.ts' }],
      testNodes: [...base.testNodes!, 'r-bbb:src/new.ts:1:0'],
      issues: [
        { rootId: 'r-bbb', path: 'src/index.ts', reason: 'unsupported_language', detail: 'updated', indexed: true },
        { rootId: 'r-aaa', path: 'src/index.ts', reason: 'too_large', detail: 'big', indexed: false },
      ],
      dataGaps: [
        ...base.dataGaps!,
        { rootId: null, kind: 'dynamic_sql', filePath: 'src/index.ts', detail: 'global', database: 'default', dialect: 'generic' },
      ],
      springConfig: {
        sources: [...base.springConfig!.sources, { rootId: 'r-bbb', path: 'application.yml', origins: [{ kind: 'start' }], status: 'indexed' }],
        definitions: [...base.springConfig!.definitions, { rootId: 'r-aaa', key: 'app.port', filePath: 'application.yml', line: 2, column: 0, document: 0 }],
        references: [...base.springConfig!.references],
        gaps: [...base.springConfig!.gaps],
      },
      indexedAt: 2000,
    })
    await writeWorkspaceGraph(dbPath, changed)
    const afterFile = await stat(dbPath)
    expect(afterFile.ino).toBe(beforeFile.ino)
    expect(await readdir(dir)).toEqual(['codegraph.db'])

    const freshDir = await tempDir()
    const freshPath = join(freshDir, 'codegraph.db')
    await writeWorkspaceGraph(freshPath, changed)
    const freshDb = new DatabaseSync(freshPath, { readOnly: true })
    try {
      const db = new DatabaseSync(dbPath)
      try {
        expect(isWorkspaceDatabaseV5(db)).toBe(true)
        expect((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok')
        db.exec("INSERT INTO nodes_fts(nodes_fts) VALUES('integrity-check')")
        db.exec("INSERT INTO nodes_trigram(nodes_trigram) VALUES('integrity-check')")
        // In-place updates preserve unchanged files' indexed_at; every other table matches a fresh build.
        expect(snapshotTables(db, true)).toEqual(snapshotTables(freshDb, true))
        expect(ftsIds(db, 'nodes_fts', 'Alpha')).toEqual(['r-aaa:src/index.ts:1:0'])
        expect(ftsIds(db, 'nodes_fts', 'BetaRenamed')).toEqual(['r-bbb:src/index.ts:1:0'])
        expect(ftsIds(db, 'nodes_fts', 'Delta')).toEqual(['r-bbb:src/new.ts:1:0'])
        expect(ftsIds(db, 'nodes_fts', 'Old')).toEqual([])
        expect(trigramIds(db, 'BetaRenamed')).toEqual(['r-bbb:src/index.ts:1:0'])
        expect(trigramIds(db, 'Delta')).toEqual(['r-bbb:src/new.ts:1:0'])
        const afterRows = nodeRowsWithRowid(db)
        for (const [id, rowid] of beforeRows) {
          if (id === 'r-aaa:src/index.ts:5:0') continue
          expect(afterRows.get(id)).toBe(rowid)
        }
        const files = db.prepare('SELECT root_id, path, content_hash, node_count, indexed_at FROM files ORDER BY root_id, path').all() as Record<string, unknown>[]
        expect(files).toEqual([
          { root_id: 'r-aaa', path: 'src/index.ts', content_hash: 'h1-changed', node_count: 1, indexed_at: 2000 },
          { root_id: 'r-bbb', path: 'src/index.ts', content_hash: 'h2', node_count: 1, indexed_at: 1000 },
          { root_id: 'r-bbb', path: 'src/new.ts', content_hash: 'h3', node_count: 1, indexed_at: 2000 },
        ])
        const edges = db.prepare('SELECT id, line FROM edges ORDER BY id').all()
        expect(edges).toEqual([{ id: 1, line: null }, { id: 2, line: 7 }, { id: 3, line: null }])
        const counts = db.prepare('SELECT unresolved_total, file_issue_total FROM sg_graph_stats').get()
        expect(counts).toEqual({ unresolved_total: 2, file_issue_total: 2 })
      } finally { db.close() }
    } finally { freshDb.close() }
  })

  it('skips unchanged node and file rows when only updated_at changes', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'codegraph.db')
    const base = input()
    await writeWorkspaceGraph(dbPath, base)
    const beforeFile = await stat(dbPath)
    const beforeRows = openRows(dbPath, db => nodeRowsWithRowid(db))
    const beforeFiles = openRows(dbPath, db => db.prepare('SELECT rowid AS rid, root_id, path, indexed_at FROM files ORDER BY root_id, path').all())
    await writeWorkspaceGraph(dbPath, input({
      indexedAt: 2000,
      nodes: base.nodes.map(row => ({ ...row, updatedAt: 5000 })),
    }))
    expect((await stat(dbPath)).ino).toBe(beforeFile.ino)
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(nodeRowsWithRowid(db)).toEqual(beforeRows)
      expect(db.prepare('SELECT DISTINCT updated_at FROM nodes').all()).toEqual([{ updated_at: 1 }])
      // Neither value rewrites an unchanged file row; the graph-level timestamp still advances.
      expect(db.prepare('SELECT rowid AS rid, root_id, path, indexed_at FROM files ORDER BY root_id, path').all()).toEqual(beforeFiles)
      expect((db.prepare('SELECT indexed_at FROM sg_graph_stats').get() as { indexed_at: number }).indexed_at).toBe(2000)
    } finally { db.close() }
  })

  it('falls back to the atomic full rebuild when the existing graph is damaged', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'codegraph.db')
    await writeWorkspaceGraph(dbPath, input())
    const beforeFile = await stat(dbPath)
    const db = new DatabaseSync(dbPath)
    try { db.exec('DROP TRIGGER nodes_trigram_ai') } finally { db.close() }
    await writeWorkspaceGraph(dbPath, input({ indexedAt: 2000 }))
    expect((await stat(dbPath)).ino).not.toBe(beforeFile.ino)
    expect(await readdir(dir)).toEqual(['codegraph.db'])
    const check = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(isWorkspaceDatabaseV5(check)).toBe(true)
      expect((check.prepare('SELECT indexed_at FROM sg_graph_stats').get() as { indexed_at: number }).indexed_at).toBe(2000)
    } finally { check.close() }
  })

  it('rolls back a failing in-place transaction without touching the previous graph', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'codegraph.db')
    const base = input()
    await writeWorkspaceGraph(dbPath, base)
    const beforeFile = await stat(dbPath)
    const beforeSnapshot = openRows(dbPath, db => snapshotTables(db))
    const beforeBeta = openRows(dbPath, db => ftsIds(db, 'nodes_fts', 'Beta'))
    const badNode = node('r-bbb:src/bad.ts:1:0', 'Bad', 'src/bad.ts', 'r-bbb', { updatedAt: undefined as unknown as number })
    const broken = input({
      indexedAt: 2000,
      nodes: [...base.nodes.filter(row => row.id !== 'r-bbb:src/index.ts:1:0'), badNode],
    })
    await expect(writeWorkspaceGraph(dbPath, broken)).rejects.toThrow()
    expect((await stat(dbPath)).ino).toBe(beforeFile.ino)
    expect(await readdir(dir)).toEqual(['codegraph.db'])
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(snapshotTables(db)).toEqual(beforeSnapshot)
      expect(ftsIds(db, 'nodes_fts', 'Beta')).toEqual(beforeBeta)
    } finally { db.close() }
  })
})

function openRows<T>(dbPath: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return read(db) } finally { db.close() }
}

function nodeRowsWithRowid(db: DatabaseSync): Map<string, number> {
  return new Map((db.prepare('SELECT id, rowid AS rid FROM nodes ORDER BY id').all() as { id: string; rid: number }[]).map(row => [row.id, row.rid]))
}

function snapshotTables(db: DatabaseSync, ignoreFileIndexedAt = false): Record<string, string[]> {
  const tables = ['schema_versions', 'workspace_meta', 'graph_roots', 'nodes', 'edges', 'files', 'unresolved_refs', 'test_nodes', 'test_files', 'file_issues', 'data_gaps', 'config_sources', 'config_definitions', 'config_references', 'config_gaps', 'sg_graph_stats', 'sg_root_stats', 'sqlite_sequence']
  return Object.fromEntries(tables.map(table => [
    table,
    (db.prepare('SELECT * FROM ' + table).all() as Record<string, unknown>[]).map(row => {
      if (table === 'files' && ignoreFileIndexedAt) {
        const comparable = { ...row }
        delete comparable['indexed_at']
        return JSON.stringify(comparable)
      }
      return JSON.stringify(row)
    }).sort(),
  ]))
}

function ftsIds(db: DatabaseSync, table: string, query: string): string[] {
  return (db.prepare('SELECT id FROM ' + table + ' WHERE ' + table + ' MATCH ? ORDER BY id').all(query) as { id: string }[]).map(row => row.id)
}

function trigramIds(db: DatabaseSync, query: string): string[] {
  return (db.prepare('SELECT n.id FROM nodes_trigram JOIN nodes n ON n.rowid = nodes_trigram.rowid WHERE nodes_trigram MATCH ? ORDER BY n.id').all(query) as { id: string }[]).map(row => row.id)
}