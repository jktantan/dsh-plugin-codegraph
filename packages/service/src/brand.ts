/**
 * dsh-structgraph's owned branded ids: {@link StructgraphNodeId}, the opaque symbol identity carried by
 * every graph node and edge endpoint; {@link StructgraphStoreId}, the identity a store provider
 * reserves on `ctx.structgraph`; and {@link StructgraphIndexerId}, the identity an indexer provider
 * reserves. The `Branded<B>` primitive lives in `@deepseek-ai/dsh-brand`; keeping each type with its
 * factory here lets `index.ts` re-export all three under one name.
 * @module @jktantan/dsh-plugin-structgraph-service/brand
 */

import type { Branded } from '@deepseek-ai/dsh-brand'

/**
 * Opaque identity of one graph node. The store assigns it; callers pass it back verbatim to follow
 * an edge. Its derivation (a hash of file path and qualified name in the reference format) is a
 * store-private detail no consumer may reconstruct or parse.
 */
export type StructgraphNodeId = Branded<'StructgraphNodeId'>

/**
 * Brand a string as a {@link StructgraphNodeId}. No validation — a node id is only ever minted by the
 * store that owns the graph it indexes.
 * @param id - the store-assigned node identity.
 * @returns the same string, branded.
 */
export function StructgraphNodeId(id: string): StructgraphNodeId {
  return id as StructgraphNodeId
}

/** Opaque store-provider identity, reserved at registration and released by the disposer. */
export type StructgraphStoreId = Branded<'StructgraphStoreId'>

/**
 * Brand a string as a {@link StructgraphStoreId}. No validation — the registry rejects an empty id at
 * registration.
 * @param id - the provider's stable identifier.
 * @returns the same string, branded.
 */
export function StructgraphStoreId(id: string): StructgraphStoreId {
  return id as StructgraphStoreId
}

/** Opaque indexer-provider identity, reserved at registration and released by the disposer. */
export type StructgraphIndexerId = Branded<'StructgraphIndexerId'>

/**
 * Brand a string as a {@link StructgraphIndexerId}. No validation — the registry rejects an empty id at
 * registration.
 * @param id - the provider's stable identifier.
 * @returns the same string, branded.
 */
export function StructgraphIndexerId(id: string): StructgraphIndexerId {
  return id as StructgraphIndexerId
}
