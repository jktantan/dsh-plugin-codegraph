/**
 * Schema-v4 database writer: create the on-disk tables `@jktantan/dsh-plugin-structgraph-sqlite` reads —
 * verbatim in structure, so the store and the external `codegraph` CLI stay able to open what this
 * package writes — and insert one indexing run's resolved graph.
 *
 * Writing replaces whatever was at the path: an indexing run is a full rebuild, not an incremental
 * update. The new graph is built on a same-directory temporary file and `rename`d into place, so a
 * reader opening `databasePath` at any point either sees the complete previous graph or the complete
 * new one — never a window where the file exists with a fresh, empty schema and no rows yet, which a
 * naive "delete then recreate" leaves open between `CREATE TABLE` and the first `COMMIT`.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/schema
 */

import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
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
 * DDL for every table this package writes. Structurally identical to the subset
 * `dsh-structgraph-sqlite` reads, plus `unresolved_refs` for the store's unresolved-reference
 * operation and for inspecting an indexing run's conservative gaps on disk.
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
  return withGraphLock(dirname(databasePath), () => writeGraphUnlocked(databasePath, input))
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
      }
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
