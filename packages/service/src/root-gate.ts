/**
 * Per-root read/write gate for graph files. Queries may share a root; a graph build is exclusive.
 * Waiters are granted in FIFO order, so a queued writer cannot be starved by later readers
 * (writer-priority without blocking readers already ahead of it), cancelled waiters are removed
 * without leaking reader/writer counts, and registered write barriers drain idle pooled handles
 * before a writer replaces a database file (required on Windows).
 * @module @jktantan/dsh-plugin-codegraph-service/root-gate
 */

/** Cooperative cancellation for a queued read/write acquisition. */
export interface RootGateControl {
  readonly signal?: AbortSignal
  readonly deadline?: number
}

/** A granted gate slot; release is idempotent. */
export interface RootGateLease {
  release(): void
}

/** Observable counts for diagnostics and leak tests. */
export interface RootGateSnapshot {
  readonly readers: number
  readonly writer: boolean
  readonly queuedReaders: number
  readonly queuedWriters: number
}

/** Called while the write lock is held, before the writer task runs. */
export type RootWriteBarrier = (root: string) => Promise<void> | void

interface Waiter {
  readonly kind: 'read' | 'write'
  readonly grant: (lease: RootGateLease) => void
  readonly reject: (reason: unknown) => void
  settled: boolean
  cancel?: () => void
}

interface RootState {
  readers: number
  writer: boolean
  readonly queue: Waiter[]
}

function abortError(control?: RootGateControl): Error {
  if (control?.signal?.aborted) {
    const reason = control.signal.reason
    if (reason instanceof Error) return reason
    return Object.assign(new Error('root gate wait was cancelled'), { name: 'AbortError', code: 'CODEGRAPH_CANCELLED' })
  }
  return Object.assign(new Error('root gate wait timed out'), { name: 'TimeoutError', code: 'CODEGRAPH_TIMEOUT' })
}

function cancelledReason(control?: RootGateControl): Error | undefined {
  if (control?.signal?.aborted) return abortError(control)
  if (control?.deadline !== undefined && Date.now() >= control.deadline) return abortError(control)
  return undefined
}

/** Serializes graph writes against reads for one workspace without blocking other roots. */
export class RootGate {
  private readonly states = new Map<string, RootState>()
  private readonly barriers = new Set<RootWriteBarrier>()

  /** Register a drain hook run under the write lock before every writer task. */
  registerWriteBarrier(barrier: RootWriteBarrier): () => void {
    this.barriers.add(barrier)
    return () => { this.barriers.delete(barrier) }
  }

  /** Run a read task while no write task holds the root. */
  async read<T>(root: string, task: () => Promise<T> | T, control?: RootGateControl): Promise<T> {
    const lease = await this.acquireRead(root, control)
    try {
      return await task()
    } finally {
      lease.release()
    }
  }

  /** Run a write task exclusively for the root, after registered drain barriers settle. */
  async write<T>(root: string, task: () => Promise<T> | T, control?: RootGateControl): Promise<T> {
    const lease = await this.acquireWrite(root, control)
    try {
      for (const barrier of [...this.barriers]) await barrier(root)
      return await task()
    } finally {
      lease.release()
    }
  }

  /** Acquire one reader slot; the caller must release the returned lease. */
  acquireRead(root: string, control?: RootGateControl): Promise<RootGateLease> {
    const immediate = cancelledReason(control)
    if (immediate !== undefined) return Promise.reject(immediate)
    const state = this.state(root)
    if (!state.writer && state.queue.length === 0) {
      state.readers += 1
      return Promise.resolve(this.lease(root, state, 'read'))
    }
    return this.enqueue(root, state, 'read', control)
  }

  /** Acquire the exclusive writer slot; the caller must release the returned lease. */
  acquireWrite(root: string, control?: RootGateControl): Promise<RootGateLease> {
    const immediate = cancelledReason(control)
    if (immediate !== undefined) return Promise.reject(immediate)
    const state = this.state(root)
    if (!state.writer && state.readers === 0) {
      state.writer = true
      return Promise.resolve(this.lease(root, state, 'write'))
    }
    return this.enqueue(root, state, 'write', control)
  }

  /** Current occupancy of one root (diagnostics/tests; absent root reads as zero). */
  snapshot(root: string): RootGateSnapshot {
    const state = this.states.get(root)
    if (state === undefined) return { readers: 0, writer: false, queuedReaders: 0, queuedWriters: 0 }
    let queuedReaders = 0
    let queuedWriters = 0
    for (const waiter of state.queue) {
      if (waiter.kind === 'read') queuedReaders += 1
      else queuedWriters += 1
    }
    return { readers: state.readers, writer: state.writer, queuedReaders, queuedWriters }
  }

  private enqueue(root: string, state: RootState, kind: 'read' | 'write', control?: RootGateControl): Promise<RootGateLease> {
    return new Promise<RootGateLease>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        if (onAbort !== undefined) control?.signal?.removeEventListener('abort', onAbort)
      }
      const waiter: Waiter = {
        kind,
        settled: false,
        reject,
        grant: (lease) => {
          if (waiter.settled) { lease.release(); return }
          waiter.settled = true
          cleanup()
          resolve(lease)
        },
      }
      const cancel = (): void => {
        if (waiter.settled) return
        waiter.settled = true
        cleanup()
        const index = state.queue.indexOf(waiter)
        if (index >= 0) state.queue.splice(index, 1)
        this.cleanup(root, state)
        // Removing this waiter may have exposed a writer or readers behind it.
        if (state.queue.length > 0 || state.readers > 0 || state.writer) this.drain(root, state)
        reject(cancelledReason(control) ?? abortError(control))
      }
      waiter.cancel = cancel
      const signal = control?.signal
      if (signal !== undefined) {
        onAbort = cancel
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (cancelledReason(control) !== undefined) {
        queueMicrotask(cancel)
      } else if (control?.deadline !== undefined) {
        const delay = Math.max(0, control.deadline - Date.now())
        if (delay === 0) {
          // Let the caller receive a promise rejection rather than throwing synchronously.
          queueMicrotask(cancel)
        } else {
          timer = setTimeout(cancel, delay)
          timer.unref?.()
        }
      }
      state.queue.push(waiter)
    })
  }

  private lease(root: string, state: RootState, kind: 'read' | 'write'): RootGateLease {
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        if (kind === 'read') this.releaseRead(root, state)
        else this.releaseWrite(root, state)
      },
    }
  }

  private state(root: string): RootState {
    let state = this.states.get(root)
    if (state === undefined) {
      state = { readers: 0, writer: false, queue: [] }
      this.states.set(root, state)
    }
    return state
  }

  private releaseRead(root: string, state: RootState): void {
    state.readers -= 1
    if (state.readers === 0) this.drain(root, state)
    this.cleanup(root, state)
  }

  private releaseWrite(root: string, state: RootState): void {
    state.writer = false
    this.drain(root, state)
    this.cleanup(root, state)
  }

  /** Grant queued readers until a writer is at the head, or grant one waiting writer. */
  private drain(root: string, state: RootState): void {
    // Cancelling a waiter while a writer is active must never grant queued work: the current
    // writer still owns the gate until its lease is released.
    if (state.writer) return
    while (state.queue.length > 0) {
      const next = state.queue[0]!
      if (next.kind === 'write') {
        if (state.readers > 0) return
        state.queue.shift()
        state.writer = true
        next.grant(this.lease(root, state, 'write'))
        return
      }
      state.queue.shift()
      state.readers += 1
      next.grant(this.lease(root, state, 'read'))
    }
  }

  private cleanup(root: string, state: RootState): void {
    if (!state.writer && state.readers === 0 && state.queue.length === 0 && this.states.get(root) === state) this.states.delete(root)
  }
}

/** Process-wide gate shared by the SQLite store and the tree-sitter indexer. */
export const rootGate = new RootGate()