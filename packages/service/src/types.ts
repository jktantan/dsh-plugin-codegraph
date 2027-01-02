/**
 * Codegraph seam vocabulary: the graph records, the normalized request and result unions, and the
 * store-provider contract. Types only — the {@link CodegraphError} taxonomy, the branded-id
 * factories, and the `NODE_KINDS` / `EDGE_KINDS` / `LANGUAGES` vocabulary arrays are runtime and
 * live in `index.ts`.
 *
 * Line numbers are one-based and column numbers zero-based, matching the on-disk graph the reference
 * indexer writes; the model-facing tool owns any other display convention. `kind` and `language` are
 * plain strings rather than closed unions because the graph is read from a durable file written by
 * an independently versioned indexer: a record whose kind this build does not know must still reach
 * the model as data, not fail the query. `NODE_KINDS`, `EDGE_KINDS`, and `LANGUAGES` document the
 * values that format defines today.
 * @module @jktantan/dsh-plugin-codegraph-service/types
 */

import type { CodegraphIndexerId, CodegraphNodeId, CodegraphStoreId } from './brand.ts'
import type { IndexEngineUsage } from './status.ts'
import type { CodegraphScope } from './workspace.ts'
import type { WorkspaceGcResult } from './workspace-store.ts'
import type {
  PinnedWorkspaceGraph,
  SessionScopeEvent,
  SessionScopeInput,
  SessionScopeResolution,
} from './session-scope.ts'

/**
 * One symbol in the graph: a declaration site with its position, modifiers, and documentation. Every
 * field except the optional ones is present for every node the store returns; a store normalizes a
 * missing durable value to the empty array or `false` rather than surfacing null.
 */
export interface CodegraphNode extends CodegraphRootInfo {
  /** Opaque store-assigned identity; pass it back verbatim to follow an edge. */
  readonly id: CodegraphNodeId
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
export interface CodegraphEdge {
  /** Node the relationship originates from. */
  readonly source: CodegraphNodeId
  /** Node the relationship points at. */
  readonly target: CodegraphNodeId
  /** Relationship category, e.g. `calls`, `contains`, `imports`. See `EDGE_KINDS`. */
  readonly kind: string
  /** One-based line of the relationship's site, when the indexer recorded one. */
  readonly line?: number
  /** Zero-based column of the relationship's site, when the indexer recorded one. */
  readonly column?: number
  /** How the indexer derived the edge, e.g. `tree-sitter`, `heuristic`. */
  readonly provenance?: string
  /** Optional structured attributes, e.g. MyBatis certainty/source/mapping provenance. */
  readonly metadata?: Readonly<Record<string, string>>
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
export interface CodegraphRelation {
  /** The node at the far end of {@link edge}. */
  readonly node: CodegraphNode
  /** The earliest-positioned relationship of its kind reaching {@link node}. */
  readonly edge: CodegraphEdge
  /** How many relationships of this kind connect the two nodes; at least 1. */
  readonly siteCount: number
}

/** One indexed file and the extraction outcome recorded for it. */
export interface CodegraphFile extends CodegraphRootInfo {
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
export type CodegraphFileIssueReason =
  | 'excluded'
  | 'unsupported_language'
  | 'too_large'
  | 'max_files'
  | 'minified'
  | 'unreadable'
  | 'parse_error'

/** One path the last indexing run skipped, excluded, or parsed with errors. */
export interface CodegraphFileIssue extends CodegraphRootInfo {
  /** Project-relative file path; directory exclusions end with `/`. */
  readonly path: string
  readonly reason: CodegraphFileIssueReason
  /** Human-readable detail, e.g. which limit or exclude rule applied. */
  readonly detail: string
  /** Whether a graph node exists for this path (true for `parse_error`). */
  readonly indexed: boolean
}

/**
 * One hop of a {@link CodegraphTraceResult} path: the node reached and the edge that reached it. The
 * first hop of every path carries the path's origin node and no edge.
 */
export interface CodegraphTraceHop {
  /** The node this hop reaches. */
  readonly node: CodegraphNode
  /** The edge traversed to reach {@link node}; absent on a path's first hop. */
  readonly edge?: CodegraphEdge
}

/**
 * Where an impact edge's site sits in the source: the file that declares the edge's source (the
 * dependent that was reached), plus the edge's recorded line and column when the indexer captured them.
 */
export interface CodegraphImpactSite {
  /** Project-relative file of the edge's source declaration — the dependent that was reached. */
  readonly file: string
  /** Workspace root provenance of {@link file} in a schema-v5 graph. */
  readonly rootId?: string
  readonly rootLabel?: string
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
export type CodegraphOperation =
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
  | 'overview'
  | 'review'
  | 'explain'
  | 'mapping'
  | 'config'

/**
 * Fields every request carries. `projectRoot` selects which indexed project the query runs against
 * and is always caller-supplied: a store never falls back to a process working directory.
 */
export interface CodegraphRequestBase {
  /** Absolute path of a one-root target (compatibility alias for roots: [projectRoot]). */
  readonly projectRoot?: string
  /** Root set of the graph target; normalized by the service into a scope. Mutually exclusive with projectRoot. */
  readonly roots?: readonly string[]
  /** Optional rootId or unique root label filter/locator inside a workspace graph. */
  readonly root?: string
  /** Normalized scope attached by the service (providers rely on it). */
  readonly scope?: CodegraphScope
}

/**
 * Optional location restriction shared by the symbol-taking requests. A value names either one
 * project-relative file or a project-relative directory: the lookup considers the file itself and
 * every file beneath the directory. It narrows candidates BEFORE name ranking, so restricting to a
 * file whose declaration shares its name with another file's picks that declaration instead of
 * reporting ambiguity. Omit it to search the whole index.
 */
export interface CodegraphSymbolScope {
  /** Project-relative file, or directory prefix, to restrict the lookup to. */
  readonly path?: string
}

/** Find declarations whose name, qualified name, documentation, or signature matches `query`. */
export interface CodegraphSearchRequest extends CodegraphRequestBase {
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
export interface CodegraphNodeRequest extends CodegraphRequestBase, CodegraphSymbolScope {
  readonly operation: 'node'
  /** Simple or qualified name to resolve. */
  readonly symbol: string
  /** Largest number of related nodes to return on each side of the resolved symbol. */
  readonly limit: number
}

/** Find the declarations that call `symbol`. */
export interface CodegraphCallersRequest extends CodegraphRequestBase, CodegraphSymbolScope {
  readonly operation: 'callers'
  /** Simple or qualified name of the called symbol. */
  readonly symbol: string
  /** Largest number of callers to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Find the declarations `symbol` calls. */
export interface CodegraphCalleesRequest extends CodegraphRequestBase, CodegraphSymbolScope {
  readonly operation: 'callees'
  /** Simple or qualified name of the calling symbol. */
  readonly symbol: string
  /** Largest number of callees to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Walk incoming edges transitively to enumerate what a change to `symbol` can reach. */
export interface CodegraphImpactRequest extends CodegraphRequestBase, CodegraphSymbolScope {
  readonly operation: 'impact'
  /** Simple or qualified name of the symbol being changed. */
  readonly symbol: string
  /** Largest number of edge hops to traverse outward from the symbol. */
  readonly depth: number
  /** Largest number of affected nodes to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Find directed paths from one symbol to another through the call and containment graph. */
export interface CodegraphTraceRequest extends CodegraphRequestBase, CodegraphSymbolScope {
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
export interface CodegraphOutlineRequest extends CodegraphRequestBase {
  readonly operation: 'outline'
  /** Project-relative path of the file to outline. */
  readonly file: string
  /** Largest number of declarations to return; the store reports whether it truncated. */
  readonly limit: number
}

/** Resolve the innermost declaration whose source range contains a file position. */
export interface CodegraphSymbolAtRequest extends CodegraphRequestBase {
  readonly operation: 'symbol_at'
  /** Project-relative path of the file containing the position. */
  readonly file: string
  /** One-based line of the position. */
  readonly line: number
  /** Zero-based column of the position; when omitted the whole line is searched. */
  readonly column?: number
}

/** List call sites the indexer could not resolve to a declaration, with the gap classification. */
export interface CodegraphUnresolvedRequest extends CodegraphRequestBase {
  readonly operation: 'unresolved'
  /** Restrict sites to this project-relative file or to files under this directory when set. */
  readonly path?: string
  /** Largest number of unresolved sites to return; the store reports whether it truncated. */
  readonly limit: number
}

/** List indexed files, optionally restricted to a subtree or glob pattern. */
export interface CodegraphFilesRequest extends CodegraphRequestBase {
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
export interface CodegraphChangedRequest extends CodegraphRequestBase {
  readonly operation: 'changed'
  /** Explicit changed paths; when omitted the store derives them (git diff or stale indexed files). */
  readonly files?: readonly string[]
  /** Per-root changed paths in a schema-v5 workspace graph; mutually exclusive with {@link files}. */
  readonly workspaceFiles?: readonly CodegraphWorkspaceChangedFile[]
  /** How the changed paths were obtained, echoed by the result. */
  readonly source?: 'git' | 'files'
  /** Optional path filter for the affected declarations. */
  readonly path?: string
  readonly depth: number
  readonly limit: number
}

/** One inclusive, one-based new-side line span from a zero-context unified-diff hunk. */
export interface CodegraphReviewSpan {
  readonly start: number
  readonly end: number
}

/** One changed file and the new-side line spans whose declarations the review should inspect. */
export interface CodegraphReviewFile {
  readonly path: string
  readonly spans: readonly CodegraphReviewSpan[]
}

/** One workspace-root-scoped changed file in a schema-v5 changed request. */
export interface CodegraphWorkspaceChangedFile {
  readonly rootId: string
  readonly path: string
  readonly spans?: readonly CodegraphReviewSpan[]
}

/**
 * Review context for changed hunks: only declarations intersecting the supplied new-side spans,
 * their direct production callers, reachable indexed tests and a compact risk summary. The diff
 * parser and its fallback live in the tool; this request is the precise hunk-derived path.
 */
export interface CodegraphReviewRequest extends CodegraphRequestBase {
  readonly operation: 'review'
  /** Changed files with their hunk-derived new-side spans; files with no spans match no symbols. Required for single-root requests. */
  readonly files?: readonly CodegraphReviewFile[]
  /** Per-root changed files with spans in a schema-v5 workspace graph. */
  readonly workspaceFiles?: readonly (CodegraphReviewFile & { readonly rootId: string })[]
  /** Optional path filter for files and affected declarations. */
  readonly path?: string
  readonly depth: number
  /** Cap for direct production callers and for reachable tests, independently. */
  readonly limit: number
}

/** Find tests that depend on a declaration by walking incoming edges from it. */
export interface CodegraphTestsRequest extends CodegraphRequestBase, CodegraphSymbolScope {
  readonly operation: 'tests'
  readonly symbol: string
  readonly depth: number
  readonly limit: number
}

/**
 * One compact, read-only symbol briefing: the resolved declaration, direct production and test
 * callers/callees (each capped independently), indexed reachable tests and the same graph-only risk
 * summary as impact/tests. A store computes every part from one resolution and one reverse walk.
 */
export interface CodegraphExplainRequest extends CodegraphRequestBase, CodegraphSymbolScope {
  readonly operation: 'explain'
  /** Simple or qualified name to resolve. */
  readonly symbol: string
  /** Largest number of declarations returned per caller/callee/test list. */
  readonly limit: number
  /** Largest number of incoming hops walked for reachable tests and risk. */
  readonly depth: number
}

/**
 * SQL dialect used to interpret one database group's sources. `generic` is the conservative
 * cross-dialect subset used for sources that no routing rule matches.
 */
export type SqlDialect = 'mysql' | 'postgres' | 'generic'

/**
 * Read-only MyBatis data mapping report: tables and their SQL columns joined to mapped entity
 * fields, plus diagnostic issues and recorded extraction gaps. It never modifies a source file.
 */
export interface CodegraphMappingRequest extends CodegraphRequestBase {
  readonly operation: 'mapping'
  /** Optional table, column, or entity name to narrow the report; omitted reports every table. */
  readonly symbol?: string
  /** Optional logical database group to narrow tables, issues and gaps; omitted reports every group. */
  readonly database?: string
  /** Largest number of tables returned. */
  readonly limit: number
}

/**
 * Read-only Spring configuration facts: YAML key definitions, trusted Java binding sites,
 * unmatched references and extraction gaps. No configuration values are stored or returned.
 */
export interface CodegraphConfigRequest extends CodegraphRequestBase {
  readonly operation: 'config'
  /** Exact key, or a complete segment/index prefix when it ends at a segment boundary. */
  readonly key?: string
  /** Restrict to project-relative file or directory; keys retain all their definitions. */
  readonly path?: string
  /** Largest number of rows returned independently by each top-level list. */
  readonly limit: number
}

/**
 * Read-only architecture overview aggregated from the resolved graph. Module figures are directory
 * groupings, not architectural boundaries; every dependency count is a count of resolved edges and
 * a missing edge is never evidence that no dependency exists.
 */
export interface CodegraphOverviewRequest extends CodegraphRequestBase {
  readonly operation: 'overview'
  /** Include test files and declarations in the module and hub figures. Defaults to production only. */
  readonly includeTests?: boolean
  /** Largest number of modules and of hubs to return; each list reports its own total and truncation. */
  readonly limit: number
}

/** Report index size, coverage, and freshness. */
export interface CodegraphStatusRequest extends CodegraphRequestBase {
  readonly operation: 'status'
}

/** A caller's normalized query: one member per {@link CodegraphOperation}. */
export type CodegraphRequest =
  | CodegraphSearchRequest
  | CodegraphNodeRequest
  | CodegraphCallersRequest
  | CodegraphCalleesRequest
  | CodegraphImpactRequest
  | CodegraphTraceRequest
  | CodegraphFilesRequest
  | CodegraphStatusRequest
  | CodegraphOutlineRequest
  | CodegraphSymbolAtRequest
  | CodegraphUnresolvedRequest
  | CodegraphChangedRequest
  | CodegraphTestsRequest
  | CodegraphOverviewRequest
  | CodegraphReviewRequest
  | CodegraphExplainRequest
  | CodegraphMappingRequest
  | CodegraphConfigRequest

/** Matching declarations, ordered by the store's relevance ranking. */
export interface CodegraphSearchResult extends CodegraphScopedResult {
  readonly kind: 'search'
  /** Matching nodes, most relevant first. */
  readonly nodes: readonly CodegraphNode[]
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
export interface CodegraphNodeResult extends CodegraphScopedResult {
  readonly kind: 'node'
  /** The resolved declaration, or `null` when the name matches nothing or is ambiguous. */
  readonly node: CodegraphNode | null
  /** Declarations that reach {@link node} by one edge. */
  readonly incoming: readonly CodegraphRelation[]
  /** Declarations {@link node} reaches by one edge. */
  readonly outgoing: readonly CodegraphRelation[]
  /** Other declarations sharing the requested name, when the name was ambiguous. */
  readonly alternatives: readonly CodegraphNode[]
  /** Whether the highest-ranked declarations tie, so none of them was chosen. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly CodegraphNode[]
}

/** Callers or callees of one symbol, discriminated by which direction was queried. */
export interface CodegraphRelationsResult extends CodegraphScopedResult {
  readonly kind: 'callers' | 'callees'
  /** The symbol the relations were resolved against, or `null` when nothing matched or the name is ambiguous. */
  readonly subject: CodegraphNode | null
  /** The related declarations with their call sites. */
  readonly relations: readonly CodegraphRelation[]
  /** Relations the store found before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** Whether the subject name is ambiguous; {@link subject} is then `null` and no relations are returned. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly CodegraphNode[]
}

/** One node reached by an impact walk, with the hop distance, edge, call site, and route that reached it. */
export interface CodegraphImpactEntry {
  /** The affected declaration. */
  readonly node: CodegraphNode
  /** Number of hops from the queried symbol; `1` is a direct dependent. */
  readonly distance: number
  /** The relationship kind that reached this node on the shortest walk found. */
  readonly via: string
  /** The edge that reached {@link node} on the shortest walk found. */
  readonly edge: CodegraphEdge
  /** Where {@link edge}'s site sits in the source. */
  readonly site: CodegraphImpactSite
  /**
   * The route from the queried symbol outward to {@link node}: the first hop is the subject and has
   * no edge, every later hop is a declaration that reaches the previous hop, carrying the edge that
   * does so. Hop order is the walk order (subject first), so `path[path.length - 1].node` is {@link node}.
   */
  readonly path: readonly CodegraphTraceHop[]
  /** Whether the affected declaration is test code. Omitted when false. */
  readonly isTest?: boolean
}

/**
 * Compact graph-only risk and test-gap facts for an impact, changed or tests answer. Every count is
 * a lower bound on the indexed graph: dynamic calls and unresolved sites can hide edges. Test
 * fields are `null` when the graph lacks both test metadata tables, never a fabricated zero.
 */
export interface CodegraphRisk {
  /** Whether the graph carries both test_files and test_nodes metadata. */
  readonly testMetadata: boolean
  /** Whether the subject declaration is exported; present on impact and tests answers. */
  readonly exported?: boolean
  /** Production dependents at distance one, before the request limit; null without test metadata. */
  readonly directProduction: number | null
  /** Production dependents farther than one hop, before the request limit; null without test metadata. */
  readonly transitiveProduction: number | null
  /** Distinct indexed tests reaching the subject within depth; null without test metadata. */
  readonly indexedTests: number | null
  /** Those indexed tests at distance one; null without test metadata. */
  readonly directTests: number | null
  /** Those indexed tests farther than one hop; null without test metadata. */
  readonly transitiveTests: number | null
  /** Direct production callers for which a bounded walk found no indexed test; null without metadata. */
  readonly directCallersWithoutIndexedTest: number | null
  /** Direct production callers whose test walk completed within budget (a lower bound on checked). */
  readonly directCallersChecked: number
  /** Whether the main walk or a direct-caller test walk hit its traversal budget. */
  readonly walkExhausted: boolean
  /** Graph-wide unresolved sites that look internal; null when the graph has no unresolved_refs table. */
  readonly unresolvedLikelyInternal: number | null
  /** Changed indexed declarations, including tests; present on changed answers. */
  readonly changedSymbols?: number
  /** Exported changed declarations; present on changed answers. */
  readonly changedExported?: number
  /** Non-test changed declarations; null without test metadata. Present on changed answers. */
  readonly changedProductionSymbols?: number | null
  /** Non-test changed declarations with no indexed test reaching them within depth; null without metadata. */
  readonly symbolsWithoutIndexedTest?: number | null
}

/** Everything a change to one symbol can reach, ordered by increasing hop distance. */
export interface CodegraphImpactResult extends CodegraphScopedResult {
  readonly kind: 'impact'
  /** The symbol the walk started from, or `null` when nothing matched or the name is ambiguous. */
  readonly subject: CodegraphNode | null
  /** Affected declarations, nearest first. */
  readonly entries: readonly CodegraphImpactEntry[]
  /** Affected declarations found before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** Whether the subject name is ambiguous; {@link subject} is then `null` and no entries are returned. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly CodegraphNode[]
  /** Production affectors among all found entries, after any path filter and before the request limit. */
  readonly productionCount?: number
  /** Test affectors among all found entries, after any path filter and before the request limit. */
  readonly testCount?: number
  /** Compact graph-only risk facts; omitted when no subject matched or the name is ambiguous. */
  readonly risk?: CodegraphRisk
}

/** One changed file mapped to indexed declarations. */
export interface CodegraphChangedFile extends CodegraphRootInfo {
  readonly path: string
  /** Whether the file exists in this index; false distinguishes new/untracked/excluded paths. */
  readonly indexed: boolean
  readonly isTest?: boolean
  readonly symbols: readonly CodegraphNode[]
}

/** Impact of the current workspace changes, grouped by test and production entries. */
export interface CodegraphChangedResult extends CodegraphScopedResult {
  readonly kind: 'changed'
  readonly source: 'git' | 'files' | 'staleness'
  /** Changed files in the order supplied or discovered. */
  readonly files: readonly CodegraphChangedFile[]
  /** Affected declarations reached from all changed symbols, nearest first. */
  readonly entries: readonly CodegraphImpactEntry[]
  /** Affected declarations found before applying the request's limit. */
  readonly total: number
  readonly truncated: boolean
  readonly ambiguous: false
  readonly candidates: readonly CodegraphNode[]
  /** Production affectors among all filtered entries, before the request limit. */
  readonly productionCount: number
  /** Test affectors among all filtered entries, before the request limit. */
  readonly testCount: number
  /** Compact graph-only risk facts, computed before the request limit and after any path filter. */
  readonly risk?: CodegraphRisk
}

/** One changed file with only the declarations that intersect its changed hunks. */
export interface CodegraphReviewFileResult extends CodegraphRootInfo {
  readonly path: string
  readonly indexed: boolean
  readonly isTest?: boolean
  /** Declarations whose line range intersects at least one supplied span. */
  readonly symbols: readonly CodegraphNode[]
  readonly spans: readonly CodegraphReviewSpan[]
}

/** Diff-aware review facts. `entries` are direct production callers; `tests` are reachable tests. */
export interface CodegraphReviewResult extends CodegraphScopedResult {
  readonly kind: 'review'
  readonly files: readonly CodegraphReviewFileResult[]
  /** Direct production callers (distance 1), capped by the request limit. */
  readonly entries: readonly CodegraphImpactEntry[]
  readonly total: number
  readonly truncated: boolean
  /** Indexed tests reachable from any matched declaration within the searched depth. */
  readonly tests: readonly CodegraphImpactEntry[]
  readonly testsTotal: number
  readonly testsTruncated: boolean
  /** Direct production callers (distance 1) among all filtered declarations, before the request limit. */
  readonly productionCount: number
  /** Indexed tests reachable from any matched declaration, before the request limit. */
  readonly testCount: number
  /** Risk across all matched declarations, computed after any path filter and before limits. */
  readonly risk: CodegraphRisk
}

/** Tests that depend on one declaration, walking the same incoming edges as `impact`. */
export interface CodegraphTestsResult extends CodegraphScopedResult {
  readonly kind: 'tests'
  readonly subject: CodegraphNode | null
  readonly tests: readonly CodegraphImpactEntry[]
  readonly total: number
  readonly truncated: boolean
  readonly ambiguous: boolean
  readonly candidates: readonly CodegraphNode[]
  /** Compact graph-only risk facts; omitted when no subject matched or the name is ambiguous. */
  readonly risk?: CodegraphRisk
}

/**
 * A compact symbol briefing assembled by the store from existing query vocabulary. `callers` and
 * `callees` are production-only when test metadata exists; without it they are all direct callers
 * and `testCallers`/`testCallees` are `null` (unknown), never an empty list that claims there are none.
 * `tests` is likewise `null` when the graph lacks test metadata. No source bytes are read here.
 */
export interface CodegraphExplainResult extends CodegraphScopedResult {
  readonly kind: 'explain'
  readonly subject: CodegraphNode | null
  readonly ambiguous: boolean
  readonly candidates: readonly CodegraphNode[]
  /** Whether test_nodes and test_files are both present; false makes every test-derived field unknown. */
  readonly testMetadata: boolean
  /** Direct production callers (all callers when test metadata is absent), capped by the limit. */
  readonly callers: readonly CodegraphRelation[]
  readonly callersTotal: number
  /** Direct test callers; `null` when test metadata is absent. */
  readonly testCallers: readonly CodegraphRelation[] | null
  readonly testCallersTotal: number | null
  /** Direct production callees (all callees when test metadata is absent), capped by the limit. */
  readonly callees: readonly CodegraphRelation[]
  readonly calleesTotal: number
  /** Direct test callees; `null` when test metadata is absent. */
  readonly testCallees: readonly CodegraphRelation[] | null
  readonly testCalleesTotal: number | null
  /** Indexed tests reachable within the searched depth; `null` when test metadata is absent. */
  readonly tests: readonly CodegraphImpactEntry[] | null
  readonly testsTotal: number | null
  readonly testsTruncated: boolean | null
  /** Compact graph-only risk facts; omitted when no subject matched or the name is ambiguous. */
  readonly risk?: CodegraphRisk
}

/** One entity field mapped to a SQL column. */
export interface CodegraphColumnFieldMapping {
  readonly fieldId: CodegraphNodeId
  readonly fieldName: string
  readonly qualifiedName: string
  readonly filePath: string
  readonly line: number
  /** How the mapping was derived: annotation, convention, or resultMap. */
  readonly source: string
  /** Workspace root provenance in a schema-v5 graph. */
  readonly rootId?: string
  readonly rootLabel?: string
}

/** One SQL column and every mapped entity field. */
export interface CodegraphColumnMapping {
  readonly column: string
  readonly columnId: CodegraphNodeId
  /** Whether standalone SQL DDL or migration declared the column. */
  readonly hasDdl: boolean
  readonly fields: readonly CodegraphColumnFieldMapping[]
}

/** One entity class mapped to a SQL table. */
export interface CodegraphTableEntityMapping {
  readonly entityId: CodegraphNodeId
  readonly entityName: string
  readonly qualifiedName: string
  readonly filePath: string
  readonly line: number
  /** How the mapping was derived: annotation or convention. */
  readonly source: string
  /** Workspace root provenance in a schema-v5 graph. */
  readonly rootId?: string
  readonly rootLabel?: string
}

/** One SQL table with its mapped entities and columns. */
export interface CodegraphTableMapping {
  readonly tableId: CodegraphNodeId
  /** Logical database group parsed from the namespaced table node id. */
  readonly database: string
  readonly table: string
  readonly entities: readonly CodegraphTableEntityMapping[]
  readonly columns: readonly CodegraphColumnMapping[]
}

/** One mapping diagnostic or recorded MyBatis extraction gap. */
export interface CodegraphMappingGap {
  readonly kind: string
  /** Logical database group the gap belongs to, when known. */
  readonly database?: string
  /** SQL dialect of the database group, when known. */
  readonly dialect?: SqlDialect
  /** Related SQL table, when known. */
  readonly table?: string
  /** Related SQL column, when known. */
  readonly column?: string
  /** Project-relative source file, when the gap belongs to one. */
  readonly filePath?: string
  readonly line?: number
  /** Related source symbol (method, entity, fragment), when known. */
  readonly symbol?: string
  readonly detail: string
  /** Workspace root provenance when the gap belongs to one root (v5 graphs only). */
  readonly rootId?: string
  readonly rootLabel?: string
}

/** The ten allowed extraction-gap kinds for the Spring configuration bridge. */
export type CodegraphConfigGapKind =
  | 'config_start_file_skipped'
  | 'config_import_unsupported'
  | 'config_import_outside_workspace'
  | 'config_import_missing'
  | 'config_import_excluded'
  | 'config_limit_exceeded'
  | 'yaml_parse_error'
  | 'yaml_unsupported_construct'
  | 'config_binding_unsupported'
  | 'config_placeholder_unsupported'

/** Where a Spring configuration source entered discovery. */
export interface CodegraphConfigSourceOrigin {
  readonly kind: 'start' | 'import' | 'location' | 'additional-location'
  readonly declaredBy?: {
    readonly filePath: string
    readonly line: number
    readonly column: number
  }
}

/** One YAML source read or attempted by configuration discovery. */
export interface CodegraphConfigSource extends CodegraphRootInfo {
  readonly path: string
  readonly origins: readonly CodegraphConfigSourceOrigin[]
  readonly status: 'indexed' | 'partial' | 'failed'
}

/** One YAML key definition position; never carries the configured value. */
export interface CodegraphConfigDefinition extends CodegraphRootInfo {
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly document: number
  readonly fileProfile?: string
  readonly onProfile?: readonly string[]
}

/** One resolved Java binding site for a configuration key. */
export interface CodegraphConfigBinding extends CodegraphRootInfo {
  readonly source: CodegraphNode
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly bindingKind: 'value' | 'configuration-properties'
  readonly match: 'exact' | 'prefix'
  readonly lookup: string
}

/** One configuration key with every definition and matched Java binding. */
export interface CodegraphConfigKey extends CodegraphRootInfo {
  readonly key: string
  readonly node: CodegraphNode
  readonly definitions: readonly CodegraphConfigDefinition[]
  readonly bindings: readonly CodegraphConfigBinding[]
}

/** A valid Java binding whose lookup matched no configuration key. */
export interface CodegraphUnmatchedConfigReference extends CodegraphRootInfo {
  readonly source: CodegraphNode
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly bindingKind: 'value' | 'configuration-properties'
  readonly lookup: string
}

/** One recorded Spring configuration extraction gap. */
export interface CodegraphConfigGap extends CodegraphRootInfo {
  readonly kind: CodegraphConfigGapKind
  readonly filePath?: string
  readonly line?: number
  readonly column?: number
  readonly detail: string
}

/** The Spring configuration report, with four independently bounded top-level lists. */
export interface CodegraphConfigResult extends CodegraphScopedResult {
  readonly kind: 'config'
  readonly available: boolean
  readonly reason?: 'config-not-indexed'
  readonly coverage?: 'complete' | 'partial'
  readonly key?: string
  readonly path?: string
  readonly sources: readonly CodegraphConfigSource[]
  readonly totalSources: number
  readonly sourcesTruncated: boolean
  readonly keys: readonly CodegraphConfigKey[]
  readonly totalKeys: number
  readonly truncated: boolean
  readonly unmatchedReferences: readonly CodegraphUnmatchedConfigReference[]
  readonly totalUnmatchedReferences: number
  readonly unmatchedReferencesTruncated: boolean
  readonly gaps: readonly CodegraphConfigGap[]
  readonly totalGaps: number
  readonly gapsTruncated: boolean
}

/** The mapping report; read-only and bounded in table count. */
export interface CodegraphMappingResult extends CodegraphScopedResult {
  readonly kind: 'mapping'
  /** Normalized symbol filter, or omitted when reporting every table. */
  readonly symbol?: string
  /** Normalized database filter echoed from the request, or omitted when reporting every group. */
  readonly database?: string
  readonly tables: readonly CodegraphTableMapping[]
  /** Matching tables before applying the limit. */
  readonly totalTables: number
  readonly truncated: boolean
  /** Mapping diagnostics: SQL columns lacking an entity field, entity columns lacking DDL. */
  readonly issues: readonly CodegraphMappingGap[]
  /** Extraction gaps recorded by the MyBatis indexer (dynamic tables, constants, unknown fragments). */
  readonly gaps: readonly CodegraphMappingGap[]
}

/** Directed paths between two symbols; an empty `paths` means no static path was found. */
export interface CodegraphTraceResult extends CodegraphScopedResult {
  readonly kind: 'trace'
  /** The origin declaration, or `null` when nothing matched or the origin name is ambiguous. */
  readonly from: CodegraphNode | null
  /** The destination declaration, or `null` when nothing matched or the destination name is ambiguous. */
  readonly to: CodegraphNode | null
  /** Each path from origin to destination, shortest first. */
  readonly paths: readonly (readonly CodegraphTraceHop[])[]
  /**
   * Number of paths produced by the traversal. This is the complete count when
   * `pathsTruncated` is false and a lower bound when a traversal budget stopped the sweep early.
   * Output-budget trimming may subsequently reduce `paths` without changing this count.
   */
  readonly pathsTotal?: number
  /**
   * True when a graph traversal budget (node discoveries or inspected edge rows) stopped the sweep
   * before it settled every shortest route below the requested `maxPaths`. It is not the
   * output-budget flag; that is `truncated` alongside `truncated_by`/`budget_omitted`.
   */
  readonly pathsTruncated?: boolean
  /** Whether either end's name is ambiguous; no paths are returned when either is. */
  readonly ambiguous: boolean
  /** The tied highest-ranked declarations for the origin when its name is ambiguous; empty otherwise. */
  readonly fromCandidates: readonly CodegraphNode[]
  /** The tied highest-ranked declarations for the destination when its name is ambiguous; empty otherwise. */
  readonly toCandidates: readonly CodegraphNode[]
}

/** Every declaration in one file, in source order. */
export interface CodegraphOutlineResult extends CodegraphScopedResult, CodegraphRootInfo {
  readonly kind: 'outline'
  /** Normalized project-relative path that was outlined. */
  readonly file: string
  /** Declarations in the file (file nodes excluded), ordered by start position, outermost first. */
  readonly nodes: readonly CodegraphNode[]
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
export interface CodegraphSymbolAtResult extends CodegraphScopedResult {
  readonly kind: 'symbol_at'
  /** The innermost declaration containing the position, or `null` when none or ambiguous. */
  readonly symbol: CodegraphNode | null
  /** Whether several declarations tie for innermost at the position. */
  readonly ambiguous: boolean
  /** The tied innermost declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: readonly CodegraphNode[]
}

/** One call site the indexer recorded as unresolved. */
export interface CodegraphUnresolvedSite extends CodegraphRootInfo {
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
export interface CodegraphUnresolvedResult extends CodegraphScopedResult {
  readonly kind: 'unresolved'
  /** Sites matching the filter, likely-internal gaps first. */
  readonly sites: readonly CodegraphUnresolvedSite[]
  /** Sites matching the filter before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** How many of ALL matching sites look like genuine resolution gaps (ignoring the limit). */
  readonly likelyInternalTotal: number
}

/** Indexed files matching the request's filters. */
export interface CodegraphFilesResult extends CodegraphScopedResult {
  readonly kind: 'files'
  /** Matching files, ordered by path. */
  readonly files: readonly CodegraphFile[]
  /** Matching files found before applying the request's limit. */
  readonly total: number
  /** Whether {@link total} exceeded the request's limit. */
  readonly truncated: boolean
  /** Paths skipped, excluded, or parsed with errors, filtered by the same path/pattern. */
  readonly issues?: readonly CodegraphFileIssue[]
  /** Number of matching issues before applying the request's limit. */
  readonly issueTotal?: number
  /** Whether {@link issueTotal} exceeded the request's limit. */
  readonly issuesTruncated?: boolean
}

/** Index size, language coverage, and the format version the store read. */
export interface CodegraphStatusResult extends CodegraphScopedResult {
  readonly kind: 'status'
  /** False only when a workspace graph has not been built yet; classic v4 status always answers with an index. */
  readonly indexed?: boolean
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

/** One directory-grouped module in the overview, with resolved cross-module edge counts. */
export interface CodegraphOverviewModule {
  /** Directory grouping derived from file paths (for example `packages/tool`); `.` is the repository root. */
  readonly module: string
  /** Workspace root provenance for a schema-v5 module; omitted for single-root graphs. */
  readonly rootId?: string
  readonly rootLabel?: string
  /** Indexed files in the module within the chosen scope. */
  readonly files: number
  /** Indexed non-file declarations in the module within the chosen scope. */
  readonly symbols: number
  /** Declarations marked exported by the indexer. */
  readonly exported: number
  /** Resolved calls from this module to a different module. */
  readonly outCalls: number
  /** Resolved import edges from this module to a different module. */
  readonly outImports: number
  /** Resolved references edges from this module to a different module. */
  readonly outReferences: number
  /** Resolved type_of edges from this module to a different module. */
  readonly outTypeOf: number
  /** Other resolved edge kinds (for example instantiates, extends, implements) leaving this module. */
  readonly outOther: number
  /** Resolved calls into this module from a different module. */
  readonly inCalls: number
  /** Resolved import edges into this module from a different module. */
  readonly inImports: number
  /** Resolved references edges into this module from a different module. */
  readonly inReferences: number
  /** Resolved type_of edges into this module from a different module. */
  readonly inTypeOf: number
  /** Other resolved edge kinds entering this module from a different module. */
  readonly inOther: number
}

/** One non-file declaration ranked by resolved incoming edges within the chosen scope. */
export interface CodegraphOverviewHub {
  readonly name: string
  readonly qualifiedName: string
  readonly kind: string
  readonly filePath: string
  /** One-based start line of the declaration. */
  readonly startLine: number
  readonly exported: boolean
  /** True only when the graph marks this node as test code; omitted otherwise. */
  readonly isTest?: boolean
  /** Resolved non-contains edges into this symbol whose source is in scope. */
  readonly incoming: number
  /** The calls subset of {@link incoming}. */
  readonly incomingCalls: number
  /** Resolved non-contains edges from this symbol whose target is in scope. */
  readonly outgoing: number
  /** Workspace root provenance for a schema-v5 hub; omitted for single-root graphs and global SQL nodes. */
  readonly rootId?: string
  readonly rootLabel?: string
}

/** Test presence clues from the graph's own test metadata, never a coverage measurement. */
export interface CodegraphOverviewTests {
  /** Indexed test files (test_files paths present in files). */
  readonly files: number
  /** Indexed test declarations (test_nodes joined to nodes, excluding file nodes). */
  readonly symbols: number
  /** Distinct production symbols targeted by resolved non-contains edges from test nodes. */
  readonly productionTargets: number
  /** Number of those resolved test-to-production edges. */
  readonly edges: number
}

/**
 * Read-only architecture overview. `symbolScope: 'production'` excludes test metadata when the graph
 * records it; a graph without test metadata honestly reports `symbolScope: 'all'` and `tests: null`.
 * `scope` is always the standard graph scope, never the symbol filter.
 * Every dependency figure counts resolved edges only: missing edges, dynamic calls and unparsed files
 * are not evidence of absent dependencies, dead code, or absent tests.
 */
export interface CodegraphOverviewResult {
  readonly kind: 'overview'
  /** Whether the graph carries both test_files and test_nodes metadata. */
  readonly testMetadata: boolean
  /** Standard graph scope carrying graphId, roots, partial and legacy coverage. */
  readonly scope: CodegraphScopeInfo
  /** `production` when test code was excluded from modules/hubs; `all` when included or indistinguishable. */
  readonly symbolScope: 'production' | 'all'
  /** @deprecated Compatibility alias of {@link scope}; new consumers read `scope`. */
  readonly workspaceScope?: CodegraphScopeInfo
  /** The single root a workspace overview was restricted to; omitted when all roots are included. */
  readonly root?: { readonly rootId: string; readonly rootLabel: string }
  /** Edges touching the selected root but crossing into another root or a global node, excluded from its internal counts. */
  readonly crossRootEdgesExcluded?: number
  /** Total indexed files before any scope filter. */
  readonly graphFiles: number
  /** Total indexed nodes before any scope filter. */
  readonly graphNodes: number
  /** Total indexed edges before any scope filter. */
  readonly graphEdges: number
  /** Indexed files in scope. */
  readonly files: number
  /** Indexed non-file declarations in scope. */
  readonly symbols: number
  /** Declarations in scope marked exported by the indexer. */
  readonly exported: number
  /** Modules grouped by root (label ascending, id fallback, global last), then symbol count descending, then module ascending, capped at {@link limit}. */
  readonly modules: readonly CodegraphOverviewModule[]
  /** Number of modules in scope before applying {@link limit}. */
  readonly moduleTotal: number
  /** Whether {@link moduleTotal} exceeded the returned modules. */
  readonly modulesTruncated: boolean
  /** Hubs in scope, ordered by incoming descending, incomingCalls descending, qualifiedName ascending. */
  readonly hubs: readonly CodegraphOverviewHub[]
  /** Number of non-file declarations in scope before applying {@link limit}. */
  readonly hubTotal: number
  /** Whether {@link hubTotal} exceeded the returned hubs. */
  readonly hubsTruncated: boolean
  /** The limit applied independently to modules and hubs. */
  readonly limit: number
  /** All unresolved call sites in the graph; `null` when the graph has no unresolved_refs table. */
  readonly unresolvedTotal: number | null
  /** Unresolved sites that look like genuine internal gaps; `null` when the table is absent. */
  readonly unresolvedLikelyInternal: number | null
  /** Test presence clues; `null` when the graph lacks test metadata. */
  readonly tests: CodegraphOverviewTests | null
}

/**
 * A store's answer: a CLOSED discriminated union whose `kind` matches the requested operation, so
 * consumers `switch` to exhaustiveness and a new operation breaks compilation until handled.
 */
export type CodegraphResult =
  | CodegraphSearchResult
  | CodegraphNodeResult
  | CodegraphRelationsResult
  | CodegraphImpactResult
  | CodegraphTraceResult
  | CodegraphFilesResult
  | CodegraphStatusResult
  | CodegraphOutlineResult
  | CodegraphSymbolAtResult
  | CodegraphUnresolvedResult
  | CodegraphChangedResult
  | CodegraphTestsResult
  | CodegraphOverviewResult
  | CodegraphReviewResult
  | CodegraphExplainResult
  | CodegraphMappingResult
  | CodegraphConfigResult

/** The result member a given request produces, so `query()` narrows without a caller-side cast. */
export type CodegraphResultFor<R extends CodegraphRequest> =
  R extends CodegraphConfigRequest ? CodegraphConfigResult
    : R extends CodegraphSearchRequest ? CodegraphSearchResult
    : R extends CodegraphNodeRequest ? CodegraphNodeResult
      : R extends CodegraphCallersRequest | CodegraphCalleesRequest ? CodegraphRelationsResult
        : R extends CodegraphImpactRequest ? CodegraphImpactResult
          : R extends CodegraphTraceRequest ? CodegraphTraceResult
            : R extends CodegraphFilesRequest ? CodegraphFilesResult
              : R extends CodegraphOutlineRequest ? CodegraphOutlineResult
                : R extends CodegraphSymbolAtRequest ? CodegraphSymbolAtResult
                  : R extends CodegraphUnresolvedRequest ? CodegraphUnresolvedResult
                    : R extends CodegraphChangedRequest ? CodegraphChangedResult
                      : R extends CodegraphTestsRequest ? CodegraphTestsResult
                        : R extends CodegraphOverviewRequest ? CodegraphOverviewResult
                          : R extends CodegraphReviewRequest ? CodegraphReviewResult
                            : R extends CodegraphExplainRequest ? CodegraphExplainResult
                              : R extends CodegraphMappingRequest ? CodegraphMappingResult
                              : CodegraphStatusResult

/**
 * A graph store: it owns one on-disk or in-memory index format and answers every operation over it.
 * A store is registered once and serves any project root it recognizes; {@link indexes} reports
 * whether a root is available WITHOUT opening the graph, so the seam can fail a query loudly instead
 * of routing it into a store that has nothing to read.
 */
/** Options accepted by the service query entry point in place of a bare AbortSignal. */
export interface CodegraphQueryOptions {
  /** Aborts store selection and the query, including queued and running work. */
  readonly signal?: AbortSignal
  /** Wall-clock budget for the whole query; expiry rejects with CODEGRAPH_TIMEOUT. */
  readonly timeoutMs?: number
}

/** Cancellation/context information forwarded to a store alongside its signal. */
export interface CodegraphQueryContext {
  /** Epoch milliseconds at which the query deadline expires, when one was supplied. */
  readonly deadline?: number
}

export interface CodegraphStoreProvider {
  /** Opaque identity reserved at registration; releasing it is the disposer's job. */
  readonly id: CodegraphStoreId
  /**
   * Whether this store has an index for `projectRoot`.
   * @param projectRoot - absolute path of the project root to test.
   * @param signal - aborts the availability check.
   * @returns true when {@link query} can serve this root.
   */
  indexes(target: string | CodegraphScope, signal?: AbortSignal): Promise<boolean>
  /**
   * Answer one query against the store's index.
   * @param request - the normalized query, with every bound already resolved by the caller.
   * @param signal - aborts the query.
   * @param context - optional deadline context for cooperative cancellation.
   * @returns the result member matching `request.operation`.
   */
  query<R extends CodegraphRequest>(request: R, signal?: AbortSignal, context?: CodegraphQueryContext): Promise<CodegraphResultFor<R>>
}

/** What one indexing run produced, returned to the caller that requested it. */
export interface CodegraphIndexReport {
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
  /** Graph identity of the unified target. */
  readonly graphId?: string
  /** Per-root coverage for a workspace build. */
  readonly roots?: readonly WorkspaceRootCoverage[]
  /** True when at least one listed root was unavailable during the build. */
  readonly partial?: boolean
}

export interface WorkspaceRootCoverage {
  readonly rootId: string
  readonly label: string
  readonly path: string
  readonly coverage: 'indexed' | 'unindexed' | 'unavailable'
  readonly unavailableReason?: 'missing' | 'unreadable'
  readonly filesIndexed?: number
}

export interface CodegraphScopeInfo {
  readonly kind: 'graph'
  readonly graphId: string
  /** True when the result was served by the read-only legacy v4 adapter. */
  readonly legacy: boolean
  /** True when no unified graph exists but at least one root carries a readable legacy v4 graph. */
  readonly legacyAvailable?: boolean
  readonly roots: readonly WorkspaceRootCoverage[]
  readonly partial: boolean
}

/** Root provenance carried by a workspace-graph item. Absent on a single-root v4 graph. */
export interface CodegraphRootInfo {
  /** Root id (`r-…`) within the workspace graph. */
  readonly rootId?: string
  /** Display label of that root in the workspace graph. */
  readonly rootLabel?: string
}

/** Top-level workspace scope carried by every schema-v5 query result. */
export interface CodegraphScopedResult {
  readonly scope?: CodegraphScopeInfo
}

/**
 * A graph indexer: it builds or refreshes an on-disk graph for a project root. Indexing is explicit
 * and caller-initiated — a provider never runs itself from {@link CodegraphService.query}, because a
 * multi-minute build does not belong inside a call the model expects to return quickly.
 */
export interface CodegraphIndexer {
  /** Opaque identity reserved at registration; releasing it is the disposer's job. */
  readonly id: CodegraphIndexerId
  /**
   * Whether this indexer can build a graph for `projectRoot`.
   * @param projectRoot - absolute path of the project root to test.
   * @param signal - aborts the check.
   * @returns true when {@link index} can run against this root.
   */
  canIndex(target: string | CodegraphScope, signal?: AbortSignal): Promise<boolean>
  /**
   * Build or refresh the graph, replacing whatever was there.
   * @param projectRoot - absolute path of the project root to index.
   * @param signal - aborts the run.
   * @returns a summary of what the run produced.
   */
  index(target: string | CodegraphScope, signal?: AbortSignal): Promise<CodegraphIndexReport>
  /**
   * Optional diagnostic: whether a build for `graphId` is running or queued, without starting one.
   * @param graphId - the resolved workspace graph identity.
   * @returns true while work for that graph is pending or active.
   */
  isBuilding?(graphId: string): boolean
}

/** `ctx.codegraph`: the store registry, the indexer registry, and the query entry point. */
export interface CodegraphService {
  /**
   * Register a graph store.
   * @param provider - the store to publish, carrying an unused branded id.
   * @returns a disposer releasing the reservation; disposed with the calling fiber.
   */
  registerStore(provider: CodegraphStoreProvider): () => void
  /**
   * Register a graph indexer.
   * @param provider - the indexer to publish, carrying an unused branded id.
   * @returns a disposer releasing the reservation; disposed with the calling fiber.
   */
  registerIndexer(provider: CodegraphIndexer): () => void
  /** Resolve a session's graph target without recording a pin. */
  resolveSessionScope(session: SessionScopeInput): SessionScopeResolution
  /** Resolve and record a session's target for the current turn. */
  pinSessionScope(session: SessionScopeInput): SessionScopeResolution
  /** Read the session's current pin; undefined means the caller resolves freshly. */
  pinnedSessionScope(sessionId: string): SessionScopeResolution | undefined
  /** Drop a session's pin and release its workspace-graph reference. */
  releaseSessionScope(sessionId: string): void
  /** Install the lifecycle hooks once; called automatically when the service loads. */
  attachSessionScopeHooks(): () => void
  /** Subscribe to pin/release events for workspace watcher managers. */
  subscribeSessionScope(listener: (event: SessionScopeEvent) => void): () => void
  /** Workspace graphs currently referenced by pinned sessions. */
  pinnedWorkspaceGraphs(): readonly PinnedWorkspaceGraph[]
  /** Effective deployment-level limits shared by the tree-sitter workspace runtime. */
  workspaceStoreOptions(): { readonly storeDir: string; readonly maxWorkspaceRoots: number; readonly maxWorkspaceGraphs: number; readonly workspaceGraphTtlMs: number; readonly autoIndexMaxFiles: number }
  /** Delete expired or least-recently-used unclaimed v5 workspace graphs; never touches v4 roots. */
  gcWorkspaceGraphs(protectedGraphIds?: Iterable<string>, now?: number): Promise<WorkspaceGcResult>
  /**
   * Whether any registered store already claims `projectRoot`, without opening it. Lets a caller
   * distinguish "not indexed" from "query failed" without catching {@link query}'s error.
   * @param projectRoot - absolute path of the project root to check.
   * @param signal - aborts the check.
   * @returns true when {@link query} can serve this root right now.
   */
  available(target: string | CodegraphScope, signal?: AbortSignal): Promise<boolean>
  /**
   * Run the single indexer that claims `projectRoot`.
   * @param projectRoot - absolute path of the project root to index.
   * @param signal - aborts the run.
   * @returns the report the indexer produced.
   */
  index(target: string | CodegraphScope, signal?: AbortSignal): Promise<CodegraphIndexReport>
  /**
   * Optional diagnostic across registered indexers: whether `graphId` has a build running or queued.
   * Never starts work and returns false when no indexer reports state for the graph.
   * @param graphId - the resolved workspace graph identity.
   * @returns true while that graph is building or waiting for an automatic slot.
   */
  isGraphBuilding?(graphId: string): boolean
  /**
   * Route one query to the store that indexes `request.projectRoot`.
   * @param request - the normalized query.
   * @param signalOrOptions - a bare abort signal, or signal plus a wall-clock timeout.
   * @returns the result member matching `request.operation`.
   */
  query<R extends CodegraphRequest>(request: R, signalOrOptions?: AbortSignal | CodegraphQueryOptions): Promise<CodegraphResultFor<R>>
}
