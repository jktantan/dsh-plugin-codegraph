import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClientHarness, dashboardOf, jsonResponse, makeFetch, settle, textOf } from './client-harness.ts'

// Independent fourth-round adversarial probes for t11 explicit-target response-root validation.
// Runs the shipped packages/panel/lib/client.js in the VM harness; no production or shared test file is changed.
const A = '/tmp/one'
const B = '/tmp/two'
const C = '/tmp/three'
const BASE = { indexedAt: Date.UTC(2026, 10, 3, 2, 37), filesIndexed: 2, filesMinified: 0, nodeCount: 1111, edgeCount: 1, unresolvedCount: 0, unresolvedLikelyInternalCount: 0, languages: [] }
const stateOk = (root: string | undefined, nodeCount: number, extra: any = {}) => {
  const body: any = { ok: true, indexed: true, status: { ...BASE, nodeCount }, staleFileCount: 0, staleFileCountTruncated: false, failure: null, ...extra }
  if (root !== undefined) body.root = root
  return body
}
const toneOf = (tree: any) => tree.props['data-composer-stat'] === 'codegraph' ? tree.props['data-codegraph-state'] : undefined
const active: Array<{ unmount(): void }> = []
const track = <T extends { unmount(): void }>(view: T): T => { active.push(view); return view }
afterEach(() => { for (const view of active.splice(0)) view.unmount(); vi.useRealTimers() })
const flushMicrotasks = async () => { await vi.advanceTimersByTimeAsync(0) }

describe('panel round-four explicit root validation', () => {
  it('cold explicit mismatch stays muted through the retry window, never caches either root, and surfaces only a real failure after exhaustion', async () => {
    vi.useFakeTimers()
    const f = makeFetch(async () => jsonResponse(stateOk(A, 1111)))
    const h = createClientHarness({ sessions: { s1: { cwd: B } } })
    h.sandbox.fetch = f.fn
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(1)
    expect(toneOf(pill.tree)).toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    await vi.advanceTimersByTimeAsync(250); pill.render()
    expect(f.calls).toHaveLength(2)
    expect(toneOf(pill.tree)).toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    expect(vi.getTimerCount(), 'one retry timer while the page is visible').toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(500); pill.render()
    await vi.advanceTimersByTimeAsync(1000); pill.render()
    expect(f.calls).toHaveLength(4)
    expect(toneOf(pill.tree), 'still inside the ten-second budget').toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    await vi.advanceTimersByTimeAsync(8000); pill.render()
    // Initial attempt plus seven retries: the eighth mismatched answer exhausts the window at t=9750ms.
    expect(f.calls).toHaveLength(8)
    expect(toneOf(pill.tree)).toBe('danger')
    expect(textOf(pill.tree)).not.toContain('1111')
    // The normal 30-second poll timer remains; no 2-second retry timer is armed after exhaustion.
    expect(vi.getTimerCount(), 'terminal failure stops retries and keeps only the low-frequency poll').toBe(1)
    await vi.advanceTimersByTimeAsync(12000); pill.render()
    expect(f.calls, 'a terminal failure must not loop forever').toHaveLength(8)
    // The rejected A response was never cached under A or under the requested B slot.
    h.setCwd('s1', A)
    pill.render()
    expect(toneOf(pill.tree), 'switch to A before the effect: no seeded A cache and no stale B error shown').toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    pill.flushEffects(); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(9)
    expect(toneOf(pill.tree)).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')
  })

  it('keeps cached A intact while B mismatches, cancels B retry work on a quick switch to C, and reuses A cache without relabeling', async () => {
    vi.useFakeTimers()
    let target = A
    const byPath: Record<string, number> = { [A]: 1111, [B]: 2222, [C]: 3333 }
    const f = makeFetch(async () => jsonResponse(stateOk(target, byPath[target] ?? 1111)))
    const h = createClientHarness({ sessions: { s1: { cwd: A } } })
    h.sandbox.fetch = f.fn
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await flushMicrotasks(); pill.render()
    expect(toneOf(pill.tree)).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')
    // B asks the server, but the still-stale backend answer names A.
    h.setCwd('s1', B); target = A
    pill.render(); expect(toneOf(pill.tree)).toBe('muted')
    pill.flushEffects(); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(2)
    expect(toneOf(pill.tree)).toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    // Leave B before its 250ms retry fires. The effect cleanup must cancel the retry and the pending load.
    h.setCwd('s1', C); target = C
    pill.render()
    expect(toneOf(pill.tree)).toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    pill.flushEffects(); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(3)
    expect(toneOf(pill.tree)).toBe('ok')
    expect(textOf(pill.tree)).toContain('3333')
    await vi.advanceTimersByTimeAsync(10000); pill.render()
    expect(f.calls, 'no orphaned B retry or timer after switching to C').toHaveLength(3)
    expect(textOf(pill.tree)).toContain('3333')
    // Back to A: the cached A entry survived B's mismatched answers and is not rewritten with B/A labels.
    h.setCwd('s1', A); target = A
    pill.render()
    expect(toneOf(pill.tree)).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')
    expect(f.calls).toHaveLength(3)
    pill.flushEffects(); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(4)
    expect(toneOf(pill.tree)).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')
  })

  it('borrowed generic answers are revalidated: a mismatching borrowed answer falls back, and a second mismatch is not accepted as B', async () => {
    vi.useFakeTimers()
    let release: ((value: any) => void) | undefined
    let calls = 0
    const f = makeFetch(async () => {
      calls += 1
      if (calls === 1) return new Promise((resolve) => { release = resolve })
      return jsonResponse(stateOk(A, 1111))
    })
    const h = createClientHarness({ sessions: { s1: { cwd: B } } })
    h.sandbox.fetch = f.fn
    const dashboard = track(h.mount('dashboard', 's1'))
    dashboard.render(); dashboard.flushEffects(); dashboard.render()
    expect(calls).toBe(1)
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); pill.render()
    expect(calls, 'pill borrows the dashboard rootless request while it is unsigned').toBe(1)
    expect(toneOf(pill.tree)).toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    release?.(jsonResponse(stateOk(A, 1111)))
    await flushMicrotasks(); await flushMicrotasks()
    dashboard.render(); pill.render()
    expect(dashboardOf(dashboard.tree)?.props['data-codegraph-state'], 'rootless dashboard accepts its own session answer A').toBe('ok')
    expect(JSON.stringify(dashboard.tree)).toContain('1111')
    expect(calls, 'pill rejects the borrowed A and issues its own exact B request').toBe(2)
    expect(toneOf(pill.tree), 'own fallback also answers A: reject and remain muted in the retry window').toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    // Unmount both entries; the pill's pending retry timer and both poll timers must be cleaned up.
    pill.unmount(); dashboard.unmount()
    expect(vi.getTimerCount(), 'no timers left after both entries unmount').toBe(0)
    await vi.advanceTimersByTimeAsync(15000)
    expect(calls, 'unmounted mismatch retries must not continue').toBe(2)
  })

  it('validates root-only responses while accepting normalized/Windows-equivalent roots and root-less legacy replies', async () => {
    vi.useFakeTimers()
    // 1. Root-only mismatch -> backoff -> recovery, with no sessionId slot to hide behind.
    let actual: string = A
    const f1 = makeFetch(async () => jsonResponse(stateOk(actual, 1111)))
    const h1 = createClientHarness({ sessions: { '': { cwd: B } } })
    h1.sandbox.fetch = f1.fn
    const p1 = track(h1.mount('pill', ''))
    p1.render(); p1.flushEffects(); await flushMicrotasks(); p1.render()
    expect(f1.calls[0]?.url).toContain('?root=' + encodeURIComponent(B))
    expect(f1.calls[0]?.url).not.toContain('sessionId=')
    expect(toneOf(p1.tree)).toBe('muted')
    expect(textOf(p1.tree)).not.toContain('1111')
    actual = B
    await vi.advanceTimersByTimeAsync(250); p1.render()
    expect(f1.calls).toHaveLength(2)
    expect(toneOf(p1.tree)).toBe('ok')
    expect(textOf(p1.tree)).toContain('1111')
    p1.unmount()
    // 2. Root-only normalized equivalent including Windows separators and canonical lowercase drive path.
    const f2 = makeFetch(async () => jsonResponse(stateOk('c:/work//repo/', 4444)))
    const h2 = createClientHarness({ sessions: { '': { cwd: 'C:\\Work\\Repo\\' } } })
    h2.sandbox.fetch = f2.fn
    const p2 = track(h2.mount('pill', ''))
    p2.render(); p2.flushEffects(); await flushMicrotasks(); p2.render()
    expect(toneOf(p2.tree)).toBe('ok')
    expect(textOf(p2.tree)).toContain('4444')
    await vi.advanceTimersByTimeAsync(1000); p2.render()
    expect(f2.calls, 'equivalent root spelling is accepted with no extra request or retry').toHaveLength(1)
    p2.unmount()
    // 3. Explicit target with a legacy reply that omits root is accepted (documented compatibility), exactly once.
    const f3 = makeFetch(async () => jsonResponse(stateOk(undefined, 5555)))
    const h3 = createClientHarness({ sessions: { s1: { cwd: B } } })
    h3.sandbox.fetch = f3.fn
    const p3 = track(h3.mount('pill', 's1'))
    p3.render(); p3.flushEffects(); await flushMicrotasks(); p3.render()
    expect(toneOf(p3.tree)).toBe('ok')
    expect(textOf(p3.tree)).toContain('5555')
    await vi.advanceTimersByTimeAsync(1000); p3.render()
    expect(f3.calls).toHaveLength(1)
    p3.unmount()
    // Same legacy reply path but an explicitly different root is still rejected.
    const f4 = makeFetch(async () => jsonResponse(stateOk(A, 6666)))
    const h4 = createClientHarness({ sessions: { s1: { cwd: B } } })
    h4.sandbox.fetch = f4.fn
    const p4 = track(h4.mount('pill', 's1'))
    p4.render(); p4.flushEffects(); await flushMicrotasks(); p4.render()
    expect(toneOf(p4.tree)).toBe('muted')
    expect(textOf(p4.tree)).not.toContain('6666')
    expect(f4.calls).toHaveLength(1)
  })

  it('pauses mismatch retry timers and budget while hidden, resumes visibly without showing stale data, and cleans up on unmount', async () => {
    vi.useFakeTimers()
    const f = makeFetch(async () => jsonResponse(stateOk(A, 1111)))
    const h = createClientHarness({ sessions: { s1: { cwd: B } } })
    h.sandbox.fetch = f.fn
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(250); pill.render()
    expect(f.calls).toHaveLength(2)
    expect(toneOf(pill.tree)).toBe('muted')
    h.setVisibility('hidden', true)
    expect(vi.getTimerCount(), 'hidden page clears both poll and mismatch retry timers').toBe(0)
    await vi.advanceTimersByTimeAsync(15000); pill.render()
    expect(f.calls, 'no hidden-period retry attempts or budget consumption').toHaveLength(2)
    expect(toneOf(pill.tree)).toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    h.setVisibility('visible', true)
    await flushMicrotasks(); pill.render()
    expect(f.calls, 'becoming visible triggers an immediate revalidation').toHaveLength(3)
    expect(toneOf(pill.tree), 'after 15 hidden seconds the attempt at active t=250ms still has budget').toBe('muted')
    expect(textOf(pill.tree)).not.toContain('1111')
    await vi.advanceTimersByTimeAsync(999); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1); await flushMicrotasks(); pill.render()
    expect(f.calls).toHaveLength(4)
    expect(toneOf(pill.tree)).toBe('muted')
    pill.unmount()
    expect(vi.getTimerCount(), 'unmount clears retry and polling timers').toBe(0)
    await vi.advanceTimersByTimeAsync(20000)
    expect(f.calls).toHaveLength(4)
    // Real timers remain usable for other suites after cleanup.
    void settle
  })
})
