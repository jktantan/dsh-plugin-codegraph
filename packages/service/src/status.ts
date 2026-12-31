/**
 * The small sidecar file an indexing run leaves beside its graph, so a prompt-time reader can describe
 * the index without opening SQLite.
 *
 * A prompt section is assembled synchronously on every model request, which rules out a `ctx.codegraph`
 * query (async) and makes opening the database on each step wasteful. One JSON file next to the graph
 * answers the only questions a prompt line needs — how large, how old, was anything skipped — in a
 * single small read.
 *
 * The graph itself stays the only source of truth: this file is a cache of one run's summary, and a
 * reader that finds it missing or stale falls back to "an index exists, ask `status` for details".
 * @module @jktantan/dsh-plugin-codegraph-service/status
 */

/** Path of the status sidecar in the current layout. Use {@link graphPaths} for a real workspace. */
export { INDEX_STATUS_RELATIVE_PATH } from './layout.ts'

/**
 * Which extraction engines one indexing run asked for and actually used.
 *
 * The graph is identical whichever engine parsed a file, so without this record a deployment that
 * expected the native addon cannot tell a fast run from a silent JavaScript-only fallback. Every
 * pending file is accounted for exactly once: either in {@link nativeFiles} or in one fallback class.
 */
export interface IndexEngineUsage {
  /** The engine mode configured for the run. `auto` prefers native and falls back to JS. */
  readonly requested: 'auto' | 'js' | 'rust'
  /** Which extractor(s) actually produced files: both, only native, only JS, or no files to extract. */
  readonly actual: 'rust' | 'mixed' | 'js' | 'none'
  /** Pending files whose extraction came from the native addon. */
  readonly nativeFiles: number
  /** Pending files extracted by the JavaScript fallback, split by the reason it was used. */
  readonly fallback: {
    /** The run asked for JavaScript (`engine: 'js'`), so native was never attempted. */
    readonly disabled: number
    /** No native addon could be loaded for this process. */
    readonly unavailable: number
    /** A native batch call threw or rejected. */
    readonly callFailed: number
    /** A native batch answered something that was not the documented JSON shape. */
    readonly invalidResponse: number
    /** The addon answered, but declined this supported file (for example, a parse-error tree). */
    readonly declined: number
    /** The file's language is outside the native path's set. Vue SFCs are native-capable through their script blocks; other non-ECMAScript/non-Java languages land here. */
    readonly unsupportedLanguage: number
  }
}


/** Bounded number of file-issue rows persisted in the status sidecar. */
export const INDEX_STATUS_FILE_ISSUES_LIMIT = 20
/** Max characters retained for one issue path; longer paths are clipped with an ellipsis. */
export const INDEX_STATUS_FILE_ISSUE_PATH_CHARS = 200
/** Max characters retained for one issue reason. */
export const INDEX_STATUS_FILE_ISSUE_REASON_CHARS = 64

/** Fixed fallback-reason vocabulary, ordered for stable diagnostics output. */
export const INDEX_ENGINE_FALLBACK_REASONS = ['disabled', 'unavailable', 'callFailed', 'invalidResponse', 'declined', 'unsupportedLanguage'] as const
export type IndexEngineFallbackReason = (typeof INDEX_ENGINE_FALLBACK_REASONS)[number]

/** Bounded engine outcome for one build, kept separate from the optional older `engine` usage block. */
export interface IndexEngineDiagnostics {
  readonly nativeFiles: number
  readonly declinedFiles: number
  readonly fallbackFiles: number
  readonly fallbackReasons: readonly { readonly reason: IndexEngineFallbackReason; readonly count: number }[]
}

/** One skipped, excluded or parse-error file, without source text or error snippets. */
export interface IndexStatusFileIssue {
  readonly rootId: string
  readonly path: string
  readonly reason: string
  readonly skipped: boolean
}

/** Bounded file-issue sample plus totals; `truncated` means items is shorter than total. */
export interface IndexStatusFileIssues {
  readonly items: readonly IndexStatusFileIssue[]
  readonly total: number
  readonly truncated: boolean
}

/** Real elapsed whole milliseconds for the four measured index phases; walk combines scan and preparation. */
export interface IndexBuildStages {
  readonly walkMs: number
  readonly extractMs: number
  readonly resolveMs: number
  readonly writeMs: number
}

/** One completed build's measured timings and comparable counts; absent on older status files. */
export interface IndexLastBuild {
  readonly finishedAt: number
  readonly durationMs: number
  readonly stages: IndexBuildStages
  readonly files: number
  readonly nodes: number
  readonly reusedFiles: number
  readonly nativeFiles: number
  readonly declinedFiles: number
}

/**
 * One indexing run's summary, as persisted for prompt-time readers.
 *
 * Every field is derived from the same run that wrote the graph, so this file can only ever describe a
 * graph that exists — it is written after the graph rename, never before.
 */
export interface IndexStatusFile {
  /** Epoch milliseconds the run finished. */
  readonly indexedAt: number
  /** Files parsed and written to the graph. */
  readonly filesIndexed: number
  /** Generated artifacts the run left out. */
  readonly filesMinified: number
  /** Declaration nodes written. */
  readonly nodeCount: number
  /** Relationship edges written. */
  readonly edgeCount: number
  /** Call sites left unresolved, including the member calls and imported names a type-free resolver never settles. */
  readonly unresolvedCount: number
  /** Of {@link unresolvedCount}, the sites that look like genuine workspace-internal gaps. */
  readonly unresolvedLikelyInternalCount: number
  /**
   * Engine usage for this run, when written by a build that records it. Optional so a status file
   * from an older run stays readable as a valid summary without inventing an engine result.
   */
  readonly engine?: IndexEngineUsage
  /** Root coverage of a unified graph; absent from old v4 sidecars read by the legacy adapter. */
  readonly scope?: IndexStatusWorkspaceScope
  /**
   * Per-language file counts from the last build, sorted by count then name. Optional because
   * status files written before this field existed stay valid summaries rather than becoming stale.
   */
  readonly languages?: readonly { readonly language: string; readonly fileCount: number }[]
  /** Bounded per-run engine outcome; older files omit it rather than claiming zero diagnostics. */
  readonly engineDiagnostics?: IndexEngineDiagnostics
  /** Bounded sample of this run's skipped/excluded/failed files, with the real total. */
  readonly fileIssues?: IndexStatusFileIssues
  /** Measured phases and counts of the run that wrote this graph; absent from old files. */
  readonly lastBuild?: IndexLastBuild
}

/** Root coverage persisted beside a unified graph, structurally the public scope info. */
export interface IndexStatusWorkspaceScope {
  readonly kind: 'graph'
  readonly graphId: string
  readonly legacy: boolean
  readonly roots: readonly {
    readonly rootId: string
    readonly label: string
    readonly path: string
    readonly coverage: 'indexed' | 'unindexed' | 'unavailable'
    readonly unavailableReason?: 'missing' | 'unreadable'
    readonly filesIndexed?: number
  }[]
  readonly partial: boolean
}

/**
 * Path of the failure sidecar, relative to a project root. Written beside the graph by a run that
 * threw, deleted by the next run that successfully wrote one.
 *
 * The status sidecar only ever describes a graph that exists, so a failed run has no graph to
 * describe and leaves no trace there — which made a broken workspace indistinguishable from one
 * nobody had indexed yet. This file is that missing half: the reason the last attempt failed, kept
 * out of {@link INDEX_STATUS_RELATIVE_PATH} so a stale summary and a failure record can never be
 * mistaken for one another.
 */
export { INDEX_FAILURE_RELATIVE_PATH } from './layout.ts'

/**
 * The most recent indexing failure, as persisted for a reader that did not see the run.
 *
 * Deliberately tiny and unversioned: it exists to answer "why is there no index" in one small read,
 * not to be a log. A successful run deletes it, so its presence always means "the newest attempt
 * failed", never "an old attempt once failed".
 */
export interface IndexFailureFile {
  /** Epoch milliseconds the failed run was reported. */
  readonly failedAt: number
  /** The failure as text, already stringified by the run that recorded it. */
  readonly message: string
  /** Which path started the run, so a reader can tell a background refresh from an explicit build. */
  readonly source: 'auto' | 'tool' | 'watch'
}

/**
 * Path of the watch-state sidecar, relative to a project root.
 *
 * A third file rather than a field on {@link INDEX_STATUS_RELATIVE_PATH}, because the two are written
 * by different owners at different times. The status sidecar is written by an indexing run, after the
 * graph rename, and only ever describes a graph that exists; a watcher degrading happens *after* that
 * run has finished, in the session that follows it. Putting the degradation into the status file would
 * mean a non-indexing writer racing the indexer's atomic replaces, and would make a file whose whole
 * contract is "everything here came from one run that wrote the graph" carry a fact from outside it.
 * This file exists so the watcher's state has an owner of its own, under the same atomic-write rule.
 */
export { INDEX_WATCH_STATE_RELATIVE_PATH } from './layout.ts'

/**
 * Whether live watching is running for a workspace, as last reported by the process that tried.
 *
 * `watching: false` is the important state, and the one that had nowhere to go before: a watcher that
 * degraded only ever wrote a `console.error`, so a workspace whose auto-rebuild never worked looked
 * exactly like one where it did. This record is read by the same synchronous prompt-side reader as the
 * status sidecar, and by `status`, so the degradation reaches the user instead of a log.
 *
 * The record is replaced on every state change, not appended: the last report wins. A process restart
 * that arms the watcher again writes `watching: true` over it, which is what keeps a stale reason from
 * outliving the condition that produced it.
 */
export interface IndexWatchStateFile {
  /** Whether watching is running. `false` means the watcher degraded and nothing refreshes on its own. */
  readonly watching: boolean
  /** Why watching degraded, when it did — the watcher's own `DegradeReason.code`. */
  readonly code?: string
  /** Epoch milliseconds this state was recorded. */
  readonly at: number
}
