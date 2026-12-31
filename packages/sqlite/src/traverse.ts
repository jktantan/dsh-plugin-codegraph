/**
 * Graph walks over the `edges` table: the reverse reachability that answers `impact` and the
 * shortest-path enumeration that answers `trace`.
 *
 * Both walks are breadth-first and bounded by a visit budget, because a request's `depth`, `limit`,
 * and `maxPaths` bound the ANSWER while the graph decides the WORK — an unbounded walk on a large
 * monorepo would run long before it had anything to truncate.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/traverse
 */

import type { DatabaseSync } from 'node:sqlite'
import { CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphNodeId } from '@jktantan/dsh-plugin-codegraph-service'
import { toEdge } from './rows.ts'

/**
 * Cooperative cancellation for one query. Inline queries carry an AbortSignal and/or an absolute
 * deadline; query workers carry an Atomics-backed `isCancelled` poll so the main thread can stop a
 * synchronous walk without waiting for the worker's event loop. R22 traversal caches should use
 * this same control and check it at their own loop boundaries.
 */
export interface QueryControl {
  readonly signal?: AbortSignal
  readonly deadline?: number
  readonly isCancelled?: () => boolean
}

/** Map an aborted signal or expired deadline to the seam's structured cancellation errors. */
export function queryCancellationError(control?: QueryControl): CodegraphError | undefined {
  if (control === undefined) return undefined
  const expired = control.deadline !== undefined && Date.now() >= control.deadline
  const externallyCancelled = control.isCancelled?.() === true
  if (externallyCancelled) {
    if (expired) return new CodegraphError('the code graph query timed out', 'CODEGRAPH_TIMEOUT')
    return new CodegraphError('the code graph query was cancelled', 'CODEGRAPH_CANCELLED')
  }
  if (control.signal?.aborted) {
    const reason = control.signal.reason
    if (reason instanceof CodegraphError) return reason
    if (reason instanceof Error && reason.name === 'TimeoutError') return new CodegraphError('the code graph query timed out', 'CODEGRAPH_TIMEOUT', { cause: reason })
    return new CodegraphError('the code graph query was cancelled', 'CODEGRAPH_CANCELLED', { cause: reason })
  }
  if (expired) return new CodegraphError('the code graph query timed out', 'CODEGRAPH_TIMEOUT')
  return undefined
}

/** Throw CODEGRAPH_CANCELLED/CODEGRAPH_TIMEOUT when the query control has fired. */
export function throwIfQueryCancelled(control?: QueryControl): void {
  const error = queryCancellationError(control)
  if (error !== undefined) throw error
}

/**
 * The relationships that carry dependency for `impact`. `contains` is deliberately absent: a
 * declaration's container is its file, so following it in reverse would mark every sibling in the
 * file as affected by any change, which reports a whole directory as impacted by a one-line edit.
 */
const IMPACT_EDGE_KINDS = [
  'calls',
  'references',
  'instantiates',
  'imports',
  'extends',
  'implements',
  'overrides',
  'type_of',
  'returns',
  'decorates',
  'reads',
  'writes',
] as const

/**
 * The relationships a `trace` path may follow. `contains` IS present here, unlike in impact: a call
 * made at a module's top level is recorded with the file node as its source, so descending from a
 * file into its declarations is how a path crosses a module boundary at all.
 */
const TRACE_EDGE_KINDS = [
  'calls',
  'contains',
  'references',
  'instantiates',
  'reads',
  'writes',
] as const

/** One traversal step: the node reached and the edge that reached it. */
export interface Step {
  /** The node this step reaches. */
  readonly node: CodegraphNodeId
  /** The edge traversed, as its endpoint ids, kind, and site. */
  readonly edge: {
    readonly source: CodegraphNodeId
    readonly target: CodegraphNodeId
    readonly kind: string
    readonly line?: number
    readonly column?: number
    readonly provenance?: string
    readonly metadata?: Readonly<Record<string, string>>
  }
}

/** One node reached by {@link walkImpact}, with how far, by what relationship, and the route taken. */
export interface ImpactHit {
  /** The affected node. */
  readonly node: CodegraphNodeId
  /** Hops from the origin; `1` is a direct dependent. */
  readonly distance: number
  /** The relationship kind on the shortest walk that reached it. */
  readonly via: string
  /** The edge that reached {@link node} on the shortest walk; its `source` is {@link node}. */
  readonly edge: Step['edge']
  /**
   * The route from the origin outward to {@link node}: each step is a dependent that reaches the
   * previous hop, carrying the edge that does so. The origin itself is not a step, so the array is
   * empty for the origin and has {@link distance} entries for a hit. Reversed edge direction is
   * intentional — it is the order in which the walk discovered the dependents.
   */
  readonly path: readonly Step[]
}

/**
 * The reverse-reachability walk as `impact` receives it. Injected rather than called directly so the
 * traversal budget stays with the plugin that configures it.
 */
export type ImpactWalk = (origin: CodegraphNodeId, depth: number, budget?: number) => {
  hits: ImpactHit[]
  exhausted: boolean
}

/** The shortest-path sweep as `trace` receives it, injected for the same reason. */
export type TraceWalk = (
  from: CodegraphNodeId,
  to: CodegraphNodeId,
  maxDepth: number,
  maxPaths: number,
) => Step[][]

/**
 * The recorded arrivals at one node, creating the empty list on first sight.
 *
 * Reading and writing through one accessor keeps the sweep and the backtrack from disagreeing about
 * whether a node absent from the map means "not reached yet" or "reached with no incoming edge".
 * @param arrivals - the per-node arrival lists.
 * @param node - the node whose arrivals are wanted.
 * @returns the node's arrival list, owned by the map.
 */
function arrivalsAt(arrivals: Map<string, Step[]>, node: CodegraphNodeId): Step[] {
  const existing = arrivals.get(node)
  if (existing !== undefined) return existing
  const created: Step[] = []
  arrivals.set(node, created)
  return created
}

/** A `?`-placeholder list for binding an array of values. */
function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ')
}

/**
 * Conservative bind-parameter ceiling across supported SQLite builds (older builds default to 999).
 * A hop subtracts its fixed kind bindings from this before sizing each id chunk.
 */
const MAX_BIND_PARAMETERS = 999

/** Prepared statements retained per connection, keyed by exact SQL shape. */
const STATEMENT_CACHE_LIMIT = 64
type PreparedStatement = ReturnType<DatabaseSync['prepare']>
const statementCaches = new WeakMap<DatabaseSync, Map<string, PreparedStatement>>()

/**
 * Prepare once per connection and SQL shape, reusing the statement on later hops and queries.
 * The cache is insertion-ordered and bounded so varying frontier sizes cannot retain statements
 * without limit; an evicted statement is finalized by the driver once unreachable.
 */
function cachedStatement(db: DatabaseSync, sql: string): PreparedStatement {
  let cache = statementCaches.get(db)
  if (cache === undefined) {
    cache = new Map()
    statementCaches.set(db, cache)
  }
  const existing = cache.get(sql)
  if (existing !== undefined) {
    cache.delete(sql)
    cache.set(sql, existing)
    return existing
  }
  const statement = db.prepare(sql)
  if (cache.size >= STATEMENT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(sql, statement)
  return statement
}

/**
 * Read one hop of neighbours.
 *
 * Large frontiers are split into bind-parameter-sized chunks, and each chunk query is prepared
 * through the per-connection statement cache. Chunk results are merged by edge id so chunking
 * cannot change first-arrival or shortest-path ordering.
 * @param db - the open graph connection.
 * @param ids - the frontier's node ids.
 * @param kinds - the edge kinds to follow.
 * @param reverse - true to follow edges backwards (find dependents), false to follow them forwards.
 * @returns each neighbour reached, with the edge that reached it.
 */
interface NeighbourPage {
  readonly steps: Step[]
  readonly truncated: boolean
}

function neighbours(
  db: DatabaseSync,
  ids: readonly CodegraphNodeId[],
  kinds: readonly string[],
  reverse: boolean,
  control?: QueryControl,
  maxRows?: number,
): NeighbourPage {
  if (ids.length === 0) return { steps: [], truncated: false }
  const from = reverse ? 'target' : 'source'
  const bounded = maxRows !== undefined
  // Ask each chunk for one row past its allowance: an extra row proves that the global edge
  // budget was exceeded without materialising the rest of a dense frontier.
  const rowLimit = bounded ? Math.max(0, maxRows) + 1 : 0
  const chunkSize = Math.max(1, MAX_BIND_PARAMETERS - kinds.length - (bounded ? 1 : 0))
  const chunkCount = Math.ceil(ids.length / chunkSize)
  const compareRows = (left: Record<string, unknown>, right: Record<string, unknown>): number =>
    Number(left.edge_row_id) - Number(right.edge_row_id)
  const rows: Record<string, unknown>[] = []
  for (let offset = 0; offset < ids.length; offset += chunkSize) {
    throwIfQueryCancelled(control)
    const chunk = ids.slice(offset, offset + chunkSize)
    const sql = `SELECT e.id AS edge_row_id, e.source AS edge_source, e.target AS edge_target, e.kind AS edge_kind,
              e.line AS edge_line, e.col AS edge_col, e.provenance AS edge_provenance, e.metadata AS edge_metadata
       FROM edges e
      WHERE e.${from} IN (${placeholders(chunk.length)})
        AND e.kind IN (${placeholders(kinds.length)})
      -- Edge id is the stable discovery order: optional lookup indexes must not change
      -- which first arrival wins an impact route or how tied shortest paths are ordered.
      ORDER BY e.id${bounded ? ' LIMIT ?' : ''}`
    const statement = cachedStatement(db, sql)
    const part = (bounded
      ? statement.all(...chunk, ...kinds, rowLimit)
      : statement.all(...chunk, ...kinds)) as Record<string, unknown>[]
    rows.push(...part)
    if (bounded && rows.length > rowLimit * 2) {
      // Keep only the globally earliest rows seen so far. Every chunk yielded its own earliest
      // rowLimit rows, so no discarded row can belong to the global prefix.
      rows.sort(compareRows)
      rows.length = rowLimit
    }
    // A worker cancellation flag can be set while SQLite is still running, even when the query
    // returns no rows and the step loop below never runs.
    throwIfQueryCancelled(control)
  }
  if (chunkCount > 1 || bounded) rows.sort(compareRows)
  let truncated = false
  if (maxRows !== undefined && rows.length > maxRows) {
    truncated = true
    rows.length = maxRows
  }
  return {
    steps: rows.map((row) => {
      const edge = toEdge(row)
      return {
        node: reverse ? edge.source : edge.target,
        edge,
      }
    }),
    truncated,
  }
}

/**
 * Everything that transitively depends on one node, nearest first.
 * @param db - the open graph connection.
 * @param origin - the node being changed.
 * @param depth - largest number of hops to walk.
 * @param budget - largest number of distinct nodes to visit before stopping the walk.
 * @returns the affected nodes in nondecreasing distance order, and whether the budget stopped the
 * walk before it ran out of graph.
 */
export function walkImpact(
  db: DatabaseSync,
  origin: CodegraphNodeId,
  depth: number,
  budget: number,
  control?: QueryControl,
): { hits: ImpactHit[]; exhausted: boolean } {
  throwIfQueryCancelled(control)
  const seen = new Set<string>([origin])
  const hits: ImpactHit[] = []
  /**
   * The first-arrival parent link for each visited node. Routes are reconstructed only when a
   * caller reads `hit.path`, so a large walk with a small request limit never copies one path per
   * visited node while all hits still contribute to totals and risk counts.
   */
  interface RouteLink {
    readonly parent?: string
    readonly step?: Step
    cached?: readonly Step[]
  }
  const routes = new Map<string, RouteLink>([[origin, {}]])
  const pathOf = (node: string): readonly Step[] => {
    const route = routes.get(node)
    if (route === undefined) return []
    if (route.cached !== undefined) return route.cached
    const reversed: Step[] = []
    let current: RouteLink | undefined = route
    while (current?.step !== undefined) {
      reversed.push(current.step)
      current = current.parent === undefined ? undefined : routes.get(current.parent)
    }
    reversed.reverse()
    route.cached = reversed
    return route.cached
  }
  let frontier: CodegraphNodeId[] = [origin]
  for (let distance = 1; distance <= depth && frontier.length > 0; distance += 1) {
    throwIfQueryCancelled(control)
    const next: CodegraphNodeId[] = []
    for (const step of neighbours(db, frontier, IMPACT_EDGE_KINDS, true, control).steps) {
      throwIfQueryCancelled(control)
      if (seen.has(step.node)) continue
      seen.add(step.node)
      // Following an edge backwards: the edge's target is the already-visited hop this step leaves.
      // Its parent link is enough to reconstruct the route from the origin on demand.
      if (!routes.has(step.edge.target)) continue
      routes.set(step.node, { parent: step.edge.target, step })
      hits.push({
        node: step.node,
        distance,
        via: step.edge.kind,
        edge: step.edge,
        get path(): readonly Step[] { return pathOf(step.node) },
      })
      next.push(step.node)
      if (seen.size > budget) return { hits, exhausted: true }
    }
    frontier = next
  }
  return { hits, exhausted: false }
}

const TRACE_TRUNCATED = Symbol('codegraph.trace.truncated')

/** Record a traversal-budget outcome without changing the enumerable path list callers compare. */
function finishTrace(paths: Step[][], truncated: boolean): Step[][] {
  Object.defineProperty(paths, TRACE_TRUNCATED, { value: truncated })
  return paths
}

/**
 * Whether the last walk stopped at its node or edge-candidate budget before settling every shortest
 * route. Injected walks that return plain arrays are treated as complete.
 * @param paths - the array returned by {@link walkTrace}.
 * @returns true only when a walk budget cut the sweep short.
 */
export function traceWalkTruncated(paths: readonly Step[][]): boolean {
  return (paths as unknown as { [TRACE_TRUNCATED]?: boolean })[TRACE_TRUNCATED] === true
}

/**
 * Shortest directed paths between two nodes.
 *
 * Only shortest paths are returned: the breadth-first sweep records, for each node, the edges that
 * first reached it, so backtracking from the destination enumerates every route of that minimum
 * length and no longer detour. A longer path that avoids a shared intermediate hop is not reported.
 *
 * `budget` bounds both newly discovered nodes and edge candidate rows inspected. Candidate rows
 * include edges to already-visited nodes and parallel edges, so a dense frontier cannot force the
 * walk to materialise an unbounded layer. A budget stop still returns routes already settled for
 * the destination, but marks the result as truncated.
 * @param db - the open graph connection.
 * @param from - the origin node.
 * @param to - the destination node.
 * @param maxDepth - largest number of hops a returned path may contain.
 * @param maxPaths - largest number of paths to enumerate.
 * @param budget - largest number of distinct nodes to discover and edge rows to inspect.
 * @param control - optional cooperative cancellation and deadline.
 * @returns each path as its ordered steps, shortest first; empty when no path exists within the
 * depth and budget. Use {@link traceWalkTruncated} to tell a budget-limited sweep from a complete one.
 */
export function walkTrace(
  db: DatabaseSync,
  from: CodegraphNodeId,
  to: CodegraphNodeId,
  maxDepth: number,
  maxPaths: number,
  budget: number,
  control?: QueryControl,
): Step[][] {
  throwIfQueryCancelled(control)
  if (from === to) return finishTrace([[]], false)
  /** For every discovered node, the steps that reached it at its own shortest depth. */
  const arrivals = new Map<string, Step[]>()
  /** First edge id wins between the same pair; another call site never describes a new route. */
  const arrivalKeys = new Set<string>()
  const depthOf = new Map<string, number>([[from, 0]])
  let frontier: CodegraphNodeId[] = [from]
  let found = false
  let candidates = 0
  let truncated = false
  sweep: for (let distance = 1; distance <= maxDepth && frontier.length > 0 && !found; distance += 1) {
    throwIfQueryCancelled(control)
    const page = neighbours(db, frontier, TRACE_EDGE_KINDS, false, control, Math.max(0, budget - candidates))
    if (page.truncated) truncated = true
    const next: CodegraphNodeId[] = []
    for (const step of page.steps) {
      throwIfQueryCancelled(control)
      candidates += 1
      const known = depthOf.get(step.node)
      if (known !== undefined && known < distance) continue
      if (known === undefined) {
        depthOf.set(step.node, distance)
        next.push(step.node)
      }
      const arrivalKey = step.edge.source + '\u0000' + step.node
      if (!arrivalKeys.has(arrivalKey)) {
        arrivalKeys.add(arrivalKey)
        arrivalsAt(arrivals, step.node).push(step)
      }
      if (step.node === to) found = true
      if (depthOf.size > budget) {
        truncated = true
        break sweep
      }
    }
    if (page.truncated) break
    frontier = next
  }
  return finishTrace(found ? enumeratePaths(arrivals, from, to, maxPaths, control) : [], truncated)
}

/**
 * Rebuild concrete paths by backtracking through the recorded arrivals.
 * @param arrivals - for each node, the steps that reached it at its shortest depth.
 * @param from - the origin the paths must start at.
 * @param to - the destination to backtrack from.
 * @param maxPaths - largest number of paths to return.
 * @returns the enumerated paths, each ordered from origin to destination.
 */
function enumeratePaths(
  arrivals: Map<string, Step[]>,
  from: CodegraphNodeId,
  to: CodegraphNodeId,
  maxPaths: number,
  control?: QueryControl,
): Step[][] {
  throwIfQueryCancelled(control)
  if (maxPaths <= 0) return []
  // Arrivals are already deduplicated by (source, target), so each node's routes are distinct node
  // sequences in arrival order. Memoising the capped prefix list for each node avoids re-walking
  // shared subpaths on a wide shortest-path DAG while preserving the original depth-first order.
  const base: readonly Step[][] = [[]]
  const memo = new Map<string, readonly Step[][]>()
  const routesTo = (node: CodegraphNodeId): readonly Step[][] => {
    throwIfQueryCancelled(control)
    if (node === from) return base
    const cached = memo.get(node)
    if (cached !== undefined) return cached
    const routes: Step[][] = []
    for (const step of arrivalsAt(arrivals, node)) {
      throwIfQueryCancelled(control)
      if (routes.length >= maxPaths) break
      // A step's source is the node one hop closer to the origin.
      for (const prefix of routesTo(step.edge.source)) {
        throwIfQueryCancelled(control)
        if (routes.length >= maxPaths) break
        routes.push([...prefix, step])
      }
    }
    memo.set(node, routes)
    return routes
  }
  return routesTo(to).map(path => [...path])
}
