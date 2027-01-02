/** Multi-root workspace runtime (SPEC-2 T11): shared in-flight builds, session-refcounted watchers, automatic freshness indexing and v5 GC triggers. */
import { readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { extname } from 'node:path'
import { rootGate, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphIndexReport, CodegraphScope, IndexWatchStateFile } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceFailure } from './workspace-index.ts'
import { cleanStaleWorkspaceData, hasStaleWorkspaceData, probeStaleWorkspaceData } from './stale-data.ts'
import type { StaleWorkspaceData } from './stale-data.ts'
import { createWatcher } from './watcher.ts'
import type { WatchConfig, WatchFileSystem, Watcher } from './watcher.ts'
import { isExcluded } from './walk.ts'
import { languageFor } from './languages.ts'
import { nestedRootPrefixes } from './workspace-ids.ts'

export interface WorkspaceRuntimeOptions {
  readonly autoRefreshAfterMs: number
  readonly autoIndexMaxFiles: number
  readonly autoIndexTimeoutMs: number
  readonly autoIndexOnSession: boolean
  /** Automatic builds allowed to run at once (default 1); remaining graphs wait in FIFO order. */
  readonly autoIndexConcurrency?: number
  readonly exclude: readonly string[]
  readonly respectGitignore: boolean
  readonly watchDebounceMs: number
  /** Upper bound on how long continuous events can postpone one watcher sync (default 5s). */
  readonly watchMaxWaitMs?: number
  readonly maxWatchedDirectories: number
  readonly maxWatchedEntries: number
  readonly watchAllowed: (roots: readonly string[]) => boolean
}

export type WorkspaceRuntimeLogEventName = 'auto-index-skipped' | 'build-completed' | 'build-failed' | 'build-timed-out' | 'watch-degraded' | 'stale-data-cleaned' | 'gc-failed'

/** Bounded structured record for a host logger; graph identity and counts only, never source text. */
export interface WorkspaceRuntimeLogEvent {
  readonly event: WorkspaceRuntimeLogEventName
  readonly level: 'info' | 'warn' | 'error'
  readonly graphId: string
  readonly message: string
  readonly source?: 'auto' | 'tool' | 'watch'
  readonly code?: string
  readonly error?: string
  readonly durationMs?: number
  readonly filesIndexed?: number
  readonly filesReused?: number
  readonly nodeCount?: number
  readonly edgeCount?: number
  readonly engine?: NonNullable<CodegraphIndexReport['engine']>['actual'] | undefined
}

export interface WorkspaceRuntimePorts {
  readonly fs: WatchFileSystem
  readonly build: (scope: CodegraphScope, signal: AbortSignal) => Promise<CodegraphIndexReport>
  readonly createWatcher?: (config: WatchConfig, fs: WatchFileSystem) => Watcher
  readonly gc?: (protectedGraphIds: readonly string[]) => Promise<unknown>
  readonly recordWatchState?: (scope: CodegraphScope, state: IndexWatchStateFile) => void
  readonly log?: (message: string) => void
  /** Optional structured sink (the host logger facade); `log` and console remain string fallbacks. */
  readonly logEvent?: (event: WorkspaceRuntimeLogEvent) => void
  readonly now?: () => number
  readonly countCandidates?: (scope: CodegraphScope, signal: AbortSignal) => Promise<number | undefined>
  /** Optional stale-data probe override; defaults to the node:fs/sqlite detector. */
  readonly probeStaleData?: (scope: CodegraphScope) => StaleWorkspaceData
  /** Optional cleanup override; defaults to removing the probe's generated old files. */
  readonly cleanStaleData?: (scope: CodegraphScope, report: StaleWorkspaceData) => Promise<void>
}

interface GraphRefs {
  readonly scope: CodegraphScope
  readonly sessions: Set<string>
}

interface InFlightBuild {
  readonly scope: CodegraphScope
  readonly source: 'auto' | 'tool' | 'watch'
  readonly controller: AbortController
  promise: Promise<CodegraphIndexReport>
  /** Set when the automatic deadline expired; the retained entry no longer counts as building. */
  timedOut: boolean
}

class AutoIndexSkipError extends Error {}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Candidate source files across roots, stopping one past `limit`; nested roots are counted only by their deepest owner. */
export async function countWorkspaceCandidates(
  roots: readonly string[],
  exclude: readonly string[],
  limit: number,
  signal: AbortSignal,
): Promise<number | undefined> {
  const excluded = new Set(exclude)
  const prefixes = roots.map(root => nestedRootPrefixes(root, roots.map((path, other) => ({ rootId: String(other), path }))))
  let count = 0
  for (let rootIndex = 0; rootIndex < roots.length; rootIndex += 1) {
    const root = roots[rootIndex]
    if (root === undefined) continue
    const skip = prefixes[rootIndex] ?? []
    const skipped = (relativePath: string): boolean => skip.some(prefix => relativePath === prefix || relativePath.startsWith(`${prefix}/`))
    async function scan(relativeDir: string): Promise<boolean> {
      signal.throwIfAborted()
      let entries
      try {
        entries = await readdir(root + (relativeDir === '' ? '' : '/' + relativeDir), { withFileTypes: true })
      } catch {
        return false
      }
      for (const entry of entries) {
        const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
        if (skipped(relativePath)) continue
        if (isExcluded(entry.name, relativePath, entry.isDirectory(), excluded, [])) continue
        if (entry.isDirectory()) {
          if (await scan(relativePath)) return true
          continue
        }
        if (!entry.isFile()) continue
        if (languageFor(extname(entry.name)) === undefined) continue
        count += 1
        if (count > limit) return true
      }
      return false
    }
    if (await scan('')) return count
  }
  return undefined
}

/** Owns the live multi-root runtime: one shared build and one refcounted watcher per graphId. */
export class WorkspaceRuntimeManager {
  private readonly refs = new Map<string, GraphRefs>()
  private readonly sessionGraphs = new Map<string, string>()
  private readonly inFlight = new Map<string, InFlightBuild>()
  /** Automatic builds waiting for a slot, keyed by graphId in insertion (FIFO) order. */
  private readonly queuedAuto = new Map<string, CodegraphScope>()
  private readonly watchers = new Map<string, { readonly scope: CodegraphScope; readonly watcher: Watcher }>()
  private readonly lastAutoRun = new Map<string, number>()
  /** The failedAt stamp of the last repair build scheduled for a stale failure, so one record repairs once. */
  private readonly lastRepairFailure = new Map<string, number>()
  private activeAutoBuilds = 0
  private readonly controllers = new Set<AbortController>()
  private readonly gcQueue: { tail: Promise<void> } = { tail: Promise.resolve() }
  private stopped = false

  constructor(private readonly options: WorkspaceRuntimeOptions, private readonly ports: WorkspaceRuntimePorts) {}

  private now(): number {
    return (this.ports.now ?? Date.now)()
  }

  private log(message: string, event?: Omit<WorkspaceRuntimeLogEvent, 'message'>): void {
    let delivered = false
    if (event !== undefined && this.ports.logEvent !== undefined) {
      try {
        this.ports.logEvent({ ...event, message })
        delivered = true
      } catch { /* a broken sink falls back below and never turns a build outcome into a failure */ }
    }
    if (this.ports.log !== undefined) this.ports.log(message)
    else if (delivered) return
    else if (event?.level === 'info') console.info(message)
    else console.error(message)
  }

  private readIndexedAt(scope: CodegraphScope): number | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(workspaceGraphPaths(scope.storeDir, scope.graphId).status, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return undefined
      const indexedAt = (parsed as { indexedAt?: unknown }).indexedAt
      return typeof indexedAt === 'number' && Number.isFinite(indexedAt) ? indexedAt : undefined
    } catch {
      return undefined
    }
  }

  private readFailureFailedAt(scope: CodegraphScope): number | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(workspaceGraphPaths(scope.storeDir, scope.graphId).failure, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return undefined
      const failedAt = (parsed as { failedAt?: unknown }).failedAt
      return typeof failedAt === 'number' && Number.isFinite(failedAt) ? failedAt : undefined
    } catch {
      return undefined
    }
  }

  /** A session pinned to this workspace graph: add a watcher reference and schedule freshness work. */
  onScopePinned(sessionId: string, scope: CodegraphScope): void {
    if (this.stopped) return
    if (this.sessionGraphs.get(sessionId) === scope.graphId) {
      const existing = this.refs.get(scope.graphId)
      if (existing !== undefined) existing.sessions.add(sessionId)
      return
    }
    this.releaseSession(sessionId)
    this.sessionGraphs.set(sessionId, scope.graphId)
    const existing = this.refs.get(scope.graphId)
    if (existing !== undefined) {
      existing.sessions.add(sessionId)
      this.ensureWatcher(existing.scope)
    } else {
      const entry: GraphRefs = { scope, sessions: new Set([sessionId]) }
      this.refs.set(scope.graphId, entry)
      this.scheduleAutoIndex(entry.scope)
    }
  }

  /** A session's pin was released (disposed or switched away from the graph). */
  onScopeReleased(sessionId: string, _graphId?: string): void {
    this.releaseSession(sessionId)
  }

  private releaseSession(sessionId: string): void {
    const graphId = this.sessionGraphs.get(sessionId)
    if (graphId === undefined) return
    this.sessionGraphs.delete(sessionId)
    const entry = this.refs.get(graphId)
    if (entry === undefined) return
    entry.sessions.delete(sessionId)
    if (entry.sessions.size > 0) return
    this.refs.delete(graphId)
    this.queuedAuto.delete(graphId)
    this.lastRepairFailure.delete(graphId)
    const watcher = this.watchers.get(graphId)
    if (watcher !== undefined) {
      watcher.watcher.stop()
      this.watchers.delete(graphId)
    }
  }

  private scheduleAutoIndex(scope: CodegraphScope): void {
    if (this.stopped || !this.options.autoIndexOnSession) return
    if (this.isBuilding(scope.graphId)) return
    const now = this.now()
    // Fresh-looking status.json is not enough: a legacy .codegraph directory or a damaged/old
    // unified database must force cleanup and a rebuild, otherwise every query keeps failing to load.
    // Stale data also bypasses the recent-auto-run throttle so two old-graph detections a few
    // minutes apart are not left unrepaired until the freshness window expires.
    const staleData = (this.ports.probeStaleData ?? probeStaleWorkspaceData)(scope)
    let staleFailure: number | undefined
    if (!hasStaleWorkspaceData(staleData)) {
      const indexedAt = this.readIndexedAt(scope)
      const failedAt = this.readFailureFailedAt(scope)
      const failureIsNewer = failedAt !== undefined && (indexedAt === undefined || failedAt >= indexedAt)
      if (failureIsNewer) {
        staleFailure = failedAt
        // A failure recorded at or after the published status is not hidden by a fresh status.json.
        // Schedule one repair for that exact failure, bypassing both freshness throttles; otherwise
        // the red failure state would survive until the refresh window even though status is new.
        if (this.lastRepairFailure.get(scope.graphId) === failedAt) return
      } else {
        this.lastRepairFailure.delete(scope.graphId)
        const previous = this.lastAutoRun.get(scope.graphId)
        if (previous !== undefined && now - previous < this.options.autoRefreshAfterMs) return
        if (indexedAt !== undefined && now - indexedAt < this.options.autoRefreshAfterMs) {
          this.ensureWatcher(scope)
          return
        }
      }
    }
    if (staleFailure !== undefined) this.lastRepairFailure.set(scope.graphId, staleFailure)
    this.lastAutoRun.set(scope.graphId, now)
    this.enqueueAutoBuild(scope)
  }

  private autoConcurrencyLimit(): number {
    const configured = this.options.autoIndexConcurrency
    return configured !== undefined && Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 1
  }

  /** Queue one automatic build for a graph; at most the configured number run at once. */
  private enqueueAutoBuild(scope: CodegraphScope): void {
    if (this.stopped) return
    const graphId = scope.graphId
    if (this.inFlight.has(graphId) || this.queuedAuto.has(graphId)) return
    this.queuedAuto.set(graphId, scope)
    this.pumpAutoQueue()
  }

  private pumpAutoQueue(): void {
    if (this.stopped) return
    const limit = this.autoConcurrencyLimit()
    while (this.activeAutoBuilds < limit && this.queuedAuto.size > 0) {
      const next = this.queuedAuto.values().next().value as CodegraphScope | undefined
      if (next === undefined) return
      this.queuedAuto.delete(next.graphId)
      if (this.stopped) return
      if (this.inFlight.has(next.graphId)) continue
      if (!this.refs.has(next.graphId)) continue
      this.startAutoBuild(next)
    }
  }

  private startAutoBuild(scope: CodegraphScope): void {
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.activeAutoBuilds -= 1
      this.pumpAutoQueue()
    }
    this.activeAutoBuilds += 1
    let entry: InFlightBuild
    try {
      entry = this.startBuild(scope, 'auto', {
        timeoutMs: this.options.autoIndexTimeoutMs,
        onTimeout: release,
      })
    } catch (error) {
      released = true
      this.activeAutoBuilds -= 1
      throw error
    }
    // A timed-out automatic build releases its concurrency slot at the deadline through onTimeout,
    // even while its aborted entry stays tracked until settlement. The guarded release is shared
    // with that settlement, so a late success or failure cannot decrement the slot a second time.
    void entry.promise.then(release, release)
  }

  private startBuild(
    scope: CodegraphScope,
    source: 'auto' | 'tool' | 'watch',
    options: {
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
      /** Called once when the deadline expires, before the aborted build settles. */
      readonly onTimeout?: () => void
    } = {},
  ): InFlightBuild {
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const external = options.signal
    const onAbort = (): void => controller.abort()
    if (external !== undefined) {
      if (external.aborted) controller.abort()
      else external.addEventListener('abort', onAbort, { once: true })
    }
    const startedAt = this.now()
    const entry: InFlightBuild = {
      scope,
      source,
      controller,
      promise: Promise.resolve({} as CodegraphIndexReport),
      timedOut: false,
    }
    this.controllers.add(controller)
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
      this.controllers.delete(controller)
      if (this.inFlight.get(scope.graphId) === entry) this.inFlight.delete(scope.graphId)
    }
    if (options.timeoutMs !== undefined) {
      const timeoutMs = options.timeoutMs
      timer = setTimeout(() => {
        timedOut = true
        entry.timedOut = true
        // Free the automatic concurrency slot immediately so queued graphs can run, and stop
        // reporting building while the caller can already show the timeout failure. The retained
        // in-flight entry still prevents duplicate same-graph work until it really settles.
        options.onTimeout?.()
        const message = `automatic index timed out after ${String(timeoutMs)}ms`
        void writeWorkspaceFailure(scope.storeDir, scope.graphId, 'auto', message)
        this.log(`codegraph-tree-sitter: ${message}`, { event: 'build-timed-out', level: 'error', graphId: scope.graphId, source: 'auto', error: message })
        // Keep the in-flight entry until the build really settles so a later request cannot start
        // a second build for the same graph while this one is still parsing, and a late success
        // cannot publish over the newer graph. Only its settlement closes cleanup(); the deadline
        // merely hides it from isBuilding() and releases the automatic slot above.
        controller.abort()
      }, timeoutMs)
      timer.unref()
    }
    const promise = (async (): Promise<CodegraphIndexReport> => {
      // Yield once so the caller registers this entry in the in-flight table before a synchronous
      // throw or pre-aborted signal can run the cleanup path.
      await Promise.resolve()
      try {
        if (controller.signal.aborted) {
          cleanup()
          throw new Error('the workspace index was aborted')
        }
        if (source === 'auto') {
          const oversized = this.ports.countCandidates !== undefined
            ? await this.ports.countCandidates(scope, controller.signal)
            : await countWorkspaceCandidates(scope.roots, this.options.exclude, this.options.autoIndexMaxFiles, controller.signal)
          if (oversized !== undefined) {
            const message = `skipped automatic indexing: at least ${String(oversized)} candidate source files exceed the ${String(this.options.autoIndexMaxFiles)}-file session-start limit`
            this.log(`codegraph-tree-sitter: ${message}`, { event: 'auto-index-skipped', level: 'warn', graphId: scope.graphId, source: 'auto', error: message })
            await writeWorkspaceFailure(scope.storeDir, scope.graphId, 'auto', message)
            throw new AutoIndexSkipError(message)
          }
        }
        // Probe and remove stale generated graphs under the exclusive write gate so the registered
        // SQLite write barriers can drain pooled legacy/unified handles before Windows unlink/rename.
        // The following build takes its own write gate; never nest it inside this cleanup task.
        await rootGate.write(scope.graphId, async () => {
          controller.signal.throwIfAborted()
          const staleData = (this.ports.probeStaleData ?? probeStaleWorkspaceData)(scope)
          if (hasStaleWorkspaceData(staleData)) {
            await (this.ports.cleanStaleData ?? cleanStaleWorkspaceData)(scope, staleData)
            if (staleData.legacyDirectories.length > 0) {
              this.log(`codegraph-tree-sitter: removed ${String(staleData.legacyDirectories.length)} legacy graph director${staleData.legacyDirectories.length === 1 ? 'y' : 'ies'} for ${scope.graphId}`, { event: 'stale-data-cleaned', level: 'info', graphId: scope.graphId, source })
            }
            if (staleData.invalidUnifiedGraph || staleData.orphanSidecar) {
              this.log(`codegraph-tree-sitter: removed stale unified graph data for ${scope.graphId}; rebuilding`, { event: 'stale-data-cleaned', level: 'info', graphId: scope.graphId, source })
            }
          }
        }, { signal: controller.signal })
        const report = await this.ports.build(scope, controller.signal)
        if (controller.signal.aborted) throw new Error('the workspace index was aborted')
        cleanup()
        this.log(`codegraph-tree-sitter: workspace index for ${scope.graphId} completed (${String(report.filesIndexed)} files, ${String(report.nodeCount)} nodes, ${String(report.edgeCount)} edges)`, {
          event: 'build-completed', level: 'info', graphId: scope.graphId, source,
          durationMs: Math.max(0, this.now() - startedAt), filesIndexed: report.filesIndexed,
          filesReused: report.filesReused, nodeCount: report.nodeCount, edgeCount: report.edgeCount, engine: report.engine?.actual,
        })
        this.onBuildSuccess(scope)
        return report
      } catch (error) {
        cleanup()
        if (error instanceof AutoIndexSkipError) throw error
        if (controller.signal.aborted && !timedOut) throw error
        if (this.stopped && !timedOut) throw error
        if (!timedOut) {
          const message = describeError(error)
          this.log(`codegraph-tree-sitter: workspace index for ${scope.graphId} failed: ${message}`, { event: 'build-failed', level: 'error', graphId: scope.graphId, source, error: message })
          await writeWorkspaceFailure(scope.storeDir, scope.graphId, source, error)
        }
        throw error
      }
    })()
    entry.promise = promise
    this.inFlight.set(scope.graphId, entry)
    return entry
  }

  /** Explicit or automatic index of one workspace graph, sharing any in-flight build for the same graphId. */
  async indexExplicit(scope: CodegraphScope, signal?: AbortSignal): Promise<CodegraphIndexReport> {
    const existing = this.inFlight.get(scope.graphId)
    if (existing !== undefined) {
      try {
        return await existing.promise
      } catch (error) {
        if (!(error instanceof AutoIndexSkipError)) throw error
      }
    }
    const latest = this.inFlight.get(scope.graphId)
    if (latest !== undefined) return latest.promise
    // Explicit rebuilds never wait behind the automatic queue and take over a queued graph at once.
    this.queuedAuto.delete(scope.graphId)
    const entry = this.startBuild(scope, 'tool', signal === undefined ? {} : { signal })
    return entry.promise
  }

  private onBuildSuccess(scope: CodegraphScope): void {
    this.lastRepairFailure.delete(scope.graphId)
    if (this.refs.has(scope.graphId)) this.ensureWatcher(scope)
    const protectedIds = new Set<string>([scope.graphId])
    for (const graphId of this.refs.keys()) protectedIds.add(graphId)
    for (const graphId of this.inFlight.keys()) protectedIds.add(graphId)
    for (const graphId of this.queuedAuto.keys()) protectedIds.add(graphId)
    for (const graphId of this.watchers.keys()) protectedIds.add(graphId)
    const gc = this.ports.gc
    if (gc === undefined) return
    this.gcQueue.tail = this.gcQueue.tail.then(async () => {
      try {
        await gc([...protectedIds])
      } catch (error) {
        this.log(`codegraph-tree-sitter: workspace graph GC failed: ${describeError(error)}`, { event: 'gc-failed', level: 'error', graphId: scope.graphId, error: describeError(error) })
      }
    })
  }

  private ensureWatcher(scope: CodegraphScope): void {
    if (this.stopped || !this.options.watchAllowed(scope.roots)) return
    const existing = this.watchers.get(scope.graphId)
    if (existing !== undefined) return
    const entry = this.refs.get(scope.graphId)
    if (entry === undefined || entry.sessions.size === 0) return
    const roots = [...scope.roots]
    const first = roots[0]
    if (first === undefined) return
    const factory = this.ports.createWatcher ?? createWatcher
    const watcher = factory({
      root: first,
      roots,
      exclude: this.options.exclude,
      respectGitignore: this.options.respectGitignore,
      debounceMs: this.options.watchDebounceMs,
      ...this.options.watchMaxWaitMs === undefined ? {} : { maxWaitMs: this.options.watchMaxWaitMs },
      maxWatchedDirectories: this.options.maxWatchedDirectories,
      maxWatchedEntries: this.options.maxWatchedEntries,
      sync: () => this.rebuildFromWatch(scope),
      onDegraded: (reason) => {
        this.log(`codegraph-tree-sitter: file watching for workspace graph "${scope.graphId}" stopped permanently (${reason.code})`, { event: 'watch-degraded', level: 'error', graphId: scope.graphId, code: reason.code })
        this.ports.recordWatchState?.(scope, { watching: false, code: reason.code, at: this.now() })
      },
      onWatching: () => {
        this.ports.recordWatchState?.(scope, { watching: true, at: this.now() })
      },
    }, this.ports.fs)
    this.watchers.set(scope.graphId, { scope, watcher })
    watcher.start()
  }

  private async rebuildFromWatch(scope: CodegraphScope): Promise<{ filesChanged: number; durationMs: number }> {
    const started = this.now()
    // A watcher-driven sync is successful only when the rebuild it awaited commits. Let a real
    // build failure reject into the watcher so it can requeue the batch, count the failure and
    // degrade at SYNC_FAILURE_LIMIT; swallowing it as an empty diff would reset that count forever.
    // A shared in-flight build keeps its one entry and settles exactly once: its success counts as
    // this sync's success, and its rejection is a real failed rebuild for every waiter (including
    // the watcher), classified once per sync round with the original error preserved as the cause.
    const existing = this.inFlight.get(scope.graphId)
    if (existing === undefined) this.queuedAuto.delete(scope.graphId)
    const entry = existing ?? this.startBuild(scope, 'watch')
    const report = await entry.promise
    return { filesChanged: report.filesIndexed, durationMs: this.now() - started }
  }

  /** Whether a watcher is currently armed for a graph (test/diagnostic surface). */
  hasWatcher(graphId: string): boolean {
    return this.watchers.has(graphId)
  }

  /** Whether a build is running (not merely awaiting settlement after a timeout) or waiting for an automatic slot for a graph (test/diagnostic surface). */
  isBuilding(graphId: string): boolean {
    const active = this.inFlight.get(graphId)
    return (active !== undefined && !active.timedOut) || this.queuedAuto.has(graphId)
  }

  /** Unload: abort every build, stop every watcher and drop all references. */
  shutdown(): void {
    this.stopped = true
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
    for (const entry of this.watchers.values()) entry.watcher.stop()
    this.watchers.clear()
    this.refs.clear()
    this.sessionGraphs.clear()
    this.queuedAuto.clear()
    this.lastRepairFailure.clear()
    this.inFlight.clear()
  }
}
