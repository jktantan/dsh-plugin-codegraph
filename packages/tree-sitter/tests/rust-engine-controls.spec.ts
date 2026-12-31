/** Boundary coverage for rust-engine availability, aborted slot waiters, and abort races. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractWithRust, installRustEngineForTests, installRustExtractConcurrencyForTests, loadRustEngine } from '../src/rust-engine.ts'
import type { RustEngine, RustExtractInput } from '../src/rust-engine.ts'

const INPUT: RustExtractInput = { path: 'a.ts', language: 'typescript', text: 'export const a = 1\n' }
const ANSWER = JSON.stringify({ results: [{ path: 'a.ts', extraction: {} }], supported: ['typescript'] })

afterEach(() => {
  installRustEngineForTests(undefined)
  installRustExtractConcurrencyForTests(undefined)
  vi.restoreAllMocks()
})

describe('rust engine control boundaries', () => {
  it('reports the addon unavailable when a test forces it off', () => {
    installRustEngineForTests(null)
    expect(loadRustEngine()).toBeUndefined()
  })

  it('removes a stolen slot waiter once and rejects an abort without a reason using the default DOMException', async () => {
    installRustExtractConcurrencyForTests(1)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let calls = 0
    const engine: RustEngine = {
      extractWorkspace: async () => {
        calls += 1
        await held
        return ANSWER
      },
    }
    const first = extractWithRust([INPUT], engine)
    await vi.waitFor(() => { expect(calls).toBe(1) })
    const signal = {
      aborted: false,
      reason: undefined as unknown,
      listener: undefined as (() => void) | undefined,
      throwIfAborted(): void { if (signal.aborted) throw signal.reason },
      addEventListener(_event: string, listener: () => void): void { signal.listener = listener },
      removeEventListener(): void {},
    }
    const second = extractWithRust([INPUT], engine, undefined, signal as unknown as AbortSignal)
    await vi.waitFor(() => { expect(signal.listener).toBeDefined() })
    signal.aborted = true
    signal.listener!()
    signal.listener!()
    await expect(second).rejects.toMatchObject({ name: 'AbortError', message: 'This operation was aborted' })
    expect(calls).toBe(1)
    release()
    await expect(first).resolves.toBeInstanceOf(Map)
  })

  it('cancels the token when the signal aborts inside beginExtraction before the native call starts', async () => {
    const controller = new AbortController()
    const reason = new Error('aborted during token registration')
    const events: string[] = []
    const engine: RustEngine = {
      extractWorkspace: async () => { events.push('extract'); return ANSWER },
      beginExtraction: () => { events.push('begin'); controller.abort(reason); return 7 },
      cancelExtraction: id => { events.push(`cancel:${id}`) },
      endExtraction: id => { events.push(`end:${id}`) },
    }
    await expect(extractWithRust([INPUT], engine, undefined, controller.signal)).rejects.toBe(reason)
    expect(events).toEqual(['begin', 'cancel:7', 'end:7'])
  })
})
