import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
import { PANEL_ROUTE_PREFIX } from '../src/panel.ts'
import { activityFileName } from '../src/activity-store.ts'
import type { PanelRequest, PanelResponse, PanelRoute } from '../src/panel.ts'

let context: Context | undefined
let cleanupDir: string | undefined
const originalDshHome = process.env.DSH_HOME
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (cleanupDir !== undefined) await rm(cleanupDir, { recursive: true, force: true })
  cleanupDir = undefined
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
})

function fakeSession(id: SessionId, cwd: string): Session {
  return { id, header: { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd }, inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], eventAt: () => undefined } as unknown as Session
}

async function request(route: PanelRoute | undefined, url: string): Promise<{ statusCode: number; body: Record<string, any> }> {
  if (route === undefined) throw new Error('panel route was not registered')
  const req: PanelRequest = { url, method: 'GET', async *[Symbol.asyncIterator]() {} }
  const answer = {
    statusCode: 0, body: '',
    setHeader() {},
    end(body?: string) { answer.body = body ?? '' },
  } as PanelResponse & { body: string; statusCode: number }
  await route.handler(req, answer)
  return { statusCode: answer.statusCode, body: JSON.parse(answer.body) as Record<string, any> }
}

async function invoke(route: PanelRoute | undefined, url: string): Promise<Record<string, any>> {
  const answer = await request(route, url)
  expect(answer.statusCode).toBe(200)
  return answer.body
}

async function waitForMissing(path: string, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await access(path)
    } catch {
      return true
    }
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function setup(options: { base?: string; registerSession?: boolean; sessionQuery?: { listSessions: () => unknown[] | Promise<unknown[]> } } = {}) {
  const base = options.base ?? await mkdtemp(join(tmpdir(), 'dsh-panel-activity-'))
  cleanupDir = base
  process.env.DSH_HOME = base
  const root = join(base, 'workspace')
  const store = join(base, 'store')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export function hello() { return "world" }\n')
  const sessionId = SessionId('sess-activity')
  const workspace = { id: 'w1', defaultEnvironmentId: 'e1', sessionIds: [sessionId] }
  const registry = {
    get: (id: string) => id === 'w1' ? workspace : undefined,
    resolveBySession: (id: string) => id === sessionId ? workspace : undefined,
    environments: { get: (id: string) => id === 'e1' ? { resources: [{ kind: 'dir' as const, path: root }] } : undefined },
  }
  const ctx = new Context()
  context = ctx
  await ctx.plugin(SessionDataService, [])
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: root })
  ctx.provide('workspaceRegistry' as never, registry as never)
  if (options.sessionQuery !== undefined) ctx.provide('sessionQuery' as never, options.sessionQuery as never)
  await ctx.plugin(Codegraph, { workspaceStoreDir: store, maxWorkspaceRoots: 8 })
  await ctx.plugin(CodegraphSqlite)
  await ctx.plugin(CodegraphTreeSitter, { watch: false, autoIndexOnSession: false })
  const routes: PanelRoute[] = []
  ctx.provide('webServer' as never, {
    register(route: PanelRoute) { routes.push(route); return () => { const at = routes.indexOf(route); if (at >= 0) routes.splice(at, 1) } },
  } as never)
  await ctx.plugin(ToolCodegraph, { updateCheck: false, structureHint: false })
  let agent: Agent | undefined
  if (options.registerSession !== false) {
    const agentScope = ctx.plugin(() => {})
    const session = fakeSession(sessionId, root)
    const liveAgent = {
      id: sessionId, options: {}, session, model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: agentScope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
    } as unknown as Agent
    agent = liveAgent
    ctx.agents.enter(liveAgent)
    await ctx.agents.announce(liveAgent, 'startup')
  }
  async function callTool(name: string, args: Record<string, unknown>) {
    if (agent === undefined) throw new Error('no live agent in this host context')
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('t' + Math.random().toString(36).slice(2)), name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    return batch.results[0]!.result
  }
  async function sessionState(): Promise<Record<string, any>> {
    return invoke(routes[0], PANEL_ROUTE_PREFIX + '/state?sessionId=' + encodeURIComponent(sessionId))
  }
  async function rootState(): Promise<Record<string, any>> {
    return invoke(routes[0], PANEL_ROUTE_PREFIX + '/state?root=' + encodeURIComponent(root))
  }
  async function requestState(url: string): Promise<{ statusCode: number; body: Record<string, any> }> {
    return request(routes[0], url)
  }
  return { ctx, base, root, store, sessionId, callTool, sessionState, rootState, requestState, graphId: workspaceGraphId([rootId(root)]) }
}

describe('panel session activity telemetry', () => {
  it('reports zero calls before execution, records actual codegraph and codegraph_index calls, and omits activity for root requests', async () => {
    const t = await setup()
    const before = await t.sessionState()
    expect(before.indexed).toBe(false)
    expect(before.activity).toEqual({
      totalCalls: 0, queryCalls: 0, indexCalls: 0, failedCalls: 0, inFlightCalls: 0,
      lastCallAt: null, lastTool: null, lastOperation: null, calls: [],
    })

    const status = await t.callTool('codegraph', { operation: 'status' })
    expect(status.isError).toBe(false)
    const afterQuery = await t.sessionState()
    expect(afterQuery.activity).toMatchObject({
      totalCalls: 1, queryCalls: 1, indexCalls: 0, failedCalls: 0, inFlightCalls: 0,
      lastTool: 'codegraph', lastOperation: 'status',
    })
    expect(afterQuery.activity.calls).toHaveLength(1)
    expect(afterQuery.activity.calls[0]).toMatchObject({
      tool: 'codegraph', operation: 'status', ok: true, background: false,
    })

    const indexed = await t.callTool('codegraph_index', {})
    expect(indexed.isError).toBe(false)
    const afterIndex = await t.sessionState()
    expect(afterIndex.indexed).toBe(true)
    expect(afterIndex.activity).toMatchObject({ totalCalls: 2, queryCalls: 1, indexCalls: 1, failedCalls: 0, lastTool: 'codegraph_index', lastOperation: 'index' })
    expect(afterIndex.activity.calls.map((call: any) => [call.tool, call.operation, call.ok])).toEqual([
      ['codegraph_index', 'index', true],
      ['codegraph', 'status', true],
    ])
    expect(afterIndex.activity.calls[0].background).toBe(false)

    const rootState = await t.rootState()
    expect(rootState.ok).toBe(true)
    expect(rootState.indexed).toBe(true)
    expect(rootState.activity).toBeUndefined()
  })

  it('restores history and counts after a host restart and removes the file when the restarted host no longer knows the session', async () => {
    const first = await setup()
    expect((await first.callTool('codegraph', { operation: 'status' })).isError).toBe(false)
    expect((await first.callTool('codegraph_index', {})).isError).toBe(false)
    const before = await first.sessionState()
    expect(before.activity).toMatchObject({ totalCalls: 2, queryCalls: 1, indexCalls: 1, failedCalls: 0, inFlightCalls: 0 })

    const filePath = join(first.base, 'codegraph', 'activity', activityFileName('sess-activity'))
    const persisted = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, any>
    expect(persisted).toMatchObject({ version: 1, sessionId: 'sess-activity', totalCalls: 2, queryCalls: 1, indexCalls: 1, failedCalls: 0 })
    expect(persisted.calls.map((call: any) => [call.tool, call.operation, call.ok])).toEqual([
      ['codegraph_index', 'index', true],
      ['codegraph', 'status', true],
    ])

    await first.ctx.fiber.dispose()
    context = undefined
    // A fresh context over the same DSH_HOME models a host restart: the tracker is new, only the file survived.
    const restarted = await setup({ base: first.base })
    const after = await restarted.sessionState()
    expect(after.indexed).toBe(true)
    expect(after.activity).toMatchObject({ totalCalls: 2, queryCalls: 1, indexCalls: 1, failedCalls: 0, inFlightCalls: 0, lastTool: 'codegraph_index', lastOperation: 'index' })
    expect(after.activity.calls.map((call: any) => [call.tool, call.operation, call.ok])).toEqual(before.activity.calls.map((call: any) => [call.tool, call.operation, call.ok]))
    expect(after.activity.calls).toHaveLength(2)

    await restarted.ctx.fiber.dispose()
    context = undefined
    const listed: unknown[][] = []
    const cleaned = await setup({
      base: first.base,
      registerSession: false,
      sessionQuery: { listSessions: async () => { listed.push([]); return [] } },
    })
    // The authoritative session list answers without this session and no live registry witness exists.
    expect(await waitForMissing(filePath)).toBe(true)
    expect(listed.length).toBeGreaterThanOrEqual(1)
    const gone = await cleaned.requestState(PANEL_ROUTE_PREFIX + '/state?sessionId=' + encodeURIComponent(cleaned.sessionId))
    expect(gone.statusCode).toBe(404)
    expect(gone.body.ok).toBe(false)
    expect(gone.body.activity).toBeUndefined()
  })
})
