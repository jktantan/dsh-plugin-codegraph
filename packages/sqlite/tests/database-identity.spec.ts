// The identity checks in GraphPool model POSIX unlink semantics, which Windows cannot exercise
// with real file replacement while a handle is open. Drive statSync directly instead so both
// branches — a transiently unstatable path and a genuinely different inode — are pinned on
// every platform without depending on the host filesystem's replace behaviour.
import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GraphPool } from '../src/database.ts'
import { seedProject } from './fixture.ts'

const fsControl = vi.hoisted(() => ({
  mode: 'real' as 'real' | 'throw' | 'missing' | 'other',
  ino: undefined as number | undefined,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs')
  const statSync = ((
    path: Parameters<typeof actual.statSync>[0],
    options?: Parameters<typeof actual.statSync>[1],
  ) => {
    if (fsControl.mode === 'throw') throw new Error('the graph is mid-replace')
    if (fsControl.mode === 'missing') {
      throw Object.assign(new Error('the graph path is between unlink and rename'), { code: 'ENOENT' })
    }
    const stats = actual.statSync(path, options as never)
    if (String(path).endsWith('codegraph.db')) {
      const ino = fsControl.ino ?? stats.ino
      if (fsControl.mode === 'other') {
        // Windows file ids routinely exceed Number.MAX_SAFE_INTEGER, where `ino + 1` rounds
        // back to `ino` (2**53 + 1 === 2**53). Return a safe integer provably distinct from
        // the current one instead of perturbing an arbitrary-sized real inode.
        return { ...stats, ino: ino === 0 ? 1 : 0 }
      }
      return { ...stats, ino }
    }
    return stats
  }) as typeof actual.statSync
  return { ...actual, statSync }
})

const roots: string[] = []
const pools: GraphPool[] = []

afterEach(async () => {
  fsControl.mode = 'real'
  fsControl.ino = undefined
  for (const pool of pools.splice(0)) pool.close()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function project(): Promise<string> {
  const root = await seedProject({})
  roots.push(root)
  return root
}

describe('GraphPool identity checks (stat-controlled)', () => {
  it('keeps serving the cached connection when the graph path is transiently unstatable', async () => {
    const root = await project()
    const pool = new GraphPool(4)
    pools.push(pool)
    const original = pool.acquire(root)

    fsControl.mode = 'throw'
    expect(pool.acquire(root) === original).toBe(true)
    expect(() => original.prepare('SELECT 1')).not.toThrow()
  })

  it('keeps serving the cached legacy connection while its path reports ENOENT', async () => {
    const root = await project()
    const pool = new GraphPool(4)
    pools.push(pool)
    const original = pool.acquire(root)

    fsControl.mode = 'missing'
    expect(pool.acquire(root) === original).toBe(true)
    expect(() => original.prepare('SELECT 1')).not.toThrow()
  })

  it('closes the cached connection and reopens once the on-disk identity changes', async () => {
    const root = await project()
    const pool = new GraphPool(4)
    pools.push(pool)
    const original = pool.acquire(root)

    fsControl.mode = 'other'
    const reopened = pool.acquire(root)
    expect(reopened === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
    expect(reopened.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 })
  })

  it('treats an inode above Number.MAX_SAFE_INTEGER as a different file without losing precision', async () => {
    const root = await project()
    const pool = new GraphPool(4)
    pools.push(pool)
    // NTFS file ids routinely exceed 2**53; at that magnitude `ino + 1` rounds back to `ino`.
    fsControl.ino = 2 ** 63
    const original = pool.acquire(root)

    fsControl.mode = 'other'
    const reopened = pool.acquire(root)
    expect(reopened === original).toBe(false)
    expect(() => original.prepare('SELECT 1')).toThrow(/not open/)
  })
})
