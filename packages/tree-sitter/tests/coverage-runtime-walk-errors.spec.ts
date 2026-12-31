// Coverage for OS failures that are hard to provoke on every platform without a seam:
// an unreadable auxiliary directory during the single directory-enumeration pass, and
// an abort observed inside a candidate read failure. Directory readdir failures keep
// the original discover() semantics and propagate out of walkAndExtract. Only
// node:fs/promises readdir/readFile are wrapped; real files and the rest of the walk
// run normally.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { walkAndExtract } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const control = vi.hoisted(() => ({
  failAuxReaddir: false,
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
      if (control.failAuxReaddir && key.replaceAll('\\', '/').endsWith('/aux') && count === 1) {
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
  control.failAuxReaddir = false
  control.readdirCalls.clear()
  control.abortController = null
  control.readError = null
})

describe('walkAndExtract filesystem failures', () => {
  it('propagates EACCES when the first and only readdir of an auxiliary directory fails', async () => {
    const root = await writeProject({
      'src/Main.java': 'class Main {}',
      'aux/Hidden.java': 'class Hidden {}',
    })
    control.failAuxReaddir = true
    let failure: unknown
    try {
      await walkAndExtract(root, BASE, fs)
    } catch (cause) {
      failure = cause
    }
    expect(failure).toBeInstanceOf(Error)
    expect(failure).toMatchObject({ message: 'auxiliary directory became unavailable', code: 'EACCES' })
    const auxKey = [...control.readdirCalls.keys()].find(key => key.replaceAll('\\', '/').endsWith('/aux'))
    expect(auxKey).toBeDefined()
    expect(control.readdirCalls.get(auxKey!)).toBe(1)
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
