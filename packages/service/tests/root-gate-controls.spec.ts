import { afterEach, describe, expect, it, vi } from 'vitest'
import { RootGate } from '../src/root-gate.ts'

const EMPTY = { readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 } as const

interface WaiterProbe {
  settled: boolean
  cancel: () => void
  grant: (lease: { release(): void }) => void
}
interface GateStateProbe {
  queue: WaiterProbe[]
}

function stateOf(gate: RootGate, root: string): GateStateProbe {
  const states = (gate as unknown as { states: Map<string, GateStateProbe> }).states
  const state = states.get(root)
  if (state === undefined) throw new Error(`no gate state for ${root}`)
  return state
}

afterEach(() => { vi.restoreAllMocks() })

describe('R17 RootGate cancellation boundaries', () => {
  it('rejects both acquisitions immediately for a pre-aborted non-Error reason or an expired deadline', async () => {
    const gate = new RootGate()
    const controller = new AbortController()
    controller.abort('operator stopped waiting')
    for (const acquire of [gate.acquireRead('a', { signal: controller.signal }), gate.acquireWrite('a', { signal: controller.signal })]) {
      await expect(acquire).rejects.toMatchObject({ name: 'AbortError', code: 'CODEGRAPH_CANCELLED', message: 'root gate wait was cancelled' })
    }
    for (const acquire of [gate.acquireRead('a', { deadline: Date.now() - 1 }), gate.acquireWrite('a', { deadline: Date.now() - 1 })]) {
      await expect(acquire).rejects.toMatchObject({ name: 'TimeoutError', code: 'CODEGRAPH_TIMEOUT', message: 'root gate wait timed out' })
    }
    expect(gate.snapshot('a')).toEqual(EMPTY)
  })

  it('schedules a queued waiter for rejection when its deadline expires between admission checks', async () => {
    const gate = new RootGate()
    const held = await gate.acquireWrite('a')
    // The first check admits the waiter; the enqueue check observes the deadline already expired.
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(10)
    const waiting = gate.acquireRead('a', { deadline: 10 })
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 1, queuedWriters: 0 })
    await expect(waiting).rejects.toMatchObject({ name: 'TimeoutError', code: 'CODEGRAPH_TIMEOUT' })
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
    held.release()
    expect(gate.snapshot('a')).toEqual(EMPTY)
  })

  it('treats a zero-delay deadline as an asynchronous rejection instead of throwing synchronously', async () => {
    const gate = new RootGate()
    const held = await gate.acquireWrite('a')
    // Both admission checks see time 0; time reaches the deadline only when the timer delay is computed.
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(10)
    const waiting = gate.acquireRead('a', { deadline: 10 })
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 1, queuedWriters: 0 })
    await expect(waiting).rejects.toMatchObject({ name: 'TimeoutError', code: 'CODEGRAPH_TIMEOUT' })
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
    held.release()
    expect(gate.snapshot('a')).toEqual(EMPTY)
  })

  it('ignores stale grant and cancel callbacks after a waiter has already been cancelled', async () => {
    const gate = new RootGate()
    const held = await gate.acquireWrite('a')
    const controller = new AbortController()
    const waiting = gate.acquireRead('a', { signal: controller.signal })
    const waiter = stateOf(gate, 'a').queue[0]!
    controller.abort(new Error('reader cancelled'))
    await expect(waiting).rejects.toThrow('reader cancelled')
    expect(waiter.settled).toBe(true)
    expect(stateOf(gate, 'a').queue).toEqual([])
    const release = vi.fn()
    waiter.grant({ release })
    expect(release).toHaveBeenCalledTimes(1)
    waiter.cancel()
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
    held.release()
    expect(gate.snapshot('a')).toEqual(EMPTY)
  })

  it('rejects an orphaned waiter without disturbing an empty gate or draining a missing queue', async () => {
    const gate = new RootGate()
    const held = await gate.acquireWrite('a')
    const waiting = gate.acquireRead('a')
    const state = stateOf(gate, 'a')
    const [orphan] = state.queue.splice(0, 1)
    held.release()
    expect(gate.snapshot('a')).toEqual(EMPTY)
    orphan!.cancel()
    await expect(waiting).rejects.toMatchObject({ name: 'TimeoutError', code: 'CODEGRAPH_TIMEOUT' })
    expect(orphan!.settled).toBe(true)
    expect(gate.snapshot('a')).toEqual(EMPTY)
    const next = await gate.acquireRead('a')
    next.release()
    expect(gate.snapshot('a')).toEqual(EMPTY)
  })
})
