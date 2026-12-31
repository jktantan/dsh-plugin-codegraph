import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CodegraphError, resolveWorkspaceStoreDir, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import { registerCommands } from '../src/command.ts'
import {
  clearCommandRuns,
  commandRunHint,
  COMMAND_LOG_WINDOW_MS,
  recentCommandRun,
  recordCommandRun,
} from '../src/command-log.ts'

const NOW = Date.UTC(2026, 10, 3, 3, 0)

const dirs: string[] = []

afterEach(async () => {
  clearCommandRuns()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })))
})

describe('recordCommandRun / recentCommandRun', () => {
  it('remembers the last run for an agent', () => {
    recordCommandRun('agent-1', { input: 'index', text: '已重建：2 文件', ok: true, at: NOW })
    expect(recentCommandRun('agent-1', NOW)).toEqual({ input: 'index', text: '已重建：2 文件', ok: true, at: NOW })
  })

  it('keeps agents apart', () => {
    recordCommandRun('agent-1', { input: 'status', text: 'one', ok: true, at: NOW })
    recordCommandRun('agent-2', { input: 'files', text: 'two', ok: true, at: NOW })
    expect(recentCommandRun('agent-1', NOW)?.text).toBe('one')
    expect(recentCommandRun('agent-2', NOW)?.text).toBe('two')
  })

  it('overwrites instead of accumulating per agent', () => {
    recordCommandRun('agent-1', { input: 'status', text: 'first', ok: true, at: NOW })
    recordCommandRun('agent-1', { input: 'index', text: 'second', ok: true, at: NOW + 1 })
    expect(recentCommandRun('agent-1', NOW + 1)?.text).toBe('second')
  })

  it('answers undefined for an agent that never ran one', () => {
    expect(recentCommandRun('nobody', NOW)).toBeUndefined()
  })

  it('answers undefined when the assembly carries no agent id', () => {
    recordCommandRun('agent-1', { input: 'status', text: 'x', ok: true, at: NOW })
    expect(recentCommandRun(undefined, NOW)).toBeUndefined()
  })

  it('forgets a run once it is past the window', () => {
    recordCommandRun('agent-1', { input: 'status', text: 'x', ok: true, at: NOW })
    expect(recentCommandRun('agent-1', NOW + COMMAND_LOG_WINDOW_MS)).toBeDefined()
    expect(recentCommandRun('agent-1', NOW + COMMAND_LOG_WINDOW_MS + 1)).toBeUndefined()
  })

  it('ignores a run recorded without an agent id', () => {
    recordCommandRun('', { input: 'status', text: 'x', ok: true, at: NOW })
    expect(recentCommandRun('', NOW)).toBeUndefined()
  })

  it('drops the oldest agent once the memory is full', () => {
    for (let index = 0; index < 200; index++) {
      recordCommandRun(`agent-${index}`, { input: 'status', text: 'x', ok: true, at: NOW })
    }
    recordCommandRun('agent-overflow', { input: 'status', text: 'x', ok: true, at: NOW })
    expect(recentCommandRun('agent-0', NOW)).toBeUndefined()
    expect(recentCommandRun('agent-overflow', NOW)).toBeDefined()
  })
})

describe('commandRunHint', () => {
  it('says nothing when no command ran', () => {
    expect(commandRunHint('agent-1', NOW)).toBe('')
  })

  it('reports a bare command as status', () => {
    recordCommandRun('agent-1', { input: '', text: '已索引：2 文件', ok: true, at: NOW })
    expect(commandRunHint('agent-1', NOW)).toBe(
      'In this session the user ran /codegraph status and saw: 已索引：2 文件',
    )
  })

  it('carries the subcommand the user actually typed', () => {
    recordCommandRun('agent-1', { input: 'files *report*', text: 'a.ts  typescript  3 声明', ok: true, at: NOW })
    expect(commandRunHint('agent-1', NOW)).toBe(
      'In this session the user ran /codegraph files *report* and saw: a.ts  typescript  3 声明',
    )
  })

  it('says a failed command failed', () => {
    recordCommandRun('agent-1', { input: 'index', text: 'Error: boom', ok: false, at: NOW })
    expect(commandRunHint('agent-1', NOW)).toBe(
      'In this session the user ran /codegraph index and it failed: Error: boom',
    )
  })

  it('keeps only the first line of a multi-line answer', () => {
    recordCommandRun('agent-1', { input: 'files x', text: 'header\nsecond\nthird', ok: true, at: NOW })
    expect(commandRunHint('agent-1', NOW)).toBe(
      'In this session the user ran /codegraph files x and saw: header',
    )
  })

  it('clips a long first line', () => {
    recordCommandRun('agent-1', { input: 'status', text: 'x'.repeat(300), ok: true, at: NOW })
    const hint = commandRunHint('agent-1', NOW)
    expect(hint.endsWith('…')).toBe(true)
    expect(hint.length).toBeLessThan(300)
  })

  it('says nothing for a stale run', () => {
    recordCommandRun('agent-1', { input: 'index', text: 'x', ok: true, at: NOW })
    expect(commandRunHint('agent-1', NOW + COMMAND_LOG_WINDOW_MS + 1)).toBe('')
  })
})

describe('clearCommandRuns', () => {
  it('forgets everything', () => {
    recordCommandRun('agent-1', { input: 'status', text: 'x', ok: true, at: NOW })
    clearCommandRuns()
    expect(recentCommandRun('agent-1', NOW)).toBeUndefined()
  })
})

type CommandOutcome = { kind: 'success' | 'error'; text: string }
type Handler = (invocation: unknown) => unknown

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codegraph-command-'))
  dirs.push(dir)
  return dir
}

function handlerFor(service: Record<string, unknown>): Handler {
  let captured: Handler | undefined
  const register = (definition: unknown): (() => void) => {
    captured = (definition as { handler: Handler }).handler
    return () => {}
  }
  const ctx = {
    codegraph: service,
    get(key: string) { return key === 'codegraph' ? service : undefined },
    inject(_names: string[], apply: (child: unknown) => void) {
      apply({
        commands: { register },
        effect(run: () => unknown) { return run() },
        get(key: string) { return key === 'codegraph' ? service : undefined },
      })
    },
  }
  registerCommands(ctx as never)
  if (captured === undefined) throw new Error('the command handler was not registered')
  return captured
}

async function run(handler: Handler, root: string, rawInput: string): Promise<CommandOutcome> {
  const invocation = {
    rawInput,
    agent: { id: 'agent-1', session: { id: 'agent-1', header: { cwd: root } } },
  }
  return await handler(invocation) as CommandOutcome
}

function scopeFor(root: string, extra: string[] = []) {
  return scopeForRoots([root, ...extra], resolveWorkspaceStoreDir(process.env))
}

async function writeSidecars(root: string, files: Record<string, unknown>) {
  const scope = scopeFor(root)
  const paths = workspaceGraphPaths(scope.storeDir, scope.graphId)
  await mkdir(paths.directory, { recursive: true })
  for (const [name, value] of Object.entries(files)) {
    await writeFile(join(paths.directory, name), JSON.stringify(value))
  }
  // The reader prefers the unified sidecars only when the graph database exists; the service is
  // stubbed in these tests, so the presence marker is all the path resolution needs.
  await writeFile(paths.database, '')
  return { scope, paths }
}

function status(projectRoot: string, overrides: Record<string, unknown> = {}) {
  return {
    kind: 'status', indexed: true, projectRoot,
    fileCount: 12, nodeCount: 34, edgeCount: 56,
    languages: [{ language: 'typescript', fileCount: 9 }, { language: 'java', fileCount: 3 }],
    formatVersion: 5, indexedAt: NOW, staleFileCount: 0, staleFileCountTruncated: false,
    ...overrides,
  }
}

describe('registered command behavior', () => {
  it('reports measured freshness, languages, watch degradation and failure in status', async () => {
    const root = await tempDir()
    const { paths } = await writeSidecars(root, {
      'watch-state.json': { watching: false, code: 'WATCH_COST_EXCEEDED', at: NOW },
      'last-error.json': { failedAt: NOW, message: 'watcher rebuild failed', source: 'watch' },
    })
    const handler = handlerFor({ query: async () => status(root, { staleFileCount: 2, staleFileCountTruncated: true }) })
    const result = await run(handler, root, 'status')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('已索引：12 文件 / 34 声明 / 56 关系（2026-11-03T03:00Z）')
    expect(result.text).toContain('语言：typescript 9、java 3。')
    expect(result.text).toContain('过期文件：2 个（已达到新鲜度检查上限，实际可能更多）。')
    expect(result.text).toContain('上次索引尝试（watch）失败：watcher rebuild failed。可以跑 /codegraph index 重试。')
    expect(result.text).toContain('实时重建：未运行（监看已停止，原因代码：WATCH_COST_EXCEEDED）；修改后不会自动刷新，请运行 /codegraph index。')
    expect(result.text).not.toContain('实时重建：运行中')
    expect(paths.failure).toContain('last-error.json')
  })

  it('does not invent a stale zero when a bounded freshness check is unknown, and reports a running watcher', async () => {
    const root = await tempDir()
    await writeSidecars(root, { 'watch-state.json': { watching: true, at: NOW } })
    const handler = handlerFor({ query: async () => status(root, {
      languages: [{ language: 'typescript', fileCount: 2 }],
      staleFileCount: undefined,
      staleFileCountTruncated: true,
    }) })
    const result = await run(handler, root, 'status')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('过期文件：未知（已达到新鲜度检查上限，结果可能不完整）。')
    expect(result.text).not.toContain('过期文件：0')
    expect(result.text).toContain('实时重建：运行中。')
  })

  it('reports a measured zero stale-file count and omits watch state that was never recorded', async () => {
    const root = await tempDir()
    const handler = handlerFor({ query: async () => status(root) })
    const result = await run(handler, root, 'status')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('过期文件：0 个。')
    expect(result.text).not.toContain('过期文件：未知')
    expect(result.text).not.toContain('实时重建：')
  })

  it('keeps an unavailable status honest while still showing recorded failure and watch records', async () => {
    const root = await tempDir()
    await writeSidecars(root, {
      'watch-state.json': { watching: false, code: 'WATCH_OVER_BUDGET', at: NOW },
      'last-error.json': { failedAt: NOW, message: 'initial build failed', source: 'auto' },
    })
    const handler = handlerFor({ query: async () => { throw new CodegraphError('no graph store has indexed this workspace', 'CODEGRAPH_UNAVAILABLE') } })
    const result = await run(handler, root, 'status')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('这个工作区图谱还没有索引。先跑 /codegraph index')
    expect(result.text).toContain('上次索引尝试（auto）失败：initial build failed。可以跑 /codegraph index 重试。')
    expect(result.text).toContain('实时重建：未运行（监看已停止，原因代码：WATCH_OVER_BUDGET）')
    expect(result.text).not.toContain('已索引：')
    expect(result.text).not.toContain('过期文件')
    expect(result.text).not.toContain('语言：')
    expect(result.text).not.toContain('实时重建：运行中')
  })

  it('maps each stable service error code with its original diagnostic and an actionable next step', async () => {
    const root = await tempDir()
    const codes = [
      'CODEGRAPH_UNAVAILABLE', 'CODEGRAPH_MALFORMED_INDEX', 'CODEGRAPH_UNSUPPORTED_FORMAT',
      'CODEGRAPH_CANCELLED', 'CODEGRAPH_TIMEOUT', 'CODEGRAPH_WORKSPACE_TOO_LARGE',
      'CODEGRAPH_ROOT_AMBIGUOUS', 'CODEGRAPH_ROOT_REQUIRED', 'CODEGRAPH_INVALID_REQUEST',
      'CODEGRAPH_WORKSPACE_REQUIRED', 'CODEGRAPH_NO_INDEXER', 'CODEGRAPH_INVALID_PROVIDER',
      'CODEGRAPH_CONFLICT', 'CODEGRAPH_DISPOSED',
    ]
    for (const code of codes) {
      const diagnostic = 'original diagnostic for ' + code
      const handler = handlerFor({ query: async () => { throw new CodegraphError(diagnostic, code) } })
      const result = await run(handler, root, 'files *.ts')
      expect(result.kind).toBe('error')
      expect(result.text).toContain('[' + code + ']')
      expect(result.text).toContain(diagnostic)
      expect(result.text).toContain('下一步：')
    }
  })

  it('preserves plain and unknown-coded errors verbatim instead of disguising them as known failures', async () => {
    const root = await tempDir()
    const failures = [
      new Error('seam down'),
      Object.assign(new Error('new backend fault'), { code: 'CODEGRAPH_SOMETHING_NEW' }),
    ]
    for (const failure of failures) {
      const handler = handlerFor({ query: async () => { throw failure } })
      const result = await run(handler, root, 'status')
      expect(result).toEqual({ kind: 'error', text: String(failure) })
      expect(result.text).not.toContain('[CODEGRAPH_')
      expect(result.text).not.toContain('下一步：')
    }
  })

  it('explains how to recover when the session workspace exceeds the root limit', async () => {
    const first = await tempDir()
    const second = await tempDir()
    const scope = scopeForRoots([first, second], resolveWorkspaceStoreDir(process.env))
    let queried = false
    const handler = handlerFor({
      pinnedSessionScope: () => ({ reason: 'too-large', scope }),
      workspaceStoreOptions: () => ({ storeDir: scope.storeDir, maxWorkspaceRoots: 1 }),
      query: async () => { queried = true; return status(first) },
    })
    const result = await run(handler, first, 'status')
    expect(result.kind).toBe('error')
    expect(queried).toBe(false)
    expect(result.text).toContain('[CODEGRAPH_WORKSPACE_TOO_LARGE]')
    expect(result.text).toContain('当前会话工作区有 2 个根，超过上限 1 个')
    expect(result.text.toLowerCase()).toContain(basename(first).toLowerCase())
    expect(result.text.toLowerCase()).toContain(basename(second).toLowerCase())
    expect(result.text).toContain('下一步：')
    expect(result.text).toContain('/codegraph')
  })

  it('lists candidate roots for an ambiguous selector and available roots for an unknown selector', async () => {
    const root = await tempDir()
    const ambiguous = Object.assign(new CodegraphError('root selector "api" is ambiguous', 'CODEGRAPH_ROOT_AMBIGUOUS'), {
      details: { reason: 'root-ambiguous', candidates: [
        { label: 'api', rootId: 'root-one', path: '/repos/one/api' },
        { label: 'api', rootId: 'root-two', path: '/repos/two/api' },
      ] },
    })
    const ambiguousResult = await run(handlerFor({ query: async () => { throw ambiguous } }), root, 'files x')
    expect(ambiguousResult.kind).toBe('error')
    expect(ambiguousResult.text).toContain('[CODEGRAPH_ROOT_AMBIGUOUS]')
    expect(ambiguousResult.text).toContain('root selector "api" is ambiguous')
    expect(ambiguousResult.text).toContain('root-one')
    expect(ambiguousResult.text).toContain('/repos/two/api')
    expect(ambiguousResult.text).toContain('下一步：')
    expect(ambiguousResult.text).not.toBe(String(ambiguous))

    const unknown = Object.assign(new CodegraphError('unknown root "missing"', 'CODEGRAPH_ROOT_REQUIRED'), {
      details: { reason: 'root-unknown', roots: [{ label: 'web', rootId: 'root-web', path: '/repos/web' }] },
    })
    const unknownResult = await run(handlerFor({ query: async () => { throw unknown } }), root, 'files x')
    expect(unknownResult.kind).toBe('error')
    expect(unknownResult.text).toContain('[CODEGRAPH_ROOT_REQUIRED]')
    expect(unknownResult.text).toContain('root-web')
    expect(unknownResult.text).toContain('/repos/web')
    expect(unknownResult.text).toContain('下一步：')
    expect(unknownResult.text).not.toBe(String(unknown))
  })

  it('reports when indexing started and the measured elapsed time with its final result', async () => {
    const root = await tempDir()
    const scope = scopeFor(root)
    const handler = handlerFor({
      index: async () => {
        await new Promise(resolve => setTimeout(resolve, 20))
        return {
          projectRoot: root, filesIndexed: 3, nodeCount: 5, edgeCount: 2,
          unresolvedCount: 0, unresolvedLikelyInternalCount: 0,
          filesReused: 0, filesSkipped: 0, filesMinified: 0,
          languages: [{ language: 'typescript', fileCount: 3 }], graphId: scope.graphId, roots: [],
        }
      },
      query: async () => ({ kind: 'status', scope: { kind: 'graph', graphId: scope.graphId, legacy: false, partial: false, roots: [] } }),
    })
    const before = Date.now()
    const result = await run(handler, root, 'index')
    const after = Date.now()
    expect(result.kind).toBe('success')
    const timing = result.text.match(/开始重建：([^；]+)；耗时：([0-9.]+) ms。/)
    expect(timing).not.toBeNull()
    if (timing !== null) {
      const startedAt = Date.parse(timing[1] as string)
      expect(startedAt).toBeGreaterThanOrEqual(before)
      expect(startedAt).toBeLessThanOrEqual(after)
      expect(Number(timing[2])).toBeGreaterThan(0)
    }
    expect(result.text).toContain('已重建 ' + scope.graphId + '：3 文件 / 5 符号')
    expect(result.text).not.toContain('后台')
  })
})
