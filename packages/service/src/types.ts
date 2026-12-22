/**
 * Structgraph seam vocabulary: the graph records, the normalized request and result unions, and the
 * store-provider contract. Types only — the {@link StructgraphError} taxonomy, the branded-id
 * factories, and the `NODE_KINDS` / `EDGE_KINDS` / `LANGUAGES` vocabulary arrays are runtime and
 * live in `index.ts`.
 *
 * Line numbers are one-based and column numbers zero-based, matching the on-disk graph the reference
 * indexer writes; the model-facing tool owns any other display convention. `kind` and `language` are
 * plain strings rather than closed unions because the graph is read from a durable file written by
 * an independently versioned indexer: a record whose kind this build does not know must still reach
 * the model as data, not fail the query. `NODE_KINDS`, `EDGE_KINDS`, and `LANGUAGES` document the
 * values that format defines today.
 * @module @jktantan/dsh-plugin-structgraph-service/types
 */

import type { StructgraphIndexerId, StructgraphNodeId, StructgraphStoreId } from './brand.ts'
import type { IndexEngineUsage } from './status.ts'

/**
 * One symbol in the graph: a declaration site with its position, modifiers, and documentation. Every
 * field except the optional ones is present for every node the store returns; a store normalizes a
 * missing durable value to the empty array or `false` rather than surfacing null.
 */
export interface StructgraphNode {
  /** Opaque store-assigned identity; pass it back verbatim to follow an edge. */
  readonly id: StructgraphNodeId
  /** Declaration category, e.g. `function`, `class`, `interface`. See `NODE_KINDS`. */
  readonly kind: string
  /** Simple declared name, e.g. `calculateTotal`. */
  readonly name: string
  /** Disambiguated name including its container, e.g. `src/utils.ts::MathHelper.calculateTotal`. */
  readonly qualifiedName: string
  /** Declaring file, relative to the project root the store indexed. */
  readonly filePath: string
  /** Source language of the declaring file. See `LANGUAGES`. */
  readonly language: string
  /** One-based first line of the declaration. */
  readonly startLine: number
  /** One-based last line of the declaration. */
  readonly endLine: number
  /** Zero-based column the declaration starts at. */
  readonly startColumn: number
  /** Zero-based column the declaration ends at. */
  readonly endColumn: number
  /** Attached documentation comment, when the indexer captured one. */
  readonly docstring?: string
  /** Declared signature, when the indexer captured one. */
  readonly signature?: string
  /** Declared visibility, when the language expresses one (`public`, `private`, …). */
  readonly visibility?: string
  /** Whether the declaration is exported from its module. */
  readonly isExported: boolean
  /** Whether the declaration is asynchronous. */
  readonly isAsync: boolean
  /** Whether the declaration is static. */
  readonly isStatic: boolean
  /** Whether the declaration is abstract. */
  readonly isAbstract: boolean
  /** Decorators or annotations applied to the declaration; empty when none. */
  readonly decorators: readonly string[]
  /** Generic type parameters declared on the symbol; empty when none. */
  readonly typeParameters: readonly string[]
  /** Epoch milliseconds when the indexer last wrote this node. */
  readonly updatedAt: number
  /**
   * Whether this declaration is test code: every declaration in a test file, or a test function
   * recognised outside one (for example a Python `test_*` function or a `@Test` method). Stores
   * omit the field when false so legacy answers keep their shape.
   */
  readonly isTest?: boolean
}

/**
 * One directed relationship between two nodes. `line` and `column` locate the relationship's site
 * (the call site for a `calls` edge), which differs from either endpoint's declaration position.
 */
export interface StructgraphEdge {
  /** Node the relationship originates from. */
  readonly source: StructgraphNodeId
  /** Node the relationship points at. */
  readonly target: StructgraphNodeId
  /** Relationship category, e.g. `calls`, `contains`, `imports`. See `EDGE_KINDS`. */
  readonly kind: string
  /** One-based line of the relationship's site, when the indexer recorded one. */
  readonly line?: number
  /** Zero-based column of the relationship's site, when the indexer recorded one. */
  readonly column?: number
  /** How the indexer derived the edge, e.g. `tree-sitter`, `heuristic`. */
  readonly provenance?: string
}

/**
 * One related node paired with the edge that reached it. `callers` and `callees` return these so a
 * caller has both the related declaration and a site linking them, without a second query.
 *
 * Relations are DISTINCT per related node and relationship kind: a function that calls another five
 * times is one relation with `siteCount: 5`, not five relations. "Which declarations are involved"
 * is the question these operations answer, and counting sites instead would let one repetitive
 * caller consume the whole result limit while other callers went unreported.
 */
export interface StructgraphRelation {
  /** The node at the far end of {@link edge}. */
  readonly node: StructgraphNode
  /** The earliest-positioned relationship of its kind reaching {@link node}. */
  readonly edge: StructgraphEdge
  /** How many relationships of this kind connect the two nodes; at least 1. */
  readonly siteCount: number
}

/** One indexed file and the extraction outcome recorded for it. */
export interface StructgraphFile {
  /** File path relative to the project root. */
  readonly path: string
  /** Detected source language. See `LANGUAGES`. */
  readonly language: string
  /** File size in bytes at index time. */
  readonly size: number
  /** Number of nodes the indexer extracted from the file. */
  readonly nodeCount: number
  /** Epoch milliseconds of the file's modification time at index time. */
  readonly modifiedAt: number
  /** Epoch milliseconds when the indexer last processed the file. */
  readonly indexedAt: number
  /** Whether the file was classified as a test file at index time. */
  readonly isTest?: boolean
}

/** Why the indexer left a path out, or indexed it with a recorded defect. */
export type StructgraphFileIssueReason =
  | 'excluded'
  | 'unsupported_language'
  | 'too_large'
  | 'max_files'
  | 'minified'
  | 'unreadable'
  | 'parse_error'

/** One path the last indexing run skipped, excluded, or parsed with errors. */
export interface StructgraphFileIssue {
  /** Project-relative file path; directory exclusions end with `/`. */
  readonly path: string
  readonly reason: StructgraphFileIssueReason
  /** Human-readable detail, e.g. which limit or exclude rule applied. */
  readonly detail: string
  /** Whether a graph node exists for this path (true for `parse_error`). */
  readonly indexed: boolean
}

/**
 * One hop of a {@link StructgraphTraceResult} path: the node reached and the edge that reached it. The
 * first hop of every path carries the path's origin node and no edge.
 */
export interface StructgraphTraceHop {
  /** The node this hop reaches. */
  readonly node: StructgraphNode
  /** The edge traversed to reach {@link node}; absent on a path's first hop. */
  readonly edge?: StructgraphEdge
}

/**
 * Where an impact edge's site sits in the source: the file that declares the edge's source (the
 * dependent that was reached), plus the edge's recorded line and column when the indexer captured them.
 */
export interface StructgraphImpactSite {
  /** Project-relative file of the edge's source declaration — the dependent that was reached. */
  readonly file: string
  /** One-based line of the relationship's site, when the indexer recorded one. */
  readonly line?: number
  /** Zero-based column of the relationship's site, when the indexer recorded one. */
  readonly column?: number
}

/**
 * The ten primitive graph queries the seam exposes. A closed union: adding an operation is a
 * compile-enforced change across the seam, its stores, and every consumer. Source-text retrieval and
 * task-level aggregation are deliberately absent — they compose these primitives with a filesystem
 * read, which a graph store neither owns nor can perform for a remote workspace.
 */
export type StructgraphOperation =
  | 'search'
  | 'node'
  | 'callers'
  | 'callees'
  | 'impact'
  | 'trace'
  | 'files'
  | 'status'
  | 'outline'
  | 'symbol_at'
  | 'unresolved'
  | 'changed'
  | 'tests'

/**
 * Fields every request carries. `projectRoot` selects which indexed project the query runs against
 * and is always caller-supplied: a store never falls back to a process working directory.
 */
export interface StructgraphRequestBase {
  /** Absolute path of the indexed project root to query. */
  readonly projectRoot: string
}

/**
 * Optional location restriction shared by the symbol-taking requests. A value names either one
 * project-relative file or a project-relative directory: the lookup considers the file itself and
 * every file beneath the directory. It narrows candidates BEFORE name ranking, so restricting to a
 * file whose declaration shares its name with another file's picks that declaration instead of
 * reporting ambiguity. Omit it to search the whole index.
 */
export interface StructgraphSymbolScope {
  /** Project-relative file, or directory prefix, to restrict the lookup to. */
  readonly path?: string
}

/** Find declarations whose name, qualified name, documentation, or signature matches `query`. */
export interface StructgraphSearchRequest extends StructgraphRequestBase {
  readonly operation: 'search'
  /** The symbol name or partial name to match. */
  readonly query: string
  /** Restrict results to this node kind when set. See `NODE_KINDS`. */
  readonly kind?: string
  /** Restrict results to this language when set. See `LANGUAGES`. */
  readonly language?: string
  /** Restrict results to this project-relative file or to files under this directory when set. */
  readonly path?: string
  /** Largest number of nodes to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Resolve one symbol by name and return it with its immediate incoming and outgoing edges. */
export interface StructgraphNodeRequest extends StructgraphRequestBase, StructgraphSymbolScope {
  readonly operation: 'node'
  /** Simple or qualified name to resolve. */
  readonly symbol: string
  /** Largest number of related nodes to return on each side of the resolved symbol. */
  readonly limit: number
}

/** Find the declarations that call `symbol`. */
export interface StructgraphCallersRequest extends StructgraphRequestBase, StructgraphSymbolScope {
  readonly operation: 'callers'
  /** Simple or qualified name of the called symbol. */
  readonly symbol: string
  /** Largest number of callers to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Find the declarations `symbol` calls. */
export interface StructgraphCalleesRequest extends StructgraphRequestBase, StructgraphSymbolScope {
  readonly operation: 'callees'
  /** Simple or qualified name of the calling symbol. */
  readonly symbol: string
  /** Largest number of callees to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Walk incoming edges transitively to enumerate what a change to `symbol` can reach. */
export interface StructgraphImpactRequest extends StructgraphRequestBase, StructgraphSymbolScope {
  readonly operation: 'impact'
  /** Simple or qualified name of the symbol being changed. */
  readonly symbol: string
  /** Largest number of edge hops to traverse outward from the symbol. */
  readonly depth: number
  /** Largest number of affected nodes to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Find directed paths from one symbol to another through the call and containment graph. */
export interface StructgraphTraceRequest extends StructgraphRequestBase, StructgraphSymbolScope {
  readonly operation: 'trace'
  /** Simple or qualified name the flow starts at. */
  readonly from: string
  /** Simple or qualified name the flow should reach. */
  readonly to: string
  /** Restrict the `from` lookup to this project-relative file or directory; overrides `path`. */
  readonly fromPath?: string
  /** Restrict the `to` lookup to this project-relative file or directory; overrides `path`. */
  readonly toPath?: string
  /** Largest number of hops a returned path may contain. */
  readonly maxDepth: number
  /** Largest number of distinct paths to return. */
  readonly maxPaths: number
}

/** List every declaration in one file, in source order. */
export interface StructgraphOutlineRequest extends StructgraphRequestBase {
  readonly operation: 'outline'
  /** Project-relative path of the file to outline. */
  readonly file: string
  /** Largest number of declarations to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Resolve the innermost declaration whose source range contains a file position. */
export interface StructgraphSymbolAtRequest extends StructgraphRequestBase {
  readonly operation: 'symbol_at'
  /** Project-relative path of the file containing the position. */
  readonly file: string
  /** One-based line of the position. */
  readonly line: number
  /** Zero-based column of the position; when omitted the whole line is searched. */
  readonly column?: number
}

/** List call sites the indexer could not resolve to a declaration, with the gap classification. */
export interface StructgraphUnresolvedRequest extends StructgraphRequestBase {
  readonly operation: 'unresolved'
  /** Restrict sites to this project-relative file or to files under this directory when set. */
  readonly path?: string
  /** Largest number of unresolved sites to return; the store reports whether it truncated. */
  readonly limit: number
}

/** List indexed files, optionally restricted to a subtree or glob pattern. */
export interface StructgraphFilesRequest extends StructgraphRequestBase {
  readonly operation: 'files'
  /** Restrict results to files under this project-relative directory when set. */
  readonly path?: string
  /** Restrict results to paths matching this glob pattern when set. */
  readonly pattern?: string
  /** Largest number of files to return; the store reports whether it truncated. */
  readonly limit: number
}

/**
 * Impact surface for the current workspace changes. With git, changed paths come from the diff;
 * without it, callers supply changed files (or use the index's staleness fallback).
 */
export interface StructgraphChangedRequest extends StructgraphRequestBase {
  readonly operation: 'changed'
  /** Explicit changed paths; when omitted the store derives them (git diff or stale indexed files). */
  readonly files?: readonly string[]
  /** How the changed paths were obtained, echoed by the result. */
  readonly source?: 'git' | 'files'
  /** Optional path filter for the affected declarations. */
  readonly path?: string
  readonly depth: number
  readonly limit: number
}

/** Find tests that depend on a declaration by walking incoming edges from it. */
export interface StructgraphTestsRequest extends StructgraphRequestBase, StructgraphSymbolScope {
  readonly operation: 'tests'
  readonly symbol: string
  readonly depth: number
  readonly limit: number
}

/** Report index size, coverage, and freshness. */
export interface StructgraphStatusRequest extends StructgraphRequestBase {
  readonly operation: 'status'
}

/** A caller's normalized query: one member per {@link StructgraphOperation}. */
export type StructgraphRequest =
  | StructgraphSearchRequest
  | StructgraphNodeRequest
  | StructgraphCallersRequest
  | StructgraphCalleesRequest
  | StructgraphImpactRequest
  | StructgraphTraceRequest
  | StructgraphFilesRequest
  | StructgraphStatusRequest
  | StructgraphOutlineRequest
  | StructgraphSymbolAtRequest
  | StructgraphUnresolvedRequest
  | StructgraphChangedRequest
  | StructgraphTestsRequest

/** Matching declarations, ordered by the store's relevance ranking. */
export interface StructgraphSearchResult {
  readonly kind: 'search'
  /** Matching nodes, most relevant first. */
  readonly nodes: readonly StructgraphNode[]
  /** Matches the store found before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
}

/**
 * One resolved symbol with its immediate neighbourhood. `node` is `null` when no declaration
 * matches OR when the name is ambiguous between equally ranked declarations — in both cases an
 * ordinary answer rather than a failure, and `ambiguous`/`candidates` tell the two apart. A store
 * never breaks a tie by file path: that would send the caller to edit an arbitrary file.
 */
export interface StructgraphNodeResult {
  readonly kind: 'node'
  /** The resolved declaration, or `null` when the name matches nothing or is ambiguous. */
  readonly node: StructgraphNode | null
  /** Declarations that reach {@link node} by one edge. */
  readonly incoming: readonly StructgraphRelation[]
  /** Declarations {@link node} reaches by one edge. */
  readonly outgoing: readonly StructgraphRelation[]
  /** Other declarations sharing the requested name, when the name was ambiguous. */
  readonly alternatives: readonly StructgraphNode[]
  /** Whether the highest-ranked declarations tie, so none of them was chosen. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly StructgraphNode[]
}

/** Callers or callees of one symbol, discriminated by which direction was queried. */
export interface StructgraphRelationsResult {
  readonly kind: 'callers' | 'callees'
  /** The symbol the relations were resolved against, or `null` when nothing matched or the name is ambiguous. */
  readonly subject: StructgraphNode | null
  /** The related declarations with their call sites. */
  readonly relations: readonly StructgraphRelation[]
  /** Relations the store found before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** Whether the subject name is ambiguous; {@link subject} is then `null` and no relations are returned. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly StructgraphNode[]
}

/** One node reached by an impact walk, with the hop distance, edge, call site, and route that reached it. */
export interface StructgraphImpactEntry {
  /** The affected declaration. */
  readonly node: StructgraphNode
  /** Number of hops from the queried symbol; `1` is a direct dependent. */
  readonly distance: number
  /** The relationship kind that reached this node on the shortest walk found. */
  readonly via: string
  /** The edge that reached {@link node} on the shortest walk found. */
  readonly edge: StructgraphEdge
  /** Where {@link edge}'s site sits in the source. */
  readonly site: StructgraphImpactSite
  /**
   * The route from the queried symbol outward to {@link node}: the first hop is the subject and has
   * no edge, every later hop is a declaration that reaches the previous hop, carrying the edge that
   * does so. Hop order is the walk order (subject first), so `path[path.length - 1].node` is {@link node}.
   */
  readonly path: readonly StructgraphTraceHop[]
  /** Whether the affected declaration is test code. Omitted when false. */
  readonly isTest?: boolean
}

/** Everything a change to one symbol can reach, ordered by increasing hop distance. */
export interface StructgraphImpactResult {
  readonly kind: 'impact'
  /** The symbol the walk started from, or `null` when nothing matched or the name is ambiguous. */
  readonly subject: StructgraphNode | null
  /** Affected declarations, nearest first. */
  readonly entries: readonly StructgraphImpactEntry[]
  /** Affected declarations found before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** Whether the subject name is ambiguous; {@link subject} is then `null` and no entries are returned. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly StructgraphNode[]
  /** Production affectors among the returned entries (or all found when unambiguous). */
  readonly productionCount?: number
  /** Test affectors among the returned entries. */
  readonly testCount?: number
}

/** One changed file mapped to indexed declarations. */
export interface StructgraphChangedFile {
  readonly path: string
  /** Whether the file exists in this index; false distinguishes new/untracked/excluded paths. */
  readonly indexed: boolean
  readonly isTest?: boolean
  readonly symbols: readonly StructgraphNode[]
}

/** Impact of the current workspace changes, grouped by test and production entries. */
export interface StructgraphChangedResult {
  readonly kind: 'changed'
  readonly source: 'git' | 'files' | 'staleness'
  /** Changed files in the order supplied or discovered. */
  readonly files: readonly StructgraphChangedFile[]
  /** Affected declarations reached from all changed symbols, nearest first. */
  readonly entries: readonly StructgraphImpactEntry[]
  /** Affected declarations found before applying the request's limit. */
  readonly total: number
  readonly truncated: boolean
  readonly ambiguous: false
  readonly candidates: readonly StructgraphNode[]
  readonly productionCount: number
  readonly testCount: number
}

/** Tests that depend on one declaration, walking the same incoming edges as `impact`. */
export interface StructgraphTestsResult {
  readonly kind: 'tests'
  readonly subject: StructgraphNode | null
  readonly tests: readonly StructgraphImpactEntry[]
  readonly total: number
  readonly truncated: boolean
  readonly ambiguous: boolean
  readonly candidates: readonly StructgraphNode[]
}

/** Directed paths between two symbols; an empty `paths` means no static path was found. */
export interface StructgraphTraceResult {
  readonly kind: 'trace'
  /** The origin declaration, or `null` when nothing matched or the origin name is ambiguous. */
  readonly from: StructgraphNode | null
  /** The destination declaration, or `null` when nothing matched or the destination name is ambiguous. */
  readonly to: StructgraphNode | null
  /** Each path from origin to destination, shortest first. */
  readonly paths: readonly (readonly StructgraphTraceHop[])[]
  /** Whether either end's name is ambiguous; no paths are returned when either is. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations for the origin when its name is ambiguous; empty otherwise. */
  readonly fromCandidates: readonly StructgraphNode[]
  /** The tied highest-ranked declarations for the destination when its name is ambiguous; empty otherwise. */
  readonly toCandidates: readonly StructgraphNode[]
}

/** Every declaration in one file, in source order. */
export interface StructgraphOutlineResult {
  readonly kind: 'outline'
  /** Normalized project-relative path that was outlined. */
  readonly file: string
  /** Declarations in the file (file nodes excluded), ordered by start position, outermost first. */
  readonly nodes: readonly StructgraphNode[]
  /** Declarations the file contains before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
}

/**
 * The innermost declaration containing a source position. `symbol` is `null` when nothing contains
 * the position or when several equally tight declarations tie for innermost; `ambiguous` and
 * `candidates` tell the two apart.
 */
export interface StructgraphSymbolAtResult {
  readonly kind: 'symbol_at'
  /** The innermost declaration containing the position, or `null` when none or ambiguous. */
  readonly symbol: StructgraphNode | null
  /** Whether several declarations tie for innermost at the position. */
  readonly ambiguous: boolean
  /** The tied innermost declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly StructgraphNode[]
}

/** One call site the indexer recorded as unresolved. */
export interface StructgraphUnresolvedSite {
  /** Project-relative file containing the unresolved call. */
  readonly file: string
  /** Name the indexer tried and failed to resolve. */
  readonly name: string
  /** Node id of the calling declaration the site belongs to. */
  readonly source: string
  /** One-based line of the unresolved call, when the indexer recorded one. */
  readonly line?: number
  /** Zero-based column of the unresolved call, when the indexer recorded one. */
  readonly column?: number
  /**
   * True when the call's shape makes a workspace declaration structurally unlikely (a member call
   * without type information, or a bare name imported from a non-workspace module). False means the
   * site looks like a genuine gap in resolution and is worth a text search before trusting an empty
   * callers/callees/impact answer.
   */
  readonly likelyExternal: boolean
}

/**
 * Unresolved call sites recorded by the last indexing run, most likely internal gaps first. This is
 * the read side of the indexer's "favor a missing edge over a wrong one" rule: an empty relation
 * answer is not proof no call exists when sites remain unresolved.
 */
export interface StructgraphUnresolvedResult {
  readonly kind: 'unresolved'
  /** Sites matching the filter, likely-internal gaps first. */
  readonly sites: readonly StructgraphUnresolvedSite[]
  /** Sites matching the filter before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** How many of ALL matching sites look like genuine resolution gaps (ignoring the limit). */
  readonly likelyInternalTotal: number
}

/** Indexed files matching the request's filters. */
export interface StructgraphFilesResult {
  readonly kind: 'files'
  /** Matching files, ordered by path. */
  readonly files: readonly StructgraphFile[]
  /** Matching files found before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** Paths skipped, excluded, or parsed with errors, filtered by the same path/pattern. */
  readonly issues?: readonly StructgraphFileIssue[]
  /** Number of matching issues before applying the request's limit. */
  readonly issueTotal?: number
  /** Whether {@link issueTotal} exceeded the request's limit. */
  readonly issuesTruncated?: boolean
}

/** Index size, language coverage, and the format version the store read. */
export interface StructgraphStatusResult {
  readonly kind: 'status'
  /** Absolute path of the indexed project root. */
  readonly projectRoot: string
  /** Number of indexed files. */
  readonly fileCount: number
  /** Number of graph nodes. */
  readonly nodeCount: number
  /** Number of graph edges. */
  readonly edgeCount: number
  /** Node counts per language, most files first. */
  readonly languages: readonly { readonly language: string; readonly fileCount: number }[]
  /** The on-disk graph format version the store read. */
  readonly formatVersion: number
  /** Epoch milliseconds of the most recent index write, or `null` when nothing is indexed. */
  readonly indexedAt: number | null
  /**
   * Number of indexed files a direct filesystem check found stale since the index was built: modified
   * more recently than the mtime the index recorded for them, or missing entirely. This is what makes
   * an index's age actionable rather than merely displayed — `indexedAt` alone tells a caller how old
   * the graph is, not whether anything has actually drifted from it. A store with no way to check the
   * relevant filesystem reports `0` rather than guessing.
   */
  readonly staleFileCount: number
  /**
   * Whether {@link staleFileCount} stopped short of checking every indexed file and is therefore a
   * lower bound rather than an exact count. A store enforces some such cap so a `status` call against
   * a repository with a very large index stays cheap instead of statting every file it indexed.
   */
  readonly staleFileCountTruncated: boolean
  /** Total skipped/excluded/unreadable/parse-error paths recorded by the last indexing run. */
  readonly fileIssueCount?: number
  /** Per-reason counts for the recorded file issues. */
  readonly fileIssueCounts?: Readonly<Record<string, number>>
}

/**
 * A store's answer: a CLOSED discriminated union whose `kind` matches the requested operation, so
 * consumers `switch` to exhaustiveness and a new operation breaks compilation until handled.
 */
export type StructgraphResult =
  | StructgraphSearchResult
  | StructgraphNodeResult
  | StructgraphRelationsResult
  | StructgraphImpactResult
  | StructgraphTraceResult
  | StructgraphFilesResult
  | StructgraphStatusResult
  | StructgraphOutlineResult
  | StructgraphSymbolAtResult
  | StructgraphUnresolvedResult
  | StructgraphChangedResult
  | StructgraphTestsResult

/** The result member a given request produces, so `query()` narrows without a caller-side cast. */
export type StructgraphResultFor<R extends StructgraphRequest> =
  R extends StructgraphSearchRequest ? StructgraphSearchResult
    : R extends StructgraphNodeRequest ? StructgraphNodeResult
      : R extends StructgraphCallersRequest | StructgraphCalleesRequest ? StructgraphRelationsResult
        : R extends StructgraphImpactRequest ? StructgraphImpactResult
          : R extends StructgraphTraceRequest ? StructgraphTraceResult
            : R extends StructgraphFilesRequest ? StructgraphFilesResult
              : R extends StructgraphOutlineRequest ? StructgraphOutlineResult
                : R extends StructgraphSymbolAtRequest ? StructgraphSymbolAtResult
                  : R extends StructgraphUnresolvedRequest ? StructgraphUnresolvedResult
                    : R extends StructgraphChangedRequest ? StructgraphChangedResult
                      : R extends StructgraphTestsRequest ? StructgraphTestsResult
                        : StructgraphStatusResult

/**
 * A graph store: it owns one on-disk or in-memory index format and answers every operation over it.
 * A store is registered once and serves any project root it recognizes; {@link indexes} reports
 * whether a root is available WITHOUT opening the graph, so the seam can fail a query loudly instead
 * of routing it into a store that has nothing to read.
 */
export interface StructgraphStoreProvider {
  /** Opaque identity reserved at registration; releasing it is the disposer's job. */
  readonly id: StructgraphStoreId
  /**
   * Whether this store has an index for `projectRoot`.
   * @param projectRoot - absolute path of the project root to test.
   * @param signal - aborts the availability check.
   * @returns true when {@link query} can serve this root.
   */
  indexes(projectRoot: string, signal?: AbortSignal): Promise<boolean>
  /**
   * Answer one query against the store's index.
   * @param request - the normalized query, with every bound already resolved by the caller.
   * @param signal - aborts the query.
   * @returns the result member matching `request.operation`.
   */
  query<R extends StructgraphRequest>(request: R, signal?: AbortSignal): Promise<StructgraphResultFor<R>>
}

/** What one indexing run produced, returned to the caller that requested it. */
export interface StructgraphIndexReport {
  /** Absolute path of the project root that was indexed. */
  readonly projectRoot: string
  /** Files parsed and written to the graph. */
  readonly filesIndexed: number
  /**
   * Of {@link filesIndexed}, how many reused the extraction a previous run recorded for them instead
   * of being read and parsed again, because their content had not changed. Reported apart from
   * {@link filesIndexed} because it says how much of this run was incremental work — a run that
   * reports every file reused touched the index without touching the filesystem, while `0` on a
   * workspace that was indexed before means the cache was unusable and everything was parsed. Zero
   * for an indexer that keeps no parse cache.
   */
  readonly filesReused: number
  /** Files skipped before parsing: over the size ceiling, or cut off by the file-count ceiling. */
  readonly filesSkipped: number
  /**
   * Files left out because they are generated output — a `.min.` name, or an average line length past
   * the indexer's threshold — rather than source. Reported separately from {@link filesSkipped}
   * because it describes a decision about what the workspace *is*, not a bound the run hit: a large
   * count here means the workspace commits a build artifact tree, and naming that tree in `exclude` is
   * the cheaper fix. Zero for an indexer that does not detect generated output.
   */
  readonly filesMinified: number
  /** Declaration nodes written. */
  readonly nodeCount: number
  /** Relationship edges written. */
  readonly edgeCount: number
  /**
   * Call sites whose callee could not be resolved to exactly one declaration. This total is dominated,
   * in a typical workspace, by calls that were never real candidates for a workspace edge — a member
   * access with no type information behind its receiver, or a name the calling file imports from
   * somewhere this run's resolution could not follow — alongside genuine gaps. See
   * {@link unresolvedLikelyInternalCount} for the subset worth treating as a gap in the graph.
   */
  readonly unresolvedCount: number
  /**
   * Of {@link unresolvedCount}, the calls that were structurally plausible workspace-internal
   * candidates: a bare, undeclared name, not a member access or an already-imported one. This is the
   * number worth judging index completeness by; {@link unresolvedCount} alone is dominated by noise a
   * type-free resolver was never going to settle.
   */
  readonly unresolvedLikelyInternalCount: number
  /** Node counts per language, most files first. */
  readonly languages: readonly { readonly language: string; readonly fileCount: number }[]
  /** Which extractor(s) this run actually used; absent for an indexer that records no engine data. */
  readonly engine?: IndexEngineUsage
}

/**
 * A graph indexer: it builds or refreshes an on-disk graph for a project root. Indexing is explicit
 * and caller-initiated — a provider never runs itself from {@link StructgraphService.query}, because a
 * multi-minute build does not belong inside a call the model expects to return quickly.
 */
export interface StructgraphIndexer {
  /** Opaque identity reserved at registration; releasing it is the disposer's job. */
  readonly id: StructgraphIndexerId
  /**
   * Whether this indexer can build a graph for `projectRoot`.
   * @param projectRoot - absolute path of the project root to test.
   * @param signal - aborts the check.
   * @returns true when {@link index} can run against this root.
   */
  canIndex(projectRoot: string, signal?: AbortSignal): Promise<boolean>
  /**
   * Build or refresh the graph, replacing whatever was there.
   * @param projectRoot - absolute path of the project root to index.
   * @param signal - aborts the run.
   * @returns a summary of what the run produced.
   */
  index(projectRoot: string, signal?: AbortSignal): Promise<StructgraphIndexReport>
}

/** `ctx.structgraph`: the store registry, the indexer registry, and the query entry point. */
export interface StructgraphService {
  /**
   * Register a graph store.
   * @param provider - the store to publish, carrying an unused branded id.
   * @returns a disposer releasing the reservation; disposed with the calling fiber.
   */
  registerStore(provider: StructgraphStoreProvider): () => void
  /**
   * Register a graph indexer.
   * @param provider - the indexer to publish, carrying an unused branded id.
   * @returns a disposer releasing the reservation; disposed with the calling fiber.
   */
  registerIndexer(provider: StructgraphIndexer): () => void
  /**
   * Whether any registered store already claims `projectRoot`, without opening it. Lets a caller
   * distinguish "not indexed" from "query failed" without catching {@link query}'s error.
   * @param projectRoot - absolute path of the project root to check.
   * @param signal - aborts the check.
   * @returns true when {@link query} can serve this root right now.
   */
  available(projectRoot: string, signal?: AbortSignal): Promise<boolean>
  /**
   * Run the single indexer that claims `projectRoot`.
   * @param projectRoot - absolute path of the project root to index.
   * @param signal - aborts the run.
   * @returns the report the indexer produced.
   */
  index(projectRoot: string, signal?: AbortSignal): Promise<StructgraphIndexReport>
  /**
   * Route one query to the store that indexes `request.projectRoot`.
   * @param request - the normalized query.
   * @param signal - aborts store selection and the query.
   * @returns the result member matching `request.operation`.
   */
  query<R extends StructgraphRequest>(request: R, signal?: AbortSignal): Promise<StructgraphResultFor<R>>
}
