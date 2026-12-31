import { describe, expect, it } from 'vitest'
import { RootGate, rootGate } from '../src/root-gate.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

describe('RootGate', () => {
  it('lets reads share a root while another root stays independent', async () => {
    const gate = new RootGate()
    const first = deferred<string>()
    const second = deferred<string>()
    const one = gate.read('a', () => first.promise)
    const two = gate.read('a', () => second.promise)
    expect(await gate.read('b', () => 'other')).toBe('other')
    first.resolve('one')
    second.resolve('two')
    expect(await one).toBe('one')
    expect(await two).toBe('two')
    expect(await gate.write('a', () => 'written')).toBe('written')
    expect(rootGate).toBeInstanceOf(RootGate)
  })

  it('holds a writer until active readers finish and queues later readers behind it', async () => {
    const gate = new RootGate()
    const reader = deferred<string>()
    const order: string[] = []
    const first = gate.read('a', () => reader.promise)
    const writer = gate.write('a', async () => {
      order.push('write-start')
      await Promise.resolve()
      order.push('write-end')
      return 'w'
    })
    const later = gate.read('a', async () => {
      order.push('read-later')
      return 'r2'
    })
    await Promise.resolve()
    expect(order).toEqual([])
    reader.resolve('r1')
    expect(await first).toBe('r1')
    expect(await writer).toBe('w')
    expect(await later).toBe('r2')
    expect(order).toEqual(['write-start', 'write-end', 'read-later'])
  })

  it('grants queued readers until the next queued writer is at the head', async () => {
    const gate = new RootGate()
    const first = deferred<string>()
    const readerGate = deferred<void>()
    const readerStarted = deferred<void>()
    const order: string[] = []
    const reader = gate.read('a', () => first.promise)
    const writer = gate.write('a', async () => {
      order.push('w1')
      return 'w1'
    })
    const queuedReader = gate.read('a', async () => {
      order.push('r1-start')
      readerStarted.resolve()
      await readerGate.promise
      order.push('r1-end')
      return 'r1'
    })
    const queuedWriter = gate.write('a', async () => {
      order.push('w2')
      return 'w2'
    })
    const lastReader = gate.read('a', async () => {
      order.push('r2')
      return 'r2'
    })
    first.resolve('r0')
    expect(await reader).toBe('r0')
    expect(await writer).toBe('w1')
    await readerStarted.promise
    expect(order).toEqual(['w1', 'r1-start'])
    readerGate.resolve()
    expect(await queuedReader).toBe('r1')
    expect(await queuedWriter).toBe('w2')
    expect(await lastReader).toBe('r2')
    expect(order).toEqual(['w1', 'r1-start', 'r1-end', 'w2', 'r2'])
  })

  it('keeps an active writer exclusive when a canceled reader leaves the queue', async () => {
    const gate = new RootGate()
    const held = await gate.acquireWrite('a')
    const abort = new AbortController()
    const reader = gate.acquireRead('a', { signal: abort.signal })
    const writer = gate.acquireWrite('a')
    abort.abort(new Error('reader canceled'))
    await expect(reader).rejects.toThrow('reader canceled')
    // The queued writer must wait for the writer that is still running, not take over early.
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 1 })
    await Promise.resolve()
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 1 })
    held.release()
    const lease = await writer
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: true, queuedReaders: 0, queuedWriters: 0 })
    lease.release()
    expect(gate.snapshot('a')).toEqual({ readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 })
  })

  it('releases the root when a task throws', async () => {
    const gate = new RootGate()
    await expect(gate.read('a', () => { throw new Error('read boom') })).rejects.toThrow('read boom')
    await expect(gate.write('a', () => { throw new Error('write boom') })).rejects.toThrow('write boom')
    expect(await gate.read('a', () => 'ok')).toBe('ok')
  })
})
