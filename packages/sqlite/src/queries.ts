/**
 * The seam operations against one open graph database. Their SQLite work is synchronous:
 * `node:sqlite` is a synchronous binding. `status` splits its filesystem freshness check into an
 * async phase so the caller can close the connection before awaiting the filesystem. Both schema
 * v4 single-root graphs and schema v5 workspace graphs are read here.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/queries
 */

import { statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type {
  CodegraphCalleesRequest,
  CodegraphCallersRequest,
  CodegraphChangedFile,
  CodegraphChangedRequest,
  CodegraphChangedResult,
  CodegraphExplainRequest,
  CodegraphExplainResult,
  CodegraphFileIssue,
  CodegraphFileIssueReason,
  CodegraphFilesRequest,
  CodegraphFilesResult,
  CodegraphImpactEntry,
  CodegraphImpactRequest,
  CodegraphImpactResult,
  CodegraphNode,
  CodegraphNodeId,
  CodegraphNodeRequest,
  CodegraphNodeResult,
  CodegraphOutlineRequest,
  CodegraphOutlineResult,
  CodegraphOverviewModule,
  CodegraphOverviewRequest,
  CodegraphOverviewResult,
  CodegraphRelation,
  CodegraphRelationsResult,
  CodegraphReviewFileResult,
  CodegraphReviewRequest,
  CodegraphReviewResult,
  CodegraphRisk,
  CodegraphSearchRequest,
  CodegraphSearchResult,
  CodegraphScope,
  CodegraphStatusResult,
  CodegraphSymbolAtRequest,
  CodegraphSymbolAtResult,
  CodegraphTestsRequest,
  CodegraphTestsResult,
  CodegraphTraceHop,
  CodegraphTraceRequest,
  CodegraphTraceResult,
  CodegraphUnresolvedRequest,
  CodegraphUnresolvedResult,
  CodegraphUnresolvedSite,
} from '@jktantan/dsh-plugin-codegraph-service'
import { SUPPORTED_FORMAT_VERSION } from './database.ts'
import { throwIfQueryCancelled, traceWalkTruncated } from './traverse.ts'
import type { ImpactHit, ImpactWalk, QueryControl, TraceWalk } from './traverse.ts'
import { toEdge, toFile, toNode } from './rows.ts'
import type { NodeRow } from './rows.ts'
import {
  FILE_SCOPE_CLAUSE,
  KIND_RANK_CASE,
  NODE_COLUMNS,
  SEARCH_ORDER,
  SEARCH_TIER_CASE,
  SYMBOL_SCORE_ORDER,
  SYMBOL_TIER_CASE,
  fileScopeParams,
  ftsPhrase,
  trigramPhrase,
  likeAnywhere,
  normalizeScope,
} from './sql.ts'
import { readWorkspaceContext, unindexedWorkspaceScope, withWorkspaceScope } from './workspace.ts'
import type { WorkspaceContext } from './workspace.ts'
import type { RootStamp } from './rows.ts'

/** Run a statement and return its rows already typed as raw records. */
function rows(db: DatabaseSync, sql: string, ...params: unknown[]): NodeRow[] {
  return db.prepare(sql).all(...params as never[])
}

/**
 * Read a single-column aggregate as a number. Every caller passes an aggregate, which always yields
 * exactly one row and one column; `MAX` over an empty table yields SQL NULL, which reads as 0.
 */
function scalar(db: DatabaseSync, sql: string, ...params: unknown[]): number {
  const [value] = Object.values(db.prepare(sql).get(...params as never[]) as Record<string, unknown>)
  return typeof value === 'number' ? value : 0
}

/**
 * The most trigram candidates worth materialising and rechecking for one search. Trigrams find
 * selective names almost instantly, but a broad token can hit most of the graph, where a single
 * sequential LIKE scan is cheaper than fetching every candidate and replaying the LIKE predicate.
 * The probe is bounded to one row past this limit so a broad query rejects acceleration cheaply.
 */
const TRIGRAM_CANDIDATE_LIMIT = 2048

/**
 * Whether a table exists in this graph. The test markers and file issues live in sidecar tables
 * that an older v4 writer never created, so each read is gated instead of failing a whole query.
 * @param db - the open graph connection.
 * @param name - the table name to look for.
 * @returns true when the table exists.
 */
const tablePresence = new WeakMap<DatabaseSync, Map<string, boolean>>()
function hasTable(db: DatabaseSync, name: string): boolean {
  let perDatabase = tablePresence.get(db)
  if (perDatabase === undefined) {
    perDatabase = new Map()
    tablePresence.set(db, perDatabase)
  }
  const known = perDatabase.get(name)
  if (known !== undefined) return known
  const exists = scalar(db, "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?", name) > 0
  perDatabase.set(name, exists)
  return exists
}

interface GraphStats {
  readonly nodes: number
  readonly edges: number
  readonly files: number
  readonly indexedAt: number | null
  readonly unresolvedTotal: number
  readonly unresolvedLikelyInternal: number
  readonly fileIssueTotal: number
  readonly fileIssueCounts: Record<string, number>
  readonly languages: Array<{ language: string; fileCount: number }>
}

/**
 * Read the writer-maintained summary only when every field is well formed. A missing, older or
 * malformed summary is unknown, never zero: the caller then uses its original aggregate queries.
 */
function readGraphStats(db: DatabaseSync): GraphStats | null {
  if (!hasTable(db, 'sg_graph_stats')) return null
  let row: Record<string, unknown> | undefined
  try {
    row = db.prepare('SELECT nodes, edges, files, indexed_at, unresolved_total, unresolved_likely_internal, file_issue_total, file_issue_counts, language_counts FROM sg_graph_stats WHERE id = 1').get() as Record<string, unknown> | undefined
  } catch { return null }
  if (row === undefined) return null
  const counts = ['nodes', 'edges', 'files', 'unresolved_total', 'unresolved_likely_internal', 'file_issue_total'].map(key => row[key])
  if (!counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return null
  const [nodes, edges, files, unresolvedTotal, unresolvedLikelyInternal, fileIssueTotal] = counts as number[]
  const indexedAt = row['indexed_at']
  if (indexedAt !== null && (typeof indexedAt !== 'number' || !Number.isFinite(indexedAt))) return null
  let parsedIssues: unknown
  let parsedLanguages: unknown
  try {
    parsedIssues = JSON.parse(String(row['file_issue_counts']))
    parsedLanguages = JSON.parse(String(row['language_counts']))
  } catch { return null }
  if (parsedIssues === null || typeof parsedIssues !== 'object' || Array.isArray(parsedIssues)) return null
  const fileIssueCounts: Record<string, number> = {}
  let issueSum = 0
  for (const [reason, count] of Object.entries(parsedIssues as Record<string, unknown>)) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null
    fileIssueCounts[reason] = count
    issueSum += count
  }
  if (issueSum !== fileIssueTotal) return null
  if (!Array.isArray(parsedLanguages)) return null
  const languages: Array<{ language: string; fileCount: number }> = []
  let languageSum = 0
  for (const entry of parsedLanguages) {
    if (entry === null || typeof entry !== 'object' || typeof entry['language'] !== 'string' || typeof entry['fileCount'] !== 'number' || !Number.isSafeInteger(entry['fileCount']) || entry['fileCount'] < 0) return null
    languages.push({ language: entry['language'], fileCount: entry['fileCount'] })
    languageSum += entry['fileCount']
  }
  if (languageSum !== files || unresolvedLikelyInternal! > unresolvedTotal! || indexedAt === null && files! > 0) return null
  return {
    nodes: nodes!, edges: edges!, files: files!, indexedAt: indexedAt as number | null,
    unresolvedTotal: unresolvedTotal!, unresolvedLikelyInternal: unresolvedLikelyInternal!,
    fileIssueTotal: fileIssueTotal!, fileIssueCounts, languages,
  }
}

interface RootUnresolvedStats {
  readonly unresolvedTotal: number
  readonly unresolvedLikelyInternal: number
}

/**
 * Read per-root unresolved summaries only when every row belongs to a current graph root, is well
 * formed, and the rows' totals agree with the validated graph summary. A missing table, malformed
 * row, impossible count, stale root identity or disagreement returns null so callers recompute
 * from unresolved_refs instead of trusting a partial or stale summary. Node and edge totals are
 * deliberately not matched to the graph summary: those include root-less shared rows, while
 * unresolved references always belong to exactly one root.
 */
function readRootUnresolvedStats(db: DatabaseSync): ReadonlyMap<string, RootUnresolvedStats> | null {
  if (!hasTable(db, 'sg_root_stats')) return null
  const graph = readGraphStats(db)
  if (graph === null) return null
  let rootRows: Array<Record<string, unknown>>
  let graphRootIds: string[]
  try {
    graphRootIds = (db.prepare('SELECT root_id FROM graph_roots').all() as Array<Record<string, unknown>>)
      .map(row => row['root_id']).filter((id): id is string => typeof id === 'string' && id !== '')
    if (graphRootIds.length !== (db.prepare('SELECT count(*) AS total FROM graph_roots').get() as { total: number }).total) return null
    rootRows = db.prepare(
      'SELECT root_id, files, nodes, edges, unresolved_refs, unresolved_likely_internal, data_gaps, file_issues FROM sg_root_stats',
    ).all() as Array<Record<string, unknown>>
  } catch { return null }
  const currentRoots = new Set(graphRootIds)
  if (currentRoots.size !== graphRootIds.length || rootRows.length !== currentRoots.size) return null
  const stats = new Map<string, RootUnresolvedStats>()
  let total = 0
  let likelyInternal = 0
  for (const row of rootRows) {
    const rootId = row['root_id']
    if (typeof rootId !== 'string' || rootId === '' || !currentRoots.has(rootId) || stats.has(rootId)) return null
    const counts = [
      'files', 'nodes', 'edges', 'unresolved_refs', 'unresolved_likely_internal', 'data_gaps', 'file_issues',
    ].map(key => row[key])
    if (!counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return null
    const unresolvedTotal = row['unresolved_refs'] as number
    const unresolvedLikelyInternal = row['unresolved_likely_internal'] as number
    if (unresolvedLikelyInternal > unresolvedTotal) return null
    total += unresolvedTotal
    likelyInternal += unresolvedLikelyInternal
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(likelyInternal)) return null
    stats.set(rootId, { unresolvedTotal, unresolvedLikelyInternal })
  }
  if (total !== graph.unresolvedTotal || likelyInternal !== graph.unresolvedLikelyInternal) return null
  return stats
}

interface UnresolvedTotals {
  readonly total: number
  readonly likelyInternal: number
}

/**
 * Count a filtered unresolved surface once: count(*) and the likely-internal share come from one
 * pass, and an empty set explicitly sums to zero. Used whenever no validated summary applies.
 */
function unresolvedTotals(db: DatabaseSync, externalFlag: string | undefined, where: string, params: readonly string[]): UnresolvedTotals {
  // Without the column every site is treated as possibly internal; never compare a literal to zero.
  const likelyInternal = externalFlag === undefined
    ? 'count(*)'
    : `COALESCE(SUM(CASE WHEN (${externalFlag}) = 0 THEN 1 ELSE 0 END), 0)`
  const row = db.prepare(
    `SELECT count(*) AS total,
            ${likelyInternal} AS likely_internal
       FROM unresolved_refs u ${where}`,
  ).get(...params as never[]) as Record<string, unknown> | undefined
  return { total: Number(row?.['total'] ?? 0), likelyInternal: Number(row?.['likely_internal'] ?? 0) }
}

/** Projection of the node columns plus the test marker when this graph records test nodes. */
function nodeColumns(db: DatabaseSync, withRoot = false): string {
  const base = withRoot ? `${NODE_COLUMNS}, n.root_id AS root_id` : NODE_COLUMNS
  return hasTable(db, 'test_nodes')
    ? `${base}, EXISTS (SELECT 1 FROM test_nodes t WHERE t.node_id = n.id) AS is_test`
    : base
}

/** The unified scope context for a query: every graph now uses the schema-v5 logical shape. */
export function workspaceFor(db: DatabaseSync, request: { readonly scope?: CodegraphScope }): WorkspaceContext {
  return readWorkspaceContext(db, request.scope)
}

/** Root-provenance stamp for a raw row's root_id column. */
function rowStamp(workspace: WorkspaceContext | undefined, row: NodeRow): RootStamp | undefined {
  if (workspace === undefined) return undefined
  const root = row['root_id']
  return typeof root === 'string' ? workspace.stamp(root) : undefined
}

/** Workspace tie-breaking order for symbol candidates: relevance first, then root, file and line. */
const WORKSPACE_SYMBOL_ORDER = 'symbol_tier, kind_rank, n.is_exported DESC, n.root_id, n.file_path, n.start_line, n.id'

/** Workspace tie-breaking order for search hits. Binds the query four times like SEARCH_ORDER. */
const WORKSPACE_SEARCH_ORDER = `${SEARCH_TIER_CASE}, ${KIND_RANK_CASE}, n.is_exported DESC, n.root_id, n.file_path, n.start_line, n.id`

/**
 * The outcome of resolving a requested symbol name against the index.
 *
 * Resolution has two safe outcomes and one honest non-answer. A unique best declaration resolves;
 * a name that matches nothing resolves to `null`; a name whose highest-scoring candidates TIE
 * resolves to nothing and is flagged `ambiguous`, listing the tied group. The file path and line
 * that break ties in the SQL ordering are presentation order only — they must never decide which
 * declaration the caller meant, because a wrong pick sends a caller to edit the wrong file.
 */
interface SymbolResolution {
  /** The unique best declaration, or `null` when nothing matched or the top score ties. */
  readonly node: CodegraphNode | null
  /** Whether the highest-scoring candidates tie, so none of them was chosen. */
  readonly ambiguous: boolean
  /** The tied highest-scoring declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: CodegraphNode[]
  /** Same-name declarations ranked below the chosen node, in relevance order. */
  readonly alternatives: CodegraphNode[]
}

/** One candidate paired with the score components that decide whether it ties another candidate. */
interface ScoredCandidate {
  readonly node: CodegraphNode
  /** Match exactness: 0 qualified name, 1 exact simple name, 2 case-insensitive, 3 other. */
  readonly tier: number
  /** Declaration relevance from {@link KIND_RANK_CASE}; lower outranks higher. */
  readonly kindRank: number
}

/**
 * Candidate declarations for a symbol name, scored and ordered most relevant first.
 *
 * The score has three components — match exactness, declaration kind relevance, and exported over
 * internal — and all three are read back so callers compare scores instead of trusting row order.
 * A `path` narrows the candidate set BEFORE scoring, so restricting to a file whose declaration
 * shares its name with another file's resolves uniquely instead of reporting ambiguity.
 * @param db - the open graph connection.
 * @param symbol - the simple or qualified name to resolve.
 * @param path - optional project-relative file or directory prefix to restrict candidates to.
 * @returns the resolution outcome; see {@link SymbolResolution}.
 */
function resolveSymbol(
  db: DatabaseSync,
  symbol: string,
  path?: string,
  workspace?: WorkspaceContext,
  rootId?: string,
): SymbolResolution {
  const scope = normalizeScope(path)
  if (workspace !== undefined && scope !== undefined && rootId === undefined) {
    throw new CodegraphError('path is relative to a workspace root; pass a root selector', 'CODEGRAPH_ROOT_REQUIRED')
  }
  const scopeClause = scope === undefined ? '' : ` AND ${FILE_SCOPE_CLAUSE}`
  const scopeParams = scope === undefined ? [] : fileScopeParams(scope)
  const rootClause = workspace !== undefined && rootId !== undefined ? ' AND n.root_id = ?' : ''
  if (workspace !== undefined && /^r-[0-9a-f]{32}:/.test(symbol)) {
    // A workspace node id already names its root: locate it exactly instead of treating it as a symbol.
    const exact = rows(
      db,
      `SELECT ${nodeColumns(db, true)} FROM nodes n WHERE n.id = ?${rootClause}`,
      symbol,
      ...workspace !== undefined && rootId !== undefined ? [rootId] : [],
    )
    const hit = exact[0]
    if (hit === undefined) return { node: null, ambiguous: false, candidates: [], alternatives: [] }
    return { node: toNode(hit, rowStamp(workspace, hit)), ambiguous: false, candidates: [], alternatives: [] }
  }
  const found = rows(
    db,
    `SELECT ${nodeColumns(db, workspace !== undefined)}, ${SYMBOL_TIER_CASE} AS symbol_tier, ${KIND_RANK_CASE} AS kind_rank
       FROM nodes n
      WHERE (n.qualified_name = ? OR n.name = ? OR lower(n.name) = lower(?))${rootClause}${scopeClause}
     ORDER BY ${workspace !== undefined ? WORKSPACE_SYMBOL_ORDER : SYMBOL_SCORE_ORDER}`,
    symbol, symbol, symbol,
    symbol, symbol, symbol,
    ...workspace !== undefined && rootId !== undefined ? [rootId] : [],
    ...scopeParams,
  )
  const scored: ScoredCandidate[] = found.map((row) => {
    const node = toNode(row, rowStamp(workspace, row))
    return { node, tier: Number(row['symbol_tier']), kindRank: Number(row['kind_rank']) }
  })
  const best = scored[0]
  if (best === undefined) return { node: null, ambiguous: false, candidates: [], alternatives: [] }
  const tied = scored.filter(candidate => candidate.tier === best.tier
    && candidate.kindRank === best.kindRank
    && candidate.node.isExported === best.node.isExported)
  if (tied.length > 1) {
    return { node: null, ambiguous: true, candidates: tied.map(candidate => candidate.node), alternatives: [] }
  }
  return {
    node: best.node,
    ambiguous: false,
    candidates: [],
    alternatives: scored.slice(1).map(candidate => candidate.node),
  }
}

/**
 * Find declarations matching a free-text query.
 * @param db - the open graph connection.
 * @param request - the search query with its resolved bounds.
 * @returns the matching declarations, most relevant first, with the pre-limit total.
 */
export function search(db: DatabaseSync, request: CodegraphSearchRequest, control?: QueryControl): CodegraphSearchResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  let selectedRoot = workspace?.resolve(request.root)
  const like = likeAnywhere(request.query)
  const kind = request.kind ?? null
  const language = request.language ?? null
  // A path filter is an additional AND condition on the outer nodes row, so both the count and the
  // page share it. `n` is the outer nodes alias in both statements.
  const scope = normalizeScope(request.path)
  if (workspace !== undefined && scope !== undefined && selectedRoot === undefined) {
    selectedRoot = workspace.requireRoot(request.root, 'path')
  }
  const scopeClause = scope === undefined ? '' : ` AND ${FILE_SCOPE_CLAUSE}`
  const scopeParams = scope === undefined ? [] : fileScopeParams(scope)
  const rootClause = workspace !== undefined && selectedRoot !== undefined ? ' AND n.root_id = ?' : ''
  // The trigram accelerator is exact only for ASCII strings of at least three characters. The
  // candidates are rechecked with the original LIKE expressions, so case-insensitive Unicode
  // folding in the trigram tokenizer can never widen which names match. Only use it when a bounded
  // probe shows the candidate set is selective; a broad query falls back to one sequential scan
  // instead of materialising tens of thousands of rows just to recheck them. Short/non-ASCII
  // queries and old graphs without the optional table keep the original scan too.
  let accelerated = false
  if (request.query.length >= 3 && /^[\x00-\x7f]+$/.test(request.query) && hasTable(db, 'nodes_trigram')) {
    const probe = rows(
      db,
      'SELECT rowid AS rid FROM nodes_trigram WHERE nodes_trigram MATCH ? LIMIT ?',
      trigramPhrase(request.query),
      TRIGRAM_CANDIDATE_LIMIT + 1,
    )
    accelerated = probe.length <= TRIGRAM_CANDIDATE_LIMIT
  }
  const scan = accelerated
    ? `SELECT rowid AS rid FROM nodes_trigram WHERE nodes_trigram MATCH ?
         AND (lower(name) LIKE ? ESCAPE '\\' OR lower(qualified_name) LIKE ? ESCAPE '\\')
       UNION
       SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH ?`
    : `SELECT rowid AS rid FROM nodes WHERE lower(name) LIKE ? ESCAPE '\\' OR lower(qualified_name) LIKE ? ESCAPE '\\'
       UNION
       SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH ?`
  const candidates = `
    FROM nodes n
    JOIN (
      ${scan}
    ) m ON m.rid = n.rowid
    WHERE (? IS NULL OR n.kind = ?) AND (? IS NULL OR n.language = ?)${rootClause}${scopeClause}`
  const filters = accelerated
    ? [trigramPhrase(request.query), like, like, ftsPhrase(request.query), kind, kind, language, language, ...workspace !== undefined && selectedRoot !== undefined ? [selectedRoot] : [], ...scopeParams]
    : [like, like, ftsPhrase(request.query), kind, kind, language, language, ...workspace !== undefined && selectedRoot !== undefined ? [selectedRoot] : [], ...scopeParams]
  // Fetch one row past the page. If that probe is absent, every match fitted and the row count is
  // the total, including when exactly `limit` matches exist: a full page is no longer mistaken for
  // evidence that more rows need a second COUNT pass. Broad truncated results still need the count,
  // but a window count over all candidates was measurably slower than this conditional second pass.
  const pageLimit = request.limit < Number.MAX_SAFE_INTEGER ? request.limit + 1 : request.limit
  const matches = rows(
    db,
    `SELECT ${nodeColumns(db, workspace !== undefined)} ${candidates} ORDER BY ${workspace !== undefined ? WORKSPACE_SEARCH_ORDER : SEARCH_ORDER} LIMIT ?`,
    ...filters,
    request.query, request.query, request.query, request.query,
    pageLimit,
  )
  const hasMore = matches.length > request.limit
  const page = hasMore ? matches.slice(0, request.limit) : matches
  const total = hasMore
    ? scalar(db, `SELECT count(*) AS total ${candidates}`, ...filters)
    : matches.length
  const nodes = page.map(row => toNode(row, rowStamp(workspace, row)))
  const result: CodegraphSearchResult = { kind: 'search', nodes, total, truncated: total > nodes.length }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/** Read every edge on one side of a node, with the node at the far end. */
function relationsOf(
  db: DatabaseSync,
  id: CodegraphNodeId,
  direction: 'incoming' | 'outgoing',
  edgeKind: string | null,
  limit: number | null,
  testFilter: 'production' | 'test' | null = null,
  workspace?: WorkspaceContext,
): { relations: CodegraphRelation[]; total: number } {
  const anchor = direction === 'incoming' ? 'target' : 'source'
  const far = direction === 'incoming' ? 'source' : 'target'
  const testClause = testFilter === null
    ? ''
    : ` AND ${testFilter === 'test' ? 'EXISTS' : 'NOT EXISTS'} (SELECT 1 FROM test_nodes tn WHERE tn.node_id = e.${far})`
  // A concrete kind uses the kind-indexable equality instead of an OR/IS NULL predicate. A null
  // kind keeps the unfiltered branch for node's mixed neighbourhood.
  const kindClause = edgeKind === null ? '' : ' AND e.kind = ?'
  const where = `WHERE e.${anchor} = ?${kindClause}${testClause}`
  const kindParams = edgeKind === null ? [] : [edgeKind]
  // Grouping by the far node AND the edge kind is what makes a relation distinct: five calls from
  // one function collapse to one relation, while a node that both calls and contains another stays
  // two, because those are different facts about the pair. One window ranks the real edge rows in
  // each group by site, so the reported line and column come from the same deterministic row rather
  // than a bare column paired with MIN(line).
  const grouping = `GROUP BY e.${far}, e.kind`
  const relations = rows(
    db,
    `SELECT ${nodeColumns(db, workspace !== undefined)}, r.edge_source, r.edge_target, r.edge_kind,
            r.edge_line, r.edge_col, r.edge_provenance, r.edge_metadata, r.site_count
       FROM (
         SELECT e.source AS edge_source, e.target AS edge_target, e.kind AS edge_kind,
                e.line AS edge_line, e.col AS edge_col, e.provenance AS edge_provenance, e.metadata AS edge_metadata,
                ROW_NUMBER() OVER (
                  PARTITION BY e.${far}, e.kind
                  ORDER BY (e.line IS NULL), e.line, (e.col IS NULL), e.col, e.id
                ) AS site_rank,
                COUNT(*) OVER (PARTITION BY e.${far}, e.kind) AS site_count
           FROM edges e
           ${where}
       ) r
       JOIN nodes n ON n.id = r.edge_${far}
      WHERE r.site_rank = 1
      ORDER BY ${workspace !== undefined ? 'n.root_id, ' : ''}n.file_path, r.edge_line, n.start_line, n.start_column, n.id, r.edge_kind
      ${limit === null ? '' : 'LIMIT ?'}`,
    id, ...kindParams, ...(limit === null ? [] : [limit]),
  ).map(row => ({
    node: toNode(row, rowStamp(workspace, row)),
    edge: toEdge(row),
    siteCount: Number(row['site_count']),
  }))
  // When the page is short every group fit, so its length is already the total; only a full page
  // (or an internal unlimited read) needs the full-set count.
  const total = limit === null || relations.length < limit
    ? relations.length
    : scalar(db, `SELECT count(*) AS total FROM (SELECT 1 FROM edges e ${where} ${grouping})`, id, ...kindParams)
  return { relations, total }
}

/**
 * Resolve one symbol and read its immediate neighbourhood.
 * @param db - the open graph connection.
 * @param request - the node query with its resolved bounds.
 * @returns the resolved declaration with its one-hop relations, or a null subject when the name
 * matches nothing.
 */
export function node(db: DatabaseSync, request: CodegraphNodeRequest, control?: QueryControl): CodegraphNodeResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  let selectedRoot = workspace?.resolve(request.root)
  if (workspace !== undefined && normalizeScope(request.path) !== undefined && selectedRoot === undefined) {
    selectedRoot = workspace.requireRoot(request.root, 'path')
  }
  const resolution = resolveSymbol(db, request.symbol, request.path, workspace, selectedRoot)
  // When nothing was chosen every same-name candidate is an alternative; when one was chosen the
  // rest are. The report stays bounded by the caller's limit, unlike `candidates`, which must
  // list the whole tied group or it could hide the very ambiguity it reports.
  const alternatives = (resolution.ambiguous
    ? resolution.candidates
    : resolution.alternatives).slice(0, request.limit)
  const best = resolution.node
  if (best === null) {
    const result: CodegraphNodeResult = {
      kind: 'node',
      node: null,
      incoming: [],
      outgoing: [],
      alternatives,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  const result: CodegraphNodeResult = {
    kind: 'node',
    node: best,
    incoming: relationsOf(db, best.id, 'incoming', null, request.limit, null, workspace).relations,
    outgoing: relationsOf(db, best.id, 'outgoing', null, request.limit, null, workspace).relations,
    alternatives,
    ambiguous: false,
    candidates: [],
  }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/**
 * Find the declarations that call, or are called by, one symbol.
 * @param db - the open graph connection.
 * @param request - the callers or callees query; its operation picks the direction walked.
 * @returns the distinct related declarations with their earliest call sites and repeat counts.
 */
export function relations(
  db: DatabaseSync,
  request: CodegraphCallersRequest | CodegraphCalleesRequest,
  control?: QueryControl,
): CodegraphRelationsResult {
  throwIfQueryCancelled(control)
  const kind = request.operation === 'callers' ? 'callers' as const : 'callees' as const
  const workspace = workspaceFor(db, request)
  let selectedRoot = workspace?.resolve(request.root)
  if (workspace !== undefined && normalizeScope(request.path) !== undefined && selectedRoot === undefined) {
    selectedRoot = workspace.requireRoot(request.root, 'path')
  }
  const resolution = resolveSymbol(db, request.symbol, request.path, workspace, selectedRoot)
  const subject = resolution.node
  if (subject === null) {
    const result: CodegraphRelationsResult = {
      kind,
      subject: null,
      relations: [],
      total: 0,
      truncated: false,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  const direction = request.operation === 'callers' ? 'incoming' as const : 'outgoing' as const
  const found = relationsOf(db, subject.id, direction, 'calls', request.limit, null, workspace)
  const result: CodegraphRelationsResult = {
    kind,
    subject,
    relations: found.relations,
    total: found.total,
    truncated: found.total > found.relations.length,
    ambiguous: false,
    candidates: [],
  }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/** Read many nodes by id, preserving the caller's order. */
function nodesByIds(db: DatabaseSync, ids: readonly CodegraphNodeId[], workspace?: WorkspaceContext): Map<string, CodegraphNode> {
  if (ids.length === 0) return new Map()
  const found: CodegraphNode[] = []
  // Batched because a walk over a large repository can reach more ids than SQLite accepts as
  // bound parameters in one statement.
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500)
    found.push(...rows(
      db,
      `SELECT ${nodeColumns(db, workspace !== undefined)} FROM nodes n WHERE n.id IN (${new Array(chunk.length).fill('?').join(', ')})`,
      ...chunk,
    ).map(row => toNode(row, rowStamp(workspace, row))))
  }
  return new Map(found.map(entry => [entry.id, entry]))
}

/** Every node id a set of hits needs to describe its affected nodes and complete routes. */
function idsForHits(hits: readonly ImpactHit[]): CodegraphNodeId[] {
  const ids = new Set<CodegraphNodeId>()
  for (const hit of hits) {
    ids.add(hit.node)
    for (const step of hit.path) ids.add(step.node)
  }
  return [...ids]
}

/**
 * Describe one hit as an impact entry. A hit whose affected node or route node is absent from the
 * graph is a dangling endpoint in someone else's index and is dropped rather than reported with a
 * hole in it.
 */
function impactEntryOf(
  subject: CodegraphNode,
  hit: ImpactHit,
  byId: ReadonlyMap<string, CodegraphNode>,
): CodegraphImpactEntry | null {
  const affected = byId.get(hit.node)
  if (affected === undefined) return null
  const siteNode = byId.get(hit.edge.source)
  const hops: CodegraphTraceHop[] = [{ node: subject }]
  for (const step of hit.path) {
    const reached = byId.get(step.node)
    if (reached === undefined) return null
    hops.push({ node: reached, edge: { ...step.edge } })
  }
  return {
    node: affected,
    distance: hit.distance,
    via: hit.via,
    edge: { ...hit.edge },
    site: {
      file: siteNode?.filePath ?? affected.filePath,
      ...siteNode?.rootId === undefined ? {} : { rootId: siteNode.rootId },
      ...siteNode?.rootLabel === undefined ? {} : { rootLabel: siteNode.rootLabel },
      ...hit.edge.line === undefined ? {} : { line: hit.edge.line },
      ...hit.edge.column === undefined ? {} : { column: hit.edge.column },
    },
    path: hops,
    ...affected.isTest === true ? { isTest: true } : {},
  }
}

/** Build the entries for one origin's hits, nearest-first as the walk produced them. */
function impactEntries(db: DatabaseSync, subject: CodegraphNode, hits: readonly ImpactHit[], workspace?: WorkspaceContext): CodegraphImpactEntry[] {
  const byId = nodesByIds(db, idsForHits(hits), workspace)
  const entries: CodegraphImpactEntry[] = []
  for (const hit of hits) {
    const entry = impactEntryOf(subject, hit, byId)
    if (entry !== null) entries.push(entry)
  }
  return entries
}

/**
 * Walk dependents transitively.
 * @param db - the open graph connection.
 * @param request - the impact query.
 * @param walk - the reverse-reachability walk, injected so the traversal budget stays with the
 * plugin that configures it.
 * @returns the affected declarations, nearest first.
 */
export function impact(
  db: DatabaseSync,
  request: CodegraphImpactRequest,
  walk: ImpactWalk,
  control?: QueryControl,
): CodegraphImpactResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  let selectedRoot = workspace?.resolve(request.root)
  if (workspace !== undefined && normalizeScope(request.path) !== undefined && selectedRoot === undefined) {
    selectedRoot = workspace.requireRoot(request.root, 'path')
  }
  const resolution = resolveSymbol(db, request.symbol, request.path, workspace, selectedRoot)
  const subject = resolution.node
  if (subject === null) {
    const result: CodegraphImpactResult = {
      kind: 'impact',
      subject: null,
      entries: [],
      total: 0,
      truncated: false,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  const risk = new RiskRequest(db, walk, control)
  const { hits, exhausted } = risk.walk(subject.id, request.depth)
  risk.assertActive()
  const entries = impactEntries(db, subject, hits.slice(0, request.limit), workspace)
  const counts = risk.splitTestCounts(hits.map(hit => hit.node))
  const result: CodegraphImpactResult = {
    kind: 'impact',
    subject,
    entries,
    total: hits.length,
    truncated: exhausted || hits.length > entries.length,
    ambiguous: false,
    candidates: [],
    productionCount: counts.productionCount,
    testCount: counts.testCount,
    risk: subjectRisk(risk, subject, hits, request.depth, exhausted),
  }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/**
 * Find shortest directed paths between two symbols.
 * @param db - the open graph connection.
 * @param request - the trace query.
 * @param walk - the shortest-path sweep, injected so the traversal budget stays with the plugin that
 * configures it.
 * @returns the paths, each as ordered hops from origin to destination.
 */
export function trace(
  db: DatabaseSync,
  request: CodegraphTraceRequest,
  walk: TraceWalk,
  control?: QueryControl,
): CodegraphTraceResult {
  throwIfQueryCancelled(control)
  // Each end is resolved independently: `fromPath`/`toPath` override the shared `path` for that end
  // only, so a flow between two same-named declarations in different files can name both files.
  const workspace = workspaceFor(db, request)
  let selectedRoot = workspace?.resolve(request.root)
  const fromPath = request.fromPath ?? request.path
  const toPath = request.toPath ?? request.path
  if (workspace !== undefined && selectedRoot === undefined
    && (normalizeScope(fromPath) !== undefined || normalizeScope(toPath) !== undefined)) {
    selectedRoot = workspace.requireRoot(request.root, 'path')
  }
  const fromResolution = resolveSymbol(db, request.from, fromPath, workspace, selectedRoot)
  const toResolution = resolveSymbol(db, request.to, toPath, workspace, selectedRoot)
  const from = fromResolution.node
  const to = toResolution.node
  const ambiguous = fromResolution.ambiguous || toResolution.ambiguous
  const fromCandidates = fromResolution.candidates
  const toCandidates = toResolution.candidates
  if (from === null || to === null) {
    const result: CodegraphTraceResult = {
      kind: 'trace', from, to, paths: [], ambiguous, fromCandidates, toCandidates,
      pathsTotal: 0, pathsTruncated: false,
    }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  const walked = walk(from.id, to.id, request.maxDepth, request.maxPaths)
  throwIfQueryCancelled(control)
  const traversalTruncated = traceWalkTruncated(walked)
  const reached = [...new Set(walked.flatMap(path => path.map(step => step.node)))] as CodegraphNodeId[]
  const byId = nodesByIds(db, reached, workspace)
  const paths: (readonly CodegraphTraceHop[])[] = []
  for (const path of walked) {
    throwIfQueryCancelled(control)
    const hops: CodegraphTraceHop[] = [{ node: from }]
    let complete = true
    for (const step of path) {
      const reachedNode = byId.get(step.node)
      if (reachedNode === undefined) {
        complete = false
        break
      }
      hops.push({ node: reachedNode, edge: { ...step.edge } })
    }
    // A path through a dangling endpoint cannot be rendered honestly, so it is dropped rather than
    // reported with a hole in it; other paths in the same answer remain valid.
    if (complete) paths.push(hops)
  }
  // pathsTotal counts the routes actually produced; under a traversal budget it is a lower bound.
  // Reaching the caller's maxPaths satisfies the requested bound even if a budget also stopped the
  // sweep, so only an incomplete answer below that bound is reported as truncated.
  const result: CodegraphTraceResult = {
    kind: 'trace', from, to, paths, ambiguous: false, fromCandidates: [], toCandidates: [],
    pathsTotal: paths.length,
    pathsTruncated: traversalTruncated && paths.length < request.maxPaths,
  }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/**
 * Whether `outer`'s source range strictly contains `inner`'s. Equal ranges do not strictly contain
 * each other, so duplicate declarations at one range stay two incomparable candidates.
 * @param outer - the candidate that may enclose the other.
 * @param inner - the candidate that may be enclosed.
 * @returns true when `outer` covers `inner` and the ranges are not identical.
 */
function strictlyContains(outer: CodegraphNode, inner: CodegraphNode): boolean {
  const startsNoLater = outer.startLine < inner.startLine
    || (outer.startLine === inner.startLine && outer.startColumn <= inner.startColumn)
  const endsNoEarlier = outer.endLine > inner.endLine
    || (outer.endLine === inner.endLine && outer.endColumn >= inner.endColumn)
  const sameRange = outer.startLine === inner.startLine && outer.startColumn === inner.startColumn
    && outer.endLine === inner.endLine && outer.endColumn === inner.endColumn
  return startsNoLater && endsNoEarlier && !sameRange
}

/**
 * List every declaration in one file in source order, outermost first among declarations that start
 * at the same position. The file node itself is not a declaration and is excluded; every other node
 * declared in the file (imports included) is listed.
 * @param db - the open graph connection.
 * @param request - the outline query with its resolved file and limit.
 * @returns the declarations with the pre-limit total; an unknown file yields an empty outline.
 */
export function outline(db: DatabaseSync, request: CodegraphOutlineRequest, control?: QueryControl): CodegraphOutlineResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  const selectedRoot = workspace?.requireRoot(request.root, 'file')
  const file = normalizeScope(request.file) ?? ''
  const rootClause = workspace !== undefined ? ' AND n.root_id = ?' : ''
  const where = `WHERE n.file_path = ?${rootClause} AND n.kind <> 'file'`
  const params = workspace !== undefined ? [file, selectedRoot] : [file]
  const total = scalar(db, `SELECT count(*) AS total FROM nodes n ${where}`, ...params)
  const nodes = rows(
    db,
    `SELECT ${nodeColumns(db, workspace !== undefined)} FROM nodes n ${where}
      ORDER BY n.start_line, n.start_column, n.end_line DESC, n.end_column DESC, n.id
      LIMIT ?`,
    ...params, request.limit,
  ).map(row => toNode(row, rowStamp(workspace, row)))
  const stamp = workspace?.stamp(selectedRoot)
  const result: CodegraphOutlineResult = { kind: 'outline', file, nodes, total, truncated: total > nodes.length, ...stamp === undefined ? {} : stamp }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/**
 * Resolve the innermost declaration whose source range contains a position.
 *
 * A line-only query considers every declaration spanning that line. With a column, a candidate must
 * also contain the position on its boundary lines: at the start line the column may not precede the
 * declaration's start, and at the end line it may not follow its end. The innermost candidates are
 * those no other candidate strictly contains. Exactly one is the answer; several mean the position
 * is equally tight inside unrelated or identical ranges (a duplicated declaration, a partial
 * overlap), which is reported as ambiguity rather than guessed away by declaration order.
 * @param db - the open graph connection.
 * @param request - the position query: a project-relative file, one-based line, optional zero-based column.
 * @returns the innermost declaration, or null with `ambiguous`/`candidates` when none or several tie.
 */
export function symbolAt(db: DatabaseSync, request: CodegraphSymbolAtRequest, control?: QueryControl): CodegraphSymbolAtResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  const selectedRoot = workspace?.requireRoot(request.root, 'file')
  const file = normalizeScope(request.file) ?? ''
  let where = `WHERE n.file_path = ?${workspace !== undefined ? ' AND n.root_id = ?' : ''} AND n.kind <> 'file' AND n.start_line <= ? AND n.end_line >= ?`
  const params: unknown[] = workspace !== undefined ? [file, selectedRoot, request.line, request.line] : [file, request.line, request.line]
  if (request.column !== undefined) {
    // Since the line is already known to be inside the range, only a boundary line needs the column:
    // the start line requires column >= start_column, the end line requires column <= end_column.
    where += ' AND (n.start_line < ? OR n.start_column <= ?) AND (n.end_line > ? OR n.end_column >= ?)'
    params.push(request.line, request.column, request.line, request.column)
  }
  const found = rows(
    db,
    `SELECT ${nodeColumns(db, workspace !== undefined)} FROM nodes n ${where}
      ORDER BY n.start_line DESC, n.start_column DESC, n.end_line, n.end_column, n.id`,
    ...params,
  ).map(row => toNode(row, rowStamp(workspace, row)))
  const innermost = found.filter(candidate => !found.some(other => other !== candidate
    && strictlyContains(candidate, other)))
  const tightest = innermost[0]
  if (tightest === undefined) {
    const result: CodegraphSymbolAtResult = { kind: 'symbol_at', symbol: null, ambiguous: false, candidates: [] }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  if (innermost.length > 1) {
    const result: CodegraphSymbolAtResult = { kind: 'symbol_at', symbol: null, ambiguous: true, candidates: innermost }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  const result: CodegraphSymbolAtResult = { kind: 'symbol_at', symbol: tightest, ambiguous: false, candidates: [] }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/**
 * List indexed files under an optional subtree and glob.
 * @param db - the open graph connection.
 * @param request - the files query with its resolved bounds.
 * @returns the matching files ordered by path, with the pre-limit total.
 */
export function files(db: DatabaseSync, request: CodegraphFilesRequest, control?: QueryControl): CodegraphFilesResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  if (workspace !== undefined) return workspaceFiles(db, workspace, request)
  const normalizedPath = normalizeScope(request.path)
  const pattern = request.pattern ?? null
  const conditions: string[] = []
  const filters: unknown[] = []
  if (normalizedPath !== undefined) {
    // Lexicographic half-open range: '0' is the code unit after '/', so every descendant of the
    // directory sorts inside [prefix/, prefix0) and the files(path) index can seek directly.
    conditions.push('path >= ? AND path < ?')
    filters.push(`${normalizedPath}/`, `${normalizedPath}0`)
  }
  if (pattern !== null) {
    conditions.push('path GLOB ?')
    filters.push(pattern)
  }
  const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`
  const total = scalar(db, `SELECT count(*) AS total FROM files ${where}`, ...filters)
  const fileColumns = hasTable(db, 'test_files')
    ? ', EXISTS (SELECT 1 FROM test_files tf WHERE tf.path = files.path) AS is_test'
    : ''
  const found = rows(
    db,
    `SELECT path, language, size, node_count, modified_at, indexed_at${fileColumns} FROM files ${where} ORDER BY path LIMIT ?`,
    ...filters,
    request.limit,
  ).map(row => toFile(row))
  const result: CodegraphFilesResult = { kind: 'files', files: found, total, truncated: total > found.length }
  if (!hasTable(db, 'file_issues')) return result
  // Issues use the same path/glob filter and limit as the indexed file listing, but their own
  // pre-limit total so a capped answer still says how many paths were omitted and why.
  const issueTotal = scalar(db, `SELECT count(*) AS total FROM file_issues ${where}`, ...filters)
  const issues = rows(
    db,
    `SELECT path, reason, detail, indexed FROM file_issues ${where} ORDER BY path, reason LIMIT ?`,
    ...filters,
    request.limit,
  ).map(row => toIssue(row))
  return { ...result, issues, issueTotal, issuesTruncated: issueTotal > issues.length }
}

/** List indexed files in a workspace graph, with root provenance and optional root filtering. */
function workspaceFiles(db: DatabaseSync, workspace: WorkspaceContext, request: CodegraphFilesRequest): CodegraphFilesResult {
  const normalizedPath = normalizeScope(request.path)
  const pattern = request.pattern ?? null
  const needsRoot = normalizedPath !== undefined || pattern !== null
  const rootId = needsRoot ? workspace.requireRoot(request.root, normalizedPath !== undefined ? 'path' : 'pattern') : workspace.resolve(request.root)
  const conditions: string[] = []
  const filters: unknown[] = []
  if (rootId !== undefined) {
    conditions.push('root_id = ?')
    filters.push(rootId)
  }
  if (normalizedPath !== undefined) {
    // A half-open range on the normalized path is sargable for (root_id, path) and has no LIKE
    // wildcard semantics to escape: '_' and '%' are ordinary characters; '/' is 0x2F and '0' 0x30.
    conditions.push('path >= ? AND path < ?')
    filters.push(`${normalizedPath}/`, `${normalizedPath}0`)
  }
  if (pattern !== null) {
    conditions.push('path GLOB ?')
    filters.push(pattern)
  }
  const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`
  const finalWhere = where
  const total = scalar(db, `SELECT count(*) AS total FROM files ${finalWhere}`, ...filters)
  const fileColumns = hasTable(db, 'test_files')
    ? ', EXISTS (SELECT 1 FROM test_files tf WHERE tf.root_id = files.root_id AND tf.path = files.path) AS is_test'
    : ''
  const found = rows(
    db,
    `SELECT root_id, path, language, size, node_count, modified_at, indexed_at${fileColumns} FROM files ${finalWhere} ORDER BY root_id, path LIMIT ?`,
    ...filters,
    request.limit,
  ).map(row => toFile(row, workspace.stamp(typeof row['root_id'] === 'string' ? row['root_id'] : undefined)))
  const result: CodegraphFilesResult = { kind: 'files', files: found, total, truncated: total > found.length }
  if (!hasTable(db, 'file_issues')) return withWorkspaceScope(workspace, result)
  const issueTotal = scalar(db, `SELECT count(*) AS total FROM file_issues ${finalWhere}`, ...filters)
  const issues = rows(
    db,
    `SELECT root_id, path, reason, detail, indexed FROM file_issues ${finalWhere} ORDER BY root_id, path, reason LIMIT ?`,
    ...filters,
    request.limit,
  ).map(row => toIssue(row, workspace.stamp(typeof row['root_id'] === 'string' ? row['root_id'] : undefined)))
  return withWorkspaceScope(workspace, { ...result, issues, issueTotal, issuesTruncated: issueTotal > issues.length })
}

/**
 * Validate one row of the indexer's issue ledger at the durable boundary.
 * @param row - the raw `file_issues` row.
 * @returns the validated issue record.
 */
function toIssue(row: NodeRow, stamp?: RootStamp): CodegraphFileIssue {
  const path = row['path']
  const reason = row['reason']
  const detail = row['detail']
  const indexed = row['indexed']
  if (typeof path !== 'string' || typeof reason !== 'string'
    || (detail !== null && typeof detail !== 'string') || typeof indexed !== 'number') {
    throw new CodegraphError('the file issue table has a malformed record', 'CODEGRAPH_MALFORMED_INDEX')
  }
  return { ...stamp === undefined ? {} : { rootId: stamp.rootId, rootLabel: stamp.rootLabel }, path, reason: reason as CodegraphFileIssueReason, detail: detail ?? '', indexed: indexed !== 0 }
}

/**
 * Whether one indexed file's on-disk state no longer matches what the index recorded for it.
 * Missing entirely counts as stale — it is the most unambiguous case there is, and treating a
 * deleted file as merely "unchanged" would hide the one drift a caller most needs to know about.
 */
function isStale(projectRoot: string, relativePath: string, indexedModifiedAt: number, rootPath?: string): boolean {
  try {
    return statSync(join(rootPath ?? projectRoot, relativePath)).mtimeMs > indexedModifiedAt
  } catch {
    return true
  }
}

/** Validate one `files` row's path and timestamp for a freshness check. */
function stalenessCandidate(row: Record<string, unknown>, workspace?: WorkspaceContext): StalenessCandidate {
  const path = row['path']
  const modifiedAt = row['modified_at']
  if (typeof path !== 'string') {
    throw new CodegraphError('the code graph has a malformed file path', 'CODEGRAPH_MALFORMED_INDEX')
  }
  if (typeof modifiedAt !== 'number') {
    throw new CodegraphError('the code graph has a malformed file timestamp', 'CODEGRAPH_MALFORMED_INDEX')
  }
  if (workspace === undefined) return { path, modifiedAt }
  const rootId = row['root_id']
  if (typeof rootId !== 'string') {
    throw new CodegraphError('the workspace code graph has a malformed file root', 'CODEGRAPH_MALFORMED_INDEX')
  }
  const root = workspace.byId.get(rootId)
  if (root === undefined) {
    throw new CodegraphError(`an indexed file names unknown root "${rootId}"`, 'CODEGRAPH_MALFORMED_INDEX')
  }
  return { path, modifiedAt, rootPath: root.path }
}

/** Maximum filesystem stats in flight for the async `status` freshness phase. */
const STALENESS_STAT_CONCURRENCY = 16

/** A validated file row whose on-disk mtime is checked after the SQLite handle closes. */
interface StalenessCandidate {
  readonly path: string
  readonly modifiedAt: number
  readonly rootPath?: string
}

/** The SQLite-derived half of a status answer, before its filesystem freshness phase. */
export interface StatusSnapshot {
  readonly result: Omit<CodegraphStatusResult, 'staleFileCount' | 'staleFileCountTruncated'>
  readonly candidates: readonly StalenessCandidate[]
  readonly truncated: boolean
}

/**
 * Read and validate everything a status answer needs from SQLite, without touching the filesystem.
 * Separated from the stat loop so the store can close its connection before awaiting disk access.
 * @param db - the open graph connection.
 * @param projectRoot - the project root the result echoes back, since the graph does not record it.
 * @param maxChecks - largest number of indexed files to check before reporting a lower bound.
 * @returns the SQLite-derived result fields plus the validated stale-check candidates.
 */
export function prepareStatus(db: DatabaseSync, projectRoot: string, maxChecks: number, workspaceScope?: CodegraphScope): StatusSnapshot {
  const workspace = readWorkspaceContext(db, workspaceScope)
  const stats = readGraphStats(db)
  const languages = stats?.languages ?? rows(
    db,
    'SELECT language, count(*) AS file_count FROM files GROUP BY language ORDER BY file_count DESC, language',
  ).map((row) => {
    // Only `language` is durable data worth checking; the count beside it is computed by SQLite
    // in this very statement, so it is numeric by construction.
    const language = row['language']
    if (typeof language !== 'string') {
      throw new CodegraphError('the code graph has a malformed language summary', 'CODEGRAPH_MALFORMED_INDEX')
    }
    return { language, fileCount: Number(row['file_count']) }
  })
  const indexedAt = stats !== null ? stats.indexedAt : scalar(db, 'SELECT MAX(indexed_at) AS indexed_at FROM files')
  // One extra row beyond the cap distinguishes "exactly this many files" from "more than this many"
  // without a second count query, mirroring the same trick `node`'s alternatives use.
  const candidates = rows(db, 'SELECT root_id, path, modified_at FROM files ORDER BY root_id, path LIMIT ?', maxChecks + 1)
  const truncated = candidates.length > maxChecks
  const checked = truncated ? candidates.slice(0, maxChecks) : candidates
  const validated = checked.map(row => stalenessCandidate(row, workspace))
  let result: StatusSnapshot['result'] = {
    kind: 'status',
    projectRoot,
    fileCount: stats?.files ?? scalar(db, 'SELECT count(*) AS c FROM files'),
    nodeCount: stats?.nodes ?? scalar(db, 'SELECT count(*) AS c FROM nodes'),
    edgeCount: stats?.edges ?? scalar(db, 'SELECT count(*) AS c FROM edges'),
    languages,
    formatVersion: workspace.legacy ? 4 : SUPPORTED_FORMAT_VERSION,
    indexedAt: stats !== null ? indexedAt : (indexedAt === 0 ? null : indexedAt),
    indexed: true,
    scope: workspace.scopeInfo,
  }
  if (stats !== null) {
    result = { ...result, fileIssueCount: stats.fileIssueTotal, fileIssueCounts: stats.fileIssueCounts }
  } else if (hasTable(db, 'file_issues')) {
    const counts: Record<string, number> = {}
    let fileIssueCount = 0
    for (const row of rows(db, 'SELECT reason, count(*) AS c FROM file_issues GROUP BY reason ORDER BY reason')) {
      const reason = row['reason']
      const count = row['c']
      if (typeof reason !== 'string' || typeof count !== 'number') {
        throw new CodegraphError('the file issue table has a malformed summary', 'CODEGRAPH_MALFORMED_INDEX')
      }
      counts[reason] = count
      fileIssueCount += count
    }
    result = { ...result, fileIssueCount, fileIssueCounts: counts }
  }
  return { result, candidates: validated, truncated }
}
/** Check one candidate without blocking on a failing stat; missing files count as stale. */
async function isStaleAsync(projectRoot: string, candidate: StalenessCandidate): Promise<boolean> {
  try {
    return (await stat(join(candidate.rootPath ?? projectRoot, candidate.path))).mtimeMs > candidate.modifiedAt
  } catch {
    return true
  }
}

/**
 * Finish a status snapshot by checking the recorded files' mtimes, bounded concurrency at a time.
 * The caller must already have closed the graph connection.
 * @param projectRoot - the project root the indexed paths are relative to.
 * @param snapshot - the SQLite-derived fields and validated candidates from `prepareStatus`.
 * @returns the complete status answer.
 */
export async function finishStatus(projectRoot: string, snapshot: StatusSnapshot, control?: QueryControl): Promise<CodegraphStatusResult> {
  throwIfQueryCancelled(control)
  let staleFileCount = 0
  for (let offset = 0; offset < snapshot.candidates.length; offset += STALENESS_STAT_CONCURRENCY) {
    throwIfQueryCancelled(control)
    const batch = snapshot.candidates.slice(offset, offset + STALENESS_STAT_CONCURRENCY)
    const stale = await Promise.all(batch.map(candidate => isStaleAsync(projectRoot, candidate)))
    for (const isStale of stale) if (isStale) staleFileCount += 1
  }
  throwIfQueryCancelled(control)
  return { ...snapshot.result, staleFileCount, staleFileCountTruncated: snapshot.truncated }
}

/**
 * Report index size, language coverage, and freshness.
 * @param db - the open graph connection.
 * @param projectRoot - the project root the result echoes back, since the graph does not record it.
 * @param maxStalenessChecks - largest number of indexed files to stat on the host filesystem when
 * looking for drift, so a call against a very large index stays cheap.
 * @returns the index summary.
 */
export function status(db: DatabaseSync, projectRoot: string, maxStalenessChecks: number, workspaceScope?: CodegraphScope, control?: QueryControl): CodegraphStatusResult {
  throwIfQueryCancelled(control)
  const snapshot = prepareStatus(db, projectRoot, maxStalenessChecks, workspaceScope)
  let staleFileCount = 0
  for (const candidate of snapshot.candidates) {
    throwIfQueryCancelled(control)
    if (isStale(projectRoot, candidate.path, candidate.modifiedAt, candidate.rootPath)) staleFileCount += 1
  }
  return { ...snapshot.result, staleFileCount, staleFileCountTruncated: snapshot.truncated }
}

/** The status answer for a workspace whose graph does not exist yet. */
export function unindexedWorkspaceStatus(scope: CodegraphScope, legacyAvailable = false): CodegraphStatusResult {
  return {
    kind: 'status',
    indexed: false,
    projectRoot: scope.roots[0] ?? '',
    fileCount: 0,
    nodeCount: 0,
    edgeCount: 0,
    languages: [],
    formatVersion: 5,
    indexedAt: null,
    staleFileCount: 0,
    staleFileCountTruncated: false,
    fileIssueCount: 0,
    fileIssueCounts: {},
    scope: unindexedWorkspaceScope(scope, legacyAvailable),
  }
}

/**
 * List call sites the last indexing run could not resolve, likely-internal gaps first. The writer
 * records `likely_external` beside each site; a v4 graph from an older writer has no such column and
 * is read as "every site unknown, none marked external" rather than failing. A graph without the
 * table at all (an older external CLI build) honestly contributes no sites.
 * @param db - the open graph connection.
 * @param request - the unresolved query with its optional path filter and limit.
 * @returns the sites, the pre-limit totals, and how many look like genuine gaps.
 */

/** Workspace (v5) unresolved sites: root-scoped paths and stamps, global or per-root totals. */
function unresolvedWorkspace(
  db: DatabaseSync,
  request: CodegraphUnresolvedRequest,
  workspace: WorkspaceContext,
): CodegraphUnresolvedResult {
  let selectedRoot = workspace.resolve(request.root)
  const prefix = normalizeScope(request.path)
  if (prefix !== undefined && selectedRoot === undefined) selectedRoot = workspace.requireRoot(request.root, 'path')
  if (!hasTable(db, 'unresolved_refs')) {
    return withWorkspaceScope(workspace, { kind: 'unresolved', sites: [], total: 0, truncated: false, likelyInternalTotal: 0 } as CodegraphUnresolvedResult)
  }
  const columns = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<Record<string, unknown>>
  const hasLikelyExternal = columns.some(column => column['name'] === 'likely_external')
  // Only an actual column gets an expression: SQLite reads a bare integer in ORDER BY as an
  // ordinal, so a legacy table without likely_external must omit the external sort key entirely.
  const externalFlag = hasLikelyExternal
    ? 'CASE WHEN COALESCE(u.likely_external, 0) <> 0 THEN 1 ELSE 0 END'
    : undefined
  // The read-only v4 projection has no unresolved row id; its source site id is the stable tie-breaker.
  const siteTieBreaker = columns.some(column => column['name'] === 'id') ? 'u.id' : 'u.source'
  const conditions: string[] = []
  const params: string[] = []
  if (prefix !== undefined) {
    if (/[A-Z]/.test(prefix)) {
      conditions.push("(u.file_path = ? OR u.file_path LIKE ? ESCAPE '\\')")
      params.push(...fileScopeParams(prefix))
    } else {
      // Exact file or anything beneath prefix + '/'. The direct range is indexable; the trailing
      // predicate drops sibling names such as prefix + '-old' that sort between prefix and prefix + '/'.
      conditions.push('u.file_path >= ? AND u.file_path < ? AND (u.file_path = ? OR u.file_path >= ?)')
      params.push(prefix, prefix + '0', prefix, prefix + '/')
    }
  }
  if (selectedRoot !== undefined) {
    conditions.push('u.root_id = ?')
    params.push(selectedRoot)
  }
  const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`
  const stats = prefix === undefined ? readGraphStats(db) : null
  let totals: UnresolvedTotals
  if (prefix === undefined && selectedRoot === undefined && stats !== null) {
    totals = { total: stats.unresolvedTotal, likelyInternal: stats.unresolvedLikelyInternal }
  } else {
    const rootStats = prefix === undefined && selectedRoot !== undefined
      ? readRootUnresolvedStats(db)?.get(selectedRoot)
      : undefined
    totals = rootStats !== undefined
      ? { total: rootStats.unresolvedTotal, likelyInternal: rootStats.unresolvedLikelyInternal }
      : unresolvedTotals(db, externalFlag, where, params)
  }
  const { total, likelyInternal: likelyInternalTotal } = totals
  const projection = `SELECT u.source, u.file_path, u.callee_name, u.line, u.col, u.root_id, ${externalFlag ?? '0'} AS likely_external
      FROM unresolved_refs u`
  let found: Array<Record<string, unknown>>
  if (selectedRoot === undefined) {
    // Global order starts with the external flag when the column exists, matching
    // idx_unresolved_root_order; reference the expression rather than the alias for that index.
    // Without the column every row is internal, so root/path/site order is the whole order.
    const externalOrder = externalFlag === undefined ? '' : `(${externalFlag}) ASC, `
    found = db.prepare(
      `${projection}
      ORDER BY ${externalOrder}u.root_id, u.file_path, u.line, u.col, ${siteTieBreaker}
      LIMIT ?`,
    ).all(...params as never[], request.limit) as Array<Record<string, unknown>>
  } else if (externalFlag === undefined) {
    // A legacy table without likely_external has only the internal bucket: one ordered page,
    // with no predicate or sort key built from a literal zero.
    found = db.prepare(
      `${projection}
      ${where}
      ORDER BY u.file_path, u.line, u.col, ${siteTieBreaker}
      LIMIT ?`,
    ).all(...params as never[], request.limit) as Array<Record<string, unknown>>
  } else {
    // root_id is fixed. Read the internal bucket first and the external bucket only when the page
    // still needs rows; inside each, idx_unresolved_root_scope_order supplies path/site order and
    // idx_unresolved_root_path supplies the prefix range used by the count above.
    found = []
    const bucket = db.prepare(
      `${projection}
      ${where} AND (${externalFlag}) = ?
      ORDER BY u.file_path, u.line, u.col, ${siteTieBreaker}
      LIMIT ?`,
    )
    const internal = bucket.all(...params as never[], 0, request.limit) as Array<Record<string, unknown>>
    found.push(...internal)
    if (found.length < request.limit) {
      found.push(...bucket.all(...params as never[], 1, request.limit - found.length) as Array<Record<string, unknown>>)
    }
  }
  const sites: CodegraphUnresolvedSite[] = found.map((row) => {
    const source = row['source']
    const file = row['file_path']
    const name = row['callee_name']
    if (typeof source !== 'string' || typeof file !== 'string' || typeof name !== 'string') {
      throw new CodegraphError('the unresolved call table has a malformed record', 'CODEGRAPH_MALFORMED_INDEX')
    }
    const line = row['line']
    const column = row['col']
    const root = row['root_id']
    const stamp = workspace.stamp(typeof root === 'string' ? root : null)
    return {
      file,
      name,
      source,
      ...(stamp ?? {}),
      ...(typeof line === 'number' ? { line } : {}),
      ...(typeof column === 'number' ? { column } : {}),
      likelyExternal: Number(row['likely_external']) !== 0,
    }
  })
  return withWorkspaceScope(workspace, { kind: 'unresolved', sites, total, truncated: total > sites.length, likelyInternalTotal })
}

export function unresolved(db: DatabaseSync, request: CodegraphUnresolvedRequest, control?: QueryControl): CodegraphUnresolvedResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  if (workspace !== undefined) return unresolvedWorkspace(db, request, workspace)
  const hasTable = scalar(db, "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'unresolved_refs'")
  if (hasTable === 0) {
    return { kind: 'unresolved', sites: [], total: 0, truncated: false, likelyInternalTotal: 0 }
  }
  const stats = readGraphStats(db)
  const columns = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<Record<string, unknown>>
  const hasLikelyExternal = columns.some(column => column['name'] === 'likely_external')
  const externalFlag = hasLikelyExternal
    ? 'CASE WHEN COALESCE(u.likely_external, 0) <> 0 THEN 1 ELSE 0 END'
    : undefined
  const prefix = normalizeScope(request.path)
  // Plain SQLite LIKE treats backslash literally and '_'/'%' as wildcards, so a directory filter is a
  // byte-range predicate: the exact file, or anything under `prefix + '/'`. With the binary
  // collation an indexed range is equivalent to the former equality-or-prefix expression, except
  // that LIKE folds ASCII case and the range does not. Keep LIKE for a scope containing uppercase
  // ASCII so callers used to 'SRC/File.ts' matching 'src/file.ts' do not silently lose sites.
  const scopeUsesLike = prefix !== undefined && /[A-Z]/.test(prefix)
  const scope = prefix === undefined
    ? ''
    : scopeUsesLike
      ? `WHERE (u.file_path = ? OR u.file_path LIKE ? ESCAPE '\\')`
      : 'WHERE (u.file_path = ? OR (u.file_path >= ? AND u.file_path < ?))'
  const scopeParams: string[] = prefix === undefined ? [] : scopeUsesLike ? fileScopeParams(prefix) : [prefix, prefix + '/', prefix + '0']
  const total = prefix === undefined && stats !== null ? stats.unresolvedTotal : scalar(db, `SELECT count(*) AS c FROM unresolved_refs u ${scope}`, ...scopeParams)
  const internalWhere = scope === '' ? 'WHERE' : scope + ' AND'
  const likelyInternalTotal = prefix === undefined && stats !== null
    ? stats.unresolvedLikelyInternal
    : externalFlag === undefined
      ? total
      : scalar(
        db,
        `SELECT count(*) AS c FROM unresolved_refs u ${internalWhere} (${externalFlag}) = 0`,
        ...scopeParams,
      )

  // A table without likely_external has no external bucket to sort first; an alias would always be 0.
  const externalOrder = externalFlag === undefined ? '' : 'likely_external ASC, '
  const found = db.prepare(
    `SELECT u.source, u.file_path, u.callee_name, u.line, u.col, ${externalFlag ?? '0'} AS likely_external
      FROM unresolved_refs u ${scope}
      ORDER BY ${externalOrder}u.file_path, u.line, u.col, u.id
      LIMIT ?`,
  ).all(...scopeParams as never[], request.limit) as Array<Record<string, unknown>>
  const sites: CodegraphUnresolvedSite[] = found.map((row) => {
    const source = row['source']
    const file = row['file_path']
    const name = row['callee_name']
    if (typeof source !== 'string' || typeof file !== 'string' || typeof name !== 'string') {
      throw new CodegraphError('the unresolved call table has a malformed record', 'CODEGRAPH_MALFORMED_INDEX')
    }
    const line = row['line']
    const column = row['col']
    return {
      file,
      name,
      source,
      ...(typeof line === 'number' ? { line } : {}),
      ...(typeof column === 'number' ? { column } : {}),
      likelyExternal: Number(row['likely_external']) !== 0,
    }
  })
  return { kind: 'unresolved', sites, total, truncated: total > sites.length, likelyInternalTotal }
}

/**
 * Request-scoped risk lookups. The walk and test-node caches are deliberately owned by one query
 * call: the database is mutable (a writer may replace or update a graph between requests), so no
 * answer may outlive the request that read it. The prepared-statement and table-presence caches in
 * this module remain per connection because those only describe a connection's own open handle.
 */
class RiskRequest {
  private readonly testMembership = new Map<string, boolean>()
  private readonly walkResults = new Map<string, { readonly hits: ImpactHit[]; readonly exhausted: boolean }>()

  constructor(
    readonly db: DatabaseSync,
    private readonly baseWalk: ImpactWalk,
    private readonly control?: QueryControl,
  ) {}

  /** Throw the query's structured cancellation error at a cooperative boundary. */
  assertActive(): void {
    throwIfQueryCancelled(this.control)
  }

  /** Run each distinct (origin, depth, budget) reverse walk at most once in this request. */
  walk(origin: CodegraphNodeId, depth: number, budget?: number): { readonly hits: ImpactHit[]; readonly exhausted: boolean } {
    this.assertActive()
    const key = JSON.stringify([origin, depth, budget ?? null])
    const cached = this.walkResults.get(key)
    if (cached !== undefined) return cached
    const result = this.baseWalk(origin, depth, budget)
    this.walkResults.set(key, result)
    return result
  }

  /**
   * Return the requested ids recorded as test code. Only uncached ids hit SQL, in bounded IN
   * batches; positive and negative membership answers are both reused for the rest of the request.
   */
  testNodeIds(ids: readonly CodegraphNodeId[]): Set<string> {
    this.assertActive()
    const uniqueIds = [...new Set(ids)]
    const tests = new Set<string>()
    if (uniqueIds.length === 0 || !hasTable(this.db, 'test_nodes')) return tests
    // `pendingIds` avoids a tree-sitter TypeScript keyword ambiguity around `unique`/`unknown`.
    const pendingIds = uniqueIds.filter(id => !this.testMembership.has(id))
    for (let offset = 0; offset < pendingIds.length; offset += 500) {
      this.assertActive()
      const chunk = pendingIds.slice(offset, offset + 500)
      const found = rows(
        this.db,
        `SELECT node_id FROM test_nodes WHERE node_id IN (${new Array(chunk.length).fill('?').join(', ')})`,
        ...chunk,
      )
      const present = new Set<string>()
      for (const row of found) {
        const id = row['node_id']
        if (typeof id !== 'string') {
          throw new CodegraphError('the test node table has a malformed id', 'CODEGRAPH_MALFORMED_INDEX')
        }
        present.add(id)
      }
      for (const id of chunk) this.testMembership.set(id, present.has(id))
      this.assertActive()
    }
    for (const id of uniqueIds) {
      if (this.testMembership.get(id) === true) tests.add(id)
    }
    return tests
  }

  /** Production/test counts over an already collected, pre-limit set of affected ids. */
  splitTestCounts(ids: readonly CodegraphNodeId[]): { readonly productionCount: number; readonly testCount: number } {
    const uniqueIds = [...new Set(ids)]
    const testIds = this.testNodeIds(uniqueIds)
    let testCount = 0
    for (const id of uniqueIds) if (testIds.has(id)) testCount += 1
    return { productionCount: uniqueIds.length - testCount, testCount }
  }
}

/** Both test metadata tables are required before any test-derived count is reported as known. */
function hasTestMetadata(db: DatabaseSync): boolean {
  return hasTable(db, 'test_nodes') && hasTable(db, 'test_files')
}

/**
 * Unresolved-site totals. A graph without the sidecar table reports `null` rather than a
 * fabricated zero; a legacy table without `likely_external` treats every site as possibly internal.
 */
function unresolvedCounts(db: DatabaseSync): { total: number; likelyInternal: number } | null {
  if (!hasTable(db, 'unresolved_refs')) return null
  const stats = readGraphStats(db)
  if (stats !== null) return { total: stats.unresolvedTotal, likelyInternal: stats.unresolvedLikelyInternal }
  const total = scalar(db, 'SELECT count(*) AS c FROM unresolved_refs')
  const columns = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<Record<string, unknown>>
  const likelyInternal = columns.some(column => column['name'] === 'likely_external')
    ? scalar(db, 'SELECT count(*) AS c FROM unresolved_refs WHERE COALESCE(likely_external, 0) = 0')
    : total
  return { total, likelyInternal }
}
/** How many direct callers one risk query may test-walk, and the budget for each such walk. */
const RISK_DIRECT_CALLER_LIMIT = 20
const RISK_TEST_WALK_BUDGET = 1000

interface RiskHitCounts {
  directProduction: number
  transitiveProduction: number
  directTests: number
  transitiveTests: number
}

/** Split a walk's hits into production/test and direct/transitive buckets without consulting SQL. */
function riskHitCounts(hits: readonly ImpactHit[], testIds: ReadonlySet<string>): RiskHitCounts {
  const counts: RiskHitCounts = { directProduction: 0, transitiveProduction: 0, directTests: 0, transitiveTests: 0 }
  for (const hit of hits) {
    const direct = hit.distance === 1
    if (testIds.has(hit.node)) {
      if (direct) counts.directTests += 1
      else counts.transitiveTests += 1
    } else if (direct) {
      counts.directProduction += 1
    } else {
      counts.transitiveProduction += 1
    }
  }
  return counts
}

/**
 * Count direct production callers for which a bounded walk finds no indexed test reaching them.
 * Only callers whose walk completed without exhaustion are counted as checked; an exhausted walk
 * with no test is unknown, not a negative. At most {@link RISK_DIRECT_CALLER_LIMIT} callers are
 * checked, so `checked` can be lower than the direct-production total.
 */
function directCallerGap(
  risk: RiskRequest,
  callerIds: readonly CodegraphNodeId[],
  depth: number,
): { checked: number; withoutTest: number; exhausted: boolean } {
  risk.assertActive()
  let checked = 0
  let withoutTest = 0
  let exhausted = false
  // Keep one walk result per listed caller (identical nodes share the request cache) and resolve
  // every caller's test-hit membership in one batched lookup instead of one SQL query per caller.
  const results = callerIds.slice(0, RISK_DIRECT_CALLER_LIMIT).map((id) => {
    risk.assertActive()
    return risk.walk(id, depth, RISK_TEST_WALK_BUDGET)
  })
  const tests = risk.testNodeIds(results.flatMap(result => result.hits.map(hit => hit.node)))
  for (const result of results) {
    risk.assertActive()
    if (result.hits.some(hit => tests.has(hit.node))) {
      checked += 1
    } else if (result.exhausted) {
      exhausted = true
    } else {
      checked += 1
      withoutTest += 1
    }
  }
  return { checked, withoutTest, exhausted }
}

/** Risk facts shared by impact and tests: subject visibility plus graph-only fan-in/test counts. */
function subjectRisk(
  risk: RiskRequest,
  subject: CodegraphNode,
  hits: readonly ImpactHit[],
  depth: number,
  exhausted: boolean,
): CodegraphRisk {
  risk.assertActive()
  const unresolved = unresolvedCounts(risk.db)?.likelyInternal ?? null
  if (!hasTestMetadata(risk.db)) {
    return {
      testMetadata: false,
      exported: subject.isExported,
      directProduction: null,
      transitiveProduction: null,
      indexedTests: null,
      directTests: null,
      transitiveTests: null,
      directCallersWithoutIndexedTest: null,
      directCallersChecked: 0,
      walkExhausted: exhausted,
      unresolvedLikelyInternal: unresolved,
    }
  }
  const testIds = risk.testNodeIds(hits.map(hit => hit.node))
  const counts = riskHitCounts(hits, testIds)
  const directCallers = hits.filter(hit => hit.distance === 1 && !testIds.has(hit.node)).map(hit => hit.node)
  const gap = directCallerGap(risk, directCallers, depth)
  return {
    testMetadata: true,
    exported: subject.isExported,
    directProduction: counts.directProduction,
    transitiveProduction: counts.transitiveProduction,
    indexedTests: counts.directTests + counts.transitiveTests,
    directTests: counts.directTests,
    transitiveTests: counts.transitiveTests,
    directCallersWithoutIndexedTest: gap.withoutTest,
    directCallersChecked: gap.checked,
    walkExhausted: exhausted || gap.exhausted,
    unresolvedLikelyInternal: unresolved,
  }
}

/**
 * List tests that depend on a declaration by walking the same incoming edges as impact, then
 * keeping only the nodes the index marked as test code.
 * @param db - the open graph connection.
 * @param request - the tests query with the subject symbol, path scope, and bounds.
 * @param walk - the reverse-reachability walk configured by the store plugin.
 * @returns the dependent test entries, nearest first.
 */
export function tests(
  db: DatabaseSync,
  request: CodegraphTestsRequest,
  walk: ImpactWalk,
  control?: QueryControl,
): CodegraphTestsResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  let selectedRoot = workspace?.resolve(request.root)
  if (workspace !== undefined && normalizeScope(request.path) !== undefined && selectedRoot === undefined) {
    selectedRoot = workspace.requireRoot(request.root, 'path')
  }
  const resolution = resolveSymbol(db, request.symbol, request.path, workspace, selectedRoot)
  const subject = resolution.node
  if (subject === null) {
    const result: CodegraphTestsResult = {
      kind: 'tests',
      subject: null,
      tests: [],
      total: 0,
      truncated: false,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  const risk = new RiskRequest(db, walk, control)
  const { hits, exhausted } = risk.walk(subject.id, request.depth)
  const testIds = risk.testNodeIds(hits.map(hit => hit.node))
  const matching = hits.filter(hit => testIds.has(hit.node))
  const entries = impactEntries(db, subject, matching.slice(0, request.limit), workspace)
  const result: CodegraphTestsResult = {
    kind: 'tests',
    subject,
    tests: entries,
    total: matching.length,
    truncated: exhausted || matching.length > entries.length,
    ambiguous: false,
    candidates: [],
    risk: subjectRisk(risk, subject, hits, request.depth, exhausted),
  }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/** Partition already site-ordered calls by the far node's recorded test marker. */
function partitionTestRelations(
  relations: readonly CodegraphRelation[],
  testMetadata: boolean,
): { production: CodegraphRelation[]; test: CodegraphRelation[] | null } {
  if (!testMetadata) return { production: [...relations], test: null }
  return {
    production: relations.filter(relation => relation.node.isTest !== true),
    test: relations.filter(relation => relation.node.isTest === true),
  }
}

/**
 * One compact symbol briefing. Callers and callees are direct `calls` relations; production/test
 * groups come from the same test metadata tables as risk, and an absent metadata pair leaves every
 * test-derived value `null` rather than claiming zero. Reachable tests and risk share one reverse
 * walk, so this operation costs no more graph traversal than `tests` while replacing several calls.
 * @param db - the open graph connection.
 * @param request - the explain query with its resolved symbol, path scope and bounds.
 * @param walk - the reverse-reachability walk configured by the store plugin.
 * @returns the resolved briefing, or candidate declarations when the name is ambiguous.
 */
export function explain(
  db: DatabaseSync,
  request: CodegraphExplainRequest,
  walk: ImpactWalk,
  control?: QueryControl,
): CodegraphExplainResult {
  throwIfQueryCancelled(control)
  const testMetadata = hasTestMetadata(db)
  const workspace = workspaceFor(db, request)
  let selectedRoot = workspace?.resolve(request.root)
  if (workspace !== undefined && normalizeScope(request.path) !== undefined && selectedRoot === undefined) {
    selectedRoot = workspace.requireRoot(request.root, 'path')
  }
  const resolution = resolveSymbol(db, request.symbol, request.path, workspace, selectedRoot)
  const subject = resolution.node
  if (subject === null) {
    const result: CodegraphExplainResult = {
      kind: 'explain',
      subject: null,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
      testMetadata,
      callers: [],
      callersTotal: 0,
      testCallers: testMetadata ? [] : null,
      testCallersTotal: testMetadata ? 0 : null,
      callees: [],
      calleesTotal: 0,
      testCallees: testMetadata ? [] : null,
      testCalleesTotal: testMetadata ? 0 : null,
      tests: testMetadata ? [] : null,
      testsTotal: testMetadata ? 0 : null,
      testsTruncated: testMetadata ? false : null,
    }
    return workspace === undefined ? result : withWorkspaceScope(workspace, result)
  }
  // Read each direction once with the far node's test marker, then partition production and test
  // callers in memory. Filtering preserves the SQL site order, and each group's total is its
  // pre-limit length rather than the length of the returned page.
  const incoming = relationsOf(db, subject.id, 'incoming', 'calls', null, null, workspace).relations
  const outgoing = relationsOf(db, subject.id, 'outgoing', 'calls', null, null, workspace).relations
  const callerGroups = partitionTestRelations(incoming, testMetadata)
  const calleeGroups = partitionTestRelations(outgoing, testMetadata)
  const callers = callerGroups.production
  const callees = calleeGroups.production
  const testCallers = callerGroups.test
  const testCallees = calleeGroups.test
  const risk = new RiskRequest(db, walk, control)
  const { hits, exhausted } = risk.walk(subject.id, request.depth)
  const testIds = risk.testNodeIds(hits.map(hit => hit.node))
  const matching = hits.filter(hit => testIds.has(hit.node))
  const reachableTests = impactEntries(db, subject, matching.slice(0, request.limit), workspace)
  const result: CodegraphExplainResult = {
    kind: 'explain',
    subject,
    ambiguous: false,
    candidates: [],
    testMetadata,
    callers: callers.slice(0, request.limit),
    callersTotal: callers.length,
    testCallers: testCallers === null ? null : testCallers.slice(0, request.limit),
    testCallersTotal: testCallers === null ? null : testCallers.length,
    callees: callees.slice(0, request.limit),
    calleesTotal: callees.length,
    testCallees: testCallees === null ? null : testCallees.slice(0, request.limit),
    testCalleesTotal: testCallees === null ? null : testCallees.length,
    tests: testMetadata ? reachableTests : null,
    testsTotal: testMetadata ? matching.length : null,
    testsTruncated: testMetadata ? exhausted || matching.length > reachableTests.length : null,
    risk: subjectRisk(risk, subject, hits, request.depth, exhausted),
  }
  return workspace === undefined ? result : withWorkspaceScope(workspace, result)
}

/**
 * Map one changed file to its indexed declarations. A file absent from the index still appears in
 * the answer with `indexed: false` so a new or excluded path is not silently treated as unchanged.
 */
function changedFileOf(db: DatabaseSync, path: string): CodegraphChangedFile {
  const symbols = rows(
    db,
    `SELECT ${nodeColumns(db)} FROM nodes n
      WHERE n.file_path = ? AND n.kind <> 'file'
      ORDER BY n.start_line, n.start_column, n.end_line, n.end_column, n.id`,
    path,
  ).map(row => toNode(row))
  const indexed = symbols.length > 0
    || scalar(db, 'SELECT count(*) AS c FROM nodes n WHERE n.file_path = ?', path) > 0
    || scalar(db, 'SELECT count(*) AS c FROM files WHERE path = ?', path) > 0
  const isTest = hasTable(db, 'test_files')
    && scalar(db, 'SELECT count(*) AS c FROM test_files WHERE path = ?', path) > 0
  return {
    path,
    indexed,
    ...isTest ? { isTest: true } : {},
    symbols,
  }
}

/** Project files modified on disk since indexing, the no-git fallback for changed files. */
function staleChangedPaths(db: DatabaseSync, projectRoot: string, control?: QueryControl): string[] {
  throwIfQueryCancelled(control)
  const changed: string[] = []
  for (const row of rows(db, 'SELECT path, modified_at FROM files ORDER BY path')) {
    throwIfQueryCancelled(control)
    const candidate = stalenessCandidate(row)
    if (isStale(projectRoot, candidate.path, candidate.modifiedAt)) changed.push(candidate.path)
  }
  return changed
}

/**
 * Async version of the no-git fallback: the same ordered rows, but mtime checks run in bounded
 * batches off the main thread so a large workspace's changed query does not freeze the host.
 */
async function staleChangedPathsAsync(db: DatabaseSync, projectRoot: string, control?: QueryControl): Promise<string[]> {
  throwIfQueryCancelled(control)
  const candidates = rows(db, 'SELECT path, modified_at FROM files ORDER BY path').map(row => stalenessCandidate(row))
  const changed: string[] = []
  for (let offset = 0; offset < candidates.length; offset += STALENESS_STAT_CONCURRENCY) {
    throwIfQueryCancelled(control)
    const batch = candidates.slice(offset, offset + STALENESS_STAT_CONCURRENCY)
    const stale = await Promise.all(batch.map(candidate => isStaleAsync(projectRoot, candidate)))
    for (let index = 0; index < batch.length; index += 1) {
      if (stale[index]) changed.push(batch[index]!.path)
    }
  }
  return changed
}

/** Whether a source path sits at or under a normalized path filter. */
function inPathScope(path: string | undefined, scope: string): boolean {
  return path !== undefined && (path === scope || path.startsWith(`${scope}/`))
}

/**
 * Build the graph-only risk summary shared by `changed` and hunk-based `review`.
 *
 * `filtered` is the full reverse-reachability surface after any path filter and before limits, so
 * counts do not shrink just because the returned list was capped. `symbolHitIds` holds each changed
 * symbol's full hit set and is the basis for deciding which changed production symbols no indexed
 * test reaches. Absent test metadata yields unknown (`null`) test-derived figures, never zero.
 */
function changedRiskFor(
  risk: RiskRequest,
  symbols: readonly CodegraphNode[],
  symbolHitIds: Map<string, CodegraphNodeId[]>,
  filtered: readonly { readonly subject: CodegraphNode; readonly hit: ImpactHit }[],
  depth: number,
  metadata: boolean,
  exhaustedWalk: boolean,
): CodegraphRisk {
  risk.assertActive()
  const db = risk.db
  const unresolved = unresolvedCounts(db)?.likelyInternal ?? null
  const exported = symbols.filter(symbol => symbol.isExported).length
  if (!metadata) {
    return {
      testMetadata: false,
      directProduction: null,
      transitiveProduction: null,
      indexedTests: null,
      directTests: null,
      transitiveTests: null,
      directCallersWithoutIndexedTest: null,
      directCallersChecked: 0,
      walkExhausted: exhaustedWalk,
      unresolvedLikelyInternal: unresolved,
      changedSymbols: symbols.length,
      changedExported: exported,
      changedProductionSymbols: null,
      symbolsWithoutIndexedTest: null,
    }
  }
  const allHitIds = new Set<CodegraphNodeId>()
  for (const ids of symbolHitIds.values()) {
    risk.assertActive()
    for (const id of ids) allHitIds.add(id)
  }
  const testIds = risk.testNodeIds([...allHitIds])
  const counts = riskHitCounts(filtered.map(candidate => candidate.hit), testIds)
  const directCallers = filtered
    .filter(candidate => candidate.hit.distance === 1 && !testIds.has(candidate.hit.node))
    .map(candidate => candidate.hit.node)
  const gap = directCallerGap(risk, directCallers, depth)
  const filteredIds = new Set(filtered.map(candidate => candidate.hit.node))
  const productionSymbols = symbols.filter(symbol => symbol.isTest !== true)
  let symbolsWithoutIndexedTest = 0
  for (const symbol of productionSymbols) {
    risk.assertActive()
    const ids = symbolHitIds.get(symbol.id)!
    if (!ids.some(id => testIds.has(id) && filteredIds.has(id))) symbolsWithoutIndexedTest += 1
  }
  return {
    testMetadata: true,
    directProduction: counts.directProduction,
    transitiveProduction: counts.transitiveProduction,
    indexedTests: counts.directTests + counts.transitiveTests,
    directTests: counts.directTests,
    transitiveTests: counts.transitiveTests,
    directCallersWithoutIndexedTest: gap.withoutTest,
    directCallersChecked: gap.checked,
    walkExhausted: exhaustedWalk || gap.exhausted,
    unresolvedLikelyInternal: unresolved,
    changedSymbols: symbols.length,
    changedExported: exported,
    changedProductionSymbols: productionSymbols.length,
    symbolsWithoutIndexedTest,
  }
}

/**
 * Map current workspace changes to declarations and report every production and test dependent.
 *
 * Explicit changed paths (for example from `git diff`) are mapped directly; without them the store
 * falls back to indexed files whose on-disk state drifted since the index recorded it. Every mapped
 * declaration is walked through the same reverse-reachability walk as `impact`, and entries reached
 * from more than one changed declaration are reported once at their nearest distance.
 * @param db - the open graph connection.
 * @param request - the changed query with supplied paths or the staleness fallback.
 * @param walk - the reverse-reachability walk configured by the store plugin.
 * @returns changed files with their declarations and the grouped impact surface.
 */
export function changed(
  db: DatabaseSync,
  request: CodegraphChangedRequest,
  walk: ImpactWalk,
  workspace?: WorkspaceContext,
  control?: QueryControl,
): CodegraphChangedResult {
  throwIfQueryCancelled(control)
  if (workspace !== undefined) return changedWorkspace(db, request, walk, workspace, control)
  if (request.files! !== undefined) {
    const explicit = explicitChangedPaths(request)
    return changedFromPaths(db, request, walk, explicit.paths, explicit.source, control)
  }
  return changedFromPaths(db, request, walk, staleChangedPaths(db, request.projectRoot!, control), 'staleness', control)
}

/**
 * Async counterpart used by the store: explicit paths take the same synchronous mapping, while the
 * no-git fallback stats files in bounded async batches instead of blocking on every statSync.
 */
export async function changedAsync(
  db: DatabaseSync,
  request: CodegraphChangedRequest,
  walk: ImpactWalk,
  workspace?: WorkspaceContext,
  control?: QueryControl,
): Promise<CodegraphChangedResult> {
  throwIfQueryCancelled(control)
  if (workspace !== undefined) return changedWorkspaceAsync(db, request, walk, workspace, control)
  if (request.files! !== undefined) {
    const explicit = explicitChangedPaths(request)
    return changedFromPaths(db, request, walk, explicit.paths, explicit.source, control)
  }
  const paths = await staleChangedPathsAsync(db, request.projectRoot!, control)
  throwIfQueryCancelled(control)
  return changedFromPaths(db, request, walk, paths, 'staleness', control)
}

/** Normalize and deduplicate caller-supplied changed paths. */
function explicitChangedPaths(request: CodegraphChangedRequest): {
  readonly paths: string[]
  readonly source: CodegraphChangedResult['source']
} {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const raw of request.files! as readonly string[]) {
    const normalized = normalizeScope(raw)
    if (normalized === undefined || seen.has(normalized)) continue
    seen.add(normalized)
    paths.push(normalized)
  }
  return { paths, source: request.source ?? 'files' }
}

/** Map already-resolved changed paths to declarations and their reverse-reachability surface. */
function changedFromPaths(
  db: DatabaseSync,
  request: CodegraphChangedRequest,
  walk: ImpactWalk,
  paths: string[],
  source: CodegraphChangedResult['source'],
  control?: QueryControl,
): CodegraphChangedResult {
  throwIfQueryCancelled(control)
  const changedFiles = paths.map(path => changedFileOf(db, path))
  const metadata = hasTestMetadata(db)
  const changedSymbols = changedFiles.flatMap(file => file.symbols)
  const symbolHitIds = new Map<string, CodegraphNodeId[]>()
  const nearest = new Map<string, { readonly subject: CodegraphNode; readonly hit: ImpactHit }>()
  const requestRisk = new RiskRequest(db, walk, control)
  let exhaustedWalk = false
  for (const file of changedFiles) {
    requestRisk.assertActive()
    for (const symbol of file.symbols) {
      requestRisk.assertActive()
      const { hits, exhausted } = requestRisk.walk(symbol.id, request.depth)
      if (exhausted) exhaustedWalk = true
      const hitIds = hits.map(hit => hit.node)
      symbolHitIds.set(symbol.id, hitIds)
      for (const hit of hits) {
        const existing = nearest.get(hit.node)
        if (existing === undefined || hit.distance < existing.hit.distance) {
          nearest.set(hit.node, { subject: symbol, hit })
        }
      }
    }
  }
  const candidates = [...nearest.values()].sort((a, b) => a.hit.distance - b.hit.distance)
  const scope = normalizeScope(request.path)
  let filtered = candidates
  if (scope !== undefined) {
    const affected = nodesByIds(db, candidates.map(candidate => candidate.hit.node))
    filtered = candidates.filter(candidate => inPathScope(affected.get(candidate.hit.node)?.filePath, scope))
  }
  const kept = filtered.slice(0, request.limit)
  const byId = nodesByIds(db, idsForHits(kept.map(candidate => candidate.hit)))
  const entries: CodegraphImpactEntry[] = []
  for (const candidate of kept) {
    const entry = impactEntryOf(candidate.subject, candidate.hit, byId)
    if (entry !== null) entries.push(entry)
  }
  const total = filtered.length
  const counts = requestRisk.splitTestCounts(filtered.map(candidate => candidate.hit.node))
  const risk = changedRiskFor(requestRisk, changedSymbols, symbolHitIds, filtered, request.depth, metadata, exhaustedWalk)
  return {
    kind: 'changed',
    source,
    files: changedFiles,
    entries,
    total,
    truncated: exhaustedWalk || total > entries.length,
    ambiguous: false,
    candidates: [],
    productionCount: counts.productionCount,
    testCount: counts.testCount,
    risk,
  }
}

/**
 * Hunk-aware review context: keep only declarations intersecting supplied changed spans, then report
 * their direct non-test callers, reachable indexed tests and the shared graph-only risk summary.
 *
 * `tests` entries include test declarations reached at any distance within `depth`; `entries` holds
 * only distance-1 callers that are not marked as tests when test metadata exists. Risk is computed
 * over the full hit surface after any path filter and before either list is capped. Spans and line
 * ranges come from the caller: the store does not parse diffs and does not read source.
 * @param db - the open graph connection.
 * @param request - changed files with new-side spans, depth, limit and optional path filter.
 * @param walk - the reverse-reachability walk configured by the store plugin.
 * @returns matched files and symbols, compact callers/tests and risk facts.
 */
export function review(
  db: DatabaseSync,
  request: CodegraphReviewRequest,
  walk: ImpactWalk,
  workspace?: WorkspaceContext,
  control?: QueryControl,
): CodegraphReviewResult {
  throwIfQueryCancelled(control)
  if (workspace !== undefined) return reviewWorkspace(db, request, walk, workspace, control)
  const scope = normalizeScope(request.path)
  const files: CodegraphReviewFileResult[] = []
  const seen = new Set<string>()
  for (const requested of request.files!) {
    const path = normalizeScope(requested.path)
    if (path === undefined || seen.has(path)) continue
    seen.add(path)
    if (scope !== undefined && !inPathScope(path, scope)) continue
    const file = changedFileOf(db, path)
    const symbols = file.symbols.filter(symbol => requested.spans.some(
      span => symbol.startLine <= span.end && symbol.endLine >= span.start,
    ))
    files.push({
      path,
      indexed: file.indexed,
      ...file.isTest === true ? { isTest: true as const } : {},
      symbols,
      spans: requested.spans,
    })
  }
  const metadata = hasTestMetadata(db)
  const changedSymbols = files.flatMap(file => file.symbols)
  const symbolHitIds = new Map<string, CodegraphNodeId[]>()
  const nearest = new Map<string, { readonly subject: CodegraphNode; readonly hit: ImpactHit }>()
  const requestRisk = new RiskRequest(db, walk, control)
  let exhaustedWalk = false
  for (const symbol of changedSymbols) {
    requestRisk.assertActive()
    const { hits, exhausted } = requestRisk.walk(symbol.id, request.depth)
    if (exhausted) exhaustedWalk = true
    symbolHitIds.set(symbol.id, hits.map(hit => hit.node))
    for (const hit of hits) {
      const existing = nearest.get(hit.node)
      if (existing === undefined || hit.distance < existing.hit.distance) {
        nearest.set(hit.node, { subject: symbol, hit })
      }
    }
  }
  const candidates = [...nearest.values()].sort((a, b) => a.hit.distance - b.hit.distance)
  let filtered = candidates
  if (scope !== undefined) {
    const affected = nodesByIds(db, candidates.map(candidate => candidate.hit.node))
    filtered = candidates.filter(candidate => inPathScope(affected.get(candidate.hit.node)?.filePath, scope))
  }
  const allHitIds = new Set<CodegraphNodeId>()
  for (const ids of symbolHitIds.values()) {
    requestRisk.assertActive()
    for (const id of ids) allHitIds.add(id)
  }
  const testIds = requestRisk.testNodeIds([...allHitIds])
  const directCallersAll = filtered.filter(candidate => candidate.hit.distance === 1 && !testIds.has(candidate.hit.node))
  const directCallers = directCallersAll.slice(0, request.limit)
  const reachableTests = filtered.filter(candidate => testIds.has(candidate.hit.node))
  const keptTests = reachableTests.slice(0, request.limit)
  const byId = nodesByIds(db, idsForHits([...directCallers, ...keptTests].map(candidate => candidate.hit)))
  const entries: CodegraphImpactEntry[] = []
  for (const candidate of directCallers) {
    const entry = impactEntryOf(candidate.subject, candidate.hit, byId)
    if (entry !== null) entries.push(entry)
  }
  const tests: CodegraphImpactEntry[] = []
  for (const candidate of keptTests) {
    const entry = impactEntryOf(candidate.subject, candidate.hit, byId)
    if (entry !== null) tests.push(entry)
  }
  return {
    kind: 'review',
    files,
    entries,
    total: directCallersAll.length,
    truncated: exhaustedWalk || directCallersAll.length > entries.length,
    tests,
    testsTotal: reachableTests.length,
    testsTruncated: exhaustedWalk || reachableTests.length > tests.length,
    productionCount: directCallersAll.length,
    testCount: reachableTests.length,
    risk: changedRiskFor(requestRisk, changedSymbols, symbolHitIds, filtered, request.depth, metadata, exhaustedWalk),
  }
}

/** Whether a workspace changed entry names the selected root filter. */
function workspaceChangedFilesOf(
  db: DatabaseSync,
  rootId: string,
  path: string,
  workspace: WorkspaceContext,
): CodegraphChangedFile {
  const root = workspace.byId.get(rootId)
  const symbols = rows(
    db,
    `SELECT ${nodeColumns(db, true)} FROM nodes n
      WHERE n.root_id = ? AND n.file_path = ? AND n.kind <> 'file'
      ORDER BY n.start_line, n.start_column, n.end_line, n.end_column, n.id`,
    rootId,
    path,
  ).map(row => toNode(row, rowStamp(workspace, row)))
  const indexed = symbols.length > 0
    || scalar(db, 'SELECT count(*) AS c FROM nodes n WHERE n.root_id = ? AND n.file_path = ?', rootId, path) > 0
    || scalar(db, 'SELECT count(*) AS c FROM files WHERE root_id = ? AND path = ?', rootId, path) > 0
  const isTest = hasTable(db, 'test_files')
    && scalar(db, 'SELECT count(*) AS c FROM test_files WHERE root_id = ? AND path = ?', rootId, path) > 0
  return {
    ...root === undefined ? {} : { rootId: root.rootId, rootLabel: root.label },
    path,
    indexed,
    ...isTest ? { isTest: true } : {},
    symbols,
  }
}

/** Build workspace changed files from explicit root-scoped entries, preserving order and dropping duplicates. */
function workspaceChangedEntries(
  entries: readonly { readonly rootId: string; readonly path: string }[],
  workspace: WorkspaceContext,
): { readonly rootId: string; readonly path: string }[] {
  const out: { readonly rootId: string; readonly path: string }[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const path = normalizeScope(entry.path)
    if (path === undefined || !workspace.byId.has(entry.rootId)) continue
    const key = `${entry.rootId}\u0000${path}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ rootId: entry.rootId, path })
  }
  return out
}

/** Sync no-git staleness fallback across all roots of a schema-v5 workspace graph. */
function staleWorkspaceEntries(db: DatabaseSync, workspace: WorkspaceContext, control?: QueryControl): { readonly rootId: string; readonly path: string }[] {
  throwIfQueryCancelled(control)
  const changed: { readonly rootId: string; readonly path: string }[] = []
  const rowsFound = rows(db, 'SELECT root_id, path, modified_at FROM files WHERE root_id IS NOT NULL ORDER BY root_id, path')
  for (const row of rowsFound) {
    throwIfQueryCancelled(control)
    const rootId = row['root_id']
    if (typeof rootId !== 'string') continue
    const root = workspace.byId.get(rootId)
    if (root === undefined) continue
    const candidate = stalenessCandidate(row, workspace)
    if (isStale(root.path, candidate.path, candidate.modifiedAt, root.path)) changed.push({ rootId, path: candidate.path })
  }
  return changed
}

/** Async no-git staleness fallback across all roots of a schema-v5 workspace graph. */
async function staleWorkspaceEntriesAsync(db: DatabaseSync, workspace: WorkspaceContext, control?: QueryControl): Promise<{ readonly rootId: string; readonly path: string }[]> {
  throwIfQueryCancelled(control)
  const found = rows(db, 'SELECT root_id, path, modified_at FROM files WHERE root_id IS NOT NULL ORDER BY root_id, path')
  const candidates: { readonly rootId: string; readonly candidate: StalenessCandidate }[] = []
  for (const row of found) {
    const rootId = row['root_id']
    if (typeof rootId !== 'string') continue
    const root = workspace.byId.get(rootId)
    if (root === undefined) continue
    candidates.push({ rootId, candidate: stalenessCandidate(row, workspace) })
  }
  const changed: { readonly rootId: string; readonly path: string }[] = []
  for (let offset = 0; offset < candidates.length; offset += STALENESS_STAT_CONCURRENCY) {
    throwIfQueryCancelled(control)
    const batch = candidates.slice(offset, offset + STALENESS_STAT_CONCURRENCY)
    const stale = await Promise.all(batch.map(entry => isStaleAsync(entry.candidate.rootPath ?? '', entry.candidate)))
    for (let index = 0; index < batch.length; index += 1) {
      if (stale[index]) changed.push({ rootId: batch[index]!.rootId, path: batch[index]!.candidate.path })
    }
  }
  return changed
}

/** Shared reverse-reachability surface for workspace changed and review queries. */
function workspaceChangedSurface(
  db: DatabaseSync,
  request: CodegraphChangedRequest | CodegraphReviewRequest,
  risk: RiskRequest,
  changedFiles: readonly CodegraphChangedFile[],
  workspace: WorkspaceContext,
  control?: QueryControl,
): {
  readonly metadata: boolean
  readonly changedSymbols: readonly CodegraphNode[]
  readonly symbolHitIds: Map<CodegraphNodeId, CodegraphNodeId[]>
  readonly filtered: readonly { readonly subject: CodegraphNode; readonly hit: ImpactHit }[]
  readonly exhaustedWalk: boolean
  readonly byId: ReadonlyMap<string, CodegraphNode>
} {
  throwIfQueryCancelled(control)
  const metadata = hasTestMetadata(db)
  const changedSymbols = changedFiles.flatMap(file => file.symbols)
  const symbolHitIds = new Map<CodegraphNodeId, CodegraphNodeId[]>()
  const nearest = new Map<string, { readonly subject: CodegraphNode; readonly hit: ImpactHit }>()
  let exhaustedWalk = false
  for (const file of changedFiles) {
    risk.assertActive()
    for (const symbol of file.symbols) {
      risk.assertActive()
      const { hits, exhausted } = risk.walk(symbol.id, request.depth)
      if (exhausted) exhaustedWalk = true
      symbolHitIds.set(symbol.id, hits.map(hit => hit.node))
      for (const hit of hits) {
        const existing = nearest.get(hit.node)
        if (existing === undefined || hit.distance < existing.hit.distance) {
          nearest.set(hit.node, { subject: symbol, hit })
        }
      }
    }
  }
  const candidates = [...nearest.values()].sort((a, b) => a.hit.distance - b.hit.distance)
  const scope = normalizeScope(request.path)
  let filtered = candidates
  if (scope !== undefined) {
    const affected = nodesByIds(db, candidates.map(candidate => candidate.hit.node), workspace)
    filtered = candidates.filter(candidate => inPathScope(affected.get(candidate.hit.node)?.filePath, scope))
  }
  return { metadata, changedSymbols, symbolHitIds, filtered, exhaustedWalk, byId: new Map() }
}

/** Workspace changed answer over root-scoped explicit entries or the staleness fallback. */
function changedWorkspace(
  db: DatabaseSync,
  request: CodegraphChangedRequest,
  walk: ImpactWalk,
  workspace: WorkspaceContext,
  control?: QueryControl,
  explicit?: readonly { readonly rootId: string; readonly path: string }[],
  explicitSource?: 'files' | 'git' | 'staleness',
): CodegraphChangedResult {
  throwIfQueryCancelled(control)
  const selected = workspace.resolve(request.root)
  const sourceEntries = explicit ?? request.workspaceFiles ?? staleWorkspaceEntries(db, workspace, control)
  const entries = workspaceChangedEntries(sourceEntries, workspace).filter(entry => selected === undefined || entry.rootId === selected)
  const changedFiles = entries.map(entry => workspaceChangedFilesOf(db, entry.rootId, entry.path, workspace))
  const requestRisk = new RiskRequest(db, walk, control)
  const surface = workspaceChangedSurface(db, request, requestRisk, changedFiles, workspace, control)
  const kept = surface.filtered.slice(0, request.limit)
  const needIds = new Set<CodegraphNodeId>()
  for (const candidate of kept) for (const id of idsForHits([candidate.hit])) needIds.add(id)
  const byId = nodesByIds(db, [...needIds], workspace)
  const result: CodegraphImpactEntry[] = []
  for (const candidate of kept) {
    const entry = impactEntryOf(candidate.subject, candidate.hit, byId)
    if (entry !== null) result.push(entry)
  }
  const total = surface.filtered.length
  const counts = requestRisk.splitTestCounts(surface.filtered.map(candidate => candidate.hit.node))
  return withWorkspaceScope(workspace, {
    kind: 'changed' as const,
    source: explicitSource ?? (explicit !== undefined || request.workspaceFiles !== undefined ? (request.source ?? 'files' as const) : 'staleness' as const),
    files: changedFiles,
    entries: result,
    total,
    truncated: surface.exhaustedWalk || total > result.length,
    ambiguous: false as const,
    candidates: [],
    productionCount: counts.productionCount,
    testCount: counts.testCount,
    risk: changedRiskFor(requestRisk, surface.changedSymbols, surface.symbolHitIds, surface.filtered, request.depth, surface.metadata, surface.exhaustedWalk),
  })
}

/** Async workspace changed answer used by the store query path. */
async function changedWorkspaceAsync(
  db: DatabaseSync,
  request: CodegraphChangedRequest,
  walk: ImpactWalk,
  workspace: WorkspaceContext,
  control?: QueryControl,
): Promise<CodegraphChangedResult> {
  throwIfQueryCancelled(control)
  if (request.workspaceFiles !== undefined) return changedWorkspace(db, request, walk, workspace, control, request.workspaceFiles)
  const explicit = await staleWorkspaceEntriesAsync(db, workspace, control)
  throwIfQueryCancelled(control)
  return changedWorkspace(db, request, walk, workspace, control, explicit, request.source ?? 'staleness')
}

/** Workspace review answer: per-root hunks map to that root's declarations, walks may cross roots. */
function reviewWorkspace(
  db: DatabaseSync,
  request: CodegraphReviewRequest,
  walk: ImpactWalk,
  workspace: WorkspaceContext,
  control?: QueryControl,
): CodegraphReviewResult {
  throwIfQueryCancelled(control)
  const selected = workspace.resolve(request.root)
  const scope = normalizeScope(request.path)
  const requestedFiles: readonly { readonly rootId: string; readonly path: string; readonly spans: readonly { readonly start: number; readonly end: number }[] }[] =
    request.workspaceFiles !== undefined
      ? request.workspaceFiles
      : request.files!.map(file => ({ rootId: workspace.requireRoot(request.root, 'files'), path: file.path, spans: file.spans }))
  const files: CodegraphReviewFileResult[] = []
  const seen = new Set<string>()
  for (const requested of requestedFiles) {
    throwIfQueryCancelled(control)
    if (selected !== undefined && requested.rootId !== selected) continue
    const path = normalizeScope(requested.path)
    if (path === undefined || !workspace.byId.has(requested.rootId)) continue
    const key = `${requested.rootId}\u0000${path}`
    if (seen.has(key)) continue
    seen.add(key)
    if (scope !== undefined && !inPathScope(path, scope)) continue
    const file = workspaceChangedFilesOf(db, requested.rootId, path, workspace)
    const symbols = file.symbols.filter(symbol => requested.spans.some(
      span => symbol.startLine <= span.end && symbol.endLine >= span.start,
    ))
    const root = workspace.byId.get(requested.rootId)
    files.push({
      rootId: requested.rootId,
      rootLabel: root?.label ?? requested.rootId,
      path,
      indexed: file.indexed,
      ...file.isTest === true ? { isTest: true as const } : {},
      symbols,
      spans: requested.spans,
    })
  }
  const requestRisk = new RiskRequest(db, walk, control)
  const surface = workspaceChangedSurface(db, request, requestRisk, files, workspace, control)
  const allHitIds = new Set<CodegraphNodeId>()
  for (const ids of surface.symbolHitIds.values()) for (const id of ids) allHitIds.add(id)
  const testIds = requestRisk.testNodeIds([...allHitIds])
  const directCallersAll = surface.filtered.filter(candidate => candidate.hit.distance === 1 && !testIds.has(candidate.hit.node))
  const directCallers = directCallersAll.slice(0, request.limit)
  const reachableTests = surface.filtered.filter(candidate => testIds.has(candidate.hit.node))
  const keptTests = reachableTests.slice(0, request.limit)
  const wantIds = new Set<CodegraphNodeId>()
  for (const candidate of [...directCallers, ...keptTests]) for (const id of idsForHits([candidate.hit])) wantIds.add(id)
  const byId = nodesByIds(db, [...wantIds], workspace)
  const entries: CodegraphImpactEntry[] = []
  for (const candidate of directCallers) {
    const entry = impactEntryOf(candidate.subject, candidate.hit, byId)
    if (entry !== null) entries.push(entry)
  }
  const tests: CodegraphImpactEntry[] = []
  for (const candidate of keptTests) {
    const entry = impactEntryOf(candidate.subject, candidate.hit, byId)
    if (entry !== null) tests.push(entry)
  }
  return withWorkspaceScope(workspace, {
    kind: 'review' as const,
    files,
    entries,
    total: directCallersAll.length,
    truncated: surface.exhaustedWalk || directCallersAll.length > entries.length,
    tests,
    testsTotal: reachableTests.length,
    testsTruncated: surface.exhaustedWalk || reachableTests.length > tests.length,
    productionCount: directCallersAll.length,
    testCount: reachableTests.length,
    risk: changedRiskFor(requestRisk, surface.changedSymbols, surface.symbolHitIds, surface.filtered, request.depth, surface.metadata, surface.exhaustedWalk),
  })
}

/**
 * Directory grouping used by the overview. This is a deterministic display grouping, not a claim
 * that the directories are architectural boundaries: `packages/tool/src/index.ts` and
 * `crates/indexer-rust/src/lib.rs` group by their first two segments, everything else by its first.
 */
function overviewModuleSql(column: string): string {
  const normalized = `replace(${column}, char(92), '/')`
  const firstSlash = `instr(${normalized}, '/')`
  const first = `substr(${normalized}, 1, ${firstSlash} - 1)`
  const rest = `substr(${normalized}, ${firstSlash} + 1)`
  return `CASE WHEN ${firstSlash} = 0 THEN '.' WHEN lower(${first}) IN ('packages', 'apps', 'libs', 'crates', 'plugins', 'services', 'modules', 'examples') AND instr(${rest}, '/') > 0 THEN ${first} || '/' || substr(${rest}, 1, instr(${rest}, '/') - 1) ELSE ${first} END`
}

type OverviewEdgeKey = 'outCalls' | 'outImports' | 'outReferences' | 'outTypeOf' | 'outOther'
  | 'inCalls' | 'inImports' | 'inReferences' | 'inTypeOf' | 'inOther'

/** One mutable accumulator for a module while the SQL aggregates are folded together. */
type OverviewModuleAccumulator = { -readonly [K in keyof CodegraphOverviewModule]: CodegraphOverviewModule[K] }

/** The edge family a resolved relationship kind belongs to in the overview. */
function overviewEdgeFamily(kind: string): 'Calls' | 'Imports' | 'References' | 'TypeOf' | 'Other' {
  switch (kind) {
    case 'calls': return 'Calls'
    case 'imports': return 'Imports'
    case 'references': return 'References'
    case 'type_of': return 'TypeOf'
    default: return 'Other'
  }
}

/** Compare two strings by code unit, independent of the host locale. */
function compareCodeUnits(left: string, right: string): number {
  return Number(left > right) - Number(left < right)
}

/**
 * Aggregate a compact, read-only architecture overview from resolved graph edges. No source files
 * are read and no model is called. Modules are directory groupings; hubs are symbols ranked by
 * resolved incoming edges. Test code is excluded by default when the graph records test metadata;
 * a graph without that metadata reports scope `all` and `tests: null` rather than pretending it can
 * separate test helpers from production dependencies.
 * @param db - the open graph connection.
 * @param request - the overview query with its test-scope and list-size bounds.
 * @returns graph and scope totals, modules, hubs, test-presence clues, unresolved counts and truncation flags.
 */

/** Unresolved totals for one root of a workspace graph, independent of graph-wide stats. */
function workspaceUnresolvedCounts(db: DatabaseSync, rootId: string): { total: number; likelyInternal: number } | null {
  if (!hasTable(db, 'unresolved_refs')) return null
  const columns = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<Record<string, unknown>>
  const total = scalar(db, 'SELECT count(*) AS c FROM unresolved_refs WHERE root_id = ?', rootId)
  const likelyInternal = columns.some(column => column['name'] === 'likely_external')
    ? scalar(db, 'SELECT count(*) AS c FROM unresolved_refs WHERE root_id = ? AND COALESCE(likely_external, 0) = 0', rootId)
    : total
  return { total, likelyInternal }
}

/** Schema-v5 overview: root-qualified modules, optional single-root internal-only statistics. */
function overviewWorkspace(db: DatabaseSync, request: CodegraphOverviewRequest, workspace: WorkspaceContext, control?: QueryControl): CodegraphOverviewResult {
  throwIfQueryCancelled(control)
  const selectedRoot = workspace.resolve(request.root)
  const selectedRootInfo = selectedRoot === undefined ? undefined : workspace.byId.get(selectedRoot)
  if (selectedRoot !== undefined && selectedRootInfo === undefined) {
    throw new CodegraphError(`an indexed workspace names unknown root "${selectedRoot}"`, 'CODEGRAPH_MALFORMED_INDEX')
  }
  const testMetadata = hasTable(db, 'test_nodes') && hasTable(db, 'test_files')
  const scope: 'production' | 'all' = testMetadata && request.includeTests !== true ? 'production' : 'all'
  const nodeScope = scope === 'production'
    ? 'NOT EXISTS (SELECT 1 FROM test_nodes tn WHERE tn.node_id = n.id)'
    : '1 = 1'
  const fileScope = scope === 'production'
    ? 'NOT EXISTS (SELECT 1 FROM test_files tf WHERE tf.root_id = f.root_id AND tf.path = f.path)'
    : '1 = 1'
  const nodeFilter = selectedRoot === undefined ? '' : ' AND n.root_id = ?'
  const rootParams = selectedRoot === undefined ? [] : [selectedRoot]
  // A single left join answers test membership for every node aggregate. The correlated EXISTS
  // forms remain only in the fallback hub/total paths where they are not the dominant cost.
  const nodeScopeWithTestJoin = testMetadata && scope === 'production' ? 'tn.node_id IS NULL' : '1 = 1'
  const testSymbolWithTestJoin = testMetadata ? 'tn.node_id IS NOT NULL' : '0'

  // Every base total and module count is aggregated in SQL. Window totals share the grouped scan,
  // so a large graph never streams every node, file and edge through JavaScript just to be tallied.
  const testFileExpr = (alias: string): string => testMetadata
    ? `EXISTS (SELECT 1 FROM test_files tf WHERE tf.root_id = ${alias}.root_id AND tf.path = ${alias}.path)`
    : '0'
  const testNodeExpr = (alias: string): string => testMetadata
    ? `EXISTS (SELECT 1 FROM test_nodes tn WHERE tn.node_id = ${alias}.id)`
    : '0'
  const fileRows = rows(
    db,
    `SELECT m.module AS module, m.root_id AS root_id, m.files AS files,
            SUM(m.all_files) OVER () AS graph_files,
            SUM(m.files) OVER () AS scoped_files,
            SUM(m.test_files) OVER () AS test_files
       FROM (
         SELECT ${overviewModuleSql('f.path')} AS module, f.root_id AS root_id,
                count(*) AS all_files,
                SUM(CASE WHEN ${fileScope} THEN 1 ELSE 0 END) AS files,
                SUM(CASE WHEN ${testFileExpr('f')} THEN 1 ELSE 0 END) AS test_files
           FROM files f ${selectedRoot === undefined ? '' : 'WHERE f.root_id = ?'}
          GROUP BY f.root_id, module
       ) m`,
    ...rootParams,
  )
  const graphFiles = Number(fileRows[0]?.['graph_files'] ?? 0)
  const files = Number(fileRows[0]?.['scoped_files'] ?? 0)
  const testFiles = testMetadata ? Number(fileRows[0]?.['test_files'] ?? 0) : 0

  const nodeRows = rows(
    db,
    `SELECT m.module AS module, m.root_id AS root_id, m.symbols AS symbols, m.exported AS exported,
            SUM(m.all_nodes) OVER () AS graph_nodes,
            SUM(m.symbols) OVER () AS scoped_symbols,
            SUM(m.exported) OVER () AS scoped_exported,
            SUM(m.test_symbols) OVER () AS test_symbols
       FROM (
         SELECT ${overviewModuleSql('n.file_path')} AS module, n.root_id AS root_id,
                count(*) AS all_nodes,
                SUM(CASE WHEN n.kind <> 'file' AND ${nodeScopeWithTestJoin} THEN 1 ELSE 0 END) AS symbols,
                SUM(CASE WHEN n.kind <> 'file' AND ${nodeScopeWithTestJoin} AND n.is_exported <> 0 THEN 1 ELSE 0 END) AS exported,
                SUM(CASE WHEN n.kind <> 'file' AND ${testSymbolWithTestJoin} THEN 1 ELSE 0 END) AS test_symbols
           FROM nodes n${testMetadata ? ' LEFT JOIN test_nodes tn ON tn.node_id = n.id' : ''} ${selectedRoot === undefined ? '' : 'WHERE n.root_id = ?'}
          GROUP BY n.root_id, module
       ) m`,
    ...rootParams,
  )
  const graphNodes = Number(nodeRows[0]?.['graph_nodes'] ?? 0)
  const symbols = Number(nodeRows[0]?.['scoped_symbols'] ?? 0)
  const exported = Number(nodeRows[0]?.['scoped_exported'] ?? 0)
  const testSymbols = Number(nodeRows[0]?.['test_symbols'] ?? 0)

  const modules = new Map<string, OverviewModuleAccumulator>()
  const moduleOf = (rootId: string | undefined, name: string): OverviewModuleAccumulator => {
    const key = `${rootId ?? ''}\u0000${name}`
    let module = modules.get(key)
    if (module === undefined) {
      const stamp = workspace.stamp(rootId)
      module = {
        module: name, files: 0, symbols: 0, exported: 0,
        ...(stamp ?? {}),
        outCalls: 0, outImports: 0, outReferences: 0, outTypeOf: 0, outOther: 0,
        inCalls: 0, inImports: 0, inReferences: 0, inTypeOf: 0, inOther: 0,
      }
      modules.set(key, module)
    }
    return module
  }
  for (const row of fileRows) {
    const scopedFiles = Number(row['files'])
    if (scopedFiles === 0) continue
    const rootId = typeof row['root_id'] === 'string' ? row['root_id'] : undefined
    const module = moduleOf(rootId, String(row['module']))
    module.files = scopedFiles
  }
  for (const row of nodeRows) {
    const rootId = typeof row['root_id'] === 'string' ? row['root_id'] : undefined
    const count = Number(row['symbols'])
    if (count === 0) continue
    const module = moduleOf(rootId, String(row['module']))
    module.symbols = count
    module.exported = Number(row['exported'])
  }

  // Graph edge totals and test-edge totals share one prepared aggregate. Cross-module edge families
  // are grouped by SQL and only the compact module/kind counts reach JavaScript.
  const edgeMetrics: string[] = []
  const edgeMetricParams: string[] = []
  if (selectedRoot === undefined) {
    edgeMetrics.push('(SELECT count(*) FROM edges) AS graph_edges')
  } else {
    edgeMetrics.push(`(SELECT count(*) FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE s.root_id = ? AND t.root_id = ?) AS graph_edges`)
    edgeMetricParams.push(selectedRoot, selectedRoot)
    edgeMetrics.push(`(SELECT count(*) FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind <> 'contains' AND (s.root_id = ? OR t.root_id = ?)
        AND (s.root_id IS NOT ? OR t.root_id IS NOT ?)) AS cross_root_edges_excluded`)
    edgeMetricParams.push(selectedRoot, selectedRoot, selectedRoot, selectedRoot)
  }
  let testProductionTargets = 0
  let testEdges = 0
  const edgeRow = (db.prepare(`SELECT ${edgeMetrics.join(', ')}`).get(...edgeMetricParams) ?? {}) as Record<string, unknown>
  const graphEdges = Number(edgeRow['graph_edges'] ?? 0)
  const crossRootEdgesExcluded = selectedRoot === undefined ? undefined : Number(edgeRow['cross_root_edges_excluded'] ?? 0)
  if (testMetadata && testSymbols > 0) {
    // Test edges are normally a small subset. Drive them from the test-node primary key and
    // follow the source index on edges; SQLite's cost model otherwise reorders this to a full
    // edges scan. One aggregate yields both totals, instead of evaluating the predicate twice.
    const testEdgeRow = (db.prepare(`SELECT count(*) AS test_edges, count(DISTINCT e.target) AS test_production_targets
      FROM test_nodes ts
      CROSS JOIN nodes s ON s.id = ts.node_id
      CROSS JOIN edges e ON e.source = ts.node_id
      CROSS JOIN nodes t ON t.id = e.target
      WHERE e.kind <> 'contains' AND t.kind <> 'file'${selectedRoot === undefined ? '' : ' AND s.root_id = ? AND t.root_id = ?'}
        AND NOT EXISTS (SELECT 1 FROM test_nodes tt WHERE tt.node_id = e.target)`).get(...rootParams, ...rootParams) ?? {}) as Record<string, unknown>
    testProductionTargets = Number(testEdgeRow['test_production_targets'] ?? 0)
    testEdges = Number(testEdgeRow['test_edges'] ?? 0)
  }

  const crossRows = rows(
    db,
    `SELECT s.root_id AS source_root, ${overviewModuleSql('s.file_path')} AS source_module,
            t.root_id AS target_root, ${overviewModuleSql('t.file_path')} AS target_module,
            e.kind AS kind, count(*) AS edges
       FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind <> 'contains' AND ${testNodeExpr('s') === '0' ? '1 = 1' : nodeScope.replace('n.id', 's.id')}
        AND ${testNodeExpr('t') === '0' ? '1 = 1' : nodeScope.replace('n.id', 't.id')}
        ${selectedRoot === undefined ? '' : 'AND s.root_id = ? AND t.root_id = ?'}
      GROUP BY s.root_id, source_module, t.root_id, target_module, e.kind`,
    ...rootParams, ...rootParams,
  )
  for (const row of crossRows) {
    const sourceRoot = typeof row['source_root'] === 'string' ? row['source_root'] : undefined
    const targetRoot = typeof row['target_root'] === 'string' ? row['target_root'] : undefined
    const sourceModule = String(row['source_module'])
    const targetModule = String(row['target_module'])
    const sourceKey = `${sourceRoot ?? ''}\u0000${sourceModule}`
    const targetKey = `${targetRoot ?? ''}\u0000${targetModule}`
    if (sourceKey === targetKey) continue
    const family = overviewEdgeFamily(String(row['kind']))
    const count = Number(row['edges'])
    const out = moduleOf(sourceRoot, sourceModule)
    const outKey = `out${family}` as OverviewEdgeKey
    out[outKey] += count
    const incoming = moduleOf(targetRoot, targetModule)
    const inKey = `in${family}` as OverviewEdgeKey
    incoming[inKey] += count
  }

  const sortedModules = [...modules.values()].sort((left, right) => {
    // Group by root label in code-unit order; a root without a label (or a global root-less
    // module) sorts last, and root ids break ties between labels or label-less roots.
    const leftLabel = left.rootLabel ?? ''
    const rightLabel = right.rootLabel ?? ''
    const labelOrder = leftLabel === rightLabel
      ? 0
      : leftLabel === ''
        ? 1
        : rightLabel === ''
          ? -1
          : compareCodeUnits(leftLabel, rightLabel)
    // Inside one root, larger modules lead and the module name is the deterministic tie-breaker,
    // matching the documented symbols-desc/module-asc contract.
    return labelOrder
      || compareCodeUnits(left.rootId ?? '', right.rootId ?? '')
      || right.symbols - left.symbols
      || compareCodeUnits(left.module, right.module)
  })
  const moduleTotal = sortedModules.length
  const keptModules = sortedModules.slice(0, request.limit)

  const isTestExpression = testMetadata
    ? 'CASE WHEN EXISTS (SELECT 1 FROM test_nodes tn WHERE tn.node_id = n.id) THEN 1 ELSE 0 END'
    : '0'
  // Rank hubs from the incoming aggregate alone. Nodes with zero incoming edges can only enter
  // the page when fewer than `limit` nodes have incoming edges; only that case pays for the full
  // two-sided ranking below. For the common page, outgoing degrees are counted for just the
  // winners instead of materializing outgoing counts for every node in the graph.
  const sourceNodeScope = nodeScope.replace('n.id', 'src.id')
  const rankedHubRows = request.limit > 0 && request.limit <= 512
    ? rows(
      db,
      `SELECT n.id AS id, n.name AS name, n.qualified_name AS qualified_name, n.kind AS kind,
              n.file_path AS file_path, n.start_line AS start_line, n.is_exported AS is_exported,
              n.root_id AS root_id, count(*) AS incoming,
              SUM(CASE WHEN e.kind = 'calls' THEN 1 ELSE 0 END) AS incoming_calls
         FROM edges e
         JOIN nodes src ON src.id = e.source
         JOIN nodes n ON n.id = e.target
        WHERE e.kind <> 'contains' AND src.kind <> 'file' AND n.kind <> 'file'
          AND ${sourceNodeScope} AND ${nodeScope}${selectedRoot === undefined ? '' : ' AND src.root_id = ? AND n.root_id = ?'}
        GROUP BY e.target
        ORDER BY incoming DESC, incoming_calls DESC, n.qualified_name ASC, n.id ASC
        LIMIT ?`,
      ...rootParams, ...rootParams, request.limit,
    )
    : []
  let hubRows: NodeRow[]
  if (rankedHubRows.length !== request.limit || request.limit <= 0) {
    hubRows = rows(
      db,
      `WITH scoped_nodes AS (
         SELECT n.id AS id, ${isTestExpression} AS is_test, n.root_id AS root_id
           FROM nodes n WHERE n.kind <> 'file' AND ${nodeScope}${nodeFilter}
       ), incoming AS (
         SELECT e.target AS id, count(*) AS incoming,
                COALESCE(SUM(CASE WHEN e.kind = 'calls' THEN 1 ELSE 0 END), 0) AS incoming_calls
           FROM edges e JOIN scoped_nodes src ON src.id = e.source
          WHERE e.kind <> 'contains'
          GROUP BY e.target
       ), outgoing AS (
         SELECT e.source AS id, count(*) AS outgoing
           FROM edges e JOIN scoped_nodes dst ON dst.id = e.target
          WHERE e.kind <> 'contains'
          GROUP BY e.source
       )
       SELECT n.name AS name, n.qualified_name AS qualified_name, n.kind AS kind,
              n.file_path AS file_path, n.start_line AS start_line, n.is_exported AS is_exported,
              n.root_id AS root_id, sn.is_test AS is_test,
              COALESCE(i.incoming, 0) AS incoming,
              COALESCE(i.incoming_calls, 0) AS incoming_calls,
              COALESCE(o.outgoing, 0) AS outgoing
         FROM nodes n JOIN scoped_nodes sn ON sn.id = n.id
         LEFT JOIN incoming i ON i.id = n.id
         LEFT JOIN outgoing o ON o.id = n.id
        ORDER BY incoming DESC, incoming_calls DESC, n.qualified_name ASC, n.id ASC
        LIMIT ?`,
      ...rootParams,
      request.limit,
    )
  } else {
    hubRows = rankedHubRows
    const hubIds = hubRows.map(row => String(row['id']))
    const placeholders = hubIds.map(() => '?').join(', ')
    const outgoingById = new Map<string, number>()
    const outgoingRows = rows(
      db,
      `SELECT e.source AS id, count(*) AS outgoing
         FROM edges e JOIN nodes dst ON dst.id = e.target
        WHERE e.kind <> 'contains' AND e.source IN (${placeholders}) AND dst.kind <> 'file'
          AND ${nodeScope.replace('n.id', 'dst.id')}${selectedRoot === undefined ? '' : ' AND dst.root_id = ?'}
        GROUP BY e.source`,
      ...hubIds, ...rootParams,
    )
    for (const row of outgoingRows) outgoingById.set(String(row['id']), Number(row['outgoing']))
    const testIds = new Set<string>()
    if (testMetadata && scope === 'all') {
      const testRows = rows(db, `SELECT node_id FROM test_nodes WHERE node_id IN (${placeholders})`, ...hubIds)
      for (const row of testRows) testIds.add(String(row['node_id']))
    }
    for (const row of hubRows) {
      const id = String(row['id'])
      row['is_test'] = testIds.has(id) ? 1 : 0
      row['outgoing'] = outgoingById.get(id) ?? 0
    }
  }
  const hubs = hubRows.map((row) => {
    const rootId = typeof row['root_id'] === 'string' ? row['root_id'] : undefined
    return {
      name: String(row['name']),
      qualifiedName: String(row['qualified_name']),
      kind: String(row['kind']),
      filePath: String(row['file_path']),
      startLine: Number(row['start_line']),
      exported: Number(row['is_exported']) !== 0,
      ...(workspace.stamp(rootId) ?? {}),
      ...(Number(row['is_test']) !== 0 ? { isTest: true } : {}),
      incoming: Number(row['incoming']),
      incomingCalls: Number(row['incoming_calls']),
      outgoing: Number(row['outgoing']),
    }
  })
  const hubTotal = symbols

  const tests: CodegraphOverviewResult['tests'] = testMetadata
    ? testSymbols === 0
      ? { files: testFiles, symbols: 0, productionTargets: 0, edges: 0 }
      : { files: testFiles, symbols: testSymbols, productionTargets: testProductionTargets, edges: testEdges }
    : null

  const unresolved = selectedRoot === undefined ? unresolvedCounts(db) : workspaceUnresolvedCounts(db, selectedRoot)
  return {
    kind: 'overview',
    testMetadata,
    scope: workspace.scopeInfo,
    symbolScope: scope,
    // Deprecated compatibility alias for readers between the old workspaceScope field and the
    // unified graph scope. New readers use scope (standard graph scope) and symbolScope.
    workspaceScope: workspace.scopeInfo,
    ...(selectedRootInfo === undefined ? {} : { root: { rootId: selectedRootInfo.rootId, rootLabel: selectedRootInfo.label } }),
    ...(crossRootEdgesExcluded === undefined ? {} : { crossRootEdgesExcluded }),
    graphFiles,
    graphNodes,
    graphEdges,
    files,
    symbols,
    exported,
    modules: keptModules,
    moduleTotal,
    modulesTruncated: moduleTotal > keptModules.length,
    hubs,
    hubTotal,
    hubsTruncated: hubTotal > hubs.length,
    limit: request.limit,
    unresolvedTotal: unresolved?.total ?? null,
    unresolvedLikelyInternal: unresolved?.likelyInternal ?? null,
    tests,
  }
}

export function overview(db: DatabaseSync, request: CodegraphOverviewRequest, control?: QueryControl): CodegraphOverviewResult {
  throwIfQueryCancelled(control)
  const workspace = workspaceFor(db, request)
  if (workspace !== undefined) return overviewWorkspace(db, request, workspace, control)
  const testMetadata = hasTable(db, 'test_nodes') && hasTable(db, 'test_files')
  const scope: 'production' | 'all' = testMetadata && request.includeTests !== true ? 'production' : 'all'
  const nodeScope = scope === 'production'
    ? 'NOT EXISTS (SELECT 1 FROM test_nodes tn WHERE tn.node_id = n.id)'
    : '1 = 1'
  const fileScope = scope === 'production'
    ? 'NOT EXISTS (SELECT 1 FROM test_files tf WHERE tf.path = f.path)'
    : '1 = 1'

  const testFileExpr = (alias: string): string => testMetadata
    ? `EXISTS (SELECT 1 FROM test_files tf WHERE tf.path = ${alias}.path)`
    : '0'
  const testNodeExpr = (alias: string): string => testMetadata
    ? `EXISTS (SELECT 1 FROM test_nodes tn WHERE tn.node_id = ${alias}.id)`
    : '0'
  const scopeFor = (alias: string): string => scope === 'production'
    ? `NOT EXISTS (SELECT 1 FROM test_nodes tn WHERE tn.node_id = ${alias}.id)`
    : '1 = 1'
  const fileRows = rows(
    db,
    `SELECT m.module AS module, m.files AS files,
            SUM(m.all_files) OVER () AS graph_files,
            SUM(m.files) OVER () AS scoped_files,
            SUM(m.test_files) OVER () AS test_files
       FROM (
         SELECT ${overviewModuleSql('f.path')} AS module, count(*) AS all_files,
                SUM(CASE WHEN ${fileScope} THEN 1 ELSE 0 END) AS files,
                SUM(CASE WHEN ${testFileExpr('f')} THEN 1 ELSE 0 END) AS test_files
           FROM files f GROUP BY module
       ) m`,
  )
  const graphFiles = Number(fileRows[0]?.['graph_files'] ?? 0)
  const files = Number(fileRows[0]?.['scoped_files'] ?? 0)
  const testFiles = testMetadata ? Number(fileRows[0]?.['test_files'] ?? 0) : 0
  const nodeRows = rows(
    db,
    `SELECT m.module AS module, m.symbols AS symbols, m.exported AS exported,
            SUM(m.all_nodes) OVER () AS graph_nodes,
            SUM(m.symbols) OVER () AS scoped_symbols,
            SUM(m.exported) OVER () AS scoped_exported,
            SUM(m.test_symbols) OVER () AS test_symbols
       FROM (
         SELECT ${overviewModuleSql('n.file_path')} AS module, count(*) AS all_nodes,
                SUM(CASE WHEN n.kind <> 'file' AND ${nodeScope} THEN 1 ELSE 0 END) AS symbols,
                SUM(CASE WHEN n.kind <> 'file' AND ${nodeScope} AND n.is_exported <> 0 THEN 1 ELSE 0 END) AS exported,
                SUM(CASE WHEN n.kind <> 'file' AND ${testNodeExpr('n')} THEN 1 ELSE 0 END) AS test_symbols
           FROM nodes n GROUP BY module
       ) m`,
  )
  const graphNodes = Number(nodeRows[0]?.['graph_nodes'] ?? 0)
  const symbols = Number(nodeRows[0]?.['scoped_symbols'] ?? 0)
  const exported = Number(nodeRows[0]?.['scoped_exported'] ?? 0)
  const testSymbols = Number(nodeRows[0]?.['test_symbols'] ?? 0)

  const modules = new Map<string, OverviewModuleAccumulator>()
  const moduleOf = (name: string): OverviewModuleAccumulator => {
    let module = modules.get(name)
    if (module === undefined) {
      module = {
        module: name, files: 0, symbols: 0, exported: 0,
        outCalls: 0, outImports: 0, outReferences: 0, outTypeOf: 0, outOther: 0,
        inCalls: 0, inImports: 0, inReferences: 0, inTypeOf: 0, inOther: 0,
      }
      modules.set(name, module)
    }
    return module
  }
  for (const row of fileRows) {
    const count = Number(row['files'])
    if (count > 0) moduleOf(String(row['module'])).files = count
  }
  for (const row of nodeRows) {
    const count = Number(row['symbols'])
    if (count === 0) continue
    const module = moduleOf(String(row['module']))
    module.symbols = count
    module.exported = Number(row['exported'])
  }

  const metrics: string[] = ['(SELECT count(*) FROM edges) AS graph_edges']
  let testProductionTargets = 0
  let testEdges = 0
  if (testMetadata && testSymbols > 0) {
    const testEdgeWhere = `FROM edges e JOIN nodes t ON t.id = e.target
      WHERE e.kind <> 'contains' AND t.kind <> 'file'
        AND EXISTS (SELECT 1 FROM test_nodes ts WHERE ts.node_id = e.source)
        AND NOT EXISTS (SELECT 1 FROM test_nodes tt WHERE tt.node_id = e.target)`
    metrics.push(`(SELECT count(DISTINCT e.target) ${testEdgeWhere}) AS test_production_targets`)
    metrics.push(`(SELECT count(*) ${testEdgeWhere}) AS test_edges`)
  }
  const edgeRow = (db.prepare(`SELECT ${metrics.join(', ')}`).get() ?? {}) as Record<string, unknown>
  const graphEdges = Number(edgeRow['graph_edges'] ?? 0)
  if (testMetadata && testSymbols > 0) {
    testProductionTargets = Number(edgeRow['test_production_targets'] ?? 0)
    testEdges = Number(edgeRow['test_edges'] ?? 0)
  }
  for (const row of rows(
    db,
    `SELECT ${overviewModuleSql('s.file_path')} AS source_module, ${overviewModuleSql('t.file_path')} AS target_module,
            e.kind AS kind, count(*) AS edges
       FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind <> 'contains' AND ${scopeFor('s')} AND ${scopeFor('t')}
      GROUP BY source_module, target_module, e.kind`,
  )) {
    const sourceModule = String(row['source_module'])
    const targetModule = String(row['target_module'])
    if (sourceModule === targetModule) continue
    const family = overviewEdgeFamily(String(row['kind']))
    const count = Number(row['edges'])
    const outKey = `out${family}` as OverviewEdgeKey
    moduleOf(sourceModule)[outKey] += count
    const inKey = `in${family}` as OverviewEdgeKey
    moduleOf(targetModule)[inKey] += count
  }

  const sortedModules = [...modules.values()].sort((left, right) =>
    right.symbols - left.symbols || compareCodeUnits(left.module, right.module))
  const moduleTotal = sortedModules.length
  const keptModules = sortedModules.slice(0, request.limit)

  const isTestExpression = testMetadata
    ? 'CASE WHEN EXISTS (SELECT 1 FROM test_nodes tn WHERE tn.node_id = n.id) THEN 1 ELSE 0 END'
    : '0'
  const hubRows = rows(
    db,
    `WITH scoped_nodes AS (
       SELECT n.id AS id, ${isTestExpression} AS is_test
         FROM nodes n WHERE n.kind <> 'file' AND ${nodeScope}
     ), incoming AS (
       SELECT e.target AS id, count(*) AS incoming,
              COALESCE(SUM(CASE WHEN e.kind = 'calls' THEN 1 ELSE 0 END), 0) AS incoming_calls
         FROM edges e JOIN scoped_nodes src ON src.id = e.source
        WHERE e.kind <> 'contains'
        GROUP BY e.target
     ), outgoing AS (
       SELECT e.source AS id, count(*) AS outgoing
         FROM edges e JOIN scoped_nodes dst ON dst.id = e.target
        WHERE e.kind <> 'contains'
        GROUP BY e.source
     )
     SELECT n.name AS name, n.qualified_name AS qualified_name, n.kind AS kind,
            n.file_path AS file_path, n.start_line AS start_line, n.is_exported AS is_exported,
            sn.is_test AS is_test,
            COALESCE(i.incoming, 0) AS incoming,
            COALESCE(i.incoming_calls, 0) AS incoming_calls,
            COALESCE(o.outgoing, 0) AS outgoing
       FROM nodes n JOIN scoped_nodes sn ON sn.id = n.id
       LEFT JOIN incoming i ON i.id = n.id
       LEFT JOIN outgoing o ON o.id = n.id
      ORDER BY incoming DESC, incoming_calls DESC, n.qualified_name ASC, n.id ASC
      LIMIT ?`,
    request.limit,
  )
  const hubs = hubRows.map(row => ({
    name: String(row['name']),
    qualifiedName: String(row['qualified_name']),
    kind: String(row['kind']),
    filePath: String(row['file_path']),
    startLine: Number(row['start_line']),
    exported: Number(row['is_exported']) !== 0,
    ...(Number(row['is_test']) !== 0 ? { isTest: true } : {}),
    incoming: Number(row['incoming']),
    incomingCalls: Number(row['incoming_calls']),
    outgoing: Number(row['outgoing']),
  }))
  const hubTotal = symbols

  const tests: CodegraphOverviewResult['tests'] = testMetadata
    ? testSymbols === 0
      ? { files: testFiles, symbols: 0, productionTargets: 0, edges: 0 }
      : { files: testFiles, symbols: testSymbols, productionTargets: testProductionTargets, edges: testEdges }
    : null

  const unresolved = unresolvedCounts(db)

  // The workspace adapter handles every graph this store can open; this branch is a defensive
  // legacy-shaped return kept for standalone callers of the old single-root layout.
  const legacyScope: CodegraphOverviewResult['scope'] = {
    kind: 'graph',
    graphId: request.scope?.graphId ?? 'legacy',
    legacy: true,
    roots: [],
    partial: false,
  }
  return {
    kind: 'overview',
    testMetadata,
    scope: legacyScope,
    symbolScope: scope,
    graphFiles,
    graphNodes,
    graphEdges,
    files,
    symbols,
    exported,
    modules: keptModules,
    moduleTotal,
    modulesTruncated: moduleTotal > keptModules.length,
    hubs,
    hubTotal,
    hubsTruncated: hubTotal > hubs.length,
    limit: request.limit,
    unresolvedTotal: unresolved?.total ?? null,
    unresolvedLikelyInternal: unresolved?.likelyInternal ?? null,
    tests,
  }
}
