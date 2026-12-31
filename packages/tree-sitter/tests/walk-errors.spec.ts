// A read failure is normally an OS error this process cannot provoke on demand, and a rejected
// read with a non-Error value cannot be produced by node:fs at all. Replace only readFile so the
// rest of the walk (directory scan, stat, extraction policy) still runs against real files.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { walkAndExtract } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const fsControl = vi.hoisted(() => ({ readFile: null as null | (() => Promise<never>) }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs/promises')
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (fsControl.readFile !== null) return fsControl.readFile()
      return actual.readFile(...args)
    },
  }
})

const fs = {} as ParseCacheFileSystem
const BASE = {
  exclude: ['node_modules', '.git'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat' as const,
}

afterEach(() => {
  fsControl.readFile = null
})

describe('walkAndExtract preparation failures', () => {
  it('reports an Error thrown while reading as an unreadable issue with its message', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    fsControl.readFile = async () => { throw new Error('permission denied') }
    const result = await walkAndExtract(root, BASE, fs)
    expect(result.files).toEqual([])
    expect(result.filesSkipped).toBe(1)
    expect(result.issues).toEqual([{ path: 'a.ts', reason: 'unreadable', detail: 'permission denied', indexed: false }])
  })

  it('stringifies a non-Error thrown while reading into the unreadable issue detail', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    fsControl.readFile = async () => { throw 'plain failure' }
    const result = await walkAndExtract(root, BASE, fs)
    expect(result.files).toEqual([])
    expect(result.filesSkipped).toBe(1)
    expect(result.issues).toEqual([{ path: 'a.ts', reason: 'unreadable', detail: 'plain failure', indexed: false }])
  })
})
