// statSync can fail while the file still exists (for example an ACL/attribute read denial).
// The provider's string-target probe must fall through to access() and still claim the target.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../src/index.ts'
import { databasePath } from '../src/database.ts'

const marker = vi.hoisted(() => ({ path: '' }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs')
  return {
    ...actual,
    statSync: ((path: unknown, ...rest: unknown[]) => {
      if (typeof path === 'string' && marker.path !== '' && path === marker.path) {
        throw Object.assign(new Error('simulated stat denial'), { code: 'EACCES' })
      }
      return (actual.statSync as (p: unknown, ...r: unknown[]) => unknown)(path, ...rest)
    }) as typeof actual.statSync,
  }
})

const dirs: string[] = []
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  marker.path = ''
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('provider probe after transient stat failure', () => {
  it('claims a string target when stat fails but access finds the database', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cg-stat-race-'))
    dirs.push(root)
    const dbPath = databasePath(root)
    await mkdir(join(root, '.codegraph'), { recursive: true })
    await writeFile(dbPath, '')
    marker.path = dbPath
    const captured: unknown[] = []
    context = new Context()
    await context.plugin(Codegraph)
    const codegraph = context.codegraph
    const original = codegraph.registerStore.bind(codegraph)
    codegraph.registerStore = ((provider: unknown) => {
      captured.push(provider)
      return (original as (p: unknown) => () => void)(provider)
    }) as typeof codegraph.registerStore
    await context.plugin(CodegraphSqlite)
    const provider = captured[0] as { indexes(target: string): Promise<boolean> }
    expect(await provider.indexes(root)).toBe(true)
  })
})