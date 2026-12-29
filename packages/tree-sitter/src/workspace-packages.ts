/**
 * Workspace package-name resolution for multi-root graphs (SPEC-2 §8.4).
 * Scans the listed roots' own package.json manifests (never node_modules) and resolves a bare
 * specifier only when its package and entry point identify exactly one indexed file.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/workspace-packages
 */
import { readdirSync, readFileSync } from 'node:fs'
import { SourceFileUniverse, physicalPathOf } from './workspace-files.ts'
import type { FileRef, UniverseRoot } from './workspace-files.ts'

/** Result of resolving a bare package specifier. */
export type WorkspacePackageResolution =
  | { readonly kind: 'resolved'; readonly file: FileRef }
  | { readonly kind: 'unresolved' }
  | { readonly kind: 'ambiguous' }

export interface WorkspacePackageEntry {
  readonly name: string
  readonly directory: string
  readonly rootId: string
}

export interface WorkspacePackageScanInput {
  readonly roots: readonly UniverseRoot[]
  readonly universe: SourceFileUniverse
  /** Directory names never descended into, in addition to node_modules and VCS dirs. */
  readonly exclude?: readonly string[]
}

const ALWAYS_SKIPPED = new Set(['node_modules', '.git', '.hg', '.svn'])
const ENTRY_SUFFIXES = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx']
const CONDITION_PRIORITY = ['types', 'import', 'default', 'require'] as const

interface Manifest {
  readonly name?: unknown
  readonly exports?: unknown
  readonly types?: unknown
  readonly typings?: unknown
  readonly module?: unknown
  readonly main?: unknown
}

function readManifest(directory: string): Manifest | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(physicalPathOf(directory, 'package.json'), 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as Manifest : undefined
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function probeTarget(packageDir: string, target: string, universe: SourceFileUniverse): FileRef | undefined {
  if (!target.startsWith('./') || target.includes('*')) return undefined
  const rel = target.slice(2)
  if (rel.length === 0) return undefined
  const base = physicalPathOf(packageDir, rel)
  for (const candidate of [base, ...ENTRY_SUFFIXES.map(suffix => base + suffix)]) {
    const ref = universe.fromPhysical(candidate)
    if (ref !== undefined) return ref
  }
  return undefined
}

/** Collect candidate target strings from a condition object (known conditions only). */
function conditionTargets(value: Record<string, unknown>): string[] | undefined {
  const keys = Object.keys(value)
  if (keys.length === 0) return undefined
  for (const key of keys) {
    if (!(CONDITION_PRIORITY as readonly string[]).includes(key)) return undefined
  }
  const targets: string[] = []
  for (const condition of CONDITION_PRIORITY) {
    if (!(condition in value)) continue
    const target = value[condition]
    if (typeof target !== 'string') return undefined
    targets.push(target)
  }
  return targets.length === 0 ? undefined : targets
}

/** Collect candidate target strings for `exports` at package subpath `.` or `./x`. */
function exportTargets(exportsField: unknown, subpath: string): string[] | undefined {
  if (typeof exportsField === 'string') return subpath === '.' ? [exportsField] : undefined
  if (!isRecord(exportsField)) return undefined
  const keys = Object.keys(exportsField)
  if (keys.length === 0) return undefined
  const isSubpathMap = keys.some(key => key.startsWith('.'))
  if (!isSubpathMap) return subpath === '.' ? conditionTargets(exportsField) : undefined
  if (!keys.every(key => key.startsWith('.'))) return undefined
  let value: unknown
  let capture: string | undefined
  if (subpath in exportsField) {
    value = exportsField[subpath]
  } else {
    let matched: { readonly target: unknown; readonly capture: string } | undefined
    for (const key of keys) {
      const star = key.indexOf('*')
      if (star === -1 || key.indexOf('*', star + 1) !== -1) continue
      const prefix = key.slice(0, star)
      const suffix = key.slice(star + 1)
      if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
      if (subpath.length < prefix.length + suffix.length) continue
      if (matched !== undefined) return undefined
      matched = { target: exportsField[key], capture: subpath.slice(prefix.length, subpath.length - suffix.length) }
    }
    if (matched === undefined) return undefined
    value = matched.target
    capture = matched.capture
  }
  let raw: string[] | undefined
  if (typeof value === 'string') raw = [value]
  else if (isRecord(value)) raw = conditionTargets(value)
  if (raw === undefined) return undefined
  return raw.map(target => capture === undefined ? target : target.replaceAll('*', capture))
}

/** Index of package manifests found inside the listed roots. */
export class WorkspacePackageIndex {
  private readonly entriesByName: Map<string, WorkspacePackageEntry[]>
  private readonly universe: SourceFileUniverse

  private constructor(entries: readonly WorkspacePackageEntry[], universe: SourceFileUniverse) {
    this.universe = universe
    const byName = new Map<string, WorkspacePackageEntry[]>()
    for (const entry of entries) {
      const list = byName.get(entry.name)
      if (list === undefined) byName.set(entry.name, [entry])
      else list.push(entry)
    }
    this.entriesByName = byName
  }

  /** An empty package index; useful for single-root resolution or tests without manifests. */
  static empty(universe: SourceFileUniverse): WorkspacePackageIndex {
    return new WorkspacePackageIndex([], universe)
  }

  /** Construct from exact manifest entries (mainly for focused tests). */
  static fromEntries(entries: readonly WorkspacePackageEntry[], universe: SourceFileUniverse): WorkspacePackageIndex {
    return new WorkspacePackageIndex(entries, universe)
  }

  /** Scan every listed root for package.json files, skipping dependencies and excluded dirs. */
  static scan(input: WorkspacePackageScanInput): WorkspacePackageIndex {
    const exclude = new Set([...ALWAYS_SKIPPED, ...(input.exclude ?? [])])
    const entries: WorkspacePackageEntry[] = []
    const seenDirs = new Set<string>()
    const visit = (rootId: string, directory: string): void => {
      if (seenDirs.has(directory)) return
      seenDirs.add(directory)
      const manifest = readManifest(directory)
      if (manifest !== undefined && typeof manifest.name === 'string' && manifest.name.length > 0) {
        entries.push({ name: manifest.name, directory, rootId })
      }
      let children: readonly { readonly name: string; isDirectory(): boolean }[]
      try {
        children = readdirSync(directory, { withFileTypes: true })
      } catch {
        return
      }
      for (const child of children) {
        if (!child.isDirectory() || exclude.has(child.name)) continue
        visit(rootId, physicalPathOf(directory, child.name))
      }
    }
    for (const root of input.roots) visit(root.rootId, physicalPathOf(root.path, '.'))
    return new WorkspacePackageIndex(entries, input.universe)
  }

  /** Resolve a bare package specifier from an importer in the same file universe. */
  resolve(specifier: string, _importer: FileRef): WorkspacePackageResolution {
    const names = [...this.entriesByName.keys()]
      .filter(name => specifier === name || specifier.startsWith(name + '/'))
      .sort((a, b) => b.length - a.length)
    const name = names[0]
    if (name === undefined) return { kind: 'unresolved' }
    const packages = this.entriesByName.get(name) ?? []
    if (packages.length > 1) return { kind: 'ambiguous' }
    const entry = packages[0]
    if (entry === undefined) return { kind: 'unresolved' }
    const remainder = specifier.slice(name.length)
    const subpath = remainder === '' ? '.' : `.${remainder}`
    const manifest = readManifest(entry.directory)
    if (manifest === undefined) return { kind: 'unresolved' }
    let candidates: (readonly string[])[]
    if (manifest.exports !== undefined) {
      const targets = exportTargets(manifest.exports, subpath)
      if (targets === undefined) return { kind: 'unresolved' }
      candidates = [targets]
    } else {
      if (subpath !== '.') return { kind: 'unresolved' }
      candidates = []
      for (const field of ['types', 'typings', 'module', 'main'] as const) {
        const value = manifest[field]
        if (typeof value === 'string' && value.length > 0) candidates.push([value])
      }
      if (candidates.length === 0) candidates.push(['./index'])
    }
    for (const group of candidates) {
      const matched: FileRef[] = []
      for (const target of group) {
        const ref = probeTarget(entry.directory, target, this.universe)
        if (ref !== undefined && !matched.some(existing => existing.physicalPath === ref.physicalPath)) matched.push(ref)
      }
      if (matched.length === 1) return { kind: 'resolved', file: matched[0]! }
      if (matched.length > 1) return { kind: 'ambiguous' }
    }
    return { kind: 'unresolved' }
  }
}