/**
 * Bounded Spring YAML configuration discovery: start files plus statically declared local
 * import/location targets. This module only reads text; it never builds a graph or returns YAML values.
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { loadGitignore, matchesGitignore } from './gitignore.ts'
import type { GitignoreRule } from './gitignore.ts'
import { isExcluded } from './walk.ts'
import { DEFAULT_EXCLUDE } from './walk-defaults.ts'
import { isMinifiedName, looksMinified, measureText } from './minified.ts'
import {
  DEFAULT_SPRING_CONFIG_LIMITS,
  createSpringConfigLimitState,
} from './spring-config-model.ts'
import type {
  SpringConfigDeclarationKey,
  SpringConfigDefinitionFact,
  SpringConfigDiscovery,
  SpringConfigGapFact,
  SpringConfigLimits,
  SpringConfigSourceFact,
  SpringConfigSourceKind,
  SpringConfigSourceOriginFact,
} from './spring-config-model.ts'
import { parseSpringYaml } from './spring-config-yaml.ts'

export interface SpringConfigDiscoveryOptions {
  exclude?: readonly string[]
  respectGitignore?: boolean
  skipMinified?: boolean
  maxFileBytes?: number
  limits?: Partial<SpringConfigLimits>
  signal?: AbortSignal | undefined
  /** Root-relative paths owned by another (nested) workspace root; never discovered here. */
  skipPath?: (relativePath: string) => boolean
}

const START_FILE = /^(?:application|bootstrap)[^/]*\.(?:yml|yaml)$/
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024
const DECLARATION_ORIGINS: Readonly<Record<SpringConfigDeclarationKey, SpringConfigSourceKind>> = {
  'spring.config.import': 'import',
  'spring.config.location': 'location',
  'spring.config.additional-location': 'additional-location',
}

interface PendingSource {
  readonly key: string
  readonly absolute: string
  readonly origins: SpringConfigSourceOriginFact[]
  readonly depth: number
  readonly isStart: boolean
  readonly declarationPosition?: { filePath: string; line: number; column: number }
  read: boolean
}

interface Entry {
  readonly target: string
  readonly optional: boolean
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isYamlName(path: string): boolean {
  return path.endsWith('.yml') || path.endsWith('.yaml')
}

function toPosix(value: string): string {
  return value.split(sep).join('/').split('\\').join('/')
}

function relativeInside(root: string, target: string): string | null {
  const rel = relative(root, target)
  if (rel === '') return ''
  if (rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) return null
  return toPosix(rel)
}

function splitTopLevel(value: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth--
    else if (ch === ',' && depth === 0) {
      parts.push(value.slice(start, i))
      start = i + 1
    }
  }
  parts.push(value.slice(start))
  return parts
}

function parseEntry(raw: string, fromSequence: boolean): Entry | null | 'unsupported' {
  const entry = raw.trim()
  if (entry === '') return null
  let rest = entry
  let optional = false
  if (rest.startsWith('optional:')) {
    optional = true
    rest = rest.slice('optional:'.length)
    if (rest.startsWith('optional:')) return 'unsupported'
  }
  if (!rest.startsWith('file:')) return 'unsupported'
  const target = rest.slice('file:'.length)
  if (target.trim() === '') return 'unsupported'
  if (fromSequence && target.includes(',')) return 'unsupported'
  if (/[*?;()[\]]/.test(target) || target.includes('${') || target.includes('#{')) return 'unsupported'
  return { target, optional }
}

/**
 * Discover the configuration sources and bounded key facts for one workspace.
 * @param projectRoot workspace root.
 * @param options walk-compatible exclusions and limits; used for tests and internal tuning only.
 * @returns sources, YAML definition facts and gaps; no values or source text.
 */
export async function discoverSpringConfig(
  projectRoot: string,
  options: SpringConfigDiscoveryOptions = {},
): Promise<SpringConfigDiscovery> {
  const signal = options.signal
  signal?.throwIfAborted()
  const requestedRoot = resolve(projectRoot)
  const root = await realpath(requestedRoot)
  const excluded = new Set(options.exclude ?? DEFAULT_EXCLUDE)
  const rules: GitignoreRule[] = options.respectGitignore === false ? [] : await loadGitignore(root)
  const skipMinified = options.skipMinified ?? true
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const skipPath = options.skipPath
  const limits = { ...DEFAULT_SPRING_CONFIG_LIMITS, ...options.limits }
  const state = createSpringConfigLimitState(limits)

  const pending = new Map<string, PendingSource>()
  const queue: PendingSource[] = []
  const finished: Array<{ source: SpringConfigSourceFact; sequence: number }> = []
  const definitions: SpringConfigDefinitionFact[] = []
  const gaps: SpringConfigGapFact[] = []
  const gapKeys = new Set<string>()
  let sequence = 0
  let totalBytes = 0
  let budgetStopped = false
  let sourcesLimitRecorded = false

  const addGap = (gap: SpringConfigGapFact): void => {
    const key = gap.kind + '|' + (gap.filePath ?? '') + '|' + (gap.line ?? '') + '|' + (gap.column ?? '')
    if (gapKeys.has(key)) return
    gapKeys.add(key)
    gaps.push(gap)
  }

  const addOrigin = (source: PendingSource, origin: SpringConfigSourceOriginFact): void => {
    const already = source.origins.some(existing =>
      existing.kind === origin.kind
      && existing.declaredBy?.filePath === origin.declaredBy?.filePath
      && existing.declaredBy?.line === origin.declaredBy?.line
      && existing.declaredBy?.column === origin.declaredBy?.column)
    if (!already) source.origins.push(origin)
  }

  interface ResolvedTarget {
    readonly key: string
    readonly absolute: string
    readonly stats: Awaited<ReturnType<typeof stat>>
  }

  type TargetResult =
    | { readonly ok: true; readonly target: ResolvedTarget }
    | { readonly ok: false; readonly kind: 'config_import_outside_workspace' | 'config_import_missing' | 'config_import_unsupported' | 'config_import_excluded' }

  const resolveTarget = async (targetText: string): Promise<TargetResult> => {
    const lexical = isAbsolute(targetText) ? resolve(targetText) : resolve(root, targetText)
    // Callers may spell the workspace through an alias (macOS /var -> /private/var, a Windows
    // junction or an 8.3 name). Accept either spelling lexically before resolving any symlink;
    // realpath below still rejects links that leave the canonical workspace.
    const lexicallyInside = relativeInside(root, lexical) !== null
      || relativeInside(requestedRoot, lexical) !== null
    if (!lexicallyInside) return { ok: false, kind: 'config_import_outside_workspace' }
    if (!isYamlName(lexical)) return { ok: false, kind: 'config_import_unsupported' }
    let real: string
    try {
      real = await realpath(lexical)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: false, kind: 'config_import_missing' }
      }
      return { ok: false, kind: 'config_import_excluded' }
    }
    const rel = relativeInside(root, real)
    if (rel === null || rel === '') return { ok: false, kind: 'config_import_outside_workspace' }
    if (skipPath?.(rel) === true) return { ok: false, kind: 'config_import_excluded' }
    if (!isYamlName(real)) return { ok: false, kind: 'config_import_unsupported' }
    const segments = rel.split('/')
    for (let i = 0; i < segments.length; i++) {
      const part = segments[i]!
      const isDir = i < segments.length - 1
      if (excluded.has(part) || matchesGitignore(rules, segments.slice(0, i + 1).join('/'), isDir)) {
        return { ok: false, kind: 'config_import_excluded' }
      }
    }
    let stats
    try { stats = await stat(real) } catch { return { ok: false, kind: 'config_import_excluded' } }
    if (stats.size > maxFileBytes) return { ok: false, kind: 'config_import_excluded' }
    if (!stats.isFile()) return { ok: false, kind: 'config_import_excluded' }
    if (skipMinified && isMinifiedName(rel)) return { ok: false, kind: 'config_import_excluded' }
    return { ok: true, target: { key: rel, absolute: real, stats } }
  }

  interface DeclarationPosition { filePath: string; line: number; column: number }

  const enqueue = async (
    target: ResolvedTarget,
    origin: SpringConfigSourceOriginFact,
    depth: number,
    declaration?: DeclarationPosition,
  ): Promise<void> => {
    const existing = pending.get(target.key)
    if (existing !== undefined) {
      addOrigin(existing, origin)
      return
    }
    if (pending.size >= limits.maxSources) {
      if (!sourcesLimitRecorded) {
        sourcesLimitRecorded = true
        addGap({
          kind: 'config_limit_exceeded',
          ...(declaration !== undefined
            ? { filePath: declaration.filePath, line: declaration.line, column: declaration.column }
            : { filePath: target.key }),
          detail: 'Spring configuration source limit exceeded',
        })
      }
      return
    }
    if (depth > limits.maxImportDepth) {
      if (declaration !== undefined) {
        addGap({
          kind: 'config_limit_exceeded',
          filePath: declaration.filePath,
          line: declaration.line,
          column: declaration.column,
          detail: 'Spring configuration import depth limit exceeded',
        })
      }
      return
    }
    const source: PendingSource = {
      key: target.key,
      absolute: target.absolute,
      origins: [],
      depth,
      isStart: origin.kind === 'start',
      ...(declaration !== undefined ? { declarationPosition: declaration } : {}),
      read: false,
    }
    addOrigin(source, origin)
    pending.set(target.key, source)
    queue.push(source)
  }

  // Collect starting files deterministically, validating each before it can enter the queue.
  const startCandidates: Array<{ observedRel: string; absolute: string }> = []
  const scanStarts = async (relativeDir: string): Promise<void> => {
    signal?.throwIfAborted()
    let entries
    try { entries = await readdir(join(root, relativeDir), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      signal?.throwIfAborted()
      const observedRel = relativeDir === '' ? entry.name : relativeDir + '/' + entry.name
      if (skipPath?.(observedRel) === true) continue
      if (isExcluded(entry.name, observedRel, entry.isDirectory(), excluded, rules)) continue
      if (entry.isDirectory()) {
        await scanStarts(observedRel)
        continue
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      if (!START_FILE.test(entry.name)) continue
      startCandidates.push({ observedRel, absolute: join(root, ...observedRel.split('/')) })
    }
  }
  await scanStarts('')
  startCandidates.sort((a, b) => compareText(a.observedRel, b.observedRel))

  for (const candidate of startCandidates) {
    signal?.throwIfAborted()
    const skip = (detail: string): void => {
      addGap({ kind: 'config_start_file_skipped', filePath: candidate.observedRel, detail })
    }
    let real: string
    try { real = await realpath(candidate.absolute) } catch { skip('Start file is unreadable'); continue }
    const rel = relativeInside(root, real)
    if (rel === null || rel === '') { skip('Start file resolves outside the workspace'); continue }
    if (!isYamlName(real)) { skip('Start file is not a YAML file'); continue }
    if (skipMinified && isMinifiedName(candidate.observedRel)) { skip('Start file is minified'); continue }
    let stats
    try { stats = await stat(real) } catch { skip('Start file is unreadable'); continue }
    if (!stats.isFile()) { skip('Start file is not a regular file'); continue }
    if (stats.size > maxFileBytes) { skip('Start file exceeds the file size limit'); continue }
    const existing = pending.get(rel)
    if (existing !== undefined) {
      addOrigin(existing, { kind: 'start' })
      continue
    }
    if (pending.size >= limits.maxSources) {
      if (!sourcesLimitRecorded) {
        sourcesLimitRecorded = true
        addGap({
          kind: 'config_limit_exceeded',
          filePath: candidate.observedRel,
          detail: 'Spring configuration source limit exceeded',
        })
      }
      continue
    }
    const source: PendingSource = {
      key: rel,
      absolute: real,
      origins: [{ kind: 'start' }],
      depth: 1,
      isStart: true,
      read: false,
    }
    pending.set(rel, source)
    queue.push(source)
  }

  // Process sources in FIFO order; every source is read at most once.
  while (queue.length > 0 && !budgetStopped && !state.stopped) {
    signal?.throwIfAborted()
    const source = queue.shift()!
    if (source.read) continue
    source.read = true
    await processSource(source)
  }

  async function processSource(source: PendingSource): Promise<void> {
    signal?.throwIfAborted()
    const declarationPosition = source.declarationPosition
    const failSite = declarationPosition !== undefined
      ? { filePath: declarationPosition.filePath, line: declarationPosition.line, column: declarationPosition.column }
      : { filePath: source.key }
    const skipGap = (detail: string): void => {
      if (state.stopped) return
      if (source.isStart) addGap({ kind: 'config_start_file_skipped', filePath: source.key, detail })
      else addGap({
        kind: 'config_import_excluded',
        ...failSite,
        detail,
      })
    }
    let text: string
    let size: number
    try {
      const current = await stat(source.absolute)
      if (!current.isFile()) { skipGap('Configuration source is not a regular file'); return }
      size = current.size
      if (size > maxFileBytes) { skipGap('Configuration source exceeds the file size limit'); return }
      if (totalBytes + size > limits.maxTotalBytes) {
        if (!state.blockedByBytes) {
          state.blockedByBytes = true
          addGap({
            kind: 'config_limit_exceeded',
            ...failSite,
            detail: 'Spring configuration total byte limit exceeded',
          })
        }
        budgetStopped = true
        return
      }
      text = await readFile(source.absolute, 'utf8')
    } catch {
      skipGap('Configuration source is unreadable')
      return
    }
    totalBytes += size
    if (skipMinified && isMinifiedName(source.key)) { skipGap('Configuration source is minified'); return }
    if (skipMinified && looksMinified(source.key, measureText(text))) { skipGap('Configuration source is minified'); return }

    const fileProfile = (() => {
      const base = source.key.slice(source.key.lastIndexOf('/') + 1)
      if (base.startsWith('application-')) {
        const profile = base.slice('application-'.length, base.lastIndexOf('.'))
        return profile === '' ? undefined : profile
      }
      if (base.startsWith('bootstrap-')) {
        const profile = base.slice('bootstrap-'.length, base.lastIndexOf('.'))
        return profile === '' ? undefined : profile
      }
      return undefined
    })()

    const beforeGapCount = gaps.length
    const parsed = parseSpringYaml(text, fileProfile, state)
    for (const gap of parsed.gaps) {
      addGap({
        kind: gap.kind,
        filePath: source.key,
        ...(gap.line !== undefined ? { line: gap.line } : {}),
        ...(gap.column !== undefined ? { column: gap.column } : {}),
        detail: gap.detail,
      })
    }
    for (const definition of parsed.definitions) {
      definitions.push({
        key: definition.key,
        filePath: source.key,
        line: definition.line,
        column: definition.column,
        document: definition.document,
        ...(definition.fileProfile !== undefined ? { fileProfile: definition.fileProfile } : {}),
        ...(definition.onProfile !== undefined ? { onProfile: definition.onProfile } : {}),
      })
    }

    if (parsed.status !== 'failed') {
      const declarations = [...parsed.declarations].sort((a, b) => a.line - b.line || a.column - b.column)
      for (const declaration of declarations) {
        if (state.stopped) break
        signal?.throwIfAborted()
        const originKind = DECLARATION_ORIGINS[declaration.key]
        const declaredBy = { filePath: source.key, line: declaration.line, column: declaration.column }
        if (declaration.value === undefined) {
          addGap({ kind: 'config_import_unsupported', ...declaredBy, detail: 'Unsupported configuration location value' })
          continue
        }
        const rawEntries = typeof declaration.value === 'string'
          ? splitTopLevel(declaration.value)
          : [...declaration.value]
        for (const raw of rawEntries) {
          if (state.stopped) break
          signal?.throwIfAborted()
          const parsedEntry = parseEntry(raw, typeof declaration.value !== 'string')
          if (parsedEntry === 'unsupported') {
            addGap({ kind: 'config_import_unsupported', ...declaredBy, detail: 'Unsupported configuration location syntax' })
            continue
          }
          if (parsedEntry === null) continue
          const resolved = await resolveTarget(parsedEntry.target)
          if (!resolved.ok) {
            if (resolved.kind === 'config_import_missing' && parsedEntry.optional) continue
            addGap({ kind: resolved.kind, ...declaredBy, detail: 'Configuration location could not be resolved' })
            continue
          }
          const origin: SpringConfigSourceOriginFact = { kind: originKind, declaredBy }
          await enqueue(resolved.target, origin, source.depth + 1, declaredBy)
        }
      }
    }

    const status: SpringConfigSourceFact['status'] = parsed.status === 'failed'
      ? 'failed'
      : parsed.status === 'partial' || gaps.length > beforeGapCount ? 'partial' : 'indexed'
    finished.push({
      source: { path: source.key, origins: source.origins, status },
      sequence: sequence++,
    })
  }

  signal?.throwIfAborted()
  finished.sort((a, b) => a.sequence - b.sequence)
  return {
    sources: finished.map(item => item.source),
    definitions,
    gaps,
  }
}
