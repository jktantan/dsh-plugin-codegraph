import { describe, expect, it } from 'vitest'
import { RootGate } from '../src/root-gate.ts'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const EMPTY = { readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 } as const

describe('RootGate writer priority and lifetime', () => {
  it('does not let arriving readers starve a queued writer or barge ahead of it', async () => {
    const gate = new RootGate()
    const releaseFirst = deferred()
    const firstStarted = deferred()
    const order: string[] = []
    const first = gate.read('graph', async () => {
      order.push('first')
      firstStarted.resolve()
      await releaseFirst.promise
      order.push('first-done')
    })
    await firstStarted.promise
    expect(gate.snapshot('graph')).toEqual({ readers: 1, writer: false, queuedReaders: 0, queuedWriters: 0 })
    const writer = gate.write('graph', async () => {
      order.push('writer')
      await Promise.resolve()
      order.push('writer-done')
      return 'written'
    })
    // These readers arrive while the writer is queued and the first reader is still active.
    const readers = [0, 1, 2].map(index => gate.read('graph', async () => {
      order.push(`reader-${index}`)
      return index
    }))
    expect(gate.snapshot('graph')).toEqual({ readers: 1, writer: false, queuedReaders: 3, queuedWriters: 1 })
    releaseFirst.resolve()
    await first
    expect(await writer).toBe('written')
    expect(await Promise.all(readers)).toEqual([0, 1, 2])
    expect(order).toEqual(['first', 'first-done', 'writer', 'writer-done', 'reader-0', 'reader-1', 'reader-2'])
    expect(gate.snapshot('graph')).toEqual(EMPTY)
  })

  it('keeps queued writers in arrival order between batches of readers', async () => {
    const gate = new RootGate()
    const active = await gate.acquireRead('graph')
    const order: string[] = []
    const writes = ['w1', 'w2'].map(name => gate.write('graph', () => { order.push(name); return name }))
    const reads = ['r1', 'r2'].map(name => gate.read('graph', () => { order.push(name); return name }))
    expect(gate.snapshot('graph')).toEqual({ readers: 1, writer: false, queuedReaders: 2, queuedWriters: 2 })
    active.release()
    expect(await writes[0]).toBe('w1')
    // The first writer released before the second could be observed directly; the final order still
    // proves every reader that queued behind w1 waited for both writers.
    expect(await writes[1]).toBe('w2')
    expect(await Promise.all(reads)).toEqual(['r1', 'r2'])
    expect(order).toEqual(['w1', 'w2', 'r1', 'r2'])
    expect(gate.snapshot('graph')).toEqual(EMPTY)
  })

  it('runs registered drain barriers exclusively before the writer task', async () => {
    const gate = new RootGate()
    const events: string[] = []
    const barrierEntered = deferred()
    const releaseBarrier = deferred()
    const unregister = gate.registerWriteBarrier(async (root) => {
      events.push(`barrier-enter:${root}`)
      barrierEntered.resolve()
      await releaseBarrier.promise
      events.push('barrier-exit')
    })
    const writer = gate.write('graph', () => {
      events.push('write')
      return 'ok'
    })
    await barrierEntered.promise
    expect(gate.snapshot('graph')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
    const reader = gate.read('graph', () => { events.push('read'); return 'r' })
    expect(gate.snapshot('graph')).toEqual({ readers: 0, writer: true, queuedReaders: 1, queuedWriters: 0 })
    // The barrier is suspended mid-drain: neither the task nor the queued reader has started.
    expect(events).toEqual(['barrier-enter:graph'])
    releaseBarrier.resolve()
    expect(await writer).toBe('ok')
    expect(await reader).toBe('r')
    expect(events).toEqual(['barrier-enter:graph', 'barrier-exit', 'write', 'read'])
    unregister()
    expect(await gate.write('graph', () => { events.push('write-2'); return 'second' })).toBe('second')
    expect(events.at(-1)).toBe('write-2')
    expect(gate.snapshot('graph')).toEqual(EMPTY)
  })

  it('skips the writer task when a barrier rejects and always releases the writer', async () => {
    const gate = new RootGate()
    let seenTask = false
    const unregister = gate.registerWriteBarrier(async () => {
      await Promise.resolve()
      throw new Error('drain failed')
    })
    await expect(gate.write('graph', () => { seenTask = true; return 'bad' })).rejects.toThrow('drain failed')
    expect(seenTask).toBe(false)
    expect(gate.snapshot('graph')).toEqual(EMPTY)
    expect(await gate.read('graph', () => 'still readable')).toBe('still readable')
    unregister()
    expect(await gate.write('graph', () => 'recovered')).toBe('recovered')
    expect(gate.snapshot('graph')).toEqual(EMPTY)
  })

  it('removes cancelled queued readers and writers without leaking occupancy', async () => {
    const gate = new RootGate()
    const held = await gate.acquireWrite('graph')
    const readerAbort = new AbortController()
    const writerAbort = new AbortController()
    const reader = gate.acquireRead('graph', { signal: readerAbort.signal })
    const writer = gate.acquireWrite('graph', { signal: writerAbort.signal })
    const expiring = gate.acquireRead('graph', { deadline: Date.now() + 5 })
    expect(gate.snapshot('graph')).toEqual({ readers: 0, writer: true, queuedReaders: 2, queuedWriters: 1 })
    readerAbort.abort(new Error('reader gave up'))
    writerAbort.abort(new Error('writer gave up'))
    await expect(reader).rejects.toThrow('reader gave up')
    await expect(writer).rejects.toThrow('writer gave up')
    await expect(expiring).rejects.toMatchObject({ name: 'TimeoutError', code: 'CODEGRAPH_TIMEOUT' })
    expect(gate.snapshot('graph')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
    held.release()
    expect(gate.snapshot('graph')).toEqual(EMPTY)
    const next = await gate.acquireRead('graph')
    next.release()
    expect(gate.snapshot('graph')).toEqual(EMPTY)
  })

  it('keeps a read lease held until the slow query really releases it', async () => {
    const gate = new RootGate()
    const slow = await gate.acquireRead('graph')
    const writer = gate.acquireWrite('graph')
    expect(gate.snapshot('graph')).toEqual({ readers: 1, writer: false, queuedReaders: 0, queuedWriters: 1 })
    let writerStarted = false
    const written = writer.then((lease) => {
      writerStarted = true
      expect(gate.snapshot('graph')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
      lease.release()
      lease.release()
    })
    await Promise.resolve()
    expect(writerStarted).toBe(false)
    slow.release()
    slow.release()
    await written
    expect(gate.snapshot('graph')).toEqual(EMPTY)
  })
})
