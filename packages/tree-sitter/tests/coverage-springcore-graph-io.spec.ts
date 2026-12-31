import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Promise<void>),
  realRename: null as null | ((from: string, to: string) => Promise<void>),
  failClose: false,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs/promises')
  control.realRename = actual.rename
  return {
    ...actual,
    rename: (from: string, to: string) => control.rename ? control.rename(from, to) : actual.rename(from, to),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      if (!control.failClose) return handle
      control.failClose = false
      return {
        writeFile: (data: string) => handle.writeFile(data),
        close: async () => {
          await handle.close()
          throw Object.assign(new Error('already closed'), { code: 'EBADF' })
        },
      }
    },
  }
})

import { ensureGraphDirectory, removeGraphFiles, renameWithRetry, withGraphLock, writeJsonAtomically } from '../src/graph-io.ts'

const dirs: string[] = []
afterEach(async () => {
  control.rename = null
  control.failClose = false
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sg-graph-io-'))
  dirs.push(dir)
  return dir
}

describe('graph-io coverage', () => {
  it('creates nested graph directories and removes database, WAL and SHM files idempotently', async () => {
    const root = await tempDir()
    const database = join(root, 'nested', 'graph', 'codegraph.db')
    await ensureGraphDirectory(database)
    expect((await stat(join(root, 'nested', 'graph'))).isDirectory()).toBe(true)
    await writeFile(database, 'db')
    await writeFile(database + '-wal', 'wal')
    await writeFile(database + '-shm', 'shm')
    await removeGraphFiles(database)
    expect(await readdir(join(root, 'nested', 'graph'))).toEqual([])
    await removeGraphFiles(database)
  })

  it('replaces a JSON document atomically without leaving staging files', async () => {
    const root = await tempDir()
    const target = join(root, 'status.json')
    await writeFile(target, JSON.stringify({ old: true }))
    await writeJsonAtomically(target, { fresh: 1 })
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ fresh: 1 })
    expect(await readdir(root)).toEqual(['status.json'])
  })

  it('rejects a non-retryable rename error immediately and retries transient errors', async () => {
    const root = await tempDir()
    const missing = join(root, 'missing.txt')
    await expect(renameWithRetry(missing, join(root, 'out.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

    await writeFile(join(root, 'src.txt'), 'payload')
    let calls = 0
    control.rename = async (from, to) => {
      calls++
      if (calls === 1) throw Object.assign(new Error('denied'), { code: 'EPERM' })
      if (calls === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      await control.realRename!(from, to)
    }
    await renameWithRetry(join(root, 'src.txt'), join(root, 'dst.txt'))
    expect(calls).toBe(3)
    expect(await readFile(join(root, 'dst.txt'), 'utf8')).toBe('payload')

    let noCodeCalls = 0
    control.rename = async () => {
      noCodeCalls++
      throw new Error('plain failure')
    }
    await expect(renameWithRetry(join(root, 'src.txt'), join(root, 'x.txt'))).rejects.toThrow('plain failure')
    expect(noCodeCalls).toBe(1)
  })

  it('stops retrying after four transient failures and surfaces the last error', async () => {
    const root = await tempDir()
    await writeFile(join(root, 'src.txt'), 'payload')
    let calls = 0
    control.rename = async () => {
      calls++
      throw Object.assign(new Error('still busy'), { code: 'EACCES' })
    }
    await expect(renameWithRetry(join(root, 'src.txt'), join(root, 'dst.txt'))).rejects.toMatchObject({ code: 'EACCES' })
    expect(calls).toBe(4)
  })

  it('reclaims stale locks whose pid is invalid, dead, or belongs to another user', async () => {
    const root = await tempDir()
    const lock = join(root, '.graph.lock')

    await writeFile(lock, 'not-a-pid')
    let ran = 0
    await withGraphLock(root, async () => { ran++ })
    expect(ran).toBe(1)
    expect(await readdir(root)).toEqual([])

    await writeFile(lock, '2147483647')
    await withGraphLock(root, async () => { ran++ })
    expect(ran).toBe(2)

    await writeFile(lock, String(process.pid))
    const actualKill = process.kill.bind(process)
    let killCalls = 0
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      killCalls++
      if (killCalls === 1) throw Object.assign(new Error('not ours'), { code: 'EPERM' })
      return actualKill(pid, signal as never)
    })
    const timer = setTimeout(() => { void rm(lock, { force: true }) }, 60)
    try {
      await withGraphLock(root, async () => { ran++ })
    } finally {
      clearTimeout(timer)
      spy.mockRestore()
    }
    expect(ran).toBe(3)
    expect(killCalls).toBeGreaterThanOrEqual(1)
  })

  it('waits for a live lock holder and then runs once the lock is released', async () => {
    const root = await tempDir()
    const lock = join(root, '.graph.lock')
    await writeFile(lock, String(process.pid))
    const timer = setTimeout(() => { void rm(lock, { force: true }) }, 60)
    try {
      let ran = false
      await withGraphLock(root, async () => { ran = true })
      expect(ran).toBe(true)
    } finally {
      clearTimeout(timer)
    }
    expect(await readdir(root)).toEqual([])
  })

  it('closes the handle even when close fails and swallows lock cleanup failures', async () => {
    const root = await tempDir()
    const lock = join(root, '.graph.lock')
    control.failClose = true
    let ran = false
    await withGraphLock(root, async () => {
      ran = true
      await rm(lock, { force: true })
      await mkdir(lock)
    })
    expect(ran).toBe(true)
    await rm(lock, { recursive: true, force: true })
  })

  it('fails a non-EEXIST lock open, tolerates an unreadable lock path transiently and times out on a live holder', async () => {
    const root = await tempDir()
    await expect(withGraphLock(join(root, 'missing-dir'), async () => {})).rejects.toMatchObject({ code: 'ENOENT' })

    const directoryLock = join(root, '.graph.lock')
    await mkdir(directoryLock)
    const timer = setTimeout(() => { void rm(directoryLock, { recursive: true, force: true }) }, 40)
    let ran = false
    try {
      await withGraphLock(root, async () => { ran = true })
    } finally {
      clearTimeout(timer)
    }
    expect(ran).toBe(true)

    await writeFile(join(root, '.graph.lock'), String(process.pid))
    await expect(withGraphLock(root, async () => {})).rejects.toThrow('another index run holds')
  }, 15_000)
})
