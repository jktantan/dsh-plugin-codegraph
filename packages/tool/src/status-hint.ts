/**
 * The one line of index state this plugin contributes to the system prompt on every request.
 *
 * A model that has to call `status` before every query spends a tool round-trip learning something
 * the host already knows at assembly time. `ctx.systemPrompt.section` takes a function for exactly
 * this case (`packages/tool/src/index.ts` passes one), and it is called synchronously, so this module
 * reads the sidecar an indexing run wrote beside the graph rather than querying the store.
 *
 * Nothing here is authoritative: the file is a cache of one run's summary, the graph is the truth. A
 * missing file therefore means "describing it would take a query" — never "there is no index".
 * @module @jktantan/dsh-plugin-codegraph-tool/status-hint
 */

import { existsSync, readFileSync } from 'node:fs'
import { graphPaths, resolveWorkspaceStoreDir, rootId, rootLabels, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphScope, GraphPaths, IndexEngineUsage, IndexFailureFile, IndexStatusFile, IndexStatusWorkspaceScope, IndexWatchStateFile } from '@jktantan/dsh-plugin-codegraph-service'

// Optional blocks derive from the public status contract; validation bounds mirror its writer limits.
type IndexEngineDiagnostics = NonNullable<IndexStatusFile['engineDiagnostics']>
type IndexEngineFallbackReason = IndexEngineDiagnostics['fallbackReasons'][number]['reason']
type IndexStatusFileIssue = NonNullable<IndexStatusFile['fileIssues']>['items'][number]
type IndexStatusFileIssues = NonNullable<IndexStatusFile['fileIssues']>
type IndexBuildStages = NonNullable<IndexStatusFile['lastBuild']>['stages']
type IndexLastBuild = NonNullable<IndexStatusFile['lastBuild']>
const INDEX_ENGINE_FALLBACK_REASONS = ['disabled', 'unavailable', 'callFailed', 'invalidResponse', 'declined', 'unsupportedLanguage'] as const
const INDEX_STATUS_FILE_ISSUES_LIMIT = 20
const INDEX_STATUS_FILE_ISSUE_PATH_CHARS = 200
const INDEX_STATUS_FILE_ISSUE_REASON_CHARS = 64

type SidecarPaths = Pick<GraphPaths, 'directory' | 'database' | 'status' | 'failure' | 'watchState'>

/**
 * Sidecars to read for a scope: the unified graph store, or — for a one-root target whose unified
 * database is absent — the legacy v4 layout that the read-only adapter may still answer from.
 * Never used for writing; a rebuild always writes the unified store.
 */
export function readSidecarPaths(scope: CodegraphScope): SidecarPaths {
  const unified = workspaceGraphPaths(scope.storeDir, scope.graphId)
  if (scope.roots.length === 1 && !existsSync(unified.database)) return graphPaths(scope.roots[0]!)
  return unified
}

/**
 * Read an indexing run's persisted summary.
 * @param projectRoot - absolute workspace root.
 * @returns the summary, or `undefined` when the file is absent, unreadable, or not shaped like one.
 */
export function readIndexStatus(projectRoot: string): IndexStatusFile | undefined {
  return readIndexStatusAt(graphPaths(projectRoot))
}

/**
 * Read the status sidecar at explicit paths (v4 project layout or v5 workspace store).
 * @param paths - resolved graph paths.
 * @returns the validated summary, or `undefined`.
 */
export function readIndexStatusAt(paths: SidecarPaths): IndexStatusFile | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(paths.status, 'utf8'))
  } catch {
    // Absent, unreadable, or not JSON: all three mean "no summary to trust", which the caller renders
    // as the weaker statement rather than as an error. A prompt line must never fail an assembly.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const indexedAt = numberField(record, 'indexedAt')
  const filesIndexed = numberField(record, 'filesIndexed')
  const filesMinified = numberField(record, 'filesMinified')
  const nodeCount = numberField(record, 'nodeCount')
  const edgeCount = numberField(record, 'edgeCount')
  const unresolvedCount = numberField(record, 'unresolvedCount')
  const unresolvedLikelyInternalCount = numberField(record, 'unresolvedLikelyInternalCount')
  if (
    indexedAt === undefined || filesIndexed === undefined || filesMinified === undefined
    || nodeCount === undefined || edgeCount === undefined || unresolvedCount === undefined
    || unresolvedLikelyInternalCount === undefined
  ) return undefined
  const engine = readEngineUsage(record['engine'])
  const scope = readStatusScope(record['scope'])
  const engineDiagnostics = readEngineDiagnostics(record['engineDiagnostics'])
  const fileIssues = readStatusFileIssues(record['fileIssues'])
  const lastBuild = readLastBuild(record['lastBuild'])
  return {
    indexedAt, filesIndexed, filesMinified, nodeCount, edgeCount, unresolvedCount, unresolvedLikelyInternalCount,
    ...engine === undefined ? {} : { engine },
    ...scope === undefined ? {} : { scope },
    ...engineDiagnostics === undefined ? {} : { engineDiagnostics },
    ...fileIssues === undefined ? {} : { fileIssues },
    ...lastBuild === undefined ? {} : { lastBuild },
  }
}

/** Whether a persisted root coverage entry has the fields and states this plugin writes. */
function isRootCoverage(value: unknown): value is IndexStatusWorkspaceScope['roots'][number] {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record['rootId'] === 'string' && typeof record['label'] === 'string'
    && typeof record['path'] === 'string'
    && (record['coverage'] === 'indexed' || record['coverage'] === 'unindexed' || record['coverage'] === 'unavailable')
}

/**
 * Validate the optional root-coverage scope without making the status summary depend on it.
 * A malformed scope is dropped as a whole so prompt rendering never trusts a partial shape.
 */
function readStatusScope(value: unknown): IndexStatusWorkspaceScope | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record['kind'] !== 'graph' || typeof record['graphId'] !== 'string'
    || typeof record['legacy'] !== 'boolean' || typeof record['partial'] !== 'boolean'
    || !Array.isArray(record['roots']) || !record['roots'].every(isRootCoverage)) return undefined
  return record as unknown as IndexStatusWorkspaceScope
}

/**
 * Validate the optional engine block without making the core status unavailable when it is malformed.
 * A status file written before engine telemetry existed has no such block; that is valid and simply
 * reports no engine rather than an invented one.
 * @param value - the `engine` field as read off disk.
 * @returns the validated usage, or `undefined` when absent or malformed.
 */
function readEngineUsage(value: unknown): IndexEngineUsage | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const requested = record['requested']
  const actual = record['actual']
  if (!isEngineMode(requested) || !isActualEngine(actual)) return undefined
  const nativeFiles = numberField(record, 'nativeFiles')
  const rawFallback = record['fallback']
  if (nativeFiles === undefined || typeof rawFallback !== 'object' || rawFallback === null) return undefined
  const fallbackRecord = rawFallback as Record<string, unknown>
  const counts = [
    numberField(fallbackRecord, 'disabled'),
    numberField(fallbackRecord, 'unavailable'),
    numberField(fallbackRecord, 'callFailed'),
    numberField(fallbackRecord, 'invalidResponse'),
    numberField(fallbackRecord, 'declined'),
    numberField(fallbackRecord, 'unsupportedLanguage'),
  ]
  if (counts.some(count => count === undefined)) return undefined
  return {
    requested,
    actual,
    nativeFiles,
    fallback: {
      disabled: counts[0]!,
      unavailable: counts[1]!,
      callFailed: counts[2]!,
      invalidResponse: counts[3]!,
      declined: counts[4]!,
      unsupportedLanguage: counts[5]!,
    },
  }
}

/** Whether a persisted requested-engine value is one this plugin writes. */
function isEngineMode(value: unknown): value is IndexEngineUsage['requested'] {
  return value === 'auto' || value === 'js' || value === 'rust'
}

/** Whether a persisted actual-engine value is one this plugin writes. */
function isActualEngine(value: unknown): value is IndexEngineUsage['actual'] {
  return value === 'rust' || value === 'mixed' || value === 'js' || value === 'none'
}

/**
 * The last indexing failure recorded beside a workspace's graph, when there is one to trust.
 *
 * A synchronous small read, unlike every other `status` input: the reason an index is missing is most
 * valuable exactly when no store can answer, and that is the one answer which must never fail.
 * Shared by the model-facing `status` operation and `/codegraph status`, which both owe the same
 * explanation for an absent — or newly stale — index.
 * @param projectRoot - absolute project root.
 * @returns the record as written, or undefined when there is none to report.
 */
export function readIndexFailureFile(projectRoot: string): IndexFailureFile | undefined {
  return readIndexFailureFileAt(graphPaths(projectRoot))
}

/**
 * Read the failure sidecar at explicit paths (v4 project layout or v5 workspace store).
 * @param paths - resolved graph paths.
 * @returns the failure record, or `undefined`.
 */
export function readIndexFailureFileAt(paths: SidecarPaths): IndexFailureFile | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(paths.failure, 'utf8'))
  } catch {
    // Absent, unreadable, or not JSON: all three mean "no recorded reason", which the callers render
    // as the weaker statement rather than as an error. A status answer must never fail on this.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as { failedAt?: unknown; message?: unknown; source?: unknown }
  const failedAt = numberField(record, 'failedAt')
  if (failedAt === undefined || typeof record.message !== 'string') return undefined
  if (!isFailureSource(record.source)) return undefined
  return { failedAt, message: record.message, source: record.source }
}

/**
 * Whether a recorded `source` is one of the paths this project writes.
 * @param value - the field as it was read off disk.
 * @returns true when the record names a known path.
 */
function isFailureSource(value: unknown): value is IndexFailureFile['source'] {
  return value === 'auto' || value === 'tool' || value === 'watch'
}

/**
 * One numeric field of a parsed object, or `undefined` when it is absent or not a finite number.
 * @param record - the parsed object.
 * @param field - the field name to read.
 * @returns the number, or `undefined`.
 */
function numberField(record: Record<string, unknown>, field: string): number | undefined {
  const value = record[field]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Non-negative integer field; counts and totals in optional observability blocks must be exact. */
function countField(record: Record<string, unknown>, field: string): number | undefined {
  const value = numberField(record, field)
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined
}

function nonNegativeField(record: Record<string, unknown>, field: string): number | undefined {
  const value = numberField(record, field)
  return value !== undefined && value >= 0 ? value : undefined
}

/** Validate the optional per-run diagnostics; malformed or oversized blocks are omitted, not fabricated. */
function readEngineDiagnostics(value: unknown): IndexEngineDiagnostics | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const nativeFiles = countField(record, 'nativeFiles')
  const declinedFiles = countField(record, 'declinedFiles')
  const fallbackFiles = countField(record, 'fallbackFiles')
  const rawReasons = record['fallbackReasons']
  if (nativeFiles === undefined || declinedFiles === undefined || fallbackFiles === undefined
    || !Array.isArray(rawReasons) || rawReasons.length > INDEX_ENGINE_FALLBACK_REASONS.length) return undefined
  const fallbackReasons: { reason: IndexEngineFallbackReason; count: number }[] = []
  const seen = new Set<string>()
  for (const raw of rawReasons) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const entry = raw as Record<string, unknown>
    const reason = entry['reason']
    const count = countField(entry, 'count')
    if (typeof reason !== 'string' || !(INDEX_ENGINE_FALLBACK_REASONS as readonly string[]).includes(reason)
      || seen.has(reason) || count === undefined || count < 1) return undefined
    seen.add(reason)
    fallbackReasons.push({ reason: reason as IndexEngineFallbackReason, count })
  }
  if (fallbackReasons.reduce((total, entry) => total + entry.count, 0) !== fallbackFiles) return undefined
  if ((fallbackReasons.find(entry => entry.reason === 'declined')?.count ?? 0) !== declinedFiles) return undefined
  return { nativeFiles, declinedFiles, fallbackFiles, fallbackReasons }
}

/** Validate the bounded issue sample; paths/reasons are clipped by the writer and checked again here. */
function readStatusFileIssues(value: unknown): IndexStatusFileIssues | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const rawItems = record['items']
  const total = countField(record, 'total')
  const truncated = record['truncated']
  if (!Array.isArray(rawItems) || rawItems.length > INDEX_STATUS_FILE_ISSUES_LIMIT || total === undefined
    || typeof truncated !== 'boolean' || total < rawItems.length || truncated !== (total > rawItems.length)) return undefined
  const items: IndexStatusFileIssue[] = []
  for (const raw of rawItems) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const entry = raw as Record<string, unknown>
    const rootId = entry['rootId']; const issuePath = entry['path']; const reason = entry['reason']; const skipped = entry['skipped']
    if (typeof rootId !== 'string' || rootId.length > 64 || typeof issuePath !== 'string' || issuePath.length > INDEX_STATUS_FILE_ISSUE_PATH_CHARS
      || typeof reason !== 'string' || reason.length > INDEX_STATUS_FILE_ISSUE_REASON_CHARS || typeof skipped !== 'boolean') return undefined
    items.push({ rootId, path: issuePath, reason, skipped })
  }
  return { items, total, truncated }
}

/** Validate measured build timings and counts; old status files simply omit this optional block. */
function readLastBuild(value: unknown): IndexLastBuild | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const finishedAt = countField(record, 'finishedAt')
  const durationMs = nonNegativeField(record, 'durationMs')
  const files = countField(record, 'files'); const nodes = countField(record, 'nodes')
  const reusedFiles = countField(record, 'reusedFiles'); const nativeFiles = countField(record, 'nativeFiles')
  const declinedFiles = countField(record, 'declinedFiles')
  const rawStages = record['stages']
  if (finishedAt === undefined || durationMs === undefined || files === undefined || nodes === undefined
    || reusedFiles === undefined || nativeFiles === undefined || declinedFiles === undefined
    || typeof rawStages !== 'object' || rawStages === null || Array.isArray(rawStages)) return undefined
  const stagesRecord = rawStages as Record<string, unknown>
  const walkMs = nonNegativeField(stagesRecord, 'walkMs'); const extractMs = nonNegativeField(stagesRecord, 'extractMs')
  const resolveMs = nonNegativeField(stagesRecord, 'resolveMs'); const writeMs = nonNegativeField(stagesRecord, 'writeMs')
  if (walkMs === undefined || extractMs === undefined || resolveMs === undefined || writeMs === undefined) return undefined
  const stages: IndexBuildStages = { walkMs, extractMs, resolveMs, writeMs }
  return { finishedAt, durationMs, stages, files, nodes, reusedFiles, nativeFiles, declinedFiles }
}
/** Render an epoch-millisecond timestamp the way a model reads it: UTC, minute precision. */
export function formatIndexedAt(indexedAt: number): string {
  return `${new Date(indexedAt).toISOString().slice(0, 16)}Z`
}

/**
 * Whether live watching is running for a workspace, as the watcher last reported it.
 *
 * The degradation this reads used to exist only as a `console.error`, so a workspace whose automatic
 * rebuild had never once succeeded was indistinguishable from one where it worked — the user believed
 * watching was on. A synchronous read for the same reason as the status sidecar: a prompt section is
 * assembled on every request, and a degradation notice is worth a few hundred bytes of JSON, not a
 * tool round-trip. An absent file means "nothing recorded", which is not the same as "degraded".
 * @param projectRoot - absolute workspace root.
 * @returns the recorded state, or `undefined` when the file is absent, unreadable, or not shaped like
 *   one — every one of which renders as the weaker "no degradation recorded".
 */
export function readWatchState(projectRoot: string): IndexWatchStateFile | undefined {
  return readWatchStateAt(graphPaths(projectRoot))
}

/**
 * Read the watch-state sidecar at explicit paths (v4 project layout or v5 workspace store).
 * @param paths - resolved graph paths.
 * @returns the recorded state, or `undefined`.
 */
export function readWatchStateAt(paths: SidecarPaths): IndexWatchStateFile | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(paths.watchState, 'utf8'))
  } catch {
    // Absent, unreadable, or not JSON. A prompt line must never fail an assembly over a hint.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const at = numberField(record, 'at')
  if (typeof record['watching'] !== 'boolean' || at === undefined) return undefined
  // A `code` that is present but not text is a record this reader cannot trust; it still knows the
  // boolean half, so the degradation is still reported, just without a reason to quote.
  return typeof record['code'] === 'string'
    ? { watching: record['watching'], code: record['code'], at }
    : { watching: record['watching'], at }
}

/**
 * One sentence saying automatic rebuilding is off, or `''` when it is running (or never recorded).
 *
 * A prompt line, not an error: the model reads it before deciding whether a `codegraph_index` call is
 * needed, which is exactly the decision a silently degraded watcher used to hide.
 * @param projectRoot - absolute workspace root.
 * @returns the degradation sentence, or an empty string when there is nothing to warn about.
 */
export function watchStateHint(projectRoot: string): string {
  return watchStateHintAt(projectRoot, graphPaths(projectRoot))
}

/** Render the watcher degradation sentence for explicit storage paths. */
function watchStateHintAt(projectRoot: string, paths: SidecarPaths): string {
  const state = readWatchStateAt(paths)
  if (state === undefined || state.watching) return ''
  // The two caps report different codes, so the reason is quoted rather than paraphrased — a caller
  // raising one budget does not want to learn it raised the wrong one from a sentence this file made
  // up. A record without a code still says the half that matters.
  const reason = state.code === undefined ? '' : ` Reason code: ${state.code}.`
  return `Live rebuilding is NOT running for ${projectRoot}: watching stopped, so edits will not refresh the `
    + `graph on their own — run codegraph_index after changes.${reason}`
}

/**
 * The state of one workspace's index, phrased for a system prompt.
 *
 * Two coarse outcomes: a graph is available (with or without a current summary) or none exists. The
 * wording deliberately leaves out timestamps, counts and engine details, because those change on
 * every rebuild and would invalidate the prompt prefix each time; `status` reports them on demand.
 * A recorded indexing failure or watcher degradation is appended to either outcome: "the graph
 * exists but the last refresh failed" and "nothing refreshes it" are facts about this workspace,
 * not replacements for what the graph contains.
 * @param projectRoot - the session's workspace root, when it has one.
 * @returns one sentence naming the state, or the reason no state can be named.
 */
export function indexStatusHint(projectRoot: string | undefined): string {
  if (projectRoot === undefined) {
    return 'This session has no workspace bound, so codegraph needs an explicit project_path on every call.'
  }
  const scope = scopeForRoots([projectRoot], resolveWorkspaceStoreDir(process.env))
  const ids = scope.roots.map(path => rootId(path))
  const labels = rootLabels(scope.roots.map((path, index) => ({ rootId: ids[index]!, path })))
  return indexStatusHintForTarget({
    kind: 'graph',
    graphId: scope.graphId,
    storeDir: scope.storeDir,
    roots: scope.roots.map(path => ({ label: labels.get(rootId(path))!, path })),
  })
}

/** The target a prompt-time status hint can describe without opening SQLite. */
export interface PromptStatusTarget {
  readonly kind: 'graph'
  readonly graphId: string
  readonly storeDir: string
  readonly roots: readonly { readonly label: string; readonly path: string }[]
}

/**
 * The index status sentence for a resolved single-root or workspace target.
 * @param target - the session's target, or undefined when it has no bound workspace.
 * @returns the prompt sentence, including watcher degradation when recorded.
 */
export function indexStatusHintForTarget(target: PromptStatusTarget | undefined): string {
  if (target === undefined) {
    return 'This session has no workspace bound, so codegraph needs an explicit project_path on every call.'
  }
  const paths = workspaceGraphPaths(target.storeDir, target.graphId)
  const warning = watchStateHintAt(target.roots.length === 1 ? target.roots[0]!.path : 'the workspace graph', paths)
  const failure = failureHintAt(paths)
  const summary = indexStatusSummaryAt(paths, target)
  return [summary, failure, warning].filter(part => part !== '').join('\n\n')
}

/**
 * One bounded line for the latest failed indexing attempt, plus where its full record lives.
 * The failure can exist while the previous graph is still available; it must not replace or
 * silently embellish the availability sentence, and an absent or unreadable record adds nothing.
 */
function failureHintAt(paths: SidecarPaths): string {
  const failure = readIndexFailureFileAt(paths)
  if (failure === undefined) return ''
  const condensed = failure.message.replace(/\s+/gu, ' ').trim()
  const clipped = condensed.length > 200 ? `${condensed.slice(0, 199)}…` : condensed
  const message = clipped === '' ? '(no message recorded)' : clipped
  return `The last indexing attempt (${failure.source}) failed: ${message}. Run codegraph_index to retry. Failure record: ${paths.failure}.`
}

/** The index sentence for explicit paths and a unified graph target description. */
function indexStatusSummaryAt(
  paths: SidecarPaths,
  workspace: PromptStatusTarget,
): string {
  const status = readIndexStatusAt(paths)
  const labels = workspace.roots.map(root => root.label).join(', ')
  const multi = workspace.roots.length > 1
  const noun = multi ? 'A multi-root code graph' : 'A code graph'
  const suffix = multi ? ` for ${workspace.roots.length} roots (${labels})` : ` for ${labels}`
  if (status !== undefined) {
    const unavailable = status.scope?.roots
      .filter(root => root.coverage !== 'indexed')
      .map(root => root.label)
      .join(', ')
    const coverage = status.scope?.partial === true && unavailable !== undefined && unavailable !== ''
      ? ` Coverage is partial; roots not fully indexed: ${unavailable}.`
      : ''
    return `${noun}${suffix} is available.${coverage} Call codegraph status for counts, freshness and engine details.`
  }
  if (existsSync(paths.database)) {
    return `${noun}${suffix} is available. Call codegraph status for counts, freshness and engine details.`
  }
  return `No code graph exists${suffix} yet. Call codegraph_index once to build one; queries fail until then.`
}

/**
 * The id of the agent that invoked a tool or produced a host lifecycle payload.
 * @param context - a tool execution or `agent/created` payload carrying the private `agent` field.
 * @returns the agent id, or `undefined` when the payload has none.
 */
export function agentIdOf(context: unknown): string | undefined {
  const agent = (context as { agent?: { id?: unknown } } | undefined)?.agent
  const id = agent?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * The session a prompt assembly is running for. The public `AssembleContext` exposes `session`
 * (not the private `agent` the runtime used to pass), so the prompt's per-conversation state is
 * keyed by the session id that the context actually carries.
 * @param context - the assembly context (`{ session, scope, signal }`) or an invocation's session.
 * @returns the session id, or `undefined` when the context has none.
 */
export function sessionIdOf(context: unknown): string | undefined {
  const id = (context as { session?: { id?: unknown } } | undefined)?.session?.id
  return typeof id === 'string' && id.trim() !== '' ? id : undefined
}

/**
 * The workspace a prompt assembly or command invocation is running for.
 * @param context - the public assembly context, or the `session` of a command invocation.
 * @returns the session workspace root, or `undefined` when the session has none.
 */
export function workspaceOf(context: unknown): string | undefined {
  const cwd = (context as { session?: { header?: { cwd?: unknown } } } | undefined)?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined
}
