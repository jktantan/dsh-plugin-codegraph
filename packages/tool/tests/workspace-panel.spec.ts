import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph, { normalizeRootPath, rootId, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../../sqlite/src/index.ts'
import * as CodegraphTreeSitter from '../../tree-sitter/src/index.ts'
import { registerCommands } from '../src/command.ts'
import type { CommandDefinition } from '../src/command.ts'
import { PANEL_ROUTE_PREFIX, registerPanelRoutes } from '../src/panel.ts'
import type { PanelRequest, PanelResponse, PanelRoute } from '../src/panel.ts'

const cleanup: (() => Promise<void>)[] = []
let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const fn of cleanup.splice(0)) await fn()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-panel-multiroot-'))
  cleanup.push(async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try { await rm(dir, { recursive: true, force: true }); return } catch (error) {
        if (attempt === 19) throw error
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
  })
  return dir
}
async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
}
function fakeSession(id: SessionId, cwd: string): Session {
  return { id, header: { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd }, inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], eventAt: () => undefined } as unknown as Session
}
function fakeRequest(url: string, method = 'GET', body?: string): PanelRequest {
  return {
    url, method,
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(body) },
  }
}
async function invoke(route: PanelRoute | undefined, req: PanelRequest): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  if (route === undefined) throw new Error('panel route was not registered')
  const answer = {
    statusCode: 0, headers: {} as Record<string, string>, body: '',
    setHeader(name: string, value: string) { answer.headers[name] = value },
    end(body?: string) { answer.body = body ?? '' },
  } as PanelResponse & { body: string; headers: Record<string, string>; statusCode: number }
  await route.handler(req, answer)
  return { statusCode: answer.statusCode, headers: answer.headers, body: answer.body }
}
async function tick(): Promise<void> { await new Promise(resolve => setTimeout(resolve, 10)) }

describe('multi-root command and panel surfaces', () => {
  async function setup(options: { index?: boolean; maxWorkspaceRoots?: number; rootNames?: [string, string] } = {}) {
    const base = await tempDir()
    const [alphaName, betaName] = options.rootNames ?? ['alpha', 'beta']
    const a = join(base, alphaName)
    const b = join(base, betaName)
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
    await ctx.plugin(LocalFileSystem, { cwd: a })
    ctx.provide('workspaceRegistry' as never, registry as never)
    await ctx.plugin(Codegraph, { workspaceStoreDir: store, maxWorkspaceRoots: options.maxWorkspaceRoots ?? 8 })
    await ctx.plugin(CodegraphSqlite)
    await ctx.plugin(CodegraphTreeSitter, { watch: false, autoIndexOnSession: false })
    if (options.index !== false) await ctx.codegraph.index(scope as never)
    const session = fakeSession(sessionId, a)
    const agentScope = ctx.plugin(() => {})
    const agent = {
      id: sessionId, options: {}, session, model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: agentScope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
    } as unknown as Agent
    ctx.agents.enter(agent)
    await ctx.agents.announce(agent, 'startup')
    const routes: PanelRoute[] = []
    ctx.provide('webServer' as never, {
      register(route: PanelRoute) { routes.push(route); return () => { const at = routes.indexOf(route); if (at >= 0) routes.splice(at, 1) } },
    } as never)
    const definitions: CommandDefinition[] = []
    ctx.provide('commands' as never, {
      register(definition: CommandDefinition) { definitions.push(definition); return () => { const at = definitions.indexOf(definition); if (at >= 0) definitions.splice(at, 1) } },
    } as never)
    registerPanelRoutes(ctx, { panel: true })
    registerCommands(ctx)
    await tick()
    async function command(rawInput: string) {
      const definition = definitions.find(item => item.name === 'codegraph')
      if (definition === undefined) throw new Error('command was not registered')
      return definition.handler({ rawInput, agent: { id: sessionId, session } })
    }
    return { base, a, b, store, graphId, scope, sessionId, ctx, routes, command, route: () => routes[0] }
  }

  it('answers GET /state?sessionId with the workspace scope, coverage and counts', async () => {
    const t = await setup()
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`))
    expect(answer.statusCode).toBe(200)
    const body = JSON.parse(answer.body) as Record<string, any>
    expect(body).toMatchObject({ ok: true, root: normalizeRootPath(t.a), indexed: true, scope: { kind: 'graph', graphId: t.graphId, partial: false } })
    expect(body.scope.roots.map((root: any) => [root.label, root.coverage, root.filesIndexed])).toEqual([['alpha', 'indexed', 2], ['beta', 'indexed', 2]])
    expect(body.status.filesIndexed).toBe(4)
    expect(body.status.lastBuild).toMatchObject({ files: 4, nodes: body.status.nodeCount, finishedAt: expect.any(Number) })
    expect(body.status.lastBuild.durationMs).toBeGreaterThanOrEqual(0)
    for (const stage of ['walkMs', 'extractMs', 'resolveMs', 'writeMs']) expect(body.status.lastBuild.stages[stage]).toBeGreaterThanOrEqual(0)
    expect(body.status.engineDiagnostics.nativeFiles).toBe(body.status.engine.nativeFiles)
    expect(body.status.engineDiagnostics.declinedFiles).toBe(body.status.engine.fallback.declined)
    expect(body.status.engineDiagnostics.fallbackFiles).toBe(Object.values(body.status.engine.fallback as Record<string, number>).reduce((sum: number, count: number) => sum + count, 0))
    expect(body.status.engineDiagnostics.fallbackReasons.reduce((sum: number, entry: { count: number }) => sum + entry.count, 0)).toBe(body.status.engineDiagnostics.fallbackFiles)
    expect(body.status.fileIssues.total).toBeGreaterThanOrEqual(body.status.fileIssues.items.length)
    expect(body.status.fileIssues.truncated).toBe(body.status.fileIssues.total > body.status.fileIssues.items.length)
    expect(typeof body.staleFileCount).toBe('number')
  })

  it('synthesizes a valid minimal status when the database is published but status.json is missing', async () => {
    const t = await setup()
    const paths = workspaceGraphPaths(t.store, t.graphId)
    await rm(paths.status, { force: true })
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`))
    expect(answer.statusCode).toBe(200)
    const body = JSON.parse(answer.body) as Record<string, any>
    expect(body).toMatchObject({
      ok: true,
      root: normalizeRootPath(t.a),
      indexed: true,
      building: false,
      failure: null,
      status: {
        indexedAt: expect.any(Number),
        filesIndexed: 4,
        filesMinified: 0,
        nodeCount: expect.any(Number),
        edgeCount: expect.any(Number),
        unresolvedCount: 0,
        unresolvedLikelyInternalCount: 0,
      },
    })
    expect(body.indexed && body.status === null).toBe(false)
    expect(body.status.indexedAt).toBeGreaterThan(0)
    expect(body.status.nodeCount).toBeGreaterThan(0)
    expect(body.status.edgeCount).toBeGreaterThan(0)
    expect(body.status.languages.length).toBeGreaterThan(0)
    expect(body.scope.roots.map((root: any) => [root.label, root.coverage, root.filesIndexed])).toEqual([['alpha', 'indexed', 2], ['beta', 'indexed', 2]])
    expect(typeof body.staleFileCount).toBe('number')
  })

  it('hides failures superseded by the published status and suppresses terminal failures while building', async () => {
    const t = await setup()
    const paths = workspaceGraphPaths(t.store, t.graphId)
    const status = JSON.parse(await readFile(paths.status, 'utf8')) as { indexedAt: number }
    const stateUrl = `${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`
    await writeFile(paths.failure, JSON.stringify({ failedAt: status.indexedAt - 1, message: 'old failure', source: 'auto' }))
    const superseded = JSON.parse((await invoke(t.route(), fakeRequest(stateUrl))).body) as Record<string, any>
    expect(superseded).toMatchObject({ ok: true, indexed: true, building: false, failure: null })
    await writeFile(paths.failure, JSON.stringify({ failedAt: status.indexedAt + 1, message: 'current failure', source: 'tool' }))
    const failed = JSON.parse((await invoke(t.route(), fakeRequest(stateUrl))).body) as Record<string, any>
    expect(failed).toMatchObject({ ok: true, indexed: true, building: false, failure: { message: 'current failure', source: 'tool' } })
    t.ctx.codegraph.registerIndexer({
      id: 'test-building-signal' as never,
      canIndex: async () => false,
      index: async () => { throw new Error('unused test indexer') },
      isBuilding: (graphId: string) => graphId === t.graphId,
    })
    const building = JSON.parse((await invoke(t.route(), fakeRequest(stateUrl))).body) as Record<string, any>
    expect(building).toMatchObject({ ok: true, indexed: true, building: true, failure: null, status: { filesIndexed: 4 } })
    expect(building.status).not.toBeNull()
  })

  it('hides a failure stamped at the same time as the published status but still shows a later timeout failure', async () => {
    const t = await setup()
    const paths = workspaceGraphPaths(t.store, t.graphId)
    const status = JSON.parse(await readFile(paths.status, 'utf8')) as { indexedAt: number }
    const stateUrl = `${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`
    await writeFile(paths.failure, JSON.stringify({ failedAt: status.indexedAt, message: 'same instant', source: 'auto' }))
    const same = JSON.parse((await invoke(t.route(), fakeRequest(stateUrl))).body) as Record<string, any>
    expect(same).toMatchObject({ ok: true, indexed: true, building: false, failure: null })
    await writeFile(paths.failure, JSON.stringify({ failedAt: status.indexedAt + 1, message: 'automatic index timed out after 25ms', source: 'auto' }))
    const timedOut = JSON.parse((await invoke(t.route(), fakeRequest(stateUrl))).body) as Record<string, any>
    expect(timedOut).toMatchObject({
      ok: true,
      indexed: true,
      building: false,
      failure: { failedAt: status.indexedAt + 1, message: 'automatic index timed out after 25ms', source: 'auto' },
      status: { indexedAt: status.indexedAt, filesIndexed: 4 },
    })
  })

  it('keeps CJK workspace roots readable in /state', async () => {
    const t = await setup({ rootNames: ['中文工作区', '模块二'] })
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`))
    expect(answer.statusCode).toBe(200)
    const body = JSON.parse(answer.body) as Record<string, any>
    expect(body).toMatchObject({ ok: true, indexed: true, building: false, status: { filesIndexed: 4 } })
    expect(body.scope.roots.map((root: any) => [root.label, root.coverage, root.filesIndexed])).toEqual([['中文工作区', 'indexed', 2], ['模块二', 'indexed', 2]])
  })
  it('answers unindexed workspace state without inventing counts and carries the failure record', async () => {
    const t = await setup({ index: false })
    const paths = workspaceGraphPaths(t.store, t.graphId)
    await mkdir(paths.directory, { recursive: true })
    await writeFile(paths.failure, JSON.stringify({ failedAt: 123, message: 'boom', source: 'auto' }))
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`))
    expect(answer.statusCode).toBe(200)
    const body = JSON.parse(answer.body) as Record<string, any>
    expect(body).toMatchObject({ ok: true, indexed: false, status: null, staleFileCount: null, failure: { message: 'boom', source: 'auto' } })
    expect(body.scope).toMatchObject({ kind: 'graph', graphId: t.graphId, partial: false })
    expect(body.scope.roots.map((root: any) => root.coverage)).toEqual(['unindexed', 'unindexed'])
    expect(body.watch).toBeNull()
  })

  it('refuses an unknown session id with a generic error and leaks no root path', async () => {
    const t = await setup()
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=missing-session`))
    expect(answer.statusCode).toBe(404)
    const body = JSON.parse(answer.body) as Record<string, unknown>
    expect(body).toMatchObject({ ok: false, messageKey: 'panel.sessionUnavailable' })
    expect(body.root).toBeUndefined()
    expect(answer.body).not.toContain(t.base)
    expect(answer.body).not.toContain('alpha')
  })

  it('distinguishes a session whose workspace exceeds the root limit from an unknown session', async () => {
    const t = await setup({ index: false, maxWorkspaceRoots: 1 })
    const state = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`))
    expect(state.statusCode).toBe(400)
    expect(JSON.parse(state.body)).toMatchObject({
      ok: false,
      messageKey: 'panel.sessionTooLarge',
      messageParams: { maxWorkspaceRoots: 1 },
    })
    expect(state.body).not.toContain(t.base)
    expect(state.body).not.toContain('alpha')

    const reindex = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'POST', JSON.stringify({ sessionId: t.sessionId })))
    expect(reindex.statusCode).toBe(400)
    expect(JSON.parse(reindex.body)).toMatchObject({
      ok: false,
      messageKey: 'panel.sessionTooLarge',
      messageParams: { maxWorkspaceRoots: 1 },
    })
    expect(reindex.body).not.toContain(t.base)
  })

  it('resolves a live session without a turn pin through resolveSessionScope, keeping all workspace roots', async () => {
    const t = await setup({ index: false })
    t.ctx.codegraph.releaseSessionScope(t.sessionId)
    expect(t.ctx.codegraph.pinnedSessionScope(t.sessionId)).toBeUndefined()
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`))
    expect(answer.statusCode).toBe(200)
    const body = JSON.parse(answer.body) as Record<string, any>
    expect(body).toMatchObject({ ok: true, root: normalizeRootPath(t.a), scope: { kind: 'graph', graphId: t.graphId } })
    expect(body.scope.roots.map((root: any) => root.label)).toEqual(['alpha', 'beta'])
  })

  it('refuses a live session with no pinned or resolvable scope instead of guessing its cwd as a root', async () => {
    const t = await setup({ index: false })
    const sessionId = SessionId('sess-unresolvable')
    const session = fakeSession(sessionId, t.a) as unknown as Session & { snapshotEvents?: unknown }
    Reflect.deleteProperty(session, 'snapshotEvents')
    const agentScope = t.ctx.plugin(() => {})
    const agent = {
      id: sessionId, options: {}, session, model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: agentScope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
    } as unknown as Agent
    t.ctx.agents.enter(agent)
    expect((t.ctx.agents as unknown as { get(id: string): unknown }).get(sessionId)).toBeDefined()
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${sessionId}`))
    expect(answer.statusCode).toBe(404)
    expect(JSON.parse(answer.body)).toMatchObject({ ok: false, messageKey: 'panel.sessionUnavailable' })
    expect(answer.body).not.toContain(t.base)
    expect(answer.body).not.toContain('alpha')
  })

  it('keeps GET /state?root and POST /reindex {root} on the single-root unified path', async () => {
    const t = await setup({ index: false })
    await t.ctx.codegraph.index(t.a)
    const answer = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?root=${encodeURIComponent(t.a)}`))
    expect(answer.statusCode).toBe(200)
    const body = JSON.parse(answer.body) as Record<string, any>
    expect(body.ok).toBe(true)
    expect(body.root).toBe(t.a)
    expect(body.scope).toMatchObject({ kind: 'graph', legacy: false, partial: false, roots: [{ label: 'alpha', coverage: 'indexed' }] })
    expect(body.status.filesIndexed).toBe(2)
    const reindex = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'POST', JSON.stringify({ root: t.a })))
    expect(reindex.statusCode).toBe(200)
    expect(JSON.parse(reindex.body)).toMatchObject({ ok: true, messageKey: 'panel.reindexSuccess' })
    const both = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'POST', JSON.stringify({ root: t.a, sessionId: t.sessionId })))
    expect(both.statusCode).toBe(400)
    expect(JSON.parse(both.body)).toMatchObject({ ok: false, messageKey: 'panel.rootSessionConflict' })
  })

  it('reindexes a whole workspace graph from {sessionId} and deduplicates concurrent runs by graphId', async () => {
    const t = await setup({ index: false })
    const requestUrl = `${PANEL_ROUTE_PREFIX}/reindex`
    const body = JSON.stringify({ sessionId: t.sessionId })
    const [first, second] = await Promise.all([
      invoke(t.route(), fakeRequest(requestUrl, 'POST', body)),
      invoke(t.route(), fakeRequest(requestUrl, 'POST', body)),
    ])
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409])
    const busy = first.statusCode === 409 ? first : second
    expect(JSON.parse(busy.body)).toMatchObject({ ok: false, messageKey: 'panel.reindexBusy' })
    const state = await invoke(t.route(), fakeRequest(`${PANEL_ROUTE_PREFIX}/state?sessionId=${t.sessionId}`))
    const parsed = JSON.parse(state.body) as Record<string, any>
    expect(parsed).toMatchObject({ ok: true, indexed: true })
    expect(parsed.status.filesIndexed).toBe(4)
  })

  it('serves /codegraph status, index and files across the pinned workspace roots', async () => {
    const t = await setup({ index: false })
    const before = await t.command(' status')
    expect(before.kind).toBe('success')
    expect(before.text).toContain(`工作区图谱 ${t.graphId}（2 个根）：`)
    expect(before.text).toContain('[alpha]')
    expect(before.text).toContain('[unindexed]')
    expect(before.text).toContain('还没有索引')
    const indexed = await t.command(' index')
    expect(indexed.kind).toBe('success')
    expect(indexed.text).toContain(`已重建 ${t.graphId}：4 文件 / 11 符号`)
    const after = await t.command(' status')
    expect(after.text).toContain(`工作区图谱 ${t.graphId}（2 个根）：`)
    expect(after.text).toContain('[alpha]')
    expect(after.text).toContain('[indexed，2 文件]')
    expect(after.text).toContain('已索引：4 文件')
    const files = await t.command(' files src/*.ts')
    expect(files.kind).toBe('success')
    expect(files.text).toContain('匹配 src/*.ts 的已索引文件（显示 4 / 4）')
    expect(files.text).toContain('[alpha] src/shared.ts')
    expect(files.text).toContain('[beta] src/shared.ts')
    expect(files.text).toContain('[beta] src/b.ts')
  })

  it('reports a malformed workspace graph as an error instead of an unindexed workspace', async () => {
    const t = await setup({ index: false })
    const paths = workspaceGraphPaths(t.store, t.graphId)
    await mkdir(paths.directory, { recursive: true })
    await writeFile(paths.database, 'not a sqlite database')
    const result = await t.command(' status')
    expect(result.kind).toBe('error')
    expect(result.text).not.toContain('还没有索引')
  })
})
