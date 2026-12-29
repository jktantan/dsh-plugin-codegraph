/**
 * Read-only Spring configuration report over the four config side tables. It never reads source
 * files or writes to the graph: rows are validated, filtered, sorted and independently bounded here.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/config
 */

import type { DatabaseSync } from 'node:sqlite'
import { CodegraphError } from '@jktantan/dsh-plugin-codegraph-service'
import type {
  CodegraphConfigBinding,
  CodegraphConfigDefinition,
  CodegraphConfigGap,
  CodegraphConfigGapKind,
  CodegraphConfigKey,
  CodegraphConfigRequest,
  CodegraphConfigResult,
  CodegraphConfigSource,
  CodegraphConfigSourceOrigin,
  CodegraphNode,
  CodegraphUnmatchedConfigReference,
} from '@jktantan/dsh-plugin-codegraph-service'
import { toNode } from './rows.ts'
import type { NodeRow } from './rows.ts'
import { NODE_COLUMNS } from './sql.ts'
import { withWorkspaceScope } from './workspace.ts'
import type { WorkspaceContext } from './workspace.ts'

type RawRow = Record<string, unknown>

const CONFIG_TABLES = ['config_sources', 'config_definitions', 'config_references', 'config_gaps'] as const
const CONFIG_COLUMNS: Record<(typeof CONFIG_TABLES)[number], readonly string[]> = {
  config_sources: ['path', 'origins_json', 'status'],
  config_definitions: ['id', 'key', 'file_path', 'line', 'column', 'document', 'file_profile', 'on_profile_json'],
  config_references: ['id', 'source_node_id', 'target_node_id', 'binding_kind', 'match_kind', 'lookup', 'file_path', 'line', 'column'],
  config_gaps: ['id', 'kind', 'file_path', 'line', 'column', 'detail'],
}
const SOURCE_KINDS = new Set(['start', 'import', 'location', 'additional-location'])
const SOURCE_STATUSES = new Set(['indexed', 'partial', 'failed'])
const BINDING_KINDS = new Set(['value', 'configuration-properties'])
const MATCH_KINDS = new Set(['exact', 'prefix'])
const GAP_KINDS = new Set<CodegraphConfigGapKind>([
  'config_start_file_skipped',
  'config_import_unsupported',
  'config_import_outside_workspace',
  'config_import_missing',
  'config_import_excluded',
  'config_limit_exceeded',
  'yaml_parse_error',
  'yaml_unsupported_construct',
  'config_binding_unsupported',
  'config_placeholder_unsupported',
])

/** Locale-independent string order used by every list in the report. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareOptionalText(a: string | undefined, b: string | undefined): number {
  if (a === undefined) return b === undefined ? 0 : 1
  if (b === undefined) return -1
  return compareText(a, b)
}

function compareOptionalNumber(a: number | undefined, b: number | undefined): number {
  if (a === undefined) return b === undefined ? 0 : 1
  if (b === undefined) return -1
  return a - b
}

function malformed(message: string): never {
  throw new CodegraphError(`The Spring configuration tables are malformed: ${message}`, 'CODEGRAPH_MALFORMED_INDEX')
}

function invalid(message: string): never {
  throw new CodegraphError(`Codegraph config request: ${message}`, 'CODEGRAPH_INVALID_REQUEST')
}

function requiredText(row: RawRow, column: string, what: string): string {
  const value = row[column]
  if (typeof value !== 'string') malformed(`${what} has a non-text "${column}"`)
  return value
}

function optionalText(row: RawRow, column: string, what: string): string | undefined {
  const value = row[column]
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') malformed(`${what} has a non-text "${column}"`)
  return value
}

function requiredInteger(row: RawRow, column: string, what: string): number {
  const value = row[column]
  if (typeof value !== 'number' || !Number.isInteger(value)) malformed(`${what} has a non-integer "${column}"`)
  return value
}

function optionalInteger(row: RawRow, column: string, what: string): number | undefined {
  const value = row[column]
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) malformed(`${what} has a non-integer "${column}"`)
  return value
}

/** Normalize and validate a request path as a workspace-relative POSIX file or directory prefix. */
function normalizePath(path: string): string {
  if (typeof path !== 'string') invalid('path must be a string')
  if (path === '') invalid('path must not be empty')
  if (path.includes('\0')) invalid('path must not contain NUL')
  if (path.includes('\\')) invalid('path must use forward slashes')
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) invalid('path must be relative')
  let normalized = path
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  normalized = normalized.replace(/\/+$/, '')
  if (normalized === '' || normalized === '.') invalid('path must name a file or directory')
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    invalid('path must not contain empty, current or parent segments')
  }
  return normalized
}

function unavailableResult(filters: { key?: string; path?: string }): CodegraphConfigResult {
  return {
    kind: 'config',
    available: false,
    reason: 'config-not-indexed',
    ...filters,
    sources: [],
    totalSources: 0,
    sourcesTruncated: false,
    keys: [],
    totalKeys: 0,
    truncated: false,
    unmatchedReferences: [],
    totalUnmatchedReferences: 0,
    unmatchedReferencesTruncated: false,
    gaps: [],
    totalGaps: 0,
    gapsTruncated: false,
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { c?: unknown } | undefined
  return typeof row?.c === 'number' && row.c > 0
}

function requireColumns(db: DatabaseSync, table: string, required: readonly string[]): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as RawRow[]
  const present = new Set(rows.map(row => row['name']).filter((name): name is string => typeof name === 'string'))
  const missing = required.filter(column => !present.has(column))
  if (missing.length > 0) malformed(`table ${table} is missing columns ${missing.join(', ')}`)
}

function parseOrigins(raw: string, what: string): CodegraphConfigSourceOrigin[] {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { malformed(`${what} has unparseable origins_json`) }
  if (!Array.isArray(parsed)) malformed(`${what} has a non-array origins_json`)
  return parsed.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) malformed(`${what} has a malformed origin`)
    const record = entry as RawRow
    const kind = record['kind']
    if (typeof kind !== 'string' || !SOURCE_KINDS.has(kind)) malformed(`${what} has an invalid origin kind`)
    const declared = record['declaredBy']
    if (declared === undefined) return { kind: kind as CodegraphConfigSourceOrigin['kind'] }
    if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) malformed(`${what} has a malformed declaredBy`)
    const location = declared as RawRow
    const filePath = location['filePath']
    const line = location['line']
    const column = location['column']
    if (typeof filePath !== 'string' || typeof line !== 'number' || !Number.isInteger(line)
      || typeof column !== 'number' || !Number.isInteger(column)) {
      malformed(`${what} origin ${index} has an invalid declaredBy location`)
    }
    return { kind: kind as CodegraphConfigSourceOrigin['kind'], declaredBy: { filePath, line, column } }
  })
}

function parseProfileList(raw: string, what: string): string[] {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { malformed(`${what} has unparseable on_profile_json`) }
  if (!Array.isArray(parsed) || parsed.some(entry => typeof entry !== 'string')) {
    malformed(`${what} has a non-string-array on_profile_json`)
  }
  return parsed as string[]
}

/** Read and validate all four side tables, then filter, sort and bound the report. */
export function queryConfig(db: DatabaseSync, request: CodegraphConfigRequest, workspace?: WorkspaceContext): CodegraphConfigResult {
  const limit = request.limit
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) invalid('limit must be a positive integer')
  if (request.key !== undefined && typeof request.key !== 'string') invalid('key must be a string')
  const path = request.path === undefined ? undefined : normalizePath(request.path)
  const filters: { key?: string; path?: string } = {
    ...request.key === undefined ? {} : { key: request.key },
    ...path === undefined ? {} : { path },
  }
  if (workspace !== undefined) return queryWorkspaceConfig(db, request, limit, path, filters, workspace)
  try {
    if (!CONFIG_TABLES.every(table => hasTable(db, table))) return unavailableResult(filters)
    for (const table of CONFIG_TABLES) requireColumns(db, table, CONFIG_COLUMNS[table])
    return readConfig(db, request, limit, path, filters)
  } catch (error) {
    if (error instanceof CodegraphError) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new CodegraphError(`The Spring configuration tables are malformed: ${message}`, 'CODEGRAPH_MALFORMED_INDEX')
  }
}

/** Validate the v5 side tables before reading them; a missing table or root column is malformed, never unavailable. */
function queryWorkspaceConfig(
  db: DatabaseSync,
  request: CodegraphConfigRequest,
  limit: number,
  path: string | undefined,
  filters: { key?: string; path?: string },
  workspace: WorkspaceContext,
): CodegraphConfigResult {
  try {
    const missing = CONFIG_TABLES.filter(table => !hasTable(db, table))
    if (missing.length > 0) {
      if (workspace.legacy) {
        workspace.resolve(request.root)
        if (path !== undefined) workspace.requireRoot(undefined, 'path')
        return withWorkspaceScope(workspace, unavailableResult(filters))
      }
      malformed(`workspace graph is missing tables ${missing.join(', ')}`)
    }
    for (const table of CONFIG_TABLES) requireColumns(db, table, [...CONFIG_COLUMNS[table], 'root_id'])
    return readWorkspaceConfig(db, request, limit, path, filters, workspace)
  } catch (error) {
    if (error instanceof CodegraphError) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new CodegraphError(`The Spring configuration tables are malformed: ${message}`, 'CODEGRAPH_MALFORMED_INDEX')
  }
}

function readWorkspaceConfig(
  db: DatabaseSync,
  request: CodegraphConfigRequest,
  limit: number,
  path: string | undefined,
  filters: { key?: string; path?: string },
  workspace: WorkspaceContext,
): CodegraphConfigResult {
  const selectedRootId = workspace.resolve(request.root)
  if (path !== undefined && selectedRootId === undefined) workspace.requireRoot(undefined, 'path')
  const rootOf = (row: RawRow, what: string, column = 'root_id'): string => {
    const rootId = requiredText(row, column, what)
    if (!workspace.byId.has(rootId)) malformed(`${what} belongs to unknown root "${rootId}"`)
    return rootId
  }
  const stampOf = (rootId: string): { rootId: string; rootLabel: string } => {
    const stamp = workspace.stamp(rootId)
    if (stamp === undefined) malformed(`missing graph root "${rootId}"`)
    return stamp
  }
  const positions = new Map(workspace.roots.map((root, index) => [root.rootId, index] as const))
  const compareRoot = (a: string | undefined, b: string | undefined): number =>
    (positions.get(a ?? '') ?? workspace.roots.length) - (positions.get(b ?? '') ?? workspace.roots.length)
  const selected = (rootId: string): boolean => selectedRootId === undefined || selectedRootId === rootId
  const inScope = (filePath: string): boolean => path === undefined || filePath === path || filePath.startsWith(`${path}/`)

  const allGaps: CodegraphConfigGap[] = (db.prepare('SELECT id, root_id, kind, file_path, line, column, detail FROM config_gaps ORDER BY id').all() as RawRow[]).map(row => {
    const id = requiredInteger(row, 'id', 'a configuration gap')
    const what = `configuration gap ${id}`
    const rootId = rootOf(row, what)
    const kind = requiredText(row, 'kind', what)
    if (!GAP_KINDS.has(kind as CodegraphConfigGapKind)) malformed(`${what} has an unknown kind "${kind}"`)
    const filePath = optionalText(row, 'file_path', what)
    const line = optionalInteger(row, 'line', what)
    const column = optionalInteger(row, 'column', what)
    return {
      ...stampOf(rootId),
      kind: kind as CodegraphConfigGapKind,
      ...filePath === undefined ? {} : { filePath },
      ...line === undefined ? {} : { line },
      ...column === undefined ? {} : { column },
      detail: requiredText(row, 'detail', what),
    }
  })

  const sources: CodegraphConfigSource[] = (db.prepare('SELECT root_id, path, origins_json, status FROM config_sources').all() as RawRow[]).map(row => {
    const rootId = rootOf(row, 'a configuration source')
    const sourcePath = requiredText(row, 'path', 'a configuration source')
    const named = `configuration source "${sourcePath}"`
    const status = requiredText(row, 'status', named)
    if (!SOURCE_STATUSES.has(status)) malformed(`${named} has an invalid status`)
    return {
      ...stampOf(rootId),
      path: sourcePath,
      origins: parseOrigins(requiredText(row, 'origins_json', named), named),
      status: status as CodegraphConfigSource['status'],
    }
  })

  const definitionRows = db.prepare('SELECT id, root_id, key, file_path, line, column, document, file_profile, on_profile_json FROM config_definitions ORDER BY id').all() as RawRow[]
  const definitions = new Map<string, { definition: CodegraphConfigDefinition; key: string; rootId: string }[]>()
  for (const row of definitionRows) {
    const id = requiredInteger(row, 'id', 'a configuration definition')
    const what = `configuration definition ${id}`
    const rootId = rootOf(row, what)
    const key = requiredText(row, 'key', what)
    const filePath = requiredText(row, 'file_path', what)
    const line = requiredInteger(row, 'line', what)
    const column = requiredInteger(row, 'column', what)
    const document = requiredInteger(row, 'document', what)
    const fileProfile = optionalText(row, 'file_profile', what)
    const onProfileRaw = optionalText(row, 'on_profile_json', what)
    const onProfile = onProfileRaw === undefined ? undefined : parseProfileList(onProfileRaw, what)
    const definition: CodegraphConfigDefinition = {
      ...stampOf(rootId),
      filePath, line, column, document,
      ...fileProfile === undefined ? {} : { fileProfile },
      ...onProfile === undefined ? {} : { onProfile },
    }
    const identity = `${rootId}\0${key}`
    const list = definitions.get(identity)
    if (list === undefined) definitions.set(identity, [{ definition, key, rootId }])
    else list.push({ definition, key, rootId })
  }

  const keyNodes = new Map<string, CodegraphNode>()
  const keyNodesById = new Map<string, CodegraphNode>()
  const keyNodeRows = db.prepare(`SELECT ${NODE_COLUMNS}, n.root_id AS __root_id FROM nodes n WHERE n.kind = 'config_key'`).all() as (NodeRow & RawRow)[]
  for (const row of keyNodeRows) {
    const rootId = rootOf(row, 'a configuration key node', '__root_id')
    const node = toNode(row, stampOf(rootId))
    const identity = `${rootId}\0${node.name}`
    if (keyNodes.has(identity)) malformed(`the graph has duplicate config_key nodes named "${node.name}" in root "${rootId}"`)
    keyNodes.set(identity, node)
    keyNodesById.set(node.id, node)
  }
  const nodeCache = new Map<string, CodegraphNode | undefined>()
  const nodeById = (id: string): CodegraphNode | undefined => {
    if (!nodeCache.has(id)) {
      const row = db.prepare(`SELECT ${NODE_COLUMNS}, n.root_id AS __root_id FROM nodes n WHERE n.id = ?`).get(id) as (NodeRow & RawRow) | undefined
      if (row === undefined) {
        nodeCache.set(id, undefined)
      } else {
        const rawRoot = row['__root_id']
        const stamp = typeof rawRoot === 'string' ? stampOf(rootOf(row, `graph node "${id}"`, '__root_id')) : undefined
        nodeCache.set(id, toNode(row, stamp))
      }
    }
    return nodeCache.get(id)
  }

  const entries = new Map<string, { rootId: string; key: string; node: CodegraphNode; definitions: CodegraphConfigDefinition[]; bindings: (CodegraphConfigBinding & { line: number; column: number })[] }>()
  for (const [identity, list] of definitions) {
    const rootId = list[0]!.rootId
    const key = list[0]!.key
    const node = keyNodes.get(identity)
    if (node === undefined) malformed(`configuration key "${key}" has no graph node in root "${rootId}"`)
    list.sort((a, b) => compareText(a.definition.filePath, b.definition.filePath)
      || a.definition.line - b.definition.line || a.definition.column - b.definition.column
      || a.definition.document - b.definition.document)
    entries.set(identity, { rootId, key, node, definitions: list.map(entry => entry.definition), bindings: [] })
  }

  const unmatchedReferences: (CodegraphUnmatchedConfigReference & { line: number; column: number })[] = []
  const referenceRows = db.prepare('SELECT id, root_id, source_node_id, target_node_id, binding_kind, match_kind, lookup, file_path, line, column FROM config_references ORDER BY id').all() as RawRow[]
  for (const row of referenceRows) {
    const id = requiredInteger(row, 'id', 'a configuration reference')
    const what = `configuration reference ${id}`
    const rootId = rootOf(row, what)
    const sourceId = requiredText(row, 'source_node_id', what)
    const targetId = optionalText(row, 'target_node_id', what)
    const bindingKind = requiredText(row, 'binding_kind', what)
    if (!BINDING_KINDS.has(bindingKind)) malformed(`${what} has an invalid binding_kind`)
    const match = requiredText(row, 'match_kind', what)
    if (!MATCH_KINDS.has(match)) malformed(`${what} has an invalid match_kind`)
    const lookup = requiredText(row, 'lookup', what)
    const filePath = requiredText(row, 'file_path', what)
    const line = requiredInteger(row, 'line', what)
    const column = requiredInteger(row, 'column', what)
    const source = nodeById(sourceId)
    if (source === undefined) malformed(`${what} references missing source node "${sourceId}"`)
    if (source.rootId !== rootId) malformed(`${what} references source node "${sourceId}" from another root`)
    const common = {
      ...stampOf(rootId),
      source,
      filePath,
      line,
      column,
      bindingKind: bindingKind as CodegraphConfigBinding['bindingKind'],
    }
    if (targetId === undefined) {
      unmatchedReferences.push({ ...common, lookup })
      continue
    }
    const target = keyNodesById.get(targetId)
    if (target === undefined) malformed(`${what} references missing configuration key node "${targetId}"`)
    if (target.rootId !== rootId) malformed(`${what} targets configuration key node "${targetId}" from another root`)
    const entry = entries.get(`${rootId}\0${target.name}`)
    if (entry === undefined) malformed(`${what} targets configuration key "${target.name}" with no definition`)
    entry.bindings.push({ ...common, match: match as CodegraphConfigBinding['match'], lookup })
  }
  for (const entry of entries.values()) {
    entry.bindings.sort((a, b) => compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column
      || compareText(a.bindingKind, b.bindingKind) || compareText(a.lookup, b.lookup) || compareText(a.source.id, b.source.id))
  }

  let keys: CodegraphConfigKey[] = [...entries.values()]
    .filter(entry => selected(entry.rootId))
    .map(entry => ({
      ...stampOf(entry.rootId),
      key: entry.key,
      node: entry.node,
      definitions: entry.definitions,
      bindings: entry.bindings.map(binding => ({
        ...stampOf(entry.rootId),
        source: binding.source,
        filePath: binding.filePath,
        line: binding.line,
        column: binding.column,
        bindingKind: binding.bindingKind,
        match: binding.match,
        lookup: binding.lookup,
      })),
    }))
    .sort((a, b) => compareRoot(a.rootId, b.rootId) || compareText(a.key, b.key))
  if (request.key !== undefined) {
    const key = request.key
    keys = keys.filter(entry => entry.key === key || entry.key.startsWith(key + '.') || entry.key.startsWith(key + '['))
  }
  if (path !== undefined) {
    keys = keys.filter(entry => entry.definitions.some(definition => inScope(definition.filePath))
      || entry.bindings.some(binding => inScope(binding.filePath)))
  }

  const filteredSources = sources.filter(source => selected(source.rootId!) && (path === undefined || inScope(source.path)))
    .sort((a, b) => compareRoot(a.rootId, b.rootId) || compareText(a.path, b.path))
  const filteredUnmatched: CodegraphUnmatchedConfigReference[] = unmatchedReferences
    .filter(entry => selected(entry.rootId!) && (path === undefined || inScope(entry.filePath)))
    .sort((a, b) => compareRoot(a.rootId, b.rootId) || compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column
      || compareText(a.bindingKind, b.bindingKind) || compareText(a.lookup, b.lookup) || compareText(a.source.id, b.source.id))
    .map(entry => ({
      ...stampOf(entry.rootId!),
      source: entry.source,
      filePath: entry.filePath,
      line: entry.line,
      column: entry.column,
      bindingKind: entry.bindingKind,
      lookup: entry.lookup,
    }))
  const rootGaps = allGaps.filter(gap => selected(gap.rootId!))
  const filteredGaps = (path === undefined ? rootGaps : rootGaps.filter(gap => gap.filePath !== undefined && inScope(gap.filePath)))
    .sort((a, b) => compareRoot(a.rootId, b.rootId) || compareOptionalText(a.filePath, b.filePath)
      || compareOptionalNumber(a.line, b.line) || compareOptionalNumber(a.column, b.column)
      || compareText(a.kind, b.kind) || compareText(a.detail, b.detail))

  const selectedKeys = keys.slice(0, limit)
  const selectedSources = filteredSources.slice(0, limit)
  const selectedUnmatched = filteredUnmatched.slice(0, limit)
  const selectedGaps = filteredGaps.slice(0, limit)
  return withWorkspaceScope(workspace, {
    kind: 'config',
    available: true,
    coverage: rootGaps.length > 0 ? 'partial' : 'complete',
    ...filters,
    sources: selectedSources,
    totalSources: filteredSources.length,
    sourcesTruncated: filteredSources.length > selectedSources.length,
    keys: selectedKeys,
    totalKeys: keys.length,
    truncated: keys.length > selectedKeys.length,
    unmatchedReferences: selectedUnmatched,
    totalUnmatchedReferences: filteredUnmatched.length,
    unmatchedReferencesTruncated: filteredUnmatched.length > selectedUnmatched.length,
    gaps: selectedGaps,
    totalGaps: filteredGaps.length,
    gapsTruncated: filteredGaps.length > selectedGaps.length,
  })
}

function readConfig(
  db: DatabaseSync,
  request: CodegraphConfigRequest,
  limit: number,
  path: string | undefined,
  filters: { key?: string; path?: string },
): CodegraphConfigResult {
  const inScope = (filePath: string): boolean => path === undefined || filePath === path || filePath.startsWith(`${path}/`)

  const allGaps: CodegraphConfigGap[] = (db.prepare('SELECT id, kind, file_path, line, column, detail FROM config_gaps ORDER BY id').all() as RawRow[]).map(row => {
    const id = requiredInteger(row, 'id', 'a configuration gap')
    const what = `configuration gap ${id}`
    const kind = requiredText(row, 'kind', what)
    if (!GAP_KINDS.has(kind as CodegraphConfigGapKind)) malformed(`${what} has an unknown kind "${kind}"`)
    const filePath = optionalText(row, 'file_path', what)
    const line = optionalInteger(row, 'line', what)
    const column = optionalInteger(row, 'column', what)
    return {
      kind: kind as CodegraphConfigGapKind,
      ...filePath === undefined ? {} : { filePath },
      ...line === undefined ? {} : { line },
      ...column === undefined ? {} : { column },
      detail: requiredText(row, 'detail', what),
    }
  })

  const sources: CodegraphConfigSource[] = (db.prepare('SELECT path, origins_json, status FROM config_sources').all() as RawRow[]).map(row => {
    const what = 'a configuration source'
    const sourcePath = requiredText(row, 'path', what)
    const named = `configuration source "${sourcePath}"`
    const status = requiredText(row, 'status', named)
    if (!SOURCE_STATUSES.has(status)) malformed(`${named} has an invalid status`)
    return {
      path: sourcePath,
      origins: parseOrigins(requiredText(row, 'origins_json', named), named),
      status: status as CodegraphConfigSource['status'],
    }
  }).sort((a, b) => compareText(a.path, b.path))

  const definitionRows = db.prepare('SELECT id, key, file_path, line, column, document, file_profile, on_profile_json FROM config_definitions ORDER BY id').all() as RawRow[]
  const definitions = new Map<string, { definition: CodegraphConfigDefinition; key: string }[]>()
  for (const row of definitionRows) {
    const id = requiredInteger(row, 'id', 'a configuration definition')
    const what = `configuration definition ${id}`
    const key = requiredText(row, 'key', what)
    const filePath = requiredText(row, 'file_path', what)
    const line = requiredInteger(row, 'line', what)
    const column = requiredInteger(row, 'column', what)
    const document = requiredInteger(row, 'document', what)
    const fileProfile = optionalText(row, 'file_profile', what)
    const onProfileRaw = optionalText(row, 'on_profile_json', what)
    const onProfile = onProfileRaw === undefined ? undefined : parseProfileList(onProfileRaw, what)
    const definition: CodegraphConfigDefinition = {
      filePath, line, column, document,
      ...fileProfile === undefined ? {} : { fileProfile },
      ...onProfile === undefined ? {} : { onProfile },
    }
    const list = definitions.get(key)
    if (list === undefined) definitions.set(key, [{ definition, key }])
    else list.push({ definition, key })
  }

  const keyNodes = new Map<string, CodegraphNode>()
  const keyNodesById = new Map<string, CodegraphNode>()
  const keyNodeRows = db.prepare(`SELECT ${NODE_COLUMNS} FROM nodes n WHERE n.kind = 'config_key'`).all() as NodeRow[]
  for (const row of keyNodeRows) {
    const node = toNode(row)
    if (keyNodes.has(node.name)) malformed(`the graph has duplicate config_key nodes named "${node.name}"`)
    keyNodes.set(node.name, node)
    keyNodesById.set(node.id, node)
  }
  const nodeCache = new Map<string, CodegraphNode | undefined>()
  const nodeById = (id: string): CodegraphNode | undefined => {
    if (!nodeCache.has(id)) {
      const row = db.prepare(`SELECT ${NODE_COLUMNS} FROM nodes n WHERE n.id = ?`).get(id) as NodeRow | undefined
      nodeCache.set(id, row === undefined ? undefined : toNode(row))
    }
    return nodeCache.get(id)
  }

  const entries = new Map<string, { node: CodegraphNode; definitions: CodegraphConfigDefinition[]; bindings: (CodegraphConfigBinding & { line: number; column: number })[] }>()
  for (const [key, list] of definitions) {
    const node = keyNodes.get(key)
    if (node === undefined) malformed(`configuration key "${key}" has no graph node`)
    list.sort((a, b) => compareText(a.definition.filePath, b.definition.filePath)
      || a.definition.line - b.definition.line || a.definition.column - b.definition.column
      || a.definition.document - b.definition.document)
    entries.set(key, { node, definitions: list.map(entry => entry.definition), bindings: [] })
  }

  const unmatchedReferences: (CodegraphUnmatchedConfigReference & { line: number; column: number })[] = []
  const referenceRows = db.prepare('SELECT id, source_node_id, target_node_id, binding_kind, match_kind, lookup, file_path, line, column FROM config_references ORDER BY id').all() as RawRow[]
  for (const row of referenceRows) {
    const id = requiredInteger(row, 'id', 'a configuration reference')
    const what = `configuration reference ${id}`
    const sourceId = requiredText(row, 'source_node_id', what)
    const targetId = optionalText(row, 'target_node_id', what)
    const bindingKind = requiredText(row, 'binding_kind', what)
    if (!BINDING_KINDS.has(bindingKind)) malformed(`${what} has an invalid binding_kind`)
    const match = requiredText(row, 'match_kind', what)
    if (!MATCH_KINDS.has(match)) malformed(`${what} has an invalid match_kind`)
    const lookup = requiredText(row, 'lookup', what)
    const filePath = requiredText(row, 'file_path', what)
    const line = requiredInteger(row, 'line', what)
    const column = requiredInteger(row, 'column', what)
    const source = nodeById(sourceId)
    if (source === undefined) malformed(`${what} references missing source node "${sourceId}"`)
    const common = {
      source,
      filePath,
      line,
      column,
      bindingKind: bindingKind as CodegraphConfigBinding['bindingKind'],
    }
    if (targetId === undefined) {
      unmatchedReferences.push({ ...common, lookup })
      continue
    }
    const target = keyNodesById.get(targetId)
    if (target === undefined) malformed(`${what} references missing configuration key node "${targetId}"`)
    const entry = entries.get(target.name)
    if (entry === undefined) malformed(`${what} targets configuration key "${target.name}" with no definition`)
    entry.bindings.push({ ...common, match: match as CodegraphConfigBinding['match'], lookup })
  }
  for (const entry of entries.values()) {
    entry.bindings.sort((a, b) => compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column
      || compareText(a.bindingKind, b.bindingKind) || compareText(a.lookup, b.lookup) || compareText(a.source.id, b.source.id))
  }

  let keys: CodegraphConfigKey[] = [...entries.entries()]
    .map(([key, entry]) => ({
      key,
      node: entry.node,
      definitions: entry.definitions,
      bindings: entry.bindings.map(binding => ({
        source: binding.source,
        filePath: binding.filePath,
        line: binding.line,
        column: binding.column,
        bindingKind: binding.bindingKind,
        match: binding.match,
        lookup: binding.lookup,
      })),
    }))
    .sort((a, b) => compareText(a.key, b.key))
  if (request.key !== undefined) {
    const key = request.key
    keys = keys.filter(entry => entry.key === key || entry.key.startsWith(key + '.') || entry.key.startsWith(key + '['))
  }
  if (path !== undefined) {
    keys = keys.filter(entry => entry.definitions.some(definition => inScope(definition.filePath))
      || entry.bindings.some(binding => inScope(binding.filePath)))
  }

  const filteredSources = path === undefined ? sources : sources.filter(source => inScope(source.path))
  unmatchedReferences.sort((a, b) => compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column
    || compareText(a.bindingKind, b.bindingKind) || compareText(a.lookup, b.lookup) || compareText(a.source.id, b.source.id))
  const filteredUnmatched: CodegraphUnmatchedConfigReference[] = (path === undefined
    ? unmatchedReferences
    : unmatchedReferences.filter(entry => inScope(entry.filePath))
  ).map(entry => ({
    source: entry.source,
    filePath: entry.filePath,
    line: entry.line,
    column: entry.column,
    bindingKind: entry.bindingKind,
    lookup: entry.lookup,
  }))
  const filteredGaps = (path === undefined ? allGaps : allGaps.filter(gap => gap.filePath !== undefined && inScope(gap.filePath)))
    .sort((a, b) => compareOptionalText(a.filePath, b.filePath) || compareOptionalNumber(a.line, b.line)
      || compareOptionalNumber(a.column, b.column) || compareText(a.kind, b.kind) || compareText(a.detail, b.detail))

  const selectedKeys = keys.slice(0, limit)
  const selectedSources = filteredSources.slice(0, limit)
  const selectedUnmatched = filteredUnmatched.slice(0, limit)
  const selectedGaps = filteredGaps.slice(0, limit)
  return {
    kind: 'config',
    available: true,
    coverage: allGaps.length > 0 ? 'partial' : 'complete',
    ...filters,
    sources: selectedSources,
    totalSources: filteredSources.length,
    sourcesTruncated: filteredSources.length > selectedSources.length,
    keys: selectedKeys,
    totalKeys: keys.length,
    truncated: keys.length > selectedKeys.length,
    unmatchedReferences: selectedUnmatched,
    totalUnmatchedReferences: filteredUnmatched.length,
    unmatchedReferencesTruncated: filteredUnmatched.length > selectedUnmatched.length,
    gaps: selectedGaps,
    totalGaps: filteredGaps.length,
    gapsTruncated: filteredGaps.length > selectedGaps.length,
  }
}
