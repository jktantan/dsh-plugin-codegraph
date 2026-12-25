/**
 * Per-root read/write gate for graph files. Queries may share a root; a graph build is exclusive.
 * The gate lives on the main thread where both the store and the indexer dispatch work, so a
 * worker-held SQLite connection cannot overlap a Windows rename of the same database.
 * @module @jktantan/dsh-plugin-structgraph-service/root-gate
 */

interface Waiter {
  readonly kind: 'read' | 'write'
  readonly resolve: () => void
}

interface RootState {
  readers: number
  writer: boolean
  readonly queue: Waiter[]
}

/** Serializes graph writes against reads for one workspace without blocking other roots. */
export class RootGate {
  private readonly states = new Map<string, RootState>()

  /** Run a read task while no write task holds the root. */
  read<T>(root: string, task: () => Promise<T> | T): Promise<T> {
    const state = this.state(root)
    if (!state.writer && state.queue.length === 0) {
      state.readers += 1
      return this.runRead(root, task)
    }
    return new Promise<void>(resolve => { state.queue.push({ kind: 'read', resolve }) })
      .then(() => this.runRead(root, task))
  }

  /** Run a write task exclusively for the root. */
  write<T>(root: string, task: () => Promise<T> | T): Promise<T> {
    const state = this.state(root)
    if (!state.writer && state.readers === 0) {
      state.writer = true
      return this.runWrite(root, task)
    }
    return new Promise<void>(resolve => { state.queue.push({ kind: 'write', resolve }) })
      .then(() => this.runWrite(root, task))
  }

  private async runRead<T>(root: string, task: () => Promise<T> | T): Promise<T> {
    try {
      return await task()
    } finally {
      this.releaseRead(root)
    }
  }

  private async runWrite<T>(root: string, task: () => Promise<T> | T): Promise<T> {
    try {
      return await task()
    } finally {
      this.releaseWrite(root)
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

  private releaseRead(root: string): void {
    const state = this.states.get(root)!
    state.readers -= 1
    if (state.readers === 0) this.drain(state)
    this.cleanup(root, state)
  }

  private releaseWrite(root: string): void {
    const state = this.states.get(root)!
    state.writer = false
    this.drain(state)
    this.cleanup(root, state)
  }

  /** Grant queued readers until a writer is at the head, or grant one waiting writer. */
  private drain(state: RootState): void {
    while (state.queue.length > 0) {
      const next = state.queue[0]!
      if (next.kind === 'write') {
        if (state.readers > 0) return
        state.queue.shift()
        state.writer = true
        next.resolve()
        return
      }
      state.queue.shift()
      state.readers += 1
      next.resolve()
    }
  }

  private cleanup(root: string, state: RootState): void {
    if (!state.writer && state.readers === 0 && state.queue.length === 0) this.states.delete(root)
  }
}

/** Process-wide gate shared by the SQLite store and the tree-sitter indexer. */
export const rootGate = new RootGate()
