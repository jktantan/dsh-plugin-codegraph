/** Workspace runtime manager: shared in-flight builds, bounded auto-index, watcher reference counts, timeout/abort and GC hand-off (SPEC-2 §10). */
import { afterEach, describe, expect, it } from 'vitest'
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
import { WorkspaceRuntimeManager } from '../src/workspace-manager.ts'
import * as CodegraphSqlite from '../../sqlite/src/index.ts'
import * as CodegraphTreeSitter from '../src/index.ts'
import type { WatchConfig, WatchFileSystem, Watcher } from '../src/watcher.ts'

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
function harness(overrides: { autoIndexOnSession?: boolean; autoRefreshAfterMs?: number; autoIndexMaxFiles?: number; autoIndexTimeoutMs?: number; watchAllowed?: boolean } = {}) {
  const storeDir = tempDir()
  const builds: { scope: CodegraphScope; signal: AbortSignal }[] = []
  const watchers: FakeWatcherRecord[] = []
  const watched: FakeWatcherRecord[] = []
  const failures: string[] = []
  const logs: string[] = []
  const gcCalls: string[][] = []
  const watchStates: unknown[] = []
  let now = 1_000_000
  let buildImpl: (scope: CodegraphScope, signal: AbortSignal) => Promise<CodegraphIndexReport> = async (scope) => report(scope.graphId)
  const manager = new WorkspaceRuntimeManager({
    autoRefreshAfterMs: overrides.autoRefreshAfterMs ?? 60_000,
    autoIndexMaxFiles: overrides.autoIndexMaxFiles ?? 2,
    autoIndexTimeoutMs: overrides.autoIndexTimeoutMs ?? 1_000,
    autoIndexOnSession: overrides.autoIndexOnSession ?? true,
    exclude: ['.git'],
    respectGitignore: false,
    watchDebounceMs: 1,
    maxWatchedDirectories: 10,
    maxWatchedEntries: 100,
    watchAllowed: () => overrides.watchAllowed ?? true,
  }, {
    fs: fakeFs,
    build: (scope, signal) => { builds.push({ scope, signal }); return buildImpl(scope, signal) },
    createWatcher: (config) => {
      const record: FakeWatcherRecord = { config, started: 0, stopped: 0 }
      watchers.push(record)
      return { start: () => { record.started += 1 }, stop: () => { record.stopped += 1 }, isDegraded: () => false, getPendingFiles: () => [] } satisfies Watcher
    },
    gc: async (protectedIds) => { gcCalls.push([...protectedIds]); return { deleted: [], retained: [], failed: [] } },
    recordWatchState: (_scope, state) => { watchStates.push(state) },
    log: message => logs.push(message),
    now: () => now,
  })
  return { manager, storeDir, builds, watchers, watched, failures, logs, gcCalls, watchStates, setNow: (value: number) => { now = value }, setBuild: (fn: typeof buildImpl) => { buildImpl = fn } }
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

  it('times out a hung automatic build, records the reason, frees the slot and aborts the signal', async () => {
    const h = harness({ autoIndexTimeoutMs: 20 })
    const scope = scopeFor(h.storeDir, ['alpha', 'beta'])
    let aborted = false
    h.setBuild((_s, signal) => new Promise<CodegraphIndexReport>(() => { signal.addEventListener('abort', () => { aborted = true }) }))
    h.manager.onScopePinned('s1', scope)
    const paths = workspaceGraphPaths(h.storeDir, scope.graphId)
    await until(() => existsSync(paths.failure) && !h.manager.isBuilding(scope.graphId))
    expect(aborted).toBe(true)
    expect(JSON.parse(readFileSync(paths.failure, 'utf8')).message).toContain('timed out')
    h.setBuild(async (s) => report(s.graphId))
    await h.manager.indexExplicit(scope)
    expect(h.builds).toHaveLength(2)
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
    await record.config.sync()
    expect(h.builds).toHaveLength(1)
    expect(h.builds[0]!.scope.graphId).toBe(scope.graphId)
    record.config.onWatching?.()
    record.config.onDegraded?.({ code: 'WATCH_LIMIT_EXCEEDED' })
    expect(h.watchStates).toEqual([{ watching: true, at: 1_000_000 }, { watching: false, code: 'WATCH_LIMIT_EXCEEDED', at: 1_000_000 }])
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
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)
})
