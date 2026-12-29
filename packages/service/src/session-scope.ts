/**
 * Session binding to workspace graph scopes (SPEC-2 §4.2-4.4). Pure resolution plus the plugin's
 * own host-only projection of `environment/change`; never reads another plugin's private state.
 * @module @jktantan/dsh-plugin-codegraph-service/session-scope
 */
import type { CodegraphScope } from './workspace.ts'
import { normalizeRootPath, normalizeRoots, resolveWorkspaceStoreDir, scopeForRoots } from './workspace.ts'

/** One registered workspace summary (the slice used for cwd fallback matching). */
export interface WorkspacePort {
  readonly id: string
  readonly defaultEnvironmentId: string
}

/** The slice of `ctx.workspaceRegistry` this package reads, declared structurally. */
export interface WorkspaceRegistryPort {
  get(id: string): { readonly id: string; readonly defaultEnvironmentId: string; readonly sessionIds: readonly string[] } | undefined
  resolveBySession(sessionId: string): WorkspacePort | undefined
  /** All workspaces in registry order; used before a new session is attached. */
  list?(): readonly WorkspacePort[]
  readonly environments: {
    get(id: string): { readonly resources: readonly { readonly kind: string; readonly path: string }[] } | undefined
  }
}

/** Inputs needed to decide a session's graph target. */
export interface SessionScopeInput {
  readonly id: string
  readonly cwd?: string
  readonly origin?: string
  /** Parent session for subagents/messages, whose workspace graph this session shares. */
  readonly parentSession?: string
  /** Optional live Session object for reading the plugin's own projection. */
  readonly session?: unknown
  /** Session header fields when the caller passes a Session-shaped object directly. */
  readonly header?: { readonly cwd?: string; readonly origin?: string; readonly parentSession?: string }
}

/** Why a session landed on its current target. */
export type SessionScopeReason = 'bound' | 'single' | 'unbound' | 'too-large'

/** Resolved target for one session. */
export interface SessionScopeResolution {
  readonly scope: CodegraphScope
  readonly graph?: { readonly graphId: string }
  readonly reason: SessionScopeReason
  readonly environmentId?: string
  readonly pinned: boolean
}

/** One workspace graph currently referenced by at least one pinned session. */
export interface PinnedWorkspaceGraph {
  readonly graphId: string
  readonly roots: readonly string[]
  readonly sessionIds: readonly string[]
}

/** Observable pin lifecycle event, consumed by the watcher manager. */
export type SessionScopeEvent =
  | { readonly type: 'pinned'; readonly sessionId: string; readonly resolution: SessionScopeResolution; readonly previousGraphId?: string }
  | { readonly type: 'released'; readonly sessionId: string; readonly resolution: SessionScopeResolution }

/** Projection state folded from the session log. */
export interface EnvironmentProjectionState {
  readonly environmentId: string | null
}

/** Structural view of the projection handle we consume (no runtime dependency on dsh-session-projection). */
export interface EnvironmentProjectionHandle {
  stateOf(session: unknown): EnvironmentProjectionState | undefined
  dispose(): Promise<void>
}

/** Structural registry port for the host-only projection. */
export interface SessionProjectionRegistryPort {
  register(definition: unknown): Promise<EnvironmentProjectionHandle>
}

/** Structural event surface used by hooks (kept narrow like the tree-sitter package). */
export interface SessionLifecycleContext {
  on(name: string, listener: (...args: any[]) => unknown): () => boolean
}

/** Validate one persisted `codegraph/environment` state, matching the Zod contract structurally. */
export function parseEnvironmentProjectionState(value: unknown): EnvironmentProjectionState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('codegraph/environment state must be an object')
  }
  const environmentId = (value as { environmentId?: unknown }).environmentId
  if (environmentId !== null && (typeof environmentId !== 'string' || environmentId.length === 0)) {
    throw new TypeError('codegraph/environment environmentId must be a non-empty string or null')
  }
  return { environmentId: environmentId as string | null }
}

const ENVIRONMENT_PROJECTION_KEY = 'codegraph/environment'

/** Build the host-only projection definition registered with `ctx.sessionProjections`. */
export function environmentProjectionDefinition(): unknown {
  return {
    key: ENVIRONMENT_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: { parse: parseEnvironmentProjectionState },
    init: (): EnvironmentProjectionState => ({ environmentId: null }),
    apply: (state: EnvironmentProjectionState, event: { readonly type?: unknown; readonly data?: unknown }): EnvironmentProjectionState => {
      if (event.type !== 'environment/change' || typeof event.data !== 'object' || event.data === null) return state
      const id = (event.data as { id?: unknown }).id
      if (typeof id !== 'string' || id.length === 0) return state
      return { environmentId: id }
    },
  }
}

/** Runtime dependencies needed by the resolver/pin store, injected by the service. */
export interface SessionScopeEnvironment {
  readonly registry: () => WorkspaceRegistryPort | undefined
  readonly projectionState: (session: SessionScopeInput) => EnvironmentProjectionState | undefined
  readonly storeDir: () => string
  readonly maxWorkspaceRoots: () => number
}

function cwdScope(cwd: string | undefined, env: SessionScopeEnvironment): CodegraphScope {
  const root = cwd === undefined ? '' : normalizeRootPath(cwd)
  return scopeForRoots([root], env.storeDir())
}

/**
 * Resolve one session's target according to SPEC-2 §4.2. Pure: writes no pin state.
 * @param session - session identity/header values.
 * @param env - registry/projection/store dependencies.
 * @returns the target resolution (always non-throwing; oversized scopes carry reason `too-large`).
 */
export function resolveSessionScope(session: SessionScopeInput, env: SessionScopeEnvironment): SessionScopeResolution {
  const cwd = session.cwd ?? session.header?.cwd
  const registry = env.registry()
  if (registry === undefined || cwd === undefined || cwd.trim() === '') {
    return { scope: cwdScope(cwd, env), reason: 'single', pinned: false }
  }
  const workspace = workspaceForSession(registry, session, cwd)
  if (workspace === undefined) {
    return { scope: cwdScope(cwd, env), reason: 'unbound', pinned: false }
  }
  const environmentId = workspace.defaultEnvironmentId
  if (registry.get(workspace.id) === undefined || registry.get(workspace.id)?.defaultEnvironmentId !== environmentId) {
    return { scope: cwdScope(cwd, env), reason: 'unbound', environmentId, pinned: false }
  }
  const environment = registry.environments.get(environmentId)
  if (environment === undefined) {
    return { scope: cwdScope(cwd, env), reason: 'unbound', environmentId, pinned: false }
  }
  const directories = environment.resources.filter(resource => resource.kind === 'dir').map(resource => resource.path)
  const roots = normalizeRoots(directories)
  if (roots.length === 0) return { scope: cwdScope(cwd, env), reason: 'single', environmentId, pinned: false }
  const normalizedCwd = normalizeRootPath(cwd)
  if (!roots.includes(normalizedCwd)) {
    return { scope: cwdScope(cwd, env), reason: 'unbound', environmentId, pinned: false }
  }
  const maxRoots = env.maxWorkspaceRoots()
  const scope: CodegraphScope = scopeForRoots(roots, env.storeDir())
  if (roots.length > maxRoots) {
    return { scope, reason: 'too-large', environmentId, pinned: false }
  }
  return { scope, graph: { graphId: scope.graphId }, reason: 'bound', environmentId, pinned: false }
}

/**
 * Find the workspace that owns a session. A new session is attached to its workspace only *after*
 * `agents.createSession` fires `agent/created`, so relying on `resolveBySession` alone made every
 * first pin fall back to a single-root cwd graph (one stray graph per new session). Resolve by
 * session, then by parent session, then by the workspace's default-environment directories: an
 * exact main-directory match first, then any listed directory, both in registry order.
 */
function workspaceForSession(registry: WorkspaceRegistryPort, session: SessionScopeInput, cwd: string): WorkspacePort | undefined {
  const direct = registry.resolveBySession(session.id)
  if (direct !== undefined) return direct
  const parentSession = session.parentSession ?? session.header?.parentSession
  if (parentSession !== undefined) {
    const parent = registry.resolveBySession(parentSession)
    if (parent !== undefined) return parent
  }
  const candidates = registry.list?.()
  if (candidates === undefined || candidates.length === 0) return undefined
  const normalizedCwd = normalizeRootPath(cwd)
  const environmentDirs = (workspace: WorkspacePort): string[] => {
    const environment = registry.environments.get(workspace.defaultEnvironmentId)
    if (environment === undefined) return []
    return environment.resources.filter(resource => resource.kind === 'dir').map(resource => resource.path)
  }
  for (const workspace of candidates) {
    const directories = environmentDirs(workspace)
    if (directories.length > 0 && normalizeRootPath(directories[0]!) === normalizedCwd) return workspace
  }
  for (const workspace of candidates) {
    if (normalizeRoots(environmentDirs(workspace)).includes(normalizedCwd)) return workspace
  }
  return undefined
}

/** Session pin store and graph reference counts. */
export class SessionScopePins {
  private readonly pins = new Map<string, SessionScopeResolution>()
  private readonly listeners = new Set<(event: SessionScopeEvent) => void>()

  /** @returns the current pin for a session, if any. */
  get(sessionId: string): SessionScopeResolution | undefined {
    return this.pins.get(sessionId)
  }

  /** Replace or keep one session's pin; identical targets do not increment any count. */
  pin(sessionId: string, resolution: SessionScopeResolution): SessionScopeResolution {
    const previous = this.pins.get(sessionId)
    const next: SessionScopeResolution = { ...resolution, pinned: true }
    if (previous !== undefined && sameTarget(previous, next)) {
      this.pins.set(sessionId, next)
      return next
    }
    this.pins.set(sessionId, next)
    if (previous !== undefined) this.emit({ type: 'released', sessionId, resolution: previous })
    this.emit({ type: 'pinned', sessionId, resolution: next, ...(previous?.graph?.graphId === undefined ? {} : { previousGraphId: previous.graph.graphId }) })
    return next
  }

  /** Remove one session's pin, if present. */
  release(sessionId: string): void {
    const previous = this.pins.get(sessionId)
    if (previous === undefined) return
    this.pins.delete(sessionId)
    this.emit({ type: 'released', sessionId, resolution: previous })
  }

  /** @returns the workspace graphs referenced by current pins, in first-seen session order. */
  activeGraphs(): PinnedWorkspaceGraph[] {
    const graphs = new Map<string, { graphId: string; roots: readonly string[]; sessionIds: string[] }>()
    for (const [sessionId, resolution] of this.pins) {
      if (resolution.reason !== 'bound' || resolution.graph === undefined) continue
      const graphId = resolution.scope.graphId
      const entry = graphs.get(graphId)
      if (entry === undefined) {
        graphs.set(graphId, { graphId, roots: [...resolution.scope.roots], sessionIds: [sessionId] })
      } else {
        entry.sessionIds.push(sessionId)
      }
    }
    return [...graphs.values()]
  }

  /** Subscribe to pin/release events; returns the disposer. */
  subscribe(listener: (event: SessionScopeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Remove every pin (plugin unload/tests). */
  clear(): void {
    for (const sessionId of [...this.pins.keys()]) this.release(sessionId)
  }

  private emit(event: SessionScopeEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }
}

function sameTarget(left: SessionScopeResolution, right: SessionScopeResolution): boolean {
  if (left.reason !== right.reason) return false
  return left.scope.graphId === right.scope.graphId && left.scope.storeDir === right.scope.storeDir
}

/** Read the store directory from the service config or DSH_HOME. */
export function sessionScopeDependencies(options: {
  readonly registry: () => WorkspaceRegistryPort | undefined
  readonly projectionState: (session: SessionScopeInput) => EnvironmentProjectionState | undefined
  readonly workspaceStoreDir?: string
  readonly maxWorkspaceRoots: number
}): SessionScopeEnvironment {
  return {
    registry: options.registry,
    projectionState: options.projectionState,
    storeDir: () => options.workspaceStoreDir ?? resolveWorkspaceStoreDir(process.env),
    maxWorkspaceRoots: () => options.maxWorkspaceRoots,
  }
}
