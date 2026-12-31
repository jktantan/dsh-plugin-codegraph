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
import Codegraph, { normalizeRootPath, rootId, rootLabels, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../../sqlite/src/index.ts'
import * as CodegraphTreeSitter from '../../tree-sitter/src/index.ts'
import * as ToolCodegraph from '../src/index.ts'
import { indexStatusHintForTarget, readIndexStatusAt } from '../src/status-hint.ts'
import { renderCodegraph } from '../src/render.ts'

const cleanup: (() => Promise<void>)[] = []
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const fn of cleanup.splice(0)) await fn()
})

async function tempDir(): Promise<string> { const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-multiroot-')); cleanup.push(async () => { for (let attempt = 0; attempt < 20; attempt += 1) { try { await rm(dir, { recursive: true, force: true }); return } catch (error) { if (attempt === 19) throw error; await new Promise(resolve => setTimeout(resolve, 25)) } } }); return dir }
async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text) }
}
function fakeSession(id: SessionId, cwd: string): Session {
  return { id, header: { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd }, inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], eventAt: () => undefined } as unknown as Session
}

describe('multi-root workspace tool surface', () => {
  async function setup(options: { index?: boolean; maxWorkspaceRoots?: number } = {}) {
    const base = await tempDir()
    const a = join(base, 'alpha')
    const b = join(base, 'beta')
    const store = join(base, 'store')
    await writeFiles(a, {
      'src/shared.ts': 'export function shared() { return 1 }\nexport function helper() { return 2 }\n',
      'src/a.ts': "import { shared } from './shared'\nexport function callerA() { return shared() }\n",
    })
    await writeFiles(b, {
      'src/shared.ts': 'export function shared() { return 3 }\nexport function helper() { return 4 }\n',
      'src/b.ts': "import { callerA } from '../../alpha/src/a'\nexport function entry() { return callerA() }\nexport function useShared() { return helper() }\n",
    })
    const ids = [rootId(a), rootId(b)]
    const labels = rootLabels([{ rootId: rootId(a), path: a }, { rootId: rootId(b), path: b }])
    const graphId = workspaceGraphId(ids)
    const scope = { kind: 'graph' as const, roots: [a, b], graphId, storeDir: store }
    const sessionId = SessionId('sess-multi')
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
    await ctx.plugin(Codegraph, { workspaceStoreDir: store, maxWorkspaceRoots: options.maxWorkspaceRoots ?? 8 })
    await ctx.plugin(CodegraphSqlite)
    await ctx.plugin(CodegraphTreeSitter, { watch: false })
    if (options.index !== false) await ctx.codegraph.index(scope as never)
    await ctx.plugin(ToolCodegraph, { updateCheck: false, structureHint: false, activityPersistence: false })
    const agentScope = ctx.plugin(() => {})
    const id = sessionId
    const session = fakeSession(id, a)
    const agent = {
      id, options: {}, session, model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: agentScope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
    } as unknown as Agent
    ctx.agents.enter(agent)
    await ctx.agents.announce(agent, 'startup')
    async function call(args: Record<string, unknown>, name = 'codegraph') {
      const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: ToolCallId('t' + Math.random().toString(36).slice(2)), name, arguments: JSON.stringify(args) }], signal: new AbortController().signal, agent })
      const outcome = batch.results[0]!
      return outcome.result
    }
    return { a, b, store, graphId, scope, labels, ctx, call, rootIds: { a: rootId(a), b: rootId(b) } }
  }

  it('pins the multi-root scope from the workspace environment and answers status with scope, roots and labels', async () => {
    const t = await setup()
    const result = await t.call({ operation: 'status' })
    expect(result.isError).toBe(false)
    const value = result.isError ? undefined : result.value as Record<string, unknown>
    expect(value).toMatchObject({ operation: 'status', indexed: true, scope: { kind: 'graph', graphId: t.graphId, partial: false } })
    const roots = (value?.scope as { roots: { label: string; coverage: string; rootId: string }[] }).roots
    expect(roots.map(r => [r.rootId, r.label, r.coverage])).toEqual([[t.rootIds.a, 'alpha', 'indexed'], [t.rootIds.b, 'beta', 'indexed']])
    const text = result.content.map(b => b.type === 'text' ? b.text : '').join('')
    expect(text).toContain(`Workspace graph ${t.graphId}`)
    expect(text).toContain('[indexed')
  })

  it('searches and filters by root, and treats relative paths as cwd-root locators', async () => {
    const t = await setup()
    const all = await t.call({ operation: 'search', query: 'helper' })
    const allValue = all.isError ? undefined : all.value as { symbols: { path: string; root_id: string; root_label: string }[] }
    expect(allValue?.symbols.map(s => [s.root_label, s.path]).sort()).toEqual([['alpha', 'src/shared.ts'], ['beta', 'src/shared.ts']])
    const filtered = await t.call({ operation: 'search', query: 'helper', root: 'beta' })
    const filteredValue = filtered.isError ? undefined : filtered.value as { symbols: { root_id: string }[] }
    expect(filteredValue?.symbols.map(s => s.root_id)).toEqual([t.rootIds.b])
    const outline = await t.call({ operation: 'outline', file: 'src/a.ts' })
    expect(outline.isError).toBe(false)
    const text = outline.content.map(b => b.type === 'text' ? b.text : '').join('')
    expect(text).toContain('[alpha] src/a.ts:')
    const files = await t.call({ operation: 'files', pattern: 'src/*.ts', root: 'alpha' })
    expect(files.isError).toBe(false)
    expect((files.isError ? undefined : files.value as { files: { root_label: string }[] })!.files.every(f => f.root_label === 'alpha')).toBe(true)
  })

  it('traverses callers and impact across roots without letting the root selector prune them', async () => {
    const t = await setup()
    const impact = await t.call({ operation: 'impact', symbol: 'callerA' })
    expect(impact.isError).toBe(false)
    const value = impact.isError ? undefined : impact.value as { affected: { name: string; root_label: string; root_id: string }[]; scope: { kind: string } }
    expect(value?.scope.kind).toBe('graph')
    expect(value?.affected.map(a => [a.name, a.root_label, a.root_id])).toEqual([['entry', 'beta', t.rootIds.b]])
    const pruned = await t.call({ operation: 'callers', symbol: 'callerA', root: 'alpha' })
    expect(pruned.isError).toBe(false)
    expect((pruned.isError ? undefined : pruned.value as { relations: { name: string; root_label: string }[] })!.relations.map(r => [r.name, r.root_label])).toEqual([['entry', 'beta']])
  })

  it('grounds source reads in the owning root for node include_code', async () => {
    const t = await setup()
    const result = await t.call({ operation: 'node', symbol: 'entry', include_code: true })
    expect(result.isError).toBe(false)
    const value = result.isError ? undefined : result.value as { symbol: { root_label: string }; code: string }
    expect(value?.symbol.root_label).toBe('beta')
    expect(value?.code).toContain('export function entry')
  })

  it('reports ambiguous cross-root names with both candidates instead of guessing', async () => {
    const t = await setup()
    const result = await t.call({ operation: 'node', symbol: 'helper' })
    expect(result.isError).toBe(false)
    const value = result.isError ? undefined : result.value as { symbol: unknown; ambiguous: boolean; candidates: { root_label: string }[] }
    expect(value?.symbol).toBeNull()
    expect(value?.ambiguous).toBe(true)
    expect(value?.candidates.map(c => c.root_label).sort()).toEqual(['alpha', 'beta'])
    const text = result.content.map(b => b.type === 'text' ? b.text : '').join('')
    expect(text).toContain('Ambiguous name')
  })

  it('keeps explicit project_path as a single-root v4 escape hatch, separate from the session workspace graph', async () => {
    const t = await setup()
    const v4 = await t.call({ operation: 'status', project_path: t.a })
    expect(v4.isError).toBe(false)
    expect((v4.isError ? undefined : v4.value as { indexed: boolean })?.indexed).toBe(false)
    const both = await t.call({ operation: 'status', project_path: t.a, root: 'alpha' })
    expect(both.isError).toBe(true)
    const missing = await t.call({ operation: 'search', query: 'shared', root: 'nope' })
    expect(missing.isError).toBe(true)
    const missingText = missing.content.map(b => b.type === 'text' ? b.text : '').join('')
    expect(missingText).toMatch(/root/i)
  })

  it('answers unindexed status with per-root coverage and keeps partial scope visible in rendering', async () => {
    const t = await setup({ index: false })
    const result = await t.call({ operation: 'status' })
    expect(result.isError).toBe(false)
    const value = result.isError ? undefined : result.value as { indexed: boolean; scope: { kind: string; roots: { coverage: string }[]; partial: boolean } }
    expect(value?.indexed).toBe(false)
    expect(value?.scope).toMatchObject({ kind: 'graph', partial: false })
    expect(value?.scope.roots.map(r => r.coverage)).toEqual(['unindexed', 'unindexed'])
    const text = renderCodegraph({
      operation: 'status', project_path: t.a, indexed: false,
      scope: { kind: 'graph', graphId: t.graphId, partial: true, roots: [
        { rootId: t.rootIds.a, label: 'alpha', path: t.a, coverage: 'indexed', filesIndexed: 2 },
        { rootId: t.rootIds.b, label: 'beta', path: t.b, coverage: 'unavailable', unavailableReason: 'missing directory' },
      ] },
    } as never)
    expect(text).toContain('partial coverage')
    expect(text).toContain('Partial coverage')
    expect(text).toContain('beta (')
    expect(text).toContain('missing directory')
  })

  it('indexes the whole session workspace graph through codegraph_index and reports per-root coverage', async () => {
    const t = await setup({ index: false })
    const result = await t.call({ root: 'alpha' }, 'codegraph_index')
    expect(result.isError).toBe(false)
    const value = result.isError ? undefined : result.value as { operation: string; project_path: string; files_indexed: number; scope: { kind: string; graphId: string; roots: { label: string; coverage: string }[]; partial: boolean } }
    expect(value).toMatchObject({ operation: 'index', project_path: normalizeRootPath(t.a), files_indexed: 4, scope: { kind: 'graph', graphId: t.graphId, partial: false } })
    expect(value!.scope.roots.map(r => [r.label, r.coverage])).toEqual([['alpha', 'indexed'], ['beta', 'indexed']])
    const status = await t.call({ operation: 'status' })
    expect(status.isError).toBe(false)
    expect((status.isError ? undefined : status.value as { indexed: boolean })!.indexed).toBe(true)
  })

  it('reads the v5 status sidecar synchronously for the prompt hint without touching SQLite', async () => {
    const t = await setup()
    const paths = workspaceGraphPaths(t.store, t.graphId)
    expect(readIndexStatusAt(paths)?.filesIndexed).toBe(4)
    const hint = indexStatusHintForTarget({ kind: 'graph', storeDir: t.store, graphId: t.graphId, roots: [{ label: 'alpha', path: t.a }, { label: 'beta', path: t.b }] })
    expect(hint).toContain('code graph')
    expect(hint).toContain('alpha')
    expect(hint).toContain('beta')
  })

  it('lists available roots and recovery actions when a root selector is unknown', async () => {
    const t = await setup({ index: false })
    const missing = await t.call({ operation: 'status', root: 'nope' })
    expect(missing.isError).toBe(true)
    const text = missing.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('unknown workspace root "nope"')
    expect(text).toContain('Available roots:')
    expect(text).toContain('alpha [rootId: ' + t.rootIds.a + ', path: ' + normalizeRootPath(t.a) + ']')
    expect(text).toContain('beta [rootId: ' + t.rootIds.b + ', path: ' + normalizeRootPath(t.b) + ']')
    expect(text).toContain('project_path')
    expect(text).toContain('rootIds or labels')
  })

  it('names the limit and effective roots when the session workspace exceeds maxWorkspaceRoots', async () => {
    const t = await setup({ index: false, maxWorkspaceRoots: 1 })
    const result = await t.call({ operation: 'status' })
    expect(result.isError).toBe(true)
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('the session workspace has too many roots for a code graph: 2 roots exceed maxWorkspaceRoots=1')
    expect(text).toContain('alpha [rootId: ' + t.rootIds.a + ', path: ' + normalizeRootPath(t.a) + ']')
    expect(text).toContain('beta [rootId: ' + t.rootIds.b + ', path: ' + normalizeRootPath(t.b) + ']')
    expect(text).toContain('Query one root with project_path, or reduce the workspace to at most 1 roots')
  })

  it('attaches structured candidate, available-root and too-large details to original error codes', async () => {
    const a = normalizeRootPath('/workspace/alpha')
    const b = normalizeRootPath('/workspace/beta')
    const scope = { kind: 'graph' as const, roots: [a, b], graphId: 'g-direct', storeDir: '/workspace/store' }
    const exec = { agent: { session: { id: 'direct-session', header: { cwd: a } } } } as never
    const fakeCtx = (resolution: unknown) => ({
      get: (name: string) => name === 'codegraph' ? {
        pinnedSessionScope: () => resolution,
        resolveSessionScope: () => resolution,
        workspaceStoreOptions: () => ({ maxWorkspaceRoots: 8 }),
      } : undefined,
    }) as never
    const thrown = (fn: () => unknown): ToolCodegraph.ToolErrorWithDetails => {
      try { fn() } catch (error) { return error as ToolCodegraph.ToolErrorWithDetails }
      throw new Error('expected target resolution to throw')
    }

    const tooLarge = thrown(() => ToolCodegraph.resolveToolTarget(fakeCtx({ reason: 'too-large', scope }), {}, exec))
    expect(tooLarge.code).toBe('CODEGRAPH_WORKSPACE_TOO_LARGE')
    expect(tooLarge.message).toContain('maxWorkspaceRoots=8')
    expect(tooLarge.message).toContain('2 roots exceed maxWorkspaceRoots=8')
    expect(tooLarge.details).toMatchObject({ reason: 'workspace-too-large', rootCount: 2, maxWorkspaceRoots: 8 })
    if (tooLarge.details.reason !== 'workspace-too-large') throw new Error('wrong detail kind')
    expect(tooLarge.details.roots.map(root => [root.label, root.path])).toEqual([['alpha', a], ['beta', b]])
    expect(tooLarge.details.next).toContain('project_path')

    const unknown = thrown(() => ToolCodegraph.resolveToolTarget(fakeCtx({ reason: 'bound', scope }), { root: 'missing' }, exec))
    expect(unknown.code).toBe('CODEGRAPH_ROOT_REQUIRED')
    expect(unknown.message).toContain('unknown workspace root "missing"')
    expect(unknown.message).toContain('Available roots:')
    expect(unknown.message).toContain('project_path')
    expect(unknown.details).toMatchObject({ reason: 'root-unknown', requestedRoot: 'missing' })
    if (unknown.details.reason !== 'root-unknown') throw new Error('wrong detail kind')
    expect(unknown.details.roots.map(root => [root.label, root.path])).toEqual([['alpha', a], ['beta', b]])
    expect(unknown.details.next).toContain('listed rootIds or labels')

    const dupRoots = [
      { rootId: 'id-alpha', label: 'dup', path: a },
      { rootId: 'id-beta', label: 'dup', path: b },
    ]
    const target: ToolCodegraph.ToolTarget = {
      scope: { roots: [a, b], graphId: 'g-ambiguous', storeDir: '/workspace/store' },
      projectPath: a, explicitProject: false, roots: dupRoots,
      byId: new Map(dupRoots.map(root => [root.rootId, root])),
    }
    const ambiguous = thrown(() => ToolCodegraph.selectRoot(target, 'dup'))
    expect(ambiguous.code).toBe('CODEGRAPH_ROOT_AMBIGUOUS')
    expect(ambiguous.message).toContain('root label "dup" is ambiguous; use a rootId')
    expect(ambiguous.message).toContain('rootId: id-alpha')
    expect(ambiguous.message).toContain('rootId: id-beta')
    expect(ambiguous.details).toMatchObject({ reason: 'root-ambiguous', requestedRoot: 'dup' })
    if (ambiguous.details.reason !== 'root-ambiguous') throw new Error('wrong detail kind')
    expect(ambiguous.details.candidates.map(root => root.rootId)).toEqual(['id-alpha', 'id-beta'])
    expect(ambiguous.details.next).toContain('id-alpha, id-beta')
  })
})
