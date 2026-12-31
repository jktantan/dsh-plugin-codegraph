// Coverage for OS failures that are hard to provoke on every platform without a seam:
// a directory disappearing between discovery and the auxiliary scan, and an abort
// observed inside a candidate read failure. Only node:fs/promises readdir/readFile are
// wrapped; real files and the rest of the walk run normally.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { walkAndExtract } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const control = vi.hoisted(() => ({
  failSecondAuxReaddir: false,
  readdirCalls: new Map<string, number>(),
  abortController: null as AbortController | null,
  readError: null as Error | null,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs/promises')
  return {
    ...actual,
    async readdir(...args: Parameters<typeof actual.readdir>) {
      const key = String(args[0])
      const count = (control.readdirCalls.get(key) ?? 0) + 1
      control.readdirCalls.set(key, count)
      if (control.failSecondAuxReaddir && key.replaceAll('\\', '/').endsWith('/aux') && count === 2) {
        throw Object.assign(new Error('auxiliary directory became unavailable'), { code: 'EACCES' })
      }
      return actual.readdir(...args)
    },
    async readFile(...args: Parameters<typeof actual.readFile>) {
      if (control.abortController !== null && control.readError !== null && String(args[0]).replaceAll('\\', '/').endsWith('/a.ts')) {
        control.abortController.abort()
        throw control.readError
      }
      return actual.readFile(...args)
    },
  }
})

const fs = {} as ParseCacheFileSystem
const BASE = {
  exclude: ['node_modules', '.git'],
  respectGitignore: false,
  skipMinified: false,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat' as const,
}

afterEach(() => {
  control.failSecondAuxReaddir = false
  control.readdirCalls.clear()
  control.abortController = null
  control.readError = null
})

describe('walkAndExtract transient filesystem failures', () => {
  it('omits an auxiliary directory that becomes unreadable after discovery without failing the walk', async () => {
    const root = await writeProject({
      'src/Main.java': 'class Main {}',
      'aux/Hidden.java': 'class Hidden {}',
    })
    control.failSecondAuxReaddir = true
    const result = await walkAndExtract(root, BASE, fs)
    expect(result.auxiliarySources.map(source => source.path)).toEqual(['src/Main.java'])
  })

  it('propagates a read error when the caller aborted while it was in flight', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const controller = new AbortController()
    control.abortController = controller
    control.readError = new Error('aborted candidate read')
    await expect(walkAndExtract(root, BASE, fs, controller.signal)).rejects.toThrow('aborted candidate read')
    expect(controller.signal.aborted).toBe(true)
  })
})
