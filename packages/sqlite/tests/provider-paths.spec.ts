import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../src/index.ts'
import { databasePath } from '../src/database.ts'

const dirs: string[] = []
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface ProviderProbe {
  indexes(target: string): Promise<boolean>
  query(request: unknown, signal?: AbortSignal, context?: { deadline?: number }): Promise<unknown>
}

async function loadProvider(): Promise<ProviderProbe> {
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
  return captured[0] as ProviderProbe
}

describe('sqlite provider target probes and query control', () => {
  it('claims an existing legacy string target and declines one with no reachable database', async () => {
    const withLegacy = await mkdtemp(join(tmpdir(), 'cg-provider-existing-'))
    const absent = await mkdtemp(join(tmpdir(), 'cg-provider-absent-'))
    dirs.push(withLegacy, absent)
    await mkdir(join(withLegacy, '.codegraph'), { recursive: true })
    await writeFile(databasePath(withLegacy), '')
    const provider = await loadProvider()
    expect(await provider.indexes(withLegacy)).toBe(true)
    expect(await provider.indexes(absent)).toBe(false)
  })

  it('forwards a query deadline into the root gate and rejects an expired wait before opening SQLite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cg-provider-deadline-'))
    dirs.push(root)
    const provider = await loadProvider()
    await expect(provider.query({ operation: 'status', projectRoot: root }, undefined, { deadline: Date.now() - 1 }))
      .rejects.toMatchObject({ name: 'TimeoutError', code: 'CODEGRAPH_TIMEOUT' })
  })
})
