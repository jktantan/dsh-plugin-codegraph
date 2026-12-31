import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeRootPath, rootId as workspaceRootId, workspaceGraphId } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph } from '../../tree-sitter/src/schema-v5.ts'
import { GraphPool, databasePath, workspaceDatabasePath } from '../src/database.ts'
import { writeGraphAt } from './fixture.ts'

type Mode = 'real' | 'unified-reopen' | 'legacy-reopen'
const fsControl = vi.hoisted(() => ({
  mode: 'real' as Mode,
  unifiedPath: '',
  legacyPath: '',
  unifiedCalls: 0,
  legacyCalls: 0,
  legacyIno: undefined as number | undefined,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs')
  const statSync = ((
    path: Parameters<typeof actual.statSync>[0],
    options?: Parameters<typeof actual.statSync>[1],
  ) => {
    const key = String(path)
    if (fsControl.mode === 'unified-reopen' && key === fsControl.unifiedPath) {
      fsControl.unifiedCalls += 1
      if (fsControl.unifiedCalls === 1) {
        throw Object.assign(new Error('missing during queryTarget'), { code: 'ENOENT' })
      }
      const stats = actual.statSync(path, options as never)
      if (fsControl.unifiedCalls >= 3) {
        const ino = fsControl.legacyIno ?? stats.ino
        return { ...stats, ino: ino === 0 ? 1 : 0 }
      }
      return stats
    }
    if (fsControl.mode === 'legacy-reopen') {
      if (key === fsControl.legacyPath) {
        fsControl.legacyCalls += 1
        const stats = actual.statSync(path, options as never)
        if (fsControl.legacyCalls === 2) {
          const ino = fsControl.legacyIno ?? stats.ino
          return { ...stats, ino: ino === 0 ? 1 : 0 }
        }
        return stats
      }
      if (key === fsControl.unifiedPath) {
        fsControl.unifiedCalls += 1
        if (fsControl.unifiedCalls === 2) {
          throw Object.assign(new Error('legacy path transiently absent'), { code: 'ENOENT' })
        }
        return actual.statSync(path, options as never)
      }
    }
    return actual.statSync(path, options as never)
  }) as typeof actual.statSync
  return { ...actual, statSync }
})

const dirs: string[] = []
const pools: GraphPool[] = []
afterEach(() => {
  fsControl.mode = 'real'
  fsControl.unifiedPath = ''
  fsControl.legacyPath = ''
  fsControl.unifiedCalls = 0
  fsControl.legacyCalls = 0
  fsControl.legacyIno = undefined
  for (const pool of pools.splice(0)) pool.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function fixture(withUnified: boolean) {
  const base = mkdtempSync(join(tmpdir(), 'cg-pool-race-'))
  dirs.push(base)
  const root = join(base, 'root')
  mkdirSync(root, { recursive: true })
  await writeGraphAt(root, {})
  const normalized = normalizeRootPath(root)
  const rootId = workspaceRootId(normalized)
  const graphId = workspaceGraphId([rootId])
  const storeDir = join(base, 'store')
  const scope: CodegraphScope = { roots: [normalized], graphId, storeDir }
  const unifiedPath = workspaceDatabasePath(scope)
  if (withUnified) {
    await writeWorkspaceGraph(unifiedPath, {
      graphId,
      roots: [{ rootId, path: normalized, label: 'root', position: 0, available: true }],
      files: [], nodes: [], edges: [], unresolved: [], filesMinified: [], indexedAt: 100,
    })
  }
  const legacyPath = databasePath(normalized)
  return { scope, unifiedPath, legacyPath, rootId, graphId, normalized, writeUnified: () => writeWorkspaceGraph(unifiedPath, {
    graphId,
    roots: [{ rootId, path: normalized, label: 'root', position: 0, available: true }],
    files: [], nodes: [], edges: [], unresolved: [], filesMinified: [], indexedAt: 100,
  }) }
}

describe('GraphPool cache race branches (stat-controlled)', () => {
  it('reopens a cached unified connection when queryTarget transiently misses it', async () => {
    const { scope, unifiedPath, legacyPath, rootId } = await fixture(true)
    const pool = new GraphPool(4)
    pools.push(pool)
    const original = pool.acquire(scope)
    expect(original.prepare('SELECT root_id FROM graph_roots').all()).toEqual([{ root_id: rootId }])

    fsControl.mode = 'unified-reopen'
    fsControl.unifiedPath = unifiedPath
    fsControl.legacyPath = legacyPath
    const reopened = pool.acquire(scope)
    expect(reopened === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(reopened.prepare('SELECT root_id FROM graph_roots').all()).toEqual([{ root_id: rootId }])
  })

  it('reopens a cached legacy connection when a unified graph appears mid-check', async () => {
    const { scope, unifiedPath, legacyPath, writeUnified } = await fixture(false)
    const pool = new GraphPool(4)
    pools.push(pool)
    const original = pool.acquire(scope)
    expect(original.prepare(
      "SELECT value FROM temp.workspace_meta WHERE key = 'graph_id'",
    ).get()).toEqual({ value: scope.graphId })

    await writeUnified()
    fsControl.mode = 'legacy-reopen'
    fsControl.unifiedPath = unifiedPath
    fsControl.legacyPath = legacyPath
    const reopened = pool.acquire(scope)
    expect(reopened === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(reopened.prepare(
      "SELECT value FROM temp.workspace_meta WHERE key = 'graph_id'",
    ).get()).toEqual({ value: scope.graphId })
  })
})
