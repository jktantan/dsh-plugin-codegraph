/**
 * R15 connection lifecycle: pooled handles are returned and reused, reopened on identity change,
 * drained before a writer replaces the file (the Windows-safe protocol), schema validation is
 * cached by file identity without trusting a different/corrupt generation, and legacy v4 TEMP
 * projections stay isolated when several databases share one pool.
 */
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph, { normalizeRootPath, rootGate, rootId as workspaceRootId, workspaceGraphId } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph, type WorkspaceWriteInput } from '../../tree-sitter/src/schema-v5.ts'
import * as CodegraphSqlite from '../src/index.ts'
import { GraphPool, queryTarget, workspaceDatabasePath } from '../src/database.ts'
import type { QueryTarget } from '../src/database.ts'
import { legacyScopeForRoot } from '../src/legacy-v4.ts'
import { runStoreQuery } from '../src/run.ts'
import { seedProject } from './fixture.ts'

/** Stat overrides pin on-disk identity transitions deterministically on every platform. */
const fsControl = vi.hoisted(() => ({
  inoFlip: false,
  mtimeDeltaMs: 0,
  sizeDelta: 0,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs')
  const statSync = ((
    path: Parameters<typeof actual.statSync>[0],
    options?: Parameters<typeof actual.statSync>[1],
  ) => {
    const stats = actual.statSync(path, options as never)
    if (!String(path).endsWith('codegraph.db')) return stats
    if (!fsControl.inoFlip && fsControl.mtimeDeltaMs === 0 && fsControl.sizeDelta === 0) return stats
    return {
      ...stats,
      ino: fsControl.inoFlip ? (stats.ino === 0 ? 1 : 0) : stats.ino,
      mtimeMs: stats.mtimeMs + fsControl.mtimeDeltaMs,
      size: stats.size + fsControl.sizeDelta,
    }
  }) as typeof actual.statSync
  return { ...actual, statSync }
})

const dirs: string[] = []
const pools: GraphPool[] = []
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  fsControl.inoFlip = false
  fsControl.mtimeDeltaMs = 0
  fsControl.sizeDelta = 0
  for (const pool of pools.splice(0)) pool.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Fixture {
  readonly base: string
  readonly storeDir: string
  readonly roots: [string, string]
  readonly rootIds: [string, string]
  readonly scope: CodegraphScope
  readonly database: string
}

function functionNode(rootId: string | null, baseId: string, name: string, filePath: string, line: number) {
  return {
    id: rootId === null ? baseId : `${rootId}:${baseId}`,
    rootId,
    kind: 'function',
    name,
    qualifiedName: `${filePath}::${name}`,
    filePath,
    language: 'typescript',
    startLine: line,
    endLine: line + 1,
    startColumn: 0,
    endColumn: 1,
    isExported: true,
    isAsync: false,
    isStatic: false,
    isAbstract: false,
    visibility: null,
    signature: null,
    docstring: null,
    typeParameters: [],
    decorators: [],
    updatedAt: 1,
    isTest: false,
  }
}

function buildInput(fixture: Pick<Fixture, 'scope' | 'rootIds'>, nameA: string, nameB: string): WorkspaceWriteInput {
  const [a, b] = fixture.rootIds
  return {
    graphId: fixture.scope.graphId,
    roots: [
      { rootId: a, path: fixture.scope.roots[0]!, label: 'a', position: 0, available: true },
      { rootId: b, path: fixture.scope.roots[1]!, label: 'b', position: 1, available: true },
    ],
    files: [
      { rootId: a, path: 'src/index.ts', contentHash: 'ha', language: 'typescript', size: 10, modifiedAt: 4_000_000_000_000 },
      { rootId: b, path: 'src/index.ts', contentHash: 'hb', language: 'typescript', size: 10, modifiedAt: 4_000_000_000_000 },
    ],
    nodes: [
      functionNode(a, 'src/index.ts:1:0', nameA, 'src/index.ts', 1),
      functionNode(b, 'src/index.ts:1:0', nameB, 'src/index.ts', 1),
    ],
    edges: [],
    unresolved: [],
    filesMinified: [],
    indexedAt: 100,
  }
}

async function createFixture(): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), 'cg-connection-lifecycle-'))
  dirs.push(base)
  const rootA = join(base, 'a')
  const rootB = join(base, 'b')
  for (const root of [rootA, rootB]) {
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export function parse() {}\n')
  }
  const normalizedA = normalizeRootPath(rootA)
  const normalizedB = normalizeRootPath(rootB)
  const rootIds: [string, string] = [workspaceRootId(normalizedA), workspaceRootId(normalizedB)]
  const storeDir = join(base, 'store')
  const scope: CodegraphScope = { roots: [normalizedA, normalizedB], graphId: workspaceGraphId(rootIds), storeDir }
  const database = workspaceDatabasePath(scope)
  const partial: Pick<Fixture, 'scope' | 'rootIds'> = { scope, rootIds }
  await writeWorkspaceGraph(database, buildInput(partial, 'parse', 'parse'))
  return { base, storeDir, roots: [normalizedA, normalizedB], rootIds, scope, database }
}

let staged = 0
/** Build a new database file for the same scope at a future mtime so identity cannot collide. */
async function stageReplacement(fixture: Fixture, nameA: string, nameB: string, offsetMs: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cg-connection-next-'))
  dirs.push(dir)
  const path = join(dir, 'codegraph.db')
  await writeWorkspaceGraph(path, buildInput(fixture, nameA, nameB))
  // Distinct from every earlier generation even on filesystems with coarse timestamp resolution.
  staged += 1
  const stamp = new Date(Date.now() + offsetMs + staged * 1000)
  await utimes(path, stamp, stamp)
  return path
}

const CONFIG = { maxTraversalNodes: 1000, maxStalenessChecks: 100 }

class RecordingPool extends GraphPool {
  readonly handed: DatabaseSync[] = []
  override acquireTarget(target: QueryTarget): DatabaseSync {
    const db = super.acquireTarget(target)
    this.handed.push(db)
    return db
  }
}

function recordingPool(capacity = 4): RecordingPool {
  const pool = new RecordingPool(capacity)
  pools.push(pool)
  return pool
}

function searchRequest(fixture: Fixture, query = 'parse') {
  return { operation: 'search' as const, scope: fixture.scope, query, limit: 10 }
}

describe('R15 SQLite connection lifecycle', () => {
  it('returns a leased connection to the pool and reuses the same handle with cached validation', async () => {
    const fixture = await createFixture()
    const pool = recordingPool()
    const first = await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    const second = await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    expect(first.nodes).toHaveLength(2)
    expect(second.nodes).toHaveLength(2)
    expect(pool.handed).toHaveLength(2)
    expect(pool.handed[1]).toBe(pool.handed[0])
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 1 })
    // The handle stayed open between queries: a closed connection would reject prepare().
    expect(() => pool.handed[0]!.prepare('SELECT 1 AS n').get()).not.toThrow()
    expect(pool.openGraphKeys()).toEqual([fixture.scope.graphId])

    // Reopening the same unchanged file skips format validation through the identity cache.
    await pool.drainGraph(fixture.scope.graphId)
    const reopened = await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    expect(reopened.nodes).toHaveLength(2)
    expect(pool.handed[2] === pool.handed[1]).toBe(false)
    expect(pool.schemaValidationStats).toEqual({ hits: 1, misses: 1 })
  })

  it('reopens on mtime or size change and revalidates only the new file generation', async () => {
    const fixture = await createFixture()
    const pool = recordingPool()
    await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    const original = pool.handed[0]!

    fsControl.mtimeDeltaMs = 5_000
    await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    const afterMtime = pool.handed[1]!
    expect(afterMtime === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 2 })

    fsControl.sizeDelta = 64
    const afterSize = await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    expect(afterSize.nodes).toHaveLength(2)
    expect(pool.handed[2] === afterMtime).toBe(false)
    expect(() => afterMtime.prepare('SELECT 1')).toThrow(/not open/)
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 3 })
  })

  it('automatically closes and reopens when the reported inode changes', async () => {
    const fixture = await createFixture()
    const pool = recordingPool()
    await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    const original = pool.handed[0]!

    fsControl.inoFlip = true
    const reopened = await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    expect(reopened.nodes).toHaveLength(2)
    expect(pool.handed[1] === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 2 })
  })

  it('drain waits for an active lease before closing, and forget retires without touching a live handle', async () => {
    const fixture = await createFixture()
    const pool = recordingPool()
    const target = queryTarget({ scope: fixture.scope })
    const lease = pool.acquireLeaseTarget(target)
    const db = lease.db
    let drained = false
    const drain = pool.drainGraph(target.gateKey).then(() => { drained = true })
    await Promise.resolve()
    expect(drained).toBe(false)
    expect(() => db.prepare('SELECT 1 AS n').get()).not.toThrow()

    lease.release()
    lease.release() // idempotent: a second release must not underflow the lease count
    await drain
    expect(drained).toBe(true)
    expect(() => db.prepare('SELECT 1')).toThrow(/not open/)
    expect(pool.openGraphKeys()).toEqual([])

    const next = pool.acquireLeaseTarget(target)
    expect(next.db === db).toBe(false)
    expect(next.db.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 })
    pool.forget(fixture.scope)
    expect(() => next.db.prepare('SELECT 1 AS n').get()).not.toThrow()
    next.release()
    expect(() => next.db.prepare('SELECT 1')).toThrow(/not open/)
  })

  it('drains idle pooled handles through the rootGate write barrier before atomic replacement', async () => {
    const fixture = await createFixture()
    context = new Context()
    await context.plugin(Codegraph, { workspaceStoreDir: fixture.storeDir })
    await context.plugin(CodegraphSqlite)
    const before = await context.codegraph.query(searchRequest(fixture))
    expect(before.nodes).toHaveLength(2)
    const replacement = await stageReplacement(fixture, 'replacement', 'replacement', 60_000)

    const written = await rootGate.write(fixture.scope.graphId, async () => {
      // On Windows this rename succeeds only after the barrier closed the pooled read handle.
      await rename(fixture.database, `${fixture.database}.previous`)
      await rename(replacement, fixture.database)
      return 'replaced'
    })
    expect(written).toBe('replaced')
    const after = await context.codegraph.query(searchRequest(fixture, 'replacement'))
    expect(after.nodes.map(node => node.name)).toEqual(['replacement', 'replacement'])
    const stale = await context.codegraph.query(searchRequest(fixture))
    expect(stale.nodes).toHaveLength(0)
    expect(rootGate.snapshot(fixture.scope.graphId)).toMatchObject({ writer: false, readers: 0, queuedReaders: 0, queuedWriters: 0 })
  })

  it('revalidates after cache hits and rejects wrong-version, foreign and corrupt generations', async () => {
    const fixture = await createFixture()
    const pool = recordingPool()
    const target = queryTarget({ scope: fixture.scope })
    const request = searchRequest(fixture)
    await runStoreQuery(pool, CONFIG, request)
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 1 })

    await pool.drainGraph(target.gateKey)
    const raw = new DatabaseSync(fixture.database)
    try { raw.exec('PRAGMA user_version = 4') } finally { raw.close() }
    const versionStamp = new Date(Date.now() + 60_000)
    await utimes(fixture.database, versionStamp, versionStamp)
    await expect(runStoreQuery(pool, CONFIG, request)).rejects.toMatchObject({ code: 'CODEGRAPH_UNSUPPORTED_FORMAT' })
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 2 })

    const restored = await stageReplacement(fixture, 'parse', 'parse', 120_000)
    await rename(restored, fixture.database)
    const ok = await runStoreQuery(pool, CONFIG, request)
    expect(ok.nodes).toHaveLength(2)
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 3 })
    await pool.drainGraph(target.gateKey)
    const cached = await runStoreQuery(pool, CONFIG, request)
    expect(cached.nodes).toHaveLength(2)
    expect(pool.schemaValidationStats).toEqual({ hits: 1, misses: 3 })

    await pool.drainGraph(target.gateKey)
    const foreign = await createFixture()
    const foreignStamp = new Date(Date.now() + 180_000)
    await utimes(foreign.database, foreignStamp, foreignStamp)
    await rename(foreign.database, fixture.database)
    await expect(runStoreQuery(pool, CONFIG, request)).rejects.toMatchObject({
      code: 'CODEGRAPH_MALFORMED_INDEX',
      message: expect.stringContaining('different graph'),
    })
    expect(pool.schemaValidationStats).toEqual({ hits: 1, misses: 4 })

    await writeFile(fixture.database, 'this file is not a sqlite database')
    const corruptStamp = new Date(Date.now() + 240_000)
    await utimes(fixture.database, corruptStamp, corruptStamp)
    await expect(runStoreQuery(pool, CONFIG, request)).rejects.toMatchObject({
      code: 'CODEGRAPH_MALFORMED_INDEX',
      message: expect.stringContaining('malformed'),
    })
    expect(pool.schemaValidationStats).toEqual({ hits: 1, misses: 5 })

    // A rejected generation is never cached: replacing the file with a valid graph succeeds.
    const finalPath = await stageReplacement(fixture, 'parse', 'parse', 300_000)
    await rename(finalPath, fixture.database)
    const final = await runStoreQuery(pool, CONFIG, request)
    expect(final.nodes).toHaveLength(2)
    expect(pool.schemaValidationStats).toEqual({ hits: 1, misses: 6 })
    await pool.drainGraph(target.gateKey)
    const finalCached = await runStoreQuery(pool, CONFIG, request)
    expect(finalCached.nodes).toHaveLength(2)
    expect(pool.schemaValidationStats).toEqual({ hits: 2, misses: 6 })
  })

  it('retires the cached connection when the requested scope changes, then reopens cleanly for the original graph', async () => {
    const fixture = await createFixture()
    const pool = recordingPool()
    await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    const original = pool.handed[0]!
    const wrongScope: CodegraphScope = { ...fixture.scope, roots: [fixture.roots[0]] }
    await expect(runStoreQuery(pool, CONFIG, { operation: 'search', scope: wrongScope, query: 'parse', limit: 10 }))
      .rejects.toMatchObject({ code: 'CODEGRAPH_MALFORMED_INDEX', message: expect.stringContaining('root set') })
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(pool.schemaValidationStats).toEqual({ hits: 0, misses: 2 })

    const correct = await runStoreQuery(pool, CONFIG, searchRequest(fixture))
    expect(correct.nodes).toHaveLength(2)
    expect(correct.nodes.map(node => node.rootLabel).sort()).toEqual(['a', 'b'])
    expect(pool.schemaValidationStats).toEqual({ hits: 1, misses: 2 })
  })

  it('keeps each legacy v4 TEMP projection isolated across reused pooled connections', async () => {
    const rootA = await seedProject({ nodes: [{ id: 'a1', kind: 'function', name: 'legacyAlpha', filePath: 'src/a.ts' }] })
    const rootB = await seedProject({ nodes: [{ id: 'b1', kind: 'function', name: 'legacyBeta', filePath: 'src/b.ts' }] })
    dirs.push(rootA, rootB)
    const scopeA = legacyScopeForRoot(rootA)
    const scopeB = legacyScopeForRoot(rootB)
    const pool = recordingPool(2)

    const first = await runStoreQuery(pool, CONFIG, { operation: 'search', scope: scopeA, query: 'legacyAlpha', limit: 10 })
    expect(first.nodes.map(node => node.name)).toEqual(['legacyAlpha'])
    const dbA = pool.handed[0]!
    const second = await runStoreQuery(pool, CONFIG, { operation: 'search', scope: scopeB, query: 'legacyBeta', limit: 10 })
    expect(second.nodes.map(node => node.name)).toEqual(['legacyBeta'])
    const dbB = pool.handed[1]!
    expect(dbB === dbA).toBe(false)

    const heldA = pool.acquireLease(scopeA)
    expect(heldA.db).toBe(dbA)
    expect(heldA.db.prepare("SELECT value FROM temp.workspace_meta WHERE key = 'graph_id'").get()).toEqual({ value: scopeA.graphId })
    expect(heldA.db.prepare("SELECT count(*) AS c FROM main.sqlite_master WHERE name = 'workspace_meta'").get()).toEqual({ c: 0 })
    const stale = runStoreQuery(pool, CONFIG, { operation: 'search', scope: scopeA, query: 'legacyBeta', limit: 10 })
    heldA.release()
    expect((await stale).nodes).toHaveLength(0)

    const heldB = pool.acquireLease(scopeB)
    expect(heldB.db).toBe(dbB)
    expect(heldB.db.prepare("SELECT value FROM temp.workspace_meta WHERE key = 'graph_id'").get()).toEqual({ value: scopeB.graphId })
    heldB.release()

    const again = await runStoreQuery(pool, CONFIG, { operation: 'search', scope: scopeA, query: 'legacyAlpha', limit: 10 })
    expect(again.nodes.map(node => node.name)).toEqual(['legacyAlpha'])
    expect(pool.handed[2]).toBe(dbA)
  })

  it('returns the lease when workspaceFor rejects while building request context', async () => {
    const fixture = await createFixture()
    const raw = new DatabaseSync(fixture.database)
    try { raw.exec("UPDATE graph_roots SET label = X'00' WHERE position = 0") } finally { raw.close() }
    const pool = recordingPool()
    await expect(runStoreQuery(pool, CONFIG, searchRequest(fixture)))
      .rejects.toMatchObject({ code: 'CODEGRAPH_MALFORMED_INDEX', message: expect.stringContaining('malformed root row') })
    const db = pool.handed[0]!
    expect(pool.openGraphKeys()).toEqual([fixture.scope.graphId])
    // If the failing request had leaked its lease, forget would retire without closing this handle.
    pool.forget(fixture.scope)
    expect(() => db.prepare('SELECT 1')).toThrow(/not open/)
  })
})
