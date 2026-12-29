import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import Codegraph from '@jktantan/dsh-plugin-codegraph-service'
import { normalizeRootPath, normalizeRoots, rootId, workspaceGraphId } from '@jktantan/dsh-plugin-codegraph-service'
import type { SessionScopeEvent, WorkspaceRegistryPort } from '@jktantan/dsh-plugin-codegraph-service'

const ROOT_A = join(tmpdir(), 'codegraph-workspace-a')
const ROOT_B = join(tmpdir(), 'codegraph-workspace-b')
const ROOT_C = join(tmpdir(), 'codegraph-workspace-c')
const ROOTS = [ROOT_A, ROOT_B]

interface RegistryState {
  readonly workspace: { id: string; defaultEnvironmentId: string; sessionIds: string[] }
  readonly environment: { resources: { kind: string; path: string }[] }
  readonly sessions: Set<string>
  workspacePresent: boolean
  environmentPresent: boolean
}

function makeRegistry(roots: readonly string[]): { registry: WorkspaceRegistryPort; state: RegistryState } {
  const state: RegistryState = {
    workspace: { id: 'ws-1', defaultEnvironmentId: 'env-1', sessionIds: ['s-1'] },
    environment: { resources: roots.map(path => ({ kind: 'dir', path })) },
    sessions: new Set(['s-1']),
    workspacePresent: true,
    environmentPresent: true,
  }
  const registry: WorkspaceRegistryPort = {
    get: id => state.workspacePresent && id === state.workspace.id ? state.workspace : undefined,
    resolveBySession: id => state.sessions.has(id) && state.workspacePresent ? state.workspace : undefined,
    list: () => state.workspacePresent ? [state.workspace] : [],
    environments: { get: id => state.environmentPresent && id === state.workspace.defaultEnvironmentId ? state.environment : undefined },
  }
  return { registry, state }
}

function input(cwd: string | undefined = ROOT_A, extra: { origin?: string; session?: unknown; parentSession?: string } = {}) {
  return { id: 's-1', ...(cwd === undefined ? {} : { cwd }), ...extra }
}

function graphIdFor(roots: readonly string[]): string {
  return workspaceGraphId(normalizeRoots(roots).map(root => rootId(root)))
}

function makeSession(id: string, header: { cwd?: string; origin?: string }, environmentIds: readonly string[] = []): Session {
  const events = environmentIds.map((env, seq) => ({ seq, type: 'environment/change', data: { id: env } }))
  const sessionId = SessionId(id)
  return {
    id: sessionId,
    header: { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, ...header },
    inheritedEventCount: 0,
    seq: events.length,
    snapshotEvents: () => events,
    eventAt: (seq: number) => events[seq],
  } as unknown as Session
}

async function seam(registry?: WorkspaceRegistryPort, config: Record<string, unknown> = {}, withProjection = true): Promise<Context> {
  const ctx = new Context()
  if (withProjection) {
    await ctx.plugin(SessionDataService, [])
    await ctx.plugin(SessionProjectionRegistry)
  }
  if (registry !== undefined) ctx.provide('workspaceRegistry', registry)
  await ctx.plugin(Codegraph, config)
  return ctx
}

describe('session workspace scope', () => {
  it('falls back to the cwd single root without a workspace registry', async () => {
    const ctx = await seam(undefined, {}, false)
    const result = ctx.codegraph.resolveSessionScope(input())
    expect(result.reason).toBe('single')
    expect(result.scope).toMatchObject({ roots: [normalizeRootPath(ROOT_A)], graphId: graphIdFor([ROOT_A]), storeDir: expect.any(String) })
    expect(result.pinned).toBe(false)
  })

  it('binds a session whose cwd is a stored directory and computes the stable workspace identity', async () => {
    const { registry } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    const result = ctx.codegraph.resolveSessionScope(input())
    const roots = normalizeRoots(ROOTS)
    expect(result.reason).toBe('bound')
    expect(result.scope).toMatchObject({ roots, graphId: graphIdFor(ROOTS), storeDir: expect.any(String) })
    expect(result.graph).toEqual({ graphId: graphIdFor(ROOTS) })
    expect(result.environmentId).toBe('env-1')
    expect(result.pinned).toBe(false)
  })

  it('uses one unified single-root target for a one-directory environment', async () => {
    const { registry } = makeRegistry([ROOT_A])
    const ctx = await seam(registry)
    const result = ctx.codegraph.resolveSessionScope(input())
    expect(result.reason).toBe('bound')
    expect(result.scope).toMatchObject({ roots: [normalizeRootPath(ROOT_A)], graphId: graphIdFor([ROOT_A]), storeDir: expect.any(String) })
    expect(result.environmentId).toBe('env-1')
  })

  it('keeps graphId on reorder and changes it when roots are added or removed', async () => {
    const { registry, state } = makeRegistry([ROOT_A, ROOT_B, ROOT_C])
    const ctx = await seam(registry)
    const first = ctx.codegraph.resolveSessionScope(input())
    state.environment.resources.reverse()
    expect(ctx.codegraph.resolveSessionScope(input()).scope).toMatchObject({ graphId: first.graph?.graphId })
    state.environment.resources.splice(1, 1)
    const removed = ctx.codegraph.resolveSessionScope(input())
    expect(removed.reason).toBe('bound')
    expect(removed.graph?.graphId).not.toBe(first.graph?.graphId)
    expect(removed.scope.roots).toHaveLength(2)
    state.environment.resources.push({ kind: 'dir', path: ROOT_B })
    const added = ctx.codegraph.resolveSessionScope(input())
    expect(added.reason).toBe('bound')
    expect(added.graph?.graphId).toBe(first.graph?.graphId)
  })

  it('fixes a pin within a turn and switches only when the next turn pins', async () => {
    const { registry, state } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    const created = ctx.codegraph.pinSessionScope(input())
    expect(created.pinned).toBe(true)
    expect(created.graph?.graphId).toBe(graphIdFor(ROOTS))
    state.environment.resources.push({ kind: 'dir', path: ROOT_C })
    expect(ctx.codegraph.resolveSessionScope(input()).graph?.graphId).toBe(graphIdFor([ROOT_A, ROOT_B, ROOT_C]))
    expect(ctx.codegraph.pinnedSessionScope('s-1')?.graph?.graphId).toBe(graphIdFor(ROOTS))
    const next = ctx.codegraph.pinSessionScope(input())
    expect(next.pinned).toBe(true)
    expect(next.graph?.graphId).toBe(graphIdFor([ROOT_A, ROOT_B, ROOT_C]))
  })

  it.each([
    ['environment deleted', (state: RegistryState) => { state.environmentPresent = false }],
    ['workspace deleted', (state: RegistryState) => { state.workspacePresent = false }],
    ['cwd is not a listed directory', (state: RegistryState) => { state.environment.resources = [{ kind: 'dir', path: ROOT_B }] }],
  ])('falls back to the cwd single root when %s', async (_name, mutate) => {
    const { registry, state } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    mutate(state)
    const result = ctx.codegraph.resolveSessionScope(input())
    expect(result.reason).toBe('unbound')
    expect(result.scope).toMatchObject({ roots: [normalizeRootPath(ROOT_A)], graphId: graphIdFor([ROOT_A]), storeDir: expect.any(String) })
  })

  it('binds a new session before it is attached to its workspace, so the first pin already uses the shared graph', async () => {
    const { registry, state } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    // agents.createSession fires agent/created before workspace.attachSession adds the session id.
    state.sessions.delete('s-1')
    const beforeAttach = ctx.codegraph.resolveSessionScope(input())
    expect(beforeAttach.reason).toBe('bound')
    expect(beforeAttach.graph?.graphId).toBe(graphIdFor(ROOTS))
    expect(beforeAttach.environmentId).toBe('env-1')
    state.sessions.add('s-1')
    expect(ctx.codegraph.resolveSessionScope(input()).graph?.graphId).toBe(beforeAttach.graph?.graphId)
  })

  it('prefers a workspace whose main directory equals the cwd, then registry order', async () => {
    const other = { id: 'ws-2', defaultEnvironmentId: 'env-2', sessionIds: [] as string[] }
    const first = { id: 'ws-1', defaultEnvironmentId: 'env-1', sessionIds: [] as string[] }
    const environments = new Map<string, { resources: { kind: string; path: string }[] }>([
      ['env-1', { resources: [{ kind: 'dir', path: ROOT_B }, { kind: 'dir', path: ROOT_A }] }],
      ['env-2', { resources: [{ kind: 'dir', path: ROOT_A }] }],
    ])
    const registry: WorkspaceRegistryPort = {
      get: id => id === first.id ? first : id === other.id ? other : undefined,
      resolveBySession: () => undefined,
      list: () => [first, other],
      environments: { get: id => environments.get(id) },
    }
    const ctx = await seam(registry)
    const result = ctx.codegraph.resolveSessionScope({ id: 'new-session', cwd: ROOT_A })
    expect(result.reason).toBe('bound')
    expect(result.environmentId).toBe('env-2')
    expect(result.scope.roots).toEqual([normalizeRootPath(ROOT_A)])
  })

  it('keeps an environment root that is missing on disk in the workspace target', async () => {
    const missing = join(tmpdir(), 'codegraph-workspace-does-not-exist-xyz')
    const { registry } = makeRegistry([ROOT_A, missing])
    const ctx = await seam(registry)
    const result = ctx.codegraph.resolveSessionScope(input())
    expect(result.reason).toBe('bound')
    expect(result.scope.roots).toContain(normalizeRootPath(missing))
  })

  it('reports an oversized environment as too-large without trimming roots', async () => {
    const { registry } = makeRegistry([ROOT_A, ROOT_B, ROOT_C])
    const ctx = await seam(registry, { maxWorkspaceRoots: 2 })
    const result = ctx.codegraph.resolveSessionScope(input())
    expect(result.reason).toBe('too-large')
    expect(result.graph).toBeUndefined()
    expect(result.scope.roots).toHaveLength(3)
  })

  it('shares the workspace graph with an unattached subagent before its session records the environment', async () => {
    const { registry, state } = makeRegistry(ROOTS)
    state.sessions.add('sub-1')
    const ctx = await seam(registry)
    const noEvent = makeSession('sub-1', { cwd: ROOT_A, origin: 'subagent' })
    const beforeEvent = ctx.codegraph.resolveSessionScope({ id: 'sub-1', cwd: ROOT_A, origin: 'subagent', session: noEvent })
    expect(beforeEvent.reason).toBe('bound')
    expect(beforeEvent.graph?.graphId).toBe(graphIdFor(ROOTS))
    const withEvent = makeSession('sub-1', { cwd: ROOT_A, origin: 'subagent' }, ['env-1'])
    const recorded = ctx.codegraph.resolveSessionScope({ id: 'sub-1', cwd: ROOT_A, origin: 'subagent', session: withEvent })
    expect(recorded.reason).toBe('bound')
    expect(recorded.graph?.graphId).toBe(graphIdFor(ROOTS))
  })

  it('inherits the parent workspace for a subagent whose own cwd fallback is unavailable', async () => {
    const { registry, state } = makeRegistry(ROOTS)
    state.sessions.delete('s-1')
    const ctx = await seam(registry)
    const viaField = ctx.codegraph.resolveSessionScope({ id: 'sub-1', cwd: ROOT_A, parentSession: 's-1' })
    expect(viaField.reason).toBe('bound')
    expect(viaField.graph?.graphId).toBe(graphIdFor(ROOTS))
    const viaHeader = ctx.codegraph.resolveSessionScope({ id: 'sub-2', header: { cwd: ROOT_A, origin: 'subagent', parentSession: 's-1' } })
    expect(viaHeader.reason).toBe('bound')
    expect(viaHeader.graph?.graphId).toBe(graphIdFor(ROOTS))
    const withoutList: WorkspaceRegistryPort = {
      get: registry.get,
      resolveBySession: registry.resolveBySession,
      environments: registry.environments,
    }
    state.sessions.add('parent-1')
    const ctxWithoutList = await seam(withoutList)
    const parentOnly = ctxWithoutList.codegraph.resolveSessionScope({ id: 'sub-3', cwd: ROOT_A, parentSession: 'parent-1' })
    expect(parentOnly.reason).toBe('bound')
    expect(parentOnly.graph?.graphId).toBe(graphIdFor(ROOTS))
  })

  it('keeps the workspace default graph even when the session log recorded an older environment', async () => {
    const { registry, state } = makeRegistry(ROOTS)
    state.workspace.defaultEnvironmentId = 'env-2'
    const ctx = await seam(registry)
    const session = makeSession('s-1', { cwd: ROOT_A }, ['env-1'])
    const result = ctx.codegraph.resolveSessionScope({ id: 's-1', cwd: ROOT_A, session })
    expect(result.reason).toBe('bound')
    expect(result.environmentId).toBe('env-2')
    expect(result.graph?.graphId).toBe(graphIdFor(ROOTS))
    const fallback = ctx.codegraph.resolveSessionScope(input())
    // Without a session log the ordinary fallback takes the current workspace default.
    expect(fallback.reason).toBe('bound')
    expect(fallback.environmentId).toBe('env-2')
  })

  it('still resolves by registry fallback when the projection service is absent', async () => {
    const { registry } = makeRegistry(ROOTS)
    const ctx = await seam(registry, {}, false)
    const result = ctx.codegraph.resolveSessionScope(input())
    expect(result.reason).toBe('bound')
    expect(result.graph?.graphId).toBe(graphIdFor(ROOTS))
  })
})

describe('session workspace pin lifecycle', () => {
  it('does not increment a graph reference for the same target pinned twice', async () => {
    const { registry } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    const events: SessionScopeEvent[] = []
    ctx.codegraph.subscribeSessionScope(event => events.push(event))
    ctx.codegraph.pinSessionScope(input())
    ctx.codegraph.pinSessionScope(input())
    expect(ctx.codegraph.pinnedWorkspaceGraphs()).toEqual([
      { graphId: graphIdFor(ROOTS), roots: normalizeRoots(ROOTS), sessionIds: ['s-1'] },
    ])
    expect(events.filter(event => event.type === 'pinned')).toHaveLength(1)
  })

  it('releases the old graph and notifies subscribers when switching or disposing', async () => {
    const { registry, state: registryState } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    const events: SessionScopeEvent[] = []
    ctx.codegraph.subscribeSessionScope(event => events.push(event))
    ctx.codegraph.pinSessionScope(input())
    registryState.environment.resources.push({ kind: 'dir', path: ROOT_C })
    ctx.codegraph.pinSessionScope(input())
    expect(ctx.codegraph.pinnedWorkspaceGraphs().map(graph => graph.graphId)).toEqual([graphIdFor([ROOT_A, ROOT_B, ROOT_C])])
    ctx.codegraph.releaseSessionScope('s-1')
    expect(ctx.codegraph.pinnedWorkspaceGraphs()).toEqual([])
    expect(ctx.codegraph.pinnedSessionScope('s-1')).toBeUndefined()
    expect(events.map(event => event.type)).toEqual(['pinned', 'released', 'pinned', 'released'])
  })

  it('pins from agent/created and pins on the first pre-step only', async () => {
    const { registry, state: registryState } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    const session = makeSession('s-1', { cwd: ROOT_A })
    const agent = { id: 's-1', session }
    const events = ctx as unknown as { emit(name: string, ...args: unknown[]): void; waterfall(name: string, ...args: unknown[]): unknown }
    events.emit('agent/created', { agent, source: 'user' })
    expect(ctx.codegraph.pinnedSessionScope('s-1')?.graph?.graphId).toBe(graphIdFor(ROOTS))
    ctx.codegraph.releaseSessionScope('s-1')
    const next = vi.fn(async () => 'next')
    await events.waterfall('agent/pre-step', { agent, step: 2 }, next)
    expect(next).toHaveBeenCalled()
    expect(ctx.codegraph.pinnedSessionScope('s-1')).toBeUndefined()
    await events.waterfall('agent/pre-step', { agent, step: 1 }, next)
    expect(ctx.codegraph.pinnedSessionScope('s-1')?.graph?.graphId).toBe(graphIdFor(ROOTS))
    expect(next).toHaveBeenCalledTimes(2)
    registryState.environment.resources.push({ kind: 'dir', path: ROOT_C })
    await events.waterfall('agent/pre-step', { agent, step: 2 }, next)
    expect(ctx.codegraph.pinnedSessionScope('s-1')?.graph?.graphId).toBe(graphIdFor(ROOTS))
  })

  it('releases pins on agent/disposed and session/disposed', async () => {
    const { registry } = makeRegistry(ROOTS)
    const ctx = await seam(registry)
    const session = makeSession('s-1', { cwd: ROOT_A })
    const agent = { id: 's-1', session }
    const events = ctx as unknown as { emit(name: string, ...args: unknown[]): void }
    ctx.codegraph.pinSessionScope(input())
    events.emit('agent/disposed', { agent })
    expect(ctx.codegraph.pinnedSessionScope('s-1')).toBeUndefined()
    ctx.codegraph.pinSessionScope(input())
    events.emit('session/disposed', session)
    expect(ctx.codegraph.pinnedSessionScope('s-1')).toBeUndefined()
  })
})
