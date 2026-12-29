/**
 * Assemble Spring configuration keys, Java bindings and reference edges from bounded facts.
 * This phase never reads YAML or Java text: discovery facts and auxiliary sources are its only input.
 */
import type { CodegraphNode } from '@jktantan/dsh-plugin-codegraph-service'
import type { MyBatisSource } from './mybatis.ts'
import type { GraphEdge, GraphNode } from './resolve.ts'
import { extractSpringConfigJavaBindings } from './spring-config-java.ts'
import type { SpringBindingNode } from './spring-config-java.ts'
import { workspaceNodeId } from './workspace-ids.ts'
import type {
  SpringConfigDefinitionFact,
  SpringConfigDiscovery,
  SpringConfigGapFact,
  SpringConfigSourceFact,
} from './spring-config-model.ts'

export interface SpringConfigReferenceFact {
  readonly sourceNodeId: string
  readonly targetNodeId: string | null
  readonly bindingKind: 'value' | 'configuration-properties'
  readonly match: 'exact' | 'prefix'
  readonly lookup: string
  readonly filePath: string
  readonly line: number
  readonly column: number
}

/** The four configuration side tables are replaced as one unit on every graph write. */
export interface SpringConfigFacts {
  readonly sources: readonly SpringConfigSourceFact[]
  readonly definitions: readonly SpringConfigDefinitionFact[]
  readonly references: readonly SpringConfigReferenceFact[]
  readonly gaps: readonly SpringConfigGapFact[]
}

export interface SpringConfigExtraction {
  readonly nodes: readonly GraphNode[]
  readonly edges: readonly GraphEdge[]
  readonly facts: SpringConfigFacts
}

/** Stable identity of a configuration key node. */
export function springConfigKeyId(key: string): string {
  return 'config-key:' + JSON.stringify(key)
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareOptional<T extends string | number>(a: T | undefined, b: T | undefined): number {
  if (a === undefined && b === undefined) return 0
  if (a === undefined) return 1
  if (b === undefined) return -1
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizedSegment(segment: string): string {
  return segment.replace(/[_-]/g, '').toLowerCase()
}

/** Mapping segments only: sequence indices are skipped while their parent key remains a segment. */
function mappingSegments(key: string): string[] {
  const segments: string[] = []
  for (const raw of key.split('.')) {
    const name = raw.replace(/\[[0-9]+\]/g, '')
    if (name !== '') segments.push(name)
  }
  return segments
}

function canonicalSegments(segments: readonly string[]): string {
  return segments.map(normalizedSegment).join('\u0000')
}

function compareDefinitions(a: SpringConfigDefinitionFact, b: SpringConfigDefinitionFact): number {
  return compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column
    || a.document - b.document || compareText(a.key, b.key)
}

const EMPTY_FACTS: SpringConfigFacts = { sources: [], definitions: [], references: [], gaps: [] }

/**
 * Bind each statically declared Spring Java annotation to the configuration keys present in this run.
 * A missing key is recorded as an unmatched reference (targetNodeId null) and never gets an edge.
 * @param discovery bounded YAML discovery facts; undefined disables the phase entirely.
 * @param auxiliarySources indexed Java sources; non-Java entries are ignored.
 * @param existingNodes graph declaration nodes before configuration nodes are appended.
 * @param indexedAt epoch milliseconds stamped on every configuration key node.
 * @param rootId workspace root id; when given, key node ids are root-namespaced for schema v5.
 * @returns configuration nodes, reference edges, and canonical side-table facts.
 */
export function extractSpringConfig(
  discovery: SpringConfigDiscovery | undefined,
  auxiliarySources: readonly MyBatisSource[] | undefined,
  existingNodes: readonly (CodegraphNode | SpringBindingNode)[],
  indexedAt: number,
  rootId?: string,
): SpringConfigExtraction {
  if (discovery === undefined) return { nodes: [], edges: [], facts: EMPTY_FACTS }
  const keyNodeId = (key: string): string => rootId === undefined ? springConfigKeyId(key) : workspaceNodeId(rootId, springConfigKeyId(key))

  const sources = [...discovery.sources].sort((a, b) => compareText(a.path, b.path))
  const definitions = [...discovery.definitions].sort(compareDefinitions)
  const java = extractSpringConfigJavaBindings(auxiliarySources ?? [], existingNodes)

  const keyIds = new Map<string, string>()
  const representative = new Map<string, SpringConfigDefinitionFact>()
  for (const definition of definitions) {
    if (keyIds.has(definition.key)) continue
    keyIds.set(definition.key, keyNodeId(definition.key))
    representative.set(definition.key, definition)
  }

  const prefixIndex = new Map<string, string[]>()
  for (const key of keyIds.keys()) {
    const segments = mappingSegments(key)
    for (let length = 1; length <= segments.length; length++) {
      const prefix = canonicalSegments(segments.slice(0, length))
      if (prefix === '') continue
      const ids = prefixIndex.get(prefix)
      if (ids === undefined) prefixIndex.set(prefix, [keyIds.get(key)!])
      else ids.push(keyIds.get(key)!)
    }
  }

  const nodes: GraphNode[] = [...keyIds.keys()].sort(compareText).flatMap(key => {
    const first = representative.get(key)!
    // CodegraphNode intentionally carries no `isTest` for configuration keys; the graph node
    // interface requires the field internally, and stores only treat an explicit true as a test.
    return [{
      id: keyIds.get(key)!,
      kind: 'config_key',
      name: key,
      qualifiedName: key,
      filePath: first.filePath,
      language: 'yaml',
      startLine: first.line,
      endLine: first.line,
      startColumn: first.column,
      endColumn: first.column,
      isExported: false,
      isAsync: false,
      isStatic: false,
      isAbstract: false,
      visibility: null,
      signature: null,
      docstring: null,
      decorators: [],
      typeParameters: [],
      updatedAt: indexedAt,
    } as unknown as GraphNode]
  })

  const referenceIds = new Set<string>()
  const references: SpringConfigReferenceFact[] = []
  const addReference = (reference: SpringConfigReferenceFact): void => {
    const identity = [
      reference.sourceNodeId, reference.filePath, String(reference.line), String(reference.column),
      reference.bindingKind, reference.lookup, reference.targetNodeId ?? '',
    ].join('|')
    if (referenceIds.has(identity)) return
    referenceIds.add(identity)
    references.push(reference)
  }

  for (const binding of java.bindings) {
    if (binding.match === 'exact') {
      const target = keyIds.get(binding.lookup) ?? null
      addReference({
        sourceNodeId: binding.sourceNodeId,
        targetNodeId: target,
        bindingKind: binding.bindingKind,
        match: 'exact',
        lookup: binding.lookup,
        filePath: binding.filePath,
        line: binding.line,
        column: binding.column,
      })
      continue
    }
    const lookupSegments = binding.lookup.split('.')
    const matched = prefixIndex.get(canonicalSegments(lookupSegments))
    if (matched === undefined || matched.length === 0) {
      addReference({
        sourceNodeId: binding.sourceNodeId,
        targetNodeId: null,
        bindingKind: binding.bindingKind,
        match: 'prefix',
        lookup: binding.lookup,
        filePath: binding.filePath,
        line: binding.line,
        column: binding.column,
      })
      continue
    }
    for (const target of matched) {
      addReference({
        sourceNodeId: binding.sourceNodeId,
        targetNodeId: target,
        bindingKind: binding.bindingKind,
        match: 'prefix',
        lookup: binding.lookup,
        filePath: binding.filePath,
        line: binding.line,
        column: binding.column,
      })
    }
  }

  references.sort((a, b) => compareText(a.filePath, b.filePath) || a.line - b.line
    || a.column - b.column || compareText(a.bindingKind, b.bindingKind)
    || compareText(a.lookup, b.lookup) || compareText(a.sourceNodeId, b.sourceNodeId)
    || compareOptional(a.targetNodeId ?? undefined, b.targetNodeId ?? undefined))

  const gapIds = new Set<string>()
  const gaps: SpringConfigGapFact[] = []
  for (const gap of [...discovery.gaps, ...java.gaps]) {
    const identity = [gap.kind, gap.filePath ?? '', String(gap.line ?? ''), String(gap.column ?? '')].join('|')
    if (gapIds.has(identity)) continue
    gapIds.add(identity)
    gaps.push(gap)
  }
  gaps.sort((a, b) => compareOptional(a.filePath, b.filePath) || compareOptional(a.line, b.line)
    || compareOptional(a.column, b.column) || compareText(a.kind, b.kind) || compareText(a.detail, b.detail))

  const edges: GraphEdge[] = []
  for (const reference of references) {
    if (reference.targetNodeId === null) continue
    edges.push({
      source: reference.sourceNodeId,
      target: reference.targetNodeId,
      kind: 'references',
      line: reference.line,
      col: reference.column,
      provenance: 'spring-config',
      metadata: {
        bindingKind: reference.bindingKind,
        match: reference.match,
        lookup: reference.lookup,
      },
    })
  }

  return { nodes, edges, facts: { sources, definitions, references, gaps } }
}
