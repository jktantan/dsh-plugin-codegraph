/**
 * Service Definition for the code-graph capability seam (`ctx.structgraph`): a graph-store provider
 * registry and per-query, order-independent selection over the normalized graph queries —
 * search, node, callers, callees, impact, trace, outline, symbol_at, unresolved, changed, tests,
 * overview, files, and status — plus a separate graph-indexer
 * provider registry that builds or refreshes a graph on explicit request.
 *
 * A store reserves a branded id at registration and declares which project roots it can serve
 * through {@link StructgraphStoreProvider.indexes}. Selection asks every registered store per query
 * and requires exactly one claimant, so registration and hot-reload order never change routing;
 * zero claimants and several claimants are both loud failures rather than a silent pick. The seam
 * carries no source text and performs no filesystem access: retrieving a declaration's code composes
 * a graph query with a `ctx.fs` read in the consumer, which is the only role that can reach a remote
 * workspace's files.
 *
 * An indexer follows the same one-claimant reservation rule, but {@link StructgraphService.index} is
 * never called from {@link StructgraphService.query}: indexing is a caller-initiated, potentially
 * multi-minute operation, and `query` stays read-only so a store never hides a build behind a call the
 * model expects to return quickly.
 * @module @jktantan/dsh-plugin-structgraph-service
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { StructgraphIndexerId, StructgraphStoreId } from './brand.ts'
import type {
  StructgraphIndexer,
  StructgraphIndexReport,
  StructgraphRequest,
  StructgraphResultFor,
  StructgraphService,
  StructgraphStoreProvider,
} from './types.ts'

export { assertNever } from './assert.ts'
export { RootGate, rootGate } from './root-gate.ts'
export {
  DATABASE_FILENAME,
  DATABASE_RELATIVE_PATH,
  EXTRACTION_CACHE_FILENAME,
  EXTRACTION_CACHE_RELATIVE_PATH,
  GRAPH_DIRECTORY,
  INDEX_FAILURE_FILENAME,
  INDEX_STATUS_FILENAME,
  INDEX_WATCH_STATE_FILENAME,
  LEGACY_DATABASE_FILENAME,
  LEGACY_GRAPH_DIRECTORY,
  graphPaths,
} from './layout.ts'
export type { GraphLayout, GraphPaths } from './layout.ts'
export { INDEX_FAILURE_RELATIVE_PATH, INDEX_STATUS_RELATIVE_PATH, INDEX_WATCH_STATE_RELATIVE_PATH } from './status.ts'
export type { IndexEngineUsage, IndexFailureFile, IndexStatusFile, IndexWatchStateFile } from './status.ts'
export { StructgraphIndexerId, StructgraphNodeId, StructgraphStoreId } from './brand.ts'
export type {
  SqlDialect,
  StructgraphCalleesRequest,
  StructgraphCallersRequest,
  StructgraphChangedFile,
  StructgraphChangedRequest,
  StructgraphReviewFile,
  StructgraphReviewRequest,
  StructgraphReviewResult,
  StructgraphReviewSpan,
  StructgraphReviewFileResult,
  StructgraphChangedResult,
  StructgraphEdge,
  StructgraphExplainRequest,
  StructgraphExplainResult,
  StructgraphMappingRequest,
  StructgraphMappingResult,
  StructgraphMappingGap,
  StructgraphTableMapping,
  StructgraphColumnMapping,
  StructgraphColumnFieldMapping,
  StructgraphTableEntityMapping,
  StructgraphFile,
  StructgraphFileIssue,
  StructgraphFileIssueReason,
  StructgraphFilesRequest,
  StructgraphFilesResult,
  StructgraphImpactEntry,
  StructgraphImpactRequest,
  StructgraphImpactResult,
  StructgraphImpactSite,
  StructgraphIndexer,
  StructgraphIndexReport,
  StructgraphNode,
  StructgraphNodeRequest,
  StructgraphNodeResult,
  StructgraphOperation,
  StructgraphOutlineRequest,
  StructgraphOutlineResult,
  StructgraphOverviewHub,
  StructgraphOverviewModule,
  StructgraphOverviewRequest,
  StructgraphOverviewResult,
  StructgraphOverviewTests,
  StructgraphRelation,
  StructgraphRelationsResult,
  StructgraphRequest,
  StructgraphRequestBase,
  StructgraphRisk,
  StructgraphResult,
  StructgraphResultFor,
  StructgraphSearchRequest,
  StructgraphSearchResult,
  StructgraphService,
  StructgraphStatusRequest,
  StructgraphStatusResult,
  StructgraphStoreProvider,
  StructgraphSymbolAtRequest,
  StructgraphSymbolAtResult,
  StructgraphSymbolScope,
  StructgraphTestsRequest,
  StructgraphTestsResult,
  StructgraphTraceHop,
  StructgraphTraceRequest,
  StructgraphTraceResult,
  StructgraphUnresolvedRequest,
  StructgraphUnresolvedResult,
  StructgraphUnresolvedSite,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    structgraph: StructgraphService
  }
}

/**
 * Structured code-graph failure. Extends {@link HarnessError} with a stable `code`
 * (`STRUCTGRAPH_INVALID_PROVIDER`, `STRUCTGRAPH_CONFLICT`, `STRUCTGRAPH_UNAVAILABLE`,
 * `STRUCTGRAPH_UNSUPPORTED_FORMAT`, `STRUCTGRAPH_MALFORMED_INDEX`, `STRUCTGRAPH_DISPOSED`,
 * `STRUCTGRAPH_NO_INDEXER`, …) that callers route on instead of parsing `message`.
 */
export class StructgraphError extends HarnessError {}

/**
 * The declaration categories the on-disk graph format defines. A store may return a kind absent from
 * this list when a newer indexer wrote the graph; consumers treat `kind` as data and use this array
 * only to describe or filter the known vocabulary.
 */
export const NODE_KINDS = [
  'file',
  'module',
  'class',
  'struct',
  'interface',
  'trait',
  'protocol',
  'function',
  'method',
  'property',
  'field',
  'variable',
  'constant',
  'enum',
  'enum_member',
  'event',
  'error',
  'modifier',
  'type_alias',
  'namespace',
  'parameter',
  'import',
  'export',
  'route',
  'component',
] as const

/**
 * The relationship categories the on-disk graph format defines. Open for the same reason as
 * {@link NODE_KINDS}.
 */
export const EDGE_KINDS = [
  'contains',
  'calls',
  'imports',
  'exports',
  'extends',
  'implements',
  'references',
  'type_of',
  'returns',
  'instantiates',
  'overrides',
  'decorates',
] as const

/**
 * The source languages the on-disk graph format labels files with. Open for the same reason as
 * {@link NODE_KINDS}.
 */
export const LANGUAGES = [
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'python',
  'go',
  'rust',
  'java',
  'c',
  'cpp',
  'csharp',
  'php',
  'ruby',
  'swift',
  'kotlin',
  'dart',
  'svelte',
  'vue',
  'liquid',
  'pascal',
  'scala',
  'lua',
  'luau',
  'solidity',
  'bash',
  'rescript',
  'objc',
  'yaml',
  'twig',
  'xml',
  'properties',
  'unknown',
] as const

/**
 * `ctx.structgraph`. Holds the store reservations; selection reads them per query so a store that
 * unloads mid-session stops serving without leaving a stale route behind.
 */
export class Structgraph extends Service implements StructgraphService {
  private readonly stores = new Map<StructgraphStoreId, StructgraphStoreProvider>()
  private readonly indexers = new Map<StructgraphIndexerId, StructgraphIndexer>()

  constructor(ctx: Context) {
    super(ctx, 'structgraph')
  }

  registerStore(provider: StructgraphStoreProvider): () => void {
    const id = provider.id
    if (id.trim() === '') {
      throw new StructgraphError('a code-graph store id must be a non-empty string', 'STRUCTGRAPH_INVALID_PROVIDER')
    }
    if (this.stores.has(id)) {
      throw new StructgraphError(`a code-graph store with id "${id}" is already registered`, 'STRUCTGRAPH_CONFLICT')
    }

    const dispose = this.ctx.effect(function* (this: Structgraph) {
      this.stores.set(id, provider)
      yield () => {
        this.stores.delete(id)
      }
    }.bind(this), 'structgraph.registerStore()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is synchronous
    // fire-and-forget — discard the (always-resolved) promise.
    return () => void dispose()
  }

  registerIndexer(provider: StructgraphIndexer): () => void {
    const id = provider.id
    if (id.trim() === '') {
      throw new StructgraphError('a code-graph indexer id must be a non-empty string', 'STRUCTGRAPH_INVALID_PROVIDER')
    }
    if (this.indexers.has(id)) {
      throw new StructgraphError(`a code-graph indexer with id "${id}" is already registered`, 'STRUCTGRAPH_CONFLICT')
    }

    const dispose = this.ctx.effect(function* (this: Structgraph) {
      this.indexers.set(id, provider)
      yield () => {
        this.indexers.delete(id)
      }
    }.bind(this), 'structgraph.registerIndexer()')
    return () => void dispose()
  }

  async available(projectRoot: string, signal?: AbortSignal): Promise<boolean> {
    const candidates = [...this.stores.values()]
    const claims = await Promise.all(candidates.map(store => store.indexes(projectRoot, signal)))
    return claims.some(Boolean)
  }

  async index(projectRoot: string, signal?: AbortSignal): Promise<StructgraphIndexReport> {
    const indexer = await this.selectIndexer(projectRoot, signal)
    return indexer.index(projectRoot, signal)
  }

  async query<R extends StructgraphRequest>(request: R, signal?: AbortSignal): Promise<StructgraphResultFor<R>> {
    return (await this.select(request.projectRoot, signal)).query(request, signal)
  }

  /**
   * The one store that indexes `projectRoot`. Every registered store is asked concurrently, so the
   * answer does not depend on registration order; zero and several claimants both throw.
   * @param projectRoot - absolute path of the project root to route to.
   * @param signal - aborts the availability checks.
   * @returns the single claiming store.
   */
  private async select(projectRoot: string, signal?: AbortSignal): Promise<StructgraphStoreProvider> {
    const candidates = [...this.stores.values()]
    const claims = await Promise.all(candidates.map(store => store.indexes(projectRoot, signal)))
    const claimants = candidates.filter((_, index) => claims[index])
    const [only, rival] = claimants
    if (only === undefined) {
      throw new StructgraphError(`no code-graph store indexes "${projectRoot}"`, 'STRUCTGRAPH_UNAVAILABLE')
    }
    if (rival !== undefined) {
      const ids = claimants.map(store => store.id).join(', ')
      throw new StructgraphError(`several code-graph stores index "${projectRoot}": ${ids}`, 'STRUCTGRAPH_CONFLICT')
    }
    return only
  }

  /**
   * The one indexer that claims `projectRoot`. Every registered indexer is asked concurrently, so the
   * answer does not depend on registration order; zero and several claimants both throw.
   * @param projectRoot - absolute path of the project root to index.
   * @param signal - aborts the availability checks.
   * @returns the single claiming indexer.
   */
  private async selectIndexer(projectRoot: string, signal?: AbortSignal): Promise<StructgraphIndexer> {
    const candidates = [...this.indexers.values()]
    const claims = await Promise.all(candidates.map(indexer => indexer.canIndex(projectRoot, signal)))
    const claimants = candidates.filter((_, index) => claims[index])
    const [only, rival] = claimants
    if (only === undefined) {
      throw new StructgraphError(`no code-graph indexer can index "${projectRoot}"`, 'STRUCTGRAPH_NO_INDEXER')
    }
    if (rival !== undefined) {
      const ids = claimants.map(indexer => indexer.id).join(', ')
      throw new StructgraphError(`several code-graph indexers can index "${projectRoot}": ${ids}`, 'STRUCTGRAPH_CONFLICT')
    }
    return only
  }
}

export default Structgraph
