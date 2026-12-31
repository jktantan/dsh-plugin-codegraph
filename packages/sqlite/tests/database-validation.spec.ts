/**
 * R15 database validation and schema-cache boundary tests: malformed metadata/root sets are
 * rejected loudly, open failures stay typed, and an identity that changes across an open is
 * never trusted or cached for the generation that was returned.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeRootPath, rootId as workspaceRootId, workspaceGraphId } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph, type WorkspaceWriteInput } from '../../tree-sitter/src/schema-v5.ts'
import { GraphPool } from '../src/database.ts'
import { openUnifiedGraph, queryTarget, workspaceDatabasePath } from '../src/database.ts'

const fsControl = vi.hoisted(() => ({ alternate: false, calls: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs')
  const statSync = ((path: Parameters<typeof actual.statSync>[0], options?: Parameters<typeof actual.statSync>[1]) => {
    const stats = actual.statSync(path, options as never)
    if (!String(path).endsWith('codegraph.db')) return stats
    if (!fsControl.alternate) return stats
    fsControl.calls += 1
    // First observation is the on-disk generation; the next observation is a distinct generation.
    // size is a small exact integer even where an NTFS inode exceeds Number.MAX_SAFE_INTEGER.
    return fsControl.calls % 2 === 1 ? stats : { ...stats, dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, size: stats.size + 1 }
  }) as typeof actual.statSync
  return { ...actual, statSync }
})

const dirs: string[] = []
const pools: GraphPool[] = []
afterEach(async () => {
  fsControl.alternate = false
  fsControl.calls = 0
  vi.restoreAllMocks()
  for (const pool of pools.splice(0)) pool.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Fixture { readonly scope: CodegraphScope; readonly database: string; readonly rootId: string }

function node(rootId: string) {
  return {
    id: `${rootId}:src/a.ts:1:0`, rootId, kind: 'function', name: 'parse', qualifiedName: 'src/a.ts::parse',
    filePath: 'src/a.ts', language: 'typescript', startLine: 1, endLine: 2, startColumn: 0, endColumn: 1,
    isExported: true, isAsync: false, isStatic: false, isAbstract: false, visibility: null, signature: null,
    docstring: null, typeParameters: [], decorators: [], updatedAt: 1, isTest: false,
  }
}

async function createFixture(): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), 'cg-database-validation-'))
  dirs.push(base)
  const root = join(base, 'root')
  await mkdir(join(root, 'src'), { recursive: true })
  const normalized = normalizeRootPath(root)
  const rootId = workspaceRootId(normalized)
  const scope: CodegraphScope = { roots: [normalized], graphId: workspaceGraphId([rootId]), storeDir: join(base, 'store') }
  const database = workspaceDatabasePath(scope)
  const input: WorkspaceWriteInput = {
    graphId: scope.graphId,
    roots: [{ rootId, path: normalized, label: 'root', position: 0, available: true }],
    files: [{ rootId, path: 'src/a.ts', contentHash: 'ha', language: 'typescript', size: 10, modifiedAt: 1_000 }],
    nodes: [node(rootId)], edges: [], unresolved: [], filesMinified: [], indexedAt: 100,
  }
  await writeWorkspaceGraph(database, input)
  return { scope, database, rootId }
}

describe('R15 database validation and schema cache identity boundaries', () => {
  it('requires a project root and wraps an unopenable graph as unavailable with a cause', async () => {
    expect(() => queryTarget({})).toThrow(expect.objectContaining({ code: 'CODEGRAPH_ROOT_REQUIRED' }))
    const fixture = await createFixture()
    const missing = join(fixture.database, 'not-a-directory', 'codegraph.db')
    expect(() => openUnifiedGraph(fixture.scope, missing)).toThrow(expect.objectContaining({
      code: 'CODEGRAPH_UNAVAILABLE', message: expect.stringContaining('cannot open the code graph'),
    }))
  })

  it('rejects malformed workspace metadata and a graph with no roots', async () => {
    const fixture = await createFixture()
    const variants = [
      "UPDATE workspace_meta SET value = '4' WHERE key = 'schema_version'",
      "UPDATE workspace_meta SET value = 'other-format' WHERE key = 'format'",
      "INSERT INTO workspace_meta (key, value) VALUES ('legacy', '1')",
    ]
    for (const sql of variants) {
      const db = new DatabaseSync(fixture.database)
      db.exec(sql)
      db.close()
      expect(() => openUnifiedGraph(fixture.scope, fixture.database)).toThrow(expect.objectContaining({
        code: 'CODEGRAPH_MALFORMED_INDEX', message: expect.stringContaining('malformed workspace metadata'),
      }))
      const restore = new DatabaseSync(fixture.database)
      restore.exec("DELETE FROM workspace_meta WHERE key = 'legacy'")
      restore.exec("UPDATE workspace_meta SET value = '5' WHERE key = 'schema_version'")
      restore.exec("UPDATE workspace_meta SET value = 'codegraph-workspace-v1' WHERE key = 'format'")
      restore.close()
    }
    const empty = new DatabaseSync(fixture.database)
    empty.exec('DELETE FROM graph_roots')
    empty.close()
    expect(() => openUnifiedGraph(fixture.scope, fixture.database)).toThrow(expect.objectContaining({
      code: 'CODEGRAPH_MALFORMED_INDEX', message: expect.stringContaining('records no roots'),
    }))
  })

  it('reports a non-Error validation failure verbatim in the malformed-index detail', async () => {
    const fixture = await createFixture()
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementationOnce(() => { throw 'plain validation failure' })
    expect(() => openUnifiedGraph(fixture.scope, fixture.database)).toThrow(expect.objectContaining({
      code: 'CODEGRAPH_MALFORMED_INDEX', message: expect.stringContaining('plain validation failure'),
    }))
    spy.mockRestore()
    const reopened = openUnifiedGraph(fixture.scope, fixture.database)
    expect(reopened.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 })
    reopened.close()
  })

  it('validates a fresh open whose identity changes before and after the open, without caching it', async () => {
    const fixture = await createFixture()
    const target = queryTarget({ scope: fixture.scope })
    const pool = new GraphPool(2)
    pools.push(pool)
    fsControl.alternate = true
    const first = pool.acquireLeaseTarget(target)
    expect(first.db.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 })
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 1 })
    const second = pool.acquireLeaseTarget(target)
    expect(second.db).not.toBe(first.db)
    expect(second.db.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 })
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 2 })
    first.release()
    second.release()
    pool.close()
  })

  it('revalidates a cached-generation open when identity changes across that open', async () => {
    const fixture = await createFixture()
    const target = queryTarget({ scope: fixture.scope })
    const pool = new GraphPool(2)
    pools.push(pool)
    const seed = pool.acquireLeaseTarget(target)
    expect(seed.db.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 })
    seed.release()
    await pool.drainGraph(target.gateKey)
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 1 })
    fsControl.alternate = true
    fsControl.calls = 0
    const raced = pool.acquireLeaseTarget(target)
    expect(raced.db.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 })
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 2 })
    raced.release()
    pool.close()
  })
})
