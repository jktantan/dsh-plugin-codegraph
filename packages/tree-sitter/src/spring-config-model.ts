/** Shared facts and bounds for the read-only Spring YAML configuration bridge. */

export interface SpringConfigLimits {
  readonly maxSources: number
  readonly maxTotalBytes: number
  readonly maxImportDepth: number
  readonly maxNesting: number
  readonly maxNodes: number
  readonly maxDefinitions: number
}

export const DEFAULT_SPRING_CONFIG_LIMITS: SpringConfigLimits = {
  maxSources: 256,
  maxTotalBytes: 8_388_608,
  maxImportDepth: 8,
  maxNesting: 64,
  maxNodes: 200_000,
  maxDefinitions: 50_000,
}

export type SpringConfigGapKind =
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

export interface SpringConfigGapFact {
  readonly kind: SpringConfigGapKind
  readonly filePath?: string
  readonly line?: number
  readonly column?: number
  readonly detail: string
}

export type SpringConfigSourceKind = 'start' | 'import' | 'location' | 'additional-location'

export type SpringConfigDeclarationKey = 'spring.config.import' | 'spring.config.location' | 'spring.config.additional-location'

export interface SpringConfigDefinitionFact {
  readonly key: string
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly document: number
  readonly fileProfile?: string
  readonly onProfile?: readonly string[]
}

export interface SpringConfigSourceOriginFact {
  readonly kind: SpringConfigSourceKind
  readonly declaredBy?: { readonly filePath: string; readonly line: number; readonly column: number }
}

export interface SpringConfigSourceFact {
  readonly path: string
  readonly origins: readonly SpringConfigSourceOriginFact[]
  readonly status: 'indexed' | 'partial' | 'failed'
}

/** The bounded discovery payload handed from the walk to the graph build; never YAML text. */
export interface SpringConfigDiscovery {
  readonly sources: readonly SpringConfigSourceFact[]
  readonly definitions: readonly SpringConfigDefinitionFact[]
  readonly gaps: readonly SpringConfigGapFact[]
}

export interface SpringConfigLimitState {
  readonly limits: SpringConfigLimits
  nodes: number
  definitions: number
  blockedByBytes: boolean
  stopped: boolean
}

export function createSpringConfigLimitState(limits: SpringConfigLimits = DEFAULT_SPRING_CONFIG_LIMITS): SpringConfigLimitState {
  return { limits, nodes: 0, definitions: 0, blockedByBytes: false, stopped: false }
}
