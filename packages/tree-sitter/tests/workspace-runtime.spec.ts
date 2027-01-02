/** Workspace runtime manager: shared in-flight builds, bounded auto-index, watcher reference counts, timeout/abort and GC hand-off (SPEC-2 §10). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph, { normalizeRootPath, rootId, scopeForRoots, workspaceGraphId, workspaceGraphPaths, type CodegraphIndexReport, type CodegraphScope } from '@jktantan/dsh-plugin-codegraph-service'
import { writeWorkspaceGraph } from '../src/schema-v5.ts'
import { WorkspaceRuntimeManager, type WorkspaceRuntimeLogEvent } from '../src/workspace-manager.ts'
import * as CodegraphSqlite from '../../sqlite/src/index.ts'
import * as CodegraphTreeSitter from '../src/index.ts'
import { createWatcher } from '../src/watcher.ts'
import type { DegradeReason, WatchConfig, WatchFileSystem, Watcher } from '../src/watcher.ts'

const dirs: string[] = []
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true }) })
function tempDir(): string { const dir = mkdtempSync(join(tmpdir(), 'codegraph-runtime-')); dirs.push(dir); return dir }
const fakeFs: WatchFileSystem = {
  async resolve(path) { return { targetKey: path } },
  async listDir() { return [] },
  async watch() { return async () => undefined },
}
function scopeFor(storeDir: string, names: readonly string[]): CodegraphScope {
  return { graphId: 'g-' + names.join('').padEnd(32, '0').slice(0, 32).replace(/[^0-9a-f]/g, 'a'), roots: names.map(name => `/work/${name}`), storeDir }
}
async function writeFreshUnified(storeDir: string, scope: CodegraphScope, indexedAt = 999_500): Promise<void> {
  const paths = workspaceGraphPaths(storeDir, scope.graphId)
  await writeWorkspaceGraph(paths.database, {
    graphId: scope.graphId,
    roots: scope.roots.map((path, position) => ({
      rootId: rootId(path), path: normalizeRootPath(path), label: path.split('/').filter(Boolean).pop() ?? 'root', position, available: true,
    })),
    files: [], nodes: [], edges: [], unresolved: [], indexedAt,
  })
  mkdirSync(paths.directory, { recursive: true })
  writeFileSync(paths.status, JSON.stringify({ indexedAt }))
}
function report(graphId: string): CodegraphIndexReport {
  return { filesIndexed: 2, filesSkipped: 0, filesMinified: 0, nodes: 3, edges: 1, unresolved: 0, dataGaps: 0, durationMs: 1, graphPath: `/tmp/${graphId}.db`, filesChanged: 2, indexedAt: Date.now() } as unknown as CodegraphIndexReport
}
async function until(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met before timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

interface FakeWatcherRecord { readonly config: WatchConfig; started: number; stopped: number; }
function harness(overrides: { autoIndexOnSession?: boolean; autoRefreshAfterMs?: number; autoIndexMaxFiles?: number; autoIndexTimeoutMs?: number; autoIndexConcurrency?: number; watchAllowed?: boolean; realWatcher?: boolean; useEventSink?: boolean; silentLog?: boolean; logEvent?: (event: WorkspaceRuntimeLogEvent) => void; fs?: WatchFileSystem } = {}) {
  const storeDir = tempDir()
  const builds: { scope: CodegraphScope; signal: AbortSignal }[] = []
  const watchers: FakeWatcherRecord[] = []
  const realWatchers: Watcher[] = []
  const degradedReasons: DegradeReason[] = []
  const watched: FakeWatcherRecord[] = []
  const failures: string[] = []
  const logs: string[] = []
  const events: WorkspaceRuntimeLogEvent[] = []
  const gcCalls: string[][] = []
  const watchStates: unknown[] = []
  let now = 1_000_000
  let buildImpl: (scope: CodegraphScope, signal: AbortSignal) => Promise<CodegraphIndexReport> = async (scope) => report(scope.graphId)
  const manager = new WorkspaceRuntimeManager({
    autoRefreshAfterMs: overrides.autoRefreshAfterMs ?? 60_000,
    autoIndexMaxFiles: overrides.autoIndexMaxFiles ?? 2,
    autoIndexTimeoutMs: overrides.autoIndexTimeoutMs ?? 1_000,
    autoIndexConcurrency: overrides.autoIndexConcurrency ?? 1,
    autoIndexOnSession: overrides.autoIndexOnSession ?? true,
    exclude: ['.git'],
    respectGitignore: false,
    watchDebounceMs: 1,
    maxWatchedDirectories: 10,
    maxWatchedEntries: 100,
    watchAllowed: () => overrides.watchAllowed ?? true,
  }, {
    fs: overrides.fs ?? fakeFs,
    build: (scope, signal) => { builds.push({ scope, signal }); return buildImpl(scope, signal) },
    createWatcher: (config, fs) => {
      if (overrides.realWatcher === true) {
        const observed: WatchConfig = {
          ...config,
          onDegraded: (reason) => {
            degradedReasons.push(reason)
            config.onDegraded?.(reason)
          },
        }
        const watcher = createWatcher(observed, fs)
        realWatchers.push(watcher)
        return watcher
      }
      const record: FakeWatcherRecord = { config, started: 0, stopped: 0 }
      watchers.push(record)
      return { start: () => { record.started += 1 }, stop: () => { record.stopped += 1 }, isDegraded: () => false, getPendingFiles: () => [] } satisfies Watcher
    },
    gc: async (protectedIds) => { gcCalls.push([...protectedIds]); return { deleted: [], retained: [], failed: [] } },
    recordWatchState: (_scope, state) => { watchStates.push(state) },
    ...(overrides.silentLog === true ? {} : { log: (message: string) => { logs.push(message) } }),
    ...(overrides.useEventSink === true ? { logEvent: (event: WorkspaceRuntimeLogEvent) => { events.push(event); overrides.logEvent?.(event) } } : {}),
    now: () => now,
  })
  return { manager, storeDir, builds, watchers, watched, failures, logs, events, gcCalls, watchStates, realWatchers, degradedReasons, setNow: (value: number) => { now = value }, setBuild: (fn: typeof buildImpl) => { buildImpl = fn } }
}

interface WatchFsEntry {
  readonly type: 'file' | 'directory'
  readonly version?: string
}
interface WatcherFs {
  readonly fs: WatchFileSystem
  readonly listing: Record<string, Record<string, WatchFsEntry>>
  readonly watches: { readonly targetKey: string; readonly emit: () => void }[]
}
/** A mutable filesystem double for integration tests that run the real watcher behind the manager. */
function makeWatcherFs(initialListing: Record<string, Record<string, WatchFsEntry>>): WatcherFs {
  const watches: { readonly targetKey: string; readonly emit: () => void }[] = []
  const fs: WatchFileSystem = {
    async resolve(path) { return { targetKey: path } },
    async listDir(target) {
      const entries = initialListing[target.targetKey]
      if (entries === undefined) throw new Error('no listing for ' + target.targetKey)
      return Object.entries(entries).map(([name, entry]) => ({
        name,
        type: entry.type,
        target: { targetKey: target.targetKey + '/' + name },
        ...(entry.version === undefined ? {} : { version: entry.version }),
      }))
    },
    async watch(target, changed) {
      watches.push({ targetKey: target.targetKey, emit: () => changed() })
      return async () => undefined
    },
  }
  return { fs, listing: initialListing, watches }
}
function fileEntry(version: string): WatchFsEntry {
  return { type: 'file', version }
}

describe('workspace runtime manager', () => {
  it('merges burst sessions and concurrent triggers into one in-flight build per graph', async () => {
    const h = harness()
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    h.setBuild(async (s) => { await gate; return report(s.graphId) })
    h.manager.onScopePinned('s1', scope)
    h.manager.onScopePinned('s2', scope)
    await until(() => h.builds.length === 1)
    const explicit = h.manager.indexExplicit(scope)
    expect(h.builds).toHaveLength(1)
    expect(h.manager.isBuilding(scope.graphId)).toBe(true)
    release()
    await explicit
    expect(h.builds).toHaveLength(1)
    await until(() => h.watchers.length === 1)
    expect(h.watchers[0]!.started).toBe(1)
    await until(() => h.gcCalls.length === 1)
    expect(h.gcCalls[0]).toContain(scope.graphId)
  })

  it('skips a fresh status with a valid unified graph and immediately arms the shared watcher', async () => {
    const h = harness({ autoRefreshAfterMs: 1000 })
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    await writeFreshUnified(h.storeDir, scope)
    h.manager.onScopePinned('s1', scope)
    expect(h.builds).toHaveLength(0)
    expect(h.watchers).toHaveLength(1)
    expect(h.watchers[0]!.config.roots).toEqual(scope.roots)
    h.manager.onScopePinned('s2', scope)
    expect(h.watchers).toHaveLength(1)
  })

  it('caps simultaneous automatic builds and drains queued graphs in FIFO order', async () => {
    const h = harness({ autoIndexConcurrency: 1 })
    const first = scopeFor(h.storeDir, ['aa', 'bb'])
    const second = scopeFor(h.storeDir, ['cc', 'dd'])
    const third = scopeFor(h.storeDir, ['ee', 'ff'])
    const releases = new Map<string, () => void>()
    h.setBuild(scope => new Promise<CodegraphIndexReport>((resolve) => {
      releases.set(scope.graphId, () => resolve(report(scope.graphId)))
    }))
    h.manager.onScopePinned('s-first', first)
    h.manager.onScopePinned('s-second', second)
    h.manager.onScopePinned('s-third', third)
    await until(() => h.builds.length === 1)
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([first.graphId])
    expect(h.manager.isBuilding(first.graphId)).toBe(true)
    expect(h.manager.isBuilding(second.graphId)).toBe(true)
    expect(h.manager.isBuilding(third.graphId)).toBe(true)
    releases.get(first.graphId)!()
    await until(() => h.builds.length === 2)
    expect(h.builds[1]!.scope.graphId).toBe(second.graphId)
    expect(h.manager.isBuilding(first.graphId)).toBe(false)
    expect(h.manager.isBuilding(second.graphId)).toBe(true)
    expect(h.manager.isBuilding(third.graphId)).toBe(true)
    releases.get(second.graphId)!()
    await until(() => h.builds.length === 3)
    expect(h.builds[2]!.scope.graphId).toBe(third.graphId)
    releases.get(third.graphId)!()
    await until(() => !h.manager.isBuilding(third.graphId))
  })

  it('releases an automatic slot after a failed build so the next queued graph still runs', async () => {
    const h = harness({ autoIndexConcurrency: 1 })
    const failing = scopeFor(h.storeDir, ['aa', 'bb'])
    const next = scopeFor(h.storeDir, ['cc', 'dd'])
    h.setBuild(async (scope) => {
      if (scope.graphId === failing.graphId) throw new Error('first graph failed')
      return report(scope.graphId)
    })
    h.manager.onScopePinned('s-failing', failing)
    h.manager.onScopePinned('s-next', next)
    await until(() => h.builds.length === 2)
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([failing.graphId, next.graphId])
    await until(() => !h.manager.isBuilding(failing.graphId) && !h.manager.isBuilding(next.graphId))
    expect(existsSync(workspaceGraphPaths(h.storeDir, failing.graphId).failure)).toBe(true)
  })

  it('lets explicit rebuilds bypass the automatic queue and take over a queued graph', async () => {
    const h = harness({ autoIndexConcurrency: 1 })
    const automatic = scopeFor(h.storeDir, ['aa', 'bb'])
    const queued = scopeFor(h.storeDir, ['cc', 'dd'])
    const direct = scopeFor(h.storeDir, ['ee', 'ff'])
    const releases = new Map<string, () => void>()
    h.setBuild(scope => new Promise<CodegraphIndexReport>((resolve) => {
      releases.set(scope.graphId, () => resolve(report(scope.graphId)))
    }))
    h.manager.onScopePinned('s-auto', automatic)
    h.manager.onScopePinned('s-queued', queued)
    await until(() => h.builds.length === 1)
    expect(h.manager.isBuilding(queued.graphId)).toBe(true)
    const takeover = h.manager.indexExplicit(queued)
    await until(() => h.builds.length === 2)
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([automatic.graphId, queued.graphId])
    const explicit = h.manager.indexExplicit(direct)
    await until(() => h.builds.length === 3)
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([automatic.graphId, queued.graphId, direct.graphId])
    releases.get(direct.graphId)!()
    await explicit
    releases.get(queued.graphId)!()
    await takeover
    releases.get(automatic.graphId)!()
    await until(() => !h.manager.isBuilding(automatic.graphId))
    expect(h.builds.filter(entry => entry.scope.graphId === queued.graphId)).toHaveLength(1)
    expect(h.builds.filter(entry => entry.scope.graphId === direct.graphId)).toHaveLength(1)
  })

  it('repairs a fresh status when an at-least-as-new failure record survives', async () => {
    const h = harness({ autoRefreshAfterMs: 60_000 })
    const scope = scopeFor(h.storeDir, ['ab', 'cd'])
    await writeFreshUnified(h.storeDir, scope, 999_500)
    writeFileSync(workspaceGraphPaths(h.storeDir, scope.graphId).failure, JSON.stringify({ failedAt: 999_500, message: 'repair me', source: 'auto' }))
    h.manager.onScopePinned('s1', scope)
    await until(() => h.builds.length === 1)
    expect(h.builds[0]!.scope.graphId).toBe(scope.graphId)
    await until(() => !h.manager.isBuilding(scope.graphId))
    expect(h.builds).toHaveLength(1)
  })

  it('does not repair a fresh status when its failure record predates the publish', async () => {
    const h = harness({ autoRefreshAfterMs: 60_000 })
    const scope = scopeFor(h.storeDir, ['ab', 'cd'])
    await writeFreshUnified(h.storeDir, scope, 999_500)
    writeFileSync(workspaceGraphPaths(h.storeDir, scope.graphId).failure, JSON.stringify({ failedAt: 999_499, message: 'already superseded', source: 'auto' }))
    h.manager.onScopePinned('s1', scope)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.builds).toHaveLength(0)
    expect(h.watchers).toHaveLength(1)
  })

  it('forces cleanup and rebuild for a legacy source .codegraph directory even when status is fresh', async () => {
    const h = harness({ autoRefreshAfterMs: 1000 })
    const root = tempDir()
    const scope = scopeForRoots([root], h.storeDir)
    await writeFreshUnified(h.storeDir, scope)
    const legacy = join(root, '.codegraph')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'codegraph.db'), 'old-v4')
    h.manager.onScopePinned('s1', scope)
    await until(() => h.builds.length === 1)
    await until(() => !existsSync(legacy))
    expect(h.logs.some(message => message.includes('removed 1 legacy graph directory'))).toBe(true)
    expect(existsSync(workspaceGraphPaths(h.storeDir, scope.graphId).database)).toBe(true)
  })

  it('removes a damaged unified database and rebuilds despite a fresh status sidecar', async () => {
    const h = harness({ autoRefreshAfterMs: 1000 })
    const root = tempDir()
    const scope = scopeForRoots([root], h.storeDir)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    mkdirSync(paths.directory, { recursive: true })
    writeFileSync(paths.database, 'not a sqlite database')
    writeFileSync(paths.status, JSON.stringify({ indexedAt: 999_500 }))
    h.manager.onScopePinned('s1', scope)
    await until(() => h.builds.length === 1)
    await until(() => !existsSync(paths.database))
    await until(() => !existsSync(paths.status))
    expect(h.logs.some(message => message.includes('removed stale unified graph data'))).toBe(true)
  })

  it('treats a fresh status sidecar without a database as stale data and rebuilds', async () => {
    const h = harness({ autoRefreshAfterMs: 1000 })
    const root = tempDir()
    const scope = scopeForRoots([root], h.storeDir)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    mkdirSync(paths.directory, { recursive: true })
    writeFileSync(paths.status, JSON.stringify({ indexedAt: 999_500 }))
    h.manager.onScopePinned('s1', scope)
    await until(() => h.builds.length === 1)
    await until(() => !existsSync(paths.status))
    expect(h.logs.some(message => message.includes('removed stale unified graph data'))).toBe(true)
  })

  it('skips an oversized automatic index, records the skip for status, and lets an explicit build proceed', async () => {
    const h = harness({ autoIndexMaxFiles: 2 })
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    const ports = (h.manager as unknown as { ports: { countCandidates?: () => Promise<number | undefined> } }).ports
    ports.countCandidates = async () => 3
    h.manager.onScopePinned('s1', scope)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    await until(() => existsSync(paths.failure))
    const failure = JSON.parse(readFileSync(paths.failure, 'utf8')) as { message: string; source: string }
    expect(failure.source).toBe('auto')
    expect(failure.message).toContain('3 candidate source files exceed the 2-file session-start limit')
    expect(h.builds).toHaveLength(0)
    await h.manager.indexExplicit(scope)
    expect(h.builds).toHaveLength(1)
  })

  it('records a failed build, releases in-flight, then arms one watcher shared by two pins', async () => {
    const h = harness()
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    let attempts = 0
    h.setBuild(async (s) => { attempts += 1; if (attempts === 1) throw new Error('boom'); return report(s.graphId) })
    h.manager.onScopePinned('s1', scope)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    await until(() => existsSync(paths.failure))
    expect(JSON.parse(readFileSync(paths.failure, 'utf8')).message).toContain('boom')
    expect(h.manager.isBuilding(scope.graphId)).toBe(false)
    h.manager.onScopePinned('s2', scope)
    await h.manager.indexExplicit(scope)
    expect(h.builds).toHaveLength(2)
    expect(h.watchers).toHaveLength(1)
    h.manager.onScopeReleased('s1', scope.graphId)
    expect(h.watchers[0]!.stopped).toBe(0)
    h.manager.onScopeReleased('s2', scope.graphId)
    expect(h.watchers[0]!.stopped).toBe(1)
    expect(h.manager.hasWatcher(scope.graphId)).toBe(false)
  })

  it('times out a hung automatic build, releases its slot, hides building and ignores a late success', async () => {
    const h = harness({ autoIndexTimeoutMs: 20, useEventSink: true })
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    let aborted = false
    let settle!: (value: CodegraphIndexReport) => void
    h.setBuild((_s, signal) => new Promise<CodegraphIndexReport>((resolve) => {
      settle = resolve
      signal.addEventListener('abort', () => { aborted = true }, { once: true })
    }))
    h.manager.onScopePinned('s1', scope)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    await until(() => existsSync(paths.failure) && aborted)
    const failure = JSON.parse(readFileSync(paths.failure, 'utf8')) as { failedAt: number; message: string; source: string }
    expect(failure.message).toContain('timed out')
    expect(failure.source).toBe('auto')
    expect(Number.isFinite(failure.failedAt)).toBe(true)
    expect(h.events).toContainEqual(expect.objectContaining({ event: 'build-timed-out', level: 'error', graphId: scope.graphId, source: 'auto', error: expect.stringContaining('timed out') }))
    // The deadline frees the automatic slot and stops reporting building immediately, even though
    // the aborted build is still tracked until it actually settles.
    expect(h.manager.isBuilding(scope.graphId)).toBe(false)
    expect(h.watchers).toHaveLength(0)
    const shared = h.manager.indexExplicit(scope)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.builds).toHaveLength(1)
    const rejected = expect(shared).rejects.toThrow('the workspace index was aborted')
    settle(report(scope.graphId))
    await rejected
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.manager.isBuilding(scope.graphId)).toBe(false)
    expect(h.watchers).toHaveLength(0)
    expect(h.events.filter(event => event.event === 'build-completed')).toHaveLength(0)
    expect(JSON.parse(readFileSync(paths.failure, 'utf8')).message).toContain('timed out')
    h.setBuild(async (s) => report(s.graphId))
    await h.manager.indexExplicit(scope)
    expect(h.builds).toHaveLength(2)
    expect(h.watchers).toHaveLength(1)
    expect(h.events.filter(event => event.event === 'build-completed')).toHaveLength(1)
  })

  it('hands a timed-out automatic slot to the next queued graph exactly once', async () => {
    const h = harness({ autoIndexConcurrency: 1, autoIndexTimeoutMs: 300, useEventSink: true })
    const first = scopeFor(h.storeDir, ['aa', 'bb'])
    const second = scopeFor(h.storeDir, ['cc', 'dd'])
    const third = scopeFor(h.storeDir, ['ee', 'ff'])
    const releases = new Map<string, () => void>()
    const aborted = new Set<string>()
    h.setBuild((scope, signal) => new Promise<CodegraphIndexReport>((resolve) => {
      releases.set(scope.graphId, () => resolve(report(scope.graphId)))
      signal.addEventListener('abort', () => { aborted.add(scope.graphId) }, { once: true })
    }))
    h.manager.onScopePinned('s-first', first)
    h.manager.onScopePinned('s-second', second)
    h.manager.onScopePinned('s-third', third)
    await until(() => h.builds.length === 1)
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([first.graphId])
    expect(h.manager.isBuilding(first.graphId)).toBe(true)
    expect(h.manager.isBuilding(second.graphId)).toBe(true)
    expect(h.manager.isBuilding(third.graphId)).toBe(true)
    const firstPaths = workspaceGraphPaths(h.storeDir, first.graphId)
    await until(() => h.builds.length === 2 && aborted.has(first.graphId) && existsSync(firstPaths.failure))
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([first.graphId, second.graphId])
    expect(h.manager.isBuilding(first.graphId)).toBe(false)
    expect(h.manager.isBuilding(second.graphId)).toBe(true)
    expect(h.manager.isBuilding(third.graphId)).toBe(true)
    expect(JSON.parse(readFileSync(firstPaths.failure, 'utf8')).message).toContain('timed out')
    // The hung build settling late must not release the slot a second time and start the third
    // graph while the second is still running, nor publish the first graph's stale report.
    releases.get(first.graphId)!()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([first.graphId, second.graphId])
    expect(h.manager.isBuilding(second.graphId)).toBe(true)
    expect(h.manager.isBuilding(third.graphId)).toBe(true)
    expect(h.manager.hasWatcher(first.graphId)).toBe(false)
    expect(h.events.filter(event => event.event === 'build-completed' && event.graphId === first.graphId)).toHaveLength(0)
    releases.get(second.graphId)!()
    await until(() => h.builds.length === 3)
    expect(h.builds.map(entry => entry.scope.graphId)).toEqual([first.graphId, second.graphId, third.graphId])
    expect(h.manager.isBuilding(second.graphId)).toBe(false)
    expect(h.manager.isBuilding(third.graphId)).toBe(true)
    releases.get(third.graphId)!()
    await until(() => !h.manager.isBuilding(third.graphId))
    expect(h.events.filter(event => event.event === 'build-completed').map(event => event.graphId)).toEqual([second.graphId, third.graphId])
    expect(h.manager.hasWatcher(first.graphId)).toBe(false)
    expect(h.manager.hasWatcher(second.graphId)).toBe(true)
    expect(h.manager.hasWatcher(third.graphId)).toBe(true)
  })

  it('emits structured build outcomes through the optional sink and keeps the text log', async () => {
    const h = harness({ useEventSink: true })
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    const rich = {
      ...report(scope.graphId), nodeCount: 3, edgeCount: 1, filesReused: 2,
      engine: { requested: 'auto', actual: 'rust', nativeFiles: 2, fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 } },
    } as unknown as CodegraphIndexReport
    h.setBuild(async () => rich)
    await h.manager.indexExplicit(scope)
    const completed = h.events.find(event => event.event === 'build-completed')
    expect(completed).toEqual({
      event: 'build-completed', level: 'info', graphId: scope.graphId, source: 'tool', durationMs: 0,
      filesIndexed: 2, filesReused: 2, nodeCount: 3, edgeCount: 1, engine: 'rust',
      message: `codegraph-tree-sitter: workspace index for ${scope.graphId} completed (2 files, 3 nodes, 1 edges)`,
    })
    expect(h.logs).toEqual([completed!.message])
    h.setBuild(async () => { throw new Error('boom') })
    await expect(h.manager.indexExplicit(scope)).rejects.toThrow('boom')
    const failed = h.events.find(event => event.event === 'build-failed')
    expect(failed).toMatchObject({ event: 'build-failed', level: 'error', graphId: scope.graphId, source: 'tool', error: 'boom' })
    expect(failed?.message).toContain('failed: boom')
    expect(h.logs).toContain(failed?.message)
  })

  it('uses the console only when no structured sink delivered the event', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const silent = harness({ silentLog: true })
      const scope = scopeFor(silent.storeDir, ['alpha', 'beta'])
      await silent.manager.indexExplicit(scope)
      expect(info).toHaveBeenCalledWith(expect.stringContaining('completed (2 files'))
      info.mockClear()
      error.mockClear()
      const delivered = harness({ silentLog: true, useEventSink: true })
      await delivered.manager.indexExplicit(scopeFor(delivered.storeDir, ['alpha', 'beta']))
      expect(delivered.events.some(event => event.event === 'build-completed')).toBe(true)
      expect(info).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
      const broken = harness({ silentLog: true, useEventSink: true, logEvent: () => { throw new Error('sink broken') } })
      const brokenScope = scopeFor(broken.storeDir, ['alpha', 'beta'])
      broken.setBuild(async () => { throw new Error('build broke') })
      await expect(broken.manager.indexExplicit(brokenScope)).rejects.toThrow('build broke')
      expect(error).toHaveBeenCalledWith(expect.stringContaining('failed: build broke'))
    } finally {
      info.mockRestore()
      error.mockRestore()
    }
  })

  it('releases an explicit build on external abort without recording a failure', async () => {
    const h = harness()
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(h.manager.indexExplicit(scope, preAborted.signal)).rejects.toThrow('aborted')
    expect(h.builds).toHaveLength(0)
    expect(h.manager.isBuilding(scope.graphId)).toBe(false)
    let sawAbort = false
    h.setBuild((_s, signal) => new Promise<CodegraphIndexReport>((_resolve, reject) => { signal.addEventListener('abort', () => { sawAbort = true; reject(new Error('aborted')) }) }))
    const controller = new AbortController()
    const pending = h.manager.indexExplicit(scope, controller.signal)
    await until(() => h.builds.length === 1)
    controller.abort()
    await expect(pending).rejects.toThrow('aborted')
    expect(sawAbort).toBe(true)
    expect(h.manager.isBuilding(scope.graphId)).toBe(false)
    expect(existsSync(workspaceGraphPaths(h.storeDir, scope.graphId).failure)).toBe(false)
  })

  it('drops the old watcher when a session switches to a new graph id', async () => {
    const h = harness()
    const first = scopeFor(h.storeDir, ['alpha', 'beta'])
    const second = scopeFor(h.storeDir, ['alpha', 'gamma'])
    for (const scope of [first, second]) await writeFreshUnified(h.storeDir, scope)
    h.manager.onScopePinned('s1', first)
    expect(h.manager.hasWatcher(first.graphId)).toBe(true)
    h.manager.onScopePinned('s1', second)
    expect(h.manager.hasWatcher(first.graphId)).toBe(false)
    expect(h.watchers[0]!.stopped).toBe(1)
    expect(h.manager.hasWatcher(second.graphId)).toBe(true)
  })

  it('rebuilds the whole graph from a watcher event and degrades the whole watcher once', async () => {
    const h = harness()
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    await writeFreshUnified(h.storeDir, scope)
    h.manager.onScopePinned('s1', scope)
    const record = h.watchers[0]!
    await expect(record.config.sync()).resolves.toEqual({ filesChanged: 2, durationMs: 0 })
    expect(h.builds).toHaveLength(1)
    expect(h.builds[0]!.scope.graphId).toBe(scope.graphId)
    record.config.onWatching?.()
    record.config.onDegraded?.({ code: 'WATCH_LIMIT_EXCEEDED' })
    expect(h.watchStates).toEqual([{ watching: true, at: 1_000_000 }, { watching: false, code: 'WATCH_LIMIT_EXCEEDED', at: 1_000_000 }])
  })

  it('propagates a failed watcher rebuild instead of reporting an empty success', async () => {
    const h = harness()
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    await writeFreshUnified(h.storeDir, scope)
    h.manager.onScopePinned('s1', scope)
    h.setBuild(async () => { throw new Error('watch rebuild exploded') })
    const record = h.watchers[0]!
    await expect(record.config.sync()).rejects.toThrow('watch rebuild exploded')
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    const failure = JSON.parse(readFileSync(paths.failure, 'utf8')) as { message: string; source: string }
    expect(failure.source).toBe('watch')
    expect(failure.message).toContain('watch rebuild exploded')
    expect(h.manager.isBuilding(scope.graphId)).toBe(false)
  })

  it('counts real watcher rebuild failures and degrades after three consecutive failures', async () => {
    const root = normalizeRootPath('/work/alpha')
    const watchFs = makeWatcherFs({ [root]: { 'a.ts': fileEntry('a1') } })
    const h = harness({ realWatcher: true, fs: watchFs.fs })
    const scope = scopeForRoots([root], h.storeDir)
    await writeFreshUnified(h.storeDir, scope)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    let attempts = 0
    h.setBuild(async () => { attempts += 1; throw new Error('watch build failure ' + String(attempts)) })
    h.manager.onScopePinned('s1', scope)
    await until(() => h.watchStates.length === 1 && watchFs.watches.some(watch => watch.targetKey === root))
    const watcher = h.realWatchers[0]!
    const rootWatch = watchFs.watches.find(watch => watch.targetKey === root)!
    const failureMessage = (): string | undefined => {
      try {
        return (JSON.parse(readFileSync(paths.failure, 'utf8')) as { message?: string }).message
      } catch {
        return undefined
      }
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      watchFs.listing[root] = { 'a.ts': fileEntry('a' + String(attempt + 1)) }
      rootWatch.emit()
      await until(() => attempts === attempt)
      await until(() => failureMessage()?.includes('watch build failure ' + String(attempt)) === true)
      if (attempt < 3) {
        await until(() => watcher.getPendingFiles().includes('a.ts'))
        expect(watcher.isDegraded()).toBe(false)
        expect(h.watchStates).toEqual([{ watching: true, at: 1_000_000 }])
      }
    }
    await until(() => watcher.isDegraded())
    expect(h.builds).toHaveLength(3)
    expect(h.watchStates).toEqual([
      { watching: true, at: 1_000_000 },
      { watching: false, code: 'SYNC_FAILURE_LIMIT', at: 1_000_000 },
    ])
    const reason = h.degradedReasons[0]!
    expect(reason.code).toBe('SYNC_FAILURE_LIMIT')
    expect(((reason as { readonly cause: Error }).cause).message).toBe('watch build failure 3')
    // A degraded watcher is one-way until a fresh start: later events must not rebuild.
    watchFs.listing[root] = { 'a.ts': fileEntry('a9') }
    rootWatch.emit()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(attempts).toBe(3)
    expect(h.builds).toHaveLength(3)
  })

  it('does not count an unchanged re-listing as a failed sync', async () => {
    const root = normalizeRootPath('/work/alpha')
    const watchFs = makeWatcherFs({ [root]: { 'a.ts': fileEntry('a1') } })
    const h = harness({ realWatcher: true, fs: watchFs.fs })
    const scope = scopeForRoots([root], h.storeDir)
    await writeFreshUnified(h.storeDir, scope)
    let attempts = 0
    h.setBuild(async () => { attempts += 1; throw new Error('empty diff guard failure ' + String(attempts)) })
    h.manager.onScopePinned('s1', scope)
    await until(() => h.watchStates.length === 1 && watchFs.watches.some(watch => watch.targetKey === root))
    const watcher = h.realWatchers[0]!
    const rootWatch = watchFs.watches.find(watch => watch.targetKey === root)!
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      watchFs.listing[root] = { 'a.ts': fileEntry('a' + String(attempt + 1)) }
      rootWatch.emit()
      await until(() => attempts === attempt && watcher.getPendingFiles().includes('a.ts'))
    }
    // The event is real but the listing is identical, so the empty diff schedules no sync at all.
    rootWatch.emit()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(attempts).toBe(2)
    expect(watcher.isDegraded()).toBe(false)
    expect(h.watchStates).toEqual([{ watching: true, at: 1_000_000 }])
    // Only the next real change is the third consecutive failure.
    watchFs.listing[root] = { 'a.ts': fileEntry('a4') }
    rootWatch.emit()
    await until(() => watcher.isDegraded())
    expect(attempts).toBe(3)
    expect(h.degradedReasons).toHaveLength(1)
    expect(h.degradedReasons[0]!.code).toBe('SYNC_FAILURE_LIMIT')
  })

  it('shares an in-flight build as one successful sync without counting a failure', async () => {
    const root = normalizeRootPath('/work/alpha')
    const watchFs = makeWatcherFs({ [root]: { 'a.ts': fileEntry('a1') } })
    const h = harness({ realWatcher: true, fs: watchFs.fs })
    const scope = scopeForRoots([root], h.storeDir)
    await writeFreshUnified(h.storeDir, scope)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    let failures = 0
    h.setBuild(async () => { failures += 1; throw new Error('pre-share failure ' + String(failures)) })
    h.manager.onScopePinned('s1', scope)
    await until(() => h.watchStates.length === 1 && watchFs.watches.some(watch => watch.targetKey === root))
    const watcher = h.realWatchers[0]!
    const rootWatch = watchFs.watches.find(watch => watch.targetKey === root)!
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      watchFs.listing[root] = { 'a.ts': fileEntry('a' + String(attempt + 1)) }
      rootWatch.emit()
      await until(() => failures === attempt && watcher.getPendingFiles().includes('a.ts'))
    }
    expect(watcher.isDegraded()).toBe(false)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    h.setBuild(async (candidate) => { await gate; return report(candidate.graphId) })
    const explicit = h.manager.indexExplicit(scope)
    await until(() => h.builds.length === 3)
    watchFs.listing[root] = { 'a.ts': fileEntry('a4') }
    rootWatch.emit()
    // The debounce fires while the explicit build is held open; the watcher joins it, no fourth build.
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(h.builds).toHaveLength(3)
    expect(watcher.isDegraded()).toBe(false)
    release()
    await explicit
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(h.builds).toHaveLength(3)
    expect(watcher.isDegraded()).toBe(false)
    expect(h.degradedReasons).toEqual([])
    // The shared success reset the count: three fresh consecutive failures are needed to degrade.
    let postShareFailures = 0
    h.setBuild(async () => { postShareFailures += 1; throw new Error('post-share failure ' + String(postShareFailures)) })
    const failureMessage = (): string | undefined => {
      try {
        return (JSON.parse(readFileSync(paths.failure, 'utf8')) as { message?: string }).message
      } catch {
        return undefined
      }
    }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      watchFs.listing[root] = { 'a.ts': fileEntry('a' + String(attempt + 4)) }
      rootWatch.emit()
      await until(() => postShareFailures === attempt)
      await until(() => failureMessage()?.includes('post-share failure ' + String(attempt)) === true)
      if (attempt < 3) {
        await until(() => watcher.getPendingFiles().includes('a.ts'))
        expect(watcher.isDegraded()).toBe(false)
      }
    }
    await until(() => watcher.isDegraded())
    expect(h.builds).toHaveLength(6)
    expect(h.degradedReasons).toHaveLength(1)
    expect(h.degradedReasons[0]!.code).toBe('SYNC_FAILURE_LIMIT')
  })

  it('counts a shared in-flight failure once without a duplicate build and preserves its cause', async () => {
    const root = normalizeRootPath('/work/alpha')
    const watchFs = makeWatcherFs({ [root]: { 'a.ts': fileEntry('a1') } })
    const h = harness({ realWatcher: true, fs: watchFs.fs })
    const scope = scopeForRoots([root], h.storeDir)
    await writeFreshUnified(h.storeDir, scope)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    let rejectShared!: (error: Error) => void
    h.setBuild(() => new Promise<CodegraphIndexReport>((_resolve, reject) => { rejectShared = reject }))
    h.manager.onScopePinned('s1', scope)
    await until(() => h.watchStates.length === 1 && watchFs.watches.some(watch => watch.targetKey === root))
    const watcher = h.realWatchers[0]!
    const rootWatch = watchFs.watches.find(watch => watch.targetKey === root)!
    const explicit = h.manager.indexExplicit(scope)
    await until(() => h.builds.length === 1 && rejectShared !== undefined)
    watchFs.listing[root] = { 'a.ts': fileEntry('a2') }
    rootWatch.emit()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(h.builds).toHaveLength(1)
    rejectShared(new Error('shared build exploded'))
    await expect(explicit).rejects.toThrow('shared build exploded')
    await until(() => watcher.getPendingFiles().includes('a.ts'))
    const failure = JSON.parse(readFileSync(paths.failure, 'utf8')) as { message: string; source: string }
    expect(failure.source).toBe('tool')
    expect(failure.message).toContain('shared build exploded')
    // Classification: a shared in-flight rejection is still a real failed rebuild for the watcher
    // waiting on it, so it counts once (the entry keeps its originating 'tool' last-error source).
    expect(h.builds).toHaveLength(1)
    expect(watcher.isDegraded()).toBe(false)
    let watchFailures = 0
    h.setBuild(async () => { watchFailures += 1; throw new Error('following watch failure ' + String(watchFailures)) })
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      watchFs.listing[root] = { 'a.ts': fileEntry('a' + String(attempt + 2)) }
      rootWatch.emit()
      await until(() => watchFailures === attempt && watcher.getPendingFiles().includes('a.ts'))
      if (attempt === 1) expect(watcher.isDegraded()).toBe(false)
    }
    await until(() => watcher.isDegraded())
    expect(h.builds).toHaveLength(3)
    const reason = h.degradedReasons[0]!
    expect(reason.code).toBe('SYNC_FAILURE_LIMIT')
    expect(((reason as { readonly cause: Error }).cause).message).toBe('following watch failure 2')
  })

  it('does not arm a watcher when watch policy disallows it or auto-indexing is off, and stops watching on shutdown', async () => {
    const off = harness({ autoIndexOnSession: false })
    const scopeOff = scopeFor(off.storeDir, ['alpha', 'beta'])
    off.manager.onScopePinned('s1', scopeOff)
    expect(off.builds).toHaveLength(0)
    expect(off.watchers).toHaveLength(0)
    const denied = harness({ watchAllowed: false })
    const scopeDenied = scopeFor(denied.storeDir, ['alpha', 'beta'])
    denied.manager.onScopePinned('s1', scopeDenied)
    await until(() => denied.builds.length === 1)
    await until(() => !denied.manager.isBuilding(scopeDenied.graphId))
    expect(denied.watchers).toHaveLength(0)
    const normal = harness()
    const scope = scopeFor(normal.storeDir, ['alpha', 'beta'])
    normal.manager.onScopePinned('s1', scope)
    await until(() => normal.watchers.length === 1)
    normal.manager.shutdown()
    expect(normal.watchers[0]!.stopped).toBe(1)
    expect(normal.manager.hasWatcher(scope.graphId)).toBe(false)
  })

  it('auto-indexes a pinned multi-root session through the plugin without writing into either source root', async () => {
    const base = tempDir()
    const a = join(base, 'alpha')
    const b = join(base, 'beta')
    const store = join(base, 'store')
    for (const [root, text] of [[a, 'export function a() { return 1 }\n'], [b, "import { a } from '../../alpha/src/a'\nexport function b() { return a() }\n"]] as const) {
      mkdirSync(join(root, 'src'), { recursive: true })
      writeFileSync(join(root, 'src', text.includes('b()') ? 'b.ts' : 'a.ts'), text)
    }
    const sessionId = SessionId('sess-runtime')
    const registry = {
      get: (id: string) => id === 'w1' ? { id: 'w1', defaultEnvironmentId: 'e1', sessionIds: [sessionId] } : undefined,
      resolveBySession: (id: string) => id === sessionId ? { id: 'w1', defaultEnvironmentId: 'e1', sessionIds: [sessionId] } : undefined,
      environments: { get: (id: string) => id === 'e1' ? { resources: [{ kind: 'dir', path: a }, { kind: 'dir', path: b }] } : undefined },
    }
    const ctx = new Context()
    try {
      await ctx.plugin(SessionDataService, [])
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(LocalFileSystem, { cwd: a })
      ctx.provide('workspaceRegistry' as never, registry as never)
      await ctx.plugin(Codegraph, { workspaceStoreDir: store, maxWorkspaceRoots: 8 })
      await ctx.plugin(CodegraphSqlite)
      await ctx.plugin(CodegraphTreeSitter, { watch: false, autoIndexOnSession: true, autoRefreshAfterMs: 60_000, autoIndexMaxFiles: 100 })
      const messages: { readonly name: string; readonly args: unknown[] }[] = []
      ctx.logger.exporter({ export(message) { messages.push({ name: message.name, args: message.args }) } })
      const session = { id: sessionId, header: { version: 4, id: sessionId, createdAt: 0, cwd: a }, inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], eventAt: () => undefined } as unknown as Session
      const agentScope = ctx.plugin(() => {})
      const agent = {
        id: sessionId, options: {}, session, model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: agentScope.ctx,
        followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
        runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
      } as unknown as Agent
      ctx.agents.enter(agent)
      const graphId = workspaceGraphId([rootId(a), rootId(b)])
      const paths = workspaceGraphPaths(store, graphId)
      await ctx.agents.announce(agent, 'startup')
      await until(() => existsSync(paths.database) && existsSync(paths.manifest) && existsSync(paths.status), 15_000)
      expect(existsSync(join(a, '.codegraph'))).toBe(false)
      expect(existsSync(join(b, '.codegraph'))).toBe(false)
      const status = await ctx.codegraph.query({ operation: 'status', roots: [a, b] })
      expect(status.indexed).toBe(true)
      expect(status.scope).toMatchObject({ kind: 'graph', graphId, partial: false })
      const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8')) as { graphId: string; format: number }
      expect(manifest.graphId).toBe(graphId)
      expect(manifest.format).toBe(5)
      const isBuildCompleted = (message: { readonly name: string; readonly args: unknown[] }): boolean => message.name === 'codegraph-tree-sitter' && typeof message.args[0] === 'object' && message.args[0] !== null && (message.args[0] as { event?: unknown }).event === 'build-completed'
      await until(() => messages.some(isBuildCompleted))
      const nodeLogs = messages.filter(message => message.name === 'codegraph-tree-sitter' && typeof message.args[0] === 'object' && message.args[0] !== null)
      expect(nodeLogs).toContainEqual(expect.objectContaining({ args: [expect.objectContaining({ event: 'build-completed', graphId })] }))
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)
})
