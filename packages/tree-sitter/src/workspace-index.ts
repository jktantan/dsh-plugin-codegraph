/**
 * Multi-root workspace indexer (SPEC-2): walks every available listed root, namespaces each
 * root's files/nodes, and installs one schema-v5 graph under the workspace store.
 */
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import {
  CodegraphError,
  readManifest, workspaceGraphPaths, writeManifestAtomic, WORKSPACE_MANIFEST_FORMAT,
} from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphFileIssue, CodegraphIndexReport, IndexEngineUsage, IndexFailureFile, IndexStatusFile, WorkspaceRootCoverage } from '@jktantan/dsh-plugin-codegraph-service'
import { readParseCacheAt, writeParseCacheAt } from './cache.ts'
import type { CachedFile, ParseCacheFileSystem } from './cache.ts'
import { extractMyBatisData } from './mybatis.ts'
import type { MyBatisSource } from './mybatis.ts'
import { resolveWorkspaceEdges } from './resolve.ts'
import type { GraphNode, WorkspaceResolverFile } from './resolve.ts'
import { writeJsonAtomically } from './graph-io.ts'
import { writeWorkspaceGraph } from './schema-v5.ts'
import type { WorkspaceDataGapRow, WorkspaceFileRow, WorkspaceNodeRow, WorkspaceRootRecord, WorkspaceWriteInput, WorkspaceUnresolvedRow, WorkspaceFileIssueRow, WorkspaceMinifiedFile, WorkspaceSpringConfigFacts } from './schema-v5.ts'
import { DEFAULT_JPA_NAMING, DEFAULT_SQL_CONFIG, resolveSqlSource } from './sql-config.ts'
import type { JpaNaming, SqlDatabaseConfig } from './sql-config.ts'
import { discoverSpringConfig } from './spring-config-discovery.ts'
import { extractSpringConfig } from './spring-config.ts'
import { loadAbsolutePathAliases } from './tsconfig-paths.ts'
import type { AbsolutePathAlias } from './tsconfig-paths.ts'
import { walkAndExtract } from './walk.ts'
import type { WalkBudget, WalkConfig } from './walk.ts'
import { nestedRootPrefixes, workspaceNodeId } from './workspace-ids.ts'

// Derived from the public status contract so this package only imports symbols the service exports.
type IndexEngineDiagnostics = NonNullable<IndexStatusFile['engineDiagnostics']>
type IndexLastBuild = NonNullable<IndexStatusFile['lastBuild']>
type IndexStatusFileIssues = NonNullable<IndexStatusFile['fileIssues']>
const INDEX_ENGINE_FALLBACK_REASONS = ['disabled', 'unavailable', 'callFailed', 'invalidResponse', 'declined', 'unsupportedLanguage'] as const
const INDEX_STATUS_FILE_ISSUES_LIMIT = 20
const INDEX_STATUS_FILE_ISSUE_PATH_CHARS = 200
const INDEX_STATUS_FILE_ISSUE_REASON_CHARS = 64

export interface WorkspaceIndexRoot { readonly rootId: string; readonly path: string; readonly label: string; readonly position: number }
export type RootAvailability = 'available' | 'missing' | 'unreadable'
export type RootProbe = (rootPath: string) => Promise<RootAvailability>

export interface WorkspaceIndexInput {
  readonly graphId: string
  readonly storeDir: string
  readonly roots: readonly WorkspaceIndexRoot[]
  readonly config: WalkConfig
  readonly fs: ParseCacheFileSystem
  readonly signal?: AbortSignal
  readonly indexedAt?: number
  readonly probeRoot?: RootProbe
  /** SQL source routing rules shared by the combined multi-root data extraction. */
  readonly sqlConfig?: SqlDatabaseConfig
  /** Default naming for JPA entities and fields without explicit annotation names. */
  readonly jpaNaming?: JpaNaming
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Default root probe: a directory must stat as a directory and be readable. */
export const probeWorkspaceRoot: RootProbe = async (rootPath) => {
  try {
    const info = await stat(rootPath)
    if (!info.isDirectory()) return 'missing'
    await readdir(rootPath)
    return 'available'
  } catch (error) {
    const code = errorCode(error)
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable'
  }
}

function mergeEngine(requested: 'auto' | 'js' | 'rust', engines: readonly IndexEngineUsage[]): IndexEngineUsage {
  const fallback = { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 }
  let nativeFiles = 0
  for (const engine of engines) {
    nativeFiles += engine.nativeFiles
    fallback.disabled += engine.fallback.disabled
    fallback.unavailable += engine.fallback.unavailable
    fallback.callFailed += engine.fallback.callFailed
    fallback.invalidResponse += engine.fallback.invalidResponse
    fallback.declined += engine.fallback.declined
    fallback.unsupportedLanguage += engine.fallback.unsupportedLanguage
  }
  const fallbackTotal = fallback.disabled + fallback.unavailable + fallback.callFailed + fallback.invalidResponse + fallback.declined + fallback.unsupportedLanguage
  const actual: IndexEngineUsage['actual'] = nativeFiles === 0
    ? fallbackTotal === 0 ? 'none' : 'js'
    : fallbackTotal === 0 ? 'rust' : 'mixed'
  return { requested, actual, nativeFiles, fallback }
}

function roundMs(value: number): number {
  return Math.max(0, Math.round(value))
}

function clipIssueText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${Array.from(value).slice(0, maxChars - 1).join('')}…`
}

/** Derive the bounded diagnostic block from the real usage counts of this run's walks. */
function describeEngine(engine: IndexEngineUsage): IndexEngineDiagnostics {
  const fallbackReasons = INDEX_ENGINE_FALLBACK_REASONS
    .map(reason => ({ reason, count: engine.fallback[reason] }))
    .filter(entry => entry.count > 0)
  return {
    nativeFiles: engine.nativeFiles,
    declinedFiles: engine.fallback.declined,
    fallbackFiles: fallbackReasons.reduce((total, entry) => total + entry.count, 0),
    fallbackReasons,
  }
}

/** Keep a bounded, snippet-free sample ordered like the graph's issue rows; total stays exact. */
function summarizeFileIssues(issues: readonly WorkspaceFileIssueRow[]): IndexStatusFileIssues {
  const items = issues.slice(0, INDEX_STATUS_FILE_ISSUES_LIMIT).map(issue => ({
    rootId: clipIssueText(issue.rootId, 64),
    path: clipIssueText(issue.path, INDEX_STATUS_FILE_ISSUE_PATH_CHARS),
    reason: clipIssueText(issue.reason, INDEX_STATUS_FILE_ISSUE_REASON_CHARS),
    skipped: !issue.indexed,
  }))
  return { items, total: issues.length, truncated: issues.length > items.length }
}

/** Record a workspace graph failure beside the v5 graph, never inside a source root. */
export async function writeWorkspaceFailure(storeDir: string, graphId: string, source: IndexFailureFile['source'], reason: unknown): Promise<void> {
  const paths = workspaceGraphPaths(storeDir, graphId)
  const failure: IndexFailureFile = {
    failedAt: Date.now(),
    message: reason instanceof Error ? reason.message : String(reason),
    source,
  }
  try {
    await mkdir(paths.directory, { recursive: true })
    await writeJsonAtomically(paths.failure, failure)
  } catch { /* a failure record is best-effort when the store itself is unwritable */ }
}

interface RootWalk {
  readonly root: WorkspaceIndexRoot
  readonly walked: Awaited<ReturnType<typeof walkAndExtract>>
}

const INTERNAL_PREFIX = '@@'
function internalPath(rootId: string, relativePath: string): string { return `${INTERNAL_PREFIX}${rootId}/${relativePath}` }
function decodeInternalPath(path: string): { readonly rootId: string; readonly relativePath: string } | undefined {
  if (!path.startsWith(INTERNAL_PREFIX)) return undefined
  const slash = path.indexOf('/', INTERNAL_PREFIX.length)
  if (slash < 0) return undefined
  return { rootId: path.slice(INTERNAL_PREFIX.length, slash), relativePath: path.slice(slash + 1) }
}
function rootIdOfNodeId(id: string): string | undefined {
  const colon = id.indexOf(':')
  return colon > 0 && id.startsWith('r-') ? id.slice(0, colon) : undefined
}

/** Walk and index a workspace root set into its schema-v5 graph. Throws before writing when unavailable roots leave nothing, or when the shared maxFiles bound is exceeded. */
export async function indexWorkspace(input: WorkspaceIndexInput): Promise<CodegraphIndexReport> {
  const buildStartedAt = performance.now()
  input.signal?.throwIfAborted()
  const paths = workspaceGraphPaths(input.storeDir, input.graphId)
  const probe = input.probeRoot ?? probeWorkspaceRoot
  const budget: WalkBudget = { limit: input.config.maxFiles, used: 0, overflow: 0 }
  const cached = input.config.reuseParsedCache ? await readParseCacheAt(input.fs, paths.cache) : new Map<string, CachedFile>()
  // The cache document is graph-wide; bucket it by root once instead of rescanning every entry per root.
  const cachedByRoot = new Map<string, Map<string, CachedFile>>()
  for (const [key, entry] of cached) {
    const separator = key.indexOf('\u0000')
    if (separator < 0) continue
    const rootId = key.slice(0, separator)
    let bucket = cachedByRoot.get(rootId)
    if (bucket === undefined) {
      bucket = new Map<string, CachedFile>()
      cachedByRoot.set(rootId, bucket)
    }
    bucket.set(key.slice(separator + 1), entry)
  }
  const walks: RootWalk[] = []
  const availability = new Map<string, { available: boolean; unavailableReason?: 'missing' | 'unreadable' }>()
  for (const root of input.roots) {
    input.signal?.throwIfAborted()
    const availabilityResult = await probe(root.path)
    if (availabilityResult !== 'available') {
      availability.set(root.rootId, { available: false, unavailableReason: availabilityResult })
      continue
    }
    const prefixes = nestedRootPrefixes(root.path, input.roots)
    const skipPath = (relativePath: string): boolean => prefixes.some(prefix => relativePath === prefix || relativePath.startsWith(`${prefix}/`))
    const rootCache = cachedByRoot.get(root.rootId) ?? new Map<string, CachedFile>()
    try {
      const walked = await walkAndExtract(root.path, input.config, input.fs, input.signal, { skipPath, budget, cache: rootCache })
      walks.push({ root, walked })
      availability.set(root.rootId, { available: true })
      if (budget.overflow > 0) break
    } catch (error) {
      if (input.signal?.aborted === true) throw error
      const reason = errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR' ? 'missing' : 'unreadable'
      availability.set(root.rootId, { available: false, unavailableReason: reason })
    }
  }
  input.signal?.throwIfAborted()
  if (budget.overflow > 0) {
    throw new CodegraphError(`workspace candidate files exceed maxFiles limit (${input.config.maxFiles})`, 'CODEGRAPH_WORKSPACE_TOO_LARGE')
  }
  const indexedAt = input.indexedAt ?? Date.now()
  const files: WorkspaceFileRow[] = []
  const nodes: WorkspaceNodeRow[] = []
  const edges: WorkspaceWriteInput['edges'][number][] = []
  const unresolved: WorkspaceUnresolvedRow[] = []
  const issues: WorkspaceFileIssueRow[] = []
  const filesMinified: WorkspaceMinifiedFile[] = []
  const engines: IndexEngineUsage[] = []
  let filesSkipped = 0
  let filesMinifiedCount = 0
  let filesReused = 0
  const indexedByRoot = new Map<string, number>()
  const resolverFiles: WorkspaceResolverFile[] = []
  const aliasesByRoot = new Map<string, readonly AbsolutePathAlias[]>()
  for (const { root, walked } of walks) {
    for (const file of walked.files) {
      resolverFiles.push({ ...file, rootId: root.rootId })
      files.push({ rootId: root.rootId, path: file.path, contentHash: file.contentHash, language: file.language, size: file.size, modifiedAt: file.modifiedAt })
    }
    aliasesByRoot.set(root.rootId, loadAbsolutePathAliases(root.path))
    for (const issue of walked.issues as readonly CodegraphFileIssue[]) {
      issues.push({ ...issue, rootId: root.rootId })
      if (issue.reason === 'minified') filesMinified.push({ rootId: root.rootId, path: issue.path })
    }
    filesSkipped += walked.filesSkipped
    filesMinifiedCount += walked.filesMinified
    filesReused += walked.filesReused
    indexedByRoot.set(root.rootId, walked.files.length)
    engines.push(walked.engine)
  }
  input.signal?.throwIfAborted()
  const resolveStartedAt = performance.now()
  const graph = resolveWorkspaceEdges(resolverFiles, indexedAt, {
    roots: input.roots.map(root => ({ rootId: root.rootId, path: root.path })),
    pathAliases: aliasesByRoot,
    exclude: input.config.exclude,
    ...input.signal === undefined ? {} : { signal: input.signal },
  })
  input.signal?.throwIfAborted()
  for (const node of graph.nodes) {
    const rootId = rootIdOfNodeId(node.id)
    if (rootId === undefined) continue
    nodes.push({ ...node, rootId })
  }
  for (const edge of graph.edges) edges.push(edge)
  for (const ref of graph.unresolved) {
    const rootId = rootIdOfNodeId(ref.source)
    if (rootId !== undefined) unresolved.push({ ...ref, rootId })
  }
  const nodeIds = new Set(nodes.map(node => node.id))
  const myBatisSources: MyBatisSource[] = []
  for (const { root, walked } of walks) {
    for (const source of walked.auxiliarySources) {
      myBatisSources.push({ ...source, path: internalPath(root.rootId, source.path) })
    }
  }
  const dataGaps: WorkspaceDataGapRow[] = []
  if (myBatisSources.length > 0) {
    input.signal?.throwIfAborted()
    const sqlConfig = input.sqlConfig ?? DEFAULT_SQL_CONFIG
    const jpaNaming = input.jpaNaming ?? DEFAULT_JPA_NAMING
    const namespacedExisting: GraphNode[] = graph.nodes.map(node => ({
      ...node,
      filePath: internalPath(rootIdOfNodeId(node.id) ?? '', node.filePath),
    }))
    const data = extractMyBatisData(myBatisSources, namespacedExisting, indexedAt, sqlConfig, jpaNaming, {
      resolveSource: (path) => {
        const decoded = decodeInternalPath(path)
        return resolveSqlSource(decoded?.relativePath ?? path, sqlConfig)
      },
    })
    const mapId = (id: string): { readonly id: string; readonly rootId: string | null } => {
      if (id.startsWith('table:') || id.startsWith('column:')) return { id, rootId: null }
      if (id.startsWith('statement:')) {
        const decoded = decodeInternalPath(id.slice('statement:'.length))
        if (decoded !== undefined) {
          return { id: workspaceNodeId(decoded.rootId, `statement:${decoded.relativePath}`), rootId: decoded.rootId }
        }
      }
      return { id, rootId: rootIdOfNodeId(id) ?? null }
    }
    for (const node of data.nodes) {
      const mapped = mapId(node.id)
      const decoded = decodeInternalPath(node.filePath)
      if (!nodeIds.has(mapped.id)) {
        nodeIds.add(mapped.id)
        nodes.push({
          ...node,
          id: mapped.id,
          filePath: decoded?.relativePath ?? node.filePath,
          rootId: mapped.rootId,
        })
      }
    }
    for (const edge of data.edges) {
      edges.push({ ...edge, source: mapId(edge.source).id, target: mapId(edge.target).id })
    }
    for (const gap of data.gaps) {
      const decoded = decodeInternalPath(gap.filePath)
      dataGaps.push({
        ...gap,
        filePath: decoded?.relativePath ?? gap.filePath,
        rootId: decoded?.rootId ?? null,
      })
    }
  }
  input.signal?.throwIfAborted()
  const roots: WorkspaceRootRecord[] = input.roots.map(root => {
    const state = availability.get(root.rootId) ?? { available: false, unavailableReason: 'unreadable' as const }
    return { rootId: root.rootId, path: root.path, label: root.label, position: root.position, available: state.available, ...state.unavailableReason === undefined ? {} : { unavailableReason: state.unavailableReason } }
  })
  const springConfig: { sources: WorkspaceSpringConfigFacts['sources'][number][]; definitions: WorkspaceSpringConfigFacts['definitions'][number][]; references: WorkspaceSpringConfigFacts['references'][number][]; gaps: WorkspaceSpringConfigFacts['gaps'][number][] } = { sources: [], definitions: [], references: [], gaps: [] }
  // Bucket resolved nodes once; each root's Spring pass only needs the nodes belonging to it.
  const graphNodesByRoot = new Map<string, GraphNode[]>()
  for (const node of graph.nodes) {
    const rootId = rootIdOfNodeId(node.id)
    if (rootId === undefined) continue
    let bucket = graphNodesByRoot.get(rootId)
    if (bucket === undefined) {
      bucket = []
      graphNodesByRoot.set(rootId, bucket)
    }
    bucket.push(node)
  }
  for (const { root, walked } of walks) {
    input.signal?.throwIfAborted()
    const prefixes = nestedRootPrefixes(root.path, input.roots)
    const skipPath = (relativePath: string): boolean => prefixes.some(prefix => relativePath === prefix || relativePath.startsWith(`${prefix}/`))
    const discovery = await discoverSpringConfig(root.path, {
      exclude: input.config.exclude,
      respectGitignore: input.config.respectGitignore,
      skipMinified: input.config.skipMinified,
      maxFileBytes: input.config.maxFileBytes,
      signal: input.signal,
      skipPath,
    })
    const rootNodes = graphNodesByRoot.get(root.rootId) ?? []
    input.signal?.throwIfAborted()
    const extraction = extractSpringConfig(discovery, walked.auxiliarySources, rootNodes, indexedAt, root.rootId)
    for (const node of extraction.nodes) {
      if (nodeIds.has(node.id)) continue
      nodeIds.add(node.id)
      nodes.push({ ...node, rootId: root.rootId })
    }
    for (const edge of extraction.edges) edges.push(edge)
    for (const source of extraction.facts.sources) springConfig.sources.push({ ...source, rootId: root.rootId })
    for (const definition of extraction.facts.definitions) springConfig.definitions.push({ ...definition, rootId: root.rootId })
    for (const reference of extraction.facts.references) springConfig.references.push({ ...reference, rootId: root.rootId })
    for (const gap of extraction.facts.gaps) springConfig.gaps.push({ ...gap, rootId: root.rootId })
  }
  const coverage: WorkspaceRootCoverage[] = roots.map(root => root.available
    ? { rootId: root.rootId, label: root.label, path: root.path, coverage: 'indexed', filesIndexed: indexedByRoot.get(root.rootId) ?? 0 }
    : { rootId: root.rootId, label: root.label, path: root.path, coverage: 'unavailable', ...root.unavailableReason === undefined ? {} : { unavailableReason: root.unavailableReason } })
  const partial = coverage.some(root => root.coverage === 'unavailable')
  const engine = mergeEngine(input.config.engine ?? 'auto', engines)
  const writeInput: WorkspaceWriteInput = { graphId: input.graphId, roots, files, nodes, edges, unresolved, issues, filesMinified, dataGaps, springConfig, indexedAt, engine }
  input.signal?.throwIfAborted()
  const writeStartedAt = performance.now()
  await writeWorkspaceGraph(paths.database, writeInput, input.signal)
  const writtenAt = performance.now()
  // The graph commit is the publication point. After it even a late cancellation must not stamp
  // status/manifest or discard the previous failure record for a build the caller abandoned.
  input.signal?.throwIfAborted()
  const previousManifest = await readManifest(paths.directory)
  input.signal?.throwIfAborted()
  await writeManifestAtomic(paths.directory, {
    format: WORKSPACE_MANIFEST_FORMAT,
    graphId: input.graphId,
    roots: roots.map(root => ({ rootId: root.rootId, label: root.label, path: root.path })),
    createdAt: previousManifest?.createdAt ?? indexedAt,
    lastBuiltAt: indexedAt,
    lastUsedAt: Math.max(previousManifest?.lastUsedAt ?? 0, indexedAt),
  })
  const languages = [...files.reduce((map, file) => map.set(file.language, (map.get(file.language) ?? 0) + 1), new Map<string, number>())]
    .map(([language, fileCount]) => ({ language, fileCount }))
    .sort((a, b) => b.fileCount - a.fileCount || a.language.localeCompare(b.language))
  const unresolvedLikelyInternalCount = unresolved.filter(ref => !ref.likelyExternal).length
  const engineDiagnostics = describeEngine(engine)
  const lastBuild: IndexLastBuild = {
    finishedAt: Date.now(),
    durationMs: roundMs(performance.now() - buildStartedAt),
    stages: {
      walkMs: roundMs(walks.reduce((total, { walked }) => total + walked.timings.discoverMs + walked.timings.prepareMs, 0)),
      extractMs: roundMs(walks.reduce((total, { walked }) => total + walked.timings.extractMs, 0)),
      resolveMs: roundMs(writeStartedAt - resolveStartedAt),
      writeMs: roundMs(writtenAt - writeStartedAt),
    },
    files: files.length,
    nodes: nodes.length,
    reusedFiles: filesReused,
    nativeFiles: engine.nativeFiles,
    declinedFiles: engine.fallback.declined,
  }
  const status: IndexStatusFile = {
    indexedAt,
    filesIndexed: files.length,
    filesMinified: filesMinifiedCount,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    unresolvedCount: unresolved.length,
    unresolvedLikelyInternalCount,
    engine,
    scope: { kind: 'graph', graphId: input.graphId, legacy: false, roots: coverage, partial },
    languages,
    engineDiagnostics,
    fileIssues: summarizeFileIssues(issues),
    lastBuild,
  }
  input.signal?.throwIfAborted()
  await writeJsonAtomically(paths.status, status)
  // The status just written supersedes every earlier failure. Clear the failure record before
  // optional parse-cache work (and before honoring a late abort) so neither a cache-write failure
  // nor an aborted run can leave a previous failure visible next to the new published status.
  await rm(paths.failure, { force: true })
  input.signal?.throwIfAborted()
  if (input.config.reuseParsedCache) {
    const totalFiles = walks.reduce((count, { walked }) => count + walked.files.length, 0)
    // A walk reports that a rewrite would reproduce exactly the cache document already on disk:
    // every file was reused with unchanged metadata and its root held no stale entry. The document
    // is graph-wide, so also require the cached map to carry no leftover entries from other roots.
    const cacheUnchanged = cached.size === totalFiles
      && walks.every(({ walked }) => walked.parseCacheUnchanged)
    if (!cacheUnchanged) {
      // Keep the previous entries of roots that could not be read this run: a transiently missing or
      // unreadable root must not lose its cache because another root rebuilt. Available roots are
      // replaced wholesale, so their deleted files do not linger.
      const unavailableRootIds = new Set(input.roots
        .filter(root => availability.get(root.rootId)?.available !== true)
        .map(root => root.rootId))
      const entries = new Map<string, CachedFile>()
      for (const [key, entry] of cached) {
        const separator = key.indexOf('\u0000')
        if (separator > 0 && unavailableRootIds.has(key.slice(0, separator))) entries.set(key, entry)
      }
      for (const { root, walked } of walks) {
        for (const file of walked.files) {
          entries.set(`${root.rootId}\u0000${file.path}`, {
            modifiedAt: file.modifiedAt,
            size: file.size,
            contentHash: file.contentHash,
            lineCount: file.lineCount,
            language: file.language,
            extraction: file.extraction,
            ...file.parseError === true ? { parseError: true } : {},
          })
        }
      }
      input.signal?.throwIfAborted()
      await writeParseCacheAt(input.fs, paths.cache, entries)
    }
  }
  input.signal?.throwIfAborted()
  return {
    projectRoot: input.roots[0]?.path ?? '',
    filesIndexed: files.length,
    filesReused,
    filesSkipped,
    filesMinified: filesMinifiedCount,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    unresolvedCount: unresolved.length,
    unresolvedLikelyInternalCount,
    languages,
    engine,
    graphId: input.graphId,
    roots: coverage,
    partial,
  }
}

export {}
