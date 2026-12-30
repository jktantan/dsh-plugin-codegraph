/**
 * Multi-root workspace identity and storage layout (SPEC-2). Pure computation only: callers supply
 * environment/platform, and v5 files always live below the DSH store directory, never a source root.
 * @module @jktantan/dsh-plugin-codegraph-service/workspace
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

export interface WorkspaceRootRef { readonly rootId: string; readonly path: string; readonly label: string }
/** The one graph target: a normalized, non-empty set of roots in the shared DSH store. */
export interface CodegraphScope {
  readonly roots: readonly string[]
  readonly graphId: string
  readonly storeDir: string
}

const WORKSPACE_DOMAIN = 'codegraph-workspace-v1'

/** Canonical identity key: absolute, separator-normalized, no trailing slash except a volume root; Windows case-folded. */
export function normalizeRootPath(input: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    let p = win32.resolve(input).replace(/\\/g, '/').toLowerCase()
    if (p.length > 3 && p.endsWith('/')) p = p.replace(/\/+$/, '')
    return p
  }
  let p = posix.resolve(input)
  if (p.length > 1 && p.endsWith('/')) p = p.replace(/\/+$/, '')
  return p
}

export function rootId(path: string, platform: NodeJS.Platform = process.platform): string {
  return 'r-' + createHash('sha256').update(normalizeRootPath(path, platform)).digest('hex').slice(0, 32)
}

export function workspaceGraphId(rootIds: readonly string[]): string {
  const sorted = [...new Set(rootIds)].sort()
  return 'g-' + createHash('sha256').update(WORKSPACE_DOMAIN + '\0' + sorted.join('\n')).digest('hex').slice(0, 32)
}

export function normalizeRoots(paths: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  return [...new Set(paths.map(p => normalizeRootPath(p, platform)))].sort()
}

/** Build the single graph scope for a normalized root set and store directory. */
export function scopeForRoots(paths: readonly string[], storeDir: string, platform: NodeJS.Platform = process.platform): CodegraphScope {
  const roots = normalizeRoots(paths, platform)
  if (roots.length === 0) {
    throw new Error('a code-graph scope requires at least one root')
  }
  return {
    roots,
    graphId: workspaceGraphId(roots.map(path => rootId(path, platform))),
    storeDir,
  }
}

/** Display labels: basename, suffixing -2, -3… in normalized root order when names collide. */
export function rootLabels(roots: readonly { rootId: string; path: string }[]): Map<string, string> {
  const used = new Map<string, number>()
  const labels = new Map<string, string>()
  for (const root of roots) {
    const base = root.path.split('/').filter(Boolean).pop() ?? root.path
    const n = (used.get(base) ?? 0) + 1
    used.set(base, n)
    labels.set(root.rootId, n === 1 ? base : `${base}-${n}`)
  }
  return labels
}

function resolveDshHome(
  env: Readonly<Record<string, string | undefined>>,
  options: { platform?: NodeJS.Platform; homeDir?: string },
): { readonly base: string; readonly join: typeof posix.join } {
  const platform = options.platform ?? process.platform
  const impl = platform === 'win32' ? win32 : posix
  const dshHome = env.DSH_HOME?.trim()
  const base = dshHome && dshHome.length > 0
    ? dshHome
    : impl.join(options.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir(), '.dsh')
  return { base, join: impl.join }
}

export function resolveWorkspaceStoreDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { platform?: NodeJS.Platform; homeDir?: string } = {},
): string {
  const root = resolveDshHome(env, options)
  return root.join(root.base, 'codegraph', 'workspaces')
}

/** Directory holding per-session tool activity files: `<DSH_HOME>/codegraph/activity`. */
export function resolveActivityStoreDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { platform?: NodeJS.Platform; homeDir?: string } = {},
): string {
  const root = resolveDshHome(env, options)
  return root.join(root.base, 'codegraph', 'activity')
}

/** Directory holding DSH session logs: `<DSH_HOME>/sessions` (existence witness for cleanup). */
export function resolveActivitySessionsDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { platform?: NodeJS.Platform; homeDir?: string } = {},
): string {
  const root = resolveDshHome(env, options)
  return root.join(root.base, 'sessions')
}

export interface WorkspaceGraphPaths {
  readonly directory: string
  readonly database: string
  readonly status: string
  readonly failure: string
  readonly watchState: string
  readonly cache: string
  readonly manifest: string
  readonly databaseRelative: string
  readonly statusRelative: string
  readonly failureRelative: string
  readonly watchStateRelative: string
  readonly cacheRelative: string
}

export function workspaceGraphPaths(storeDir: string, graphId: string): WorkspaceGraphPaths {
  const useWin32 = /^[A-Za-z]:[\\/]/.test(storeDir) || storeDir.startsWith('\\\\')
  const join = useWin32 ? win32.join : posix.join
  const directory = join(storeDir, graphId)
  return {
    directory,
    database: join(directory, 'codegraph.db'),
    status: join(directory, 'status.json'),
    failure: join(directory, 'last-error.json'),
    watchState: join(directory, 'watch-state.json'),
    cache: join(directory, 'cache', 'extractions.json'),
    manifest: join(directory, 'manifest.json'),
    databaseRelative: 'codegraph.db',
    statusRelative: 'status.json',
    failureRelative: 'last-error.json',
    watchStateRelative: 'watch-state.json',
    cacheRelative: 'cache/extractions.json',
  }
}

/** Unique a label or rootId back to a rootId; returns undefined for unknown and null for ambiguous label. */
export function resolveRootSelector(roots: readonly { rootId: string; label: string }[], selector: string): string | undefined | null {
  const byId = roots.find(r => r.rootId === selector)
  if (byId) return byId.rootId
  const byLabel = roots.filter(r => r.label === selector)
  if (byLabel.length === 1) return byLabel[0]!.rootId
  if (byLabel.length > 1) return null
  return undefined
}
