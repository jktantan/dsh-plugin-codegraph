import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { rootId as rootIdOf, scopeForRoots } from '@jktantan/dsh-plugin-codegraph-service'
import { openLegacyV4Graph } from '../src/legacy-v4.ts'
import { unresolved } from '../src/queries.ts'

const dirs: string[] = []
const dbs: DatabaseSync[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) { try { db.close() } catch {} }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeBase(): string {
  const base = mkdtempSync(join(tmpdir(), 'cg-legacy-cov-'))
  dirs.push(base)
  const root = join(base, 'root')
  mkdirSync(root, { recursive: true })
  return base
}

function createLegacyDb(base: string, name: string, setup: string[]): string {
  const path = join(base, name)
  const db = new DatabaseSync(path)
  for (const sql of setup) db.exec(sql)
  db.close()
  return path
}

describe('legacy-v4 projection coverage', () => {
  it('rejects a multi-root scope before opening any legacy database', () => {
    const base = makeBase()
    const scope = scopeForRoots([join(base, 'a'), join(base, 'b')], join(base, 'store'))
    expect(() => openLegacyV4Graph(scope, join(base, 'absent.db'))).toThrow(expect.objectContaining({
      code: 'CODEGRAPH_UNSUPPORTED_FORMAT',
      message: expect.stringContaining('one-root scope'),
    }))
  })

  it('projects a v4 graph with every optional table, including config and root_id columns', () => {
    const base = makeBase()
    const scope = scopeForRoots([join(base, 'root')], join(base, 'store'))
    const rootId = rootIdOf(scope.roots[0]!)
    const path = createLegacyDb(base, 'full.db', [
      'CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT)',
      "INSERT INTO schema_versions VALUES (4, 1, 'legacy')",
      `CREATE TABLE nodes (id TEXT PRIMARY KEY, root_id TEXT, kind TEXT NOT NULL, name TEXT NOT NULL,
        qualified_name TEXT NOT NULL, file_path TEXT NOT NULL, language TEXT NOT NULL,
        start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, start_column INTEGER NOT NULL,
        end_column INTEGER NOT NULL, docstring TEXT, signature TEXT, visibility TEXT,
        is_exported INTEGER, is_async INTEGER, is_static INTEGER, is_abstract INTEGER,
        decorators TEXT, type_parameters TEXT, updated_at INTEGER NOT NULL)`,
      `INSERT INTO nodes VALUES
        ('src/a.ts:1:0', 'ignored', 'function', 'f', 'f', 'src/a.ts', 'typescript', 1, 1, 0, 0, NULL, NULL, NULL, 1, 0, 0, 0, NULL, NULL, 1),
        ('table:default:t', 'ignored', 'table', 't', 't', '', 'sql', 0, 0, 0, 0, NULL, NULL, NULL, 0, 0, 0, 0, NULL, NULL, 1)`,
      'CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, target TEXT, kind TEXT, metadata TEXT, line INTEGER, col INTEGER, provenance TEXT)',
      "INSERT INTO edges (source, target, kind, line, col) VALUES ('src/a.ts:1:0', 'src/a.ts:2:0', 'calls', 1, 2)",
      'CREATE TABLE files (path TEXT PRIMARY KEY, root_id TEXT, content_hash TEXT, language TEXT, size INTEGER, modified_at INTEGER, indexed_at INTEGER, node_count INTEGER, errors TEXT)',
      "INSERT INTO files VALUES ('src/a.ts', 'ignored', 'hash', 'typescript', 10, 1, 2, 1, NULL)",
      'CREATE TABLE unresolved_refs (root_id TEXT, source TEXT, file_path TEXT, callee_name TEXT, line INTEGER, col INTEGER, likely_external INTEGER)',
      "INSERT INTO unresolved_refs VALUES ('ignored', 'src/a.ts:1:0', 'src/a.ts', 'Missing', 3, 4, 0)",
      'CREATE TABLE test_nodes (node_id TEXT PRIMARY KEY)',
      "INSERT INTO test_nodes VALUES ('src/a.spec.ts:1:0')",
      'CREATE TABLE test_files (root_id TEXT, path TEXT PRIMARY KEY)',
      "INSERT INTO test_files VALUES ('ignored', 'src/a.spec.ts')",
      'CREATE TABLE file_issues (root_id TEXT, path TEXT, reason TEXT, detail TEXT, indexed INTEGER, PRIMARY KEY (path, reason))',
      "INSERT INTO file_issues VALUES ('ignored', 'src/a.ts', 'parse_error', 'bad', 1)",
      'CREATE TABLE data_gaps (root_id TEXT, kind TEXT, database TEXT, dialect TEXT, file_path TEXT, line INTEGER, column INTEGER, detail TEXT)',
      "INSERT INTO data_gaps VALUES ('ignored', 'sql_gap', 'default', 'mysql', 'src/a.ts', 5, 6, 'detail')",
      'CREATE TABLE config_sources (root_id TEXT, path TEXT, origins_json TEXT, status TEXT)',
      "INSERT INTO config_sources VALUES ('ignored', 'application.yml', '[]', 'indexed')",
      'CREATE TABLE config_definitions (root_id TEXT, id INTEGER, key TEXT, file_path TEXT, line INTEGER, column INTEGER, document INTEGER, file_profile TEXT, on_profile_json TEXT)',
      "INSERT INTO config_definitions VALUES ('ignored', 1, 'server.port', 'application.yml', 2, 1, 0, NULL, NULL)",
      'CREATE TABLE config_references (root_id TEXT, id INTEGER, source_node_id TEXT, target_node_id TEXT, file_path TEXT, line INTEGER, column INTEGER, binding_kind TEXT, match_kind TEXT, lookup TEXT)',
      "INSERT INTO config_references VALUES ('ignored', 1, 'src/A.java:1:0', NULL, 'src/A.java', 4, 1, 'value', 'exact', 'server.port'), ('ignored', 2, 'src/A.java:1:0', 'key-node', 'src/A.java', 4, 1, 'value', 'prefix', 'server')",
      'CREATE TABLE config_gaps (root_id TEXT, id INTEGER, kind TEXT, file_path TEXT, line INTEGER, column INTEGER, detail TEXT)',
      "INSERT INTO config_gaps VALUES ('ignored', 1, 'config_parse_error', 'application.yml', 1, 1, 'bad')",
    ])
    const db = openLegacyV4Graph(scope, path)
    dbs.push(db)

    expect(db.prepare("SELECT name FROM temp.sqlite_master WHERE type = 'view' ORDER BY name").all().map(row => (row as { name: string }).name)).toEqual([
      'config_definitions', 'config_gaps', 'config_references', 'config_sources', 'data_gaps',
      'edges', 'file_issues', 'files', 'graph_roots', 'nodes', 'test_files', 'test_nodes', 'unresolved_refs',
    ])
    expect(db.prepare('SELECT root_id, id FROM nodes ORDER BY id').all()).toEqual([
      { root_id: rootId, id: 'src/a.ts:1:0' },
      { root_id: null, id: 'table:default:t' },
    ])
    expect(db.prepare('SELECT source, target FROM edges').all()).toEqual([{ source: 'src/a.ts:1:0', target: 'src/a.ts:2:0' }])
    expect(db.prepare('SELECT root_id, path, node_count FROM files').all()).toEqual([{ root_id: rootId, path: 'src/a.ts', node_count: 1 }])
    expect(db.prepare('SELECT root_id, source FROM unresolved_refs').all()).toEqual([{ root_id: rootId, source: 'src/a.ts:1:0' }])
    // The read-only v4 adapter still answers unresolved queries without v5 stats or indexes.
    expect(unresolved(db, { operation: 'unresolved', limit: 10 })).toMatchObject({
      kind: 'unresolved',
      sites: [{ file: 'src/a.ts', name: 'Missing', source: 'src/a.ts:1:0', rootId, rootLabel: 'root', line: 3, column: 4, likelyExternal: false }],
      total: 1,
      truncated: false,
      likelyInternalTotal: 1,
      scope: { kind: 'graph', graphId: scope.graphId, legacy: true, partial: false, roots: [{ rootId, label: 'root', coverage: 'indexed', filesIndexed: 1 }] },
    })
    expect(db.prepare('SELECT node_id FROM test_nodes').all()).toEqual([{ node_id: 'src/a.spec.ts:1:0' }])
    expect(db.prepare('SELECT root_id, path FROM test_files').all()).toEqual([{ root_id: rootId, path: 'src/a.spec.ts' }])
    expect(db.prepare('SELECT root_id, reason, indexed FROM file_issues').all()).toEqual([{ root_id: rootId, reason: 'parse_error', indexed: 1 }])
    expect(db.prepare('SELECT root_id, kind FROM data_gaps').all()).toEqual([{ root_id: rootId, kind: 'sql_gap' }])
    expect(db.prepare('SELECT root_id, path, status FROM config_sources').all()).toEqual([{ root_id: rootId, path: 'application.yml', status: 'indexed' }])
    expect(db.prepare('SELECT root_id, key FROM config_definitions').all()).toEqual([{ root_id: rootId, key: 'server.port' }])
    expect(db.prepare('SELECT root_id, id, source_node_id, target_node_id, lookup FROM config_references ORDER BY id').all()).toEqual([
      { root_id: rootId, id: 1, source_node_id: 'src/A.java:1:0', target_node_id: null, lookup: 'server.port' },
      { root_id: rootId, id: 2, source_node_id: 'src/A.java:1:0', target_node_id: 'key-node', lookup: 'server' },
    ])
    expect(db.prepare('SELECT root_id, kind FROM config_gaps').all()).toEqual([{ root_id: rootId, kind: 'config_parse_error' }])
  })

  it('projects zero file and node counts when the optional tables are absent', () => {
    const base = makeBase()
    const scope = scopeForRoots([join(base, 'root')], join(base, 'store'))
    const path = createLegacyDb(base, 'minimal.db', [
      'CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT)',
      "INSERT INTO schema_versions VALUES (4, 1, 'legacy')",
    ])
    const db = openLegacyV4Graph(scope, path)
    dbs.push(db)
    expect(db.prepare('SELECT file_count, symbol_count FROM graph_roots').get()).toEqual({ file_count: 0, symbol_count: 0 })
    expect(db.prepare("SELECT name FROM temp.sqlite_master WHERE type = 'view' AND name NOT IN ('graph_roots')").all()).toEqual([])
  })
})
