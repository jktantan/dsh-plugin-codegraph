// A schema-v4 knowledge graph built in a temp directory, so every test runs against the real
// on-disk format rather than a stand-in: the store's SQL, its FTS5 search, and its format-version
// gate are all exercised exactly as they are against an index the external indexer wrote.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { rootId as rootIdOf, rootLabels, scopeForRoots } from '@jktantan/dsh-plugin-codegraph-service'
import { DATABASE_RELATIVE_PATH } from '../src/database.ts'

/** The subset of schema v4 the store reads, verbatim in structure from the format it targets. */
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
CREATE TABLE test_nodes (node_id TEXT PRIMARY KEY);
CREATE TABLE test_files (path TEXT PRIMARY KEY);
CREATE TABLE file_issues (
  path TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', indexed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (path, reason));
CREATE VIRTUAL TABLE nodes_fts USING fts5(
  id, name, qualified_name, docstring, signature, content='nodes', content_rowid='rowid');
CREATE TRIGGER nodes_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
  VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
END;
`

/** One node to seed, with the columns a test cares about. */
interface SeedNode {
  id: string
  kind: string
  name: string
  qualifiedName?: string
  filePath: string
  language?: string
  startLine?: number
  endLine?: number
  /** Zero-based start column; defaults to 0. */
  startColumn?: number
  /** Zero-based end column; defaults to 0. */
  endColumn?: number
  signature?: string
  docstring?: string
  isExported?: boolean
  isTest?: boolean
}

/** One edge to seed. */
interface SeedEdge {
  source: string
  target: string
  kind: string
  line?: number
  /** Zero-based column of the site; defaults to 0 whenever a line was given. */
  column?: number
}

/** One indexed file to seed. */
interface SeedFile {
  path: string
  language?: string
  size?: number
  nodeCount?: number
  /** Source text written to disk alongside the graph, for the operations that read code. */
  text?: string
  /**
   * Epoch milliseconds to record as the index's `modified_at` for this file. Defaults to the real
   * on-disk mtime when `text` is given (so a freshly written seed file reads as fresh, not stale),
   * or to `10` when `text` is omitted, since a file with no `text` is never written to disk and is
   * therefore always "missing" from a staleness check's point of view regardless of this value.
   */
  modifiedAt?: number
  isTest?: boolean
}

/** One skipped/excluded/failed path recorded by an indexing run. */
interface SeedIssue {
  path: string
  reason: string
  detail?: string
  indexed?: boolean
}

/** What a seeded project contains. */
export interface Seed {
  nodes?: SeedNode[]
  edges?: SeedEdge[]
  files?: SeedFile[]
  issues?: SeedIssue[]
  /** Schema version to record; defaults to the supported one. */
  formatVersion?: number
}

/** Read-only view of a seed, so tests can pass literal fixtures declared `as const`. */
export type SeedInput = {
  readonly [K in keyof Seed]: Seed[K] extends readonly (infer T)[] | undefined ? readonly T[] | undefined : Seed[K]
}

/** Populate a fresh in-memory legacy-v4 database from a seed with resolved file timestamps. */
function populateGraph(db: DatabaseSync, seed: SeedInput): void {
  db.exec(SCHEMA)
  db.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)')
    .run(seed.formatVersion ?? 4, 1, 'test fixture')

  const insertNode = db.prepare(`INSERT INTO nodes
    (id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column,
     end_column, docstring, signature, visibility, is_exported, is_async, is_static, is_abstract,
     decorators, type_parameters, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, 0, 0, NULL, NULL, 1)`)
  for (const node of seed.nodes ?? []) {
    insertNode.run(
      node.id, node.kind, node.name, node.qualifiedName ?? node.name, node.filePath,
      node.language ?? 'typescript', node.startLine ?? 1, node.endLine ?? (node.startLine ?? 1) + 2,
      node.startColumn ?? 0, node.endColumn ?? 0,
      node.docstring ?? null, node.signature ?? null, node.isExported === true ? 1 : 0,
    )
  }

  const insertEdge = db.prepare('INSERT INTO edges (source, target, kind, line, col) VALUES (?, ?, ?, ?, ?)')
  for (const edge of seed.edges ?? []) {
    // A relationship the indexer could not place carries neither coordinate.
    insertEdge.run(edge.source, edge.target, edge.kind, edge.line ?? null,
      edge.column ?? (edge.line === undefined ? null : 0))
  }

  const insertTestNode = db.prepare('INSERT INTO test_nodes (node_id) VALUES (?)')
  for (const node of seed.nodes ?? []) {
    if (node.isTest === true) insertTestNode.run(node.id)
  }

  const insertFile = db.prepare(`INSERT INTO files
    (path, content_hash, language, size, modified_at, indexed_at, node_count)
    VALUES (?, 'hash', ?, ?, ?, 20, ?)`)
  const insertTestFile = db.prepare('INSERT INTO test_files (path) VALUES (?)')
  for (const file of seed.files ?? []) {
    insertFile.run(file.path, file.language ?? 'typescript', file.size ?? 100, file.modifiedAt ?? 10, file.nodeCount ?? 0)
    if (file.isTest === true) insertTestFile.run(file.path)
  }

  const insertIssue = db.prepare('INSERT INTO file_issues (path, reason, detail, indexed) VALUES (?, ?, ?, ?)')
  for (const issue of seed.issues ?? []) {
    insertIssue.run(issue.path, issue.reason, issue.detail ?? '', issue.indexed === true ? 1 : 0)
  }
}

/** Write any source files a fixture needs and resolve the mtimes its database rows must record. */
async function resolveSourceFiles(root: string, seed: SeedInput): Promise<SeedInput> {
  const files = seed.files ?? []
  if (!files.some(file => file.text !== undefined)) return seed
  const resolved: SeedFile[] = []
  for (const file of files) {
    if (file.text === undefined) {
      resolved.push(file)
      continue
    }
    const absolute = join(root, file.path)
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, file.text)
    let modifiedAt = file.modifiedAt
    // Ceiling rather than rounding: the index's own `modified_at` must be at or after the real
    // mtime it captured, or a fractional-millisecond mtime rounded down would read back as newer
    // than what the index recorded and register as a false-positive stale file.
    if (modifiedAt === undefined) modifiedAt = Math.ceil((await stat(absolute)).mtimeMs)
    resolved.push({ ...file, modifiedAt })
  }
  return { ...seed, files: resolved }
}

async function materializeGraph(root: string, seed: SeedInput, flag: 'w' | 'wx'): Promise<void> {
  await mkdir(join(root, '.codegraph'), { recursive: true })
  const path = join(root, DATABASE_RELATIVE_PATH)
  if (flag === 'w') {
    // A fresh file, distinct from whatever (if anything) was at this path before: this is the fixture's
    // stand-in for a real indexing run replacing the graph, which is what the tests using this on an
    // already-seeded root want to exercise.
    await rm(path, { force: true })
    await rm(`${path}-wal`, { force: true })
    await rm(`${path}-shm`, { force: true })
  }
  const resolved = await resolveSourceFiles(root, seed)
  const bytes = await graphTemplate(resolved)
  await writeFile(path, bytes, { flag })
}

/**
 * Write (or overwrite) a schema-v4 graph and its source files at an existing project root. Used both
 * by {@link seedProject} for a fresh temp directory and directly by tests that need to replace the
 * graph at a root that already has one — e.g. to exercise a store's reaction to the file being swapped
 * out from under a connection it already opened.
 * @param root - an existing project root; `.codegraph/codegraph.db` there is replaced.
 * @param seed - the graph and files to write.
 */
export async function writeGraphAt(root: string, seed: SeedInput): Promise<void> {
  await materializeGraph(root, seed, 'w')
}

/**
 * A seeded graph contains only schema and rows, so each distinct graph is built once in memory
 * and copied as bytes into every fixture. The serialized bytes are never opened as a live database:
 * every caller gets a fresh independent file, so table drops, writes and optimizer state in one
 * test cannot leak into another. Callers with source files resolve their mtime before lookup.
 */
const templateCache = new Map<string, Uint8Array>()
const TEMPLATE_CACHE_LIMIT = 32

async function graphTemplate(seed: SeedInput): Promise<Uint8Array> {
  const key = JSON.stringify(seed)
  const cached = templateCache.get(key)
  if (cached !== undefined) {
    // Refresh insertion order so the shared fixtures stay resident alongside one-off inline seeds.
    templateCache.delete(key)
    templateCache.set(key, cached)
    return cached
  }
  // VACUUM INTO is available on every supported Node version (unlike newer DatabaseSync helpers),
  // and gives a compact, self-contained legacy-v4 image that readFile can retain in memory.
  const staging = await mkdtemp(join(tmpdir(), 'dsh-codegraph-template-'))
  try {
    const templatePath = join(staging, 'graph.db')
    const db = new DatabaseSync(':memory:')
    try {
      populateGraph(db, seed)
      db.exec(`VACUUM INTO '${templatePath.replaceAll("'", "''")}'`)
    } finally {
      db.close()
    }
    const bytes = await readFile(templatePath)
    templateCache.set(key, bytes)
    if (templateCache.size > TEMPLATE_CACHE_LIMIT) {
      const oldest = templateCache.keys().next().value
      if (oldest !== undefined) templateCache.delete(oldest)
    }
    return bytes
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/**
 * Create a project directory holding a schema-v4 graph and its source files.
 * @param seed - the graph and files to write.
 * @returns the absolute project root.
 */
export async function seedProject(seed: SeedInput): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codegraph-'))
  await materializeGraph(root, seed, 'wx')
  return root
}

/**
 * The root stamp the legacy v4 read-only adapter attaches to every projected row.
 * @param root - the project root the fixture graph lives in.
 */
export function legacyRootStamp(root: string): { rootId: string; rootLabel: string } {
  const scope = scopeForRoots([root], '')
  const path = scope.roots[0]!
  const rootId = rootIdOf(path)
  return { rootId, rootLabel: rootLabels([{ rootId, path }]).get(rootId) ?? path }
}

/**
 * The exact scope report a single-root legacy v4 graph returns with every query result.
 * @param root - the project root the fixture graph lives in.
 * @param filesIndexed - how many file rows the fixture graph holds.
 */
export function legacyScope(root: string, filesIndexed: number): Record<string, unknown> {
  const scope = scopeForRoots([root], '')
  const path = scope.roots[0]!
  const rootId = rootIdOf(path)
  const label = rootLabels([{ rootId, path }]).get(rootId) ?? path
  return {
    kind: 'graph',
    graphId: scope.graphId,
    legacy: true,
    roots: [{ rootId, label, path, coverage: 'indexed', filesIndexed }],
    partial: false,
  }
}
