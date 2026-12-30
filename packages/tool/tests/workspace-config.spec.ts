// Multi-root Spring configuration tool surface: schema v5 config facts are stamped per root,
// root filters narrow items without breaking same-root bindings, and rendering labels roots.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph, { rootId, workspaceGraphId } from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../../sqlite/src/index.ts'
import * as CodegraphTreeSitter from '../../tree-sitter/src/index.ts'
import * as ToolCodegraph from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const fn of cleanup.splice(0)) await fn()
})

async function removeDir(dir: string): Promise<void> {
  // A workspace query schedules a best-effort manifest touch; let that short write finish before
  // removing the temp store so Windows does not report a transient EBUSY on the graph directory.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { await rm(dir, { recursive: true, force: true }); return } catch (error) {
      if (attempt === 19) throw error
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}
async function tempDir(): Promise<string> { const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-ws-config-')); cleanup.push(() => removeDir(dir)); return dir }
async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text) }
}
function fakeSession(id: SessionId, cwd: string): Session {
  return { id, header: { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd }, inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], eventAt: () => undefined } as unknown as Session
}
const APP_YML = 'spring:\n  datasource:\n    url: jdbc:demo\n'
function java(name: string, lookup: string): string {
  return ['package demo;', 'import org.springframework.beans.factory.annotation.Value;', `public class ${name} {`, `  @Value("${lookup}")`, '  private String url;', '}', ''].join('\n')
}

describe('multi-root workspace config tool surface', () => {
  async function setup() {
    const base = await tempDir()
    const a = join(base, 'alpha')
    const b = join(base, 'beta')
    const store = join(base, 'store')
    await writeFiles(a, {
      'src/main/resources/application.yml': APP_YML,
      'src/main/java/demo/UseA.java': java('UseA', '${spring.datasource.url}'),
    })
    await writeFiles(b, {
      'src/main/resources/application-dev.yml': APP_YML,
      'src/main/java/demo/UseB.java': java('UseB', '${spring.datasource.url}'),
      'src/main/java/demo/OtherB.java': java('OtherB', '${shared.onlyB}'),
    })
    const scope = {
      kind: 'graph' as const, roots: [a, b], graphId: workspaceGraphId([rootId(a), rootId(b)]), storeDir: store,
    }
    const sessionId = SessionId('sess-config-multi')
    const registry = {
      get: (id: string) => id === 'w1' ? { id: 'w1', defaultEnvironmentId: 'e1', sessionIds: [sessionId] } : undefined,
      resolveBySession: (id: string) => id === sessionId ? { id: 'w1', defaultEnvironmentId: 'e1', sessionIds: [sessionId] } : undefined,
      environments: { get: (id: string) => id === 'e1' ? { resources: [{ kind: 'dir' as const, path: a }, { kind: 'dir' as const, path: b }] } : undefined },
    }
    const ctx = new Context()
    context = ctx
    await ctx.plugin(SessionDataService, [])
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem, { cwd: a })
    ctx.provide('workspaceRegistry' as never, registry as never)
    await ctx.plugin(Codegraph, { workspaceStoreDir: store, maxWorkspaceRoots: 8 })
    await ctx.plugin(CodegraphSqlite, {})
    await ctx.plugin(CodegraphTreeSitter, { watch: false, autoIndexOnSession: false })
    await ctx.codegraph.index(scope as never)
    await ctx.plugin(ToolCodegraph, { updateCheck: false, structureHint: false, activityPersistence: false })
    const agentScope = ctx.plugin(() => {})
    const session = fakeSession(sessionId, a)
    const agent = {
      id: sessionId, options: {}, session, model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: agentScope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
    } as unknown as Agent
    ctx.agents.enter(agent)
    await ctx.agents.announce(agent, 'startup')
    async function call(args: Record<string, unknown>) {
      const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: ToolCallId('t' + Math.random().toString(36).slice(2)), name: 'codegraph', arguments: JSON.stringify(args) }], signal: new AbortController().signal, agent })
      return batch.results[0]!.result
    }
    return { a, b, scope, call, rootIds: { a: rootId(a), b: rootId(b) } }
  }

  it('returns config facts from both roots with root provenance and workspace scope', async () => {
    const t = await setup()
    const result = await t.call({ operation: 'config' })
    expect(result.isError).toBe(false)
    const value = result.isError ? undefined : result.value as {
      available: boolean; coverage: string; scope: { kind: string; graphId: string }
      sources: { root_id: string; root_label: string; path: string }[]
      keys: { root_id: string; root_label: string; key: string; node: { root_label: string }; definitions: { root_label: string }[]; bindings: { root_label: string; source: { root_label: string } }[] }[]
      unmatched_references: { root_id: string; root_label: string; lookup: string; source: { root_label: string } }[]
    }
    expect(value?.available).toBe(true)
    expect(value?.scope).toMatchObject({ kind: 'graph', graphId: t.scope.graphId })
    expect(value?.sources.map(source => [source.root_label, source.path, source.root_id])).toEqual([
      ['alpha', 'src/main/resources/application.yml', t.rootIds.a],
      ['beta', 'src/main/resources/application-dev.yml', t.rootIds.b],
    ])
    expect(value?.keys.map(entry => [entry.root_label, entry.key]).sort()).toEqual([
      ['alpha', 'spring.datasource.url'], ['beta', 'spring.datasource.url'],
    ])
    for (const entry of value!.keys) {
      expect(entry.node.root_label).toBe(entry.root_label)
      expect(entry.definitions).toEqual([expect.objectContaining({ root_label: entry.root_label })])
      expect(entry.bindings).toEqual([expect.objectContaining({ root_label: entry.root_label })])
      expect(entry.bindings[0]!.source.root_label).toBe(entry.root_label)
    }
    expect(value?.unmatched_references).toEqual([expect.objectContaining({ root_label: 'beta', lookup: 'shared.onlyB', source: expect.objectContaining({ root_label: 'beta' }) })])
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain(`Workspace graph ${t.scope.graphId}`)
    expect(text).toContain('[alpha] src/main/resources/application.yml')
    expect(text).toContain('[beta] src/main/resources/application-dev.yml')
    expect(text).toContain('spring.datasource.url  [alpha] src/main/resources/application.yml:3')
    expect(text).toContain('spring.datasource.url  [beta] src/main/resources/application-dev.yml:3')
    expect(text).toContain('[beta] src/main/java/demo/OtherB.java')
  })

  it('narrows config items by root id or label and keeps same-root bindings intact', async () => {
    const t = await setup()
    const filtered = await t.call({ operation: 'config', root: 'beta' })
    expect(filtered.isError).toBe(false)
    const value = filtered.isError ? undefined : filtered.value as {
      keys: { root_id: string; key: string; bindings: unknown[] }[]
      sources: { root_label: string }[]
      unmatched_references: { root_label: string }[]
    }
    expect(value?.keys.map(entry => entry.key)).toEqual(['spring.datasource.url'])
    expect(value?.keys.every(entry => entry.root_id === t.rootIds.b)).toBe(true)
    expect(value?.keys[0]!.bindings).toHaveLength(1)
    expect(value?.sources.map(source => source.root_label)).toEqual(['beta'])
    expect(value?.unmatched_references.map(reference => reference.root_label)).toEqual(['beta'])
    const text = filtered.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).not.toContain('[alpha]')
    const byId = await t.call({ operation: 'config', root: t.rootIds.a })
    const onlyA = byId.isError ? undefined : byId.value as { keys: { root_id: string }[]; sources: { root_id: string }[] }
    expect(onlyA?.keys.every(entry => entry.root_id === t.rootIds.a)).toBe(true)
    expect(onlyA?.sources.every(source => source.root_id === t.rootIds.a)).toBe(true)
  })

  it('applies path filters inside the cwd or explicitly selected root', async () => {
    const t = await setup()
    const cwdFiltered = await t.call({ operation: 'config', path: 'src/main' })
    expect(cwdFiltered.isError).toBe(false)
    const cwdValue = cwdFiltered.isError ? undefined : cwdFiltered.value as { keys: { root_label: string }[]; sources: { root_label: string }[] }
    expect(cwdValue?.keys.map(entry => entry.root_label)).toEqual(['alpha'])
    expect(cwdValue?.sources.map(source => source.root_label)).toEqual(['alpha'])
    const betaFiltered = await t.call({ operation: 'config', root: 'beta', path: 'src/main/resources' })
    expect(betaFiltered.isError).toBe(false)
    const betaValue = betaFiltered.isError ? undefined : betaFiltered.value as { keys: { root_label: string }[]; sources: { root_label: string }[] }
    expect(betaValue?.keys.map(entry => entry.root_label)).toEqual(['beta'])
    expect(betaValue?.sources.map(source => source.root_label)).toEqual(['beta'])
  })
})
