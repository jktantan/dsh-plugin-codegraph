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
 * @module @jktantan/dsh-plugin-codegraph-tool/changed-files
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

/** Run one git command and return its raw stdout text, or undefined on any failure. */
async function runGitText(
  port: GitSpawnPort,
  root: string,
  argv: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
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
    return output.text
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** Run one git command and return its NUL-separated output, or undefined on any failure. */
async function runGit(
  port: GitSpawnPort,
  root: string,
  argv: readonly string[],
  signal?: AbortSignal,
): Promise<readonly string[] | undefined> {
  const text = await runGitText(port, root, argv, signal)
  return text === undefined ? undefined : text.split('\0').filter(segment => segment !== '')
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

/** One zero-context hunk on the new side of a diff; line numbers are one-based. */
export interface GitReviewHunk {
  readonly path: string
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
}

/** A tracked file the review path cannot map precisely, with the reason it was set aside. */
export interface GitReviewSkip {
  readonly path: string
  readonly reason: 'binary' | 'rename' | 'deleted' | 'hunkless' | 'unparsed'
}

/** New-side line spans for one file with at least one parseable hunk. */
export interface GitReviewFile {
  readonly path: string
  readonly spans: readonly { readonly start: number; readonly end: number }[]
}

/** Raw review facts parsed from one `git diff -U0` plus the untracked-file listing. */
export interface GitReviewChange {
  readonly files: readonly GitReviewFile[]
  readonly hunks: readonly GitReviewHunk[]
  readonly skipped: readonly GitReviewSkip[]
  readonly untracked: readonly string[]
}

/** Mutable per-file block while parsing a unified diff. */
interface DiffBlock {
  oldPath?: string
  newPath?: string
  hunks: GitReviewHunk[]
  binary: boolean
  rename: boolean
  deleted: boolean
  unparsed: boolean
}

/** Strip a unified-diff path prefix; `/dev/null` has no new-side path. */
function diffPath(raw: string): string | undefined {
  const value = raw.trimEnd()
  if (value === '/dev/null') return undefined
  if (value.startsWith('a/') || value.startsWith('b/')) return value.slice(2)
  return value
}

/** Parse a `diff --git a/old b/new` header into its two sides. */
function headerPaths(line: string): { oldPath: string; newPath: string } | undefined {
  // Called only for a line that passed the `diff --git ` prefix check in parseUnifiedDiff.
  const rest = line.slice('diff --git '.length)
  const split = rest.lastIndexOf(' b/')
  if (split < 0) return undefined
  const oldValue = rest.slice(0, split).trimEnd()
  const oldPath = oldValue.startsWith('a/') ? oldValue.slice(2) : oldValue
  // The new-side token always starts with `b/`, so stripping it can never yield `/dev/null`.
  const newPath = rest.slice(split + 1).trimEnd().slice(2)
  return { oldPath, newPath }
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Convert parsed blocks into files, hunks and explicit skipped reasons. */
function reviewBlocks(blocks: readonly DiffBlock[]): { files: GitReviewFile[]; hunks: GitReviewHunk[]; skipped: GitReviewSkip[] } {
  const byPath = new Map<string, { start: number; end: number }[]>()
  const hunks: GitReviewHunk[] = []
  const skipped: GitReviewSkip[] = []
  for (const block of blocks) {
    const path = block.newPath ?? block.oldPath
    if (path === undefined) continue
    if (block.deleted) {
      skipped.push({ path, reason: 'deleted' })
      continue
    }
    if (block.binary) {
      skipped.push({ path, reason: 'binary' })
      continue
    }
    if (block.rename) {
      skipped.push({ path, reason: 'rename' })
      continue
    }
    if (block.unparsed) {
      skipped.push({ path, reason: 'unparsed' })
      continue
    }
    if (block.hunks.length === 0) {
      skipped.push({ path, reason: 'hunkless' })
      continue
    }
    let spans = byPath.get(path)
    if (spans === undefined) {
      spans = []
      byPath.set(path, spans)
    }
    for (const hunk of block.hunks) {
      hunks.push(hunk)
      spans.push({ start: hunk.newLines === 0 ? Math.max(1, hunk.newStart) : hunk.newStart, end: hunk.newLines === 0 ? Math.max(1, hunk.newStart) : hunk.newStart + hunk.newLines - 1 })
    }
  }
  return { files: [...byPath].map(([path, spans]) => ({ path, spans })), hunks, skipped }
}

/**
 * Parse a `git diff -U0` text into new-side hunks and per-file spans.
 *
 * Only tracked diffs are handled here; untracked files are a separate git listing because they have
 * no diff. Deletion-only hunks have no new-side lines, so they are anchored at the new-side deletion
 * point (line `max(1, newStart)`) and callers must say that matching may hit an adjacent declaration.
 * @param text - raw unified diff output.
 * @returns files with spans, flattened hunks and files that could not be mapped precisely.
 */
export function parseUnifiedDiff(text: string): { files: GitReviewFile[]; hunks: GitReviewHunk[]; skipped: GitReviewSkip[] } {
  const blocks: DiffBlock[] = []
  let block: DiffBlock | undefined
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.startsWith('diff --git ')) {
      const paths = headerPaths(line)
      block = { ...paths, hunks: [], binary: false, rename: false, deleted: false, unparsed: false }
      blocks.push(block)
      continue
    }
    if (block === undefined) continue
    if (line.startsWith('--- ')) {
      const path = diffPath(line.slice(4))
      if (path !== undefined) block.oldPath = path
      continue
    }
    if (line.startsWith('+++ ')) {
      const path = diffPath(line.slice(4))
      if (path === undefined) block.deleted = true
      else block.newPath = path
      continue
    }
    if (line.startsWith('rename from ')) {
      block.rename = true
      block.oldPath = line.slice('rename from '.length)
      continue
    }
    if (line.startsWith('deleted file mode ')) {
      block.deleted = true
      continue
    }
    if (line.startsWith('rename to ')) {
      block.rename = true
      block.newPath = line.slice('rename to '.length)
      continue
    }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      block.binary = true
      continue
    }
    if (line.startsWith('@@ ')) {
      const match = HUNK_HEADER.exec(line)
      if (match === null) {
        block.unparsed = true
        continue
      }
      const path = block.newPath ?? block.oldPath
      if (path === undefined) {
        block.unparsed = true
        continue
      }
      const hunk = {
        path,
        oldStart: Number(match[1]),
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
      }
      block.hunks.push(hunk)
    }
  }
  return reviewBlocks(blocks)
}

/**
 * Read the current diff and untracked list for hunk-aware review, or undefined when git cannot answer.
 *
 * Runs `git diff --unified=0 --no-renames` (staged and unstaged against HEAD) and the untracked
 * listing. A clean diff with no untracked files is a valid empty result, not a failure.
 * @param port - the optional host subprocess service read from `ctx.get('subprocess')`.
 * @param root - the workspace/project root.
 * @param signal - aborts both git queries when the tool call is cancelled.
 * @returns parsed hunks, skipped reasons and untracked paths, or undefined when git cannot answer.
 */
export async function readGitReview(
  port: unknown,
  root: string,
  signal?: AbortSignal,
): Promise<GitReviewChange | undefined> {
  if (port === null || port === undefined || typeof (port as Partial<GitSpawnPort>).spawn !== 'function') {
    return undefined
  }
  const spawnPort = port as GitSpawnPort
  if (signal?.aborted === true) return undefined
  const diff = await runGitText(spawnPort, root, [
    'git', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff',
    '--unified=0', '--no-renames', '--relative', 'HEAD', '--',
  ], signal)
  if (diff === undefined) return undefined
  const untracked = await runGit(spawnPort, root, ['git', 'ls-files', '--others', '--exclude-standard', '-z'], signal)
  if (untracked === undefined) return undefined
  return { ...parseUnifiedDiff(diff), untracked }
}

/** One normalized workspace root as git discovery needs it. */
export interface WorkspaceGitRoot {
  readonly rootId: string
  readonly rootLabel: string
  readonly path: string
}

/** Per-root changed paths from git, or why this root could not answer. */
export interface WorkspaceGitChanged {
  readonly rootId: string
  readonly rootLabel: string
  readonly path: string
  readonly available: boolean
  readonly reason?: 'git_unavailable'
  /** Root-relative changed paths (tracked and untracked), sorted. */
  readonly files: readonly string[]
}

/** Per-root review diff from git, or why this root could not answer. */
export interface WorkspaceGitReview {
  readonly rootId: string
  readonly rootLabel: string
  readonly path: string
  readonly available: boolean
  readonly reason?: 'git_unavailable'
  readonly review?: GitReviewChange
}

/** Whether a candidate root path is strictly nested inside a parent root. */
function strictlyInside(child: string, parent: string): boolean {
  const prefix = parent.endsWith('/') ? parent : `${parent}/`
  return child.length > prefix.length && child.startsWith(prefix)
}

/** Root-relative directory prefixes that belong to a more specific nested root. */
function nestedPrefixesFor(root: WorkspaceGitRoot, roots: readonly WorkspaceGitRoot[]): string[] {
  const rootBase = root.path.endsWith('/') ? root.path : `${root.path}/`
  return roots
    .filter(other => other.rootId !== root.rootId && strictlyInside(other.path, root.path))
    .map(other => other.path.slice(rootBase.length))
    .sort((a, b) => b.length - a.length)
}

/** Whether a root-relative path or directory belongs to a more specific nested root. */
function inNestedPrefix(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`))
}

/** Normalize a git-reported path into the slash-separated root-relative form used by the graph. */
function gitRelativePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '')
}

/**
 * Collect uncommitted changed paths separately for each workspace root through the host's
 * subprocess port. Each root runs git with its own directory as cwd (so a subdirectory root gets
 * root-relative paths via --relative), and paths owned by a more specific nested root are removed
 * from the ancestor root's list. A root without git stays explicit instead of looking unchanged.
 */
export async function collectWorkspaceChanged(
  port: unknown,
  roots: readonly WorkspaceGitRoot[],
  signal?: AbortSignal,
): Promise<WorkspaceGitChanged[]> {
  const out: WorkspaceGitChanged[] = []
  for (const root of roots) {
    const prefixes = nestedPrefixesFor(root, roots)
    const files = await readGitChangedPaths(port, root.path, signal)
    if (files === undefined) {
      out.push({ rootId: root.rootId, rootLabel: root.rootLabel, path: root.path, available: false, reason: 'git_unavailable', files: [] })
      continue
    }
    const kept = [...new Set(files.map(gitRelativePath))]
      .filter(path => path.length > 0 && !inNestedPrefix(path, prefixes))
      .sort((a, b) => a.localeCompare(b, 'en'))
    out.push({ rootId: root.rootId, rootLabel: root.rootLabel, path: root.path, available: true, files: kept })
  }
  return out
}

/**
 * Collect zero-context review diffs separately for each workspace root through the host's
 * subprocess port, removing files, hunks, skipped and untracked entries owned by nested roots.
 */
export async function collectWorkspaceReview(
  port: unknown,
  roots: readonly WorkspaceGitRoot[],
  signal?: AbortSignal,
): Promise<WorkspaceGitReview[]> {
  const out: WorkspaceGitReview[] = []
  for (const root of roots) {
    const prefixes = nestedPrefixesFor(root, roots)
    const review = await readGitReview(port, root.path, signal)
    if (review === undefined) {
      out.push({ rootId: root.rootId, rootLabel: root.rootLabel, path: root.path, available: false, reason: 'git_unavailable' })
      continue
    }
    const normalize = (path: string): string => gitRelativePath(path)
    const files = review.files
      .map(file => ({ ...file, path: normalize(file.path) }))
      .filter(file => !inNestedPrefix(file.path, prefixes))
    const hunks = review.hunks
      .filter(hunk => !inNestedPrefix(normalize(hunk.path), prefixes))
      .map(hunk => ({ ...hunk, path: normalize(hunk.path) }))
    const skipped = review.skipped
      .filter(skip => !inNestedPrefix(normalize(skip.path), prefixes))
      .map(skip => ({ ...skip, path: normalize(skip.path) }))
    const untracked = review.untracked
      .map(normalize)
      .filter(path => path.length > 0 && !inNestedPrefix(path, prefixes))
      .sort((a, b) => a.localeCompare(b, 'en'))
    out.push({ rootId: root.rootId, rootLabel: root.rootLabel, path: root.path, available: true, review: { files, hunks, skipped, untracked } })
  }
  return out
}
