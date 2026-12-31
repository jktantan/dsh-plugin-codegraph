// Large graphs carry optional query accelerators: a trigram index for ASCII substring search,
// aggregate stats for status/unresolved/overview, and expression indexes for unresolved scopes.
// These tests pin their results against the original scans on the very same graph, and verify
// every fallback (missing/invalid stats, missing trigram, older v4 without any accelerator).
// The fixture writes one unified schema-v5 graph under an explicit store directory.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { rootId as workspaceRootId, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import { writeGraph } from '../../tree-sitter/src/schema.ts'
import type { WriteInput } from '../../tree-sitter/src/schema.ts'
import type { GraphEdge, GraphNode } from '../../tree-sitter/src/resolve.ts'
import { openUnifiedGraph } from '../src/database.ts'
import { overview, search, status, unresolved } from '../src/queries.ts'

const NOW = 1700000000000
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codegraph-accelerators-'))
  roots.push(root)
  return root
}

function handNode(id: string, name: string, filePath: string, overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id, kind: 'function', name, qualifiedName: filePath + '::' + name, filePath,
    language: filePath.endsWith('.py') ? 'python' : 'typescript',
    startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, isExported: false, isAsync: false,
    isStatic: false, isAbstract: false, visibility: null, signature: null, docstring: null,
    typeParameters: [], decorators: ['pure'], updatedAt: NOW, isTest: false,
    ...overrides,
  }
}

function makeFile(rootId: string, path: string, language: string, index: number): WriteInput['files'][number] {
  return {
    rootId, path, language, size: 100 + index, modifiedAt: NOW + index, contentHash: 'hash-' + index,
  }
}

function makeInput(root: string): WriteInput {
  const scope = scopeForRoots([root], join(root, '.store'))
  const rootId = workspaceRootId(scope.roots[0]!)
  const prefix = rootId + ':'
  const specs = [
    ['src/app.ts', 'typescript'], ['src/widgets.ts', 'typescript'],
    ['src/deep/module.ts', 'typescript'], ['src/dir42/a.ts', 'javascript'],
    ['src/dir42/b.ts', 'javascript'], ['src/dir42/nested/c.ts', 'typescript'],
    ['src/dir42x/c.ts', 'typescript'], ['src/dir420/d.ts', 'typescript'],
    ['src/filler.ts', 'python'], ['src/empty.ts', 'javascript'],
  ] as const
  const files = specs.map(([path, language], index) => makeFile(rootId, path, language, index))
  const filler = Array.from({ length: 1000 }, (_, index) => {
    const suffix = String(index).padStart(3, '0')
    return handNode('filler-' + suffix, 'filler_symbol_' + suffix, 'src/filler.ts', {
      startLine: index + 1, endLine: index + 1, isExported: index % 10 === 0, language: 'python',
    })
  })
  // Keep the broad 'symbol' search above the trigram candidate limit so this fixture exercises the
  // bounded-probe fallback to a sequential LIKE scan as well as the selective trigram path. These
  // are TypeScript so the 'broad-python' expectation stays unchanged.
  const overflow = Array.from({ length: 1200 }, (_, index) => {
    let letters = ''
    for (let n = index, digit = 0; digit < 4; digit++, n = Math.floor(n / 26)) {
      letters = String.fromCharCode(97 + n % 26) + letters
    }
    // Letters only: unicode61 splits a letter/digit boundary and would make these tokens match the
    // '100' prefix search. Starting with q keeps them clear of every other FTS prefix in the suite.
    // The id is indexed by FTS too, so it must avoid that numeric prefix as well.
    return handNode('overflow-q' + letters, 'overflow_symbol_q' + letters, 'src/filler.ts', {
      startLine: index + 1, endLine: index + 1, language: 'typescript',
    })
  })
  const handcrafted: GraphNode[] = [
    handNode('handle-widget', 'handleWidget', 'src/app.ts', {
      signature: 'function handleWidget(): void',
      docstring: 'Entry point with uniqueDocstringToken inside.', isExported: true, startLine: 10,
    }),
    handNode('handle-factory', 'handleWidgetFactory', 'src/app.ts', { startLine: 20 }),
    handNode('handle-docs', 'handleWidgetDocs', 'src/app.ts', {
      docstring: 'Explains uniqueDocstringToken usage.', signature: 'function handleWidgetDocs(): void', startLine: 30,
    }),
    handNode('widget-class', 'handleWidgetClass', 'src/widgets.ts', { kind: 'class', isExported: true }),
    handNode('widget-percent', 'Widget_100%', 'src/widgets.ts'),
    handNode('widget-decoy', 'Widget_100x', 'src/widgets.ts'),
    handNode('widget-loader', 'widget_loader', 'src/widgets.ts'),
    handNode('literal-marker', 'literal%_%marker', 'src/widgets.ts'),
    handNode('backslash', 'C:\\path\\to\\file', 'src/app.ts'),
    handNode('slash', 'path/to/file', 'src/app.ts'),
    handNode('quote', 'quote"name', 'src/app.ts'),
    handNode('cafe-lower', 'caféRenderer', 'src/widgets.ts'),
    handNode('cafe-upper', 'CAFÉRenderer', 'src/widgets.ts'),
    handNode('cjk', '日本語検索', 'src/deep/module.ts'),
    handNode('ab', 'ab', 'src/app.ts'),
    handNode('abc', 'abc', 'src/app.ts'),
    handNode('abc-upper', 'ABC', 'src/app.ts'),
    handNode('dashes', 'node-with-dashes', 'src/deep/module.ts'),
    handNode('spaces', 'space separated symbol', 'src/deep/module.ts'),
    handNode('underscores', 'alpha_beta_gamma', 'src/deep/module.ts'),
    handNode('signature-holder', 'uniqueSignatureHolder', 'src/deep/module.ts', {
      signature: 'function uniqueSignatureToken(): void',
    }),
    handNode('qualified-holder', 'qualifiedHolder', 'src/deep/module.ts', {
      qualifiedName: 'src/deep/module.ts::deep_qualified_entry',
    }),
    handNode('doc-only', 'docOnlySymbol', 'src/deep/module.ts', {
      docstring: 'secretDocToken appears only in documentation',
    }),
    handNode('sig-only', 'sigOnlySymbol', 'src/deep/module.ts', {
      signature: 'function secretSignatureToken(): void',
    }),
  ]
  const baseEdges: GraphEdge[] = [
    { source: 'handle-factory', target: 'handle-widget', kind: 'calls', line: 5, col: 2, provenance: 'tree-sitter' },
    { source: 'handle-widget', target: 'widget-class', kind: 'references', line: 6, col: 3, provenance: 'tree-sitter' },
    { source: 'handle-docs', target: 'handle-widget', kind: 'references', provenance: 'tree-sitter' },
    { source: 'handle-factory', target: 'widget-loader', kind: 'calls', provenance: 'tree-sitter' },
  ]
  const edges = baseEdges.map(edge => ({ ...edge, source: prefix + edge.source, target: prefix + edge.target }))
  const unresolved = Array.from({ length: 30 }, (_, index) => ({
    source: 'handle-widget', filePath: 'src/filler.ts', calleeName: 'missing_filler_' + index,
    line: index + 1, col: index % 3, likelyExternal: index % 4 === 0,
  }))
  unresolved.push(
    { source: 'handle-widget', filePath: 'src/dir42/a.ts', calleeName: 'missingOne', line: 2, col: 1, likelyExternal: false },
    { source: 'handle-widget', filePath: 'src/dir42/b.ts', calleeName: 'missingTwo', line: 1, col: 0, likelyExternal: true },
    { source: 'handle-widget', filePath: 'src/dir42/nested/c.ts', calleeName: 'missingNested', line: 4, col: 2, likelyExternal: false },
    { source: 'handle-widget', filePath: 'src/dir42x/c.ts', calleeName: 'siblingX', line: 1, col: 0, likelyExternal: false },
    { source: 'handle-widget', filePath: 'src/dir420/d.ts', calleeName: 'prefixSibling', line: 1, col: 0, likelyExternal: true },
    { source: 'handle-widget', filePath: 'src/dir42', calleeName: 'exactEntry', line: 3, col: 0, likelyExternal: false },
  )
  return {
    graphId: scope.graphId,
    roots: [{ rootId, path: scope.roots[0]!, label: 'root', position: 0, available: true }],
    files,
    nodes: [...filler, ...overflow, ...handcrafted].map(node => ({ ...node, id: prefix + node.id, rootId })),
    edges,
    unresolved: unresolved.map(ref => ({ ...ref, rootId, source: prefix + ref.source })),
    filesMinified: files.slice(0, 5).map(file => ({ rootId, path: file.path })),
    indexedAt: NOW,
    issues: [
      { path: 'src/app.ts', reason: 'parse_error' as const, detail: 'first detail', indexed: true },
      { path: 'dist/app.min.js', reason: 'minified' as const, detail: 'generated file', indexed: false },
      { path: 'src/app.ts', reason: 'parse_error' as const, detail: 'last detail wins', indexed: true },
    ].map(issue => ({ ...issue, rootId })),
    dataGaps: [],
  }
}

interface SearchCase {
  label: string
  query: string
  limit: number
  kind?: string
  language?: string
  path?: string
}

const SEARCH_CASES: readonly SearchCase[] = [
  { label: 'case-fold', query: 'handlewidget', limit: 20 },
  { label: 'exact-case', query: 'handleWidget', limit: 20 },
  { label: 'broad', query: 'symbol', limit: 20 },
  { label: 'percent-100', query: '100%', limit: 20 },
  { label: 'percent-underscore', query: '%_%', limit: 20 },
  { label: 'underscore', query: 'alpha_beta_gamma', limit: 20 },
  { label: 'backslash', query: 'C:\\path\\to\\file', limit: 20 },
  { label: 'slash', query: 'path/to/file', limit: 20 },
  { label: 'quote', query: 'quote"name', limit: 20 },
  { label: 'unicode-lower', query: 'caférenderer', limit: 20 },
  { label: 'unicode-accent', query: 'café', limit: 20 },
  { label: 'unicode-upper', query: 'CAFÉRenderer', limit: 20 },
  { label: 'cjk', query: '日本語', limit: 20 },
  { label: 'short-ab', query: 'ab', limit: 50 },
  { label: 'short-a', query: 'a', limit: 20 },
  { label: 'dashes', query: 'node-with-dashes', limit: 20 },
  { label: 'spaces', query: 'space separated symbol', limit: 20 },
  { label: 'docstring', query: 'uniqueDocstringToken', limit: 20 },
  { label: 'doc-secret', query: 'secretDocToken', limit: 20 },
  { label: 'signature-secret', query: 'secretSignatureToken', limit: 20 },
  { label: 'qualified-only', query: 'deep_qualified_entry', limit: 20 },
  { label: 'no-match', query: 'zzz_nonexistent', limit: 20 },
  { label: 'literal-marker', query: 'literal%_%marker', limit: 20 },
  { label: 'filter-kind-class', query: 'handlewidget', kind: 'class', limit: 20 },
  { label: 'filter-kind-function', query: 'handlewidget', kind: 'function', limit: 20 },
  { label: 'filter-language-js', query: 'handlewidget', language: 'javascript', limit: 20 },
  { label: 'filter-language-ts', query: 'handlewidget', language: 'typescript', limit: 20 },
  { label: 'filter-path-widgets', query: 'widget', path: 'src/widgets.ts', limit: 20 },
  { label: 'filter-path-prefix', query: 'widget', path: 'src/widget', limit: 20 },
  { label: 'broad-python', query: 'symbol', kind: 'function', language: 'python', limit: 15 },
]

function readSnapshot(root: string, scope: ReturnType<typeof scopeForRoots>) {
  const databasePath = workspaceGraphPaths(scope.storeDir, scope.graphId).database
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const at = { scope }
    const searches = SEARCH_CASES.map(({ label, ...request }) => ({
      label, result: search(db, { operation: 'search', ...at, ...request }),
    }))
    return {
      status: status(db, root, 100, scope),
      overview: overview(db, { operation: 'overview', ...at, limit: 5 }),
      searches,
      unresolved: {
        all: unresolved(db, { operation: 'unresolved', ...at, limit: 200 }),
        dir: unresolved(db, { operation: 'unresolved', ...at, path: 'src/dir42', limit: 20 }),
        dirSlash: unresolved(db, { operation: 'unresolved', ...at, path: 'src/dir42/', limit: 20 }),
        dirSiblingX: unresolved(db, { operation: 'unresolved', ...at, path: 'src/dir42x', limit: 20 }),
        dirSiblingDigits: unresolved(db, { operation: 'unresolved', ...at, path: 'src/dir420', limit: 20 }),
        dirCaseFold: unresolved(db, { operation: 'unresolved', ...at, path: 'SRC/DIR42', limit: 20 }),
        exact: unresolved(db, { operation: 'unresolved', ...at, path: 'src/dir42/a.ts', limit: 20 }),
      },
    }
  } finally { db.close() }
}

type Snapshot = ReturnType<typeof readSnapshot>

function found(snapshot: Snapshot, label: string): Snapshot['searches'][number]['result'] {
  const entry = snapshot.searches.find(candidate => candidate.label === label)
  if (entry === undefined) throw new Error('missing search case ' + label)
  return entry.result
}

function names(snapshot: Snapshot, label: string): string[] {
  return found(snapshot, label).nodes.map(node => node.name)
}

describe('large-graph query accelerators', () => {
  it('indexes ASCII substrings, aggregates and unresolved scopes with results identical to scans', async () => {
    const root = await newRoot()
    const scope = scopeForRoots([root], join(root, '.store'))
    const databasePath = workspaceGraphPaths(scope.storeDir, scope.graphId).database
    const input = makeInput(root)
    await writeGraph(databasePath, input)
    openUnifiedGraph(scope).close()
    const raw = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const tableCount = raw.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'nodes_trigram'").get() as { c: number }
      expect(tableCount.c).toBe(1)
      const unresolvedIndexes = raw.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'index' AND name IN ('idx_unresolved_order', 'idx_unresolved_scope_order')").get() as { c: number }
      expect(unresolvedIndexes.c).toBe(2)
      const row = raw.prepare('SELECT * FROM sg_graph_stats').get() as {
        nodes: number; edges: number; files: number; indexed_at: number; unresolved_total: number;
        unresolved_likely_internal: number; file_issue_total: number; file_issue_counts: string; language_counts: string
      }
      expect(row.nodes).toBe(input.nodes.length)
      expect(row.edges).toBe(4)
      expect(row.files).toBe(10)
      expect(row.indexed_at).toBe(NOW)
      expect(row.unresolved_total).toBe(36)
      expect(row.unresolved_likely_internal).toBe(26)
      expect(row.file_issue_total).toBe(2)
      expect(JSON.parse(row.file_issue_counts)).toEqual({ minified: 1, parse_error: 1 })
      expect(JSON.parse(row.language_counts)).toEqual([
        { language: 'typescript', fileCount: 6 },
        { language: 'javascript', fileCount: 3 },
        { language: 'python', fileCount: 1 },
      ])
    } finally { raw.close() }

    const accelerated = readSnapshot(root, scope)
    expect(accelerated.status).toMatchObject({
      kind: 'status', projectRoot: root, fileCount: 10, nodeCount: input.nodes.length, edgeCount: 4,
      languages: [
        { language: 'typescript', fileCount: 6 },
        { language: 'javascript', fileCount: 3 },
        { language: 'python', fileCount: 1 },
      ],
      formatVersion: 5, indexedAt: NOW, fileIssueCount: 2,
      fileIssueCounts: { minified: 1, parse_error: 1 }, staleFileCount: 10,
    })
    expect(accelerated.overview).toMatchObject({
      kind: 'overview', graphFiles: 10, graphNodes: input.nodes.length, graphEdges: 4,
      unresolvedTotal: 36, unresolvedLikelyInternal: 26, moduleTotal: 1, hubTotal: input.nodes.length,
    })
    expect(names(accelerated, 'case-fold').sort()).toEqual(['handleWidget', 'handleWidgetClass', 'handleWidgetDocs', 'handleWidgetFactory'])
    // Widget_100% and Widget_100x share file and line; node id is the deterministic final tie-break.
    expect(names(accelerated, 'percent-100')).toEqual(['filler_symbol_100', 'Widget_100x', 'Widget_100%'])
    expect(names(accelerated, 'percent-underscore')).toEqual(['literal%_%marker'])
    expect(names(accelerated, 'literal-marker')).toEqual(['literal%_%marker'])
    expect(names(accelerated, 'underscore')).toEqual(['alpha_beta_gamma'])
    expect(names(accelerated, 'backslash')).toEqual(['C:\\path\\to\\file'])
    expect(names(accelerated, 'slash')).toEqual(['path/to/file', 'C:\\path\\to\\file'])
    expect(names(accelerated, 'quote')).toEqual(['quote"name'])
    // FTS token folding is Unicode-aware and already returned both spellings before this change;
    // only the new trigram branch is restricted to ASCII and rechecked with the original LIKE.
    expect(names(accelerated, 'unicode-lower')).toEqual(['caféRenderer', 'CAFÉRenderer'])
    expect(names(accelerated, 'unicode-accent')).toEqual(['caféRenderer', 'CAFÉRenderer'])
    expect(names(accelerated, 'unicode-upper')).toEqual(['CAFÉRenderer', 'caféRenderer'])
    expect(names(accelerated, 'cjk')).toEqual(['日本語検索'])
    expect(names(accelerated, 'doc-secret')).toEqual(['docOnlySymbol'])
    expect(names(accelerated, 'signature-secret')).toEqual(['sigOnlySymbol'])
    expect(names(accelerated, 'qualified-only')).toEqual(['qualifiedHolder'])
    expect(names(accelerated, 'docstring')).toContain('handleWidget')
    expect(names(accelerated, 'docstring')).toContain('handleWidgetDocs')
    expect(found(accelerated, 'no-match')).toMatchObject({ nodes: [], total: 0, truncated: false })
    expect(names(accelerated, 'filter-kind-class')).toEqual(['handleWidgetClass'])
    expect(names(accelerated, 'filter-kind-function').sort()).toEqual(['handleWidget', 'handleWidgetDocs', 'handleWidgetFactory'])
    expect(found(accelerated, 'filter-language-js')).toMatchObject({ nodes: [], total: 0 })
    expect(names(accelerated, 'filter-language-ts').sort()).toEqual(['handleWidget', 'handleWidgetClass', 'handleWidgetDocs', 'handleWidgetFactory'])
    expect(names(accelerated, 'filter-path-widgets').sort()).toEqual([
      'CAFÉRenderer', 'Widget_100%', 'Widget_100x', 'caféRenderer', 'handleWidgetClass', 'literal%_%marker', 'widget_loader',
    ])
    expect(found(accelerated, 'filter-path-prefix')).toMatchObject({ nodes: [], total: 0 })
    expect(found(accelerated, 'broad')).toMatchObject({ total: 2203, truncated: true })
    expect(found(accelerated, 'broad-python')).toMatchObject({ total: 1000, truncated: true })
    expect(names(accelerated, 'broad-python').every(name => name.startsWith('filler_symbol_'))).toBe(true)

    const all = accelerated.unresolved.all
    expect(all).toMatchObject({ total: 36, likelyInternalTotal: 26, truncated: false })
    expect(all.sites).toHaveLength(36)
    expect(accelerated.unresolved.dir).toMatchObject({ total: 4, likelyInternalTotal: 3, truncated: false })
    expect(accelerated.unresolved.dir.sites.map(site => site.name)).toEqual(['exactEntry', 'missingOne', 'missingNested', 'missingTwo'])
    expect(accelerated.unresolved.dirSlash).toEqual(accelerated.unresolved.dir)
    // The original equality term was case-sensitive while LIKE was ASCII-insensitive: an uppercase
    // scope with the old SQL matched descendants but not an exact lowercase file path.
    expect(accelerated.unresolved.dirCaseFold).toMatchObject({ total: 3, likelyInternalTotal: 2 })
    expect(accelerated.unresolved.dirCaseFold.sites.map(site => site.name)).toEqual(['missingOne', 'missingNested', 'missingTwo'])
    expect(accelerated.unresolved.dirSiblingX).toMatchObject({ total: 1, likelyInternalTotal: 1 })
    expect(accelerated.unresolved.dirSiblingX.sites.map(site => site.name)).toEqual(['siblingX'])
    expect(accelerated.unresolved.dirSiblingDigits).toMatchObject({ total: 1, likelyInternalTotal: 0 })
    expect(accelerated.unresolved.exact).toMatchObject({ total: 1, likelyInternalTotal: 1 })
    expect(accelerated.unresolved.exact.sites.map(site => site.name)).toEqual(['missingOne'])

    // Search fetches one row past the requested page. A short or exactly full page resolves its total
    // from that probe; only evidence of extra rows pays for the full COUNT. The wrapper records
    // every prepared statement and row returned without changing query results.
    const telemetry = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const calls: Array<{ sql: string; rows: number }> = []
      const measured = {
        prepare(sql: string) {
          const statement = telemetry.prepare(sql)
          return {
            all(...params: unknown[]) {
              const got = statement.all(...params as never[]) as unknown[]
              calls.push({ sql, rows: got.length })
              return got
            },
            get(...params: unknown[]) {
              const got = statement.get(...params as never[])
              calls.push({ sql, rows: got === undefined ? 0 : 1 })
              return got
            },
          }
        },
      } as unknown as DatabaseSync
      const measure = (request: { query: string; limit: number; kind?: string; language?: string }) => {
        calls.length = 0
        const result = search(measured, { operation: 'search', scope, ...request })
        return { result, sql: calls.map(call => call.sql) }
      }
      const countSql = (sql: readonly string[]) => sql.filter(text => text.includes('SELECT count(*) AS total')).length
      const single = measure({ query: 'underscore', limit: 1 })
      expect(single.result).toMatchObject({ total: 1, truncated: false })
      expect(single.result.nodes).toHaveLength(1)
      expect(countSql(single.sql)).toBe(0)
      const short = measure({ query: 'underscore', limit: 5 })
      expect(short.result).toMatchObject({ total: 1, truncated: false })
      expect(countSql(short.sql)).toBe(0)
      const selective = measure({ query: 'handlewidget', limit: 20 })
      expect(selective.result).toMatchObject({ total: 4, truncated: false })
      expect(selective.sql.some(sql => sql.includes('nodes_trigram') && sql.includes('JOIN ('))).toBe(true)
      expect(countSql(selective.sql)).toBe(0)
      const selectivePage = measure({ query: 'handlewidget', limit: 1 })
      expect(selectivePage.result).toMatchObject({ total: 4, truncated: true })
      expect(selectivePage.result.nodes).toHaveLength(1)
      expect(countSql(selectivePage.sql)).toBe(1)
      // Broad inputs exceed the bounded trigram probe and stay on the sequential LIKE scan.
      const broadExact = measure({ query: 'symbol', kind: 'function', language: 'python', limit: 1000 })
      expect(broadExact.result).toMatchObject({ total: 1000, truncated: false })
      expect(broadExact.result.nodes).toHaveLength(1000)
      // The bounded probe still runs, but the page/count candidate scan must stay on the LIKE fallback.
      expect(broadExact.sql.some(sql => sql.includes('SELECT rowid AS rid FROM nodes_trigram'))).toBe(true)
      const broadPages = broadExact.sql.filter(sql => sql.includes('JOIN ('))
      expect(broadPages).toHaveLength(1)
      expect(broadPages.every(sql => !sql.includes('nodes_trigram'))).toBe(true)
      expect(countSql(broadExact.sql)).toBe(0)
      const broadPage = measure({ query: 'symbol', kind: 'function', language: 'python', limit: 999 })
      expect(broadPage.result).toMatchObject({ total: 1000, truncated: true })
      expect(broadPage.result.nodes).toHaveLength(999)
      expect(countSql(broadPage.sql)).toBe(1)
    } finally { telemetry.close() }

    // A malformed or inconsistent summary must never leak into an answer: every affected read falls
    // back to the original aggregate SQL while the trigram table is still present.
    const writer = new DatabaseSync(databasePath)
    try {
      for (const corrupt of [
        "UPDATE sg_graph_stats SET file_issue_counts = 'not json'",
        'UPDATE sg_graph_stats SET files = files + 1',
        'UPDATE sg_graph_stats SET unresolved_likely_internal = unresolved_total + 1',
      ]) {
        writer.exec(corrupt)
        expect(readSnapshot(root, scope)).toEqual(accelerated)
      }
      // Removing only the trigram structure must force LIKE/FTS scans without disturbing stats.
      writer.exec(`
        DROP TRIGGER nodes_trigram_ai; DROP TRIGGER nodes_trigram_au; DROP TRIGGER nodes_trigram_ad;
        DROP TABLE nodes_trigram;
      `)
    } finally { writer.close() }
    expect(readSnapshot(root, scope)).toEqual(accelerated)

    // Finally strip every optional structure to emulate an older schema-v4 graph: readers must keep
    // the same answers with only primary keys and the original FTS table/trigger.
    const legacy = new DatabaseSync(databasePath)
    try {
      legacy.exec('DROP TABLE sg_graph_stats')
      for (const index of [
        'idx_nodes_qualified_name', 'idx_nodes_name', 'idx_nodes_name_nocase', 'idx_nodes_file_line',
        'idx_edges_source_kind', 'idx_edges_target_kind', 'idx_unresolved_order', 'idx_unresolved_scope_order',
      ]) legacy.exec('DROP INDEX ' + index)
      legacy.exec('DROP TRIGGER nodes_au; DROP TRIGGER nodes_ad')
    } finally { legacy.close() }
    const legacyTelemetry = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const calls: string[] = []
      const measured = {
        prepare(sql: string) {
          const statement = legacyTelemetry.prepare(sql)
          return {
            all(...params: unknown[]) {
              calls.push(sql)
              return statement.all(...params as never[])
            },
            get(...params: unknown[]) {
              calls.push(sql)
              return statement.get(...params as never[])
            },
          }
        },
      } as unknown as DatabaseSync
      const hit = search(measured, { operation: 'search', scope, query: 'underscore', limit: 1 })
      expect(hit).toMatchObject({ total: 1, truncated: false })
      expect(calls.filter(sql => sql.includes('SELECT count(*) AS total'))).toHaveLength(0)
      calls.length = 0
      const full = search(measured, { operation: 'search', scope, query: 'symbol', kind: 'function', language: 'python', limit: 1000 })
      expect(full).toMatchObject({ total: 1000, truncated: false })
      expect(full.nodes).toHaveLength(1000)
      expect(calls.some(sql => sql.includes('nodes_trigram'))).toBe(false)
      expect(calls.filter(sql => sql.includes('SELECT count(*) AS total'))).toHaveLength(0)
    } finally { legacyTelemetry.close() }
    const scansOnly = readSnapshot(root, scope)
    expect(scansOnly).toEqual(accelerated)
  })
})
