/**
 * Schema-v4 database writer: create the on-disk tables `@jktantan/dsh-plugin-structgraph-sqlite` reads —
 * with the original v4 tables kept compatible, so the store and the external `codegraph` CLI stay able
 * to open what this package writes — and insert one indexing run's resolved graph. The additive
 * `sg_graph_stats` row and optional accelerators below leave the v4 core schema and version intact.
 *
 * The first index, a small graph, and a graph written by another tool are always built as a complete
 * replacement on a same-directory temporary file and then `rename`d into place. For a large graph
 * written by this version, writeGraph instead applies a diff inside one in-place SQLite transaction
 * (see tryIncrementalWrite), so unchanged rows are not rewritten. Readers keep seeing the previous
 * committed state until that transaction commits; a failed diff rolls back and a schema mismatch
 * falls back to the temp-file rebuild. Optional read accelerators (trigram index and stats row) are
 * additive and never required by the schema-v4 reader.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/schema
 */

import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { INDEX_STATUS_FILENAME } from '@jktantan/dsh-plugin-structgraph-service'
import type { StructgraphFileIssue, IndexEngineUsage, IndexStatusFile } from '@jktantan/dsh-plugin-structgraph-service'
import type { ExtractedFile, GraphEdge, GraphNode, UnresolvedRef } from './resolve.ts'
import type { MyBatisGap } from './mybatis.ts'

/** The schema version this package writes, matching the format `dsh-structgraph-sqlite` reads. */
export const SCHEMA_VERSION = 4

/**
 * DDL for every table this package writes: the schema-v4 core tables, `unresolved_refs` for the
 * store's unresolved-reference operation and conservative indexing gaps on disk, and the additive
 * single-row `sg_graph_stats` summary (a derived cache, never a source of truth).
 */
const SCHEMA = `
CREATE TABLE schema_versions (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, description TEXT);
CREATE TABLE nodes (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL,
  file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  start_column INTEGER NOT NULL, end_column INTEGER NOT NULL, docstring TEXT, signature TEXT,
  visibility TEXT, is_exported INTEGER DEFAULT 0, is_async INTEGER DEFAULT 0, is_static INTEGER DEFAULT 0,
  is_abstract INTEGER DEFAULT 0, decorators TEXT, type_parameters TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
  metadata TEXT, line INTEGER, col INTEGER, provenance TEXT DEFAULT NULL);
CREATE TABLE files (
  path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, language TEXT NOT NULL, size INTEGER NOT NULL,
  modified_at INTEGER NOT NULL, indexed_at INTEGER NOT NULL, node_count INTEGER DEFAULT 0, errors TEXT);
CREATE VIRTUAL TABLE nodes_fts USING fts5(
  id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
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
CREATE TABLE unresolved_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, file_path TEXT NOT NULL,
  callee_name TEXT NOT NULL, line INTEGER, col INTEGER, likely_external INTEGER NOT NULL DEFAULT 0);
CREATE TABLE test_nodes (node_id TEXT PRIMARY KEY);
CREATE TABLE test_files (path TEXT PRIMARY KEY);
CREATE TABLE file_issues (
  path TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT, indexed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (path, reason));
CREATE TABLE data_gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, file_path TEXT NOT NULL, detail TEXT NOT NULL,
  line INTEGER, symbol TEXT, database TEXT, dialect TEXT);
CREATE TABLE sg_graph_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1), nodes INTEGER NOT NULL, edges INTEGER NOT NULL, files INTEGER NOT NULL,
  indexed_at INTEGER, unresolved_total INTEGER NOT NULL, unresolved_likely_internal INTEGER NOT NULL,
  file_issue_total INTEGER NOT NULL, file_issue_counts TEXT NOT NULL, language_counts TEXT NOT NULL);
`

/**
 * Secondary indexes are a query-time optimization, not a schema-v4 requirement. Build them once
 * after all rows are inserted rather than maintaining them per insert, and only above the graph
 * size where measured reads benefit: rebuilding a small graph is dominated by fixed costs, so its
 * extra index build time and file size do not pay off at 750 nodes / ~2,900 edges. A graph crossing
 * either boundary gets the full set, including dense graphs that have few nodes but many edges.
 * Readers must keep working without these indexes: older schema-v4 graphs and graphs written by
 * the external `codegraph` CLI have only primary-key indexes.
 */
const MIN_INDEXED_NODES = 1000
const MIN_INDEXED_EDGES = 5000
const SECONDARY_INDEXES = `
CREATE INDEX idx_nodes_qualified_name ON nodes(qualified_name);
CREATE INDEX idx_nodes_name ON nodes(name);
CREATE INDEX idx_nodes_name_nocase ON nodes(lower(name));
CREATE INDEX idx_nodes_file_line ON nodes(file_path, start_line, start_column);
CREATE INDEX idx_edges_source_kind ON edges(source, kind);
CREATE INDEX idx_edges_target_kind ON edges(target, kind);
`

// Optional read accelerators, created together with SECONDARY_INDEXES on a new large graph. The
// unresolved indexes are expression indexes over the flag the reader actually orders by; older v4
// files simply do not have them and continue to use the scans below. The trigram table is external
// content like nodes_fts: its triggers keep both search indexes correct for inserts, updates and
// deletes, including the in-place incremental writer.
const GRAPH_ACCELERATORS = `
CREATE VIRTUAL TABLE nodes_trigram USING fts5(
  name, qualified_name, content='nodes', content_rowid='rowid', tokenize='trigram');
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
CREATE INDEX idx_unresolved_order ON unresolved_refs(
  (CASE WHEN COALESCE(likely_external, 0) <> 0 THEN 1 ELSE 0 END), file_path, line, col, id);
CREATE INDEX idx_unresolved_scope_order ON unresolved_refs(file_path,
  (CASE WHEN COALESCE(likely_external, 0) <> 0 THEN 1 ELSE 0 END), line, col, id);
`

const REQUIRED_INCREMENTAL_TABLES = [
  'schema_versions', 'nodes', 'edges', 'files', 'nodes_fts', 'nodes_trigram', 'unresolved_refs',
  'test_nodes', 'test_files', 'file_issues', 'data_gaps', 'sg_graph_stats',
]
const REQUIRED_INCREMENTAL_TRIGGERS = [
  'nodes_ai', 'nodes_au', 'nodes_ad', 'nodes_trigram_ai', 'nodes_trigram_au', 'nodes_trigram_ad',
]
const REQUIRED_INCREMENTAL_INDEXES = [
  'idx_nodes_qualified_name', 'idx_nodes_name', 'idx_nodes_name_nocase', 'idx_nodes_file_line',
  'idx_edges_source_kind', 'idx_edges_target_kind', 'idx_unresolved_order', 'idx_unresolved_scope_order',
]

/** Whether a graph is large enough to justify the optional lookup indexes. */
function shouldCreateSecondaryIndexes(nodeCount: number, edgeCount: number): boolean {
  return nodeCount >= MIN_INDEXED_NODES || edgeCount >= MIN_INDEXED_EDGES
}

/** One indexing run's complete output, ready to write. */
export interface WriteInput {
  readonly files: readonly ExtractedFile[]
  readonly nodes: readonly GraphNode[]
  readonly edges: readonly GraphEdge[]
  readonly unresolved: readonly UnresolvedRef[]
  /** Generated artifacts this run left out of the graph, carried into the status sidecar. */
  readonly filesMinified: number
  readonly indexedAt: number
  /** Engine usage this run observed; omitted by callers that have no extraction telemetry. */
  readonly engine?: IndexEngineUsage
  /** Files this run skipped or excluded, with the reason and whether a graph entry exists. */
  readonly issues?: readonly StructgraphFileIssue[]
  /** MyBatis data-layer gaps: unresolved mappings, dynamic SQL fragments, unparsed statements. */
  readonly dataGaps?: readonly MyBatisGap[]
}

/** Remove a database file and its WAL/SHM sidecars, tolerating any of the three being absent. */
async function removeGraphFiles(path: string): Promise<void> {
  await rm(path, { force: true })
  await rm(`${path}-wal`, { force: true })
  await rm(`${path}-shm`, { force: true })
}

/**
 * Report whether the process that claimed a lock file is still running.
 *
 * A timestamp is the wrong staleness test here: an index over a large tree legitimately runs
 * for minutes, so any fixed window either steals a lock that is still held or waits forever on
 * one whose holder crashed. The holder writes its pid after the exclusive create, and a pid the
 * OS no longer knows is garbage. `process.kill(pid, 0)` sends no signal — it only asks whether
 * the process exists; `EPERM` means it does and is simply not ours to signal.
 * @param lockPath - absolute path of the `.graph.lock` file to inspect.
 * @returns true when the recorded holder still exists.
 */
async function lockHolderIsAlive(lockPath: string): Promise<boolean> {
  let raw: string
  try {
    raw = await readFile(lockPath, 'utf8')
  } catch {
    // Vanished between the failed `wx` and this read: let the caller retry the create.
    return false
  }
  const pid = Number.parseInt(raw, 10)
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // ESRCH: no such process. EPERM: alive, but owned by another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Serialize graph writes on one workspace, across processes.
 *
 * Two runs used to be allowed to overlap (see writeStatusFile): each built its own
 * temporary file and the last rename won. That is safe for the file, but the loser's
 * status.json can then describe a graph the winner already replaced.
 * @param dir - the selected graph directory (`.structgraph`, or `.codegraph` in a legacy workspace), which must already exist.
 * @param work - the write to run while the lock is held.
 */
async function withGraphLock(dir: string, work: () => Promise<void>): Promise<void> {
  const lockPath = join(dir, '.graph.lock')
  const ACQUIRE_MS = 10_000
  const RETRY_MS = 25
  const started = Date.now()
  let handle: Awaited<ReturnType<typeof open>> | null = null
  while (handle === null) {
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // A holder that died leaves the file behind; only a dead pid may be stolen, so a
      // live run slower than ACQUIRE_MS is waited out rather than overrun.
      if (!(await lockHolderIsAlive(lockPath))) {
        try {
          await rm(lockPath, { force: true })
        } catch {
          // another contender reclaimed it first
        }
        continue
      }
      if (Date.now() - started > ACQUIRE_MS) {
        throw new Error(`structgraph: another index run holds ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
  try {
    // Record the holder so the next contender can tell a live run from a crashed one. An
    // absent or unparseable pid reads as dead, which is also the right answer for a lock
    // left by a process that died between the create and this write.
    await handle.writeFile(String(process.pid))
    return await work()
  } finally {
    try {
      await handle.close()
    } catch {
      // already closed
    }
    try {
      await rm(lockPath, { force: true })
    } catch {
      // best effort
    }
  }
}
/**
 * `rename` on Windows fails with EPERM/EBUSY/EACCES while ANY handle holds the target.
 * Those are transient by nature -- an antivirus read, a reader closing its connection --
 * and a single attempt turns one of them into a failed index.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  let last: unknown = null
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      last = error
      const retryable: readonly string[] = ['EPERM', 'EBUSY', 'EACCES']
      if (!retryable.includes((error as NodeJS.ErrnoException).code ?? '') || attempt === 3) break
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
  throw last
}
/**
 * Replace the graph at `databasePath` with one indexing run's output.
 *
 * The full build happens on a temporary file beside `databasePath`; only a successful build is
 * `rename`d over the real path, atomically on the same filesystem. A reader with a connection already
 * open on the old file keeps reading it (POSIX unlink semantics) until it reopens — that half of
 * freshness is the sqlite store's responsibility, not this writer's.
 * @param databasePath - absolute path of the selected graph database file to (re)create.
 * @param input - the run's resolved graph and per-file metadata.
 */
export async function writeGraph(databasePath: string, input: WriteInput): Promise<void> {
  // The lock file lives beside the database, so its directory must exist before the lock can
  // be created — the first index of a workspace has no graph directory yet.
  await mkdir(dirname(databasePath), { recursive: true })
  return withGraphLock(dirname(databasePath), async () => {
    // Diff against our own previous large graph when possible; any older/foreign layout goes through
    // the full temp-file replacement below. A diff that fails after validation has already rolled
    // back, so the previous graph is never replaced by a partial update.
    if (await tryIncrementalWrite(databasePath, input)) {
      await writeStatusSummary(databasePath, input)
      return
    }
    await writeGraphUnlocked(databasePath, input)
  })
}
async function writeGraphUnlocked(databasePath: string, input: WriteInput): Promise<void> {
  await mkdir(dirname(databasePath), { recursive: true })
  const tempPath = `${databasePath}.tmp-${process.pid}-${randomUUID()}`
  // Defensive: a previous run that crashed mid-write may have left this exact temp name behind.
  await removeGraphFiles(tempPath)

  try {
    const db = new DatabaseSync(tempPath)
    try {
      db.exec('BEGIN')
      db.exec(SCHEMA)
      db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)')
        .run(SCHEMA_VERSION, input.indexedAt, 'dsh-structgraph-tree-sitter')

      const insertNode = db.prepare(`INSERT INTO nodes
        (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column,
         end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract,
         decorators, type_parameters, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const node of input.nodes) {
        insertNode.run(
          node.id, node.kind, node.name, node.qualifiedName, node.filePath, node.language,
          node.startLine, node.endLine, node.startColumn, node.endColumn,
          node.docstring ?? null, node.signature ?? null, node.visibility ?? null,
          node.isExported ? 1 : 0, node.isAsync ? 1 : 0, node.isStatic ? 1 : 0, node.isAbstract ? 1 : 0,
          JSON.stringify(node.decorators ?? []), JSON.stringify(node.typeParameters ?? []), node.updatedAt,
        )
      }
      const markTestNode = db.prepare('INSERT OR IGNORE INTO test_nodes (node_id) VALUES (?)')
      for (const node of input.nodes) {
        if (node.isTest === true) markTestNode.run(node.id)
      }

      const insertEdge = db.prepare('INSERT INTO edges (source, target, kind, line, col, provenance, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)')
      for (const edge of input.edges) {
        insertEdge.run(edge.source, edge.target, edge.kind, edge.line ?? null, edge.col ?? null, edge.provenance ?? null, edge.metadata === undefined ? null : JSON.stringify(edge.metadata))
      }

      const insertFile = db.prepare(`INSERT INTO files
        (path, content_hash, language, size, modified_at, indexed_at, node_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
      const nodeCountByFile = new Map<string, number>()
      for (const node of input.nodes) {
        if (node.kind === 'file') continue
        nodeCountByFile.set(node.filePath, (nodeCountByFile.get(node.filePath) ?? 0) + 1)
      }
      for (const file of input.files) {
        insertFile.run(
          file.path, file.contentHash, file.language, file.size, file.modifiedAt, input.indexedAt,
          nodeCountByFile.get(file.path) ?? 0,
        )
      }
      const markTestFile = db.prepare('INSERT OR IGNORE INTO test_files (path) VALUES (?)')
      for (const node of input.nodes) {
        if (node.kind === 'file' && node.isTest === true) markTestFile.run(node.filePath)
      }
      const insertIssue = db.prepare('INSERT OR REPLACE INTO file_issues (path, reason, detail, indexed) VALUES (?, ?, ?, ?)')
      for (const issue of input.issues ?? []) {
        insertIssue.run(issue.path, issue.reason, issue.detail ?? null, issue.indexed ? 1 : 0)
      }

      const insertDataGap = db.prepare('INSERT INTO data_gaps (kind, file_path, detail, line, symbol, database, dialect) VALUES (?, ?, ?, ?, ?, ?, ?)')
      for (const gap of input.dataGaps ?? []) {
        insertDataGap.run(gap.kind, gap.filePath, gap.detail, gap.line ?? null, gap.symbol ?? null, gap.database, gap.dialect)
      }

      const insertUnresolved = db.prepare('INSERT INTO unresolved_refs (source, file_path, callee_name, line, col, likely_external) VALUES (?, ?, ?, ?, ?, ?)')
      for (const ref of input.unresolved) {
        insertUnresolved.run(ref.source, ref.filePath, ref.calleeName, ref.line, ref.col, ref.likelyExternal ? 1 : 0)
      }

      // Build after the bulk inserts so each index is populated in one sorted pass. Both the
      // inserts and index creation stay inside this transaction: a failure rolls the whole temp
      // graph back before it can replace the existing database.
      if (shouldCreateSecondaryIndexes(input.nodes.length, input.edges.length)) {
        db.exec(SECONDARY_INDEXES)
        db.exec(GRAPH_ACCELERATORS)
        // A new external-content FTS table starts empty: populate it from the already inserted nodes.
        db.exec("INSERT INTO nodes_trigram(nodes_trigram) VALUES('rebuild')")
      }
      writeGraphStats(db, input)
      db.exec('COMMIT')
    } catch (cause) {
      db.exec('ROLLBACK')
      throw cause
    } finally {
      db.close()
    }
  } catch (cause) {
    await removeGraphFiles(tempPath)
    throw cause
  }

  // The old file's sidecars, if any, describe the graph being replaced, not the new one; clear them
  // before the rename so the new file never inherits a stale WAL/SHM pair.
  await rm(`${databasePath}-wal`, { force: true })
  await rm(`${databasePath}-shm`, { force: true })
  try {
    await renameWithRetry(tempPath, databasePath)
  } catch (error) {
    // The rename sat outside the build's cleanup, so a failed replace left a finished
    // multi-megabyte temp behind. Reproduced before this change.
    await removeGraphFiles(tempPath)
    throw error
  }
  // rename() only moves the main file; the temp name's own sidecars (should the driver have left any)
  // never travel with it and would otherwise linger under the temp name forever.
  await removeGraphFiles(tempPath)

  await writeStatusSummary(databasePath, input)
}

/** Write the prompt-time sidecar summarizing a graph that is already committed on disk. */
async function writeStatusSummary(databasePath: string, input: WriteInput): Promise<void> {
  await writeStatusFile(dirname(databasePath), {
    indexedAt: input.indexedAt,
    filesIndexed: input.files.length,
    filesMinified: input.filesMinified,
    nodeCount: input.nodes.length,
    edgeCount: input.edges.length,
    unresolvedCount: input.unresolved.length,
    unresolvedLikelyInternalCount: input.unresolved.filter(ref => !ref.likelyExternal).length,
    ...input.engine === undefined ? {} : { engine: input.engine },
  })
}

type RawRow = Record<string, unknown>

function sameValues(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function nodeValues(node: GraphNode): unknown[] {
  return [
    node.id, node.kind, node.name, node.qualifiedName, node.filePath, node.language,
    node.startLine, node.endLine, node.startColumn, node.endColumn,
    node.docstring ?? null, node.signature ?? null, node.visibility ?? null,
    node.isExported ? 1 : 0, node.isAsync ? 1 : 0, node.isStatic ? 1 : 0, node.isAbstract ? 1 : 0,
    JSON.stringify(node.decorators ?? []), JSON.stringify(node.typeParameters ?? []), node.updatedAt,
  ]
}

function storedNode(row: RawRow): unknown[] {
  return [
    row['id'], row['kind'], row['name'], row['qualified_name'], row['file_path'], row['language'],
    row['start_line'], row['end_line'], row['start_column'], row['end_column'],
    row['docstring'], row['signature'], row['visibility'], row['is_exported'], row['is_async'],
    row['is_static'], row['is_abstract'], row['decorators'], row['type_parameters'], row['updated_at'],
  ]
}

function edgeValues(edge: GraphEdge): unknown[] {
  return [edge.source, edge.target, edge.kind, edge.line ?? null, edge.col ?? null, edge.provenance ?? null, edge.metadata === undefined ? null : JSON.stringify(edge.metadata)]
}
function storedEdge(row: RawRow): unknown[] {
  return [row['source'], row['target'], row['kind'], row['line'], row['col'], row['provenance'], row['metadata']]
}
function unresolvedValues(ref: UnresolvedRef): unknown[] {
  return [ref.source, ref.filePath, ref.calleeName, ref.line ?? null, ref.col ?? null, ref.likelyExternal ? 1 : 0]
}
function storedUnresolved(row: RawRow): unknown[] {
  return [row['source'], row['file_path'], row['callee_name'], row['line'], row['col'], row['likely_external']]
}
interface GapValue {
  readonly kind: string
  readonly filePath: string
  readonly detail: string
  readonly line?: number | null
  readonly symbol?: string | null
  readonly database: string
  readonly dialect: string
}
function gapValues(gap: GapValue): unknown[] {
  return [gap.kind, gap.filePath, gap.detail, gap.line ?? null, gap.symbol ?? null, gap.database, gap.dialect]
}
function storedGap(row: RawRow): unknown[] {
  return [row['kind'], row['file_path'], row['detail'], row['line'], row['symbol'], row['database'], row['dialect']]
}

/** Record the counters and grouped summaries used by status/unresolved for this newly committed graph. */
function writeGraphStats(db: DatabaseSync, input: WriteInput): void {
  const issueTotals: Record<string, number> = {}
  const issueByKey = new Map<string, StructgraphFileIssue>()
  for (const issue of input.issues ?? []) issueByKey.set(JSON.stringify([issue.path, issue.reason]), issue)
  for (const issue of issueByKey.values()) issueTotals[issue.reason] = (issueTotals[issue.reason] ?? 0) + 1
  const sortedIssues: Record<string, number> = {}
  for (const key of Object.keys(issueTotals).sort()) sortedIssues[key] = issueTotals[key]!
  const languageTotals = new Map<string, number>()
  for (const file of input.files) languageTotals.set(file.language, (languageTotals.get(file.language) ?? 0) + 1)
  const languages = [...languageTotals].map(([language, fileCount]) => ({ language, fileCount }))
    .sort((a, b) => b.fileCount - a.fileCount || (a.language < b.language ? -1 : a.language > b.language ? 1 : 0))
  const unresolvedLikelyInternal = input.unresolved.filter(ref => !ref.likelyExternal).length
  const indexedAt = input.files.length === 0 ? null : input.indexedAt
  db.prepare('DELETE FROM sg_graph_stats').run()
  db.prepare('INSERT INTO sg_graph_stats (id, nodes, edges, files, indexed_at, unresolved_total, unresolved_likely_internal, file_issue_total, file_issue_counts, language_counts) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    input.nodes.length, input.edges.length, input.files.length, indexedAt,
    input.unresolved.length, unresolvedLikelyInternal, issueByKey.size,
    JSON.stringify(sortedIssues), JSON.stringify(languages),
  )
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
  return message.includes('database is locked') || message.includes('database is busy') || message.includes('database table is locked')
}

/** Set an AUTOINCREMENT counter explicitly after replacing a sequence's tail. */
function setSequence(db: DatabaseSync, table: string, length: number): void {
  if (length === 0) {
    db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(table)
    return
  }
  const changed = db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(length, table)
  if (Number(changed.changes) === 0) db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, length)
}

/** Only a database carrying every marker of this writer's large-graph layout may be diffed in place. */
function isIncrementalTarget(db: DatabaseSync): boolean {
  const objects = new Set((db.prepare('SELECT type, name FROM sqlite_master').all() as RawRow[])
    .map(row => String(row['type']) + ':' + String(row['name'])))
  if (!REQUIRED_INCREMENTAL_TABLES.every(name => objects.has('table:' + name))) return false
  if (!REQUIRED_INCREMENTAL_TRIGGERS.every(name => objects.has('trigger:' + name))) return false
  if (!REQUIRED_INCREMENTAL_INDEXES.every(name => objects.has('index:' + name))) return false
  const version = db.prepare('SELECT MAX(version) AS version FROM schema_versions').get() as RawRow | undefined
  if (version?.['version'] !== SCHEMA_VERSION) return false
  const stats = db.prepare('SELECT count(*) AS count FROM sg_graph_stats').get() as RawRow | undefined
  return stats?.['count'] === 1
}

interface SequencedRow { readonly values: unknown[] }

/**
 * Update a large graph written by this writer in one transaction. A return of false means no row was
 * changed because the existing file is absent, foreign, older, small, or has a non-dense sequence;
 * the caller then performs the normal full temp-file build. Errors after validation roll back and
 * propagate, preserving the old graph (a transient reader lock falls back to the full path instead).
 */
async function tryIncrementalWrite(databasePath: string, input: WriteInput): Promise<boolean> {
  if (!shouldCreateSecondaryIndexes(input.nodes.length, input.edges.length)) return false
  try {
    if (!(await stat(databasePath)).isFile()) return false
  } catch { return false }
  let db: DatabaseSync
  try { db = new DatabaseSync(databasePath) } catch { return false }
  let begun = false
  let validated = false
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    begun = true
    if (!isIncrementalTarget(db)) {
      db.exec('ROLLBACK'); begun = false; return false
    }
    if (new Set(input.nodes.map(node => node.id)).size !== input.nodes.length
      || new Set(input.files.map(file => file.path)).size !== input.files.length) {
      db.exec('ROLLBACK'); begun = false; return false
    }

    const oldNodes = new Map<string, { values: unknown[]; raw: RawRow }>()
    for (const raw of db.prepare('SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators, type_parameters, updated_at FROM nodes').all() as RawRow[]) {
      oldNodes.set(String(raw['id']), { values: storedNode(raw), raw })
    }
    const newNodes = new Map<string, unknown[]>()
    for (const node of input.nodes) newNodes.set(node.id, nodeValues(node))

    const readSequence = (table: string, columns: string, stored: (row: RawRow) => unknown[]): SequencedRow[] | null => {
      const rows = db.prepare('SELECT id, ' + columns + ' FROM ' + table + ' ORDER BY id').all() as RawRow[]
      const result: SequencedRow[] = []
      for (let index = 0; index < rows.length; index += 1) {
        if (rows[index]!['id'] !== index + 1) return null
        result.push({ values: stored(rows[index]!) })
      }
      return result
    }
    const oldEdges = readSequence('edges', 'source, target, kind, line, col, provenance, metadata', storedEdge)
    const oldUnresolved = readSequence('unresolved_refs', 'source, file_path, callee_name, line, col, likely_external', storedUnresolved)
    const oldGaps = readSequence('data_gaps', 'kind, file_path, detail, line, symbol, database, dialect', storedGap)
    if (oldEdges === null || oldUnresolved === null || oldGaps === null) {
      db.exec('ROLLBACK'); begun = false; return false
    }
    const newEdges = input.edges.map(edgeValues)
    const newUnresolved = input.unresolved.map(unresolvedValues)
    const newGaps = (input.dataGaps ?? []).map(gapValues)

    const oldFiles = new Map<string, RawRow>()
    for (const raw of db.prepare('SELECT path, content_hash, language, size, modified_at, indexed_at, node_count, errors FROM files').all() as RawRow[]) oldFiles.set(String(raw['path']), raw)
    const newFilePaths = new Set(input.files.map(file => file.path))
    const nodeCountByFile = new Map<string, number>()
    for (const node of input.nodes) {
      if (node.kind !== 'file') nodeCountByFile.set(node.filePath, (nodeCountByFile.get(node.filePath) ?? 0) + 1)
    }
    const issueByKey = new Map<string, StructgraphFileIssue>()
    for (const issue of input.issues ?? []) issueByKey.set(JSON.stringify([issue.path, issue.reason]), issue)
    const newTestNodes = new Set(input.nodes.filter(node => node.isTest === true).map(node => node.id))
    const newTestFiles = new Set(input.nodes.filter(node => node.kind === 'file' && node.isTest === true).map(node => node.filePath))

    // All reads and eligibility checks are done. Everything below is one atomic write transaction.
    validated = true

    const deleteNode = db.prepare('DELETE FROM nodes WHERE id = ?')
    for (const id of oldNodes.keys()) if (!newNodes.has(id)) deleteNode.run(id)
    const insertNode = db.prepare('INSERT INTO nodes (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract, decorators, type_parameters, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const updateNode = db.prepare('UPDATE nodes SET kind = ?, name = ?, qualified_name = ?, file_path = ?, language = ?, start_line = ?, end_line = ?, start_column = ?, end_column = ?, docstring = ?, signature = ?, visibility = ?, is_exported = ?, is_async = ?, is_static = ?, is_abstract = ?, decorators = ?, type_parameters = ?, updated_at = ? WHERE id = ?')
    for (const [id, values] of newNodes) {
      const old = oldNodes.get(id)
      if (old === undefined) insertNode.run(...values as never[])
      else if (!sameValues(old.values, values)) updateNode.run(...[...values.slice(1), values[0]] as never[])
    }

    const replaceTail = (table: string, columns: string, placeholders: string, oldRows: readonly SequencedRow[], newRows: readonly unknown[][]): void => {
      let prefix = 0
      while (prefix < oldRows.length && prefix < newRows.length && sameValues(oldRows[prefix]!.values, newRows[prefix]!)) prefix += 1
      if (prefix === oldRows.length && prefix === newRows.length) return
      db.prepare('DELETE FROM ' + table + ' WHERE id > ?').run(prefix)
      const insert = db.prepare('INSERT INTO ' + table + ' (id, ' + columns + ') VALUES (?, ' + placeholders + ')')
      for (let index = prefix; index < newRows.length; index += 1) insert.run(index + 1, ...newRows[index]! as never[])
      setSequence(db, table, newRows.length)
    }
    replaceTail('edges', 'source, target, kind, line, col, provenance, metadata', '?, ?, ?, ?, ?, ?, ?', oldEdges, newEdges)
    replaceTail('unresolved_refs', 'source, file_path, callee_name, line, col, likely_external', '?, ?, ?, ?, ?, ?', oldUnresolved, newUnresolved)
    replaceTail('data_gaps', 'kind, file_path, detail, line, symbol, database, dialect', '?, ?, ?, ?, ?, ?, ?', oldGaps, newGaps)

    const deleteFile = db.prepare('DELETE FROM files WHERE path = ?')
    for (const path of oldFiles.keys()) if (!newFilePaths.has(path)) deleteFile.run(path)
    const insertFile = db.prepare('INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count, errors) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    const updateFile = db.prepare('UPDATE files SET content_hash = ?, language = ?, size = ?, modified_at = ?, node_count = ?, indexed_at = ?, errors = NULL WHERE path = ?')
    for (const file of input.files) {
      const nodeCount = nodeCountByFile.get(file.path) ?? 0
      const old = oldFiles.get(file.path)
      if (old === undefined) {
        insertFile.run(file.path, file.contentHash, file.language, file.size, file.modifiedAt, input.indexedAt, nodeCount)
      } else if (old['content_hash'] !== file.contentHash || old['language'] !== file.language || old['size'] !== file.size
        || old['modified_at'] !== file.modifiedAt || old['node_count'] !== nodeCount || old['errors'] !== null) {
        updateFile.run(file.contentHash, file.language, file.size, file.modifiedAt, nodeCount, input.indexedAt, file.path)
      } else if (old['indexed_at'] !== input.indexedAt) {
        db.prepare('UPDATE files SET indexed_at = ? WHERE path = ?').run(input.indexedAt, file.path)
      }
    }

    db.prepare('DELETE FROM test_nodes').run()
    const markTestNode = db.prepare('INSERT OR IGNORE INTO test_nodes (node_id) VALUES (?)')
    for (const id of newTestNodes) markTestNode.run(id)
    db.prepare('DELETE FROM test_files').run()
    const markTestFile = db.prepare('INSERT OR IGNORE INTO test_files (path) VALUES (?)')
    for (const path of newTestFiles) markTestFile.run(path)

    db.prepare('DELETE FROM file_issues').run()
    const insertIssue = db.prepare('INSERT INTO file_issues (path, reason, detail, indexed) VALUES (?, ?, ?, ?)')
    for (const issue of issueByKey.values()) insertIssue.run(issue.path, issue.reason, issue.detail ?? null, issue.indexed ? 1 : 0)

    db.prepare('DELETE FROM schema_versions').run()
    db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)')
      .run(SCHEMA_VERSION, input.indexedAt, 'dsh-structgraph-tree-sitter')
    writeGraphStats(db, input)
    db.exec('COMMIT')
    begun = false
    return true
  } catch (error) {
    if (begun) {
      try { db.exec('ROLLBACK') } catch { /* the transaction may already be gone */ }
    }
    if (!validated || isBusyError(error)) return false
    throw error
  } finally {
    try { db.close() } catch { /* closed after a failed open/commit */ }
  }
}

/**
 * Replace one JSON document atomically: serialize to a unique staging file beside `target`, then
 * `rename` it over `target`.
 *
 * The staging name is unique (`pid` plus a random UUID) and lives in the target's own directory, for
 * two reasons. Two runs on one workspace are allowed to overlap — a session-start build and an
 * explicit `structgraph_index`, or a watcher rebuild — and a shared fixed-name `.tmp` makes the loser's
 * `rename` fail with ENOENT after the winner moved it, turning a harmless duplicate run into a failed
 * call. Same-directory is what makes the `rename` atomic: it is a metadata operation on one
 * filesystem, so a reader sees either the previous document or the new one, never a half-written one.
 * @param target - absolute path of the file to replace.
 * @param value - the value to serialize as JSON.
 */
export async function writeJsonAtomically(target: string, value: unknown): Promise<void> {
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(temp, JSON.stringify(value))
  await renameWithRetry(temp, target)
}

/**
 * Write the prompt-time status sidecar beside the graph, replacing it atomically.
 *
 * Deliberately after the graph's own rename: a reader that sees this file can trust that the graph it
 * summarizes is already in place, which is what lets a prompt line report "336 files, built 12s ago"
 * without opening SQLite on every model request.
 * @param directory - the selected graph directory (`.structgraph`, or `.codegraph` for legacy workspaces).
 * @param status - this run's summary.
 */
async function writeStatusFile(directory: string, status: IndexStatusFile): Promise<void> {
  await writeJsonAtomically(join(directory, INDEX_STATUS_FILENAME), status)
}
