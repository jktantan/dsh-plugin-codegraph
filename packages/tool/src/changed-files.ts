/**
 * Best-effort discovery of the current workspace's changed paths through the host's subprocess
 * port (`ctx.get('subprocess')`), never `node:child_process`: that service owns executable
 * resolution, environment scrubbing, output caps, timeouts and sandbox containment, and a backend
 * may run commands somewhere other than this machine.
 *
 * Two git queries cover all working-tree changes relative to HEAD: tracked paths with staged or
 * unstaged edits, and untracked files that are not ignored. Any failure (no port, git missing, not a
 * repository, an unborn HEAD, a timeout, a clipped output) returns `undefined` so the caller falls
 * back to the graph store's stat-based changed files instead of reporting a misleading empty diff.
 * @module @jktantan/dsh-plugin-structgraph-tool/changed-files
 */

/** One command spec shaped like the host subprocess service's spawn input. */
export interface GitSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    readonly stdin: 'ignore'
    readonly stdout: { readonly maxBytes: number }
    readonly stderr: { readonly maxBytes: number }
  }
  readonly graceMs: number
  readonly signal: AbortSignal
  readonly env: Readonly<Record<string, string>>
}

/** The handle the host subprocess service returns from `spawn`. */
export interface GitSpawnHandle {
  readonly done: Promise<{ readonly exitCode: number | null; readonly signal: string | null }>
  readonly collected: {
    readonly stdout?: {
      readFrom(offset: number): { readonly text: string; readonly lossy: boolean }
    }
  }
}

/** The structural subprocess port this module reads through. */
export interface GitSpawnPort {
  spawn(spec: GitSpawnSpec): GitSpawnHandle
}

/** Maximum stdout bytes one git query may produce before we refuse to trust a clipped list. */
export const GIT_CHANGED_MAX_BYTES = 1024 * 1024

/** Maximum time either git query may take before falling back to stat-based staleness. */
export const GIT_CHANGED_TIMEOUT_MS = 2_000

const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

/** Run one git command and return its NUL-separated output, or undefined on any failure. */
async function runGit(
  port: GitSpawnPort,
  root: string,
  argv: readonly string[],
  signal?: AbortSignal,
): Promise<readonly string[] | undefined> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, GIT_CHANGED_TIMEOUT_MS)
  const onAbort = (): void => controller.abort()
  if (signal?.aborted === true) controller.abort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const handle = port.spawn({
      argv,
      cwd: root,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: GIT_CHANGED_MAX_BYTES },
        stderr: { maxBytes: 8192 },
      },
      graceMs: 500,
      signal: controller.signal,
      env: GIT_ENV,
    })
    const status = await handle.done
    if (timedOut || signal?.aborted === true || status.exitCode !== 0) return undefined
    const stdout = handle.collected.stdout
    if (stdout === undefined) return undefined
    const output = stdout.readFrom(0)
    if (output.lossy) return undefined
    return output.text.split('\0').filter(segment => segment !== '')
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * List the workspace's current changed paths relative to HEAD, or `undefined` when git cannot answer.
 *
 * Tracked edits come from `git diff --name-only -z --relative HEAD --` (staged and unstaged), and
 * untracked files from `git ls-files --others --exclude-standard -z`. The merged list is
 * project-relative, deduplicated in first-seen order, and may legitimately be empty for a clean
 * working tree.
 * @param port - the optional host subprocess service read from `ctx.get('subprocess')`.
 * @param root - the workspace/project root.
 * @param signal - aborts both git queries when the tool call is cancelled.
 * @returns changed project-relative paths, or undefined when the git path is unavailable.
 */
export async function readGitChangedPaths(
  port: unknown,
  root: string,
  signal?: AbortSignal,
): Promise<readonly string[] | undefined> {
  if (port === null || port === undefined || typeof (port as Partial<GitSpawnPort>).spawn !== 'function') {
    return undefined
  }
  const spawnPort = port as GitSpawnPort
  if (signal?.aborted === true) return undefined
  const diff = await runGit(spawnPort, root, ['git', 'diff', '--name-only', '-z', '--relative', 'HEAD', '--'], signal)
  if (diff === undefined) return undefined
  const untracked = await runGit(spawnPort, root, ['git', 'ls-files', '--others', '--exclude-standard', '-z'], signal)
  if (untracked === undefined) return undefined
  const seen = new Set<string>()
  const changed: string[] = []
  for (const path of [...diff, ...untracked]) {
    if (seen.has(path)) continue
    seen.add(path)
    changed.push(path)
  }
  return changed
}
