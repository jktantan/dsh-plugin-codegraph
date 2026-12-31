/**
 * Query precision: an ambiguous name is reported rather than guessed, a path filter narrows the
 * candidates before scoring, and the outline / symbol-at / impact-route answers keep the site and
 * route information a caller needs to act on the result without opening the graph itself.
 */
import { rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Codegraph from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphSqlite from '../src/index.ts'
import { openGraph } from '../src/database.ts'
import { explain, files, impact, node, outline, relations, search, symbolAt, trace } from '../src/queries.ts'
import { walkImpact, walkTrace } from '../src/traverse.ts'
import type { ImpactWalk, TraceWalk } from '../src/traverse.ts'
import { legacyRootStamp, legacyScope, seedProject } from './fixture.ts'
import type { Seed } from './fixture.ts'

/**
 * Two same-named exported functions in `src/a.ts` and `src/b.ts` (so neither outranks the other),
 * three same-named exported helpers whose paths share a prefix (`src/util.ts`, `src/utility.ts`,
 * `src/utils/tools.ts`), and one file holding identical and partially overlapping ranges.
 */
const SEED: Seed = {
  nodes: [
    { id: 'file:a', kind: 'file', name: 'a.ts', qualifiedName: 'src/a.ts', filePath: 'src/a.ts', startLine: 1, endLine: 30 },
    { id: 'a:parse', kind: 'function', name: 'parse', filePath: 'src/a.ts', startLine: 3, endLine: 12, startColumn: 0, endColumn: 1, isExported: true },
    { id: 'a:parseStep', kind: 'function', name: 'parseStep', filePath: 'src/a.ts', startLine: 5, endLine: 8, startColumn: 2, endColumn: 3 },
    { id: 'a:callerA', kind: 'function', name: 'callerA', filePath: 'src/a.ts', startLine: 14, endLine: 18, isExported: true },
    { id: 'a:leaf', kind: 'function', name: 'aLeaf', filePath: 'src/a.ts', startLine: 20, endLine: 22, isExported: true },
    { id: 'file:b', kind: 'file', name: 'b.ts', qualifiedName: 'src/b.ts', filePath: 'src/b.ts', startLine: 1, endLine: 22 },
    { id: 'b:parse', kind: 'function', name: 'parse', filePath: 'src/b.ts', startLine: 2, endLine: 10, startColumn: 0, endColumn: 1, isExported: true },
    { id: 'b:callerB', kind: 'function', name: 'callerB', filePath: 'src/b.ts', startLine: 12, endLine: 16, isExported: true },
    { id: 'b:leaf', kind: 'function', name: 'bLeaf', filePath: 'src/b.ts', startLine: 18, endLine: 20, isExported: true },
    { id: 'file:util', kind: 'file', name: 'util.ts', qualifiedName: 'src/util.ts', filePath: 'src/util.ts' },
    { id: 'util:helper', kind: 'function', name: 'helper', qualifiedName: 'util::helper', filePath: 'src/util.ts', startLine: 1, endLine: 4, isExported: true },
    { id: 'file:utility', kind: 'file', name: 'utility.ts', qualifiedName: 'src/utility.ts', filePath: 'src/utility.ts' },
    { id: 'utility:helper', kind: 'function', name: 'helper', qualifiedName: 'utility::helper', filePath: 'src/utility.ts', startLine: 1, endLine: 4, isExported: true },
    { id: 'file:tools', kind: 'file', name: 'tools.ts', qualifiedName: 'src/utils/tools.ts', filePath: 'src/utils/tools.ts' },
    { id: 'tools:helper', kind: 'function', name: 'helper', qualifiedName: 'utils::helper', filePath: 'src/utils/tools.ts', startLine: 1, endLine: 4, isExported: true },
    { id: 'file:dup', kind: 'file', name: 'dup.ts', qualifiedName: 'src/dup.ts', filePath: 'src/dup.ts', startLine: 1, endLine: 30 },
    { id: 'dup:x', kind: 'struct', name: 'X', filePath: 'src/dup.ts', startLine: 2, endLine: 4, startColumn: 0, endColumn: 1 },
    { id: 'dup:y', kind: 'struct', name: 'Y', filePath: 'src/dup.ts', startLine: 2, endLine: 4, startColumn: 0, endColumn: 1 },
    { id: 'dup:ovA', kind: 'function', name: 'ovA', filePath: 'src/dup.ts', startLine: 10, endLine: 14 },
    { id: 'dup:ovB', kind: 'function', name: 'ovB', filePath: 'src/dup.ts', startLine: 12, endLine: 16 },
  ],
  edges: [
    { source: 'file:a', target: 'a:parse', kind: 'contains' },
    { source: 'a:parse', target: 'a:parseStep', kind: 'contains' },
    { source: 'file:a', target: 'a:callerA', kind: 'contains' },
    { source: 'file:a', target: 'a:leaf', kind: 'contains' },
    { source: 'a:callerA', target: 'a:parse', kind: 'calls', line: 15, column: 4 },
    { source: 'a:callerA', target: 'util:helper', kind: 'calls', line: 17, column: 4 },
    { source: 'a:parse', target: 'a:leaf', kind: 'calls', line: 9, column: 4 },
    { source: 'a:parse', target: 'a:parseStep', kind: 'calls', line: 6, column: 4 },
    { source: 'util:helper', target: 'a:parseStep', kind: 'calls', line: 3, column: 2 },
    { source: 'file:b', target: 'b:parse', kind: 'contains' },
    { source: 'b:callerB', target: 'b:parse', kind: 'calls', line: 14, column: 6 },
    { source: 'b:callerB', target: 'util:helper', kind: 'calls', line: 15, column: 2 },
    { source: 'b:callerB', target: 'util:helper', kind: 'calls', line: 16, column: 6 },
    { source: 'b:parse', target: 'b:leaf', kind: 'calls', line: 8, column: 4 },
  ],
  files: [
    { path: 'src/a.ts', nodeCount: 4 },
    { path: 'src/b.ts', nodeCount: 3 },
    { path: 'src/util.ts', nodeCount: 1 },
    { path: 'src/utility.ts', nodeCount: 1 },
    { path: 'src/utils/tools.ts', nodeCount: 1 },
    { path: 'src/dup.ts', nodeCount: 4 },
  ],
}

let root: string
let db: DatabaseSync

beforeAll(async () => {
  root = await seedProject(SEED)
  db = openGraph(root)
})

afterAll(async () => {
  db.close()
  await rm(root, { recursive: true, force: true })
})

/** The two same-named functions, in the deterministic presentation order the store uses. */
const PARSE_IDS = ['a:parse', 'b:parse']

/** The store injects the traversal budget; these bind the open connection for direct query calls. */
const impactWalk: ImpactWalk = (origin, depth) => walkImpact(db, origin, depth, 100)
const traceWalk: TraceWalk = (from, to, maxDepth, maxPaths) => walkTrace(db, from, to, maxDepth, maxPaths, 100)

describe('ambiguous symbol names are reported, never guessed', () => {
  it('reports a tied node lookup with every tied candidate and no relations', () => {
    const result = node(db, { operation: 'node', projectRoot: root, symbol: 'parse', limit: 1 })
    expect(result.ambiguous).toBe(true)
    expect(result.node).toBeNull()
    expect(result.incoming).toEqual([])
    expect(result.outgoing).toEqual([])
    // `candidates` is the whole tied group even when `alternatives` is bounded by the caller's limit.
    expect(result.candidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
    expect(result.alternatives.map(candidate => candidate.id)).toEqual(['a:parse'])
  })

  it('lists every tied candidate as an alternative when the limit allows', () => {
    const result = node(db, { operation: 'node', projectRoot: root, symbol: 'parse', limit: 5 })
    expect(result.ambiguous).toBe(true)
    expect(result.alternatives.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('reports callers ambiguity instead of choosing the alphabetically first file', () => {
    const result = relations(db, { operation: 'callers', projectRoot: root, symbol: 'parse', limit: 10 })
    expect(result).toMatchObject({
      kind: 'callers', subject: null, relations: [], total: 0, truncated: false, ambiguous: true,
    })
    expect(result.candidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('reports callees ambiguity instead of choosing the alphabetically first file', () => {
    const result = relations(db, { operation: 'callees', projectRoot: root, symbol: 'parse', limit: 10 })
    expect(result).toMatchObject({
      kind: 'callees', subject: null, relations: [], total: 0, truncated: false, ambiguous: true,
    })
    expect(result.candidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('reports impact ambiguity instead of walking one of the tied symbols', () => {
    const result = impact(db, { operation: 'impact', projectRoot: root, symbol: 'parse', depth: 2, limit: 10 }, impactWalk)
    expect(result).toMatchObject({
      kind: 'impact', subject: null, entries: [], total: 0, truncated: false, ambiguous: true,
    })
    expect(result.candidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('reports trace ambiguity at the origin and resolves the unambiguous destination', () => {
    const result = trace(db, { operation: 'trace', projectRoot: root, from: 'parse', to: 'aLeaf', maxDepth: 4, maxPaths: 5 }, traceWalk)
    expect(result.from).toBeNull()
    expect(result.to?.id).toBe('a:leaf')
    expect(result.paths).toEqual([])
    expect(result.ambiguous).toBe(true)
    expect(result.fromCandidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
    expect(result.toCandidates).toEqual([])
  })

  it('reports trace ambiguity at the destination and resolves the unambiguous origin', () => {
    const result = trace(db, { operation: 'trace', projectRoot: root, from: 'callerA', to: 'parse', maxDepth: 4, maxPaths: 5 }, traceWalk)
    expect(result.from?.id).toBe('a:callerA')
    expect(result.to).toBeNull()
    expect(result.paths).toEqual([])
    expect(result.ambiguous).toBe(true)
    expect(result.fromCandidates).toEqual([])
    expect(result.toCandidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('reports trace ambiguity when both ends are tied, keeping both candidate lists separate', () => {
    const result = trace(db, { operation: 'trace', projectRoot: root, from: 'parse', to: 'parse', maxDepth: 4, maxPaths: 5 }, traceWalk)
    expect(result.from).toBeNull()
    expect(result.to).toBeNull()
    expect(result.paths).toEqual([])
    expect(result.ambiguous).toBe(true)
    expect(result.fromCandidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
    expect(result.toCandidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('treats three equally scored helpers as ambiguous and lists them by path', () => {
    const result = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', limit: 10 })
    expect(result.ambiguous).toBe(true)
    expect(result.node).toBeNull()
    expect(result.candidates.map(candidate => candidate.filePath)).toEqual([
      'src/util.ts', 'src/utility.ts', 'src/utils/tools.ts',
    ])
  })

  it('keeps a qualified name unambiguous even when the bare name is not', () => {
    const result = node(db, { operation: 'node', projectRoot: root, symbol: 'util::helper', limit: 10 })
    expect(result.ambiguous).toBe(false)
    expect(result.node?.id).toBe('util:helper')
    expect(result.candidates).toEqual([])
  })
})

describe('path-scoped symbol operations', () => {
  it('narrows a node lookup to one file before scoring and returns that file\'s relations', () => {
    const result = node(db, { operation: 'node', projectRoot: root, symbol: 'parse', path: 'src/a.ts', limit: 10 })
    expect(result.node?.id).toBe('a:parse')
    expect(result.ambiguous).toBe(false)
    expect(result.candidates).toEqual([])
    expect(result.alternatives).toEqual([])
    expect(result.incoming.map(relation => `${relation.node.id}:${relation.edge.kind}`)).toContain('a:callerA:calls')
    expect(result.outgoing.map(relation => `${relation.node.id}:${relation.edge.kind}`)).toContain('a:leaf:calls')
  })

  it('narrows callers to one file, including the call site coordinates', () => {
    const result = relations(db, { operation: 'callers', projectRoot: root, symbol: 'parse', path: 'src/a.ts', limit: 10 })
    expect(result.subject?.id).toBe('a:parse')
    expect(result.ambiguous).toBe(false)
    expect(result.candidates).toEqual([])
    expect(result.relations).toHaveLength(1)
    expect(result.relations[0]).toMatchObject({
      node: { id: 'a:callerA' },
      edge: { source: 'a:callerA', target: 'a:parse', kind: 'calls', line: 15, column: 4 },
      siteCount: 1,
    })
    expect(result.total).toBe(1)
  })

  it('narrows callees to the other file, keeping their order by call site', () => {
    const result = relations(db, { operation: 'callees', projectRoot: root, symbol: 'parse', path: 'src/b.ts', limit: 10 })
    expect(result.subject?.id).toBe('b:parse')
    expect(result.ambiguous).toBe(false)
    expect(result.relations.map(relation => relation.node.id)).toEqual(['b:leaf'])
    expect(result.relations[0]?.edge).toMatchObject({ line: 8, column: 4 })
  })

  it('still reports ambiguity when the directory prefix contains both tied declarations', () => {
    const callers = relations(db, { operation: 'callers', projectRoot: root, symbol: 'parse', path: 'src', limit: 10 })
    expect(callers.subject).toBeNull()
    expect(callers.ambiguous).toBe(true)
    expect(callers.candidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
    const callees = relations(db, { operation: 'callees', projectRoot: root, symbol: 'parse', path: 'src/', limit: 10 })
    expect(callees.ambiguous).toBe(true)
    expect(callees.candidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('orders callees from the scoped subject by call-site line', () => {
    const result = relations(db, { operation: 'callees', projectRoot: root, symbol: 'parse', path: 'src/a.ts', limit: 10 })
    expect(result.subject?.id).toBe('a:parse')
    expect(result.relations.map(relation => relation.node.id)).toEqual(['a:parseStep', 'a:leaf'])
    expect(result.relations.map(relation => relation.edge.line)).toEqual([6, 9])
  })

  it('matches a directory only at a path boundary, never a sibling sharing the prefix', () => {
    const outside = relations(db, { operation: 'callers', projectRoot: root, symbol: 'parse', path: 'src/a', limit: 10 })
    expect(outside.subject).toBeNull()
    expect(outside.ambiguous).toBe(false)
    expect(outside.candidates).toEqual([])
    // `src/util` is neither a file nor a directory: it must not prefix-match `src/util.ts`.
    const partial = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: 'src/util', limit: 10 })
    expect(partial.node).toBeNull()
    expect(partial.ambiguous).toBe(false)
    expect(partial.candidates).toEqual([])
    // The real directory `src/utils` matches its nested file and nothing beside it.
    const tools = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: 'src/utils', limit: 10 })
    expect(tools.node?.id).toBe('tools:helper')
    expect(tools.ambiguous).toBe(false)
    const utility = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: 'src/utility.ts', limit: 10 })
    expect(utility.node?.id).toBe('utility:helper')
    const helper = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: 'src/util.ts', limit: 10 })
    expect(helper.node?.id).toBe('util:helper')
  })

  it('normalizes backslashes, a leading ./ and trailing slashes in a scope', () => {
    const backslash = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: 'src\\util.ts', limit: 10 })
    expect(backslash.node?.id).toBe('util:helper')
    const dottedFile = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: './src/util.ts', limit: 10 })
    expect(dottedFile.node?.id).toBe('util:helper')
    const dottedDir = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: './src/utils/', limit: 10 })
    expect(dottedDir.node?.id).toBe('tools:helper')
    const callers = relations(db, { operation: 'callers', projectRoot: root, symbol: 'parse', path: './src/a.ts', limit: 10 })
    expect(callers.subject?.id).toBe('a:parse')
    expect(callers.relations.map(relation => relation.node.id)).toEqual(['a:callerA'])
  })

  it('escapes LIKE wildcards in a path filter instead of matching everything', () => {
    const result = node(db, { operation: 'node', projectRoot: root, symbol: 'helper', path: 'src/%', limit: 10 })
    expect(result.node).toBeNull()
    expect(result.ambiguous).toBe(false)
    expect(result.candidates).toEqual([])
    const found = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src/%', limit: 10 })
    expect(found.total).toBe(0)
    expect(found.nodes).toEqual([])
  })

  it('scopes callers of the shared helper to the one file named by path', () => {
    const result = relations(db, { operation: 'callers', projectRoot: root, symbol: 'helper', path: 'src/util.ts', limit: 10 })
    expect(result.subject?.id).toBe('util:helper')
    expect(result.ambiguous).toBe(false)
    expect(result.relations.map(relation => [relation.node.id, relation.siteCount, relation.edge.line])).toEqual([
      ['a:callerA', 1, 17],
      ['b:callerB', 2, 15],
    ])
  })

  it('scopes callees of the shared helper to the one file named by path', () => {
    const result = relations(db, { operation: 'callees', projectRoot: root, symbol: 'helper', path: 'src/util.ts', limit: 10 })
    expect(result.subject?.id).toBe('util:helper')
    expect(result.relations.map(relation => relation.node.id)).toEqual(['a:parseStep'])
    expect(result.relations[0]?.edge).toMatchObject({ source: 'util:helper', target: 'a:parseStep', kind: 'calls', line: 3, column: 2 })
  })

  it('scopes impact to the chosen file and keeps the reverse call site', () => {
    const a = impact(db, { operation: 'impact', projectRoot: root, symbol: 'parse', path: 'src/a.ts', depth: 2, limit: 10 }, impactWalk)
    expect(a.subject?.id).toBe('a:parse')
    expect(a.ambiguous).toBe(false)
    expect(a.entries.map(entry => entry.node.id)).toEqual(['a:callerA'])
    expect(a.entries[0]?.edge).toMatchObject({ source: 'a:callerA', target: 'a:parse', kind: 'calls', line: 15, column: 4 })
    const b = impact(db, { operation: 'impact', projectRoot: root, symbol: 'parse', path: 'src/b.ts', depth: 2, limit: 10 }, impactWalk)
    expect(b.subject?.id).toBe('b:parse')
    expect(b.entries.map(entry => entry.node.id)).toEqual(['b:callerB'])
    expect(b.entries[0]?.site).toEqual({ file: 'src/b.ts', line: 14, column: 6, ...legacyRootStamp(root) })
  })

  it('scopes each trace endpoint separately with fromPath and toPath', () => {
    const fromScoped = trace(db, {
      operation: 'trace', projectRoot: root, from: 'parse', to: 'aLeaf', fromPath: 'src/a.ts', maxDepth: 4, maxPaths: 5,
    }, traceWalk)
    expect(fromScoped.from?.id).toBe('a:parse')
    expect(fromScoped.to?.id).toBe('a:leaf')
    expect(fromScoped.ambiguous).toBe(false)
    expect(fromScoped.paths.map(path => path.map(hop => hop.node.id))).toEqual([['a:parse', 'a:leaf']])
    const toScoped = trace(db, {
      operation: 'trace', projectRoot: root, from: 'callerA', to: 'parse', toPath: 'src/a.ts', maxDepth: 4, maxPaths: 5,
    }, traceWalk)
    expect(toScoped.to?.id).toBe('a:parse')
    expect(toScoped.paths.map(path => path.map(hop => hop.node.id))).toEqual([['a:callerA', 'a:parse']])
    const noRoute = trace(db, {
      operation: 'trace', projectRoot: root, from: 'callerA', to: 'parse', toPath: 'src/b.ts', maxDepth: 4, maxPaths: 5,
    }, traceWalk)
    expect(noRoute.from?.id).toBe('a:callerA')
    expect(noRoute.to?.id).toBe('b:parse')
    expect(noRoute.ambiguous).toBe(false)
    expect(noRoute.paths).toEqual([])
  })

  it('lets fromPath and toPath override a shared path for both ends', () => {
    const result = trace(db, {
      operation: 'trace', projectRoot: root, from: 'parse', to: 'aLeaf',
      path: 'src/b.ts', fromPath: 'src/a.ts', toPath: 'src/a.ts', maxDepth: 4, maxPaths: 5,
    }, traceWalk)
    expect(result.from?.id).toBe('a:parse')
    expect(result.to?.id).toBe('a:leaf')
    expect(result.ambiguous).toBe(false)
    expect(result.paths.map(path => path.map(hop => hop.node.id))).toEqual([['a:parse', 'a:leaf']])
    const shared = trace(db, {
      operation: 'trace', projectRoot: root, from: 'parse', to: 'aLeaf', path: 'src/a.ts', maxDepth: 4, maxPaths: 5,
    }, traceWalk)
    expect(shared.from?.id).toBe('a:parse')
    expect(shared.to?.id).toBe('a:leaf')
    expect(shared.ambiguous).toBe(false)
    const stillTied = trace(db, {
      operation: 'trace', projectRoot: root, from: 'parse', to: 'aLeaf', path: 'src', maxDepth: 4, maxPaths: 5,
    }, traceWalk)
    expect(stillTied.from).toBeNull()
    expect(stillTied.ambiguous).toBe(true)
    expect(stillTied.fromCandidates.map(candidate => candidate.id)).toEqual(PARSE_IDS)
  })

  it('reports a shared path that excludes the origin as unresolved, not ambiguous', () => {
    const result = trace(db, {
      operation: 'trace', projectRoot: root, from: 'callerA', to: 'parse', path: 'src/b.ts', maxDepth: 4, maxPaths: 5,
    }, traceWalk)
    expect(result.from).toBeNull()
    expect(result.to?.id).toBe('b:parse')
    expect(result.ambiguous).toBe(false)
    expect(result.fromCandidates).toEqual([])
    expect(result.toCandidates).toEqual([])
    expect(result.paths).toEqual([])
  })
})

describe('path-filtered search', () => {
  it('keeps the pre-filter ranking when no path is given', () => {
    const result = search(db, { operation: 'search', projectRoot: root, query: 'helper', limit: 10 })
    expect(result.total).toBe(3)
    expect(result.nodes.map(found => found.id)).toEqual(['util:helper', 'utility:helper', 'tools:helper'])
  })

  it('restricts search to one exact file and reports the scoped total', () => {
    const result = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src/util.ts', limit: 10 })
    expect(result.total).toBe(1)
    expect(result.nodes.map(found => found.id)).toEqual(['util:helper'])
    expect(result.truncated).toBe(false)
  })

  it('matches a directory prefix at a path boundary only', () => {
    // A bare string prefix that is neither a file nor a directory matches nothing.
    const partial = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src/util', limit: 10 })
    expect(partial.total).toBe(0)
    expect(partial.nodes).toEqual([])
    const exact = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src/util.ts', limit: 10 })
    expect(exact.nodes.map(found => found.id)).toEqual(['util:helper'])
    const utility = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src/utility.ts', limit: 10 })
    expect(utility.nodes.map(found => found.id)).toEqual(['utility:helper'])
    const nested = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src/utils', limit: 10 })
    expect(nested.nodes.map(found => found.id)).toEqual(['tools:helper'])
    const wide = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src', limit: 10 })
    expect(wide.total).toBe(3)
  })

  it('normalizes a backslash path and a trailing slash in search', () => {
    const result = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src\\utils\\', limit: 10 })
    expect(result.total).toBe(1)
    expect(result.nodes.map(found => found.id)).toEqual(['tools:helper'])
  })

  it('counts only the scoped rows when a limit truncates the page', () => {
    const result = search(db, { operation: 'search', projectRoot: root, query: 'helper', path: 'src', limit: 1 })
    expect(result.nodes.map(found => found.id)).toEqual(['util:helper'])
    expect(result.total).toBe(3)
    expect(result.truncated).toBe(true)
  })

  it('excludes matches in other files and reports an empty scoped answer honestly', () => {
    const b = search(db, { operation: 'search', projectRoot: root, query: 'parse', path: 'src/b.ts', limit: 10 })
    expect(b.nodes.map(found => found.id)).toEqual(['b:parse'])
    expect(b.total).toBe(1)
    const a = search(db, { operation: 'search', projectRoot: root, query: 'parse', path: 'src/a.ts', limit: 10 })
    expect(a.nodes.map(found => found.id)).toEqual(['a:parse', 'a:parseStep'])
    expect(a.total).toBe(2)
    const none = search(db, { operation: 'search', projectRoot: root, query: 'parse', path: 'src/nope.ts', limit: 10 })
    expect(none.nodes).toEqual([])
    expect(none.total).toBe(0)
    expect(none.truncated).toBe(false)
  })
})

describe('file outline', () => {
  it('lists declarations in source order, excluding the file node itself', () => {
    const result = outline(db, { operation: 'outline', projectRoot: root, file: 'src/a.ts', limit: 10 })
    expect(result.kind).toBe('outline')
    expect(result.file).toBe('src/a.ts')
    expect(result.nodes.map(found => found.id)).toEqual(['a:parse', 'a:parseStep', 'a:callerA', 'a:leaf'])
    expect(result.nodes.map(found => found.kind)).not.toContain('file')
    expect(result.total).toBe(4)
    expect(result.truncated).toBe(false)
  })

  it('bounds the page by limit while reporting the file-wide total', () => {
    const result = outline(db, { operation: 'outline', projectRoot: root, file: 'src/a.ts', limit: 2 })
    expect(result.nodes.map(found => found.id)).toEqual(['a:parse', 'a:parseStep'])
    expect(result.total).toBe(4)
    expect(result.truncated).toBe(true)
  })

  it('outlines another file and excludes its file node too', () => {
    const result = outline(db, { operation: 'outline', projectRoot: root, file: 'src/b.ts', limit: 10 })
    expect(result.nodes.map(found => found.id)).toEqual(['b:parse', 'b:callerB', 'b:leaf'])
    expect(result.total).toBe(3)
  })

  it('normalizes the requested file path and echoes the normalized form', () => {
    const dotted = outline(db, { operation: 'outline', projectRoot: root, file: './src/a.ts', limit: 10 })
    expect(dotted.file).toBe('src/a.ts')
    expect(dotted.total).toBe(4)
    const backslash = outline(db, { operation: 'outline', projectRoot: root, file: 'src\\b.ts', limit: 10 })
    expect(backslash.file).toBe('src/b.ts')
    expect(backslash.nodes.map(found => found.id)).toEqual(['b:parse', 'b:callerB', 'b:leaf'])
  })

  it('answers an unknown file with an empty outline instead of throwing', () => {
    const result = outline(db, { operation: 'outline', projectRoot: root, file: 'src/nope.ts', limit: 10 })
    expect(result.nodes).toEqual([])
    expect(result.total).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.file).toBe('src/nope.ts')
  })
})

describe('symbol at a position', () => {
  const at = (file: string, line: number, column?: number) => symbolAt(db, {
    operation: 'symbol_at', projectRoot: root, file, line, ...column === undefined ? {} : { column },
  })

  it('returns null when no declaration spans the position', () => {
    // Line 1 is only inside the file node, which is not a declaration.
    expect(at('src/a.ts', 1)).toEqual({ kind: 'symbol_at', symbol: null, ambiguous: false, candidates: [], scope: legacyScope(root, 6) })
    expect(at('src/a.ts', 13).symbol).toBeNull()
    expect(at('src/a.ts', 30).symbol).toBeNull()
  })

  it('finds the enclosing declaration at an interior line', () => {
    expect(at('src/a.ts', 4).symbol?.id).toBe('a:parse')
    expect(at('src/a.ts', 10).symbol?.id).toBe('a:parse')
    expect(at('src/a.ts', 16).symbol?.id).toBe('a:callerA')
    expect(at('src/a.ts', 21).symbol?.id).toBe('a:leaf')
  })

  it('returns the innermost declaration when declarations are nested', () => {
    expect(at('src/a.ts', 6).symbol?.id).toBe('a:parseStep')
    expect(at('src/a.ts', 5).symbol?.id).toBe('a:parseStep')
    expect(at('src/a.ts', 5, 2).symbol?.id).toBe('a:parseStep')
    expect(at('src/a.ts', 7, 0).symbol?.id).toBe('a:parseStep')
    expect(at('src/a.ts', 8, 3).symbol?.id).toBe('a:parseStep')
  })

  it('applies the column only on a declaration\'s boundary lines, inclusively', () => {
    // On the shared start line, before the nested declaration begins: the outer declaration wins.
    expect(at('src/a.ts', 5, 0).symbol?.id).toBe('a:parse')
    expect(at('src/a.ts', 5, 1).symbol?.id).toBe('a:parse')
    // On the nested declaration's end line, one past its inclusive end column: back to the outer one.
    expect(at('src/a.ts', 8, 4).symbol?.id).toBe('a:parse')
    // The outer declaration's own inclusive start and end points.
    expect(at('src/a.ts', 3, 0).symbol?.id).toBe('a:parse')
    expect(at('src/a.ts', 12, 1).symbol?.id).toBe('a:parse')
    expect(at('src/a.ts', 12, 2).symbol).toBeNull()
    expect(at('src/a.ts', 22, 0).symbol?.id).toBe('a:leaf')
    expect(at('src/a.ts', 22, 1).symbol).toBeNull()
  })

  it('normalizes the requested file path before looking the position up', () => {
    expect(at('./src/a.ts', 5).symbol?.id).toBe('a:parseStep')
    expect(at('src\\a.ts', 5, 2).symbol?.id).toBe('a:parseStep')
    expect(at('src/a.ts', 6).symbol?.startLine).toBe(5)
  })

  it('reports ambiguity when two declarations cover exactly the same range', () => {
    const result = at('src/dup.ts', 3)
    expect(result.symbol).toBeNull()
    expect(result.ambiguous).toBe(true)
    expect(result.candidates.map(candidate => candidate.id)).toEqual(['dup:x', 'dup:y'])
    expect(at('src/dup.ts', 2, 0).ambiguous).toBe(true)
    expect(at('src/dup.ts', 4, 1).ambiguous).toBe(true)
    expect(at('src/dup.ts', 4, 2)).toEqual({ kind: 'symbol_at', symbol: null, ambiguous: false, candidates: [], scope: legacyScope(root, 6) })
  })

  it('reports ambiguity for partially overlapping ranges and resolves outside the overlap', () => {
    const overlap = at('src/dup.ts', 13)
    expect(overlap.symbol).toBeNull()
    expect(overlap.ambiguous).toBe(true)
    expect(overlap.candidates.map(candidate => candidate.id).sort()).toEqual(['dup:ovA', 'dup:ovB'])
    expect(at('src/dup.ts', 11).symbol?.id).toBe('dup:ovA')
    expect(at('src/dup.ts', 15).symbol?.id).toBe('dup:ovB')
    expect(at('src/dup.ts', 16, 0).symbol?.id).toBe('dup:ovB')
    expect(at('src/dup.ts', 16, 1).symbol).toBeNull()
  })

  it('answers a position in an unknown file with an empty result', () => {
    expect(at('src/nope.ts', 3)).toEqual({ kind: 'symbol_at', symbol: null, ambiguous: false, candidates: [], scope: legacyScope(root, 6) })
  })
})

describe('impact keeps the call site and the reachable route', () => {
  it('carries the edge, site coordinates and full hop path for direct and transitive dependents', () => {
    const result = impact(db, { operation: 'impact', projectRoot: root, symbol: 'aLeaf', depth: 2, limit: 10 }, impactWalk)
    expect(result.subject?.id).toBe('a:leaf')
    expect(result.ambiguous).toBe(false)
    expect(result.entries.map(entry => [entry.node.id, entry.distance, entry.via])).toEqual([
      ['a:parse', 1, 'calls'],
      ['a:callerA', 2, 'calls'],
    ])
    expect(result.total).toBe(2)
    expect(result.truncated).toBe(false)
    const [direct, transitive] = result.entries
    expect(direct?.edge).toEqual({ source: 'a:parse', target: 'a:leaf', kind: 'calls', line: 9, column: 4 })
    expect(direct?.site).toEqual({ file: 'src/a.ts', line: 9, column: 4, ...legacyRootStamp(root) })
    expect(direct?.path.map(hop => hop.node.id)).toEqual(['a:leaf', 'a:parse'])
    expect(direct?.path[0]?.edge).toBeUndefined()
    expect(direct?.path[1]?.edge).toEqual({ source: 'a:parse', target: 'a:leaf', kind: 'calls', line: 9, column: 4 })
    expect(transitive?.edge).toEqual({ source: 'a:callerA', target: 'a:parse', kind: 'calls', line: 15, column: 4 })
    expect(transitive?.site).toEqual({ file: 'src/a.ts', line: 15, column: 4, ...legacyRootStamp(root) })
    expect(transitive?.path.map(hop => hop.node.id)).toEqual(['a:leaf', 'a:parse', 'a:callerA'])
    expect(transitive?.path[1]?.edge).toEqual({ source: 'a:parse', target: 'a:leaf', kind: 'calls', line: 9, column: 4 })
    expect(transitive?.path[2]?.edge).toEqual({ source: 'a:callerA', target: 'a:parse', kind: 'calls', line: 15, column: 4 })
    expect(transitive?.path.at(-1)?.node.id).toBe(transitive?.node.id)
  })

  it('reports a lower bound when the limit drops reachable entries', () => {
    const result = impact(db, { operation: 'impact', projectRoot: root, symbol: 'aLeaf', depth: 2, limit: 1 }, impactWalk)
    expect(result.entries.map(entry => entry.node.id)).toEqual(['a:parse'])
    expect(result.total).toBe(2)
    expect(result.truncated).toBe(true)
  })

  it('keeps the call site of a dependent reached through a shared helper', () => {
    const result = impact(db, { operation: 'impact', projectRoot: root, symbol: 'helper', path: 'src/util.ts', depth: 1, limit: 10 }, impactWalk)
    expect(result.subject?.id).toBe('util:helper')
    const byNode = new Map<string, (typeof result.entries)[number]>(result.entries.map(entry => [entry.node.id, entry]))
    expect([...byNode.keys()].sort()).toEqual(['a:callerA', 'b:callerB'])
    expect(byNode.get('a:callerA')?.site).toEqual({ file: 'src/a.ts', line: 17, column: 4, ...legacyRootStamp(root) })
    expect(byNode.get('a:callerA')?.path.map(hop => hop.node.id)).toEqual(['util:helper', 'a:callerA'])
    expect(byNode.get('b:callerB')?.path.map(hop => hop.node.id)).toEqual(['util:helper', 'b:callerB'])
    expect(byNode.get('b:callerB')?.path[1]?.edge).toMatchObject({ source: 'b:callerB', target: 'util:helper', kind: 'calls' })
  })

  it('still returns edge sites and hop paths on trace', () => {
    const result = trace(db, { operation: 'trace', projectRoot: root, from: 'callerA', to: 'aLeaf', maxDepth: 3, maxPaths: 5 }, traceWalk)
    expect(result.from?.id).toBe('a:callerA')
    expect(result.to?.id).toBe('a:leaf')
    expect(result.ambiguous).toBe(false)
    expect(result.fromCandidates).toEqual([])
    expect(result.toCandidates).toEqual([])
    expect(result.paths).toHaveLength(1)
    expect(result.paths[0]?.map(hop => hop.node.id)).toEqual(['a:callerA', 'a:parse', 'a:leaf'])
    expect(result.paths[0]?.[0]?.edge).toBeUndefined()
    expect(result.paths[0]?.[1]?.edge).toEqual({ source: 'a:callerA', target: 'a:parse', kind: 'calls', line: 15, column: 4 })
    expect(result.paths[0]?.[2]?.edge).toEqual({ source: 'a:parse', target: 'a:leaf', kind: 'calls', line: 9, column: 4 })
  })
})

describe('the store serves the two new operations through the seam', () => {
  it('routes outline and symbol_at through ctx.codegraph.query', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(Codegraph)
      await ctx.plugin(CodegraphSqlite)
      const outlined = await ctx.codegraph.query({ operation: 'outline', projectRoot: root, file: 'src/a.ts', limit: 10 })
      expect(outlined.kind).toBe('outline')
      expect(outlined.file).toBe('src/a.ts')
      expect(outlined.nodes.map(found => found.id)).toEqual(['a:parse', 'a:parseStep', 'a:callerA', 'a:leaf'])
      expect(outlined.total).toBe(4)
      const located = await ctx.codegraph.query({ operation: 'symbol_at', projectRoot: root, file: 'src/a.ts', line: 5, column: 2 })
      expect(located.kind).toBe('symbol_at')
      expect(located.symbol?.id).toBe('a:parseStep')
      expect(located.ambiguous).toBe(false)
      expect(located.candidates).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('kind-specific relations and partitioned explain', () => {
  it('uses the concrete edge kind, the true earliest site row, and one read per explain direction', async () => {
    const seed: Seed = {
      nodes: [
        { id: 'origin', kind: 'function', name: 'origin', filePath: 'src/origin.ts', startLine: 1, isExported: true },
        { id: 'prodCaller', kind: 'function', name: 'prodCaller', filePath: 'src/a_prod.ts', startLine: 1 },
        { id: 'prodCaller2', kind: 'function', name: 'prodCaller2', filePath: 'src/b_prod.ts', startLine: 1 },
        { id: 'refCaller', kind: 'function', name: 'refCaller', filePath: 'src/c_ref.ts', startLine: 1 },
        { id: 'testCaller', kind: 'function', name: 'testCaller', filePath: 'src/d_test.ts', startLine: 1, isTest: true },
        { id: 'testCaller2', kind: 'function', name: 'testCaller2', filePath: 'src/e_test.ts', startLine: 1, isTest: true },
        { id: 'prodCallee', kind: 'function', name: 'prodCallee', filePath: 'src/x_prod.ts', startLine: 1 },
        { id: 'prodCallee2', kind: 'function', name: 'prodCallee2', filePath: 'src/y_prod.ts', startLine: 1 },
        { id: 'refCallee', kind: 'function', name: 'refCallee', filePath: 'src/z_ref.ts', startLine: 1 },
        { id: 'testCallee', kind: 'function', name: 'testCallee', filePath: 'src/t_test.ts', startLine: 1, isTest: true },
      ],
      edges: [
        // The earliest line also has two columns; MIN(col) across the whole group would wrongly pick 1.
        { source: 'prodCaller', target: 'origin', kind: 'calls', line: 8, column: 1 },
        { source: 'prodCaller', target: 'origin', kind: 'calls', line: 4, column: 9 },
        { source: 'prodCaller', target: 'origin', kind: 'calls', line: 4, column: 3 },
        { source: 'prodCaller2', target: 'origin', kind: 'calls', line: 7, column: 4 },
        { source: 'refCaller', target: 'origin', kind: 'references', line: 2, column: 1 },
        { source: 'testCaller', target: 'origin', kind: 'calls', line: 5, column: 1 },
        { source: 'testCaller2', target: 'origin', kind: 'calls', line: 6, column: 1 },
        { source: 'origin', target: 'prodCallee', kind: 'calls', line: 10, column: 2 },
        { source: 'origin', target: 'prodCallee2', kind: 'calls', line: 11, column: 2 },
        { source: 'origin', target: 'refCallee', kind: 'references', line: 12, column: 2 },
        { source: 'origin', target: 'testCallee', kind: 'calls', line: 13, column: 2 },
      ],
    }
    const localRoot = await seedProject(seed)
    const localDb = openGraph(localRoot)
    try {
      const localWalk: ImpactWalk = (origin, depth) => walkImpact(localDb, origin, depth, 100)
      // node() reads the mixed neighbourhood without a kind clause.
      const neighbourhood = node(localDb, { operation: 'node', projectRoot: localRoot, symbol: 'origin', limit: 10 })
      expect(neighbourhood.incoming.map(entry => [entry.node.id, entry.edge.kind])).toEqual([
        ['prodCaller', 'calls'], ['prodCaller2', 'calls'], ['refCaller', 'references'],
        ['testCaller', 'calls'], ['testCaller2', 'calls'],
      ])
      const multiSite = neighbourhood.incoming.find(entry => entry.node.id === 'prodCaller')
      expect(multiSite?.edge).toMatchObject({ source: 'prodCaller', target: 'origin', kind: 'calls', line: 4, column: 3 })
      expect(multiSite?.siteCount).toBe(3)
      // callers/callees filter to calls in SQL: references neither appear nor consume the limit/total.
      const callers = relations(localDb, { operation: 'callers', projectRoot: localRoot, symbol: 'origin', limit: 1 })
      expect(callers.relations.map(entry => entry.node.id)).toEqual(['prodCaller'])
      expect(callers.relations[0]?.siteCount).toBe(3)
      // callers keeps its existing mixed view (tests included); explain splits that same kind-filtered set.
      expect(callers.total).toBe(4)
      expect(callers.truncated).toBe(true)
      const callees = relations(localDb, { operation: 'callees', projectRoot: localRoot, symbol: 'origin', limit: 10 })
      expect(callees.relations.map(entry => entry.node.id)).toEqual(['testCallee', 'prodCallee', 'prodCallee2'])
      expect(callees.total).toBe(3)

      const prepared: string[] = []
      const countingDb = new Proxy(localDb, {
        get(target, property) {
          if (property === 'prepare') {
            return (sql: string) => {
              prepared.push(sql)
              return target.prepare(sql)
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as DatabaseSync
      const briefing = explain(countingDb, { operation: 'explain', projectRoot: localRoot, symbol: 'origin', depth: 2, limit: 1 }, localWalk)
      expect(briefing.callers.map(entry => [entry.node.id, entry.edge.line, entry.edge.column])).toEqual([['prodCaller', 4, 3]])
      expect(briefing.callersTotal).toBe(2)
      expect(briefing.testCallers?.map(entry => entry.node.id)).toEqual(['testCaller'])
      expect(briefing.testCallersTotal).toBe(2)
      expect(briefing.callees.map(entry => entry.node.id)).toEqual(['prodCallee'])
      expect(briefing.calleesTotal).toBe(2)
      expect(briefing.testCallees?.map(entry => entry.node.id)).toEqual(['testCallee'])
      expect(briefing.testCalleesTotal).toBe(1)
      expect(briefing.tests?.map(entry => entry.node.id)).toEqual(['testCaller'])
      expect(briefing.testsTotal).toBe(2)
      expect(briefing.testsTruncated).toBe(true)
      // The risk walk keeps its existing mixed-edge view: production callers include the reference caller.
      expect(briefing.risk).toMatchObject({ directProduction: 3, directTests: 2 })
      expect(briefing.testMetadata).toBe(true)
      expect(prepared.filter(sql => sql.includes('ROW_NUMBER() OVER') && sql.includes('e.kind = ?'))).toHaveLength(2)
      expect(prepared.filter(sql => sql.includes('PARTITION BY e.target, e.kind'))).toHaveLength(1)
      expect(prepared.filter(sql => sql.includes('PARTITION BY e.source, e.kind'))).toHaveLength(1)
      // No separate test-only re-read of the incoming/outgoing relation lists.
      expect(prepared.filter(sql => sql.includes('FROM edges e') && (sql.includes('e.target = ?') || sql.includes('e.source = ?')))).toHaveLength(2)
    } finally {
      localDb.close()
      await rm(localRoot, { recursive: true, force: true })
    }
  })
})

describe('literal path prefix ranges for files and file issues', () => {
  it('treats _ and % as ordinary characters, excludes sibling prefixes, and shares counts with limits', async () => {
    const paths = [
      'src/a.ts', 'src/a%b.ts', 'src/aXb.ts', 'src/a_b.ts',
      'src/a%b/inner.ts', 'src/aXb/inner.ts', 'src/aXb/other.ts', 'src/a_b/inner.ts',
      'src/deep/nested/z.ts', 'src/_private/a.ts', 'src/_pct%/b.ts', 'src-old/old.ts', 'srcx/x.ts', 'other/a.ts',
    ].sort()
    const issues = [
      { path: 'src/a.ts', reason: 'parse_error', detail: 'bad', indexed: true },
      { path: 'src/_private/a.ts', reason: 'excluded', detail: 'private', indexed: false },
      { path: 'src/_private/a.ts', reason: 'parse_error', detail: 'private bad', indexed: true },
      { path: 'src/a%b/inner.ts', reason: 'max_files', detail: 'budget', indexed: false },
      { path: 'srcx/x.ts', reason: 'excluded', detail: 'sibling', indexed: false },
    ]
    const localRoot = await seedProject({
      files: paths.map((path, index) => ({ path, size: index + 1 })),
      issues,
    })
    const localDb = openGraph(localRoot)
    try {
      const all = files(localDb, { operation: 'files', projectRoot: localRoot, limit: 100 })
      expect(all.files.map(entry => entry.path)).toEqual(paths)
      expect(all.total).toBe(paths.length)
      expect(all.issues?.map(issue => [issue.path, issue.reason])).toEqual([
        ['src/_private/a.ts', 'excluded'], ['src/_private/a.ts', 'parse_error'], ['src/a%b/inner.ts', 'max_files'], ['src/a.ts', 'parse_error'], ['srcx/x.ts', 'excluded'],
      ])
      for (const empty of ['', '.', './']) {
        const unfiltered = files(localDb, { operation: 'files', projectRoot: localRoot, path: empty, limit: 100 })
        expect(unfiltered.files).toEqual(all.files)
        expect(unfiltered.issues).toEqual(all.issues)
      }
      const expected = paths.filter(path => path.startsWith('src/'))
      const expectedIssues = all.issues!.filter(issue => issue.path.startsWith('src/'))
      for (const prefix of ['src', 'src/', './src/', 'src\\']) {
        const answer = files(localDb, { operation: 'files', projectRoot: localRoot, path: prefix, limit: 100 })
        expect(answer.files.map(entry => entry.path)).toEqual(expected)
        expect(answer.total).toBe(expected.length)
        expect(answer.truncated).toBe(false)
        expect(answer.issues).toEqual(expectedIssues)
        expect(answer.issueTotal).toBe(expectedIssues.length)
        expect(answer.issuesTruncated).toBe(false)
      }
      const privateOnly = files(localDb, { operation: 'files', projectRoot: localRoot, path: 'src/_private', limit: 100 })
      expect(privateOnly.files.map(entry => entry.path)).toEqual(['src/_private/a.ts'])
      expect(privateOnly.total).toBe(1)
      expect(privateOnly.issues?.map(issue => [issue.path, issue.reason])).toEqual([
        ['src/_private/a.ts', 'excluded'], ['src/_private/a.ts', 'parse_error'],
      ])
      expect(privateOnly.issueTotal).toBe(2)
      const percentOnly = files(localDb, { operation: 'files', projectRoot: localRoot, path: 'src/a%b', limit: 100 })
      expect(percentOnly.files.map(entry => entry.path)).toEqual(['src/a%b/inner.ts'])
      expect(percentOnly.total).toBe(1)
      expect(percentOnly.issues?.map(issue => [issue.path, issue.reason])).toEqual([['src/a%b/inner.ts', 'max_files']])
      expect(percentOnly.issueTotal).toBe(1)
      const underUnderscore = files(localDb, { operation: 'files', projectRoot: localRoot, path: 'src/a_b', limit: 100 })
      expect(underUnderscore.files.map(entry => entry.path)).toEqual(['src/a_b/inner.ts'])
      expect(underUnderscore.total).toBe(1)
      const siblingPrefix = files(localDb, { operation: 'files', projectRoot: localRoot, path: 'src-old', limit: 100 })
      expect(siblingPrefix.files.map(entry => entry.path)).toEqual(['src-old/old.ts'])
      const capped = files(localDb, { operation: 'files', projectRoot: localRoot, path: 'src', limit: 2 })
      expect(capped.files.map(entry => entry.path)).toEqual(expected.slice(0, 2))
      expect(capped.total).toBe(expected.length)
      expect(capped.truncated).toBe(true)
      expect(capped.issues).toEqual(expectedIssues.slice(0, 2))
      expect(capped.issueTotal).toBe(expectedIssues.length)
      expect(capped.issuesTruncated).toBe(true)
      const statements: string[] = []
      const countingDb = new Proxy(localDb, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver)
          if (property === 'prepare' && typeof value === 'function') {
            return (sql: string) => { statements.push(sql); return value.call(target, sql) }
          }
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      files(countingDb, { operation: 'files', projectRoot: localRoot, path: 'src', limit: 100 })
      const rangeQueries = statements.filter(sql => sql.includes('path >= ? AND path < ?'))
      expect(rangeQueries).toHaveLength(4)
      expect(rangeQueries.some(sql => sql.includes('LIKE'))).toBe(false)
      expect(rangeQueries.filter(sql => sql.includes('FROM file_issues'))).toHaveLength(2)
    } finally {
      localDb.close()
      await rm(localRoot, { recursive: true, force: true })
    }
  })
})

describe('deterministic id tie-breakers', () => {
  it('orders symbol candidates, search hits and relations by id after every ranking column ties', async () => {
    const localRoot = await seedProject({
      nodes: [
        { id: 'tie:z', kind: 'function', name: 'sameTie', filePath: 'src/tie.ts', startLine: 4, startColumn: 0, isExported: true },
        { id: 'tie:a', kind: 'function', name: 'sameTie', filePath: 'src/tie.ts', startLine: 4, startColumn: 0, isExported: true },
        { id: 'rel:origin', kind: 'function', name: 'originRel', filePath: 'src/rel.ts', startLine: 1, isExported: true },
        { id: 'rel:z', kind: 'function', name: 'calleeZ', filePath: 'src/rel.ts', startLine: 9, isExported: true },
        { id: 'rel:a', kind: 'function', name: 'calleeA', filePath: 'src/rel.ts', startLine: 9, isExported: true },
      ],
      edges: [
        { source: 'rel:origin', target: 'rel:z', kind: 'calls', line: 12, column: 5 },
        { source: 'rel:origin', target: 'rel:a', kind: 'calls', line: 12, column: 5 },
      ],
    })
    const localDb = openGraph(localRoot)
    try {
      // Insertion order deliberately puts z before a; only the id tie-break yields a before z.
      const ambiguous = node(localDb, { operation: 'node', projectRoot: localRoot, symbol: 'sameTie', limit: 10 })
      expect(ambiguous.ambiguous).toBe(true)
      expect(ambiguous.candidates.map(candidate => candidate.id)).toEqual(['tie:a', 'tie:z'])
      const allHits = search(localDb, { operation: 'search', projectRoot: localRoot, query: 'sameTie', limit: 10 })
      expect(allHits.nodes.map(entry => entry.id)).toEqual(['tie:a', 'tie:z'])
      expect(allHits.total).toBe(2)
      expect(allHits.truncated).toBe(false)
      const firstHit = search(localDb, { operation: 'search', projectRoot: localRoot, query: 'sameTie', limit: 1 })
      expect(firstHit.nodes.map(entry => entry.id)).toEqual(['tie:a'])
      expect(firstHit.total).toBe(2)
      expect(firstHit.truncated).toBe(true)
      const callees = relations(localDb, { operation: 'callees', projectRoot: localRoot, symbol: 'originRel', limit: 10 })
      expect(callees.relations.map(entry => entry.node.id)).toEqual(['rel:a', 'rel:z'])
      expect(callees.relations.map(entry => [entry.edge.line, entry.edge.column, entry.siteCount])).toEqual([[12, 5, 1], [12, 5, 1]])
      expect(callees.total).toBe(2)
      const firstCallee = relations(localDb, { operation: 'callees', projectRoot: localRoot, symbol: 'originRel', limit: 1 })
      expect(firstCallee.relations.map(entry => entry.node.id)).toEqual(['rel:a'])
      expect(firstCallee.total).toBe(2)
      expect(firstCallee.truncated).toBe(true)
      const neighbourhood = node(localDb, { operation: 'node', projectRoot: localRoot, symbol: 'originRel', limit: 10 })
      expect(neighbourhood.outgoing.map(entry => entry.node.id)).toEqual(['rel:a', 'rel:z'])
    } finally {
      localDb.close()
      await rm(localRoot, { recursive: true, force: true })
    }
  })
})
