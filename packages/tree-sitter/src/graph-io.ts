/** Atomic graph file helpers shared by the unified schema-v5 writer and sidecar writers. */
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Ensure a graph directory exists before locking or writing. */
export async function ensureGraphDirectory(databasePath: string): Promise<void> {
  await mkdir(dirname(databasePath), { recursive: true })
}

/** Remove a database file and its WAL/SHM sidecars, tolerating any of the three being absent. */
export async function removeGraphFiles(path: string): Promise<void> {
  await rm(path, { force: true })
  await rm(`${path}-wal`, { force: true })
  await rm(`${path}-shm`, { force: true })
}

/**
 * Report whether the process that claimed a lock file is still running.
 *
 * A timestamp is the wrong staleness test here: an index over a large tree legitimately runs
 * for minutes, so any fixed window either steals a lock that is still held or waits forever on
 * one whose holder crashed. The holder writes its pid after the exclusive create, and a pid the
 * OS no longer knows is garbage. `process.kill(pid, 0)` sends no signal — it only asks whether
 * the process exists; `EPERM` means it does and is simply not ours to signal.
 * @param lockPath - absolute path of the `.graph.lock` file to inspect.
 * @returns true when the recorded holder still exists.
 */
async function lockHolderIsAlive(lockPath: string): Promise<boolean> {
  let raw: string
  try {
    raw = await readFile(lockPath, 'utf8')
  } catch {
    // Vanished between the failed `wx` and this read: let the caller retry the create.
    return false
  }
  const pid = Number.parseInt(raw, 10)
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // ESRCH: no such process. EPERM: alive, but owned by another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Serialize graph writes on one workspace, across processes.
 *
 * Two runs used to be allowed to overlap (see writeStatusFile): each built its own
 * temporary file and the last rename won. That is safe for the file, but the loser's
 * status.json can then describe a graph the winner already replaced.
 * @param dir - the selected graph directory (`.codegraph`, or `.codegraph` in a legacy workspace), which must already exist.
 * @param work - the write to run while the lock is held.
 */
export async function withGraphLock(dir: string, work: () => Promise<void>): Promise<void> {
  const lockPath = join(dir, '.graph.lock')
  const ACQUIRE_MS = 10_000
  const RETRY_MS = 25
  const started = Date.now()
  let handle: Awaited<ReturnType<typeof open>> | null = null
  while (handle === null) {
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // A holder that died leaves the file behind; only a dead pid may be stolen, so a
      // live run slower than ACQUIRE_MS is waited out rather than overrun.
      if (!(await lockHolderIsAlive(lockPath))) {
        try {
          await rm(lockPath, { force: true })
        } catch {
          // another contender reclaimed it first
        }
        continue
      }
      if (Date.now() - started > ACQUIRE_MS) {
        throw new Error(`codegraph: another index run holds ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
  try {
    // Record the holder so the next contender can tell a live run from a crashed one. An
    // absent or unparseable pid reads as dead, which is also the right answer for a lock
    // left by a process that died between the create and this write.
    await handle.writeFile(String(process.pid))
    return await work()
  } finally {
    try {
      await handle.close()
    } catch {
      // already closed
    }
    try {
      await rm(lockPath, { force: true })
    } catch {
      // best effort
    }
  }
}
/**
 * `rename` on Windows fails with EPERM/EBUSY/EACCES while ANY handle holds the target.
 * Those are transient by nature -- an antivirus read, a reader closing its connection --
 * and a single attempt turns one of them into a failed index.
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  let last: unknown = null
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      last = error
      const retryable: readonly string[] = ['EPERM', 'EBUSY', 'EACCES']
      if (!retryable.includes((error as NodeJS.ErrnoException).code ?? '') || attempt === 3) break
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
  throw last
}

/**
 * Replace one JSON document atomically: serialize to a unique staging file beside `target`, then
 * `rename` it over `target`.
 *
 * The staging name is unique (`pid` plus a random UUID) and lives in the target's own directory, for
 * two reasons. Two runs on one workspace are allowed to overlap — a session-start build and an
 * explicit `codegraph_index`, or a watcher rebuild — and a shared fixed-name `.tmp` makes the loser's
 * `rename` fail with ENOENT after the winner moved it, turning a harmless duplicate run into a failed
 * call. Same-directory is what makes the `rename` atomic: it is a metadata operation on one
 * filesystem, so a reader sees either the previous document or the new one, never a half-written one.
 * @param target - absolute path of the file to replace.
 * @param value - the value to serialize as JSON.
 */
export async function writeJsonAtomically(target: string, value: unknown): Promise<void> {
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(temp, JSON.stringify(value))
  await renameWithRetry(temp, target)
}

