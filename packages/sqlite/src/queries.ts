/**
 * The ten seam operations against one open graph database. Every function here is synchronous:
 * `node:sqlite` is a synchronous binding, so a query either completes within one turn or throws,
 * and the store's async surface exists for the seam's contract rather than for I/O interleaving.
 * @module @jktantan/dsh-plugin-structgraph-sqlite/queries
 */

import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { StructgraphError } from '@jktantan/dsh-plugin-structgraph-service'
import type {
  StructgraphCalleesRequest,
  StructgraphCallersRequest,
  StructgraphChangedFile,
  StructgraphChangedRequest,
  StructgraphChangedResult,
  StructgraphFileIssue,
  StructgraphFileIssueReason,
  StructgraphFilesRequest,
  StructgraphFilesResult,
  StructgraphImpactEntry,
  StructgraphImpactRequest,
  StructgraphImpactResult,
  StructgraphNode,
  StructgraphNodeId,
  StructgraphNodeRequest,
  StructgraphNodeResult,
  StructgraphOutlineRequest,
  StructgraphOutlineResult,
  StructgraphRelation,
  StructgraphRelationsResult,
  StructgraphSearchRequest,
  StructgraphSearchResult,
  StructgraphStatusResult,
  StructgraphSymbolAtRequest,
  StructgraphSymbolAtResult,
  StructgraphTestsRequest,
  StructgraphTestsResult,
  StructgraphTraceHop,
  StructgraphTraceRequest,
  StructgraphTraceResult,
  StructgraphUnresolvedRequest,
  StructgraphUnresolvedResult,
  StructgraphUnresolvedSite,
} from '@jktantan/dsh-plugin-structgraph-service'
import { SUPPORTED_FORMAT_VERSION } from './database.ts'
import type { ImpactHit, ImpactWalk, TraceWalk } from './traverse.ts'
import { toEdge, toFile, toNode } from './rows.ts'
import type { NodeRow } from './rows.ts'
import {
  FILE_SCOPE_CLAUSE,
  KIND_RANK_CASE,
  NODE_COLUMNS,
  SEARCH_ORDER,
  SYMBOL_SCORE_ORDER,
  SYMBOL_TIER_CASE,
  fileScopeParams,
  ftsPhrase,
  likeAnywhere,
  normalizeScope,
} from './sql.ts'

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
 * Whether a table exists in this graph. The test markers and file issues live in sidecar tables
 * that an older v4 writer never created, so each read is gated instead of failing a whole query.
 * @param db - the open graph connection.
 * @param name - the table name to look for.
 * @returns true when the table exists.
 */
function hasTable(db: DatabaseSync, name: string): boolean {
  return scalar(db, "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?", name) > 0
}

/** Projection of the node columns plus the test marker when this graph records test nodes. */
function nodeColumns(db: DatabaseSync): string {
  return hasTable(db, 'test_nodes')
    ? `${NODE_COLUMNS}, EXISTS (SELECT 1 FROM test_nodes t WHERE t.node_id = n.id) AS is_test`
    : NODE_COLUMNS
}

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
  readonly node: StructgraphNode | null
  /** Whether the highest-scoring candidates tie, so none of them was chosen. */
  readonly ambiguous: boolean
  /** The tied highest-scoring declarations when {@link ambiguous}; empty otherwise. */
  readonly candidates: StructgraphNode[]
  /** Same-name declarations ranked below the chosen node, in relevance order. */
  readonly alternatives: StructgraphNode[]
}

/** One candidate paired with the score components that decide whether it ties another candidate. */
interface ScoredCandidate {
  readonly node: StructgraphNode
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
function resolveSymbol(db: DatabaseSync, symbol: string, path?: string): SymbolResolution {
  const scope = normalizeScope(path)
  const scopeClause = scope === undefined ? '' : ` AND ${FILE_SCOPE_CLAUSE}`
  const scopeParams = scope === undefined ? [] : fileScopeParams(scope)
  const found = rows(
    db,
    `SELECT ${nodeColumns(db)}, ${SYMBOL_TIER_CASE} AS symbol_tier, ${KIND_RANK_CASE} AS kind_rank
       FROM nodes n
      WHERE (n.qualified_name = ? OR n.name = ? OR lower(n.name) = lower(?))${scopeClause}
      ORDER BY ${SYMBOL_SCORE_ORDER}`,
    symbol, symbol, symbol,
    symbol, symbol, symbol,
    ...scopeParams,
  )
  const scored: ScoredCandidate[] = found.map((row) => {
    const node = toNode(row)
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
export function search(db: DatabaseSync, request: StructgraphSearchRequest): StructgraphSearchResult {
  const like = likeAnywhere(request.query)
  const kind = request.kind ?? null
  const language = request.language ?? null
  // A path filter is an additional AND condition on the outer nodes row, so both the count and the
  // page share it. `n` is the outer nodes alias in both statements.
  const scope = normalizeScope(request.path)
  const scopeClause = scope === undefined ? '' : ` AND ${FILE_SCOPE_CLAUSE}`
  const scopeParams = scope === undefined ? [] : fileScopeParams(scope)
  const candidates = `
    FROM nodes n
    JOIN (
      SELECT rowid AS rid FROM nodes WHERE lower(name) LIKE ? ESCAPE '\\' OR lower(qualified_name) LIKE ? ESCAPE '\\'
      UNION
      SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH ?
    ) m ON m.rid = n.rowid
    WHERE (? IS NULL OR n.kind = ?) AND (? IS NULL OR n.language = ?)${scopeClause}`
  const filters = [like, like, ftsPhrase(request.query), kind, kind, language, language, ...scopeParams]
  const total = scalar(db, `SELECT count(*) AS total ${candidates}`, ...filters)
  const matches = rows(
    db,
    `SELECT ${nodeColumns(db)} ${candidates} ORDER BY ${SEARCH_ORDER} LIMIT ?`,
    ...filters,
    request.query, request.query, request.query, request.query,
    request.limit,
  ).map(toNode)
  return { kind: 'search', nodes: matches, total, truncated: total > matches.length }
}

/** Read every edge on one side of a node, with the node at the far end. */
function relationsOf(
  db: DatabaseSync,
  id: StructgraphNodeId,
  direction: 'incoming' | 'outgoing',
  edgeKind: string | null,
  limit: number,
): { relations: StructgraphRelation[]; total: number } {
  const anchor = direction === 'incoming' ? 'target' : 'source'
  const far = direction === 'incoming' ? 'source' : 'target'
  const where = `WHERE e.${anchor} = ? AND (? IS NULL OR e.kind = ?)`
  // Grouping by the far node AND the edge kind is what makes a relation distinct: five calls from
  // one function collapse to one relation, while a node that both calls and contains another stays
  // two, because those are different facts about the pair.
  const grouping = `GROUP BY e.${far}, e.kind`
  const total = scalar(
    db,
    `SELECT count(*) AS total FROM (SELECT 1 FROM edges e ${where} ${grouping})`,
    id, edgeKind, edgeKind,
  )
  const relations = rows(
    db,
    // MIN(e.line) both picks the earliest site and, per SQLite's bare-column rule for a query with a
    // single MIN aggregate, makes every other `e.` column come from that same earliest row.
    `SELECT ${nodeColumns(db)}, e.source AS edge_source, e.target AS edge_target, e.kind AS edge_kind,
            MIN(e.line) AS edge_line, e.col AS edge_col, e.provenance AS edge_provenance,
            count(*) AS site_count
       FROM edges e
       JOIN nodes n ON n.id = e.${far}
       ${where}
       ${grouping}
       ORDER BY n.file_path, MIN(e.line), n.start_line
       LIMIT ?`,
    id, edgeKind, edgeKind, limit,
  ).map(row => ({
    node: toNode(row),
    edge: toEdge(row),
    siteCount: Number(row['site_count']),
  }))
  return { relations, total }
}

/**
 * Resolve one symbol and read its immediate neighbourhood.
 * @param db - the open graph connection.
 * @param request - the node query with its resolved bounds.
 * @returns the resolved declaration with its one-hop relations, or a null subject when the name
 * matches nothing.
 */
export function node(db: DatabaseSync, request: StructgraphNodeRequest): StructgraphNodeResult {
  const resolution = resolveSymbol(db, request.symbol, request.path)
  // When nothing was chosen every same-name candidate is an alternative; when one was chosen the
  // rest are. The report stays bounded by the caller's limit, unlike `candidates`, which must
  // list the whole tied group or it could hide the very ambiguity it reports.
  const alternatives = (resolution.ambiguous
    ? resolution.candidates
    : resolution.alternatives).slice(0, request.limit)
  const best = resolution.node
  if (best === null) {
    return {
      kind: 'node',
      node: null,
      incoming: [],
      outgoing: [],
      alternatives,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
  }
  return {
    kind: 'node',
    node: best,
    incoming: relationsOf(db, best.id, 'incoming', null, request.limit).relations,
    outgoing: relationsOf(db, best.id, 'outgoing', null, request.limit).relations,
    alternatives,
    ambiguous: false,
    candidates: [],
  }
}

/**
 * Find the declarations that call, or are called by, one symbol.
 * @param db - the open graph connection.
 * @param request - the callers or callees query; its operation picks the direction walked.
 * @returns the distinct related declarations with their earliest call sites and repeat counts.
 */
export function relations(
  db: DatabaseSync,
  request: StructgraphCallersRequest | StructgraphCalleesRequest,
): StructgraphRelationsResult {
  const kind = request.operation === 'callers' ? 'callers' as const : 'callees' as const
  const resolution = resolveSymbol(db, request.symbol, request.path)
  const subject = resolution.node
  if (subject === null) {
    return {
      kind,
      subject: null,
      relations: [],
      total: 0,
      truncated: false,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
  }
  const direction = request.operation === 'callers' ? 'incoming' as const : 'outgoing' as const
  const found = relationsOf(db, subject.id, direction, 'calls', request.limit)
  return {
    kind,
    subject,
    relations: found.relations,
    total: found.total,
    truncated: found.total > found.relations.length,
    ambiguous: false,
    candidates: [],
  }
}

/** Read many nodes by id, preserving the caller's order. */
function nodesByIds(db: DatabaseSync, ids: readonly StructgraphNodeId[]): Map<string, StructgraphNode> {
  if (ids.length === 0) return new Map()
  const found: StructgraphNode[] = []
  // Batched because a walk over a large repository can reach more ids than SQLite accepts as
  // bound parameters in one statement.
  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500)
    found.push(...rows(
      db,
      `SELECT ${nodeColumns(db)} FROM nodes n WHERE n.id IN (${new Array(chunk.length).fill('?').join(', ')})`,
      ...chunk,
    ).map(toNode))
  }
  return new Map(found.map(entry => [entry.id, entry]))
}

/** Every node id a set of hits needs to describe its affected nodes and complete routes. */
function idsForHits(hits: readonly ImpactHit[]): StructgraphNodeId[] {
  const ids = new Set<StructgraphNodeId>()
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
  subject: StructgraphNode,
  hit: ImpactHit,
  byId: ReadonlyMap<string, StructgraphNode>,
): StructgraphImpactEntry | null {
  const affected = byId.get(hit.node)
  if (affected === undefined) return null
  const hops: StructgraphTraceHop[] = [{ node: subject }]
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
      file: byId.get(hit.edge.source)?.filePath ?? affected.filePath,
      ...hit.edge.line === undefined ? {} : { line: hit.edge.line },
      ...hit.edge.column === undefined ? {} : { column: hit.edge.column },
    },
    path: hops,
    ...affected.isTest === true ? { isTest: true } : {},
  }
}

/** Build the entries for one origin's hits, nearest-first as the walk produced them. */
function impactEntries(db: DatabaseSync, subject: StructgraphNode, hits: readonly ImpactHit[]): StructgraphImpactEntry[] {
  const byId = nodesByIds(db, idsForHits(hits))
  const entries: StructgraphImpactEntry[] = []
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
  request: StructgraphImpactRequest,
  walk: ImpactWalk,
): StructgraphImpactResult {
  const resolution = resolveSymbol(db, request.symbol, request.path)
  const subject = resolution.node
  if (subject === null) {
    return {
      kind: 'impact',
      subject: null,
      entries: [],
      total: 0,
      truncated: false,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
  }
  const { hits, exhausted } = walk(subject.id, request.depth)
  const entries = impactEntries(db, subject, hits.slice(0, request.limit))
  return {
    kind: 'impact',
    subject,
    entries,
    total: hits.length,
    truncated: exhausted || hits.length > entries.length,
    ambiguous: false,
    candidates: [],
    productionCount: entries.filter(entry => entry.isTest !== true).length,
    testCount: entries.filter(entry => entry.isTest === true).length,
  }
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
  request: StructgraphTraceRequest,
  walk: TraceWalk,
): StructgraphTraceResult {
  // Each end is resolved independently: `fromPath`/`toPath` override the shared `path` for that end
  // only, so a flow between two same-named declarations in different files can name both files.
  const fromResolution = resolveSymbol(db, request.from, request.fromPath ?? request.path)
  const toResolution = resolveSymbol(db, request.to, request.toPath ?? request.path)
  const from = fromResolution.node
  const to = toResolution.node
  const ambiguous = fromResolution.ambiguous || toResolution.ambiguous
  const fromCandidates = fromResolution.candidates
  const toCandidates = toResolution.candidates
  if (from === null || to === null) {
    return { kind: 'trace', from, to, paths: [], ambiguous, fromCandidates, toCandidates }
  }
  const walked = walk(from.id, to.id, request.maxDepth, request.maxPaths)
  const reached = [...new Set(walked.flatMap(path => path.map(step => step.node)))] as StructgraphNodeId[]
  const byId = nodesByIds(db, reached)
  const paths: (readonly StructgraphTraceHop[])[] = []
  for (const path of walked) {
    const hops: StructgraphTraceHop[] = [{ node: from }]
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
  return { kind: 'trace', from, to, paths, ambiguous: false, fromCandidates: [], toCandidates: [] }
}

/**
 * Whether `outer`'s source range strictly contains `inner`'s. Equal ranges do not strictly contain
 * each other, so duplicate declarations at one range stay two incomparable candidates.
 * @param outer - the candidate that may enclose the other.
 * @param inner - the candidate that may be enclosed.
 * @returns true when `outer` covers `inner` and the ranges are not identical.
 */
function strictlyContains(outer: StructgraphNode, inner: StructgraphNode): boolean {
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
export function outline(db: DatabaseSync, request: StructgraphOutlineRequest): StructgraphOutlineResult {
  const file = normalizeScope(request.file) ?? ''
  const where = "WHERE n.file_path = ? AND n.kind <> 'file'"
  const total = scalar(db, `SELECT count(*) AS total FROM nodes n ${where}`, file)
  const nodes = rows(
    db,
    `SELECT ${nodeColumns(db)} FROM nodes n ${where}
      ORDER BY n.start_line, n.start_column, n.end_line DESC, n.end_column DESC, n.id
      LIMIT ?`,
    file, request.limit,
  ).map(toNode)
  return { kind: 'outline', file, nodes, total, truncated: total > nodes.length }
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
export function symbolAt(db: DatabaseSync, request: StructgraphSymbolAtRequest): StructgraphSymbolAtResult {
  const file = normalizeScope(request.file) ?? ''
  let where = "WHERE n.file_path = ? AND n.kind <> 'file' AND n.start_line <= ? AND n.end_line >= ?"
  const params: unknown[] = [file, request.line, request.line]
  if (request.column !== undefined) {
    // Since the line is already known to be inside the range, only a boundary line needs the column:
    // the start line requires column >= start_column, the end line requires column <= end_column.
    where += ' AND (n.start_line < ? OR n.start_column <= ?) AND (n.end_line > ? OR n.end_column >= ?)'
    params.push(request.line, request.column, request.line, request.column)
  }
  const found = rows(
    db,
    `SELECT ${nodeColumns(db)} FROM nodes n ${where}
      ORDER BY n.start_line DESC, n.start_column DESC, n.end_line, n.end_column, n.id`,
    ...params,
  ).map(toNode)
  const innermost = found.filter(candidate => !found.some(other => other !== candidate
    && strictlyContains(candidate, other)))
  const tightest = innermost[0]
  if (tightest === undefined) return { kind: 'symbol_at', symbol: null, ambiguous: false, candidates: [] }
  if (innermost.length > 1) {
    return { kind: 'symbol_at', symbol: null, ambiguous: true, candidates: innermost }
  }
  return { kind: 'symbol_at', symbol: tightest, ambiguous: false, candidates: [] }
}

/**
 * List indexed files under an optional subtree and glob.
 * @param db - the open graph connection.
 * @param request - the files query with its resolved bounds.
 * @returns the matching files ordered by path, with the pre-limit total.
 */
export function files(db: DatabaseSync, request: StructgraphFilesRequest): StructgraphFilesResult {
  const prefix = request.path === undefined ? null : `${request.path.replace(/\/+$/, '')}/%`
  const pattern = request.pattern ?? null
  const where = 'WHERE (? IS NULL OR path LIKE ?) AND (? IS NULL OR path GLOB ?)'
  const filters = [prefix, prefix, pattern, pattern]
  const total = scalar(db, `SELECT count(*) AS total FROM files ${where}`, ...filters)
  const fileColumns = hasTable(db, 'test_files')
    ? ', EXISTS (SELECT 1 FROM test_files tf WHERE tf.path = files.path) AS is_test'
    : ''
  const found = rows(
    db,
    `SELECT path, language, size, node_count, modified_at, indexed_at${fileColumns} FROM files ${where} ORDER BY path LIMIT ?`,
    ...filters,
    request.limit,
  ).map(toFile)
  const result: StructgraphFilesResult = { kind: 'files', files: found, total, truncated: total > found.length }
  if (!hasTable(db, 'file_issues')) return result
  // Issues use the same path/glob filter and limit as the indexed file listing, but their own
  // pre-limit total so a capped answer still says how many paths were omitted and why.
  const issueTotal = scalar(db, `SELECT count(*) AS total FROM file_issues ${where}`, ...filters)
  const issues = rows(
    db,
    `SELECT path, reason, detail, indexed FROM file_issues ${where} ORDER BY path, reason LIMIT ?`,
    ...filters,
    request.limit,
  ).map(toIssue)
  return { ...result, issues, issueTotal, issuesTruncated: issueTotal > issues.length }
}

/**
 * Validate one row of the indexer's issue ledger at the durable boundary.
 * @param row - the raw `file_issues` row.
 * @returns the validated issue record.
 */
function toIssue(row: NodeRow): StructgraphFileIssue {
  const path = row['path']
  const reason = row['reason']
  const detail = row['detail']
  const indexed = row['indexed']
  if (typeof path !== 'string' || typeof reason !== 'string'
    || (detail !== null && typeof detail !== 'string') || typeof indexed !== 'number') {
    throw new StructgraphError('the file issue table has a malformed record', 'STRUCTGRAPH_MALFORMED_INDEX')
  }
  return { path, reason: reason as StructgraphFileIssueReason, detail: detail ?? '', indexed: indexed !== 0 }
}

/**
 * Whether one indexed file's on-disk state no longer matches what the index recorded for it.
 * Missing entirely counts as stale — it is the most unambiguous case there is, and treating a
 * deleted file as merely "unchanged" would hide the one drift a caller most needs to know about.
 */
function isStale(projectRoot: string, relativePath: string, indexedModifiedAt: number): boolean {
  try {
    return statSync(join(projectRoot, relativePath)).mtimeMs > indexedModifiedAt
  } catch {
    return true
  }
}

/**
 * Count indexed files a direct filesystem check finds stale, capped for cost.
 * @param db - the open graph connection.
 * @param projectRoot - the project root the indexed paths are relative to.
 * @param maxChecks - largest number of indexed files to stat before reporting a lower bound.
 * @returns the stale count among the checked files, and whether checking stopped short of every
 * indexed file.
 */
function staleness(db: DatabaseSync, projectRoot: string, maxChecks: number): { count: number; truncated: boolean } {
  // One extra row beyond the cap distinguishes "exactly this many files" from "more than this many"
  // without a second count query, mirroring the same trick `node`'s alternatives use.
  const candidates = rows(db, 'SELECT path, modified_at FROM files ORDER BY path LIMIT ?', maxChecks + 1)
  const truncated = candidates.length > maxChecks
  const checked = truncated ? candidates.slice(0, maxChecks) : candidates
  let count = 0
  for (const row of checked) {
    const path = row['path']
    const modifiedAt = row['modified_at']
    if (typeof path !== 'string') {
      throw new StructgraphError('the code graph has a malformed file path', 'STRUCTGRAPH_MALFORMED_INDEX')
    }
    if (typeof modifiedAt !== 'number') {
      throw new StructgraphError('the code graph has a malformed file timestamp', 'STRUCTGRAPH_MALFORMED_INDEX')
    }
    if (isStale(projectRoot, path, modifiedAt)) count += 1
  }
  return { count, truncated }
}

/**
 * Report index size, language coverage, and freshness.
 * @param db - the open graph connection.
 * @param projectRoot - the project root the result echoes back, since the graph does not record it.
 * @param maxStalenessChecks - largest number of indexed files to stat on the host filesystem when
 * looking for drift, so a call against a very large index stays cheap.
 * @returns the index summary.
 */
export function status(db: DatabaseSync, projectRoot: string, maxStalenessChecks: number): StructgraphStatusResult {
  const languages = rows(
    db,
    'SELECT language, count(*) AS file_count FROM files GROUP BY language ORDER BY file_count DESC, language',
  ).map((row) => {
    // Only `language` is durable data worth checking; the count beside it is computed by SQLite
    // in this very statement, so it is numeric by construction.
    const language = row['language']
    if (typeof language !== 'string') {
      throw new StructgraphError('the code graph has a malformed language summary', 'STRUCTGRAPH_MALFORMED_INDEX')
    }
    return { language, fileCount: Number(row['file_count']) }
  })
  const indexedAt = scalar(db, 'SELECT MAX(indexed_at) AS indexed_at FROM files')
  const { count: staleFileCount, truncated: staleFileCountTruncated } = staleness(db, projectRoot, maxStalenessChecks)
  const result: StructgraphStatusResult = {
    kind: 'status',
    projectRoot,
    fileCount: scalar(db, 'SELECT count(*) AS c FROM files'),
    nodeCount: scalar(db, 'SELECT count(*) AS c FROM nodes'),
    edgeCount: scalar(db, 'SELECT count(*) AS c FROM edges'),
    languages,
    formatVersion: SUPPORTED_FORMAT_VERSION,
    indexedAt: indexedAt === 0 ? null : indexedAt,
    staleFileCount,
    staleFileCountTruncated,
  }
  if (!hasTable(db, 'file_issues')) return result
  const counts: Record<string, number> = {}
  let fileIssueCount = 0
  for (const row of rows(db, 'SELECT reason, count(*) AS c FROM file_issues GROUP BY reason ORDER BY reason')) {
    const reason = row['reason']
    const count = row['c']
    if (typeof reason !== 'string' || typeof count !== 'number') {
      throw new StructgraphError('the file issue table has a malformed summary', 'STRUCTGRAPH_MALFORMED_INDEX')
    }
    counts[reason] = count
    fileIssueCount += count
  }
  return { ...result, fileIssueCount, fileIssueCounts: counts }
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
export function unresolved(db: DatabaseSync, request: StructgraphUnresolvedRequest): StructgraphUnresolvedResult {
  const hasTable = scalar(db, "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'unresolved_refs'")
  if (hasTable === 0) {
    return { kind: 'unresolved', sites: [], total: 0, truncated: false, likelyInternalTotal: 0 }
  }
  const columns = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<Record<string, unknown>>
  const hasLikelyExternal = columns.some(column => column['name'] === 'likely_external')
  const externalFlag = hasLikelyExternal
    ? 'CASE WHEN COALESCE(u.likely_external, 0) <> 0 THEN 1 ELSE 0 END'
    : '0'
  const prefix = normalizeScope(request.path)
  // Plain SQLite LIKE treats backslash literally and '_'/'%' as wildcards, so a directory filter uses a
  // substring comparison instead: exact file, or the directory prefix followed by '/'.
  const scope = prefix === undefined
    ? ''
    : "WHERE (u.file_path = ? OR substr(u.file_path, 1, length(?) + 1) = ? || '/')"
  const scopeParams: string[] = prefix === undefined ? [] : [prefix, prefix, prefix]
  const total = scalar(db, `SELECT count(*) AS c FROM unresolved_refs u ${scope}`, ...scopeParams)
  const internalWhere = scope === '' ? 'WHERE' : scope + ' AND'
  const likelyInternalTotal = scalar(
    db,
    `SELECT count(*) AS c FROM unresolved_refs u ${internalWhere} (${externalFlag}) = 0`,
    ...scopeParams,
  )
  const found = db.prepare(
    `SELECT u.source, u.file_path, u.callee_name, u.line, u.col, ${externalFlag} AS likely_external
      FROM unresolved_refs u ${scope}
      ORDER BY likely_external ASC, u.file_path, u.line, u.col, u.id
      LIMIT ?`,
  ).all(...scopeParams as never[], request.limit) as Array<Record<string, unknown>>
  const sites: StructgraphUnresolvedSite[] = found.map((row) => {
    const source = row['source']
    const file = row['file_path']
    const name = row['callee_name']
    if (typeof source !== 'string' || typeof file !== 'string' || typeof name !== 'string') {
      throw new StructgraphError('the unresolved call table has a malformed record', 'STRUCTGRAPH_MALFORMED_INDEX')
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

/** Return the subset of walked node ids recorded as test code by this graph. */
function testNodeIds(db: DatabaseSync, ids: readonly StructgraphNodeId[]): Set<string> {
  const tests = new Set<string>()
  if (ids.length === 0 || !hasTable(db, 'test_nodes')) return tests
  const unique = [...new Set(ids)]
  for (let offset = 0; offset < unique.length; offset += 500) {
    const chunk = unique.slice(offset, offset + 500)
    const found = rows(
      db,
      `SELECT node_id FROM test_nodes WHERE node_id IN (${new Array(chunk.length).fill('?').join(', ')})`,
      ...chunk,
    )
    for (const row of found) {
      const id = row['node_id']
      if (typeof id !== 'string') {
        throw new StructgraphError('the test node table has a malformed id', 'STRUCTGRAPH_MALFORMED_INDEX')
      }
      tests.add(id)
    }
  }
  return tests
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
  request: StructgraphTestsRequest,
  walk: ImpactWalk,
): StructgraphTestsResult {
  const resolution = resolveSymbol(db, request.symbol, request.path)
  const subject = resolution.node
  if (subject === null) {
    return {
      kind: 'tests',
      subject: null,
      tests: [],
      total: 0,
      truncated: false,
      ambiguous: resolution.ambiguous,
      candidates: resolution.candidates,
    }
  }
  const { hits, exhausted } = walk(subject.id, request.depth)
  const testIds = testNodeIds(db, hits.map(hit => hit.node))
  const matching = hits.filter(hit => testIds.has(hit.node))
  const entries = impactEntries(db, subject, matching.slice(0, request.limit))
  return {
    kind: 'tests',
    subject,
    tests: entries,
    total: matching.length,
    truncated: exhausted || matching.length > entries.length,
    ambiguous: false,
    candidates: [],
  }
}

/**
 * Map one changed file to its indexed declarations. A file absent from the index still appears in
 * the answer with `indexed: false` so a new or excluded path is not silently treated as unchanged.
 */
function changedFileOf(db: DatabaseSync, path: string): StructgraphChangedFile {
  const symbols = rows(
    db,
    `SELECT ${nodeColumns(db)} FROM nodes n
      WHERE n.file_path = ? AND n.kind <> 'file'
      ORDER BY n.start_line, n.start_column, n.end_line, n.end_column, n.id`,
    path,
  ).map(toNode)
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
function staleChangedPaths(db: DatabaseSync, projectRoot: string): string[] {
  const changed: string[] = []
  for (const row of rows(db, 'SELECT path, modified_at FROM files ORDER BY path')) {
    const path = row['path']
    const modifiedAt = row['modified_at']
    if (typeof path !== 'string') {
      throw new StructgraphError('the code graph has a malformed file path', 'STRUCTGRAPH_MALFORMED_INDEX')
    }
    if (typeof modifiedAt !== 'number') {
      throw new StructgraphError('the code graph has a malformed file timestamp', 'STRUCTGRAPH_MALFORMED_INDEX')
    }
    if (isStale(projectRoot, path, modifiedAt)) changed.push(path)
  }
  return changed
}

/** Whether a source path sits at or under a normalized path filter. */
function inPathScope(path: string | undefined, scope: string): boolean {
  return path !== undefined && (path === scope || path.startsWith(`${scope}/`))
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
  request: StructgraphChangedRequest,
  walk: ImpactWalk,
): StructgraphChangedResult {
  let paths: string[]
  let source: StructgraphChangedResult['source']
  if (request.files !== undefined) {
    paths = []
    const seen = new Set<string>()
    for (const raw of request.files) {
      const normalized = normalizeScope(raw)
      if (normalized === undefined || seen.has(normalized)) continue
      seen.add(normalized)
      paths.push(normalized)
    }
    source = request.source ?? 'files'
  } else {
    paths = staleChangedPaths(db, request.projectRoot)
    source = 'staleness'
  }
  const changedFiles = paths.map(path => changedFileOf(db, path))
  const nearest = new Map<string, { readonly subject: StructgraphNode; readonly hit: ImpactHit }>()
  let exhaustedWalk = false
  for (const file of changedFiles) {
    for (const symbol of file.symbols) {
      const { hits, exhausted } = walk(symbol.id, request.depth)
      if (exhausted) exhaustedWalk = true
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
  const entries: StructgraphImpactEntry[] = []
  for (const candidate of kept) {
    const entry = impactEntryOf(candidate.subject, candidate.hit, byId)
    if (entry !== null) entries.push(entry)
  }
  const total = filtered.length
  return {
    kind: 'changed',
    source,
    files: changedFiles,
    entries,
    total,
    truncated: exhaustedWalk || total > entries.length,
    ambiguous: false,
    candidates: [],
    productionCount: entries.filter(entry => entry.isTest !== true).length,
    testCount: entries.filter(entry => entry.isTest === true).length,
  }
}
