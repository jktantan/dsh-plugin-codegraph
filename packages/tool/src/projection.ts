/**
 * Seam records to model-facing values. The tool owns this projection because the seam's vocabulary
 * describes a graph while the model's describes code: `filePath`/`startLine` become `path`/`line`,
 * an edge's kind becomes `via`, and the fields a model cannot act on — opaque node ids, index
 * timestamps, provenance — are dropped rather than spent as tokens.
 * @module @jktantan/dsh-plugin-codegraph-tool/projection
 */

import type {
  CodegraphImpactEntry,
  CodegraphNode,
  CodegraphRelation,
  CodegraphTraceHop,
} from '@jktantan/dsh-plugin-codegraph-service'

/** Caps applied while projecting, so one enormous doc comment cannot dominate a result. */
export interface ProjectionLimits {
  /** Largest documentation string carried per symbol, in characters. */
  readonly maxDocstringChars: number
  /** Largest signature carried per symbol, in characters. */
  readonly maxSignatureChars: number
  /** Carry docstrings when true; callers omit them for search/relation projections unless asked. */
  readonly includeDocstrings?: boolean
}

/** Cut a string to a cap, marking the cut so a truncated value never reads as complete. */
function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

/** The model-facing shape of one declaration. */
export interface SymbolView {
  readonly name: string
  readonly qualified_name: string
  readonly kind: string
  readonly path: string
  readonly line: number
  readonly end_line: number
  readonly language: string
  readonly exported: boolean
  readonly is_test?: boolean
  readonly signature?: string
  readonly docstring?: string
  readonly root_id?: string
  readonly root_label?: string
}

/** Root provenance fields shared by every workspace item projection. */
export function rootStamp(value: { readonly rootId?: string; readonly rootLabel?: string }): { root_id?: string; root_label?: string } {
  return {
    ...value.rootId === undefined ? {} : { root_id: value.rootId },
    ...value.rootLabel === undefined ? {} : { root_label: value.rootLabel },
  }
}

/**
 * Project one declaration.
 * @param node - the seam's node record.
 * @param limits - the caps to apply to free text.
 * @returns the model-facing symbol.
 */
export function toSymbol(node: CodegraphNode, limits: ProjectionLimits): SymbolView {
  return {
    name: node.name,
    qualified_name: node.qualifiedName,
    kind: node.kind,
    path: node.filePath,
    line: node.startLine,
    end_line: node.endLine,
    language: node.language,
    exported: node.isExported,
    ...node.isTest === true ? { is_test: true } : {},
    ...node.signature === undefined ? {} : { signature: clip(node.signature, limits.maxSignatureChars) },
    ...node.docstring === undefined || limits.includeDocstrings === false
      ? {}
      : { docstring: clip(node.docstring, limits.maxDocstringChars) },
    ...rootStamp(node),
  }
}

/** A symbol plus how it was reached. */
export interface RelationView extends SymbolView {
  readonly via: string
  readonly site_line?: number
  readonly site_path?: string
  readonly site_code?: string
  readonly site_code_truncated?: boolean
  readonly site_count: number
}

/** The call-site source attached to one relation or hop, read by the tool under its source budget. */
export interface SiteSnippet {
  readonly site_path?: string
  readonly site_code?: string
  readonly site_code_truncated?: boolean
}

/** Where one edge's call site sits in the source. */
export interface ImpactSiteView {
  readonly path: string
  readonly line?: number
  readonly column?: number
  readonly root_id?: string
  readonly root_label?: string
}

/**
 * Project one related declaration.
 * @param relation - the seam's relation record.
 * @param limits - the caps to apply to free text.
 * @param snippet - the call-site path and source the tool chose to attach.
 * @returns the model-facing relation.
 */
export function toRelation(
  relation: CodegraphRelation,
  limits: ProjectionLimits,
  snippet?: SiteSnippet,
): RelationView {
  return {
    ...toSymbol(relation.node, limits),
    via: relation.edge.kind,
    ...relation.edge.line === undefined ? {} : { site_line: relation.edge.line },
    ...snippet?.site_path === undefined ? {} : { site_path: snippet.site_path },
    ...snippet?.site_code === undefined ? {} : { site_code: snippet.site_code },
    ...snippet?.site_code_truncated === undefined ? {} : { site_code_truncated: snippet.site_code_truncated },
    site_count: relation.siteCount,
  }
}

/** A symbol reached by a transitive walk, with its call site and the route that reached it. */
export interface AffectedView extends SymbolView {
  readonly via: string
  readonly distance: number
  readonly site: ImpactSiteView
  readonly route: HopView[]
  readonly site_code?: string
  readonly site_code_truncated?: boolean
}

/**
 * Project one impact entry.
 * @param entry - the seam's impact record.
 * @param limits - the caps to apply to free text.
 * @param snippet - the call-site source the tool chose to attach.
 * @returns the model-facing affected symbol.
 */
export function toAffected(
  entry: CodegraphImpactEntry,
  limits: ProjectionLimits,
  snippet?: SiteSnippet,
): AffectedView {
  const site = entry.site
  const hops = entry.path ?? []
  return {
    ...toSymbol(entry.node, limits),
    via: entry.via,
    distance: entry.distance,
    site: {
      // An entry from a store that predates route reporting still names the affected declaration;
      // fall back to its file rather than losing the whole answer to a projection error.
      path: site?.file ?? entry.node.filePath,
      ...site?.line === undefined ? {} : { line: site.line },
      ...site?.column === undefined ? {} : { column: site.column },
      ...rootStamp(site ?? {}),
    },
    route: hops.map((hop, index) => toHop(hop, limits, index === 0
      ? undefined
      : { site_path: hops[index - 1]!.node.filePath })),
    ...snippet?.site_code === undefined ? {} : { site_code: snippet.site_code },
    ...snippet?.site_code_truncated === undefined ? {} : { site_code_truncated: snippet.site_code_truncated },
  }
}

/** One hop of a traced path. */
export interface HopView extends SymbolView {
  readonly via?: string
  readonly site_line?: number
  readonly site_path?: string
  readonly site_code?: string
  readonly site_code_truncated?: boolean
}

/**
 * Project one traced hop.
 * @param hop - the seam's hop record.
 * @param limits - the caps to apply to free text.
 * @param snippet - the call-site path and source the tool chose to attach.
 * @returns the model-facing hop.
 */
export function toHop(hop: CodegraphTraceHop, limits: ProjectionLimits, snippet?: SiteSnippet): HopView {
  return {
    ...toSymbol(hop.node, limits),
    ...hop.edge === undefined ? {} : { via: hop.edge.kind },
    ...hop.edge?.line === undefined ? {} : { site_line: hop.edge.line },
    ...snippet?.site_path === undefined ? {} : { site_path: snippet.site_path },
    ...snippet?.site_code === undefined ? {} : { site_code: snippet.site_code },
    ...snippet?.site_code_truncated === undefined ? {} : { site_code_truncated: snippet.site_code_truncated },
  }
}
