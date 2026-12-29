/** Workspace root namespace helpers (SPEC-2): root-prefixed IDs, labels and deepest-root ownership. */
import { posix } from 'node:path'
import { normalizeRootPath } from '@jktantan/dsh-plugin-codegraph-service'

export interface WorkspaceRootRef { readonly rootId: string; readonly path: string; readonly label?: string }

/** Add the root prefix to a v4 base node ID. */
export function workspaceNodeId(rootId: string, baseId: string): string {
  return `${rootId}:${baseId}`
}

/** Labels in the given normalized root order: basename, with -2, -3 suffixes for collisions. */
export function rootLabelMap(roots: readonly WorkspaceRootRef[]): Map<string, string> {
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

/** Whether normalized `candidate` equals `root` or descends from it. */
export function rootContains(root: string, candidate: string): boolean {
  if (candidate === root) return true
  const prefix = root.endsWith('/') ? root : `${root}/`
  return candidate.startsWith(prefix)
}

/** Map each physical path to the ID of the deepest listed root that contains it (undefined outside every root). */
export function assignFileOwners(roots: readonly WorkspaceRootRef[], physicalPaths: readonly string[]): Map<string, string | undefined> {
  const normalized = roots.map(root => ({ rootId: root.rootId, path: normalizeRootPath(root.path) }))
  const result = new Map<string, string | undefined>()
  for (const raw of physicalPaths) {
    const physical = normalizeRootPath(raw)
    let owner: string | undefined
    let ownerLength = -1
    for (const root of normalized) {
      if (rootContains(root.path, physical) && root.path.length > ownerLength) {
        owner = root.rootId
        ownerLength = root.path.length
      }
    }
    result.set(raw, owner)
  }
  return result
}

/** Root-relative POSIX directory/file prefixes owned by a deeper listed root, in stable order. */
export function nestedRootPrefixes(rootPath: string, allRoots: readonly WorkspaceRootRef[]): string[] {
  const root = normalizeRootPath(rootPath)
  const prefixes: string[] = []
  for (const other of allRoots) {
    const child = normalizeRootPath(other.path)
    if (child === root || !rootContains(root, child)) continue
    const relative = root.endsWith('/') ? child.slice(root.length) : child.slice(root.length + 1)
    if (relative.length > 0) prefixes.push(relative)
  }
  return [...new Set(prefixes)].sort()
}

/** The POSIX relative path from a normalised parent root to a normalised child path. */
export function rootRelativePath(rootPath: string, physicalPath: string): string {
  const root = normalizeRootPath(rootPath)
  const physical = normalizeRootPath(physicalPath)
  return posix.relative(root, physical).replace(/^\//, '')
}

export {}