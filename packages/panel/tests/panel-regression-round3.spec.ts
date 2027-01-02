import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClientHarness, dashboardOf, jsonResponse, makeFetch, settle, textOf } from './client-harness.ts'

// Independent round-three adversarial checks for the t9 root-scoped SWR and in-flight merge.
// Executes the shipped packages/panel/lib/client.js inside the VM harness with real timers.
const A = '/tmp/one'
const B = '/tmp/two'
const base = { indexedAt: Date.UTC(2026, 10, 3, 2, 37), filesIndexed: 2, filesMinified: 0, nodeCount: 1111, edgeCount: 1, unresolvedCount: 0, unresolvedLikelyInternalCount: 0, languages: [] }
const stateOk = (root: string, nodeCount: number, extra: any = {}) => ({ ok: true, root, indexed: true, status: { ...base, nodeCount }, staleFileCount: 0, staleFileCountTruncated: false, failure: null, ...extra })
const boardTone = (tree: any) => dashboardOf(tree)?.props['data-codegraph-state']
const active: Array<{ unmount(): void }> = []
const track = <T extends { unmount(): void }>(view: T): T => { active.push(view); return view }
afterEach(() => { for (const view of active.splice(0)) view.unmount(); vi.useRealTimers() })

describe('panel round-three adversarial regressions', () => {
  it('never accepts a cold mismatched session response for root A as the scoped root B', async () => {
    const f = makeFetch(async (url: string) => {
      if (url.includes('sessionId=')) return jsonResponse(stateOk(A, 1111))
      if (url.includes('root=')) return jsonResponse(stateOk(B, 2222))
      return jsonResponse(stateOk(A, 1111))
    })
    const h = createClientHarness({ sessions: { s1: { cwd: B } } })
    h.sandbox.fetch = f.fn
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await settle(); pill.render()
    console.log('ROUND3 cold mismatch', JSON.stringify({ tone: pill.tree.props['data-codegraph-state'], text: textOf(pill.tree), calls: f.calls.map((call: any) => call.url) }))
    expect.soft(pill.tree.props['data-codegraph-state'], 'the un-borrowed own response still proves root A, not cwd B').not.toBe('ok')
    expect.soft(textOf(pill.tree), 'A symbol counts must not be shown as the result for B, cached or not').not.toContain('1111')
  })

  it('rejects a mismatched response for B when A is already cached, and preserves the cached A entry', async () => {
    let resolved = 0
    const f = makeFetch(async () => {
      resolved += 1
      if (resolved === 1) return jsonResponse(stateOk(A, 1111))
      // Every later answer still describes A, even though the pill now asks for cwd B.
      return jsonResponse(stateOk(A, 1111))
    })
    const h = createClientHarness({ sessions: { s1: { cwd: A } } })
    h.sandbox.fetch = f.fn
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await settle(); pill.render()
    expect(pill.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')
    // Root A is now in the bounded SWR cache under its own normalized root.
    h.setCwd('s1', B)
    pill.render(); pill.flushEffects(); pill.render()
    expect(pill.tree.props['data-codegraph-state'], 'pre-effect and in-flight states for B are muted loading').toBe('muted')
    await settle(); pill.render()
    console.log('ROUND3 A cached, B gets A', JSON.stringify({ tone: pill.tree.props['data-codegraph-state'], text: textOf(pill.tree), calls: f.calls.map((call: any) => call.url) }))
    expect.soft(pill.tree.props['data-codegraph-state'], 'the stale mismatched answer must not make B ready').toBe('muted')
    expect.soft(textOf(pill.tree)).not.toContain('1111')
    // Switching back to A may reuse its untouched cache entry immediately.
    h.setCwd('s1', A)
    pill.render(); pill.flushEffects(); pill.render()
    expect(pill.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')
  })

  it('accepts equivalent normalized root spellings from the response without an unnecessary fallback request', async () => {
    const f = makeFetch(async (url: string) => {
      expect(url).toContain('sessionId=s1')
      return jsonResponse(stateOk('/tmp//one/', 3333))
    })
    const h = createClientHarness({ sessions: { s1: { cwd: '/tmp/one' } } })
    h.sandbox.fetch = f.fn
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await settle(); pill.render()
    expect(pill.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(pill.tree)).toContain('3333')
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]?.url).toContain('sessionId=s1')
  })

  it('keeps a shared request alive when only one consumer unmounts and does not backfill a cancelled request', async () => {
    let resolveFirst: ((value: any) => void) | undefined
    let calls = 0
    const f = makeFetch(async () => {
      calls += 1
      if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve })
      return jsonResponse(stateOk(A, 2222))
    })
    const h = createClientHarness({ sessions: { s1: { cwd: A } } })
    h.sandbox.fetch = f.fn
    const dashboard = track(h.mount('dashboard', 's1'))
    dashboard.render(); dashboard.flushEffects(); dashboard.render()
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); pill.render()
    expect(calls, 'same root/session shares one in-flight request').toBe(1)
    expect(resolveFirst).toBeTypeOf('function')
    const signal = f.calls[0]?.init?.signal
    dashboard.unmount(); active.splice(active.indexOf(dashboard), 1)
    await settle()
    expect(signal?.aborted, 'unmounting one subscriber must not abort the shared request for the other').toBe(false)
    resolveFirst?.(jsonResponse(stateOk(A, 1111)))
    await settle(); pill.render()
    expect(pill.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')
    // A fresh dashboard may reuse the successful response immediately without waiting for its quiet revalidation.
    const remounted = track(h.mount('dashboard', 's1'))
    remounted.render()
    expect(boardTone(remounted.tree)).toBe('ok')
    expect(JSON.stringify(remounted.tree)).toContain('1111')

    // Now unmount the only subscriber while its request is pending. Its late success must not seed a cache entry.
    let resolveCancelled: ((value: any) => void) | undefined
    let cancelledCalls = 0
    const f2 = makeFetch(async () => {
      cancelledCalls += 1
      if (cancelledCalls === 1) return new Promise((resolve) => { resolveCancelled = resolve })
      return jsonResponse(stateOk(A, 2222))
    })
    const h2 = createClientHarness({ sessions: { s2: { cwd: A } } })
    h2.sandbox.fetch = f2.fn
    const first = track(h2.mount('pill', 's2'))
    first.render(); first.flushEffects();
    expect(resolveCancelled).toBeTypeOf('function')
    const cancelledSignal = f2.calls[0]?.init?.signal
    first.unmount(); active.splice(active.indexOf(first), 1)
    expect(cancelledSignal?.aborted, 'last unsubscribe aborts the underlying request').toBe(true)
    resolveCancelled?.(jsonResponse(stateOk(A, 1111)))
    await settle()
    const second = track(h2.mount('pill', 's2'))
    second.render()
    expect(second.tree.props['data-codegraph-state'], 'the late success from the cancelled request must not become SWR').toBe('muted')
    expect(textOf(second.tree)).not.toContain('1111')
    second.flushEffects(); await settle(); second.render()
    expect(second.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(second.tree)).toContain('2222')
  })
})
