import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClientHarness, dashboardOf, jsonResponse, makeFetch, textOf } from './client-harness.ts'

// Independent adversarial regressions for the panel's module-level SWR and timer lifecycle.
// The read-only VM harness runs the shipped packages/panel/lib/client.js, not a parallel implementation.
const base = { indexedAt: Date.UTC(2026, 10, 3, 2, 37), filesIndexed: 2, filesMinified: 0, nodeCount: 1111, edgeCount: 1, unresolvedCount: 0, unresolvedLikelyInternalCount: 0, languages: [] }
const stateOk = (root: string, status: any = base, extra: any = {}) => ({ ok: true, root, indexed: true, status, staleFileCount: 0, staleFileCountTruncated: false, failure: null, ...extra })
const boardTone = (tree: any) => dashboardOf(tree)?.props['data-codegraph-state']
const boardText = (tree: any) => textOf(dashboardOf(tree))
const tone = (kind: 'pill' | 'dashboard', tree: any) => kind === 'pill' ? tree.props['data-codegraph-state'] : boardTone(tree)

afterEach(() => { vi.useRealTimers() })

describe('panel adversarial regressions', () => {
  it('dashboard does not show a cached previous session after its sessionId prop changes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    const f = makeFetch(async (url) => jsonResponse(url.includes('sessionId=s2') ? stateOk('/tmp/two', { ...base, nodeCount: 2222 }) : stateOk('/tmp/one')))
    const h = createClientHarness({ sessions: { s1: { cwd: '/tmp/one' }, s2: { cwd: '/tmp/two' } } })
    h.sandbox.fetch = f.fn
    const d = h.mount('dashboard', 's1')
    try {
      d.render(); d.flushEffects(); await vi.advanceTimersByTimeAsync(0); d.render()
      expect(boardTone(d.tree)).toBe('ok')
      expect(boardText(d.tree)).toContain('/tmp/one')
      expect(boardText(d.tree)).toContain('1111')

      // The host re-renders the same mounted component with the next session before effects flush.
      d.setSessionId('s2'); d.render()
      expect.soft(boardText(d.tree), 'session s1 data must not be rendered as s2 while s2 is uncached').not.toContain('/tmp/one')
      expect.soft(boardText(d.tree), 'session s1 symbol count must not be rendered as s2').not.toContain('1111')
      expect.soft(boardTone(d.tree), 'uncached s2 must render loading/muted, never the previous ready state').toBe('muted')

      d.flushEffects(); await vi.advanceTimersByTimeAsync(0); d.render()
      expect(boardTone(d.tree)).toBe('ok')
      expect(boardText(d.tree)).toContain('/tmp/two')
      expect(boardText(d.tree)).toContain('2222')
    } finally { d.unmount() }
  })

  it.each(['pill', 'dashboard'] as const)('hidden %s pauses and clears building refresh timers', async (kind) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    const f = makeFetch(async () => jsonResponse(stateOk('/tmp/one', base, { building: true })))
    const h = createClientHarness({ sessions: { s1: { cwd: '/tmp/one' } } })
    h.sandbox.fetch = f.fn
    const view = h.mount(kind, 's1')
    try {
      view.render(); view.flushEffects(); await vi.advanceTimersByTimeAsync(0); view.render()
      expect(tone(kind, view.tree)).toBe('muted')
      expect(f.calls.length).toBe(1)

      h.setVisibility('hidden', true)
      view.render()
      expect.soft(vi.getTimerCount(), 'README: hidden page pauses and clears timers; building refresh timer remains').toBe(0)
      await vi.advanceTimersByTimeAsync(2000); view.render()
      expect.soft(f.calls.map((c) => c.url), 'no /state refresh may run while the page is hidden').toEqual([f.calls[0]!.url])
    } finally { view.unmount() }
  })

  it.each(['pill', 'dashboard'] as const)('hidden %s pauses startup retry backoff instead of turning red offscreen', async (kind) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 31, 21, 45, 50))
    const f = makeFetch(async () => jsonResponse({ ok: false, root: '/tmp/one', messageKey: 'panel.requestFailed', message: 'down' }, 500))
    const h = createClientHarness({ sessions: { s1: { cwd: '/tmp/one' } } })
    h.sandbox.fetch = f.fn
    const view = h.mount(kind, 's1')
    try {
      view.render(); view.flushEffects(); await vi.advanceTimersByTimeAsync(0); view.render()
      expect(tone(kind, view.tree)).toBe('muted')
      expect(f.calls.length).toBe(1)

      h.setVisibility('hidden', true); view.render()
      expect.soft(vi.getTimerCount(), 'README: hidden page pauses and clears timers; retry timer remains').toBe(0)
      await vi.advanceTimersByTimeAsync(300); view.render()
      expect.soft(f.calls.length, 'first 250ms retry must not fire while hidden').toBe(1)
      expect.soft(tone(kind, view.tree), 'hidden page remains muted during the retry budget').toBe('muted')
      await vi.advanceTimersByTimeAsync(12_000); view.render()
      expect.soft(f.calls.length, 'no retry may run while hidden, so the budget cannot expire offscreen').toBe(1)
      expect.soft(tone(kind, view.tree), 'hidden page must not flip to failure offscreen').not.toBe('danger')
    } finally { view.unmount() }
  })
})
