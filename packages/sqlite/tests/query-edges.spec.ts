// Coverage for the query surface's defensive and legacy branches: malformed durable rows,
// graphs with dangling nodes, older tables, path scopes, and the unresolved-site ledger.
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { databasePath, openGraph } from '../src/database.ts'
import { changed, files, impact, outline, status, symbolAt, tests as testsQuery, unresolved } from '../src/queries.ts'
import { walkImpact } from '../src/traverse.ts'
import { legacyRootStamp, legacyScope, seedProject } from './fixture.ts'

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
const impactWalk = (db: ReturnType<typeof openGraph>) => (origin: CodegraphNodeId, depth: number) =>
  walkImpact(db, origin, depth, 100)

const TARGET_SEED = {
  nodes: [
    { id: 'fn:target', kind: 'function', name: 'target', filePath: 'src/lib.ts', startLine: 1, endLine: 2 },
    { id: 'fn:prodCaller', kind: 'function', name: 'prodCaller', filePath: 'src/app.ts', startLine: 1, endLine: 2 },
    { id: 'fn:testCaller', kind: 'function', name: 'testCaller', filePath: 'tests/lib.test.ts', startLine: 1, endLine: 2, isTest: true },
  ],
  edges: [
    { source: 'fn:prodCaller', target: 'fn:target', kind: 'calls', line: 2 },
    { source: 'fn:testCaller', target: 'fn:target', kind: 'calls', line: 4 },
  ],
  files: [
    { path: 'src/lib.ts', nodeCount: 1 },
    { path: 'src/app.ts', nodeCount: 1 },
    { path: 'tests/lib.test.ts', nodeCount: 1, isTest: true },
  ],
}

interface UnresolvedRow {
  source: string
  file: string
  name: string
  line?: number | null
  col?: number | null
  external?: number | null
}

function addUnresolved(root: string, rows: readonly UnresolvedRow[], legacy = false): void {
  const write = new DatabaseSync(databasePath(root))
  write.exec(legacy
    ? `CREATE TABLE unresolved_refs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, file_path TEXT NOT NULL,
        callee_name TEXT NOT NULL, line INTEGER, col INTEGER)`
    : `CREATE TABLE unresolved_refs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, file_path TEXT NOT NULL,
        callee_name TEXT NOT NULL, line INTEGER, col INTEGER, likely_external INTEGER DEFAULT 0)`)
  for (const row of rows) {
    const base = [row.source, row.file, row.name, row.line ?? null, row.col ?? null] as const
    if (legacy) {
      write.prepare(
        'INSERT INTO unresolved_refs (source, file_path, callee_name, line, col) VALUES (?, ?, ?, ?, ?)',
      ).run(...base)
    } else {
      write.prepare(
        'INSERT INTO unresolved_refs (source, file_path, callee_name, line, col, likely_external) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(...base, row.external ?? null)
    }
  }
  write.close()
}

describe('unresolved call sites', () => {
  it('reports no sites when the graph predates the unresolved ledger', async () => {
    const root = await project({})
    const db = openGraph(root)
    expect(unresolved(db, { operation: 'unresolved', ...AT(root), limit: 10 })).toEqual({
      kind: 'unresolved', sites: [], total: 0, truncated: false, likelyInternalTotal: 0,
      scope: legacyScope(root, 0),
    })
    db.close()
  })

  it('reads a legacy table without the likely_external column and tolerates absent coordinates', async () => {
    const root = await project({})
    addUnresolved(root, [
      { source: 'fn:a', file: 'src/a.ts', name: 'missing', line: 3, col: 0 },
      { source: 'fn:b', file: 'src/b.ts', name: 'gone' },
    ], true)
    const db = openGraph(root)
    const result = unresolved(db, { operation: 'unresolved', ...AT(root), limit: 10 })
    expect(result.total).toBe(2)
    expect(result.likelyInternalTotal).toBe(2)
    expect(result.truncated).toBe(false)
    expect(result.sites[0]).toEqual({
      file: 'src/a.ts', name: 'missing', source: 'fn:a', line: 3, column: 0, likelyExternal: false,
      ...legacyRootStamp(root),
    })
    expect(result.sites[1]).toEqual({
      file: 'src/b.ts', name: 'gone', source: 'fn:b', likelyExternal: false,
      ...legacyRootStamp(root),
    })
    db.close()
  })

  it('pages a legacy table without likely_external consistently for global, root and prefix reads', async () => {
    const root = await project({})
    addUnresolved(root, [
      { source: 'fn:b', file: 'src/a.ts', name: 'later-column', line: 3, col: 5 },
      { source: 'fn:a', file: 'src/a.ts', name: 'earlier-column', line: 3, col: 1 },
      { source: 'fn:c', file: 'src/b.ts', name: 'second-file', line: 1, col: 0 },
      { source: 'fn:d', file: 'src/b.ts', name: 'missing-site' },
      { source: 'fn:e', file: 'lib/c.ts', name: 'outside', line: 1, col: 0 },
    ], true)
    const rootId = legacyRootStamp(root).rootId
    const db = openGraph(root)
    const names = (request: Parameters<typeof unresolved>[1]) =>
      unresolved(db, request).sites.map(site => site.name)

    const global = unresolved(db, { operation: 'unresolved', ...AT(root), limit: 2 })
    expect(global.total).toBe(5)
    expect(global.likelyInternalTotal).toBe(5)
    expect(global.truncated).toBe(true)
    expect(global.sites.map(site => site.name)).toEqual(['outside', 'earlier-column'])
    expect(global.sites.every(site => site.likelyExternal === false)).toBe(true)

    expect(names({ operation: 'unresolved', ...AT(root), root: rootId, limit: 2 }))
      .toEqual(['outside', 'earlier-column'])
    expect(names({ operation: 'unresolved', ...AT(root), root: rootId, path: 'src', limit: 2 }))
      .toEqual(['earlier-column', 'later-column'])

    const rooted = unresolved(db, { operation: 'unresolved', ...AT(root), root: rootId, limit: 2 })
    expect(rooted.total).toBe(5)
    expect(rooted.likelyInternalTotal).toBe(5)
    expect(rooted.truncated).toBe(true)
    const scoped = unresolved(db, { operation: 'unresolved', ...AT(root), root: rootId, path: 'src', limit: 2 })
    expect(scoped.total).toBe(4)
    expect(scoped.likelyInternalTotal).toBe(4)
    expect(scoped.truncated).toBe(true)
    expect(names({ operation: 'unresolved', ...AT(root), path: 'src', limit: 10 }))
      .toEqual(['earlier-column', 'later-column', 'missing-site', 'second-file'])
    db.close()
  })

  it('orders likely-internal gaps first and filters by file or directory prefix', async () => {
    const root = await project({})
    addUnresolved(root, [
      { source: 'fn:a', file: 'src/a.ts', name: 'missingA', line: 2, col: 1, external: 0 },
      { source: 'fn:b', file: 'src/b.ts', name: 'missingB', line: 3, external: null },
      { source: 'fn:c', file: 'src/a.ts', name: 'external', line: 4, col: 0, external: 1 },
      { source: 'fn:d', file: 'lib/c.ts', name: 'outside', external: 0 },
    ])
    const db = openGraph(root)
    const scoped = unresolved(db, { operation: 'unresolved', ...AT(root), path: 'src', limit: 10 })
    expect(scoped.total).toBe(3)
    expect(scoped.likelyInternalTotal).toBe(2)
    expect(scoped.truncated).toBe(false)
    expect(scoped.sites.map(site => site.name)).toEqual(['missingA', 'missingB', 'external'])
    expect(scoped.sites.map(site => site.likelyExternal)).toEqual([false, false, true])
    expect(scoped.sites[0]).toMatchObject({ line: 2, column: 1 })
    expect(scoped.sites[1]).not.toHaveProperty('column')

    const exact = unresolved(db, { operation: 'unresolved', ...AT(root), path: 'src/a.ts', limit: 10 })
    expect(exact.sites.map(site => site.name)).toEqual(['missingA', 'external'])
    const capped = unresolved(db, { operation: 'unresolved', ...AT(root), path: 'src', limit: 1 })
    expect(capped.sites).toHaveLength(1)
    expect(capped.truncated).toBe(true)
    const all = unresolved(db, { operation: 'unresolved', ...AT(root), limit: 10 })
    expect(all.total).toBe(4)
    expect(all.likelyInternalTotal).toBe(3)
    db.close()
  })

  it('fails loud when any identifying unresolved column is malformed', async () => {
    const root = await project({})
    addUnresolved(root, [{ source: 'fn:a', file: 'src/a.ts', name: 'missing', line: 1, col: 0, external: 0 }])
    const original: Record<string, string> = { source: 'fn:a', file_path: 'src/a.ts', callee_name: 'missing' }
    for (const [column, value] of Object.entries(original)) {
      const write = new DatabaseSync(databasePath(root))
      write.exec(`UPDATE unresolved_refs SET ${column} = x'07'`)
      write.close()
      const db = openGraph(root)
      expect(() => unresolved(db, { operation: 'unresolved', ...AT(root), limit: 10 }))
        .toThrow(/malformed record/)
      db.close()
      const restore = new DatabaseSync(databasePath(root))
      restore.prepare(`UPDATE unresolved_refs SET ${column} = ?`).run(value)
      restore.close()
    }
  })
})

describe('malformed and legacy durable rows', () => {
  it('treats a whole-project outline or symbol lookup as an empty file filter', async () => {
    const root = await project(TARGET_SEED)
    const db = openGraph(root)
    expect(outline(db, { operation: 'outline', ...AT(root), file: '.', limit: 5 })).toEqual({
      kind: 'outline', file: '', nodes: [], total: 0, truncated: false,
      scope: legacyScope(root, 3),
      ...legacyRootStamp(root),
    })
    expect(symbolAt(db, { operation: 'symbol_at', ...AT(root), file: './', line: 1 })).toEqual({
      kind: 'symbol_at', symbol: null, ambiguous: false, candidates: [],
      scope: legacyScope(root, 3),
    })
    db.close()
  })

  it('fails loud on a file issue whose detail is not text', async () => {
    const root = await project({
      ...TARGET_SEED,
      issues: [{ path: 'src/x.ts', reason: 'excluded', detail: 'ignored', indexed: false }],
    })
    const write = new DatabaseSync(databasePath(root))
    write.exec("UPDATE file_issues SET detail = x'07'")
    write.close()
    const db = openGraph(root)
    expect(() => files(db, { operation: 'files', ...AT(root), limit: 10 })).toThrow(/malformed record/)
    db.close()
  })

  it('normalizes a NULL issue detail to an empty string', async () => {
    const root = await project(TARGET_SEED)
    const write = new DatabaseSync(databasePath(root))
    write.exec(`
      ALTER TABLE file_issues RENAME TO file_issues_old;
      CREATE TABLE file_issues (
        path TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT,
        indexed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (path, reason));
      INSERT INTO file_issues (path, reason, detail, indexed)
        VALUES ('src/null.ts', 'excluded', NULL, 0);`)
    write.close()
    const db = openGraph(root)
    const listed = files(db, { operation: 'files', ...AT(root), limit: 10 })
    expect(listed.issues).toEqual([{ path: 'src/null.ts', reason: 'excluded', detail: '', indexed: false, ...legacyRootStamp(root) }])
    db.close()
  })

  it('fails loud on a malformed file-issue summary', async () => {
    const root = await project({
      ...TARGET_SEED,
      issues: [{ path: 'src/x.ts', reason: 'excluded', detail: 'ignored', indexed: false }],
    })
    const write = new DatabaseSync(databasePath(root))
    write.exec("UPDATE file_issues SET reason = x'07'")
    write.close()
    const db = openGraph(root)
    expect(() => status(db, root, 100)).toThrow(/malformed summary/)
    db.close()
  })

  it('fails loud on malformed file paths and timestamps while collecting stale files', async () => {
    const root = await project({ ...TARGET_SEED, files: [{ path: 'src/lib.ts', nodeCount: 1 }] })
    for (const [column, pattern] of [['path', /malformed file path/], ['modified_at', /malformed file timestamp/]] as const) {
      const write = new DatabaseSync(databasePath(root))
      write.exec(`UPDATE files SET ${column} = x'07'`)
      write.close()
      const db = openGraph(root)
      expect(() => changed(db, { operation: 'changed', ...AT(root), depth: 2, limit: 5 }, impactWalk(db)))
        .toThrow(pattern)
      db.close()
      const restore = new DatabaseSync(databasePath(root))
      if (column === 'path') restore.exec("UPDATE files SET path = 'src/lib.ts'")
      else restore.exec('UPDATE files SET modified_at = 10')
      restore.close()
    }
  })

  it('fails loud when a test node id is a BLOB', async () => {
    const root = await project(TARGET_SEED)
    const write = new DatabaseSync(databasePath(root))
    write.exec("INSERT INTO test_nodes (node_id) VALUES (x'07')")
    write.close()
    const db = openGraph(root)
    const blob = new Uint8Array([7]) as unknown as CodegraphNodeId
    const hit = {
      node: blob,
      distance: 1,
      via: 'calls',
      edge: { source: blob, target: CodegraphNodeId('fn:target'), kind: 'calls' },
      path: [],
    }
    expect(() => testsQuery(db, {
      operation: 'tests', ...AT(root), symbol: 'target', depth: 1, limit: 5,
    }, () => ({ hits: [hit], exhausted: false }))).toThrow(/malformed id/)
    db.close()
  })

  it('answers a tests query for an unknown symbol with no subject', async () => {
    const root = await project(TARGET_SEED)
    const db = openGraph(root)
    const result = testsQuery(db, {
      operation: 'tests', ...AT(root), symbol: 'absent', depth: 2, limit: 5,
    }, impactWalk(db))
    expect(result).toMatchObject({ kind: 'tests', subject: null, tests: [], total: 0, truncated: false })
    db.close()
  })
})

describe('changed-file and impact edge cases', () => {
  it('uses the affected node file when the hit edge source is absent, and omits absent coordinates', async () => {
    const root = await project(TARGET_SEED)
    const db = openGraph(root)
    const hit = {
      node: CodegraphNodeId('fn:prodCaller'),
      distance: 1,
      via: 'calls',
      edge: { source: CodegraphNodeId('fn:ghost'), target: CodegraphNodeId('fn:target'), kind: 'calls' },
      path: [],
    }
    const result = impact(db, {
      operation: 'impact', ...AT(root), symbol: 'target', depth: 1, limit: 5,
    }, () => ({ hits: [hit], exhausted: false }))
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]?.site).toEqual({ file: 'src/app.ts' })
    db.close()
  })

  it('drops a hit whose route passes through a missing intermediate node', async () => {
    const root = await project({
      nodes: [
        { id: 'fn:live', kind: 'function', name: 'live', filePath: 'a.ts', startLine: 1, endLine: 2 },
        { id: 'fn:seen', kind: 'function', name: 'seen', filePath: 'a.ts', startLine: 4, endLine: 5 },
      ],
      edges: [
        { source: 'fn:ghost', target: 'fn:live', kind: 'calls', line: 1 },
        { source: 'fn:seen', target: 'fn:ghost', kind: 'calls', line: 2 },
      ],
      files: [{ path: 'a.ts', nodeCount: 2 }],
    })
    const db = openGraph(root)
    const result = impact(db, {
      operation: 'impact', ...AT(root), symbol: 'live', depth: 2, limit: 10,
    }, impactWalk(db))
    expect(result.entries).toEqual([])
    expect(result.total).toBe(2)
    expect(result.truncated).toBe(true)
    db.close()
  })

  it('marks a changed test file and skips dangling candidates when filtering by path', async () => {
    const root = await project(TARGET_SEED)
    const db = openGraph(root)
    const testFile = changed(db, {
      operation: 'changed', ...AT(root), files: ['tests/lib.test.ts'], depth: 5, limit: 10,
    }, impactWalk(db))
    expect(testFile.files[0]).toMatchObject({ path: 'tests/lib.test.ts', isTest: true, indexed: true })
    db.close()
  })

  it('filters changed dependents by exact file, directory prefix, and outside scope', async () => {
    const root = await project(TARGET_SEED)
    const db = openGraph(root)
    const namesFor = (path: string): string[] => changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], path, depth: 5, limit: 10,
    }, impactWalk(db)).entries.map(entry => entry.node.name)
    expect(namesFor('src/app.ts')).toEqual(['prodCaller'])
    expect(namesFor('src')).toEqual(['prodCaller'])
    expect(namesFor('tests')).toEqual(['testCaller'])
    db.close()
  })

  it('normalizes and deduplicates changed paths and defaults the source to files', async () => {
    const root = await project(TARGET_SEED)
    const db = openGraph(root)
    const result = changed(db, {
      operation: 'changed', ...AT(root), files: ['./src/lib.ts', 'src/lib.ts', '.', './'], depth: 5, limit: 10,
    }, impactWalk(db))
    expect(result.source).toBe('files')
    expect(result.files.map(file => file.path)).toEqual(['src/lib.ts'])
    db.close()
  })

  it('marks the changed answer truncated when the walk exhausts its budget', async () => {
    const root = await project(TARGET_SEED)
    const db = openGraph(root)
    const result = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], depth: 5, limit: 10,
    }, (origin, depth) => walkImpact(db, origin, depth, 1))
    expect(result.truncated).toBe(true)
    db.close()
  })

  it('keeps the nearer distance when two changed declarations reach the same dependent', async () => {
    const root = await project({
      nodes: [
        { id: 'fn:A', kind: 'function', name: 'A', filePath: 'src/lib.ts', startLine: 1, endLine: 2 },
        { id: 'fn:B', kind: 'function', name: 'B', filePath: 'src/lib.ts', startLine: 5, endLine: 6 },
        { id: 'fn:C', kind: 'function', name: 'C', filePath: 'src/dep.ts' },
        { id: 'fn:D', kind: 'function', name: 'D', filePath: 'src/dep.ts' },
        { id: 'fn:X', kind: 'function', name: 'X', filePath: 'src/dep.ts' },
        { id: 'fn:Y', kind: 'function', name: 'Y', filePath: 'src/dep.ts' },
      ],
      edges: [
        { source: 'fn:C', target: 'fn:A', kind: 'calls', line: 1 },
        { source: 'fn:X', target: 'fn:C', kind: 'calls', line: 2 },
        { source: 'fn:X', target: 'fn:B', kind: 'calls', line: 3 },
        { source: 'fn:Y', target: 'fn:A', kind: 'calls', line: 4 },
        { source: 'fn:Y', target: 'fn:D', kind: 'calls', line: 5 },
        { source: 'fn:D', target: 'fn:B', kind: 'calls', line: 6 },
      ],
      files: [{ path: 'src/lib.ts', nodeCount: 2 }],
    })
    const db = openGraph(root)
    const result = changed(db, {
      operation: 'changed', ...AT(root), files: ['src/lib.ts'], depth: 5, limit: 10,
    }, impactWalk(db))
    const subjectOf = Object.fromEntries(result.entries.map(entry => [entry.node.name, entry.path[0]?.node.name]))
    expect(subjectOf).toEqual({ C: 'A', Y: 'A', X: 'B', D: 'B' })
    expect(result.entries.every(entry => entry.distance === 1)).toBe(true)
    expect(result.total).toBe(4)
    db.close()
  })

  it('drops a changed candidate missing from the node table, with or without a path filter', async () => {
    const root = await project({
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
    })
    const db = openGraph(root)
    const unfiltered = changed(db, {
      operation: 'changed', ...AT(root), files: ['a.ts'], depth: 2, limit: 10,
    }, impactWalk(db))
    expect(unfiltered.entries).toEqual([])
    expect(unfiltered.total).toBe(2)
    expect(unfiltered.truncated).toBe(true)
    const filtered = changed(db, {
      operation: 'changed', ...AT(root), files: ['a.ts'], path: 'a.ts', depth: 2, limit: 10,
    }, impactWalk(db))
    expect(filtered.entries).toEqual([])
    expect(filtered.total).toBe(1)
    db.close()
  })
})

describe('traversal guards', () => {
  it('skips a neighbour whose route cannot be traced back to the origin', () => {
    const fake = {
      prepare: () => ({
        all: () => [{ edge_source: 'fn:orphan', edge_target: 'fn:elsewhere', edge_kind: 'calls' }],
      }),
    } as unknown as DatabaseSync
    const result = walkImpact(fake, CodegraphNodeId('fn:origin'), 1, 10)
    expect(result).toEqual({ hits: [], exhausted: false })
  })
})
