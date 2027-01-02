import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClientHarness, dashboardOf, jsonResponse, makeFetch, settle, textOf } from './client-harness.ts'

// Independent round-two adversarial checks for same-session workspace changes and legacy-host sharing.
// Executes the shipped packages/panel/lib/client.js inside the VM harness with real timers.
const A = '/tmp/one'
const B = '/tmp/two'
const base = { indexedAt: Date.UTC(2026, 10, 3, 2, 37), filesIndexed: 2, filesMinified: 0, nodeCount: 1111, edgeCount: 1, unresolvedCount: 0, unresolvedLikelyInternalCount: 0, languages: [] }
const stateOk = (root: string, nodeCount: number, extra: any = {}) => ({ ok: true, root, indexed: true, status: { ...base, nodeCount }, staleFileCount: 0, staleFileCountTruncated: false, failure: null, ...extra })
const boardTone = (tree: any) => dashboardOf(tree)?.props['data-codegraph-state']
const active: Array<{ unmount(): void }> = []
const track = <T extends { unmount(): void }>(view: T): T => { active.push(view); return view }
afterEach(() => { for (const view of active.splice(0)) view.unmount(); vi.useRealTimers() })

describe('panel round-two adversarial regressions', () => {
  it('does not render cached workspace A as the new root B when cwd changes inside one session', async () => {
    let resolveB: ((value: any) => void) | undefined
    let calls = 0
    const f = makeFetch(async () => {
      calls += 1
      if (calls === 1) return jsonResponse(stateOk(A, 1111))
      return new Promise((resolve) => { resolveB = resolve })
    })
    const h = createClientHarness({ sessions: { s1: { cwd: A } } })
    h.sandbox.fetch = f.fn
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await settle(); pill.render()
    expect(pill.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(pill.tree)).toContain('1111')

    // The session stays the same; only its default workspace root changes to B.
    h.setCwd('s1', B)
    pill.render()
    expect.soft(pill.tree.props['data-codegraph-state'], 'the pre-effect frame of a cwd switch must be neutral muted loading').toBe('muted')
    expect.soft(textOf(pill.tree), 'the pre-effect frame must not show A statistics for B').not.toContain('1111')
    pill.flushEffects(); pill.render()
    expect.soft(pill.tree.props['data-codegraph-state'], 'after the effect starts a fresh read, cached A must not be promoted to ready as B').toBe('muted')
    expect.soft(textOf(pill.tree), 'A symbol counts must not be rendered under the new root B while B is still loading').not.toContain('1111')
    expect.soft(calls, 'changing root must issue a read for B').toBe(2)

    if (resolveB) resolveB(jsonResponse(stateOk(B, 2222)))
    await settle(); pill.render()
    expect(pill.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(pill.tree)).toContain('2222')
  })

  it('does not accept an in-flight A response as root B after cwd changes while the dashboard shares that request', async () => {
    let resolveA: ((value: any) => void) | undefined
    let calls = 0
    const f = makeFetch(async () => {
      calls += 1
      return new Promise((resolve) => { resolveA = resolve })
    })
    const h = createClientHarness({ sessions: { s1: { cwd: A } } })
    h.sandbox.fetch = f.fn
    const dashboard = track(h.mount('dashboard', 's1'))
    dashboard.render(); dashboard.flushEffects(); dashboard.render()
    expect(boardTone(dashboard.tree)).toBe('muted')
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); pill.render()
    expect(calls, 'dashboard and pill share the in-flight read for the same session').toBe(1)

    // The request was created for A. The session cwd then changes to B while it is still pending.
    h.setCwd('s1', B)
    pill.render(); pill.flushEffects(); pill.render()
    expect(pill.tree.props['data-codegraph-state'], 'B is still loading; the old A request is not B data').toBe('muted')
    expect(resolveA).toBeTypeOf('function')
    // The response proves it describes A. It must not be accepted for the pill now scoped to B.
    resolveA?.(jsonResponse(stateOk(A, 1111)))
    await settle(); pill.render()
    expect.soft(pill.tree.props['data-codegraph-state'], 'a stale A response must not turn B ready').not.toBe('ok')
    expect.soft(textOf(pill.tree), 'A symbol counts must not be shown for B after a stale shared response').not.toContain('1111')
  })

  it('keeps the pill legacy-host ?root= fallback working when the dashboard already shares the session request', async () => {
    const oldHost = async (url: string) => {
      if (url.includes('sessionId=')) return jsonResponse({}, 404)
      if (url.includes('root=')) return jsonResponse(stateOk(A, 2222))
      return jsonResponse({}, 404)
    }
    // Control: the pill alone falls back to ?root= and recovers on an old host.
    const controlFetch = makeFetch(oldHost)
    const control = createClientHarness({ sessions: { s1: { cwd: A } } })
    control.sandbox.fetch = controlFetch.fn
    const controlPill = track(control.mount('pill', 's1'))
    controlPill.render(); controlPill.flushEffects(); await settle(); controlPill.render()
    expect(controlPill.tree.props['data-codegraph-state']).toBe('ok')
    expect(textOf(controlPill.tree)).toContain('2222')

    // Dashboard has no cwd and therefore cannot fall back. Its session-keyed in-flight request is shared with the pill.
    const f = makeFetch(oldHost)
    const h = createClientHarness({ sessions: { s1: { cwd: A } } })
    h.sandbox.fetch = f.fn
    const dashboard = track(h.mount('dashboard', 's1'))
    dashboard.render(); dashboard.flushEffects(); dashboard.render()
    const pill = track(h.mount('pill', 's1'))
    pill.render(); pill.flushEffects(); await settle(); pill.render()
    expect.soft(pill.tree.props['data-codegraph-state'], 'the pill, which knows its root and could fall back, must not inherit the dashboard terminal 404').toBe('ok')
    expect.soft(textOf(pill.tree), 'the pill must still recover the old-host root status').toContain('2222')
    expect(f.calls.some((call) => call.url.includes('root=')), 'the pill fallback must not be skipped because the dashboard already issued a session request').toBe(true)
  })
})
