/**
 * Service Definition for the code-graph capability seam (`ctx.codegraph`), including multi-root
 * workspace scopes: a graph-store provider
 * registry and per-query, order-independent selection over the normalized graph queries —
 * search, node, callers, callees, impact, trace, outline, symbol_at, unresolved, changed, tests,
 * overview, files, and status — plus a separate graph-indexer
 * provider registry that builds or refreshes a graph on explicit request.
 *
 * A store reserves a branded id at registration and declares which project roots it can serve
 * through {@link CodegraphStoreProvider.indexes}. Selection asks every registered store per query
 * and requires exactly one claimant, so registration and hot-reload order never change routing;
 * zero claimants and several claimants are both loud failures rather than a silent pick. The seam
 * carries no source text and performs no filesystem access: retrieving a declaration's code composes
 * a graph query with a `ctx.fs` read in the consumer, which is the only role that can reach a remote
 * workspace's files.
 *
 * An indexer follows the same one-claimant reservation rule, but {@link CodegraphService.index} is
 * never called from {@link CodegraphService.query}: indexing is a caller-initiated, potentially
 * multi-minute operation, and `query` stays read-only so a store never hides a build behind a call the
 * model expects to return quickly.
 * @module @jktantan/dsh-plugin-codegraph-service
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { CodegraphIndexerId, CodegraphStoreId } from './brand.ts'
import type {
  CodegraphIndexer,
  CodegraphIndexReport,
  CodegraphQueryContext,
  CodegraphQueryOptions,
  CodegraphRequest,
  CodegraphResultFor,
  CodegraphService,
  CodegraphStoreProvider,
} from './types.ts'
import type { CodegraphScope } from './workspace.ts'
import type {
  EnvironmentProjectionHandle,
  EnvironmentProjectionState,
  PinnedWorkspaceGraph,
  SessionLifecycleContext,
  SessionProjectionRegistryPort,
  SessionScopeEvent,
  SessionScopeInput,
  SessionScopeResolution,
  WorkspaceRegistryPort,
} from './session-scope.ts'
import {
  SessionScopePins,
  environmentProjectionDefinition,
  resolveSessionScope as resolveSessionScopeFor,
  sessionScopeDependencies,
} from './session-scope.ts'
import {
  normalizeRoots,
  resolveRootSelector,
  scopeForRoots,
  rootId,
  rootLabels,
  resolveWorkspaceStoreDir,
} from './workspace.ts'
import { gcWorkspaceGraphs as runWorkspaceGc, touchLastUsed } from './workspace-store.ts'
import type { WorkspaceGcResult } from './workspace-store.ts'

export { assertNever } from './assert.ts'
export {
  normalizeRootPath,
  normalizeRoots,
  resolveActivitySessionsDir,
  resolveActivityStoreDir,
  resolveRootSelector,
  resolveWorkspaceStoreDir,
  rootId,
  rootLabels,
  scopeForRoots,
  workspaceGraphId,
  workspaceGraphPaths,
} from './workspace.ts'
export type {
  CodegraphScope,
  WorkspaceGraphPaths,
  WorkspaceRootRef,
} from './workspace.ts'
export { RootGate, rootGate } from './root-gate.ts'
export {
  gcWorkspaceGraphs,
  isTrustedWorkspaceManifest,
  readManifest,
  touchLastUsed,
  WORKSPACE_MANIFEST_FILENAME,
  WORKSPACE_MANIFEST_FORMAT,
  writeManifestAtomic,
} from './workspace-store.ts'
export type {
  WorkspaceGcFailure,
  WorkspaceGcOptions,
  WorkspaceGcResult,
  WorkspaceManifest,
  WorkspaceManifestRoot,
  WorkspaceStoreFs,
} from './workspace-store.ts'
export {
  environmentProjectionDefinition,
  parseEnvironmentProjectionState,
  resolveSessionScope,
  SessionScopePins,
  sessionScopeDependencies,
} from './session-scope.ts'
export type {
  EnvironmentProjectionHandle,
  EnvironmentProjectionState,
  PinnedWorkspaceGraph,
  SessionLifecycleContext,
  SessionProjectionRegistryPort,
  SessionScopeEvent,
  SessionScopeInput,
  SessionScopeReason,
  SessionScopeResolution,
  WorkspaceRegistryPort,
} from './session-scope.ts'
export {
  DATABASE_FILENAME,
  DATABASE_RELATIVE_PATH,
  EXTRACTION_CACHE_FILENAME,
  EXTRACTION_CACHE_RELATIVE_PATH,
  GRAPH_DIRECTORY,
  INDEX_FAILURE_FILENAME,
  INDEX_STATUS_FILENAME,
  INDEX_WATCH_STATE_FILENAME,
  LEGACY_DATABASE_FILENAME,
  LEGACY_GRAPH_DIRECTORY,
  graphPaths,
} from './layout.ts'
export type { GraphLayout, GraphPaths } from './layout.ts'
export { INDEX_FAILURE_RELATIVE_PATH, INDEX_STATUS_RELATIVE_PATH, INDEX_WATCH_STATE_RELATIVE_PATH } from './status.ts'
export type { IndexEngineUsage, IndexFailureFile, IndexStatusFile, IndexStatusWorkspaceScope, IndexWatchStateFile } from './status.ts'
export { CodegraphIndexerId, CodegraphNodeId, CodegraphStoreId } from './brand.ts'
export type {
  SqlDialect,
  CodegraphCalleesRequest,
  CodegraphCallersRequest,
  CodegraphChangedFile,
  CodegraphChangedRequest,
  CodegraphReviewFile,
  CodegraphReviewRequest,
  CodegraphReviewResult,
  CodegraphReviewSpan,
  CodegraphReviewFileResult,
  CodegraphChangedResult,
  CodegraphConfigBinding,
  CodegraphConfigDefinition,
  CodegraphConfigGap,
  CodegraphConfigGapKind,
  CodegraphConfigKey,
  CodegraphConfigRequest,
  CodegraphConfigResult,
  CodegraphConfigSource,
  CodegraphConfigSourceOrigin,
  CodegraphUnmatchedConfigReference,
  CodegraphEdge,
  CodegraphExplainRequest,
  CodegraphExplainResult,
  CodegraphMappingRequest,
  CodegraphMappingResult,
  CodegraphMappingGap,
  CodegraphTableMapping,
  CodegraphColumnMapping,
  CodegraphColumnFieldMapping,
  CodegraphTableEntityMapping,
  CodegraphFile,
  CodegraphFileIssue,
  CodegraphFileIssueReason,
  CodegraphFilesRequest,
  CodegraphFilesResult,
  CodegraphImpactEntry,
  CodegraphImpactRequest,
  CodegraphImpactResult,
  CodegraphImpactSite,
  CodegraphIndexer,
  CodegraphIndexReport,
  CodegraphNode,
  CodegraphNodeRequest,
  CodegraphNodeResult,
  CodegraphOperation,
  CodegraphOutlineRequest,
  CodegraphOutlineResult,
  CodegraphQueryContext,
  CodegraphQueryOptions,
  CodegraphOverviewHub,
  CodegraphOverviewModule,
  CodegraphOverviewRequest,
  CodegraphOverviewResult,
  CodegraphOverviewTests,
  CodegraphRelation,
  CodegraphRelationsResult,
  CodegraphRequest,
  CodegraphRequestBase,
  CodegraphRisk,
  CodegraphResult,
  CodegraphResultFor,
  CodegraphSearchRequest,
  CodegraphSearchResult,
  CodegraphService,
  CodegraphStatusRequest,
  CodegraphStatusResult,
  CodegraphStoreProvider,
  CodegraphSymbolAtRequest,
  CodegraphSymbolAtResult,
  CodegraphSymbolScope,
  CodegraphTestsRequest,
  CodegraphTestsResult,
  CodegraphTraceHop,
  CodegraphTraceRequest,
  CodegraphTraceResult,
  CodegraphUnresolvedRequest,
  CodegraphUnresolvedResult,
  CodegraphUnresolvedSite,
  CodegraphScopeInfo,
  WorkspaceRootCoverage,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    codegraph: CodegraphService
  }
}

/**
 * Structured code-graph failure. Extends {@link HarnessError} with a stable `code`
 * (`CODEGRAPH_INVALID_PROVIDER`, `CODEGRAPH_CONFLICT`, `CODEGRAPH_UNAVAILABLE`,
 * `CODEGRAPH_UNSUPPORTED_FORMAT`, `CODEGRAPH_MALFORMED_INDEX`, `CODEGRAPH_DISPOSED`,
 * `CODEGRAPH_NO_INDEXER`, …) that callers route on instead of parsing `message`.
 */
export class CodegraphError extends HarnessError {}

/** Normalize an aborted signal/deadline into the service's structured cancellation error. */
function queryAbortError(signal: AbortSignal | undefined): CodegraphError | undefined {
  if (signal === undefined || !signal.aborted) return undefined
  const reason: unknown = signal.reason
  if (reason instanceof CodegraphError) return reason
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new CodegraphError('the code graph query timed out', 'CODEGRAPH_TIMEOUT', { cause: reason })
  }
  return new CodegraphError('the code graph query was cancelled', 'CODEGRAPH_CANCELLED', { cause: reason })
}


export interface CodegraphConfig {
  /** Deployment-level root for v5 workspace graphs. Defaults to $DSH_HOME/codegraph/workspaces. */
  readonly workspaceStoreDir?: string
  /** Maximum roots accepted in one workspace scope (default 8); larger scopes fail loudly. */
  readonly maxWorkspaceRoots?: number
  /** Maximum unprotected v5 workspace graphs kept by GC (default 8). */
  readonly maxWorkspaceGraphs?: number
  /** Age after which an unprotected workspace graph becomes garbage (default 30 days). */
  readonly workspaceGraphTtlMs?: number
  /** Shared candidate-file cap for automatic multi-root indexing (default 8000). */
  readonly autoIndexMaxFiles?: number
}

export const DEFAULT_MAX_WORKSPACE_ROOTS = 8
export const DEFAULT_MAX_WORKSPACE_GRAPHS = 8
export const DEFAULT_WORKSPACE_GRAPH_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_AUTO_INDEX_MAX_FILES = 8000
export interface WorkspaceStoreOptions {
  readonly storeDir: string
  readonly maxWorkspaceRoots: number
  readonly maxWorkspaceGraphs: number
  readonly workspaceGraphTtlMs: number
  readonly autoIndexMaxFiles: number
}

/**
 * The declaration categories the on-disk graph format defines. A store may return a kind absent from
 * this list when a newer indexer wrote the graph; consumers treat `kind` as data and use this array
 * only to describe or filter the known vocabulary.
 */
export const NODE_KINDS = [
  'file',
  'module',
  'class',
  'struct',
  'interface',
  'trait',
  'protocol',
  'function',
  'method',
  'property',
  'field',
  'variable',
  'constant',
  'enum',
  'enum_member',
  'event',
  'error',
  'modifier',
  'type_alias',
  'namespace',
  'parameter',
  'import',
  'export',
  'route',
  'component',
  'config_key',
] as const

/**
 * The relationship categories the on-disk graph format defines. Open for the same reason as
 * {@link NODE_KINDS}.
 */
export const EDGE_KINDS = [
  'contains',
  'calls',
  'imports',
  'exports',
  'extends',
  'implements',
  'references',
  'type_of',
  'returns',
  'instantiates',
  'overrides',
  'decorates',
] as const

/**
 * The source languages the on-disk graph format labels files with. Open for the same reason as
 * {@link NODE_KINDS}.
 */
export const LANGUAGES = [
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'python',
  'go',
  'rust',
  'java',
  'c',
  'cpp',
  'csharp',
  'php',
  'ruby',
  'swift',
  'kotlin',
  'dart',
  'svelte',
  'vue',
  'liquid',
  'pascal',
  'scala',
  'lua',
  'luau',
  'solidity',
  'bash',
  'rescript',
  'objc',
  'yaml',
  'twig',
  'xml',
  'properties',
  'unknown',
] as const

/**
 * `ctx.codegraph`. Holds the store reservations; selection reads them per query so a store that
 * unloads mid-session stops serving without leaving a stale route behind.
 */
export class Codegraph extends Service implements CodegraphService {
  private readonly stores = new Map<CodegraphStoreId, CodegraphStoreProvider>()
  private readonly indexers = new Map<CodegraphIndexerId, CodegraphIndexer>()
  private readonly workspaceConfig: CodegraphConfig
  private readonly sessionPins = new SessionScopePins()
  private environmentProjection: EnvironmentProjectionHandle | undefined
  private sessionHooksAttached = false
  private readonly lastUsageTouch = new Map<string, number>()

  constructor(ctx: Context, config: CodegraphConfig = {}) {
    super(ctx, 'codegraph')
    this.workspaceConfig = config
    this.attachSessionScopeHooks()
    this.ctx.effect(() => () => {
      const projection = this.environmentProjection
      this.environmentProjection = undefined
      if (projection !== undefined) void projection.dispose()
      this.sessionPins.clear()
    }, 'codegraph.sessionProjection')
  }

  /** Install the host-only `codegraph/environment` projection once its optional service is available. */
  protected async [Service.init](): Promise<void> {
    this.attachSessionScopeHooks()
    const registry = this.service<SessionProjectionRegistryPort>('sessionProjections')
    if (registry !== undefined) {
      await this.registerEnvironmentProjection(registry)
      return
    }
    this.ctx.inject(['sessionProjections'], (child) => {
      const provided = (child as unknown as { get(name: string): unknown }).get('sessionProjections') as SessionProjectionRegistryPort | undefined
      if (provided !== undefined) void this.registerEnvironmentProjection(provided)
    })
  }

  private async registerEnvironmentProjection(registry: SessionProjectionRegistryPort): Promise<void> {
    try {
      const handle = await registry.register(environmentProjectionDefinition())
      this.environmentProjection = handle
    } catch {
      // An unavailable/duplicate optional projection must never prevent the tools from loading;
      // resolution then falls back to the workspace registry's default environment.
    }
  }

  private service<T>(name: string): T | undefined {
    return (this.ctx as unknown as { get(name: string): unknown }).get(name) as T | undefined
  }

  private workspaceRegistry(): WorkspaceRegistryPort | undefined {
    return this.service<WorkspaceRegistryPort>('workspaceRegistry')
  }

  private environmentProjectionState(session: SessionScopeInput): EnvironmentProjectionState | undefined {
    try {
      return this.environmentProjection?.stateOf(session.session ?? session)
    } catch {
      return undefined
    }
  }

  private sessionEnvironment(): ReturnType<typeof sessionScopeDependencies> {
    return sessionScopeDependencies({
      registry: () => this.workspaceRegistry(),
      projectionState: session => this.environmentProjectionState(session),
      ...(this.workspaceConfig.workspaceStoreDir === undefined ? {} : { workspaceStoreDir: this.workspaceConfig.workspaceStoreDir }),
      maxWorkspaceRoots: this.workspaceConfig.maxWorkspaceRoots ?? DEFAULT_MAX_WORKSPACE_ROOTS,
    })
  }

  /** Resolve a session's graph target without writing any pin state. */
  resolveSessionScope(session: SessionScopeInput): SessionScopeResolution {
    return resolveSessionScopeFor(session, this.sessionEnvironment())
  }

  /** Resolve and record a session's target for the current turn. */
  pinSessionScope(session: SessionScopeInput): SessionScopeResolution {
    return this.sessionPins.pin(session.id, this.resolveSessionScope(session))
  }

  /** Read the current pin, or undefined when the caller must resolve freshly. */
  pinnedSessionScope(sessionId: string): SessionScopeResolution | undefined {
    return this.sessionPins.get(sessionId)
  }

  /** Drop one session's pin and release its graph reference. */
  releaseSessionScope(sessionId: string): void {
    this.sessionPins.release(sessionId)
  }

  /** Subscribe to pin/release events for the workspace watcher manager. */
  subscribeSessionScope(listener: (event: SessionScopeEvent) => void): () => void {
    return this.sessionPins.subscribe(listener)
  }

  /** Workspace graphs currently referenced by pinned sessions. */
  pinnedWorkspaceGraphs(): readonly PinnedWorkspaceGraph[] {
    return this.sessionPins.activeGraphs()
  }

  /** Install lifecycle hooks once; called automatically when the service loads. */
  attachSessionScopeHooks(): () => void {
    if (this.sessionHooksAttached) return () => {}
    this.sessionHooksAttached = true
    const lifecycle = this.ctx as unknown as SessionLifecycleContext
    const inputOf = (agent: unknown): SessionScopeInput | undefined => {
      const value = agent as { id?: unknown; session?: { id?: unknown; header?: { id?: unknown; cwd?: unknown; origin?: unknown; parentSession?: unknown } } } | undefined
      const session = value?.session
      if (session === undefined || session === null) return undefined
      const id = typeof session.id === 'string' ? session.id : typeof session.header?.id === 'string' ? session.header.id : undefined
      if (id === undefined) return undefined
      return {
        id,
        ...(typeof session.header?.cwd === 'string' ? { cwd: session.header.cwd } : {}),
        ...(typeof session.header?.origin === 'string' ? { origin: session.header.origin } : {}),
        ...(typeof session.header?.parentSession === 'string' ? { parentSession: session.header.parentSession } : {}),
        session,
      }
    }
    const sessionIdOf = (session: unknown): string | undefined => {
      const value = session as { id?: unknown; header?: { id?: unknown } } | undefined
      if (typeof value?.id === 'string') return value.id
      return typeof value?.header?.id === 'string' ? value.header.id : undefined
    }
    lifecycle.on('agent/created', (payload: { agent?: unknown }) => {
      const input = inputOf(payload?.agent)
      if (input !== undefined) this.pinSessionScope(input)
      return undefined
    })
    lifecycle.on('agent/pre-step', async (payload: { agent?: unknown; step?: unknown }, next: () => Promise<unknown>) => {
      if (payload?.step === 1) {
        const input = inputOf(payload.agent)
        if (input !== undefined) this.pinSessionScope(input)
      }
      return await next()
    })
    lifecycle.on('agent/disposed', (payload: { agent?: unknown }) => {
      const agent = payload?.agent as { id?: unknown; session?: unknown } | undefined
      const id = sessionIdOf(agent?.session) ?? (typeof agent?.id === 'string' ? agent.id : undefined)
      if (id !== undefined) this.releaseSessionScope(id)
    })
    lifecycle.on('session/disposed', (session: unknown) => {
      const id = sessionIdOf(session)
      if (id !== undefined) this.releaseSessionScope(id)
    })
    return () => {}
  }

  private resolveStoreDir(): string {
    return this.workspaceConfig.workspaceStoreDir ?? resolveWorkspaceStoreDir(process.env)
  }

  /** Effective deployment-level limits shared by the tree-sitter workspace runtime. */
  workspaceStoreOptions(): WorkspaceStoreOptions {
    return {
      storeDir: this.resolveStoreDir(),
      maxWorkspaceRoots: this.workspaceConfig.maxWorkspaceRoots ?? DEFAULT_MAX_WORKSPACE_ROOTS,
      maxWorkspaceGraphs: this.workspaceConfig.maxWorkspaceGraphs ?? DEFAULT_MAX_WORKSPACE_GRAPHS,
      workspaceGraphTtlMs: this.workspaceConfig.workspaceGraphTtlMs ?? DEFAULT_WORKSPACE_GRAPH_TTL_MS,
      autoIndexMaxFiles: this.workspaceConfig.autoIndexMaxFiles ?? DEFAULT_AUTO_INDEX_MAX_FILES,
    }
  }

  /** Delete expired or least-recently-used unclaimed v5 workspace graphs; never touches v4 roots. */
  async gcWorkspaceGraphs(protectedGraphIds: Iterable<string> = [], now: number = Date.now()): Promise<WorkspaceGcResult> {
    const options = this.workspaceStoreOptions()
    return runWorkspaceGc({
      base: options.storeDir,
      protectedGraphIds,
      now,
      ttlMs: options.workspaceGraphTtlMs,
      maxGraphs: options.maxWorkspaceGraphs,
    })
  }

  private noteWorkspaceQuery(scope: CodegraphScope | undefined): void {
    if (scope === undefined) return
    const now = Date.now()
    const last = this.lastUsageTouch.get(scope.graphId)
    if (last !== undefined && now - last < 60 * 60 * 1000) return
    this.lastUsageTouch.set(scope.graphId, now)
    void touchLastUsed(scope.storeDir, scope.graphId, now).catch(() => undefined)
  }

  private scopeFromRoots(inputRoots: readonly string[]): CodegraphScope {
    if (!Array.isArray(inputRoots) || inputRoots.length === 0) {
      throw new CodegraphError('a workspace scope requires at least one root', 'CODEGRAPH_INVALID_REQUEST')
    }
    const roots = normalizeRoots(inputRoots)
    const maxRoots = this.workspaceConfig.maxWorkspaceRoots ?? DEFAULT_MAX_WORKSPACE_ROOTS
    if (roots.length > maxRoots) {
      throw new CodegraphError(`workspace has ${roots.length} roots, exceeding maxWorkspaceRoots=${maxRoots}`, 'CODEGRAPH_WORKSPACE_TOO_LARGE')
    }
    return scopeForRoots(roots, this.resolveStoreDir())
  }

  registerStore(provider: CodegraphStoreProvider): () => void {
    const id = provider.id
    if (id.trim() === '') {
      throw new CodegraphError('a code-graph store id must be a non-empty string', 'CODEGRAPH_INVALID_PROVIDER')
    }
    if (this.stores.has(id)) {
      throw new CodegraphError(`a code-graph store with id "${id}" is already registered`, 'CODEGRAPH_CONFLICT')
    }

    const dispose = this.ctx.effect(function* (this: Codegraph) {
      this.stores.set(id, provider)
      yield () => {
        this.stores.delete(id)
      }
    }.bind(this), 'codegraph.registerStore()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is synchronous
    // fire-and-forget — discard the (always-resolved) promise.
    return () => void dispose()
  }

  registerIndexer(provider: CodegraphIndexer): () => void {
    const id = provider.id
    if (id.trim() === '') {
      throw new CodegraphError('a code-graph indexer id must be a non-empty string', 'CODEGRAPH_INVALID_PROVIDER')
    }
    if (this.indexers.has(id)) {
      throw new CodegraphError(`a code-graph indexer with id "${id}" is already registered`, 'CODEGRAPH_CONFLICT')
    }

    const dispose = this.ctx.effect(function* (this: Codegraph) {
      this.indexers.set(id, provider)
      yield () => {
        this.indexers.delete(id)
      }
    }.bind(this), 'codegraph.registerIndexer()')
    return () => void dispose()
  }

  private normalizeScope(scope: CodegraphScope): CodegraphScope {
    const maxRoots = this.workspaceConfig.maxWorkspaceRoots ?? DEFAULT_MAX_WORKSPACE_ROOTS
    if (!Array.isArray(scope.roots) || scope.roots.length === 0) {
      throw new CodegraphError('a workspace scope requires at least one root', 'CODEGRAPH_INVALID_REQUEST')
    }
    const roots = normalizeRoots(scope.roots)
    if (roots.length > maxRoots) {
      throw new CodegraphError(`workspace has ${roots.length} roots, exceeding maxWorkspaceRoots=${maxRoots}`, 'CODEGRAPH_WORKSPACE_TOO_LARGE')
    }
    const storeDir = this.workspaceConfig.workspaceStoreDir ?? scope.storeDir ?? this.resolveStoreDir()
    return scopeForRoots(roots, storeDir)
  }

  private normalizeTarget(target: string | CodegraphScope): string | CodegraphScope {
    if (typeof target === 'string') {
      if (target.trim() === '') throw new CodegraphError('projectRoot must be a non-empty absolute path', 'CODEGRAPH_ROOT_REQUIRED')
      return scopeForRoots([target], this.resolveStoreDir())
    }
    return this.normalizeScope(target)
  }

  private describeTarget(target: string | CodegraphScope): string {
    return typeof target === 'string' ? target : `graph ${target.graphId}`
  }

  private scopeRequest(request: CodegraphRequest): CodegraphRequest {
    const hasRoots = request.roots !== undefined
    if (hasRoots && request.projectRoot !== undefined) {
      throw new CodegraphError('projectRoot and roots are mutually exclusive', 'CODEGRAPH_INVALID_REQUEST')
    }
    let scope: CodegraphScope
    if (request.scope !== undefined) scope = this.normalizeScope(request.scope)
    else if (hasRoots) scope = this.scopeFromRoots(request.roots as readonly string[])
    else {
      if (typeof request.projectRoot !== 'string' || request.projectRoot.trim() === '') {
        throw new CodegraphError('a query requires projectRoot or roots', 'CODEGRAPH_ROOT_REQUIRED')
      }
      scope = scopeForRoots([request.projectRoot], this.resolveStoreDir())
    }
    const root = scope.roots[0]!
    let selectedRoot = request.root
    if (selectedRoot !== undefined) {
      const refs = scope.roots.map(path => ({ rootId: rootId(path), path, label: '' }))
      const labels = rootLabels(refs.map(ref => ({ rootId: ref.rootId, path: ref.path })))
      const withLabels = refs.map(ref => ({ ...ref, label: labels.get(ref.rootId) ?? ref.rootId }))
      const resolved = resolveRootSelector(withLabels, selectedRoot)
      if (resolved === null) throw new CodegraphError(`root selector "${selectedRoot}" is ambiguous`, 'CODEGRAPH_ROOT_AMBIGUOUS')
      if (resolved === undefined) throw new CodegraphError(`root selector "${selectedRoot}" does not match a workspace root`, 'CODEGRAPH_ROOT_REQUIRED')
      selectedRoot = resolved
    }
    return {
      ...request,
      projectRoot: root,
      roots: [...scope.roots],
      ...(selectedRoot !== undefined ? { root: selectedRoot } : {}),
      scope,
    } as CodegraphRequest
  }

  async available(target: string | CodegraphScope, signal?: AbortSignal): Promise<boolean> {
    const normalized = this.normalizeTarget(target)
    const candidates = [...this.stores.values()]
    const claims = await Promise.all(candidates.map(store => store.indexes(normalized, signal)))
    return claims.some(Boolean)
  }

  async index(target: string | CodegraphScope, signal?: AbortSignal): Promise<CodegraphIndexReport> {
    const normalized = this.normalizeTarget(target)
    const indexer = await this.selectIndexer(normalized, signal)
    return indexer.index(normalized, signal)
  }

  isGraphBuilding(graphId: string): boolean {
    for (const indexer of this.indexers.values()) {
      if (indexer.isBuilding?.(graphId) === true) return true
    }
    return false
  }

  async query<R extends CodegraphRequest>(request: R, signalOrOptions?: AbortSignal | CodegraphQueryOptions): Promise<CodegraphResultFor<R>> {
    const normalized = this.scopeRequest(request) as R
    const scope = normalized.scope!
    const target: CodegraphScope = scope
    const options: CodegraphQueryOptions | undefined = signalOrOptions === undefined || signalOrOptions instanceof AbortSignal
      ? undefined
      : signalOrOptions
    const external = signalOrOptions instanceof AbortSignal ? signalOrOptions : options?.signal
    let signal: AbortSignal | undefined = external
    let context: CodegraphQueryContext | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let linkedAbort: (() => void) | undefined
    let controller: AbortController | undefined
    if (options?.timeoutMs !== undefined) {
      controller = new AbortController()
      const timeoutMs = options.timeoutMs
      const deadline = Date.now() + Math.max(0, timeoutMs)
      context = { deadline }
      signal = controller.signal
      const timeoutError = (): CodegraphError => new CodegraphError(`the code graph query timed out after ${String(timeoutMs)} ms`, 'CODEGRAPH_TIMEOUT')
      if (deadline <= Date.now()) controller.abort(timeoutError())
      else {
        timeoutTimer = setTimeout(() => { controller?.abort(timeoutError()) }, Math.max(0, deadline - Date.now()))
        timeoutTimer.unref?.()
      }
      if (external !== undefined) {
        linkedAbort = () => { controller?.abort(external.reason) }
        if (external.aborted) linkedAbort()
        else external.addEventListener('abort', linkedAbort, { once: true })
      }
    }
    try {
      const preAborted = queryAbortError(signal)
      if (preAborted !== undefined) throw preAborted
      const store = await this.select(target, signal)
      const postSelectAborted = queryAbortError(signal)
      if (postSelectAborted !== undefined) throw postSelectAborted
      // Keep the historical two-argument call for bare signals (stores and spies observe the same
      // arguments); a deadline is forwarded as the store's cancellation context.
      const result = context === undefined
        ? await store.query(normalized, signal)
        : await store.query(normalized, signal, context)
      const lateAbort = queryAbortError(signal)
      if (lateAbort !== undefined) throw lateAbort
      this.noteWorkspaceQuery(scope)
      if (result !== null && typeof result === 'object') {
        const record = result as unknown as Record<string, unknown>
        const missingScope = !('scope' in record) || record['scope'] === undefined
        if (record['kind'] === 'overview') {
          const answerScope = record['scope']
          // A current store returns the real graph scope object; preserve it verbatim, including
          // partial/legacy coverage and unavailable roots.
          if (answerScope !== null && typeof answerScope === 'object') return result
          // An older v5 store returned its symbol filter in `scope` and the real graph scope in the
          // deprecated `workspaceScope` alias. Keep that actual coverage rather than synthesising
          // an all-indexed scope.
          const workspaceScope = record['workspaceScope']
          const legacyFilter = typeof answerScope === 'string' ? answerScope : undefined
          const resolvedScope = workspaceScope !== null && typeof workspaceScope === 'object'
            ? workspaceScope
            : legacyFilter !== undefined
              // A legacy v4 single-root answer had only the symbol filter in `scope`; it was served
              // by the read-only legacy adapter and its one root is indexed.
              ? this.legacyScopeInfo(scope)
              : this.scopeInfo(scope)
          const symbolScope = record['symbolScope'] ?? legacyFilter
          return {
            ...record,
            scope: resolvedScope,
            ...(typeof symbolScope === 'string' ? { symbolScope } : {}),
          } as unknown as CodegraphResultFor<R>
        }
        if (missingScope) {
          return { ...record, scope: this.scopeInfo(scope) } as unknown as CodegraphResultFor<R>
        }
      }
      return result
    } catch (error) {
      // A store that surfaces the raw abort reason (or another rejection after the caller gave up)
      // is normalized here, so cancellation/timeout is always a structured CodegraphError.
      const aborted = queryAbortError(signal)
      if (aborted !== undefined) throw aborted
      throw error
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (linkedAbort !== undefined) external?.removeEventListener('abort', linkedAbort)
    }
  }

  private legacyScopeInfo(scope: { graphId: string; roots: readonly string[] }): { kind: 'graph'; graphId: string; legacy: true; roots: { rootId: string; label: string; path: string; coverage: 'indexed' | 'unindexed' | 'unavailable' }[]; partial: boolean } {
    return { ...this.scopeInfo(scope), legacy: true }
  }

  private scopeInfo(scope: { graphId: string; roots: readonly string[] }): { kind: 'graph'; graphId: string; legacy: false; roots: { rootId: string; label: string; path: string; coverage: 'indexed' | 'unindexed' | 'unavailable' }[]; partial: boolean } {
    const labels = rootLabels(scope.roots.map(path => ({ rootId: rootId(path), path })))
    return {
      kind: 'graph',
      graphId: scope.graphId,
      legacy: false,
      roots: scope.roots.map(path => {
        const id = rootId(path)
        return { rootId: id, label: labels.get(id) ?? path, path, coverage: 'indexed' as const }
      }),
      partial: false,
    }
  }

  private async select(target: string | CodegraphScope, signal?: AbortSignal): Promise<CodegraphStoreProvider> {
    const label = this.describeTarget(target)
    const candidates = [...this.stores.values()]
    const claims = await Promise.all(candidates.map(store => store.indexes(target, signal)))
    const claimants = candidates.filter((_, index) => claims[index])
    const [only, rival] = claimants
    if (only === undefined) {
      throw new CodegraphError(`no code-graph store indexes "${label}"`, 'CODEGRAPH_UNAVAILABLE')
    }
    if (rival !== undefined) {
      const ids = claimants.map(store => store.id).join(', ')
      throw new CodegraphError(`several code-graph stores index "${label}": ${ids}`, 'CODEGRAPH_CONFLICT')
    }
    return only
  }

  private async selectIndexer(target: string | CodegraphScope, signal?: AbortSignal): Promise<CodegraphIndexer> {
    const label = this.describeTarget(target)
    const candidates = [...this.indexers.values()]
    const claims = await Promise.all(candidates.map(indexer => indexer.canIndex(target, signal)))
    const claimants = candidates.filter((_, index) => claims[index])
    const [only, rival] = claimants
    if (only === undefined) {
      throw new CodegraphError(`no code-graph indexer can index "${label}"`, 'CODEGRAPH_NO_INDEXER')
    }
    if (rival !== undefined) {
      const ids = claimants.map(indexer => indexer.id).join(', ')
      throw new CodegraphError(`several code-graph indexers can index "${label}": ${ids}`, 'CODEGRAPH_CONFLICT')
    }
    return only
  }
}

export default Codegraph
