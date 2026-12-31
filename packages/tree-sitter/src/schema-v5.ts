/**
 * Schema-v5 workspace graph writer (SPEC-2). This format is owned by this plugin and exists only
 * below the DSH store directory; schema v4 and `writeGraph` are untouched. An existing compatible
 * graph is updated in place inside one transaction (unchanged nodes/files/tails are skipped);
 * first builds and ineligible or busy graphs fall back to a validated temp database plus atomic
 * rename. Both paths publish exactly one complete graph, never a partial one.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/schema-v5
 */
import { mkdir, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { rootGate, type CodegraphFileIssue, type IndexEngineUsage } from '@jktantan/dsh-plugin-codegraph-service'
import type { GraphEdge, GraphNode, UnresolvedRef } from './resolve.ts'
import type { MyBatisGap } from './mybatis.ts'
import type { SpringConfigDefinitionFact, SpringConfigGapFact, SpringConfigSourceFact } from './spring-config-model.ts'
import type { SpringConfigReferenceFact } from './spring-config.ts'
import { removeGraphFiles, renameWithRetry, withGraphLock } from './graph-io.ts'

export const WORKSPACE_SCHEMA_VERSION = 5
export const WORKSPACE_FORMAT = 'codegraph-workspace-v1'

export interface WorkspaceRootRecord {
  readonly rootId: string
  readonly path: string
  readonly label: string
  readonly position: number
  readonly available: boolean
  readonly unavailableReason?: 'missing' | 'unreadable'
}

export interface WorkspaceFileRow {
  readonly rootId: string
  readonly path: string
  readonly contentHash: string
  readonly language: string
  readonly size: number
  readonly modifiedAt: number
}

export interface WorkspaceNodeRow extends GraphNode { readonly rootId: string | null }
export interface WorkspaceUnresolvedRow extends UnresolvedRef { readonly rootId: string }
export interface WorkspaceFileIssueRow extends CodegraphFileIssue { readonly rootId: string }
export interface WorkspaceDataGapRow extends MyBatisGap { readonly rootId: string | null }
export interface WorkspaceTestFileRow { readonly rootId: string; readonly path: string }
export interface WorkspaceMinifiedFile { readonly rootId: string; readonly path: string }

export interface WorkspaceSpringConfigSourceRow extends SpringConfigSourceFact { readonly rootId: string }
export interface WorkspaceSpringConfigDefinitionRow extends SpringConfigDefinitionFact { readonly rootId: string }
export interface WorkspaceSpringConfigReferenceRow extends SpringConfigReferenceFact { readonly rootId: string }
export interface WorkspaceSpringConfigGapRow extends SpringConfigGapFact { readonly rootId: string }
export interface WorkspaceSpringConfigFacts {
  readonly sources: readonly WorkspaceSpringConfigSourceRow[]
  readonly definitions: readonly WorkspaceSpringConfigDefinitionRow[]
  readonly references: readonly WorkspaceSpringConfigReferenceRow[]
  readonly gaps: readonly WorkspaceSpringConfigGapRow[]
}

export interface WorkspaceWriteInput {
  readonly graphId: string
  readonly roots: readonly WorkspaceRootRecord[]
  readonly files: readonly WorkspaceFileRow[]
  readonly nodes: readonly WorkspaceNodeRow[]
  readonly edges: readonly GraphEdge[]
  readonly unresolved: readonly WorkspaceUnresolvedRow[]
  readonly testFiles?: readonly WorkspaceTestFileRow[]
  readonly testNodes?: readonly string[]
  readonly issues?: readonly WorkspaceFileIssueRow[]
  readonly dataGaps?: readonly WorkspaceDataGapRow[]
  readonly filesMinified?: readonly WorkspaceMinifiedFile[]
  readonly indexedAt: number
  readonly engine?: IndexEngineUsage
  readonly springConfig?: WorkspaceSpringConfigFacts
}

const REQUIRED_TABLES = [
  'schema_versions', 'workspace_meta', 'graph_roots', 'nodes', 'edges', 'files', 'nodes_fts', 'nodes_trigram',
  'unresolved_refs', 'test_nodes', 'test_files', 'file_issues', 'data_gaps', 'sg_graph_stats', 'sg_root_stats',
  'config_sources', 'config_definitions', 'config_references', 'config_gaps',
] as const
const REQUIRED_TRIGGERS = ['nodes_ai', 'nodes_au', 'nodes_ad', 'nodes_trigram_ai', 'nodes_trigram_au', 'nodes_trigram_ad'] as const
const REQUIRED_INDEXES = [
  'idx_nodes_qualified_name', 'idx_nodes_name', 'idx_nodes_name_nocase', 'idx_nodes_file_line',
  'idx_edges_source_kind', 'idx_edges_target_kind', 'idx_unresolved_order', 'idx_unresolved_scope_order',
  'idx_nodes_root_file_line', 'idx_config_definitions_key', 'idx_config_references_target',
  'idx_config_references_source', 'idx_config_gaps_root',
] as const

const V5_SCHEMA = `
CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT);
CREATE TABLE workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE graph_roots (
  root_id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, label TEXT NOT NULL UNIQUE, position INTEGER NOT NULL,
  available INTEGER NOT NULL, unavailable_reason TEXT NULL, file_count INTEGER NOT NULL DEFAULT 0,
  symbol_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE nodes (
  id TEXT PRIMARY KEY, root_id TEXT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL,
  file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  start_column INTEGER NOT NULL, end_column INTEGER NOT NULL, docstring TEXT, signature TEXT,
  visibility TEXT, is_exported INTEGER DEFAULT 0, is_async INTEGER DEFAULT 0, is_static INTEGER DEFAULT 0,
  is_abstract INTEGER DEFAULT 0, decorators TEXT, type_parameters TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
  metadata TEXT, line INTEGER, col INTEGER, provenance TEXT DEFAULT NULL);
CREATE TABLE files (
  root_id TEXT NOT NULL, path TEXT NOT NULL, content_hash TEXT NOT NULL, language TEXT NOT NULL, size INTEGER NOT NULL,
  modified_at INTEGER NOT NULL, indexed_at INTEGER NOT NULL, node_count INTEGER DEFAULT 0, errors TEXT,
  PRIMARY KEY (root_id, path));
CREATE VIRTUAL TABLE nodes_fts USING fts5(
  id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
CREATE VIRTUAL TABLE nodes_trigram USING fts5(
  name, qualified_name, content='nodes', content_rowid='rowid', tokenize='trigram');
CREATE TABLE unresolved_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, root_id TEXT NOT NULL, source TEXT NOT NULL, file_path TEXT NOT NULL,
  callee_name TEXT NOT NULL, line INTEGER, col INTEGER, likely_external INTEGER NOT NULL DEFAULT 0);
CREATE TABLE test_nodes (node_id TEXT PRIMARY KEY);
CREATE TABLE test_files (root_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (root_id, path));
CREATE TABLE file_issues (
  root_id TEXT NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT, indexed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (root_id, path, reason));
CREATE TABLE data_gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT, root_id TEXT NULL, kind TEXT NOT NULL, file_path TEXT NOT NULL,
  detail TEXT NOT NULL, line INTEGER, symbol TEXT, database TEXT, dialect TEXT);
CREATE TABLE config_sources (
  root_id TEXT NOT NULL, path TEXT NOT NULL, origins_json TEXT NOT NULL, status TEXT NOT NULL,
  PRIMARY KEY (root_id, path));
CREATE TABLE config_definitions (
  id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, key TEXT NOT NULL, file_path TEXT NOT NULL, line INTEGER NOT NULL,
  column INTEGER NOT NULL, document INTEGER NOT NULL, file_profile TEXT, on_profile_json TEXT);
CREATE TABLE config_references (
  id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, source_node_id TEXT NOT NULL, target_node_id TEXT,
  binding_kind TEXT NOT NULL, match_kind TEXT NOT NULL, lookup TEXT NOT NULL, file_path TEXT NOT NULL,
  line INTEGER NOT NULL, column INTEGER NOT NULL);
CREATE TABLE config_gaps (
  id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, kind TEXT NOT NULL, file_path TEXT, line INTEGER,
  column INTEGER, detail TEXT NOT NULL);
CREATE TABLE sg_graph_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1), nodes INTEGER NOT NULL, edges INTEGER NOT NULL, files INTEGER NOT NULL,
  indexed_at INTEGER, unresolved_total INTEGER NOT NULL, unresolved_likely_internal INTEGER NOT NULL,
  file_issue_total INTEGER NOT NULL, file_issue_counts TEXT NOT NULL, language_counts TEXT NOT NULL);
CREATE TABLE sg_root_stats (
  root_id TEXT PRIMARY KEY, files INTEGER NOT NULL, nodes INTEGER NOT NULL, edges INTEGER NOT NULL,
  unresolved_refs INTEGER NOT NULL, unresolved_likely_internal INTEGER NOT NULL, data_gaps INTEGER NOT NULL,
  file_issues INTEGER NOT NULL);
`

const V5_FTS_TRIGGERS = `
CREATE TRIGGER nodes_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
  VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
END;
CREATE TRIGGER nodes_au AFTER UPDATE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
  VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature);
  INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
  VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
END;
CREATE TRIGGER nodes_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
  VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature);
END;
CREATE TRIGGER nodes_trigram_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_trigram(rowid, name, qualified_name) VALUES (NEW.rowid, NEW.name, NEW.qualified_name);
END;
CREATE TRIGGER nodes_trigram_au AFTER UPDATE ON nodes BEGIN
  INSERT INTO nodes_trigram(nodes_trigram, rowid, name, qualified_name)
  VALUES ('delete', OLD.rowid, OLD.name, OLD.qualified_name);
  INSERT INTO nodes_trigram(rowid, name, qualified_name) VALUES (NEW.rowid, NEW.name, NEW.qualified_name);
END;
CREATE TRIGGER nodes_trigram_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_trigram(nodes_trigram, rowid, name, qualified_name)
  VALUES ('delete', OLD.rowid, OLD.name, OLD.qualified_name);
END;
`

const V5_INDEXES = `
CREATE INDEX idx_nodes_qualified_name ON nodes(qualified_name);
CREATE INDEX idx_nodes_name ON nodes(name);
CREATE INDEX idx_nodes_name_nocase ON nodes(lower(name));
CREATE INDEX idx_nodes_file_line ON nodes(file_path, start_line, start_column);
CREATE INDEX idx_nodes_root_file_line ON nodes(root_id, file_path, start_line, start_column);
CREATE INDEX idx_edges_source_kind ON edges(source, kind);
CREATE INDEX idx_edges_target_kind ON edges(target, kind);
CREATE INDEX idx_unresolved_order ON unresolved_refs(
  (CASE WHEN COALESCE(likely_external, 0) <> 0 THEN 1 ELSE 0 END), file_path, line, col, id);
CREATE INDEX idx_unresolved_scope_order ON unresolved_refs(file_path,
  (CASE WHEN COALESCE(likely_external, 0) <> 0 THEN 1 ELSE 0 END), line, col, id);
-- Root-aware unresolved accelerators are additive and optional: older v5 graphs that predate them
-- stay valid and readable (their queries fall back to the original indexes or a scan).
CREATE INDEX idx_unresolved_root_order ON unresolved_refs(
  (CASE WHEN COALESCE(likely_external, 0) <> 0 THEN 1 ELSE 0 END), root_id, file_path, line, col, id);
CREATE INDEX idx_unresolved_root_scope_order ON unresolved_refs(root_id,
  (CASE WHEN COALESCE(likely_external, 0) <> 0 THEN 1 ELSE 0 END), file_path, line, col, id);
CREATE INDEX idx_unresolved_root_path ON unresolved_refs(root_id, file_path,
  (CASE WHEN COALESCE(likely_external, 0) <> 0 THEN 1 ELSE 0 END), line, col, id);
CREATE INDEX idx_config_definitions_key ON config_definitions(key);
CREATE INDEX idx_config_references_target ON config_references(target_node_id);
CREATE INDEX idx_config_references_source ON config_references(source_node_id);
CREATE INDEX idx_config_gaps_root ON config_gaps(root_id);
`

type RawRow = Record<string, unknown>
const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0
const compareOptional = <T,>(left: T | undefined, right: T | undefined): number => left === right ? 0 : left === undefined ? 1 : right === undefined ? -1 : compareText(String(left), String(right))

function tableObjects(db: DatabaseSync): Set<string> {
  return new Set((db.prepare('SELECT type, name FROM sqlite_master').all() as RawRow[]).map(row => String(row['type']) + ':' + String(row['name'])))
}

function columnsOf(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare('PRAGMA table_info(' + table + ')').all() as RawRow[]).map(row => String(row['name'])))
}

function statsShapeValid(db: DatabaseSync): boolean {
  const rows = db.prepare('SELECT * FROM sg_graph_stats').all() as RawRow[]
  if (rows.length !== 1) return false
  const row = rows[0]!
  for (const key of ['nodes', 'edges', 'files', 'unresolved_total', 'unresolved_likely_internal', 'file_issue_total']) {
    const value = row[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return false
  }
  try {
    const counts = JSON.parse(String(row['file_issue_counts'])) as unknown
    if (counts === null || typeof counts !== 'object' || Array.isArray(counts)) return false
    const languages = JSON.parse(String(row['language_counts'])) as unknown
    if (!Array.isArray(languages)) return false
  } catch { return false }
  return true
}

function configStoreConsistentV5(db: DatabaseSync): boolean {
  const required: Record<string, readonly string[]> = {
    config_sources: ['root_id', 'path', 'origins_json', 'status'],
    config_definitions: ['id', 'root_id', 'key', 'file_path', 'line', 'column', 'document', 'file_profile', 'on_profile_json'],
    config_references: ['id', 'root_id', 'source_node_id', 'target_node_id', 'binding_kind', 'match_kind', 'lookup', 'file_path', 'line', 'column'],
    config_gaps: ['id', 'root_id', 'kind', 'file_path', 'line', 'column', 'detail'],
  }
  for (const [table, columns] of Object.entries(required)) {
    const present = columnsOf(db, table)
    if (!columns.every(column => present.has(column))) return false
  }
  const sources = db.prepare('SELECT root_id, path FROM config_sources').all() as RawRow[]
  if (new Set(sources.map(row => String(row['root_id']) + '\0' + String(row['path']))).size !== sources.length) return false
  for (const table of ['config_definitions', 'config_references', 'config_gaps']) {
    const rows = db.prepare('SELECT id FROM ' + table + ' ORDER BY id').all() as RawRow[]
    for (let index = 0; index < rows.length; index += 1) {
      if (rows[index]!['id'] !== index + 1) return false
    }
  }
  return true
}

/** Structural validity of a workspace database: schema v5 markers, required objects, stats and config tables. */
export function isWorkspaceDatabaseV5(db: DatabaseSync): boolean {
  try {
    const version = db.prepare('PRAGMA user_version').get() as RawRow | undefined
    if (version?.['user_version'] !== WORKSPACE_SCHEMA_VERSION) return false
    const objects = tableObjects(db)
    if (!REQUIRED_TABLES.every(name => objects.has('table:' + name))) return false
    if (!REQUIRED_TRIGGERS.every(name => objects.has('trigger:' + name))) return false
    if (!REQUIRED_INDEXES.every(name => objects.has('index:' + name))) return false
    const meta = new Map((db.prepare('SELECT key, value FROM workspace_meta').all() as RawRow[]).map(row => [String(row['key']), String(row['value'])]))
    if (meta.get('schema_version') !== String(WORKSPACE_SCHEMA_VERSION)) return false
    if (meta.get('format') !== WORKSPACE_FORMAT) return false
    if ((meta.get('graph_id') ?? '') === '') return false
    const roots = db.prepare('SELECT * FROM graph_roots').all() as RawRow[]
    if (roots.length === 0) return false
    const rootColumns = columnsOf(db, 'graph_roots')
    for (const key of ['root_id', 'path', 'label', 'position', 'available', 'file_count', 'symbol_count']) {
      if (!rootColumns.has(key)) return false
    }
    if (!statsShapeValid(db)) return false
    const rootIds = new Set(roots.map(row => String(row['root_id'])))
    const rootStats = db.prepare('SELECT * FROM sg_root_stats').all() as RawRow[]
    if (rootStats.length !== rootIds.size) return false
    for (const row of rootStats) {
      if (!rootIds.has(String(row['root_id']))) return false
      for (const key of ['files', 'nodes', 'edges', 'unresolved_refs', 'unresolved_likely_internal', 'data_gaps', 'file_issues']) {
        const value = row[key]
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return false
      }
    }
    return configStoreConsistentV5(db)
  } catch { return false }
}

function validateRoots(roots: readonly WorkspaceRootRecord[]): void {
  if (roots.length === 0) throw new Error('workspace graph requires at least one root')
  const ids = new Set<string>()
  const paths = new Set<string>()
  const labels = new Set<string>()
  for (const root of roots) {
    if (ids.has(root.rootId)) throw new Error(`duplicate workspace root id ${root.rootId}`)
    if (paths.has(root.path)) throw new Error(`duplicate workspace root path ${root.path}`)
    if (labels.has(root.label)) throw new Error(`duplicate workspace root label ${root.label}`)
    ids.add(root.rootId); paths.add(root.path); labels.add(root.label)
  }
}

function insertConfigFacts(db: DatabaseSync, facts: WorkspaceSpringConfigFacts | undefined): void {
  if (facts === undefined) return
  const insertSource = db.prepare('INSERT INTO config_sources (root_id, path, origins_json, status) VALUES (?, ?, ?, ?)')
  for (const source of [...facts.sources].sort((a, b) => compareText(a.rootId, b.rootId) || compareText(a.path, b.path))) {
    insertSource.run(source.rootId, source.path, JSON.stringify(source.origins), source.status)
  }
  const insertDefinition = db.prepare('INSERT INTO config_definitions (id, root_id, key, file_path, line, column, document, file_profile, on_profile_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const definitions = [...facts.definitions].sort((a, b) => compareText(a.rootId, b.rootId) || compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column || a.document - b.document || compareText(a.key, b.key))
  definitions.forEach((definition, index) => {
    insertDefinition.run(index + 1, definition.rootId, definition.key, definition.filePath, definition.line, definition.column, definition.document, definition.fileProfile ?? null, definition.onProfile === undefined ? null : JSON.stringify(definition.onProfile))
  })
  const insertReference = db.prepare('INSERT INTO config_references (id, root_id, source_node_id, target_node_id, binding_kind, match_kind, lookup, file_path, line, column) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const references = [...facts.references].sort((a, b) => compareText(a.rootId, b.rootId) || compareText(a.filePath, b.filePath) || a.line - b.line || a.column - b.column || compareText(a.bindingKind, b.bindingKind) || compareText(a.lookup, b.lookup) || compareText(a.sourceNodeId, b.sourceNodeId) || compareOptional(a.targetNodeId ?? undefined, b.targetNodeId ?? undefined))
  references.forEach((reference, index) => {
    insertReference.run(index + 1, reference.rootId, reference.sourceNodeId, reference.targetNodeId, reference.bindingKind, reference.match, reference.lookup, reference.filePath, reference.line, reference.column)
  })
  const insertGap = db.prepare('INSERT INTO config_gaps (id, root_id, kind, file_path, line, column, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const gaps = [...facts.gaps].sort((a, b) => compareText(a.rootId, b.rootId) || compareOptional(a.filePath, b.filePath) || compareOptional(a.line, b.line) || compareOptional(a.column, b.column) || compareText(a.kind, b.kind) || compareText(a.detail, b.detail))
  gaps.forEach((gap, index) => {
    insertGap.run(index + 1, gap.rootId, gap.kind, gap.filePath ?? null, gap.line ?? null, gap.column ?? null, gap.detail)
  })
}

function insertAll(db: DatabaseSync, input: WorkspaceWriteInput, rootIds: Set<string>): void {
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(WORKSPACE_SCHEMA_VERSION, input.indexedAt, 'dsh-codegraph-tree-sitter-workspace')
  const insertMeta = db.prepare('INSERT INTO workspace_meta (key, value) VALUES (?, ?)')
  insertMeta.run('schema_version', String(WORKSPACE_SCHEMA_VERSION))
  insertMeta.run('graph_id', input.graphId)
  insertMeta.run('format', WORKSPACE_FORMAT)
  const insertRoot = db.prepare('INSERT INTO graph_roots (root_id, path, label, position, available, unavailable_reason) VALUES (?, ?, ?, ?, ?, ?)')
  for (const root of input.roots) {
    insertRoot.run(root.rootId, root.path, root.label, root.position, root.available ? 1 : 0, root.unavailableReason ?? null)
  }
  const insertNode = db.prepare(`INSERT INTO nodes (id, root_id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators, type_parameters, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  for (const node of input.nodes) {
    if (node.rootId !== null && !rootIds.has(node.rootId)) throw new Error(`node ${node.id} references unknown root ${node.rootId}`)
    insertNode.run(node.id, node.rootId, node.kind, node.name, node.qualifiedName, node.filePath, node.language, node.startLine, node.endLine, node.startColumn, node.endColumn, node.docstring ?? null, node.signature ?? null, node.visibility ?? null, node.isExported ? 1 : 0, node.isAsync ? 1 : 0, node.isStatic ? 1 : 0, node.isAbstract ? 1 : 0, JSON.stringify(node.decorators ?? []), JSON.stringify(node.typeParameters ?? []), node.updatedAt)
  }
  const insertTestNode = db.prepare('INSERT OR IGNORE INTO test_nodes (node_id) VALUES (?)')
  for (const nodeId of input.testNodes ?? input.nodes.filter(node => node.isTest).map(node => node.id)) insertTestNode.run(nodeId)
  const insertEdge = db.prepare('INSERT INTO edges (source, target, kind, line, col, provenance, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const edge of input.edges) insertEdge.run(edge.source, edge.target, edge.kind, edge.line ?? null, edge.col ?? null, edge.provenance ?? null, edge.metadata === undefined ? null : JSON.stringify(edge.metadata))
  const nodeCountByFile = new Map<string, number>()
  for (const node of input.nodes) {
    if (node.kind === 'file' || node.rootId === null) continue
    const key = node.rootId + '\0' + node.filePath
    nodeCountByFile.set(key, (nodeCountByFile.get(key) ?? 0) + 1)
  }
  const insertFile = db.prepare('INSERT INTO files (root_id, path, content_hash, language, size, modified_at, indexed_at, node_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const file of input.files) {
    if (!rootIds.has(file.rootId)) throw new Error(`file ${file.path} references unknown root ${file.rootId}`)
    insertFile.run(file.rootId, file.path, file.contentHash, file.language, file.size, file.modifiedAt, input.indexedAt, nodeCountByFile.get(file.rootId + '\0' + file.path) ?? 0)
  }
  const insertTestFile = db.prepare('INSERT OR IGNORE INTO test_files (root_id, path) VALUES (?, ?)')
  const testFiles = input.testFiles ?? input.nodes.filter(node => node.kind === 'file' && node.isTest && node.rootId !== null).map(node => ({ rootId: node.rootId as string, path: node.filePath }))
  for (const file of testFiles) insertTestFile.run(file.rootId, file.path)
  const insertIssue = db.prepare('INSERT OR REPLACE INTO file_issues (root_id, path, reason, detail, indexed) VALUES (?, ?, ?, ?, ?)')
  for (const issue of input.issues ?? []) {
    if (!rootIds.has(issue.rootId)) throw new Error(`file issue ${issue.path} references unknown root ${issue.rootId}`)
    insertIssue.run(issue.rootId, issue.path, issue.reason, issue.detail ?? null, issue.indexed ? 1 : 0)
  }
  const insertGap = db.prepare('INSERT INTO data_gaps (root_id, kind, file_path, detail, line, symbol, database, dialect) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const gap of input.dataGaps ?? []) {
    if (gap.rootId !== null && !rootIds.has(gap.rootId)) throw new Error(`data gap references unknown root ${gap.rootId}`)
    insertGap.run(gap.rootId, gap.kind, gap.filePath, gap.detail, gap.line ?? null, gap.symbol ?? null, gap.database, gap.dialect)
  }
  insertConfigFacts(db, input.springConfig)
  const insertUnresolved = db.prepare('INSERT INTO unresolved_refs (root_id, source, file_path, callee_name, line, col, likely_external) VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const ref of input.unresolved) {
    if (!rootIds.has(ref.rootId)) throw new Error(`unresolved reference references unknown root ${ref.rootId}`)
    insertUnresolved.run(ref.rootId, ref.source, ref.filePath, ref.calleeName, ref.line ?? null, ref.col ?? null, ref.likelyExternal ? 1 : 0)
  }
}

function writeStats(db: DatabaseSync, input: WorkspaceWriteInput): void {
  interface RootTotals {
    files: number
    nodes: number
    edges: number
    unresolvedRefs: number
    unresolvedInternal: number
    dataGaps: number
    fileIssues: number
    symbols: number
  }
  const newTotals = (): RootTotals => ({ files: 0, nodes: 0, edges: 0, unresolvedRefs: 0, unresolvedInternal: 0, dataGaps: 0, fileIssues: 0, symbols: 0 })
  const rootTotals = new Map(input.roots.map(root => [root.rootId, newTotals()] as const))
  const issueTotals: Record<string, number> = {}
  const issueByKey = new Map<string, CodegraphFileIssue>()
  for (const issue of input.issues ?? []) issueByKey.set(JSON.stringify([issue.rootId, issue.path, issue.reason]), issue)
  for (const issue of issueByKey.values()) issueTotals[issue.reason] = (issueTotals[issue.reason] ?? 0) + 1
  const sortedIssues: Record<string, number> = {}
  for (const key of Object.keys(issueTotals).sort()) sortedIssues[key] = issueTotals[key]!
  const languageTotals = new Map<string, number>()
  for (const file of input.files) {
    languageTotals.set(file.language, (languageTotals.get(file.language) ?? 0) + 1)
    const totals = rootTotals.get(file.rootId)
    if (totals !== undefined) totals.files += 1
  }
  const languages = [...languageTotals].map(([language, fileCount]) => ({ language, fileCount }))
    .sort((a, b) => b.fileCount - a.fileCount || compareText(a.language, b.language))
  let unresolvedLikelyInternal = 0
  for (const ref of input.unresolved) {
    if (!ref.likelyExternal) unresolvedLikelyInternal += 1
    const totals = rootTotals.get(ref.rootId)
    if (totals === undefined) continue
    totals.unresolvedRefs += 1
    if (!ref.likelyExternal) totals.unresolvedInternal += 1
  }
  for (const gap of input.dataGaps ?? []) {
    if (gap.rootId === null) continue
    const totals = rootTotals.get(gap.rootId)
    if (totals !== undefined) totals.dataGaps += 1
  }
  for (const issue of input.issues ?? []) {
    const totals = rootTotals.get(issue.rootId)
    if (totals !== undefined) totals.fileIssues += 1
  }
  const nodeRoot = new Map<string, string | null>()
  for (const node of input.nodes) {
    nodeRoot.set(node.id, node.rootId)
    if (node.rootId === null) continue
    const totals = rootTotals.get(node.rootId)
    if (totals === undefined) continue
    totals.nodes += 1
    if (node.kind !== 'file') totals.symbols += 1
  }
  for (const edge of input.edges) {
    const sourceRoot = nodeRoot.get(edge.source)
    if (sourceRoot === null || sourceRoot === undefined) continue
    const totals = rootTotals.get(sourceRoot)
    if (totals !== undefined) totals.edges += 1
  }
  const indexedAt = input.files.length === 0 ? null : input.indexedAt
  db.prepare('DELETE FROM sg_graph_stats').run()
  db.prepare('INSERT INTO sg_graph_stats (id, nodes, edges, files, indexed_at, unresolved_total, unresolved_likely_internal, file_issue_total, file_issue_counts, language_counts) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(input.nodes.length, input.edges.length, input.files.length, indexedAt, input.unresolved.length, unresolvedLikelyInternal, issueByKey.size, JSON.stringify(sortedIssues), JSON.stringify(languages))
  db.prepare('DELETE FROM sg_root_stats').run()
  const insertRootStats = db.prepare('INSERT INTO sg_root_stats (root_id, files, nodes, edges, unresolved_refs, unresolved_likely_internal, data_gaps, file_issues) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const updateRoot = db.prepare('UPDATE graph_roots SET file_count = ?, symbol_count = ? WHERE root_id = ?')
  for (const root of input.roots) {
    const totals = rootTotals.get(root.rootId)!
    insertRootStats.run(root.rootId, totals.files, totals.nodes, totals.edges, totals.unresolvedRefs, totals.unresolvedInternal, totals.dataGaps, totals.fileIssues)
    updateRoot.run(totals.files, totals.symbols, root.rootId)
  }
}
type SqlValue = string | number | null

const NODE_COLUMNS = 'id, root_id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators, type_parameters, updated_at'
const EDGE_COLUMNS = 'source, target, kind, line, col, provenance, metadata'
const UNRESOLVED_COLUMNS = 'root_id, source, file_path, callee_name, line, col, likely_external'
const GAP_COLUMNS = 'root_id, kind, file_path, detail, line, symbol, database, dialect'

function sameValues(left: readonly SqlValue[], right: readonly SqlValue[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/** Compare node content while leaving `updated_at` out: an unchanged declaration keeps its original row, rowid and FTS entry. */
function sameNodeContent(left: readonly SqlValue[], right: readonly SqlValue[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length - 1; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function nodeValues(node: WorkspaceNodeRow): SqlValue[] {
  return [
    node.id, node.rootId, node.kind, node.name, node.qualifiedName, node.filePath, node.language,
    node.startLine, node.endLine, node.startColumn, node.endColumn,
    node.docstring ?? null, node.signature ?? null, node.visibility ?? null,
    node.isExported ? 1 : 0, node.isAsync ? 1 : 0, node.isStatic ? 1 : 0, node.isAbstract ? 1 : 0,
    JSON.stringify(node.decorators ?? []), JSON.stringify(node.typeParameters ?? []), node.updatedAt,
  ]
}

function storedNodeValues(row: RawRow): SqlValue[] {
  return [
    String(row['id']), row['root_id'] === null ? null : String(row['root_id']), String(row['kind']),
    String(row['name']), String(row['qualified_name']), String(row['file_path']), String(row['language']),
    Number(row['start_line']), Number(row['end_line']), Number(row['start_column']), Number(row['end_column']),
    row['docstring'] === null ? null : String(row['docstring']),
    row['signature'] === null ? null : String(row['signature']),
    row['visibility'] === null ? null : String(row['visibility']),
    Number(row['is_exported']), Number(row['is_async']), Number(row['is_static']), Number(row['is_abstract']),
    String(row['decorators']), String(row['type_parameters']), Number(row['updated_at']),
  ]
}

function edgeValues(edge: GraphEdge): SqlValue[] {
  return [edge.source, edge.target, edge.kind, edge.line ?? null, edge.col ?? null, edge.provenance, edge.metadata === undefined ? null : JSON.stringify(edge.metadata)]
}

function storedEdgeValues(row: RawRow): SqlValue[] {
  return [String(row['source']), String(row['target']), String(row['kind']), row['line'] === null ? null : Number(row['line']), row['col'] === null ? null : Number(row['col']), row['provenance'] === null ? null : String(row['provenance']), row['metadata'] === null ? null : String(row['metadata'])]
}

function unresolvedValues(ref: WorkspaceUnresolvedRow): SqlValue[] {
  return [ref.rootId, ref.source, ref.filePath, ref.calleeName, ref.line ?? null, ref.col ?? null, ref.likelyExternal ? 1 : 0]
}

function storedUnresolvedValues(row: RawRow): SqlValue[] {
  return [String(row['root_id']), String(row['source']), String(row['file_path']), String(row['callee_name']), row['line'] === null ? null : Number(row['line']), row['col'] === null ? null : Number(row['col']), Number(row['likely_external'])]
}

function gapValues(gap: WorkspaceDataGapRow): SqlValue[] {
  return [gap.rootId, gap.kind, gap.filePath, gap.detail, gap.line ?? null, gap.symbol ?? null, gap.database, gap.dialect]
}

function storedGapValues(row: RawRow): SqlValue[] {
  return [row['root_id'] === null ? null : String(row['root_id']), String(row['kind']), String(row['file_path']), String(row['detail']), row['line'] === null ? null : Number(row['line']), row['symbol'] === null ? null : String(row['symbol']), String(row['database']), String(row['dialect'])]
}

function readSequencedRows(db: DatabaseSync, table: string, columns: string, stored: (row: RawRow) => SqlValue[]): SqlValue[][] | null {
  const rows = db.prepare(`SELECT id, ${columns} FROM ${table} ORDER BY id`).all() as RawRow[]
  const result: SqlValue[][] = []
  for (let index = 0; index < rows.length; index += 1) {
    if (Number(rows[index]!['id']) !== index + 1) return null
    result.push(stored(rows[index]!))
  }
  return result
}

function setSequence(db: DatabaseSync, table: string, length: number): void {
  if (length === 0) {
    db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(table)
    return
  }
  const changed = db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(length, table)
  if (Number(changed.changes) === 0) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, length)
}

/** Replace only the suffix after the longest identical prefix, keeping the AUTOINCREMENT ids of unchanged rows. */
function replaceTail(db: DatabaseSync, table: string, columns: string, placeholderCount: number, oldRows: SqlValue[][], newRows: SqlValue[][]): void {
  let prefix = 0
  while (prefix < oldRows.length && prefix < newRows.length && sameValues(oldRows[prefix]!, newRows[prefix]!)) prefix += 1
  if (prefix === oldRows.length && prefix === newRows.length) return
  if (prefix < oldRows.length) db.prepare(`DELETE FROM ${table} WHERE id > ?`).run(prefix)
  if (prefix < newRows.length) {
    const placeholders = Array.from({ length: placeholderCount + 1 }, () => '?').join(', ')
    const insert = db.prepare(`INSERT INTO ${table} (id, ${columns}) VALUES (${placeholders})`)
    for (let index = prefix; index < newRows.length; index += 1) insert.run(index + 1, ...newRows[index]!)
  }
  setSequence(db, table, newRows.length)
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /database is locked|table is locked|SQLITE_BUSY|SQLITE_LOCKED|busy/i.test(message)
}

function inputMatchesSchema(db: DatabaseSync, input: WorkspaceWriteInput, rootIds: ReadonlySet<string>): boolean {
  if (!isWorkspaceDatabaseV5(db)) return false
  const meta = db.prepare("SELECT value FROM workspace_meta WHERE key = 'graph_id'").get() as RawRow | undefined
  if (meta === undefined || String(meta['value']) !== input.graphId) return false
  const versions = db.prepare('SELECT version FROM schema_versions ORDER BY version').all() as RawRow[]
  if (versions.length !== 1 || Number(versions[0]!['version']) !== WORKSPACE_SCHEMA_VERSION) return false
  const fileKeys = new Set<string>()
  for (const node of input.nodes) {
    if (node.rootId !== null && !rootIds.has(node.rootId)) return false
  }
  for (const file of input.files) {
    if (!rootIds.has(file.rootId)) return false
    const key = file.rootId + '\0' + file.path
    if (fileKeys.has(key)) return false
    fileKeys.add(key)
  }
  for (const issue of input.issues ?? []) {
    if (!rootIds.has(issue.rootId)) return false
  }
  for (const gap of input.dataGaps ?? []) {
    if (gap.rootId !== null && !rootIds.has(gap.rootId)) return false
  }
  for (const ref of input.unresolved) {
    if (!rootIds.has(ref.rootId)) return false
  }
  return true
}

/**
 * Update an existing compatible schema-v5 graph in place. Everything is read and validated before
 * the first mutation; any failure before validation (or a busy database) rolls back and returns
 * false so the caller can take the full temp-database path. After validation a real write error is
 * rolled back and rethrown, leaving the previous graph intact.
 */
async function tryIncrementalWrite(databasePath: string, input: WorkspaceWriteInput, rootIds: ReadonlySet<string>, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  try {
    await stat(databasePath)
  } catch {
    return false
  }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(databasePath)
  } catch {
    return false
  }
  let begun = false
  let validated = false
  try {
    signal?.throwIfAborted()
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    begun = true
    if (!inputMatchesSchema(db, input, rootIds)) {
      db.exec('ROLLBACK')
      begun = false
      return false
    }

    const oldNodes = new Map<string, SqlValue[]>()
    for (const row of db.prepare(`SELECT ${NODE_COLUMNS} FROM nodes`).all() as RawRow[]) {
      oldNodes.set(String(row['id']), storedNodeValues(row))
    }
    const newNodes = new Map<string, SqlValue[]>()
    for (const node of input.nodes) newNodes.set(node.id, nodeValues(node))

    const oldEdges = readSequencedRows(db, 'edges', EDGE_COLUMNS, storedEdgeValues)
    const oldUnresolved = readSequencedRows(db, 'unresolved_refs', UNRESOLVED_COLUMNS, storedUnresolvedValues)
    const oldGaps = readSequencedRows(db, 'data_gaps', GAP_COLUMNS, storedGapValues)
    if (oldEdges === null || oldUnresolved === null || oldGaps === null) {
      db.exec('ROLLBACK')
      begun = false
      return false
    }

    const oldFiles = new Map<string, RawRow>()
    for (const row of db.prepare('SELECT root_id, path, content_hash, language, size, modified_at, indexed_at, node_count, errors FROM files').all() as RawRow[]) {
      oldFiles.set(String(row['root_id']) + '\0' + String(row['path']), row)
    }

    signal?.throwIfAborted()
    validated = true

    // Nodes: remove disappeared ids, insert new ones, update only declarations whose content changed.
    const deleteNode = db.prepare('DELETE FROM nodes WHERE id = ?')
    for (const id of oldNodes.keys()) {
      if (!newNodes.has(id)) deleteNode.run(id)
    }
    const insertNode = db.prepare(`INSERT INTO nodes (${NODE_COLUMNS}) VALUES (${Array.from({ length: 21 }, () => '?').join(', ')})`)
    const updateNode = db.prepare('UPDATE nodes SET root_id = ?, kind = ?, name = ?, qualified_name = ?, file_path = ?, language = ?, start_line = ?, end_line = ?, start_column = ?, end_column = ?, docstring = ?, signature = ?, visibility = ?, is_exported = ?, is_async = ?, is_static = ?, is_abstract = ?, decorators = ?, type_parameters = ?, updated_at = ? WHERE id = ?')
    for (const [id, values] of newNodes) {
      const old = oldNodes.get(id)
      if (old === undefined) insertNode.run(...values)
      else if (!sameNodeContent(old, values)) updateNode.run(...values.slice(1), id)
    }

    replaceTail(db, 'edges', EDGE_COLUMNS, 7, oldEdges, input.edges.map(edgeValues))
    replaceTail(db, 'unresolved_refs', UNRESOLVED_COLUMNS, 7, oldUnresolved, input.unresolved.map(unresolvedValues))
    replaceTail(db, 'data_gaps', GAP_COLUMNS, 8, oldGaps, (input.dataGaps ?? []).map(gapValues))

    // Files: keep matching rows and only touch metadata that actually changed.
    const nodeCountByFile = new Map<string, number>()
    for (const node of input.nodes) {
      if (node.rootId === null || node.kind === 'file') continue
      const key = node.rootId + '\0' + node.filePath
      nodeCountByFile.set(key, (nodeCountByFile.get(key) ?? 0) + 1)
    }
    const newFileKeys = new Set(input.files.map(file => file.rootId + '\0' + file.path))
    const deleteFile = db.prepare('DELETE FROM files WHERE root_id = ? AND path = ?')
    for (const key of oldFiles.keys()) {
      if (newFileKeys.has(key)) continue
      const row = oldFiles.get(key)!
      deleteFile.run(String(row['root_id']), String(row['path']))
    }
    const insertFile = db.prepare('INSERT INTO files (root_id, path, content_hash, language, size, modified_at, indexed_at, node_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const updateFile = db.prepare('UPDATE files SET content_hash = ?, language = ?, size = ?, modified_at = ?, node_count = ?, indexed_at = ?, errors = NULL WHERE root_id = ? AND path = ?')
    for (const file of input.files) {
      const key = file.rootId + '\0' + file.path
      const nodeCount = nodeCountByFile.get(key) ?? 0
      const old = oldFiles.get(key)
      if (old === undefined) {
        insertFile.run(file.rootId, file.path, file.contentHash, file.language, file.size, file.modifiedAt, input.indexedAt, nodeCount)
        continue
      }
      const changed = old['content_hash'] !== file.contentHash || old['language'] !== file.language || old['size'] !== file.size
        || old['modified_at'] !== file.modifiedAt || old['node_count'] !== nodeCount || old['errors'] !== null
      // Unchanged files keep their previous indexed_at: the graph-level timestamp lives in sg_graph_stats.
      if (changed) updateFile.run(file.contentHash, file.language, file.size, file.modifiedAt, nodeCount, input.indexedAt, file.rootId, file.path)
    }

    // Small metadata tables are cheap to replace in full; they stay deterministic.
    const insertTestNode = db.prepare('INSERT OR IGNORE INTO test_nodes (node_id) VALUES (?)')
    db.prepare('DELETE FROM test_nodes').run()
    for (const id of input.testNodes ?? input.nodes.filter(node => node.isTest).map(node => node.id)) insertTestNode.run(id)

    const insertTestFile = db.prepare('INSERT OR IGNORE INTO test_files (root_id, path) VALUES (?, ?)')
    db.prepare('DELETE FROM test_files').run()
    for (const file of input.testFiles ?? input.nodes.filter(node => node.kind === 'file' && node.isTest && node.rootId !== null).map(node => ({ rootId: node.rootId!, path: node.filePath }))) {
      insertTestFile.run(file.rootId, file.path)
    }

    const insertIssue = db.prepare('INSERT INTO file_issues (root_id, path, reason, detail, indexed) VALUES (?, ?, ?, ?, ?)')
    db.prepare('DELETE FROM file_issues').run()
    const issueByKey = new Map<string, WorkspaceFileIssueRow>()
    for (const issue of input.issues ?? []) issueByKey.set(JSON.stringify([issue.rootId, issue.path, issue.reason]), issue)
    for (const issue of issueByKey.values()) insertIssue.run(issue.rootId, issue.path, issue.reason, issue.detail ?? null, issue.indexed ? 1 : 0)

    db.prepare('DELETE FROM config_sources').run()
    db.prepare('DELETE FROM config_definitions').run()
    db.prepare('DELETE FROM config_references').run()
    db.prepare('DELETE FROM config_gaps').run()
    insertConfigFacts(db, input.springConfig)

    db.prepare('DELETE FROM workspace_meta').run()
    const insertMeta = db.prepare('INSERT INTO workspace_meta (key, value) VALUES (?, ?)')
    insertMeta.run('schema_version', String(WORKSPACE_SCHEMA_VERSION))
    insertMeta.run('graph_id', input.graphId)
    insertMeta.run('format', WORKSPACE_FORMAT)

    db.prepare('DELETE FROM schema_versions').run()
    db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)').run(WORKSPACE_SCHEMA_VERSION, input.indexedAt, 'dsh-codegraph-tree-sitter-workspace')

    db.prepare('DELETE FROM graph_roots').run()
    const insertRoot = db.prepare('INSERT INTO graph_roots (root_id, path, label, position, available, unavailable_reason) VALUES (?, ?, ?, ?, ?, ?)')
    for (const root of input.roots) insertRoot.run(root.rootId, root.path, root.label, root.position, root.available ? 1 : 0, root.unavailableReason ?? null)

    writeStats(db, input)
    signal?.throwIfAborted()
    db.exec('COMMIT')
    begun = false
    return true
  } catch (error) {
    if (begun) {
      try { db.exec('ROLLBACK') } catch { /* transaction already closed by SQLite */ }
    }
    // Cancellation is never a reason to fall back to another write path: roll back and report it.
    if (signal?.aborted === true) throw error
    if (!validated || isBusyError(error)) return false
    throw error
  } finally {
    try { db.close() } catch { /* connection already closed */ }
  }
}

/** Build and atomically install one schema-v5 workspace graph. No status/manifest sidecars are written here. */
export async function writeWorkspaceGraph(databasePath: string, input: WorkspaceWriteInput, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  validateRoots(input.roots)
  const rootIds = new Set(input.roots.map(root => root.rootId))
  if (input.graphId.trim() === '') throw new Error('workspace graph requires a graphId')
  const nodeIds = new Set<string>()
  for (const node of input.nodes) {
    if (nodeIds.has(node.id)) throw new Error(`duplicate node id ${node.id}`)
    nodeIds.add(node.id)
  }
  signal?.throwIfAborted()
  await mkdir(dirname(databasePath), { recursive: true })
  await withGraphLock(dirname(databasePath), async () => {
    signal?.throwIfAborted()
    // Readers and the writer share the process-wide gate, so fallback renames cannot race an in-process query.
    if (await rootGate.write(input.graphId, () => tryIncrementalWrite(databasePath, input, rootIds, signal))) return
    signal?.throwIfAborted()
    const tempPath = `${databasePath}.tmp-${process.pid}-${randomUUID()}`
    await removeGraphFiles(tempPath)
    try {
      signal?.throwIfAborted()
      const db = new DatabaseSync(tempPath)
      try {
        // The temp database is disposable until the atomic rename: skip its crash journal.
        db.exec('PRAGMA journal_mode = OFF')
        db.exec('PRAGMA synchronous = OFF')
        db.exec('PRAGMA temp_store = MEMORY')
        db.exec('BEGIN')
        db.exec(V5_SCHEMA)
        insertAll(db, input, rootIds)
        db.exec(V5_INDEXES)
        db.exec("INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')")
        db.exec("INSERT INTO nodes_trigram(nodes_trigram) VALUES('rebuild')")
        // Triggers are installed only after the bulk insert so FTS is tokenized once, by rebuild.
        db.exec(V5_FTS_TRIGGERS)
        writeStats(db, input)
        db.exec('PRAGMA user_version = 5')
        if (!isWorkspaceDatabaseV5(db)) throw new Error('workspace graph failed schema-v5 validation before commit')
        signal?.throwIfAborted()
        db.exec('COMMIT')
      } catch (cause) {
        try { db.exec('ROLLBACK') } catch { /* transaction already closed by SQLite */ }
        throw cause
      } finally { db.close() }
    } catch (cause) {
      await removeGraphFiles(tempPath)
      throw cause
    }
    try {
      // The final pre-rename gate belongs to the cleanup scope: cancellation after the temp commit
      // must dispose the disposable database instead of installing it or leaving a temp file behind.
      signal?.throwIfAborted()
      await rootGate.write(input.graphId, async () => {
        signal?.throwIfAborted()
        await rm(`${databasePath}-wal`, { force: true })
        await rm(`${databasePath}-shm`, { force: true })
        await renameWithRetry(tempPath, databasePath)
      })
    } catch (error) {
      await removeGraphFiles(tempPath)
      throw error
    }
    await removeGraphFiles(tempPath)
  })
}
