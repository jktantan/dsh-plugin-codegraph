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
export function queryConfig(db: DatabaseSync, request: CodegraphConfigRequest, workspace: WorkspaceContext): CodegraphConfigResult {
  const limit = request.limit
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) invalid('limit must be a positive integer')
  if (request.key !== undefined && typeof request.key !== 'string') invalid('key must be a string')
  const path = request.path === undefined ? undefined : normalizePath(request.path)
  const filters: { key?: string; path?: string } = {
    ...request.key === undefined ? {} : { key: request.key },
    ...path === undefined ? {} : { path },
  }
  return queryWorkspaceConfig(db, request, limit, path, filters, workspace)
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

function readWorkspaceConfigValidated(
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
  const readNodeRow = (id: string, row: (NodeRow & RawRow) | undefined): CodegraphNode | undefined => {
    if (row === undefined) return undefined
    const rawRoot = row['__root_id']
    const stamp = typeof rawRoot === 'string' ? stampOf(rootOf(row, `graph node "${id}"`, '__root_id')) : undefined
    return toNode(row, stamp)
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
  // Batch the referenced source nodes instead of issuing one SELECT per reference. Validate in
  // first-reference order so the same malformed row reports the same error as the former N+1 path.
  const sourceIds: string[] = []
  const seenSourceIds = new Set<string>()
  for (const row of referenceRows) {
    const sourceId = row['source_node_id']
    if (typeof sourceId !== 'string' || seenSourceIds.has(sourceId)) continue
    seenSourceIds.add(sourceId)
    sourceIds.push(sourceId)
  }
  const rawSourceRows = new Map<string, NodeRow & RawRow>()
  for (let offset = 0; offset < sourceIds.length; offset += 400) {
    const chunk = sourceIds.slice(offset, offset + 400)
    const found = db.prepare(`SELECT ${NODE_COLUMNS}, n.root_id AS __root_id FROM nodes n WHERE n.id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as (NodeRow & RawRow)[]
    for (const raw of found) rawSourceRows.set(String(raw['id']), raw)
  }
  const sourceNodes = new Map<string, CodegraphNode | undefined>()
  for (const id of sourceIds) sourceNodes.set(id, readNodeRow(id, rawSourceRows.get(id)))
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
    const source = sourceNodes.get(sourceId)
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


/** True only when every row in all four side tables can be parsed by the validated reader. */
function configTablesValid(db: DatabaseSync, workspace: WorkspaceContext): boolean {
  const roots = workspace.roots.map(root => root.rootId)
  if (roots.length === 0) return false
  const marks = roots.map(() => '?').join(', ')
  const bad = (sql: string, params: readonly string[] = []): boolean => db.prepare(sql).get(...params) !== undefined
  const list = (values: Iterable<string>): string => [...values].map(value => `'${value.replaceAll("'", "''")}'`).join(', ')
  const integerOk = (column: string): string => `(typeof(${column}) IN ('integer', 'real') AND ${column} = CAST(${column} AS INTEGER))`
  if (bad(`SELECT 1 FROM config_gaps WHERE NOT (${integerOk('id')}) OR typeof(kind) <> 'text' OR kind NOT IN (${list(GAP_KINDS)})
    OR typeof(detail) <> 'text' OR typeof(root_id) <> 'text' OR root_id NOT IN (${marks})
    OR (file_path IS NOT NULL AND typeof(file_path) <> 'text')
    OR (line IS NOT NULL AND NOT ${integerOk('line')}) OR (column IS NOT NULL AND NOT ${integerOk('column')}) LIMIT 1`, roots)) return false
  if (bad(`SELECT 1 FROM config_sources WHERE typeof(root_id) <> 'text' OR root_id NOT IN (${marks}) OR typeof(path) <> 'text'
    OR typeof(status) <> 'text' OR status NOT IN (${list(SOURCE_STATUSES)}) OR typeof(origins_json) <> 'text'
    OR NOT json_valid(origins_json) OR json_type(origins_json) <> 'array'
    OR EXISTS (SELECT 1 FROM json_each(config_sources.origins_json) o WHERE
         json_type(o.value) <> 'object' OR json_type(o.value, '$.kind') <> 'text'
         OR json_extract(o.value, '$.kind') NOT IN (${list(SOURCE_KINDS)})
         OR (json_type(o.value, '$.declaredBy') IS NOT NULL AND (
           json_type(o.value, '$.declaredBy') <> 'object' OR json_type(o.value, '$.declaredBy.filePath') <> 'text'
           OR json_type(o.value, '$.declaredBy.line') <> 'integer' OR json_type(o.value, '$.declaredBy.column') <> 'integer')))
    LIMIT 1`, roots)) return false
  if (bad(`SELECT 1 FROM config_definitions WHERE NOT ${integerOk('id')} OR NOT ${integerOk('line')}
    OR NOT ${integerOk('column')} OR NOT ${integerOk('document')} OR typeof(root_id) <> 'text' OR root_id NOT IN (${marks})
    OR typeof(key) <> 'text' OR typeof(file_path) <> 'text' OR (file_profile IS NOT NULL AND typeof(file_profile) <> 'text')
    OR (on_profile_json IS NOT NULL AND (typeof(on_profile_json) <> 'text' OR NOT json_valid(on_profile_json)
      OR CASE WHEN json_type(on_profile_json) = 'array' THEN EXISTS (SELECT 1 FROM json_each(config_definitions.on_profile_json) j WHERE typeof(j.value) <> 'text') ELSE 1 END))
    LIMIT 1`, roots)) return false
  if (bad(`SELECT 1 FROM config_references r WHERE NOT ${integerOk('r.id')} OR NOT ${integerOk('r.line')} OR NOT ${integerOk('r.column')}
    OR typeof(r.root_id) <> 'text' OR r.root_id NOT IN (${marks}) OR typeof(r.source_node_id) <> 'text'
    OR (r.target_node_id IS NOT NULL AND typeof(r.target_node_id) <> 'text')
    OR typeof(r.binding_kind) <> 'text' OR r.binding_kind NOT IN (${list(BINDING_KINDS)})
    OR typeof(r.match_kind) <> 'text' OR r.match_kind NOT IN (${list(MATCH_KINDS)})
    OR typeof(r.lookup) <> 'text' OR typeof(r.file_path) <> 'text'
    OR NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = r.source_node_id AND n.root_id = r.root_id)
    OR (r.target_node_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM nodes t JOIN config_definitions d ON d.root_id = t.root_id AND d.key = t.name
          WHERE t.id = r.target_node_id AND t.kind = 'config_key' AND t.root_id = r.root_id))
    LIMIT 1`, roots)) return false
  if (bad(`SELECT 1 FROM config_definitions d WHERE NOT EXISTS (SELECT 1 FROM nodes n WHERE n.kind = 'config_key' AND n.root_id = d.root_id AND n.name = d.key) LIMIT 1`)) return false
  return true
}

/**
 * Read a validated report through SQL filters. Malformed or unusual rows take the row-by-row
 * validator above, which owns the exact diagnostics; steady-state reports never issue one query per
 * referenced node.
 */
function readWorkspaceConfig(
  db: DatabaseSync,
  request: CodegraphConfigRequest,
  limit: number,
  path: string | undefined,
  filters: { key?: string; path?: string },
  workspace: WorkspaceContext,
): CodegraphConfigResult {
  if (!configTablesValid(db, workspace)) return readWorkspaceConfigValidated(db, request, limit, path, filters, workspace)
  const selectedRootId = workspace.resolve(request.root)
  if (path !== undefined && selectedRootId === undefined) workspace.requireRoot(undefined, 'path')
  const requestKey = request.key
  const roots = workspace.roots
  const positions = new Map(roots.map((root, index) => [root.rootId, index] as const))
  const stampOf = (rootId: string): { rootId: string; rootLabel: string } => {
    const stamp = workspace.stamp(rootId)
    if (stamp === undefined) malformed(`missing graph root "${rootId}"`)
    return stamp
  }
  const rootOrder = (alias: string): { sql: string; params: string[] } => {
    const params: string[] = []
    for (const root of roots) params.push(root.rootId, String(positions.get(root.rootId)!))
    return { sql: `CASE ${alias}.root_id ${roots.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ${roots.length} END`, params }
  }
  const rootWhere = (alias: string): string => selectedRootId === undefined ? '' : ` AND ${alias}.root_id = ?`
  const rootWhereParams = (): string[] => selectedRootId === undefined ? [] : [selectedRootId]
  const pathWhere = (column: string): { sql: string; params: string[] } | undefined => path === undefined ? undefined : {
    sql: `(${column} = ? OR (${column} >= ? AND ${column} < ?))`,
    params: [path, path + '/', path + '0'],
  }
  // Validate every key node up front (there is at most one per declared configuration key) and keep
  // the maps reused by output assembly.
  const keyNodes = new Map<string, CodegraphNode>()
  const keyNodesById = new Map<string, CodegraphNode>()
  for (const row of db.prepare(`SELECT ${NODE_COLUMNS}, n.root_id AS __root_id FROM nodes n WHERE n.kind = 'config_key'`).all() as (NodeRow & RawRow)[]) {
    const rootId = requiredText(row, '__root_id', 'a configuration key node')
    if (!workspace.byId.has(rootId)) malformed(`a configuration key node belongs to unknown root "${rootId}"`)
    const stamp = stampOf(rootId)
    const node = toNode(row, stamp)
    const identity = `${rootId}\0${node.name}`
    if (keyNodes.has(identity)) malformed(`the graph has duplicate config_key nodes named "${node.name}" in root "${rootId}"`)
    keyNodes.set(identity, node)
    keyNodesById.set(node.id, node)
  }
  const keyNodeFor = (rootId: string, key: string): CodegraphNode => {
    const node = keyNodes.get(`${rootId}\0${key}`)
    if (node === undefined) malformed(`configuration key "${key}" has no graph node in root "${rootId}"`)
    return node
  }

  // Validate every referenced source node in reference order (batched), preserving validation of the
  // whole table even when the output only needs one root or path.
  const sourceIds: string[] = []
  const sourceSeen = new Set<string>()
  for (const row of db.prepare('SELECT source_node_id FROM config_references ORDER BY id').all() as RawRow[]) {
    const id = String(row['source_node_id'])
    if (!sourceSeen.has(id)) { sourceSeen.add(id); sourceIds.push(id) }
  }
  const rawSources = new Map<string, NodeRow & RawRow>()
  for (let offset = 0; offset < sourceIds.length; offset += 400) {
    const chunk = sourceIds.slice(offset, offset + 400)
    for (const row of db.prepare(`SELECT ${NODE_COLUMNS}, n.root_id AS __root_id FROM nodes n WHERE n.id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as (NodeRow & RawRow)[]) rawSources.set(String(row['id']), row)
  }
  const sourceNodes = new Map<string, CodegraphNode>()
  for (const id of sourceIds) {
    const row = rawSources.get(id)
    if (row === undefined) malformed(`configuration reference references missing source node "${id}"`)
    const rawRoot = row['__root_id']
    const stamp = typeof rawRoot === 'string' ? stampOf(rawRoot) : undefined
    sourceNodes.set(id, toNode(row, stamp))
  }

  const gapsWhere = `WHERE 1 = 1${rootWhere('g')}`
  const gapParams = [...rootWhereParams()]
  const gapPath = pathWhere('g.file_path')
  if (gapPath !== undefined) { gapParams.push(...gapPath.params) }
  const gapsExtra = gapPath === undefined ? '' : ` AND g.file_path IS NOT NULL AND ${gapPath.sql}`
  const coverage = Number((db.prepare(`SELECT count(*) AS c FROM config_gaps g WHERE 1 = 1${rootWhere('g')}`).get(...rootWhereParams()) as RawRow)['c']) > 0 ? 'partial' : 'complete'
  const totalGaps = Number((db.prepare(`SELECT count(*) AS c FROM config_gaps g ${gapsWhere}${gapsExtra}`).get(...gapParams) as RawRow)['c'])
  const gapOrder = rootOrder('g')
  const gapRows = db.prepare(`SELECT g.id, g.root_id, g.kind, g.file_path, g.line, g.column, g.detail FROM config_gaps g ${gapsWhere}${gapsExtra}
    ORDER BY ${gapOrder.sql}, (g.file_path IS NULL), g.file_path, (g.line IS NULL), g.line, (g.column IS NULL), g.column, g.kind, g.detail LIMIT ?`)
    .all(...gapParams, ...gapOrder.params, limit) as RawRow[]
  const gaps: CodegraphConfigGap[] = gapRows.map(row => {
    const rootId = String(row['root_id'])
    const filePath = row['file_path'] === null ? undefined : String(row['file_path'])
    const line = row['line'] === null ? undefined : Number(row['line'])
    const column = row['column'] === null ? undefined : Number(row['column'])
    return { ...stampOf(rootId), kind: row['kind'] as CodegraphConfigGapKind, ...filePath === undefined ? {} : { filePath }, ...line === undefined ? {} : { line }, ...column === undefined ? {} : { column }, detail: String(row['detail']) }
  })

  const sourceWhere = rootWhere('s')
  const sourceWhereParams = rootWhereParams()
  const sourcePath = pathWhere('s.path')
  const sourceExtra = sourcePath === undefined ? '' : ` AND ${sourcePath.sql}`
  const totalSources = Number((db.prepare(`SELECT count(*) AS c FROM config_sources s WHERE 1 = 1${sourceWhere}${sourceExtra}`).get(...sourceWhereParams, ...(sourcePath?.params ?? [])) as RawRow)['c'])
  const sourceOrder = rootOrder('s')
  const sourceRows = db.prepare(`SELECT s.root_id, s.path, s.origins_json, s.status FROM config_sources s WHERE 1 = 1${sourceWhere}${sourceExtra} ORDER BY ${sourceOrder.sql}, s.path LIMIT ?`)
    .all(...sourceWhereParams, ...(sourcePath?.params ?? []), ...sourceOrder.params, limit) as RawRow[]
  const sources: CodegraphConfigSource[] = sourceRows.map(row => {
    const rootId = String(row['root_id'])
    const sourcePathValue = String(row['path'])
    const named = `configuration source "${sourcePathValue}"`
    return { ...stampOf(rootId), path: sourcePathValue, origins: parseOrigins(String(row['origins_json']), named), status: row['status'] as CodegraphConfigSource['status'] }
  })

  // Candidate key identities are selected, ordered and bounded in SQL; full validation already ran.
  const keyWhere = ['1 = 1']
  const keyWhereParams: string[] = []
  if (selectedRootId !== undefined) { keyWhere.push('d.root_id = ?'); keyWhereParams.push(selectedRootId) }
  if (requestKey !== undefined) {
    keyWhere.push(`(d.key = ? OR (d.key >= ? AND d.key < ?) OR (d.key >= ? AND d.key < ?))`)
    keyWhereParams.push(requestKey, requestKey + '.', requestKey + '/', requestKey + '[', requestKey + '\\')
  }
  if (path !== undefined) {
    keyWhere.push(`(d.file_path = ? OR (d.file_path >= ? AND d.file_path < ?) OR EXISTS (
      SELECT 1 FROM config_references r JOIN nodes t ON t.id = r.target_node_id
       WHERE r.root_id = d.root_id AND t.root_id = d.root_id AND t.kind = 'config_key' AND t.name = d.key
         AND (r.file_path = ? OR (r.file_path >= ? AND r.file_path < ?))))`)
    keyWhereParams.push(path, path + '/', path + '0', path, path + '/', path + '0')
  }
  const candidateSql = `SELECT DISTINCT d.root_id AS root_id, d.key AS key FROM config_definitions d WHERE ${keyWhere.join(' AND ')}`
  const totalKeys = Number((db.prepare(`SELECT count(*) AS c FROM (${candidateSql})`).get(...keyWhereParams) as RawRow)['c'])
  const keyOrder = rootOrder('d')
  const candidateRows = db.prepare(`${candidateSql} ORDER BY ${keyOrder.sql}, d.key LIMIT ?`).all(...keyWhereParams, ...keyOrder.params, limit) as RawRow[]
  const entries = new Map<string, { rootId: string; key: string; node: CodegraphNode; definitions: CodegraphConfigDefinition[]; bindings: (CodegraphConfigBinding & { line: number; column: number })[] }>()
  for (const row of candidateRows) {
    const rootId = String(row['root_id'])
    const key = String(row['key'])
    entries.set(`${rootId}\0${key}`, { rootId, key, node: keyNodeFor(rootId, key), definitions: [], bindings: [] })
  }
  if (entries.size > 0) {
    const pairs: string[] = []
    const pairParams: string[] = []
    const selectedNodeIds: string[] = []
    for (const entry of entries.values()) {
      pairs.push('(d.root_id = ? AND d.key = ?)')
      pairParams.push(entry.rootId, entry.key)
      selectedNodeIds.push(entry.node.id)
    }
    // SQLite caps expression depth at 1000; one OR arm per selected key would exceed that on a
    // large report. Keep batched reads (no per-key lookup) but bound each OR expression.
    for (let offset = 0; offset < pairs.length; offset += 200) {
      const clause = pairs.slice(offset, offset + 200).join(' OR ')
      const params = pairParams.slice(offset * 2, (offset + 200) * 2)
      for (const row of db.prepare(`SELECT d.id, d.root_id, d.key, d.file_path, d.line, d.column, d.document, d.file_profile, d.on_profile_json FROM config_definitions d WHERE ${clause}`).all(...params) as RawRow[]) {
        const rootId = String(row['root_id'])
        const entry = entries.get(`${rootId}\0${String(row['key'])}`)!
        const onRaw = row['on_profile_json'] === null ? undefined : String(row['on_profile_json'])
        entry.definitions.push({
          ...stampOf(rootId), filePath: String(row['file_path']), line: Number(row['line']), column: Number(row['column']), document: Number(row['document']),
          ...row['file_profile'] === null ? {} : { fileProfile: String(row['file_profile']) },
          ...onRaw === undefined ? {} : { onProfile: JSON.parse(onRaw) as string[] },
        })
      }
    }
    for (const entry of entries.values()) {
      entry.definitions.sort((a, b) => compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column || a.document - b.document)
      entry.bindings = []
    }
    const bindingRows: RawRow[] = []
    for (let offset = 0; offset < selectedNodeIds.length; offset += 400) {
      const chunk = selectedNodeIds.slice(offset, offset + 400)
      bindingRows.push(...db.prepare(`SELECT id, root_id, source_node_id, target_node_id, binding_kind, match_kind, lookup, file_path, line, column FROM config_references WHERE target_node_id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as RawRow[])
    }
    for (const row of bindingRows) {
      const rootId = String(row['root_id'])
      const target = keyNodesById.get(String(row['target_node_id']))!
      const entry = entries.get(`${rootId}\0${target.name}`)!
      const source = sourceNodes.get(String(row['source_node_id']))!
      entry.bindings.push({ ...stampOf(rootId), source, filePath: String(row['file_path']), line: Number(row['line']), column: Number(row['column']), bindingKind: row['binding_kind'] as CodegraphConfigBinding['bindingKind'], match: row['match_kind'] as CodegraphConfigBinding['match'], lookup: String(row['lookup']) })
    }
    const bindingCompare = (a: CodegraphConfigBinding & { line: number; column: number }, b: CodegraphConfigBinding & { line: number; column: number }): number => compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column || compareText(a.bindingKind, b.bindingKind) || compareText(a.lookup, b.lookup) || compareText(a.source.id, b.source.id)
    for (const entry of entries.values()) {
      entry.bindings.sort(bindingCompare)
      for (const binding of entry.bindings) {
        if (binding.source.rootId !== entry.rootId) malformed(`configuration reference references source node "${binding.source.id}" from another root`)
      }
    }
  }
  const keys: CodegraphConfigKey[] = [...entries.values()].map(entry => ({ ...stampOf(entry.rootId), key: entry.key, node: entry.node, definitions: entry.definitions, bindings: entry.bindings }))

  const unmatchedWhere = ['r.target_node_id IS NULL']
  const unmatchedWhereParams: string[] = []
  if (selectedRootId !== undefined) { unmatchedWhere.push('r.root_id = ?'); unmatchedWhereParams.push(selectedRootId) }
  const unmatchedPath = pathWhere('r.file_path')
  if (unmatchedPath !== undefined) { unmatchedWhere.push(unmatchedPath.sql); unmatchedWhereParams.push(...unmatchedPath.params) }
  const totalUnmatched = Number((db.prepare(`SELECT count(*) AS c FROM config_references r WHERE ${unmatchedWhere.join(' AND ')}`).get(...unmatchedWhereParams) as RawRow)['c'])
  const unmatchedOrder = rootOrder('r')
  const unmatchedRows = db.prepare(`SELECT r.root_id, r.source_node_id, r.binding_kind, r.lookup, r.file_path, r.line, r.column FROM config_references r
    WHERE ${unmatchedWhere.join(' AND ')} ORDER BY ${unmatchedOrder.sql}, r.file_path, r.line, r.column, r.binding_kind, r.lookup, r.source_node_id LIMIT ?`).all(...unmatchedWhereParams, ...unmatchedOrder.params, limit) as RawRow[]
  const unmatchedReferences: CodegraphUnmatchedConfigReference[] = unmatchedRows.map(row => ({
    ...stampOf(String(row['root_id'])), source: sourceNodes.get(String(row['source_node_id']))!, filePath: String(row['file_path']), line: Number(row['line']), column: Number(row['column']),
    bindingKind: row['binding_kind'] as CodegraphConfigBinding['bindingKind'], lookup: String(row['lookup']),
  }))

  return withWorkspaceScope(workspace, {
    kind: 'config', available: true, coverage, ...filters,
    sources, totalSources, sourcesTruncated: totalSources > sources.length,
    keys, totalKeys, truncated: totalKeys > keys.length,
    unmatchedReferences, totalUnmatchedReferences: totalUnmatched, unmatchedReferencesTruncated: totalUnmatched > unmatchedReferences.length,
    gaps, totalGaps, gapsTruncated: totalGaps > gaps.length,
  })
}
