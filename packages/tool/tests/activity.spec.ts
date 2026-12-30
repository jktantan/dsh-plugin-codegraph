import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createToolActivityTracker } from '../src/activity.ts'
import {
  ACTIVITY_FILE_DOMAIN, MAX_ACTIVITY_ERROR_CHARS, MAX_ACTIVITY_FILE_BYTES, MAX_ACTIVITY_OPERATION_CHARS,
  MAX_ACTIVITY_RECENT_CALLS, MAX_ACTIVITY_SESSION_ID_LENGTH, MAX_ACTIVITY_STATUS_CHARS, MAX_ACTIVITY_SUBJECT_CHARS,
  activityFileName, activityFilePath, canonicalActivitySessionId, createFileActivityStore,
  serializePersistedActivity, validatePersistedActivity,
} from '../src/activity-store.ts'
import type { ActivityStore, PersistedActivityV1, PersistedToolCallRecord } from '../src/activity-store.ts'
import { reconcileActivityFiles, startActivityCleanup } from '../src/activity-cleanup.ts'
import type { ActivityCleanupContext, StartActivityCleanupOptions } from '../src/activity-cleanup.ts'

const tempDirs: string[] = []
function tempDir(prefix = 'codegraph-activity-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  vi.useRealTimers()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function callRecord(id: number, overrides: Partial<PersistedToolCallRecord> = {}): PersistedToolCallRecord {
  return { id, tool: 'codegraph', operation: 'search', startedAt: 1000 + id, durationMs: 2, ok: true, background: false, ...overrides }
}
function makeSnapshot(sessionId: string, calls: PersistedToolCallRecord[], overrides: Partial<PersistedActivityV1> = {}): PersistedActivityV1 {
  const queryCalls = calls.filter(call => call.tool === 'codegraph').length
  const indexCalls = calls.filter(call => call.tool === 'codegraph_index').length
  const first = calls[0]
  return {
    version: 1, sessionId, updatedAt: 5000,
    nextId: calls.reduce((max, call) => Math.max(max, call.id), 0) + 1,
    totalCalls: calls.length, queryCalls, indexCalls, failedCalls: calls.filter(call => !call.ok).length,
    lastCallAt: first?.startedAt ?? null, lastTool: first?.tool ?? null, lastOperation: first?.operation ?? null,
    calls, ...overrides,
  }
}
function readActivityJson(filePath: string): Record<string, any> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, any>
}
function fakeCtx(services: Record<string, unknown> = {}): ActivityCleanupContext & { listeners: Map<string, Array<(...args: unknown[]) => void>> } {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  return {
    listeners,
    get(name: string) { return services[name] },
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1) }
    },
  }
}
async function seedActivity(store: ActivityStore, sessionId: string, operation = 'status'): Promise<void> {
  const tracker = createToolActivityTracker({ now: () => 1000, store })
  await tracker.track(sessionId, { tool: 'codegraph', operation }, async () => 'ok')
}
async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return predicate()
}

describe('session tool activity tracker', () => {
  it('records real invocations per session with durations and background outcome', async () => {
    let now = 1000
    const tracker = createToolActivityTracker(() => now)
    const first = await tracker.track('s1', { tool: 'codegraph', operation: 'search', subject: 'writeGraph' }, async () => {
      now = 1042
      return 'answer'
    })
    expect(first).toBe('answer')
    now = 2000
    const second = await tracker.track('s1', { tool: 'codegraph_index', operation: 'index', subject: '/work/a' }, async () => {
      now = 2042
      return { status: 'started' as const }
    }, value => value.status === 'started' ? { status: value.status, background: true } : { status: 'completed' })
    expect(second).toEqual({ status: 'started' })
    const summary = tracker.summary('s1')
    expect(summary).toMatchObject({
      totalCalls: 2, queryCalls: 1, indexCalls: 1, failedCalls: 0, inFlightCalls: 0,
      lastCallAt: 2000, lastTool: 'codegraph_index', lastOperation: 'index',
    })
    expect(summary.calls.map(call => [call.tool, call.operation, call.subject, call.startedAt, call.durationMs, call.ok, call.background, call.status])).toEqual([
      ['codegraph_index', 'index', '/work/a', 2000, 42, true, true, 'started'],
      ['codegraph', 'search', 'writeGraph', 1000, 42, true, false, undefined],
    ])
    expect(tracker.summary('other')).toEqual({
      totalCalls: 0, queryCalls: 0, indexCalls: 0, failedCalls: 0, inFlightCalls: 0,
      lastCallAt: null, lastTool: null, lastOperation: null, calls: [],
    })
  })

  it('records failed calls then rethrows the original error', async () => {
    let now = 500
    const tracker = createToolActivityTracker(() => now)
    await expect(tracker.track('s1', { tool: 'codegraph', operation: 'node', subject: 'Missing' }, async () => {
      now = 515
      throw new Error('symbol Missing not found')
    })).rejects.toThrow('symbol Missing not found')
    const summary = tracker.summary('s1')
    expect(summary).toMatchObject({ totalCalls: 1, queryCalls: 1, failedCalls: 1, inFlightCalls: 0 })
    expect(summary.calls[0]).toMatchObject({
      tool: 'codegraph', operation: 'node', subject: 'Missing', durationMs: 15, ok: false,
      error: 'symbol Missing not found',
    })
  })

  it('exposes in-flight and zero session ids without recording them', async () => {
    const tracker = createToolActivityTracker(() => 100)
    let release!: (value: string) => void
    const pending = tracker.track('s1', { tool: 'codegraph_index', operation: 'index' }, () => new Promise<string>((resolve) => { release = resolve }))
    expect(tracker.summary('s1')).toMatchObject({ totalCalls: 1, indexCalls: 1, failedCalls: 0, inFlightCalls: 1 })
    expect(tracker.summary('s1').calls[0]).toMatchObject({ ok: null, durationMs: null, background: false })
    release('done')
    expect(await pending).toBe('done')
    expect(tracker.summary('s1')).toMatchObject({ inFlightCalls: 0 })
    expect(tracker.summary('s1').calls[0]).toMatchObject({ ok: true, durationMs: 0 })
    expect(await tracker.track(undefined, { tool: 'codegraph', operation: 'status' }, async () => 7)).toBe(7)
    expect(await tracker.track('  ', { tool: 'codegraph', operation: 'status' }, async () => 8)).toBe(8)
    expect(tracker.summary('s1').totalCalls).toBe(1)
    expect(tracker.summary('  ').totalCalls).toBe(0)
  })

  it('keeps the newest calls first and bounds both recent calls and tracked sessions', async () => {
    const tracker = createToolActivityTracker(() => 1)
    for (let index = 0; index < 35; index += 1) {
      await tracker.track('s1', { tool: 'codegraph', operation: 'search', subject: String(index) }, async () => index)
    }
    const summary = tracker.summary('s1')
    expect(summary.totalCalls).toBe(35)
    expect(summary.calls).toHaveLength(30)
    expect(summary.calls[0]?.subject).toBe('34')
    expect(summary.calls[29]?.subject).toBe('5')
    for (let index = 0; index < 205; index += 1) await tracker.track('s' + index, { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('s205', { tool: 'codegraph', operation: 'status' }, async () => 1)
    expect(tracker.summary('s0').totalCalls).toBe(0)
    expect(tracker.summary('s1').totalCalls).toBe(0)
    expect(tracker.summary('s205').totalCalls).toBe(1)
  })
})

describe('activity store naming and validation', () => {
  it('canonicalizes only one session- prefix and rejects unusable ids', () => {
    expect(canonicalActivitySessionId('session-abc')).toBe('abc')
    expect(canonicalActivitySessionId('session-session-abc')).toBe('session-abc')
    expect(canonicalActivitySessionId('session-')).toBe('session-')
    expect(canonicalActivitySessionId(' ABC ')).toBe(' ABC ')
    expect(canonicalActivitySessionId('会话-一')).toBe('会话-一')
    expect(canonicalActivitySessionId('a'.repeat(MAX_ACTIVITY_SESSION_ID_LENGTH))).toHaveLength(MAX_ACTIVITY_SESSION_ID_LENGTH)
    expect(canonicalActivitySessionId('a'.repeat(MAX_ACTIVITY_SESSION_ID_LENGTH + 1))).toBeUndefined()
    for (const bad of [undefined, null, 42, '', '   ', 'a\nb', 'a\u0000b', 'a\u007fb']) {
      expect(canonicalActivitySessionId(bad)).toBeUndefined()
    }
  })

  it('names files by a domain-separated sha256 inside the store directory and blocks traversal', async () => {
    const dir = join(tempDir(), 'activity')
    const expected = createHash('sha256').update(ACTIVITY_FILE_DOMAIN + '\0' + 'abc').digest('hex')
    expect(activityFileName('abc')).toBe('s-' + expected + '.json')
    expect(activityFileName('abc')).toMatch(/^s-[0-9a-f]{64}\.json$/)
    expect(activityFilePath(dir, 'session-abc')).toBe(join(dir, activityFileName('abc')))
    for (const raw of ['../../etc/passwd', '..\\..\\x', 'C:\\evil', 'session-../../x', 'CON', 'a/b', '会话/一']) {
      const filePath = activityFilePath(dir, raw)
      expect(filePath).toBeDefined()
      expect(dirname(filePath!)).toBe(resolve(dir))
      expect(filePath!.startsWith(resolve(dir) + sep)).toBe(true)
      expect(filePath!.slice(resolve(dir).length + 1)).toMatch(/^s-[0-9a-f]{64}\.json$/)
      expect(filePath!).not.toContain('..')
    }
    expect(activityFilePath(dir, '   ')).toBeUndefined()
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    const tracker = createToolActivityTracker({ now: () => 10, store })
    await tracker.track('../../escape', { tool: 'codegraph', operation: 'status' }, async () => true)
    expect(existsSync(join(dir, activityFileName('../../escape')))).toBe(true)
    expect(readdirSync(dir).filter(name => name.endsWith('.json'))).toEqual([activityFileName('../../escape')])
    expect(existsSync(join(dirname(dir), activityFileName('../../escape')))).toBe(false)
  })

  it('validates parsed snapshots strictly and rejects contradictory metadata', () => {
    const base = makeSnapshot('s1', [callRecord(1)])
    expect(validatePersistedActivity(base, 's1')).toEqual(base)
    expect(validatePersistedActivity(null, 's1')).toBeUndefined()
    expect(validatePersistedActivity([], 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, version: 2 }, 's1')).toBeUndefined()
    expect(validatePersistedActivity(base, 'other')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, sessionId: 'session-s1' }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, updatedAt: -1 }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, nextId: 0 }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, totalCalls: 2 }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, queryCalls: 0 }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, failedCalls: 2, totalCalls: 1 }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, lastTool: 'nope' }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, calls: [callRecord(1), callRecord(1)] }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, calls: [{ ...callRecord(1), ok: null }] }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, calls: [{ ...callRecord(1), ok: false, error: undefined }] }, 's1')).toEqual({ ...base, calls: [{ ...callRecord(1), ok: false }] })
    expect(validatePersistedActivity({ ...base, calls: [callRecord(1, { subject: 's'.repeat(MAX_ACTIVITY_SUBJECT_CHARS + 1) })] }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, calls: [callRecord(1, { durationMs: -1 })] }, 's1')).toBeUndefined()
    expect(validatePersistedActivity({ ...base, calls: Array.from({ length: 31 }, (_, index) => callRecord(index + 1)), totalCalls: 31, queryCalls: 31 }, 's1')).toBeUndefined()
  })
})

describe('file-backed activity persistence', () => {
  it('writes parseable v1 JSON for start, success, failure and background outcomes and restores on a new tracker', async () => {
    const dir = join(tempDir(), 'activity')
    const warnings: string[] = []
    let now = 1000
    const store = createFileActivityStore({ directory: dir, warn: warning => warnings.push(warning) })
    const tracker = createToolActivityTracker({ now: () => now, store })
    const filePath = join(dir, activityFileName('s1'))
    expect(existsSync(filePath)).toBe(false)

    now = 1000
    expect(await tracker.track('session-s1', { tool: 'codegraph', operation: 'search', subject: 'writeGraph' }, async () => {
      now = 1042
      return 'answer'
    })).toBe('answer')
    expect(existsSync(filePath)).toBe(true)
    expect(readdirSync(dir)).toEqual([activityFileName('s1')])
    const afterSuccess = readActivityJson(filePath)
    expect(afterSuccess).toMatchObject({
      version: 1, sessionId: 's1', updatedAt: 1042, nextId: 2, totalCalls: 1, queryCalls: 1, indexCalls: 0, failedCalls: 0,
      lastCallAt: 1000, lastTool: 'codegraph', lastOperation: 'search',
    })
    expect(afterSuccess.calls).toEqual([{
      id: 1, tool: 'codegraph', operation: 'search', subject: 'writeGraph', startedAt: 1000, durationMs: 42,
      ok: true, background: false,
    }])

    now = 2000
    await tracker.track('s1', { tool: 'codegraph_index', operation: 'index', subject: '/work/a' }, async () => { now = 2042; return { status: 'started' } },
      value => value.status === 'started' ? { status: value.status, background: true } : { status: 'completed' })
    const afterBackground = readActivityJson(filePath)
    expect(afterBackground).toMatchObject({ updatedAt: 2042, nextId: 3, totalCalls: 2, queryCalls: 1, indexCalls: 1, failedCalls: 0, lastCallAt: 2000, lastTool: 'codegraph_index', lastOperation: 'index' })
    expect(afterBackground.calls[0]).toMatchObject({ id: 2, tool: 'codegraph_index', background: true, status: 'started', ok: true, durationMs: 42 })
    expect(afterBackground.calls[1]).toMatchObject({ id: 1 })

    now = 3000
    await expect(tracker.track('s1', { tool: 'codegraph', operation: 'node', subject: 'Missing' }, async () => {
      now = 3015
      throw new Error('symbol Missing not found')
    })).rejects.toThrow('symbol Missing not found')
    const afterFailure = readActivityJson(filePath)
    expect(afterFailure).toMatchObject({ updatedAt: 3015, nextId: 4, totalCalls: 3, queryCalls: 2, indexCalls: 1, failedCalls: 1, lastCallAt: 3000, lastTool: 'codegraph', lastOperation: 'node' })
    expect(afterFailure.calls[0]).toMatchObject({ id: 3, tool: 'codegraph', operation: 'node', subject: 'Missing', ok: false, durationMs: 15, error: 'symbol Missing not found' })
    expect(warnings).toEqual([])

    const restarted = createToolActivityTracker({ now: () => now, store })
    const restored = restarted.summary('session-s1')
    expect(restored).toMatchObject({
      totalCalls: 3, queryCalls: 2, indexCalls: 1, failedCalls: 1, inFlightCalls: 0,
      lastCallAt: 3000, lastTool: 'codegraph', lastOperation: 'node',
    })
    expect(restored.calls.map(call => [call.id, call.tool, call.ok, call.background, call.status, call.error])).toEqual([
      [3, 'codegraph', false, false, undefined, 'symbol Missing not found'],
      [2, 'codegraph_index', true, true, 'started', undefined],
      [1, 'codegraph', true, false, undefined, undefined],
    ])
    now = 4000
    await restarted.track('s1', { tool: 'codegraph', operation: 'status' }, async () => 'fresh')
    const afterRestartCall = readActivityJson(filePath)
    expect(afterRestartCall).toMatchObject({ nextId: 5, totalCalls: 4, queryCalls: 3, lastCallAt: 4000, lastTool: 'codegraph', lastOperation: 'status' })
    expect(afterRestartCall.calls[0]).toMatchObject({ id: 4, operation: 'status', ok: true })
  })

  it('keeps in-flight calls in memory only and drops them from restart semantics', async () => {
    const dir = join(tempDir(), 'activity')
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    const tracker = createToolActivityTracker({ now: () => 500, store })
    await tracker.track('s1', { tool: 'codegraph', operation: 'status' }, async () => 'first')
    const filePath = join(dir, activityFileName('s1'))
    const settledBefore = readActivityJson(filePath)
    let release!: (value: string) => void
    const pending = tracker.track('session-s1', { tool: 'codegraph_index', operation: 'index' }, () => new Promise<string>(resolve => { release = resolve }))
    expect(tracker.summary('s1')).toMatchObject({ totalCalls: 2, indexCalls: 1, inFlightCalls: 1 })
    expect(tracker.summary('s1').calls[0]).toMatchObject({ id: 2, ok: null, durationMs: null })
    expect(readActivityJson(filePath)).toEqual(settledBefore)
    release('done')
    expect(await pending).toBe('done')
    const settledAfter = readActivityJson(filePath)
    expect(settledAfter).toMatchObject({ totalCalls: 2, indexCalls: 1, nextId: 3 })
    expect('inFlightCalls' in settledAfter).toBe(false)
    expect(settledAfter.calls.map((call: any) => [call.id, call.ok])).toEqual([[2, true], [1, true]])
    const restarted = createToolActivityTracker({ now: () => 500, store })
    expect(restarted.summary('s1')).toMatchObject({ totalCalls: 2, inFlightCalls: 0 })
    expect(restarted.summary('s1').calls.every(call => call.ok !== null)).toBe(true)
  })

  it('clips oversized fields, bounds the retained calls and enforces the 64 KiB file cap', async () => {
    const dir = join(tempDir(), 'activity')
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    const tracker = createToolActivityTracker({ now: () => 1000, store })
    await tracker.track('s1', { tool: 'codegraph', operation: 'op'.repeat(100), subject: 's'.repeat(500) }, async () => 'ok', () => ({ status: 't'.repeat(200), background: true }))
    const filePath = join(dir, activityFileName('s1'))
    const first = readActivityJson(filePath)
    expect(first.calls[0].subject).toHaveLength(MAX_ACTIVITY_SUBJECT_CHARS)
    expect(first.calls[0].subject.endsWith('...')).toBe(true)
    expect(first.calls[0].operation).toHaveLength(MAX_ACTIVITY_OPERATION_CHARS)
    expect(first.calls[0].status).toHaveLength(MAX_ACTIVITY_STATUS_CHARS)
    expect(first.calls[0].status.endsWith('...')).toBe(true)
    expect(statSync(filePath).size).toBeLessThanOrEqual(MAX_ACTIVITY_FILE_BYTES)

    const tracker2 = createToolActivityTracker({ now: () => 2000, store })
    await expect(tracker2.track('s1', { tool: 'codegraph', operation: 'node' }, async () => { throw new Error('e'.repeat(800)) })).rejects.toThrow()
    const withError = readActivityJson(filePath)
    expect(withError.calls[0].error).toHaveLength(MAX_ACTIVITY_ERROR_CHARS)
    expect(withError.calls[0].error.endsWith('...')).toBe(true)
    const restored = createToolActivityTracker({ store }).summary('s1')
    expect(restored.totalCalls).toBe(2)
    expect(restored.calls[1]?.operation).toHaveLength(MAX_ACTIVITY_OPERATION_CHARS)

    for (let index = 0; index < 35; index += 1) {
      await tracker2.track('s1', { tool: 'codegraph', operation: 'search', subject: String(index) }, async () => index)
    }
    const bounded = readActivityJson(filePath)
    expect(bounded.totalCalls).toBe(37)
    expect(bounded.calls).toHaveLength(MAX_ACTIVITY_RECENT_CALLS)
    expect(bounded.calls[0].id).toBe(37)
    expect(bounded.calls[29].id).toBe(8)
    expect(bounded).toMatchObject({ version: 1, sessionId: 's1', queryCalls: 37, indexCalls: 0, failedCalls: 1 })

    const bulky = makeSnapshot('s1', Array.from({ length: 30 }, (_, index) => callRecord(index + 1, {
      operation: '\u0001'.repeat(64), subject: '\u0001'.repeat(200), error: '\u0001'.repeat(300), status: '\u0001'.repeat(64), ok: false,
    })), { totalCalls: 30, queryCalls: 30, failedCalls: 30 })
    const serialized = serializePersistedActivity(bulky)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(MAX_ACTIVITY_FILE_BYTES)
    const parsed = JSON.parse(serialized) as Record<string, any>
    expect(parsed.calls.length).toBeGreaterThan(0)
    expect(parsed.calls.length).toBeLessThan(30)
    expect(parsed).toMatchObject({ totalCalls: 30, queryCalls: 30, failedCalls: 30, nextId: 31 })
    expect(validatePersistedActivity(parsed, 's1')).toBeDefined()
  })

  it('isolates store load and save failures from tool results, errors and summaries', async () => {
    let now = 0
    const good = createFileActivityStore({ directory: join(tempDir(), 'activity'), warn: () => {} })
    let failNext = true
    const flaky: ActivityStore = {
      load() { throw new Error('disk exploded') },
      save(sessionId, snapshot) {
        if (failNext) { failNext = false; return Promise.reject(new Error('save exploded')) }
        return good.save(sessionId, snapshot)
      },
      remove: id => good.remove(id),
      list: () => good.list(),
    }
    const tracker = createToolActivityTracker({ now: () => ++now, store: flaky })
    expect(await tracker.track('s1', { tool: 'codegraph', operation: 'status' }, async () => 'value')).toBe('value')
    expect(tracker.summary('s1')).toMatchObject({ totalCalls: 1, failedCalls: 0, inFlightCalls: 0 })
    await expect(tracker.track('s1', { tool: 'codegraph', operation: 'node' }, async () => { throw new Error('original failure') })).rejects.toThrow('original failure')
    expect(tracker.summary('s1')).toMatchObject({ totalCalls: 2, failedCalls: 1 })
    await tracker.track('s1', { tool: 'codegraph', operation: 'search' }, async () => 'saved')
    const persisted = good.load('s1')
    expect(persisted).toMatchObject({ totalCalls: 3, failedCalls: 1 })
    expect(persisted?.calls).toHaveLength(3)
    expect(persisted?.calls.some(call => call.error === 'original failure')).toBe(true)

    const syncThrow: ActivityStore = {
      load: () => { throw new Error('read broken') },
      save: () => { throw new Error('sync write broken') },
      remove: async () => 'absent',
      list: async () => [],
    }
    const isolated = createToolActivityTracker({ store: syncThrow })
    await expect(isolated.track('s2', { tool: 'codegraph', operation: 'status' }, async () => 'still returned')).resolves.toBe('still returned')
    await expect(isolated.track('s2', { tool: 'codegraph', operation: 'node' }, async () => { throw new Error('same error') })).rejects.toThrow('same error')
    expect(isolated.summary('s2')).toMatchObject({ totalCalls: 2, failedCalls: 1, inFlightCalls: 0 })
    expect(isolated.summary('unknown')).toEqual({ totalCalls: 0, queryCalls: 0, indexCalls: 0, failedCalls: 0, inFlightCalls: 0, lastCallAt: null, lastTool: null, lastOperation: null, calls: [] })
  })

  it('contains file store write failures, preserves the previous file and cleans up temp files', async () => {
    const base = tempDir()
    const dir = join(base, 'activity')
    const warnings: string[] = []
    let now = 100
    const store = createFileActivityStore({ directory: dir, warn: warning => warnings.push(warning) })
    const tracker = createToolActivityTracker({ now: () => ++now, store })
    await tracker.track('s1', { tool: 'codegraph', operation: 'status' }, async () => 'first')
    const filePath = join(dir, activityFileName('s1'))
    const before = readFileSync(filePath, 'utf8')

    const failingStore = createFileActivityStore({
      directory: dir, warn: warning => warnings.push(warning), warnIntervalMs: 0,
      renameFile: async () => { throw Object.assign(new Error('rename busy'), { code: 'EBUSY' }) },
    })
    const failingTracker = createToolActivityTracker({ now: () => ++now, store: failingStore })
    expect(await failingTracker.track('s1', { tool: 'codegraph', operation: 'search' }, async () => 'second')).toBe('second')
    expect(readFileSync(filePath, 'utf8')).toBe(before)
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([])
    expect(warnings.length).toBeGreaterThanOrEqual(1)
    expect(warnings.join(' ')).not.toContain('search')
    expect(warnings.join(' ')).not.toContain(dir)
    expect(failingTracker.summary('s1')).toMatchObject({ totalCalls: 2, failedCalls: 0 })

    const blockedFile = join(base, 'not-a-directory')
    writeFileSync(blockedFile, 'occupied')
    const blocked = createFileActivityStore({ directory: blockedFile, warn: () => {} })
    const blockedTracker = createToolActivityTracker({ store: blocked })
    expect(await blockedTracker.track('s1', { tool: 'codegraph', operation: 'status' }, async () => 'unaffected')).toBe('unaffected')
    expect(readFileSync(blockedFile, 'utf8')).toBe('occupied')
  })

  it('treats corrupt, oversized, mismatched and non-regular files as no history without deleting them and recovers on the next save', async () => {
    const dir = join(tempDir(), 'activity')
    mkdirSync(dir, { recursive: true })
    const warnings: string[] = []
    const store = createFileActivityStore({ directory: dir, warn: warning => warnings.push(warning) })
    const filePath = join(dir, activityFileName('s1'))
    writeFileSync(filePath, '{ not valid json')
    expect(createToolActivityTracker({ store }).summary('s1').totalCalls).toBe(0)
    expect(readFileSync(filePath, 'utf8')).toBe('{ not valid json')
    const tracker = createToolActivityTracker({ now: () => 777, store })
    await tracker.track('s1', { tool: 'codegraph', operation: 'status' }, async () => 'fresh')
    expect(createToolActivityTracker({ store }).summary('s1')).toMatchObject({ totalCalls: 1, calls: [{ id: 1, ok: true }] })

    const good = makeSnapshot('s2', [callRecord(1)])
    writeFileSync(join(dir, activityFileName('s2')), JSON.stringify({ ...good, totalCalls: 99 }))
    expect(createToolActivityTracker({ store }).summary('s2').totalCalls).toBe(0)
    writeFileSync(join(dir, activityFileName('s3')), JSON.stringify({ ...makeSnapshot('s3', []), calls: [{ ...callRecord(1), ok: null }] }))
    expect(createToolActivityTracker({ store }).summary('s3').totalCalls).toBe(0)
    const oversizedPath = join(dir, activityFileName('s4'))
    writeFileSync(oversizedPath, JSON.stringify(makeSnapshot('s4', [callRecord(1)])) + ' '.repeat(MAX_ACTIVITY_FILE_BYTES))
    expect(createToolActivityTracker({ store }).summary('s4').totalCalls).toBe(0)
    expect(existsSync(oversizedPath)).toBe(true)
    expect(warnings).toEqual([])

    const decoy = join(dirname(dir), 'decoy.json')
    writeFileSync(decoy, JSON.stringify(makeSnapshot('s5', [callRecord(1)])))
    const linkPath = join(dir, activityFileName('s5'))
    try {
      symlinkSync(decoy, linkPath, 'file')
      expect(createToolActivityTracker({ store }).summary('s5').totalCalls).toBe(0)
      expect((await store.list()).map(entry => entry.sessionId)).not.toContain('s5')
    } catch (error) {
      if ((error as { code?: string }).code !== 'EPERM') throw error
    }
    expect(store.load('../outside')).toBeUndefined()
  })

  it('reloads evicted sessions from disk, forgets removed sessions only when settled, and keeps pure-memory mode off disk', async () => {
    const dir = join(tempDir(), 'activity')
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    const tracker = createToolActivityTracker({ now: () => 10, store })
    for (let index = 0; index < 205; index += 1) await tracker.track('s' + index, { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('s205', { tool: 'codegraph', operation: 'status' }, async () => 1)
    expect(tracker.summary('s0').totalCalls).toBe(1)
    expect(tracker.summary('s205').totalCalls).toBe(1)
    expect(readdirSync(dir).filter(name => name.endsWith('.json'))).toHaveLength(206)
    tracker.forget('session-s0')
    expect(tracker.summary('s0').totalCalls).toBe(1)
    let release!: (value: string) => void
    const pending = tracker.track('s9', { tool: 'codegraph', operation: 'index' }, () => new Promise<string>(resolve => { release = resolve }))
    tracker.forget('s9')
    expect(tracker.hasInFlight('s9')).toBe(true)
    expect(tracker.summary('s9')).toMatchObject({ totalCalls: 2, inFlightCalls: 1 })
    release('done')
    await pending
    tracker.forget('s9')
    expect(tracker.summary('s9')).toMatchObject({ totalCalls: 2, inFlightCalls: 0 })

    const memoryOnly = createToolActivityTracker(() => 1)
    const before = readdirSync(dir).length
    await memoryOnly.track('fresh', { tool: 'codegraph', operation: 'status' }, async () => 1)
    memoryOnly.forget('fresh')
    expect(memoryOnly.summary('fresh').totalCalls).toBe(0)
    expect(readdirSync(dir).length).toBe(before)
  })
})

describe('activity cleanup for deleted or missing sessions', () => {
  it('removes records proven absent by sessionQuery while keeping present sessions and spelling variants', async () => {
    const base = tempDir()
    const store = createFileActivityStore({ directory: join(base, 'activity'), warn: () => {} })
    const tracker = createToolActivityTracker({ now: () => 5, store })
    await tracker.track('gone', { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('kept', { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('session-abc', { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('prefixed-only', { tool: 'codegraph', operation: 'status' }, async () => 1)
    const ctx = fakeCtx({
      sessionQuery: { listSessions: async () => [{ header: { id: 'session-kept' } }, { header: { id: 'abc' } }, { header: { id: 'session-prefixed-only' } }, { header: { id: 42 } }, null] },
    })
    const report = await reconcileActivityFiles(ctx, store, tracker, { sessionsDirectory: join(base, 'sessions') })
    expect(report).toEqual({ scanned: 4, removed: 1, absent: 0, kept: 3, skipped: 0, failed: 0 })
    expect(store.load('gone')).toBeUndefined()
    expect(tracker.summary('gone').totalCalls).toBe(0)
    expect(store.load('kept')).toBeDefined()
    expect(store.load('abc')).toBeDefined()
    expect(store.load('prefixed-only')).toBeDefined()
    expect(store.load('session-abc')).toBeDefined()
    expect(tracker.summary('kept').totalCalls).toBe(1)
  })

  it('uses sessionPersistence listing, fails safe on source errors, and unions all presence witnesses', async () => {
    const base = tempDir()
    const store = createFileActivityStore({ directory: join(base, 'activity'), warn: () => {} })
    const sessionsDirectory = join(base, 'sessions')
    await seedActivity(store, 'from-persistence')
    await seedActivity(store, 'gone')
    const persistenceOnly = fakeCtx({ sessionPersistence: { list: async (query: unknown) => { expect(query).toEqual({}); return [{ header: { id: 'session-from-persistence' } }] } } })
    expect(await reconcileActivityFiles(persistenceOnly, store, undefined, { sessionsDirectory })).toEqual({ scanned: 2, removed: 1, absent: 0, kept: 1, skipped: 0, failed: 0 })
    expect(store.load('from-persistence')).toBeDefined()
    expect(store.load('gone')).toBeUndefined()

    await seedActivity(store, 'a1')
    await seedActivity(store, 'a2')
    const oneFails = fakeCtx({
      sessionQuery: { listSessions: async () => { throw new Error('query offline') } },
      sessionPersistence: { list: async () => [] },
    })
    expect(await reconcileActivityFiles(oneFails, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 0, kept: 3 })
    const nonArray = fakeCtx({
      sessionQuery: { listSessions: async () => null },
      sessionPersistence: { list: async () => [] },
    })
    expect(await reconcileActivityFiles(nonArray, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 0, kept: 3 })
    const allFail = fakeCtx({ sessionPersistence: { list: async () => { throw new Error('down') } } })
    expect(await reconcileActivityFiles(allFail, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 0, kept: 3 })

    const auxiliary = fakeCtx({
      sessionQuery: { listSessions: async () => [] },
      workspaceRegistry: { list: () => [{ sessionIds: ['a1'] }] },
      sessionPersistence: { stat: async (id: string) => id === 'session-a2' ? { id } : undefined },
    })
    expect(await reconcileActivityFiles(auxiliary, store, undefined, { sessionsDirectory })).toEqual({ scanned: 3, removed: 1, absent: 0, kept: 2, skipped: 0, failed: 0 })
    expect(store.load('from-persistence')).toBeUndefined()
    const sessionsList = fakeCtx({ sessionQuery: { listSessions: async () => [] }, sessions: { list: () => [{ id: 'a1' }] } })
    expect(await reconcileActivityFiles(sessionsList, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 1, kept: 1 })
    expect(store.load('a2')).toBeUndefined()
    expect(store.load('a1')).toBeDefined()
  })

  it('keeps unknown sessions without proof, falls back to the sessions directory, and never trusts a live registry witness', async () => {
    const base = tempDir()
    const store = createFileActivityStore({ directory: join(base, 'activity'), warn: () => {} })
    const sessionsDirectory = join(base, 'sessions')
    await seedActivity(store, 'ghost')
    const noSources = fakeCtx({})
    expect(await reconcileActivityFiles(noSources, store, undefined, { sessionsDirectory })).toEqual({ scanned: 1, removed: 0, absent: 0, kept: 1, skipped: 0, failed: 0 })
    expect(store.load('ghost')).toBeDefined()

    mkdirSync(join(sessionsDirectory, 'encoded-workspace', 'session-ghost'), { recursive: true })
    expect(await reconcileActivityFiles(noSources, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 0, kept: 1 })
    rmSync(join(sessionsDirectory, 'encoded-workspace'), { recursive: true, force: true })
    mkdirSync(join(sessionsDirectory, 'ghost'), { recursive: true })
    expect(await reconcileActivityFiles(noSources, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 0, kept: 1 })
    rmSync(join(sessionsDirectory, 'ghost'), { recursive: true, force: true })
    mkdirSync(sessionsDirectory, { recursive: true })

    const liveSessions = fakeCtx({ sessions: { get: (id: string) => id === 'session-ghost' ? { id } : undefined } })
    expect(await reconcileActivityFiles(liveSessions, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 0, kept: 1 })
    const liveAgents = fakeCtx({ agents: { get: (id: string) => id === 'ghost' ? { id } : undefined } })
    expect(await reconcileActivityFiles(liveAgents, store, undefined, { sessionsDirectory })).toMatchObject({ removed: 0, kept: 1 })
    expect(store.load('ghost')).toBeDefined()

    expect(await reconcileActivityFiles(noSources, store, undefined, { sessionsDirectory })).toEqual({ scanned: 1, removed: 1, absent: 0, kept: 0, skipped: 0, failed: 0 })
    expect(store.load('ghost')).toBeUndefined()
  })

  it('skips in-flight sessions, continues after removal failures, and leaves corrupt, foreign and symlinked entries alone', async () => {
    const base = tempDir()
    const dir = join(base, 'activity')
    const sessionsDirectory = join(base, 'sessions')
    mkdirSync(sessionsDirectory, { recursive: true })
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    const tracker = createToolActivityTracker({ now: () => 9, store })
    await tracker.track('busy', { tool: 'codegraph', operation: 'status' }, async () => 1)
    let release!: (value: string) => void
    const pending = tracker.track('busy', { tool: 'codegraph_index', operation: 'index' }, () => new Promise<string>(resolve => { release = resolve }))
    await seedActivity(store, 'fail')
    await seedActivity(store, 'ok')
    writeFileSync(join(dir, 's-' + '0'.repeat(64) + '.json'), 'corrupt')
    writeFileSync(join(dir, 'notes.txt'), 'foreign')
    writeFileSync(join(dir, 's-short.json'), 'foreign')
    const outside = join(base, 'outside.json')
    writeFileSync(outside, JSON.stringify(makeSnapshot('linked', [callRecord(1)])))
    let linked = false
    try { symlinkSync(outside, join(dir, activityFileName('linked')), 'file'); linked = true } catch (error) { if ((error as { code?: string }).code !== 'EPERM') throw error }
    const flaky: ActivityStore = {
      load: id => store.load(id), save: (id, snapshot) => store.save(id, snapshot), list: () => store.list(),
      remove: async id => (id === 'fail' ? 'failed' : store.remove(id)),
    }
    const ctx = fakeCtx({ sessionQuery: { listSessions: async () => [] } })
    const report = await reconcileActivityFiles(ctx, flaky, tracker, { sessionsDirectory })
    expect(report).toEqual({ scanned: 3, removed: 1, absent: 0, kept: 0, skipped: 1, failed: 1 })
    expect(store.load('busy')).toBeDefined()
    expect(store.load('fail')).toBeDefined()
    expect(store.load('ok')).toBeUndefined()
    expect(store.load('linked')).toBeUndefined()
    for (const name of ['s-' + '0'.repeat(64) + '.json', 'notes.txt', 's-short.json']) expect(existsSync(join(dir, name))).toBe(true)
    if (linked) expect(existsSync(join(dir, activityFileName('linked')))).toBe(true)
    release('done')
    await pending
    const retry = await reconcileActivityFiles(ctx, store, tracker, { sessionsDirectory })
    expect(retry).toMatchObject({ removed: 2, skipped: 0, failed: 0 })
    expect(store.load('busy')).toBeUndefined()
    expect(store.load('fail')).toBeUndefined()
    expect(tracker.summary('busy').totalCalls).toBe(0)

    const brokenStore: ActivityStore = { ...flaky, list: async () => { throw new Error('list exploded') } }
    expect(await reconcileActivityFiles(ctx, brokenStore, undefined, { sessionsDirectory })).toEqual({ scanned: 0, removed: 0, absent: 0, kept: 0, skipped: 0, failed: 0 })
  })

  it('reclaims only expired temp files matching its own naming pattern', async () => {
    const base = tempDir()
    const dir = join(base, 'activity')
    mkdirSync(dir, { recursive: true })
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    const oldTemp = '.s-' + 'a'.repeat(64) + '.123.1.tmp'
    const freshTemp = '.s-' + 'a'.repeat(64) + '.123.2.tmp'
    for (const name of [oldTemp, freshTemp, 'owned.tmp', '.s-short.1.1.tmp']) writeFileSync(join(dir, name), 'tmp')
    const nowMs = Date.now()
    const old = new Date(nowMs - 60_000)
    utimesSync(join(dir, oldTemp), old, old)
    const ctx = fakeCtx({ sessionQuery: { listSessions: async () => [] } })
    const report = await reconcileActivityFiles(ctx, store, undefined, { sessionsDirectory: join(base, 'sessions'), now: () => nowMs, tempMaxAgeMs: 10_000 })
    expect(report).toEqual({ scanned: 0, removed: 0, absent: 0, kept: 0, skipped: 0, failed: 0 })
    expect(existsSync(join(dir, oldTemp))).toBe(false)
    for (const name of [freshTemp, 'owned.tmp', '.s-short.1.1.tmp']) expect(existsSync(join(dir, name))).toBe(true)
  })

  it('awaits Promise-returning session listings and stat, treating stat rejection as unknown', async () => {
    const base = tempDir()
    const dir = join(base, 'activity')
    const sessionsDirectory = join(base, 'sessions')
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    await seedActivity(store, 'delayed-gone')
    await seedActivity(store, 'stat-kept')
    await seedActivity(store, 'stat-unknown')
    let release!: (rows: unknown[]) => void
    let markCalled!: () => void
    const listCalled = new Promise<void>(resolve => { markCalled = resolve })
    const delayed = new Promise<unknown[]>(resolve => { release = resolve })
    const ctx = fakeCtx({
      sessionQuery: { listSessions: () => { markCalled(); return delayed } },
      sessionPersistence: {
        list: async () => [],
        stat: async (id: string) => {
          if (id === 'session-stat-kept') return { id }
          if (id === 'stat-unknown') throw new Error('stat offline')
          return undefined
        },
      },
    })
    const pending = reconcileActivityFiles(ctx, store, undefined, { sessionsDirectory })
    await listCalled
    // The listing is still pending: nothing may be removed from its Promise return value.
    expect(existsSync(join(dir, activityFileName('delayed-gone')))).toBe(true)
    release([])
    const report = await pending
    expect(report).toEqual({ scanned: 3, removed: 1, absent: 0, kept: 2, skipped: 0, failed: 0 })
    expect(store.load('delayed-gone')).toBeUndefined()
    expect(store.load('stat-kept')).toBeDefined()
    expect(store.load('stat-unknown')).toBeDefined()
  })

  it('distinguishes an already-absent file from a real unlink failure', async () => {
    const base = tempDir()
    const dir = join(base, 'activity')
    const sessionsDirectory = join(base, 'sessions')
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    await seedActivity(store, 'ok')
    await seedActivity(store, 'vanished')
    await seedActivity(store, 'fail')
    const entries = await store.list()
    const fake: ActivityStore = {
      load: id => store.load(id),
      save: (id, snapshot) => store.save(id, snapshot),
      list: async () => entries,
      remove: async id => {
        if (id === 'fail') return 'failed'
        const result = await store.remove(id)
        return id === 'vanished' ? 'absent' : result
      },
    }
    const ctx = fakeCtx({ sessionQuery: { listSessions: async () => [] } })
    const report = await reconcileActivityFiles(ctx, fake, undefined, { sessionsDirectory })
    expect(report).toEqual({ scanned: 3, removed: 1, absent: 1, kept: 0, skipped: 0, failed: 1 })
    expect(store.load('ok')).toBeUndefined()
    expect(store.load('vanished')).toBeUndefined()
    expect(store.load('fail')).toBeDefined()
    expect(await store.remove('ok')).toBe('absent')
    expect(await store.remove('ok')).toBe('absent')
  })

  it('waits for a pending save chain before unlinking a settled call', async () => {
    const base = tempDir()
    const dir = join(base, 'activity')
    const backing = createFileActivityStore({ directory: dir, warn: () => {} })
    const firstTracker = createToolActivityTracker({ now: () => 1, store: backing })
    await firstTracker.track('gone', { tool: 'codegraph', operation: 'status' }, async () => 1)
    const entries = await backing.list()
    let markSaveStarted!: () => void
    const saveStarted = new Promise<void>(resolve => { markSaveStarted = resolve })
    let releaseSave!: () => void
    const gate = new Promise<void>(resolve => { releaseSave = resolve })
    let blocked = true
    const slowStore: ActivityStore = {
      load: id => backing.load(id),
      save: async (id, snapshot) => {
        if (blocked && snapshot.totalCalls === 2) { blocked = false; markSaveStarted(); await gate }
        await backing.save(id, snapshot)
      },
      remove: id => backing.remove(id),
      list: async () => entries,
    }
    const tracker = createToolActivityTracker({ now: () => 2, store: slowStore })
    const pendingTrack = tracker.track('gone', { tool: 'codegraph', operation: 'status' }, async () => 1)
    await saveStarted
    expect(tracker.hasInFlight('gone')).toBe(false)
    expect(tracker.pendingWrite('gone')).toBeDefined()
    const ctx = fakeCtx({ sessionQuery: { listSessions: async () => [] } })
    let settled = false
    const sweeping = reconcileActivityFiles(ctx, slowStore, tracker, { sessionsDirectory: join(base, 'sessions') }).then(report => { settled = true; return report })
    await new Promise(resolve => setTimeout(resolve, 20))
    // The call has settled in memory but its file save is still blocked: cleanup must not unlink yet.
    expect(settled).toBe(false)
    expect(existsSync(join(dir, activityFileName('gone')))).toBe(true)
    releaseSave()
    const report = await sweeping
    await pendingTrack
    expect(report).toEqual({ scanned: 1, removed: 1, absent: 0, kept: 0, skipped: 0, failed: 0 })
    expect(existsSync(join(dir, activityFileName('gone')))).toBe(false)
    expect(backing.load('gone')).toBeUndefined()
    expect(tracker.summary('gone').totalCalls).toBe(0)
  })

  it('removes deleted sessions on startup and interval scans with async host APIs while retaining present and in-flight sessions across a restart', async () => {
    const base = tempDir()
    const dir = join(base, 'activity')
    const sessionsDirectory = join(base, 'sessions')
    const store = createFileActivityStore({ directory: dir, warn: () => {} })
    const tracker = createToolActivityTracker({ now: () => 100, store })
    const file = (id: string): string => join(dir, activityFileName(id))
    await tracker.track('keep', { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('gone-startup', { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('later-deleted', { tool: 'codegraph', operation: 'status' }, async () => 1)
    await tracker.track('busy', { tool: 'codegraph', operation: 'status' }, async () => 1)
    let releaseBusy!: (value: string) => void
    const busy = tracker.track('busy', { tool: 'codegraph_index', operation: 'index' }, () => new Promise<string>(resolve => { releaseBusy = resolve }))
    let listed: unknown[] = [{ header: { id: 'session-keep' } }, { header: { id: 'session-later-deleted' } }]
    const ctx = fakeCtx({ sessionQuery: { listSessions: async () => { await Promise.resolve(); return listed } } })
    const dispose = startActivityCleanup(ctx, store, tracker, { sessionsDirectory, initialDelayMs: 0, intervalMs: 40, hintDelayMs: 60_000, hintSettleMs: 120_000 })
    try {
      expect(await waitUntil(() => !existsSync(file('gone-startup')))).toBe(true)
      expect(existsSync(file('keep'))).toBe(true)
      expect(existsSync(file('later-deleted'))).toBe(true)
      expect(existsSync(file('busy'))).toBe(true)
      expect(tracker.summary('busy').inFlightCalls).toBe(1)
      listed = [{ header: { id: 'session-keep' } }]
      // No dispose event: the periodic scan alone must remove the newly deleted session.
      expect(await waitUntil(() => !existsSync(file('later-deleted')))).toBe(true)
      expect(existsSync(file('keep'))).toBe(true)
      expect(existsSync(file('busy'))).toBe(true)
    } finally {
      dispose()
      releaseBusy('done')
      await busy
    }

    // Host restart with no events: fresh tracker/store/context; only the initial startup scan runs.
    const restartedStore = createFileActivityStore({ directory: dir, warn: () => {} })
    await seedActivity(restartedStore, 'gone-restart')
    const restartedTracker = createToolActivityTracker({ store: restartedStore })
    const restartCtx = fakeCtx({ sessionQuery: { listSessions: async () => { await Promise.resolve(); return [{ header: { id: 'session-keep' } }] } } })
    const disposeRestart = startActivityCleanup(restartCtx, restartedStore, restartedTracker, { sessionsDirectory, initialDelayMs: 0, intervalMs: 40, hintDelayMs: 60_000, hintSettleMs: 120_000 })
    try {
      expect(await waitUntil(() => !existsSync(file('gone-restart')))).toBe(true)
      expect(existsSync(file('keep'))).toBe(true)
    } finally {
      disposeRestart()
    }
  })
})

describe('activity cleanup lifecycle', () => {
  it('runs once on startup, every interval, and after debounced dispose hints; disposal stops and does not delete files', async () => {
    vi.useFakeTimers()
    let lists = 0
    const store: ActivityStore = {
      load: () => undefined, save: async () => {}, remove: async () => 'absent',
      list: async () => { lists += 1; return [] },
    }
    const ctx = fakeCtx({ sessionQuery: { listSessions: async () => [] } })
    const options: StartActivityCleanupOptions = { sessionsDirectory: join(tempDir(), 'sessions') }
    const dispose = startActivityCleanup(ctx, store, undefined, options)
    expect(lists).toBe(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(lists).toBe(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
    expect(lists).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(lists).toBe(2)
    expect(ctx.listeners.get('session/disposed')).toHaveLength(1)
    expect(ctx.listeners.get('agent/disposed')).toHaveLength(1)
    for (const listener of ctx.listeners.get('session/disposed')!) listener()
    await vi.advanceTimersByTimeAsync(1499)
    expect(lists).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(lists).toBe(3)
    for (const listener of ctx.listeners.get('agent/disposed')!) listener()
    await vi.advanceTimersByTimeAsync(1_499)
    expect(lists).toBe(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(lists).toBe(4)
    for (const listener of ctx.listeners.get('session/disposed')!) listener()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(lists).toBe(5)
    await vi.advanceTimersByTimeAsync(1)
    expect(lists).toBe(6)
    dispose()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(lists).toBe(6)
    expect(ctx.listeners.get('session/disposed')).toEqual([])
    expect(ctx.listeners.get('agent/disposed')).toEqual([])
    dispose()
  })

  it('coalesces overlapping triggers into one follow-up pass and contains failures', async () => {
    vi.useFakeTimers()
    let calls = 0
    let resolveFirst!: () => void
    const store: ActivityStore = {
      load: () => undefined, save: async () => {}, remove: async () => 'absent',
      list: () => {
        calls += 1
        if (calls === 1) return new Promise<never>((_, rejectPromise) => { resolveFirst = () => rejectPromise(new Error('first failed')) })
        return Promise.resolve([])
      },
    }
    const ctx = fakeCtx({ sessionQuery: { listSessions: async () => [] } })
    const dispose = startActivityCleanup(ctx, store, undefined, {
      sessionsDirectory: join(tempDir(), 'sessions'), initialDelayMs: 5, intervalMs: 10, hintDelayMs: 3, hintSettleMs: 6,
    })
    await vi.advanceTimersByTimeAsync(5)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(10)
    for (const listener of ctx.listeners.get('session/disposed')!) listener()
    await vi.advanceTimersByTimeAsync(3)
    expect(calls).toBe(1)
    resolveFirst()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(2)
    dispose()
  })
})
