/**
 * Per-root serialization for index builds. Automatic session indexing, watcher refreshes and the
 * panel's reindex button all reach the same indexer; without this queue they could overlap on one
 * root and race the same temporary database and lock file. Different roots stay independent.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/root-runs
 */

/** Serializes async tasks per project root while letting different roots proceed independently. */
export class RootRunCoordinator {
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Queue one task behind any earlier task for the same root.
   * @param root - absolute workspace path.
   * @param task - work to run when every earlier task for this root has settled.
   * @returns the task's own result or rejection.
   */
  run<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(root) ?? Promise.resolve()
    const result = previous.then(task)
    const tail = result.then(() => undefined, () => undefined)
    this.tails.set(root, tail)
    void tail.then(() => {
      if (this.tails.get(root) === tail) this.tails.delete(root)
    })
    return result
  }
}
