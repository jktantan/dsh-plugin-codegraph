import { mkdtemp, readdir, rm, copyFile } from 'node:fs/promises'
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
})