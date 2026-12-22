import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Structgraph, { StructgraphIndexerId, StructgraphNodeId, StructgraphStoreId } from '@jktantan/dsh-plugin-structgraph-service'
import type { StructgraphIndexReport, StructgraphNode, StructgraphRequest, StructgraphStoreProvider } from '@jktantan/dsh-plugin-structgraph-service'
import * as ToolStructgraph from '../src/index.ts'
import { callTitle, projectRoot } from '../src/index.ts'
import {
  COMMAND_DEFINITION_ID,
  COMMAND_DESCRIPTION,
  COMMAND_INPUT_HINT,
  COMMAND_NAME,
  COMMAND_USAGE,
  registerCommands,
} from '../src/command.ts'
import type { CommandDefinition, CommandResult } from '../src/command.ts'
import { declarationsOnly, groupByFile, mergeByHits, mergeRelations, taskTerms } from '../src/compose.ts'
import { PANEL_ROUTE_PREFIX, registerPanelRoutes } from '../src/panel.ts'
import type { PanelConfig, PanelRequest, PanelRoute } from '../src/panel.ts'
import { expandTerms, ZH_SYNONYMS } from '../src/zh-synonyms.ts'
import { toAffected, toHop, toRelation, toSymbol } from '../src/projection.ts'
import { clearCommandRuns, commandRunHint, recordCommandRun } from '../src/command-log.ts'
import { renderStructgraph } from '../src/render.ts'
import type { StructgraphToolValue } from '../src/schema.ts'
import { readSlice } from '../src/source.ts'
import { GIT_CHANGED_MAX_BYTES, GIT_CHANGED_TIMEOUT_MS, readGitChangedPaths } from '../src/changed-files.ts'
import type { GitSpawnPort, GitSpawnSpec } from '../src/changed-files.ts'

const roots: string[] = []
let context: Context | undefined

/** Engine usage in the snake-case shape every model-facing tool returns. */
const ENGINE = {
  requested: 'auto',
  actual: 'mixed',
  native_files: 4,
  fallback: { disabled: 0, unavailable: 1, call_failed: 0, invalid_response: 0, declined: 2, unsupported_language: 0 },
}

afterEach(async () => {
  clearCommandRuns()
  await context?.fiber.dispose()
  context = undefined
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-structgraph-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}


/**
 * Execute one tool through the DSH 0.3 batch API and return its single result, keeping the
 * assertions below focused on what the plugin's tools answer.
 */
async function executeTool(
  ctx: Context,
  input: { signal: AbortSignal; callId: ToolCallId; name: string; arguments: Record<string, unknown>; agent?: Agent },
): Promise<ToolExecutionResult> {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }],
    signal: input.signal,
    ...input.agent === undefined ? {} : { agent: input.agent },
  })
  const [outcome] = batch.results
  if (outcome === undefined) throw new Error(`tool ${input.name} produced no result`)
  return outcome.result
}

/**
 * A minimal Session face for tool tests: identity, workspace header, and an empty log, which is
 * what SystemPrompt's projection read and the plugin's session-keyed prompt state consume.
 */
function fakeSession(id: SessionId, cwd: string): Session {
  return {
    id,
    header: { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd },
    inheritedEventCount: 0,
    seq: 0,
    snapshotEvents: () => [],
    eventAt: () => undefined,
  } as unknown as Session
}
function graphNode(overrides: Partial<StructgraphNode> = {}): StructgraphNode {
  return {
    id: StructgraphNodeId('fn:main'),
    kind: 'function',
    name: 'main',
    qualifiedName: 'main',
    filePath: 'app.ts',
    language: 'typescript',
    startLine: 1,
    endLine: 3,
    startColumn: 0,
    endColumn: 0,
    isExported: true,
    isAsync: false,
    isStatic: false,
    isAbstract: false,
    decorators: [],
    typeParameters: [],
    updatedAt: 1,
    ...overrides,
  }
}

const LIMITS = { maxDocstringChars: 8, maxSignatureChars: 8 }

describe('model-facing projection', () => {
  it('drops graph-only fields and renames positions for the model', () => {
    const view = toSymbol(graphNode(), LIMITS)
    expect(view).toEqual({
      name: 'main', qualified_name: 'main', kind: 'function', path: 'app.ts',
      line: 1, end_line: 3, language: 'typescript', exported: true,
    })
  })

  it('marks a clipped signature and docstring rather than truncating silently', () => {
    const view = toSymbol(graphNode({ signature: '(a: string, b: number)', docstring: 'A very long note' }), LIMITS)
    expect(view.signature).toBe('(a: stri…')
    expect(view.docstring).toBe('A very l…')
  })

  it('carries the reaching edge on relations, affected nodes, and hops', () => {
    const edge = { source: StructgraphNodeId('a'), target: StructgraphNodeId('b'), kind: 'calls', line: 9 }
    expect(toRelation({ node: graphNode(), edge, siteCount: 3 }, LIMITS))
      .toMatchObject({ via: 'calls', site_line: 9, site_count: 3 })
    const placeless = { source: StructgraphNodeId('a'), target: StructgraphNodeId('b'), kind: 'contains' }
    expect(toRelation({ node: graphNode(), edge: placeless, siteCount: 1 }, LIMITS).site_line).toBeUndefined()
    expect(toAffected({ node: graphNode(), distance: 2, via: 'references' }, LIMITS))
      .toMatchObject({ distance: 2, via: 'references' })
    expect(toHop({ node: graphNode(), edge }, LIMITS)).toMatchObject({ via: 'calls', site_line: 9 })
    expect(toHop({ node: graphNode() }, LIMITS).via).toBeUndefined()
  })

  it('passes an explicitly known snippet truncation flag through every projection', () => {
    const edge = { source: StructgraphNodeId('a'), target: StructgraphNodeId('b'), kind: 'calls', line: 9 }
    const snippet = { site_path: 'a.ts', site_code: 'x', site_code_truncated: true }
    expect(toRelation({ node: graphNode(), edge, siteCount: 1 }, LIMITS, snippet).site_code_truncated).toBe(true)
    expect(toRelation({ node: graphNode(), edge, siteCount: 1 }, LIMITS, { ...snippet, site_code_truncated: false }).site_code_truncated).toBe(false)
    expect(toAffected({ node: graphNode(), distance: 1, via: 'calls' }, LIMITS, snippet).site_code_truncated).toBe(true)
    expect(toAffected({ node: graphNode(), distance: 1, via: 'calls' }, LIMITS, { ...snippet, site_code_truncated: false }).site_code_truncated).toBe(false)
    expect(toHop({ node: graphNode(), edge }, LIMITS, snippet).site_code_truncated).toBe(true)
    expect(toHop({ node: graphNode(), edge }, LIMITS, { ...snippet, site_code_truncated: false }).site_code_truncated).toBe(false)
  })
})

describe('task decomposition and merging', () => {
  it('keeps identifier-shaped words whole and drops filler', () => {
    expect(taskTerms('how does the useUrlState hook sync with url_state', 10))
      .toEqual(['useUrlState', 'url_state', 'hook', 'sync'])
  })

  it('returns at most the requested number of terms, longest first', () => {
    expect(taskTerms('alpha bb gamma delta', 2)).toEqual(['alpha', 'gamma'])
  })

  it('reads a Chinese task as the English identifiers a graph is indexed under', () => {
    expect(taskTerms('修改报表页的分页与筛选参数', 6)).toEqual([
      '修改报表页的分页与筛选参数', 'report', 'page', 'filter', 'param', 'pageSize',
    ])
  })

  it('spends a tight budget on one reading of every word before a second of any', () => {
    // `分页` alone offers four readings, and a depth-first order would spend the whole budget on them,
    // leaving the task's filters unsearched.
    expect(taskTerms('修改报表页的分页与筛选参数', 4)).toEqual([
      '修改报表页的分页与筛选参数', 'report', 'page', 'filter',
    ])
  })

  it('keeps a two-character Chinese word, which is already a whole word', () => {
    expect(taskTerms('报表', 6)).toEqual(['报表', 'report'])
  })

  it('leaves an English task byte for byte as it was', () => {
    const task = 'how does the useUrlState hook sync with url_state'
    expect(taskTerms(task, 10, { 报表: ['kpi'] })).toEqual(taskTerms(task, 10))
    expect(taskTerms(task, 10)).toEqual(['useUrlState', 'url_state', 'hook', 'sync'])
  })

  it('merges deployment vocabulary over the built-in table', () => {
    expect(taskTerms('报表 漏斗', 10, { 报表: ['kpi'], 漏斗: ['funnel'] }))
      .toEqual(['报表', '漏斗', 'report', 'kpi', 'funnel'])
  })

  it('adds no candidate for a Chinese word it does not know', () => {
    expect(taskTerms('涂鸦墙', 6)).toEqual(['涂鸦墙'])
    expect(taskTerms('涂鸦墙', 6, { 报表: ['kpi'] })).toEqual(['涂鸦墙'])
  })

  it('returns no terms for an empty or blank task', () => {
    expect(taskTerms('', 6)).toEqual([])
    expect(taskTerms('  \n\t ', 6, { 报表: ['kpi'] })).toEqual([])
  })

  it('expands without truncating, leaving the budget to the caller', () => {
    expect(expandTerms(['分页'], { 分页: ['current'] }))
      .toEqual(['分页', 'page', 'pageSize', 'pagination', 'current'])
  })

  it('covers the high-frequency development words', () => {
    for (const word of ['报表', '分页', '筛选', '列表', '详情', '弹窗', '表单', '导入', '导出', '新增',
      '删除', '编辑', '权限', '配置', '缓存', '任务', '日志', '接口', '账户', '图表', '统计', '时间',
      '状态', '错误', '加载', '刷新', '排序']) {
      expect(ZH_SYNONYMS.get(word), word).toBeDefined()
    }
  })

  it('ranks a declaration found by several terms above one found by a single term', () => {
    const shared = graphNode({ name: 'shared', filePath: 'a.ts', startLine: 1 })
    const once = graphNode({ name: 'once', filePath: 'b.ts', startLine: 5 })
    const merged = mergeByHits([[once, shared], [shared]], 10)
    expect(merged.map(entry => [entry.node.name, entry.hits])).toEqual([['shared', 2], ['once', 1]])
  })

  it('breaks an equal-hit tie by the best position any single search gave', () => {
    const early = graphNode({ name: 'early', filePath: 'a.ts', startLine: 1 })
    const late = graphNode({ name: 'late', filePath: 'b.ts', startLine: 2 })
    expect(mergeByHits([[early, late]], 10).map(entry => entry.node.name)).toEqual(['early', 'late'])
  })

  it('groups declarations by file and spans the lines they cover', () => {
    const groups = groupByFile([
      graphNode({ filePath: 'a.ts', startLine: 10, endLine: 12 }),
      graphNode({ filePath: 'a.ts', startLine: 2, endLine: 4 }),
      graphNode({ filePath: 'b.ts', startLine: 1, endLine: 1 }),
    ], 5)
    expect(groups[0]).toMatchObject({ path: 'a.ts', startLine: 2, endLine: 12 })
    expect(groups.map(group => group.path)).toEqual(['a.ts', 'b.ts'])
    expect(groupByFile([graphNode({ filePath: 'a.ts' }), graphNode({ filePath: 'b.ts' })], 1)).toHaveLength(1)
  })

  it('keeps each related declaration once and stops at the limit', () => {
    const edge = { source: StructgraphNodeId('a'), target: StructgraphNodeId('b'), kind: 'calls' }
    const one = { node: graphNode({ name: 'one', filePath: 'a.ts' }), edge, siteCount: 1 }
    const two = { node: graphNode({ name: 'two', filePath: 'b.ts' }), edge, siteCount: 1 }
    expect(mergeRelations([[one, one], [two]], 10).map(relation => relation.node.name)).toEqual(['one', 'two'])
    expect(mergeRelations([[one], [two]], 1).map(relation => relation.node.name)).toEqual(['one'])
  })

  it('keeps declarations and drops the structural nodes that merely name them', () => {
    const kept = declarationsOnly([
      graphNode({ kind: 'function', name: 'real' }),
      graphNode({ kind: 'import', name: 'real' }),
      graphNode({ kind: 'file', name: 'a.ts' }),
    ])
    expect(kept.map(entry => entry.kind)).toEqual(['function'])
  })
})

describe('source retrieval', () => {
  const caps = { maxLines: 3, maxChars: 100 }

  it('returns the requested line window', async () => {
    const ctx = new Context()
    context = ctx
    const root = await workspace({ 'a.ts': 'one\ntwo\nthree\nfour\n' })
    await ctx.plugin(LocalFileSystem, { cwd: root })
    expect(await readSlice(ctx, root, 'a.ts', 2, 3, caps)).toEqual({
      code: 'two\nthree', startLine: 2, truncated: false,
    })
  })

  it('clamps a range that runs past the file and reports line truncation', async () => {
    const ctx = new Context()
    context = ctx
    const root = await workspace({ 'a.ts': 'one\ntwo\nthree\nfour\nfive\n' })
    await ctx.plugin(LocalFileSystem, { cwd: root })
    expect(await readSlice(ctx, root, 'a.ts', 0, 99, caps)).toMatchObject({
      code: 'one\ntwo\nthree', startLine: 1, truncated: true,
    })
  })

  it('reports character truncation separately from line truncation', async () => {
    const ctx = new Context()
    context = ctx
    const root = await workspace({ 'a.ts': 'abcdefghij\n' })
    await ctx.plugin(LocalFileSystem, { cwd: root })
    expect(await readSlice(ctx, root, 'a.ts', 1, 1, { maxLines: 3, maxChars: 4 }))
      .toMatchObject({ code: 'abcd', truncated: true })
  })

  it('answers with no code when the file cannot be read', async () => {
    const ctx = new Context()
    context = ctx
    const root = await workspace()
    await ctx.plugin(LocalFileSystem, { cwd: root })
    expect(await readSlice(ctx, root, 'missing.ts', 1, 2, caps))
      .toEqual({ code: null, truncated: false })
  })

  it('forwards a caller signal to the filesystem seam', async () => {
    const ctx = new Context()
    context = ctx
    const root = await workspace({ 'a.ts': 'one\n' })
    await ctx.plugin(LocalFileSystem, { cwd: root })
    const controller = new AbortController()
    controller.abort()
    expect(await readSlice(ctx, root, 'a.ts', 1, 1, caps, controller.signal)).toMatchObject({ code: null })
  })
})

describe('result rendering', () => {
  const symbol = toSymbol(graphNode(), { maxDocstringChars: 100, maxSignatureChars: 100 })
  const local = toSymbol(graphNode({ name: 'inner', isExported: false, signature: 'a\nb' }),
    { maxDocstringChars: 100, maxSignatureChars: 100 })
  const relation = { ...symbol, via: 'calls', site_line: 4, site_count: 2 }
  const base = { project_path: '/repo' }

  it.each<[string, StructgraphToolValue, RegExp]>([
    ['an empty search', { ...base, operation: 'search', symbols: [], total: 0, truncated: false }, /No declaration matches/],
    ['a capped search', { ...base, operation: 'search', symbols: [symbol], total: 4, truncated: true }, /\(1 of 4 shown\)/],
    ['an uncapped search', { ...base, operation: 'search', symbols: [symbol], total: 1, truncated: false }, /\(1\)/],
    ['an unresolved node', { ...base, operation: 'node', symbol: null, incoming: [], outgoing: [], alternatives: [], code: null }, /No declaration matches/],
    ['unresolved callers', { ...base, operation: 'callers', symbol: null, relations: [], total: 0, truncated: false }, /No declaration matches/],
    ['callers with none recorded', { ...base, operation: 'callers', symbol, relations: [], total: 0, truncated: false }, /none in the index/],
    ['callees', { ...base, operation: 'callees', symbol, relations: [relation], total: 1, truncated: false }, /Called by main/],
    ['an unresolved impact', { ...base, operation: 'impact', symbol: null, affected: [], total: 0, truncated: false }, /No declaration matches/],
    ['an impact with no dependents', { ...base, operation: 'impact', symbol, affected: [], total: 0, truncated: false }, /Nothing in the index depends on main/],
    ['an unresolved trace', { ...base, operation: 'trace', from: null, to: symbol, paths: [] }, /No declaration matches/],
    ['a trace with no route', { ...base, operation: 'trace', from: symbol, to: local, paths: [] }, /dynamic dispatch/],
    ['an empty file list', { ...base, operation: 'files', files: [], total: 0, truncated: false }, /No indexed file matches/],
    ['an empty explore', { ...base, operation: 'explore', files: [], total: 0, truncated: false }, /No declaration matches/],
    ['an empty context', { ...base, operation: 'context', task: 'ship it', entry_points: [], related: [], files: [] }, /Nothing in the index matches "ship it"/],
  ])('renders %s', (_label, value, pattern) => {
    expect(renderStructgraph(value)).toMatch(pattern)
  })

  it('renders a node with alternatives, both edge directions, and its source', () => {
    const text = renderStructgraph({
      ...base,
      operation: 'node',
      symbol: { ...symbol, docstring: 'Does\nthings.' },
      incoming: [relation],
      outgoing: [{ ...relation, via: 'contains', site_line: 0 }],
      alternatives: [local],
      code: 'function main() {}',
    })
    expect(text).toContain('Also named this')
    expect(text).toContain('Reached by:')
    expect(text).toContain('Reaches:')
    expect(text).toContain('(local)')
    expect(text).toContain('function main() {}')
  })

  it('marks repeat call sites and singular counts', () => {
    const text = renderStructgraph({
      ...base,
      operation: 'callers',
      symbol,
      relations: [relation, { ...relation, name: 'once', site_count: 1 }],
      total: 2,
      truncated: false,
    })
    expect(text).toContain('×2')
    expect(text).toContain('at line 4')
    expect(text).not.toContain('×1')
  })

  it('renders hop counts and path steps in singular and plural', () => {
    expect(renderStructgraph({
      ...base, operation: 'impact', symbol,
      affected: [{ ...symbol, via: 'calls', distance: 1 }, { ...symbol, via: 'calls', distance: 2 }],
      total: 2, truncated: false,
    })).toMatch(/1 hop,.*\n.*2 hops,/s)
    const traced = renderStructgraph({
      ...base, operation: 'trace', from: symbol, to: local,
      paths: [[{ ...symbol }, { ...local, via: 'calls', site_line: 7 }]],
    })
    expect(traced).toContain('1 path from main to inner')
    expect(traced).toContain('[calls at line 7]')
  })

  it('qualifies query answers with stale, rebuilding and degraded-watcher warnings, but not fresh ones', () => {
    const fresh = renderStructgraph({
      ...base, operation: 'search', symbols: [symbol], total: 1, truncated: false,
      freshness: { indexed_at: 1, stale_files: 0, stale_files_truncated: false, rebuilding: false, live_rebuild: true },
    })
    expect(fresh).not.toContain('[graph freshness]')

    const stale = renderStructgraph({
      ...base, operation: 'search', symbols: [symbol], total: 1, truncated: false,
      freshness: { indexed_at: 1, stale_files: 2, stale_files_truncated: true, rebuilding: false, live_rebuild: true },
    })
    expect(stale).toContain('[graph freshness] at least 2 indexed files changed on disk or went missing since indexing (the check was capped).')
    expect(stale).toContain('call structgraph_index, then re-run this query.')
    expect(stale.indexOf('[graph freshness]')).toBeLessThan(stale.indexOf('Declarations'))

    const rebuilding = renderStructgraph({
      ...base, operation: 'node', symbol, incoming: [], outgoing: [], alternatives: [], code: null,
      freshness: { indexed_at: null, stale_files: 0, stale_files_truncated: false, rebuilding: true, live_rebuild: false },
    })
    expect(rebuilding).toContain('[graph freshness] An index rebuild is in progress')
    expect(rebuilding).toContain('Live rebuilding is NOT running because watching degraded')
    expect(rebuilding).toContain('re-run this query for current line numbers and edges')
  })

  it('renders ambiguous subjects with candidates and path guidance instead of claiming no match', () => {
    const other = { ...symbol, path: 'src/other.ts', line: 9 }
    const nodeText = renderStructgraph({
      ...base, operation: 'node', symbol: null, incoming: [], outgoing: [], alternatives: [], code: null,
      ambiguous: true, candidates: [symbol, other],
    })
    expect(nodeText).toContain('Ambiguous name: 2 declarations match equally in the index:')
    expect(nodeText).toContain('app.ts:1  function main')
    expect(nodeText).toContain('src/other.ts:9  function main')
    expect(nodeText).toContain('Re-run with "path"')
    expect(nodeText).toContain('"outline"')

    const traceText = renderStructgraph({
      ...base, operation: 'trace', from: null, to: symbol, paths: [], ambiguous: true,
      from_candidates: [symbol, other], to_candidates: [],
    })
    expect(traceText).toContain('Ambiguous from declaration: 2 declarations match equally in the index:')
    expect(traceText).toContain('Re-run with "from_path" and/or "to_path"')
  })

  it('renders outlines, position lookups and unresolved sites with their counts', () => {
    expect(renderStructgraph({
      ...base, operation: 'outline', file: 'src/a.ts', symbols: [symbol, local], total: 3, truncated: true,
    })).toBe([
      'Outline of src/a.ts (2 of 3 shown):',
      '  app.ts:1  function main',
      '  app.ts:1  function inner (local)  a b',
    ].join('\n'))

    expect(renderStructgraph({
      ...base, operation: 'symbol_at', file: 'src/a.ts', line: 4, symbol: null, ambiguous: true,
      candidates: [symbol, { ...symbol, path: 'src/other.ts', line: 5 }],
    })).toContain('Ambiguous position: 2 declarations match equally in the index:')
    expect(renderStructgraph({ ...base, operation: 'symbol_at', file: 'src/a.ts', line: 9, symbol: null, ambiguous: false, candidates: [] }))
      .toContain('No declaration covers src/a.ts:9 in the index.')
    expect(renderStructgraph({ ...base, operation: 'symbol_at', file: 'src/a.ts', line: 1, symbol, ambiguous: false, candidates: [] }))
      .toContain('Symbol at src/a.ts:1:\n  app.ts:1  function main')

    const unresolved = renderStructgraph({
      ...base, operation: 'unresolved', total: 3, truncated: true, likely_internal_total: 1,
      sites: [
        { file: 'caller.ts', line: 4, column: 2, name: 'helper', source: 'fn:main', likely_external: false },
        { file: 'vendor/x.ts', line: 9, name: 'log', source: 'fn:main', likely_external: true },
      ],
    })
    expect(unresolved).toContain('Unresolved call sites (2 of 3 shown):')
    expect(unresolved).toContain('caller.ts:4:2  [possible missing edge]  calls helper  (source: fn:main)')
    expect(unresolved).toContain('vendor/x.ts:9  [likely external (not a workspace declaration)]  calls log  (source: fn:main)')
    expect(unresolved).toContain('1 unresolved call site looks like a genuine gap')
    expect(renderStructgraph({ ...base, operation: 'unresolved', sites: [], total: 0, truncated: false, likely_internal_total: 0 }))
      .toContain('No unresolved call sites are recorded')
  })

  it('renders call-site source, impact routes and context truncation markers', () => {
    const withSite = {
      ...relation, site_path: 'caller.ts', site_code: '  return helper()', site_code_truncated: false,
    }
    const callers = renderStructgraph({
      ...base, operation: 'callers', symbol, relations: [withSite], total: 1, truncated: false,
    })
    expect(callers).toContain('app.ts:1  function main at line 4 ×2\n  call site caller.ts:4: return helper()')

    const exhausted = renderStructgraph({
      ...base, operation: 'callers', symbol,
      relations: [withSite, { ...withSite, name: 'second', site_path: 'other.ts', site_code: undefined }],
      total: 2, truncated: false,
    })
    expect(exhausted).toContain('call site other.ts:4: (source not included — the call-site source budget is spent or the file could not be read)')

    const impact = renderStructgraph({
      ...base, operation: 'impact', symbol, total: 1, truncated: false,
      affected: [{
        ...symbol, name: 'dependent', via: 'calls', distance: 2,
        site: { path: 'caller.ts', line: 4, column: 2 }, site_code: '  helper()', site_code_truncated: false,
        route: [symbol, { ...symbol, name: 'middle', via: 'calls', site_line: 8 }, { ...symbol, name: 'dependent', via: 'calls', site_line: 12 }],
      }],
    })
    expect(impact).toContain('call site caller.ts:4:2: helper()')
    expect(impact).toContain('  route: main → middle → dependent')

    const context = renderStructgraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], total: 3, truncated: true,
      related: [], files: [],
    })
    expect(context).toContain('Entry points (1 of 3 shown):')
    expect(context).toContain('entry points may be incomplete')
    expect(renderStructgraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], total: 3, truncated: true, related: [], files: [],
    })).toContain('(1 of 3 shown)')
  })

  it('renders index status, including an index that has never run', () => {
    expect(renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 2, symbol_count: 5, edge_count: 3,
      format_version: 4, indexed_at: 0, languages: [{ language: 'typescript', file_count: 2 }],
    })).toContain('Languages: typescript 2.')
    expect(renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 0, symbol_count: 0, edge_count: 0,
      format_version: 4, indexed_at: null, languages: [],
    })).toMatch(/Languages: none\.\nLast indexed: never\./)
  })

  it('tells the model how to build a missing index rather than failing', () => {
    expect(renderStructgraph({ ...base, operation: 'status', indexed: false }))
      .toBe('No index for `/repo`. Run structgraph_index to build one.')
  })

  it('renders engine usage after the status facts and before any failure', () => {
    const text = renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 2, symbol_count: 5, edge_count: 3,
      format_version: 4, indexed_at: 0, languages: [{ language: 'typescript', file_count: 2 }], engine: ENGINE,
      last_failure: { failed_at: 1, message: 'disk full', source: 'tool' },
    })
    expect(text).toContain(
      'Languages: typescript 2.\nLast indexed: 1970-01-01T00:00:00.000Z.\n'
      + 'Extraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).\n'
      + 'The last indexing attempt (tool) failed: disk full.',
    )
    expect(renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 2, symbol_count: 5, edge_count: 3,
      format_version: 4, indexed_at: 0, languages: [],
    })).not.toContain('Extraction engine:')
  })

  it('renders a degraded watcher in both status shapes, quoting the reason', () => {
    const watch = { degraded: true as const, code: 'WATCH_COST_EXCEEDED', at: Date.UTC(2026, 10, 3, 2, 5) }
    // A graph that exists and nothing refreshing it is one more fact about the answer, not a
    // replacement for the size and freshness lines the caller asked for.
    expect(renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], watch,
    })).toContain('Live rebuilding is NOT running (WATCH_COST_EXCEEDED): watching degraded at 2026-11-03T02:05:00.000Z.')

    // "No index" and "no watcher" can both be true; the caller needs both sentences.
    expect(renderStructgraph({ ...base, operation: 'status', indexed: false, watch }))
      .toContain('Live rebuilding is NOT running (WATCH_COST_EXCEEDED)')

    // A record without a code still says the half that matters.
    expect(renderStructgraph({
      ...base, operation: 'status', indexed: false, watch: { degraded: true as const, at: 0 },
    })).toContain('Live rebuilding is NOT running: watching degraded')
  })

  it('names the last failure in both status shapes, clipping a long reason', () => {
    const failure = { failed_at: 1, message: 'UNIQUE constraint failed: nodes.id', source: 'auto' }
    expect(renderStructgraph({ ...base, operation: 'status', indexed: false, last_failure: failure }))
      .toBe(
        'No index for `/repo`. Run structgraph_index to build one.\n' +
        'The last indexing attempt (auto) failed: UNIQUE constraint failed: nodes.id. Run structgraph_index to retry.',
      )
    // A usable graph plus a failed refresh is its own state: the failure line is added, and the rest
    // of the answer keeps describing the graph that exists.
    expect(renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], last_failure: failure,
    })).toContain('The last indexing attempt (auto) failed: UNIQUE constraint failed: nodes.id.')

    // A run's message is often an entire SQLite complaint; one status line keeps the opening, which
    // is where the diagnosis is.
    const clipped = renderStructgraph({
      ...base, operation: 'status', indexed: false,
      last_failure: { failed_at: 1, message: 'x'.repeat(240), source: 'watch' },
    })
    expect(clipped).toContain(`${'x'.repeat(200)}…`)
    expect(clipped).not.toContain('x'.repeat(201))
  })

  it('treats a status answer with no languages array the same as an empty one', () => {
    const text = renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 0, symbol_count: 0, edge_count: 0,
      format_version: 4, indexed_at: null,
    })
    expect(text).toContain('Languages: none.')
  })

  it('says nothing extra about staleness when nothing is stale', () => {
    const text = renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 0, stale_file_count_truncated: false,
    })
    expect(text).not.toContain('structgraph_index to refresh')
  })

  it('names structgraph_index when the index has drifted from disk', () => {
    const one = renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 1, stale_file_count_truncated: false,
    })
    expect(one).toContain('1 indexed file changed on disk or went missing since indexing. Call structgraph_index to refresh.')

    const many = renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 3, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 3, stale_file_count_truncated: false,
    })
    expect(many).toContain('3 indexed files changed on disk or went missing since indexing.')

    const capped = renderStructgraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 1, stale_file_count_truncated: true,
    })
    expect(capped).toContain('at least 1 indexed files changed on disk or went missing since indexing.')
  })

  it('renders an index report in plain-fact style, distinguishing genuine gaps from likely-external noise', () => {
    const text = renderStructgraph({
      ...base, operation: 'index', files_indexed: 12, files_skipped: 1, files_minified: 3,
      symbol_count: 40, edge_count: 30, unresolved_count: 5, unresolved_likely_internal_count: 2,
      languages: [{ language: 'typescript', file_count: 12 }],
    })
    expect(text).toContain('Indexed /repo:')
    expect(text).toContain('12 files indexed, 1 skipped, 3 generated files left out.')
    expect(text).toContain('40 symbols, 30 relationships.')
    expect(text).toContain('2 of 5 unresolved call sites look like genuine gaps')
    expect(text).toContain('Languages: typescript 12.')
  })

  it('reports every call site resolved when none are left unresolved', () => {
    const text = renderStructgraph({
      ...base, operation: 'index', files_indexed: 0, files_skipped: 0, files_minified: 0, symbol_count: 0,
      edge_count: 0, unresolved_count: 0, unresolved_likely_internal_count: 0, languages: [],
    })
    expect(text).toContain('Every call site resolved.')
    expect(text).toContain('Languages: none.')
  })

  it('appends engine usage to an index report and leaves an unreported run unadorned', () => {
    const text = renderStructgraph({
      ...base, operation: 'index', files_indexed: 2, files_skipped: 0, files_minified: 0, symbol_count: 5,
      edge_count: 3, unresolved_count: 0, unresolved_likely_internal_count: 0, languages: [], engine: ENGINE,
    })
    expect(text).toContain(
      'Languages: none.\nExtraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).',
    )
    expect(renderStructgraph({
      ...base, operation: 'index', status: 'started', job_id: 'job-7',
    })).not.toContain('Extraction engine:')
  })

  it('says a background run has no report yet and how to fetch it', () => {
    const text = renderStructgraph({ ...base, operation: 'index', status: 'started', job_id: 'job-7' })
    expect(text).toBe(
      'Indexing /repo in the background as job job-7. The run outlives this call — read its report with job_output job-7, or stop it with job_kill.',
    )
  })

  it('renders explored and contextual files, including unreadable ones', () => {
    expect(renderStructgraph({
      ...base, operation: 'explore', total: 2, truncated: true,
      files: [
        { path: 'a.ts', symbols: [symbol], code: 'code', code_start_line: 1, truncated: true },
        { path: 'b.ts', symbols: [], code: null, truncated: false },
      ],
    })).toMatch(/source truncated[\s\S]*source unavailable for b\.ts/)
    expect(renderStructgraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], related: [relation],
      files: [{ path: 'a.ts', symbols: [], code: 'x', truncated: false }],
    })).toContain('Related:')
  })

  it('renders a single indexed file listing', () => {
    expect(renderStructgraph({
      ...base, operation: 'files', total: 1, truncated: false,
      files: [{ path: 'a.ts', language: 'typescript', size: 10, symbol_count: 2 }],
    })).toContain('a.ts  typescript  2 symbols')
  })

  it('renders ambiguous callers, callees and impact with candidates', () => {
    for (const operation of ['callers', 'callees'] as const) {
      const text = renderStructgraph({
        ...base, operation, symbol: null, relations: [], ambiguous: true,
        candidates: [symbol], total: 0, truncated: false,
      })
      expect(text).toContain('Ambiguous name: 1 declarations match equally in the index:')
      expect(text).not.toContain('No declaration matches')
    }
    const impact = renderStructgraph({
      ...base, operation: 'impact', symbol: null, affected: [], ambiguous: true,
      candidates: [symbol], total: 0, truncated: false, production_count: 0, test_count: 0,
    })
    expect(impact).toContain('Ambiguous name: 1 declarations match equally in the index:')
    expect(impact).not.toContain('No declaration matches')
  })

  it('renders the tests operation for ambiguous, missing and present subjects', () => {
    const ambiguous = renderStructgraph({
      ...base, operation: 'tests', symbol: null, tests: [], ambiguous: true,
      candidates: [symbol], total: 0, truncated: false,
    })
    expect(ambiguous).toContain('Ambiguous name: 1 declarations match equally in the index:')
    const legacy = renderStructgraph({
      ...base, operation: 'tests', symbol: null, tests: [], ambiguous: false,
      total: 0, truncated: false,
    } as unknown as StructgraphToolValue)
    expect(legacy).toContain('No declaration matches')
    const missing = renderStructgraph({
      ...base, operation: 'tests', symbol: null, tests: [], ambiguous: false,
      candidates: [], total: 0, truncated: false,
    })
    expect(missing).toContain('No declaration matches')
    const none = renderStructgraph({
      ...base, operation: 'tests', symbol, tests: [], ambiguous: false,
      candidates: [], total: 0, truncated: false,
    })
    expect(none).toContain('No indexed tests depend on main')
    const found = renderStructgraph({
      ...base, operation: 'tests', symbol, ambiguous: false, candidates: [],
      total: 1, truncated: false,
      tests: [{
        ...symbol, name: 'testDep', path: 'tests/a.spec.ts', is_test: true,
        via: 'calls', distance: 1, route: [],
      }],
    })
    expect(found).toContain('Tests depending on main (1):')
    expect(found).toContain('testDep')
  })

  it('renders every trace ambiguity combination', () => {
    const both = renderStructgraph({
      ...base, operation: 'trace', from: null, to: null, paths: [], ambiguous: false,
      from_candidates: [], to_candidates: [symbol],
    })
    expect(both).toContain('No declaration matches in /repo.')
    expect(both).toContain('Ambiguous to declaration: 1 declarations match equally in the index:')
    expect(both).not.toContain('Ambiguous from declaration')

    const fromOnly = renderStructgraph({
      ...base, operation: 'trace', from: null, to: symbol, paths: [], ambiguous: true,
      from_candidates: [symbol], to_candidates: [],
    })
    expect(fromOnly).toContain('Ambiguous from declaration')
    expect(fromOnly).not.toContain('Ambiguous to declaration')
    expect(fromOnly).not.toContain('No declaration matches')

    const toMissing = renderStructgraph({
      ...base, operation: 'trace', from: symbol, to: null, paths: [], ambiguous: false,
      from_candidates: [], to_candidates: [symbol],
    })
    expect(toMissing).toContain('Ambiguous to declaration')
    expect(toMissing).not.toContain('Ambiguous from declaration')
    expect(toMissing).not.toContain('No declaration matches')

    const toNull = renderStructgraph({
      ...base, operation: 'trace', from: null, to: null, paths: [], ambiguous: true,
      from_candidates: [symbol], to_candidates: [],
    })
    expect(toNull).toContain('Ambiguous from declaration')
    expect(toNull).toContain('No declaration matches in /repo.')
  })

  it('renders file issues when no file matches, clipping details and omitting empty ones', () => {
    const text = renderStructgraph({
      ...base, operation: 'files', files: [], total: 0, truncated: false,
      issues: [
        { path: 'big.ts', reason: 'too_large', detail: 'x'.repeat(240), indexed: false },
        { path: 'empty.ts', reason: 'parse_error', detail: '', indexed: true },
      ],
    })
    expect(text).toContain('No indexed file matches in /repo; the recorded paths below were skipped, excluded or not fully indexed.')
    expect(text).toContain('Skipped, excluded, or failed files (2):')
    expect(text).toContain(`big.ts  [too_large]  ${'x'.repeat(200)}…`)
    expect(text).not.toContain('x'.repeat(201))
    expect(text).toContain('empty.ts  [parse_error]  (indexed with parse errors)')
  })

  it('renders an empty outline, a documented position lookup and a legacy null lookup', () => {
    expect(renderStructgraph({
      ...base, operation: 'outline', file: 'src/none.ts', symbols: [], total: 0, truncated: false,
    })).toContain('No declarations in the index for src/none.ts.')
    const documented = renderStructgraph({
      ...base, operation: 'symbol_at', file: 'app.ts', line: 1,
      symbol: { ...symbol, docstring: 'Does\nthings.' }, ambiguous: false, candidates: [],
    })
    expect(documented).toContain('Symbol at app.ts:1:\n  app.ts:1  function main\n  Does\n  things.')
    const legacy = renderStructgraph({
      ...base, operation: 'symbol_at', file: 'app.ts', line: 2, symbol: null, ambiguous: false,
    } as unknown as StructgraphToolValue)
    expect(legacy).toContain('No declaration covers app.ts:2 in the index.')
  })

  it('renders unresolved sites that all look external and the plural gap wording', () => {
    const sites = [
      { file: 'a.ts', line: 1, name: 'log', source: 'fn:main', likely_external: true },
      { file: 'b.ts', name: 'map', source: 'fn:main', likely_external: true },
    ]
    const external = renderStructgraph({
      ...base, operation: 'unresolved', sites, total: 2, truncated: false, likely_internal_total: 0,
    })
    expect(external).toContain('All listed sites look external or member-called rather than missing workspace edges')
    expect(external).toContain('a.ts:1  [likely external (not a workspace declaration)]')
    expect(external).toContain('b.ts  [likely external (not a workspace declaration)]')
    const plural = renderStructgraph({
      ...base, operation: 'unresolved', sites, total: 2, truncated: false, likely_internal_total: 2,
    })
    expect(plural).toContain('2 unresolved call sites look like a genuine gap')
    expect(plural).toContain('for those callees')
  })

  it('renders an impact whose callers are all tests without a production section', () => {
    const text = renderStructgraph({
      ...base, operation: 'impact', symbol, total: 1, truncated: false, ambiguous: false, candidates: [],
      production_count: 0, test_count: 1,
      affected: [{ ...symbol, name: 'coversMain', path: 'tests/app.spec.ts', is_test: true, via: 'calls', distance: 1, route: [] }],
    })
    expect(text).toContain('Changing main can affect (1):')
    expect(text).toContain('Tests (1):')
    expect(text).not.toContain('Production callers')
  })

  it('renders blank and truncated call-site snippets, both changed sources and context truncation', () => {
    const blank = renderStructgraph({
      ...base, operation: 'callers', symbol, total: 2, truncated: false,
      relations: [
        { ...relation, site_path: 'caller.ts', site_code: '   ' },
        { ...relation, site_path: 'caller.ts', site_code: 'x', site_code_truncated: true },
      ],
    })
    expect(blank).toContain('call site caller.ts:4: (blank line)')
    expect(blank).toContain('call site caller.ts:4: x …')
    for (const [source, phrase] of [
      ['files', 'Changed files from supplied file list:'],
      [undefined, 'Changed files from files changed since indexing (git diff unavailable):'],
    ] as const) {
      const value = {
        ...base, operation: 'changed', files: [], affected: [], ambiguous: false,
        production_count: 0, test_count: 0, total: 0, truncated: false,
        ...source === undefined ? {} : { source },
      } as unknown as StructgraphToolValue
      expect(renderStructgraph(value)).toContain(phrase)
    }
    const context = renderStructgraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], total: 1, truncated: true,
      related: [], files: [],
    })
    expect(context).toContain('Entry points (1 shown; more may exist):')
  })

  it('renders status file issues with missing or empty reason counts', () => {
    const baseStatus = {
      ...base, operation: 'status' as const, indexed: true, file_count: 1, symbol_count: 1,
      edge_count: 0, format_version: 4, indexed_at: 0, languages: [],
    }
    const single = renderStructgraph({ ...baseStatus, file_issue_count: 1 })
    expect(single).toContain('1 skipped, excluded, or failed file was not fully indexed. Run "files"')
    expect(single).not.toContain('parse_error')
    const withCounts = renderStructgraph({
      ...baseStatus, file_issue_count: 2, file_issue_counts: { excluded: 0, parse_error: 2 },
    })
    expect(withCounts).toContain('2 skipped, excluded, or failed files were not fully indexed (parse_error 2).')
  })
})

describe('call labelling and workspace resolution', () => {
  it('labels a call by whichever subject the operation takes', () => {
    expect(callTitle({ operation: 'callers', symbol: 'main' })).toBe('structgraph callers main')
    expect(callTitle({ operation: 'search', query: 'main' })).toBe('structgraph search main')
    expect(callTitle({ operation: 'context', task: 'ship it' })).toBe('structgraph context ship it')
    expect(callTitle({ operation: 'trace', from: 'a', to: 'b' })).toBe('structgraph trace a → b')
    expect(callTitle({ operation: 'trace', from: 'a' })).toBe('structgraph trace a → ?')
    expect(callTitle({ operation: 'files', pattern: '*.ts' })).toBe('structgraph files *.ts')
    expect(callTitle({ operation: 'files', path: 'src' })).toBe('structgraph files src')
    expect(callTitle({ operation: 'status' })).toBe('structgraph status')
  })

  it('prefers an explicit project path over the session workspace', () => {
    const exec = { agent: { session: { header: { cwd: '/session' } } } } as never
    expect(projectRoot({ operation: 'status', project_path: '/explicit' }, exec)).toBe('/explicit')
    expect(projectRoot({ operation: 'status', project_path: '   ' }, exec)).toBe('/session')
    expect(projectRoot({ operation: 'status' }, exec)).toBe('/session')
  })

  it('refuses to guess a workspace when neither is available', () => {
    expect(() => projectRoot({ operation: 'status' }, {} as never))
      .toThrow(/requires a session workspace or an explicit project_path/)
  })
})

describe('the tool plugin', () => {
  /** A store that records the request it received and answers with a minimal valid result. */
  const relation = {
    node: graphNode({ name: 'caller', filePath: 'caller.ts' }),
    edge: { source: StructgraphNodeId('a'), target: StructgraphNodeId('fn:main'), kind: 'calls', line: 4 },
    siteCount: 2,
  }
  const answers: Record<string, unknown> = {
    search: { kind: 'search', nodes: [graphNode()], total: 1, truncated: false },
    node: {
      kind: 'node', node: graphNode(), incoming: [relation], outgoing: [relation],
      alternatives: [graphNode({ name: 'main', filePath: 'other.ts' })],
    },
    callers: { kind: 'callers', subject: graphNode(), relations: [relation], total: 1, truncated: false },
    callees: { kind: 'callees', subject: graphNode(), relations: [relation], total: 1, truncated: false },
    impact: {
      kind: 'impact', subject: graphNode(), total: 1, truncated: false,
      entries: [{ node: graphNode({ name: 'dependent' }), distance: 1, via: 'calls' }],
    },
    changed: {
      kind: 'changed', source: 'staleness',
      files: [{ path: 'app.ts', indexed: true, symbols: [graphNode()] }],
      entries: [{ node: graphNode({ name: 'dependent' }), distance: 1, via: 'calls' }],
      total: 1, truncated: false, ambiguous: false, candidates: [], productionCount: 1, testCount: 0,
    },
    tests: {
      kind: 'tests', subject: graphNode(),
      tests: [{ node: graphNode({ name: 'testDep', filePath: 'tests/app.spec.ts', isTest: true }), distance: 1, via: 'calls' }],
      total: 1, truncated: false, ambiguous: false, candidates: [],
    },
    trace: {
      kind: 'trace', from: graphNode(), to: graphNode({ name: 'far' }),
      paths: [[{ node: graphNode() }, { node: graphNode({ name: 'far' }), edge: relation.edge }]],
    },
    files: {
      kind: 'files', total: 1, truncated: false,
      files: [{ path: 'app.ts', language: 'typescript', size: 10, nodeCount: 2, modifiedAt: 1, indexedAt: 2 }],
    },
    status: {
      kind: 'status', projectRoot: '/repo', fileCount: 1, nodeCount: 1, edgeCount: 0,
      languages: [{ language: 'typescript', fileCount: 1 }], formatVersion: 4, indexedAt: null,
      staleFileCount: 1, staleFileCountTruncated: false,
    },
    outline: { kind: 'outline', file: 'app.ts', nodes: [graphNode()], total: 1, truncated: false },
    symbol_at: { kind: 'symbol_at', symbol: graphNode(), ambiguous: false, candidates: [] },
    unresolved: {
      kind: 'unresolved', total: 1, truncated: false, likelyInternalTotal: 1,
      sites: [{ file: 'caller.ts', line: 4, column: 2, name: 'helper', source: 'fn:main', likelyExternal: false }],
    },
  }
  const seen: StructgraphRequest[] = []
  const indexed: string[] = []
  const indexReport: StructgraphIndexReport = {
    projectRoot: '/repo', filesIndexed: 2, filesSkipped: 1, filesMinified: 3, filesReused: 0, nodeCount: 5, edgeCount: 3,
    unresolvedCount: 1, unresolvedLikelyInternalCount: 1, languages: [{ language: 'typescript', fileCount: 2 }],
  }

  async function mount(
    root: string,
    config?: Record<string, unknown>,
    options: {
      /** A stand-in for the host's `jobs` service; omit to mount a composition that has none. */
      jobs?: unknown
      /** Replaces the stub indexer's body, for the job paths that fail or hang. */
      index?: (projectRoot: string, signal: AbortSignal | undefined) => Promise<StructgraphIndexReport>
      /** Replaces the store's answer for individual operations, keeping the rest. */
      answers?: Record<string, unknown>
      /** A stand-in for the host's subprocess service; omit to mount a composition that has none. */
      subprocess?: unknown
      /** Replaces the stub store's root claim, for availability changes between query and freshness. */
      indexes?: () => Promise<boolean>
    } = {},
  ): Promise<Context> {
    seen.length = 0
    indexed.length = 0
    const ctx = new Context()
    context = ctx
    await ctx.plugin(SessionDataService, [])
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(Structgraph)
    if (options.jobs !== undefined) ctx.provide('jobs', options.jobs)
    if (options.subprocess !== undefined) ctx.provide('subprocess', options.subprocess)
    const store: StructgraphStoreProvider = {
      id: StructgraphStoreId('stub'),
      indexes: options.indexes ?? (() => Promise.resolve(true)),
      query: ((request: StructgraphRequest) => {
        seen.push(request)
        return Promise.resolve(options.answers?.[request.operation] ?? answers[request.operation])
      }) as StructgraphStoreProvider['query'],
    }
    ctx.structgraph.registerStore(store)
    ctx.structgraph.registerIndexer({
      id: StructgraphIndexerId('stub-indexer'),
      canIndex: () => Promise.resolve(true),
      index: options.index ?? ((projectRoot) => {
        indexed.push(projectRoot)
        return Promise.resolve({ ...indexReport, projectRoot })
      }),
    })
    await ctx.plugin(ToolStructgraph, config)
    return ctx
  }

  /**
   * Dispatch one `agent/created` payload, the way the host's agent registry does.
   * @param ctx - the composition root.
   * @param payload - the `{ agent }` payload the plugin's listeners read.
   */
  function emitAgentCreated(ctx: Context, payload: unknown): void {
    ;(ctx as unknown as { emit(name: string, payload: unknown): void }).emit('agent/created', payload)
  }

  it('installs the structural reminder only while structureHint is on', async () => {
    const root = await workspace()
    /** A fake agent scope that records the registrations the plugin makes on it. */
    const scopeNames = (): { names: string[]; scope: { on(name: string): () => boolean } } => {
      const names: string[] = []
      return {
        names,
        scope: {
          on(name: string) {
            names.push(name)
            return () => true
          },
        },
      }
    }

    const off = scopeNames()
    const offCtx = await mount(root, { structureHint: false, updateCheck: false })
    emitAgentCreated(offCtx, { agent: { id: 'agent-off', ctx: off.scope } })
    expect(off.names).toEqual([])

    // The control: the same dispatch on a default composition registers the reminder, so the empty
    // list above is the switch's decision rather than a dispatch that never reached the listener.
    const on = scopeNames()
    const onCtx = await mount(root, { updateCheck: false })
    emitAgentCreated(onCtx, { agent: { id: 'agent-on', ctx: on.scope } })
    expect(on.names).toEqual(['agent/pre-step'])
  })

  function agent(ctx: Context, cwd: string): Agent {
    const scope = ctx.plugin(() => {})
    const id = SessionId('structgraph-unit')
    // The tool runtime only needs the session identity and header; a real Session also needs a
    // host-owned SessionData store, which is a persistence concern these tool tests do not exercise.
    const session = fakeSession(id, cwd)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.register(value)
    return value
  }

  async function call(ctx: Context, owner: Agent, args: Record<string, unknown>, id = 'unit') {
    return executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId(id),
      name: 'structgraph',
      arguments: args,
      agent: owner,
    })
  }

  async function callIndex(ctx: Context, owner: Agent | undefined, args: Record<string, unknown>, id = 'index') {
    return executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId(id),
      name: 'structgraph_index',
      arguments: args,
      ...owner === undefined ? {} : { agent: owner },
    })
  }

  it('contributes its prompt section and schema', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    expect(ctx.tools.getAll().map(tool => tool.name)).toContain('structgraph')
    expect(ctx.tools.getAll().map(tool => tool.name)).toContain('structgraph_index')
    const assembled = await ctx.systemPrompt.assemble()
    expect(assembled.sections.map(section => section.text).join('\n'))
      .toContain('Use structgraph for structural questions')
  })

  it('rejects "index" as an operation on the query tool', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    const result = await call(ctx, owner, { operation: 'index' })
    expect(result.isError).toBe(true)
  })

  it('runs the dedicated index tool against the resolved project root', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    const result = await callIndex(ctx, owner, {})
    expect(result.isError).toBe(false)
    expect(indexed).toEqual([root])
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('Indexed')
    expect(text).toContain('2 files indexed, 1 skipped, 3 generated files left out')
  })

  it('lets the index tool target an explicit project outside any session', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const result = await callIndex(ctx, undefined, { project_path: '/elsewhere' }, 'explicit')
    expect(result.isError).toBe(false)
    expect(indexed).toEqual(['/elsewhere'])
  })

  it('tells the model the workspace index state on every prompt assembly', async () => {
    const root = await workspace({
      '.structgraph/status.json': JSON.stringify({
        indexedAt: Date.UTC(2026, 10, 3, 1, 57),
        filesIndexed: 12, filesMinified: 3, nodeCount: 40, edgeCount: 30,
        unresolvedCount: 5, unresolvedLikelyInternalCount: 2,
      }),
    })
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    const assembly = await ctx.systemPrompt.assemble({ session: owner.session })
    const section = assembly.sections.find(entry => entry.name === 'tool:structgraph')
    expect(section?.text).toContain('Use structgraph for structural questions')
    expect(section?.text).toContain(
      `The code graph for ${root} was built 2026-11-03T01:57Z from 12 files: 40 declarations, 30 relationships. 3 generated files were left out.`,
    )
  })

  it('mentions a recent /structgraph run to the session whose prompt is being assembled', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    recordCommandRun(owner.session.id, {
      input: 'status', text: '已索引：2 文件', ok: true, at: Date.now(),
    })
    const assembly = await ctx.systemPrompt.assemble({ session: owner.session })
    const section = assembly.sections.find(entry => entry.name === 'tool:structgraph')
    expect(section?.text).toContain('the user ran /structgraph status')
    expect(section?.text).toContain('已索引：2 文件')
  })

  it('carries its own timeout budget, distinct from the query tool', async () => {
    const root = await workspace()
    const ctx = await mount(root, { timeoutMs: 5000, indexTimeoutMs: 600_000 })
    expect(ctx.tools.get('structgraph')?.timeoutMs).toBe(5000)
    expect(ctx.tools.get('structgraph_index')?.timeoutMs).toBe(600_000)
  })

  it('runs every operation and passes the resolved bounds down', async () => {
    const root = await workspace({ 'app.ts': 'function main() {}\n' })
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    for (const args of [
      { operation: 'search', query: 'main', kind: 'function', language: 'typescript' },
      { operation: 'node', symbol: 'main', include_code: true },
      { operation: 'callers', symbol: 'main' },
      { operation: 'callees', symbol: 'main' },
      { operation: 'impact', symbol: 'main' },
      { operation: 'changed' },
      { operation: 'tests', symbol: 'main' },
      { operation: 'trace', from: 'main', to: 'main' },
      { operation: 'files', path: 'src', pattern: '*.ts' },
      { operation: 'status' },
      { operation: 'outline', file: 'app.ts' },
      { operation: 'symbol_at', file: 'app.ts', line: 1 },
      { operation: 'unresolved', path: 'src' },
      { operation: 'explore', query: 'main' },
      { operation: 'context', task: 'how does main work' },
    ]) {
      const result = await call(ctx, owner, args, args.operation)
      expect(result.isError, `${args.operation} failed`).toBe(false)
    }
    expect(seen.some(request => request.operation === 'search' && request.kind === 'function')).toBe(true)
  })

  it('forwards the new query filters and projects outline, position and unresolved answers', async () => {
    const root = await workspace({
      'app.ts': 'function main() {}\nline2\nline3\nline4\nline5\nline6\nline7\n',
    })
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    await call(ctx, owner, { operation: 'search', query: 'main', path: 'src', kind: 'function', language: 'typescript' }, 'search-path')
    await call(ctx, owner, { operation: 'node', symbol: 'main', path: 'src' }, 'node-path')
    await call(ctx, owner, { operation: 'callers', symbol: 'main', path: 'src' }, 'callers-path')
    await call(ctx, owner, { operation: 'callees', symbol: 'main', path: 'src' }, 'callees-path')
    await call(ctx, owner, { operation: 'impact', symbol: 'main', path: 'src' }, 'impact-path')
    await call(ctx, owner, { operation: 'trace', from: 'main', to: 'far', from_path: 'src/a.ts', to_path: 'src/b.ts' }, 'trace-paths')
    await call(ctx, owner, { operation: 'trace', from: 'main', to: 'far', path: 'src/shared' }, 'trace-shared')
    const outline = await call(ctx, owner, { operation: 'outline', file: 'app.ts', limit: 5 }, 'outline')
    const at = await call(ctx, owner, { operation: 'symbol_at', file: 'app.ts', line: 2, column: 3 }, 'symbol-at')
    const unresolved = await call(ctx, owner, { operation: 'unresolved', path: 'src', limit: 7 }, 'unresolved')
    expect(seen.find(request => request.operation === 'search'))
      .toMatchObject({ path: 'src', kind: 'function', language: 'typescript' })
    for (const operation of ['node', 'callers', 'callees', 'impact'] as const) {
      expect(seen.find(request => request.operation === operation)).toMatchObject({ path: 'src' })
    }
    const traces = seen.filter(request => request.operation === 'trace')
    expect(traces[0]).toMatchObject({ from: 'main', to: 'far', fromPath: 'src/a.ts', toPath: 'src/b.ts' })
    expect(traces[1]).toMatchObject({ fromPath: 'src/shared', toPath: 'src/shared' })
    expect(seen.find(request => request.operation === 'outline')).toMatchObject({ file: 'app.ts', limit: 5 })
    expect(seen.find(request => request.operation === 'symbol_at')).toMatchObject({ file: 'app.ts', line: 2, column: 3 })
    expect(seen.find(request => request.operation === 'unresolved')).toMatchObject({ path: 'src', limit: 7 })
    expect(outline.isError ? undefined : outline.value).toMatchObject({
      operation: 'outline', file: 'app.ts', symbols: [{ name: 'main' }], total: 1, truncated: false,
    })
    expect(at.isError ? undefined : at.value).toMatchObject({
      operation: 'symbol_at', file: 'app.ts', line: 2, symbol: { name: 'main' }, ambiguous: false,
    })
    expect(unresolved.isError ? undefined : unresolved.value).toMatchObject({
      operation: 'unresolved', total: 1, truncated: false, likely_internal_total: 1,
      sites: [{ file: 'caller.ts', line: 4, column: 2, name: 'helper', likely_external: false }],
    })
    expect(unresolved.isError ? '' : resultText(unresolved)).toContain('caller.ts:4:2  [possible missing edge]')
  })

  it('reads call-site source under one shared budget and labels a spent budget', async () => {
    const root = await workspace({
      'alpha.ts': 'alpha()\n',
      'beta.ts': 'beta()\n',
    })
    const alpha = {
      ...relation,
      node: graphNode({ name: 'alpha', qualifiedName: 'alpha', filePath: 'alpha.ts' }),
      edge: { ...relation.edge, line: 1 },
    }
    const beta = {
      ...relation,
      node: graphNode({ name: 'beta', qualifiedName: 'beta', filePath: 'beta.ts' }),
      edge: { ...relation.edge, line: 1 },
    }
    const ctx = await mount(root, { updateCheck: false, maxSourceChars: 7 }, {
      answers: {
        callers: { kind: 'callers', subject: graphNode(), relations: [alpha, beta], total: 2, truncated: false },
      },
    })
    const result = await call(ctx, agent(ctx, root), { operation: 'callers', symbol: 'main' })
    expect(result.isError).toBe(false)
    const text = resultText(result)
    expect(text).toContain('call site alpha.ts:1: alpha()')
    expect(text).toContain('call site beta.ts:1: (source not included — the call-site source budget is spent or the file could not be read)')
    expect(text).not.toContain('beta()')
    expect(result.isError ? undefined : result.value).toMatchObject({
      operation: 'callers',
      relations: [
        { name: 'alpha', site_path: 'alpha.ts', site_code: 'alpha()' },
        { name: 'beta', site_path: 'beta.ts' },
      ],
    })
    expect(result.isError ? undefined : result.value).not.toMatchObject({ relations: [{}, { site_code: expect.anything() }] })
  })

  it('attaches call-site source and routes to impact, and call-site source to traced hops', async () => {
    const root = await workspace({
      'app.ts': 'line1\nline2\nline3\nline4\nline5\nline6\nreturn far()\n',
      'caller.ts': 'line1\nline2\nreturn helper()\nline4\n',
    })
    const edge = { ...relation.edge, line: 7 }
    const dependent = graphNode({ name: 'dependent', qualifiedName: 'dependent', filePath: 'dep.ts', startLine: 10 })
    const impactAnswer = {
      kind: 'impact', subject: graphNode(), total: 1, truncated: false,
      entries: [{
        node: dependent, distance: 1, via: 'calls', edge,
        site: { file: 'caller.ts', line: 3, column: 2 },
        path: [{ node: graphNode() }, { node: dependent, edge }],
      }],
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { impact: impactAnswer } })
    const owner = agent(ctx, root)
    const impact = await call(ctx, owner, { operation: 'impact', symbol: 'main' }, 'impact-site')
    expect(impact.isError ? undefined : impact.value).toMatchObject({
      operation: 'impact',
      affected: [{
        name: 'dependent', via: 'calls', distance: 1,
        site: { path: 'caller.ts', line: 3, column: 2 },
        route: [{ name: 'main' }, { name: 'dependent' }],
        site_code: 'return helper()',
      }],
    })
    expect(resultText(impact)).toContain('call site caller.ts:3:2: return helper()')
    expect(resultText(impact)).toContain('  route: main → dependent')

    const ctx2 = await mount(root, { updateCheck: false }, {
      answers: {
        trace: {
          kind: 'trace', from: graphNode(), to: graphNode({ name: 'far' }),
          paths: [[{ node: graphNode() }, { node: graphNode({ name: 'far' }), edge }]],
        },
      },
    })
    const trace = await call(ctx2, agent(ctx2, root), { operation: 'trace', from: 'main', to: 'far' }, 'trace-site')
    expect(trace.isError ? undefined : trace.value).toMatchObject({
      operation: 'trace',
      paths: [[{ name: 'main' }, { name: 'far', via: 'calls', site_line: 7, site_path: 'app.ts', site_code: 'return far()' }]],
    })
    expect(resultText(trace)).toContain('call site app.ts:7: return far()')
  })

  it('prefixes query answers with freshness warnings, but never with status or index reports', async () => {
    const root = await workspace()
    const status = answers.status as Record<string, unknown>
    const ctx = await mount(root, { updateCheck: false, backgroundIndex: false }, {
      answers: { status: { ...status, staleFileCount: 2, staleFileCountTruncated: true } },
    })
    const owner = agent(ctx, root)
    const stale = await call(ctx, owner, { operation: 'search', query: 'main' }, 'stale')
    expect(stale.isError ? undefined : stale.value).toMatchObject({
      operation: 'search',
      freshness: { stale_files: 2, stale_files_truncated: true, rebuilding: false, live_rebuild: true },
    })
    const text = resultText(stale)
    expect(text).toContain('[graph freshness] at least 2 indexed files changed on disk or went missing since indexing (the check was capped).')
    expect(text).toContain('call structgraph_index, then re-run this query.')
    expect(await call(ctx, owner, { operation: 'status' }, 'status')).toMatchObject({ isError: false })
    const statusResult = await call(ctx, owner, { operation: 'status' }, 'status-again')
    expect(statusResult.isError ? undefined : statusResult.value).not.toHaveProperty('freshness')
    const indexResult = await callIndex(ctx, owner, {})
    expect(indexResult.isError ? undefined : indexResult.value).not.toHaveProperty('freshness')

    const degradedRoot = await workspace({
      'app.ts': 'function main() {}\n',
      '.structgraph/watch-state.json': JSON.stringify({ watching: false, code: 'WATCH_COST_EXCEEDED', at: 1 }),
    })
    const degradedCtx = await mount(degradedRoot, { updateCheck: false }, {
      answers: { status: { ...status, staleFileCount: 0, staleFileCountTruncated: false } },
    })
    const degraded = await call(degradedCtx, agent(degradedCtx, degradedRoot), { operation: 'search', query: 'main' }, 'degraded')
    expect(degraded.isError ? undefined : degraded.value).toMatchObject({
      operation: 'search',
      freshness: { stale_files: 0, rebuilding: false, live_rebuild: false },
    })
    expect(resultText(degraded)).toContain('[graph freshness] Live rebuilding is NOT running because watching degraded')
  })

  it('marks queries as rebuilding while an index run is in flight and clears the marker afterwards', async () => {
    const root = await workspace()
    let release!: (report: StructgraphIndexReport) => void
    let entered!: () => void
    const gate = new Promise<StructgraphIndexReport>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const ctx = await mount(root, { updateCheck: false, backgroundIndex: false }, {
      index: async (projectRoot) => {
        entered()
        const report = await gate
        return { ...report, projectRoot }
      },
    })
    const owner = agent(ctx, root)
    const pending = callIndex(ctx, owner, {})
    await started
    const during = await call(ctx, owner, { operation: 'search', query: 'main' }, 'during-rebuild')
    expect(during.isError ? undefined : during.value).toMatchObject({
      operation: 'search', freshness: { rebuilding: true },
    })
    expect(resultText(during)).toContain('[graph freshness] An index rebuild is in progress')
    release({ ...indexReport, projectRoot: root })
    await pending
    const after = await call(ctx, owner, { operation: 'search', query: 'main' }, 'after-rebuild')
    expect(after.isError ? undefined : after.value).toMatchObject({
      operation: 'search', freshness: { rebuilding: false },
    })
    expect(resultText(after)).not.toContain('An index rebuild is in progress')
  })

  it('omits source for node unless the model asks for it', async () => {
    const root = await workspace({ 'app.ts': 'function main() {}\n' })
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    const plain = await call(ctx, owner, { operation: 'node', symbol: 'main' }, 'plain')
    expect(plain.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .not.toContain('function main() {}')
  })

  it('attaches the recorded failure to a status answer for a root a store does claim', async () => {
    const root = await workspace({
      '.structgraph/last-error.json': JSON.stringify({ failedAt: 7, message: 'watch rebuild failed', source: 'watch' }),
    })
    const ctx = await mount(root)
    const result = await call(ctx, agent(ctx, root), { operation: 'status' }, 'failed-but-indexed')
    expect(result.isError).toBe(false)
    // A usable graph plus a failed refresh is its own state: both halves travel in one answer.
    expect(result.isError ? undefined : result.value).toMatchObject({
      operation: 'status',
      project_path: root,
      indexed: true,
      last_failure: { failed_at: 7, message: 'watch rebuild failed', source: 'watch' },
    })
  })

  it('reports a degraded watcher in `status` and stays quiet while watching runs', async () => {
    const root = await workspace({
      '.structgraph/watch-state.json': JSON.stringify({ watching: false, code: 'WATCH_COST_EXCEEDED', at: 1_700_000_000_000 }),
    })
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    const degraded = await call(ctx, owner, { operation: 'status' }, 'watch-degraded')
    expect(degraded.isError ? undefined : degraded.value).toMatchObject({
      operation: 'status',
      project_path: root,
      watch: { degraded: true, code: 'WATCH_COST_EXCEEDED', at: 1_700_000_000_000 },
    })

    // Once watching is running the field disappears rather than turning into `degraded: false`:
    // "watching is on" is what every caller already assumes, and only the exception is worth bytes.
    await writeFile(join(root, '.structgraph/watch-state.json'), JSON.stringify({ watching: true, at: 1_700_000_000_001 }))
    const running = await call(ctx, owner, { operation: 'status' }, 'watch-running')
    expect(running.isError ? undefined : running.value).not.toHaveProperty('watch')

    // A record without a reason still reports the degradation; only the quoted code is missing.
    await writeFile(join(root, '.structgraph/watch-state.json'), JSON.stringify({ watching: false, at: 1_700_000_000_002 }))
    const bare = await call(ctx, owner, { operation: 'status' }, 'watch-bare')
    expect(bare.isError ? undefined : bare.value).toMatchObject({
      watch: { degraded: true, at: 1_700_000_000_002 },
    })
  })

  it('exposes persisted engine usage in status and omits it for a legacy sidecar', async () => {
    const summary = {
      indexedAt: 1, filesIndexed: 2, filesMinified: 0, nodeCount: 5, edgeCount: 3,
      unresolvedCount: 0, unresolvedLikelyInternalCount: 0,
    }
    const engine = {
      requested: 'auto', actual: 'mixed', nativeFiles: 4,
      fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 },
    }
    const root = await workspace({ '.structgraph/status.json': JSON.stringify({ ...summary, engine }) })
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    const current = await call(ctx, owner, { operation: 'status' }, 'engine-status')
    expect(current.isError).toBe(false)
    expect(current.isError ? undefined : current.value).toMatchObject({ operation: 'status', indexed: true, engine: ENGINE })
    expect(current.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .toContain('Extraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).')

    await writeFile(join(root, '.structgraph/status.json'), JSON.stringify(summary))
    const legacy = await call(ctx, owner, { operation: 'status' }, 'engine-status-legacy')
    expect(legacy.isError).toBe(false)
    expect(legacy.isError ? undefined : legacy.value).not.toHaveProperty('engine')
  })

  it('projects engine usage from an index report onto the structgraph_index result', async () => {
    const root = await workspace()
    const engine = {
      requested: 'auto' as const, actual: 'mixed' as const, nativeFiles: 4,
      fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 },
    }
    const ctx = await mount(root, undefined, {
      index: async projectRoot => ({ ...indexReport, projectRoot, engine }),
    })
    const owner = agent(ctx, root)
    const result = await callIndex(ctx, owner, {})
    expect(result.isError).toBe(false)
    expect(result.isError ? undefined : result.value).toMatchObject({ engine: ENGINE })
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .toContain('Extraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).')
  })

  it('clamps a model-supplied limit and depth into the configured range', async () => {
    const root = await workspace()
    const ctx = await mount(root, { defaultLimit: 7, maxLimit: 9, defaultDepth: 2, maxDepth: 3 })
    const owner = agent(ctx, root)
    await call(ctx, owner, { operation: 'search', query: 'main' }, 'default')
    await call(ctx, owner, { operation: 'search', query: 'main', limit: 500 }, 'over')
    await call(ctx, owner, { operation: 'search', query: 'main', limit: 0 }, 'under')
    await call(ctx, owner, { operation: 'impact', symbol: 'main', depth: 99 }, 'depth')
    const limits = seen.filter(request => request.operation === 'search').map(request => request.limit)
    expect(limits).toEqual([7, 9, 1])
    expect(seen.find(request => request.operation === 'impact')?.depth).toBe(3)
  })

  it('searches the English identifiers a Chinese task stands for', async () => {
    const root = await workspace({ 'app.ts': 'function main() {}\n' })
    const ctx = await mount(root, { contextSynonyms: { 漏斗: ['funnel'] } })
    const owner = agent(ctx, root)
    const result = await call(ctx, owner, { operation: 'context', task: '报表的漏斗' }, 'zh')
    expect(result.isError).toBe(false)
    // The built-in `报表` reading and the deployment's own `漏斗` reading reach the store together.
    expect(seen.filter(request => request.operation === 'search').map(request => request.query))
      .toEqual(['报表的漏斗', 'report', 'funnel'])
  })

  it.each([
    ['node', { operation: 'node' }, /requires a non-empty "symbol"/],
    ['search', { operation: 'search' }, /requires a non-empty "query"/],
    ['search with a blank query', { operation: 'search', query: '  ' }, /requires a non-empty "query"/],
    ['trace', { operation: 'trace', from: 'a' }, /requires a non-empty "to"/],
    ['context', { operation: 'context' }, /requires a non-empty "task"/],
    ['outline', { operation: 'outline' }, /requires a non-empty "file"/],
    ['symbol_at', { operation: 'symbol_at', file: 'app.ts' }, /requires a positive integer "line"/],
    ['symbol_at with a zero line', { operation: 'symbol_at', file: 'app.ts', line: 0 }, /requires a positive integer "line"/],
    ['symbol_at with a negative column', { operation: 'symbol_at', file: 'app.ts', line: 2, column: -1 }, /requires a non-negative integer "column"/],
  ])('rejects %s without its required argument', async (_label, args, pattern) => {
    const root = await workspace()
    const ctx = await mount(root)
    const owner = agent(ctx, root)
    const result = await call(ctx, owner, args)
    expect(result.isError).toBe(true)
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join('')).toMatch(pattern)
  })

  it('labels the pending card from the call arguments', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const args = { operation: 'callers', symbol: 'main' }
    expect(ctx.tools.get('structgraph')?.presentCall?.(args)).toEqual({
      card: 'generic', title: 'structgraph callers main', kind: 'search', rawInput: args,
    })
  })

  it('labels the pending index card, with and without an explicit project', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    expect(ctx.tools.get('structgraph_index')?.presentCall?.({})).toEqual({
      card: 'generic', title: 'structgraph_index', kind: 'search', rawInput: {},
    })
    const args = { project_path: '/elsewhere' }
    expect(ctx.tools.get('structgraph_index')?.presentCall?.(args)).toEqual({
      card: 'generic', title: 'structgraph_index /elsewhere', kind: 'search', rawInput: args,
    })
  })

  it('fails a call made outside any session workspace', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('no-agent'),
      name: 'structgraph',
      arguments: { operation: 'status' },
    })
    expect(result.isError).toBe(true)
  })

  it.each([
    ['maxSourceFiles', { maxSourceFiles: 0 }],
    ['timeoutMs', { timeoutMs: 0 }],
    ['indexTimeoutMs', { indexTimeoutMs: 0 }],
    ['backgroundIndexThreshold', { backgroundIndexThreshold: 0 }],
  ])('fails loading when %s is out of range', async (field, config) => {
    const root = await workspace()
    await expect(mount(root, config)).rejects.toThrow(new RegExp(field))
  })

  it('answers normally with update checking switched off', async () => {
    // Both tools call `updateChecker?.noteToolUse(...)`, so the disabled path has to prove a call
    // still answers rather than the optional chain short-circuiting the tool itself.
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false })
    const owner = agent(ctx, root)
    expect((await call(ctx, owner, { operation: 'status' })).isError).toBe(false)
    expect((await callIndex(ctx, owner, { project_path: root })).isError).toBe(false)
  })

  interface FakeJobHandle {
    append(text: string): void
    updateProgress(line: string): void
  }

  interface FakeJobHooks {
    cancel(reason?: string): void
    done: Promise<{ status: string; detail?: string; result?: string }>
  }

  interface RecordedJob {
    spec: { owner?: string; kind: string; label: string; run: (handle: FakeJobHandle) => FakeJobHooks }
    output: string[]
    progress: string[]
  }

  /**
   * A stand-in for `@deepseek-ai/dsh-jobs`'s registry. It never runs a producer itself — a test drives
   * the recorded spec's `run` through {@link driveJob}, so both halves of the contract can be asserted:
   * what the tool registered, and what the job body then wrote and settled with.
   */
  function fakeJobs(options: { refuse?: true } = {}) {
    const started: RecordedJob[] = []
    const jobs = {
      start(spec: RecordedJob['spec']): string {
        // The host refuses on two real conditions — no controller for the agent, owner at its cap —
        // and the tool must treat both as "index here instead", so one throw stands in for both.
        if (options.refuse === true) throw new Error('background jobs unavailable: no job controller serves this agent')
        started.push({ spec, output: [], progress: [] })
        return 'job-1'
      },
    }
    return { started, jobs }
  }

  /** Invoke one recorded job's producer face; the caller awaits `hooks.done`. */
  function driveJob(job: RecordedJob): { output: string[]; progress: string[]; hooks: FakeJobHooks } {
    const hooks = job.spec.run({
      append: (text) => { job.output.push(text) },
      updateProgress: (line) => { job.progress.push(line) },
    })
    return { output: job.output, progress: job.progress, hooks }
  }

  /** A workspace whose last run left a status sidecar, which is what `'auto'` sizes it by. */
  async function sizedWorkspace(filesIndexed: number): Promise<string> {
    return workspace({
      '.structgraph/status.json': JSON.stringify({
        indexedAt: Date.UTC(2026, 10, 3, 1, 57),
        filesIndexed, filesMinified: 0, nodeCount: 5, edgeCount: 3,
        unresolvedCount: 0, unresolvedLikelyInternalCount: 0,
      }),
    })
  }

  /** The text blocks one tool result carries, joined as the model reads them. */
  function resultText(result: { content: readonly { type: string; text?: string }[] }): string {
    return result.content.map(block => (block.type === 'text' ? block.text ?? '' : '')).join('')
  }

  /** The structured value of a successful tool call, for shape assertions beside the rendered text. */
  function valueOf(result: Awaited<ReturnType<typeof call>>): Record<string, unknown> {
    expect(result.isError).toBe(false)
    return (result as unknown as { value: Record<string, unknown> }).value
  }

  describe('change and test awareness', () => {
    interface StubGitOutput {
      readonly text?: string
      readonly lossy?: boolean
      readonly exitCode?: number | null
      readonly noStdout?: boolean
      readonly hang?: boolean
    }

    function gitPort(outputs: readonly StubGitOutput[]): { port: GitSpawnPort; specs: GitSpawnSpec[] } {
      const specs: GitSpawnSpec[] = []
      const port: GitSpawnPort = {
        spawn(spec) {
          specs.push(spec)
          const output = outputs[specs.length - 1] ?? { text: '' }
          if (output.hang === true) {
            return {
              done: new Promise(resolve => {
                spec.signal.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGTERM' }), { once: true })
              }),
              collected: { stdout: { readFrom: () => ({ text: '', lossy: false }) } },
            }
          }
          const readFrom = (offset: number): { text: string; lossy: boolean } => {
            expect(offset).toBe(0)
            return { text: output.text ?? '', lossy: output.lossy ?? false }
          }
          return {
            done: Promise.resolve({ exitCode: output.exitCode ?? 0, signal: null }),
            collected: output.noStdout === true ? {} : { stdout: { readFrom } },
          }
        },
      }
      return { port, specs }
    }

    it('discovers tracked and untracked changes through the subprocess port', async () => {
      const root = '/workspace'
      const { port, specs } = gitPort([
        { text: 'src/a.ts\0src/a.ts\0tests/a.spec.ts\0' },
        { text: 'src/a.ts\0new.ts\0tests/a.spec.ts\0' },
      ])
      const changes = await readGitChangedPaths(port, root)
      expect(changes).toEqual(['src/a.ts', 'tests/a.spec.ts', 'new.ts'])
      expect(specs.map(spec => spec.argv)).toEqual([
        ['git', 'diff', '--name-only', '-z', '--relative', 'HEAD', '--'],
        ['git', 'ls-files', '--others', '--exclude-standard', '-z'],
      ])
      for (const spec of specs) {
        expect(spec).toMatchObject({
          cwd: root, graceMs: 500,
          stdio: { stdin: 'ignore', stdout: { maxBytes: GIT_CHANGED_MAX_BYTES }, stderr: { maxBytes: 8192 } },
          env: { GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
        })
        expect(spec.signal).toBeInstanceOf(AbortSignal)
      }
      expect(await readGitChangedPaths(null, root)).toBeUndefined()
      expect(await readGitChangedPaths({}, root)).toBeUndefined()
      const { port: cleanPort, specs: cleanSpecs } = gitPort([{ text: '' }, { text: '' }])
      expect(await readGitChangedPaths(cleanPort, root)).toEqual([])
      expect(cleanSpecs).toHaveLength(2)
    })

    it('falls back when a git query fails, clips output, times out or is cancelled', async () => {
      const root = '/workspace'
      const refusing: GitSpawnPort = {
        spawn: () => { throw new Error('git missing') },
      }
      expect(await readGitChangedPaths(refusing, root)).toBeUndefined()
      expect(await readGitChangedPaths(gitPort([{ text: 'a.ts\0', lossy: true }]).port, root)).toBeUndefined()
      expect(await readGitChangedPaths(gitPort([{ text: 'a.ts\0', exitCode: 1 }]).port, root)).toBeUndefined()
      expect(await readGitChangedPaths(gitPort([{ noStdout: true }]).port, root)).toBeUndefined()
      expect(await readGitChangedPaths(gitPort([{ text: 'a.ts\0' }, { text: 'b.ts\0', lossy: true }]).port, root)).toBeUndefined()
      const aborted = new AbortController()
      aborted.abort()
      const { port: preAborted, specs: noSpecs } = gitPort([])
      expect(await readGitChangedPaths(preAborted, root, aborted.signal)).toBeUndefined()
      expect(noSpecs).toHaveLength(0)
      const { port: cancelled, specs: cancelSpecs } = gitPort([{ hang: true }])
      const controller = new AbortController()
      const pending = readGitChangedPaths(cancelled, root, controller.signal)
      controller.abort()
      expect(await pending).toBeUndefined()
      expect(cancelSpecs[0]?.signal.aborted).toBe(true)
      vi.useFakeTimers()
      try {
        const { port: timedOut, specs: timeoutSpecs } = gitPort([{ hang: true }])
        const slow = readGitChangedPaths(timedOut, root)
        await vi.advanceTimersByTimeAsync(GIT_CHANGED_TIMEOUT_MS)
        expect(await slow).toBeUndefined()
        expect(timeoutSpecs[0]?.signal.aborted).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })

    it('aborts a git command whose signal reports cancelled after the entry check', async () => {
      const root = '/workspace'
      const { port, specs } = gitPort([{ text: 'a.ts\0' }, { text: '' }])
      let reads = 0
      const signal = {
        get aborted() {
          reads += 1
          return reads > 1
        },
        addEventListener() {},
        removeEventListener() {},
      } as unknown as AbortSignal
      expect(await readGitChangedPaths(port, root, signal)).toBeUndefined()
      expect(specs).toHaveLength(1)
      expect(specs[0]?.signal.aborted).toBe(true)
    })

    it('maps git-discovered changed files into the query and projects test-grouped impact', async () => {
      const root = await workspace({
        'app.ts': 'export function main() {}\n',
        'src/caller.ts': 'prodCaller()\n',
        'tests/a.spec.ts': 'testCaller()\n',
      })
      const edgeTo = (target: string) => ({
        source: StructgraphNodeId('fn:edited'), target: StructgraphNodeId(target), kind: 'calls', line: 1,
      })
      const edited = graphNode({
        id: StructgraphNodeId('fn:edited'), name: 'edited', qualifiedName: 'edited', filePath: 'src/a.ts',
      })
      const testEdited = graphNode({
        id: StructgraphNodeId('fn:coversEdited'), name: 'coversEdited', qualifiedName: 'coversEdited',
        filePath: 'tests/a.spec.ts', isTest: true,
      })
      const prodCaller = graphNode({
        id: StructgraphNodeId('fn:prodCaller'), name: 'prodCaller', qualifiedName: 'prodCaller', filePath: 'src/caller.ts',
      })
      const testCaller = graphNode({
        id: StructgraphNodeId('fn:testCaller'), name: 'testCaller', qualifiedName: 'testCaller',
        filePath: 'tests/a.spec.ts', isTest: true,
      })
      const changedAnswer = {
        kind: 'changed', source: 'git',
        files: [
          { path: 'src/a.ts', indexed: true, symbols: [edited] },
          { path: 'tests/a.spec.ts', indexed: true, isTest: true, symbols: [testEdited] },
          { path: 'src/new.ts', indexed: false, symbols: [] },
        ],
        entries: [
          {
            node: prodCaller, distance: 1, via: 'calls',
            edge: edgeTo('fn:prodCaller'), site: { file: 'src/caller.ts', line: 1, column: 2 },
            path: [{ node: edited }, { node: prodCaller, edge: edgeTo('fn:prodCaller') }],
          },
          {
            node: testCaller, distance: 2, via: 'calls',
            edge: edgeTo('fn:testCaller'), site: { file: 'tests/a.spec.ts', line: 1, column: 0 },
            path: [
              { node: edited },
              { node: testEdited, edge: edgeTo('fn:coversEdited') },
              { node: testCaller, edge: edgeTo('fn:testCaller') },
            ],
          },
        ],
        total: 2, truncated: false, ambiguous: false, candidates: [], productionCount: 1, testCount: 1,
      }
      const git = gitPort([
        { text: 'src/a.ts\0tests/a.spec.ts\0' },
        { text: 'src/new.ts\0tests/a.spec.ts\0' },
      ])
      const ctx = await mount(root, { updateCheck: false }, { subprocess: git.port, answers: { changed: changedAnswer } })
      const result = await call(ctx, agent(ctx, root), { operation: 'changed', depth: 3, limit: 7 })
      expect(result.isError).toBe(false)
      expect(git.specs).toHaveLength(2)
      expect(seen.find(request => request.operation === 'changed')).toMatchObject({
        operation: 'changed', projectRoot: root,
        files: ['src/a.ts', 'tests/a.spec.ts', 'src/new.ts'], source: 'git', depth: 3, limit: 7,
      })
      expect(result.isError ? undefined : result.value).toMatchObject({
        operation: 'changed', project_path: root, source: 'git',
        production_count: 1, test_count: 1, total: 2, truncated: false,
        files: [
          { path: 'src/a.ts', indexed: true, symbols: [{ name: 'edited' }] },
          { path: 'tests/a.spec.ts', indexed: true, is_test: true, symbols: [{ name: 'coversEdited', is_test: true }] },
          { path: 'src/new.ts', indexed: false, symbols: [] },
        ],
        affected: [
          {
            name: 'prodCaller', path: 'src/caller.ts', via: 'calls', distance: 1,
            site: { path: 'src/caller.ts', line: 1, column: 2 }, site_code: 'prodCaller()',
            route: [{ name: 'edited' }, { name: 'prodCaller', via: 'calls', site_line: 1 }],
          },
          {
            name: 'testCaller', path: 'tests/a.spec.ts', is_test: true, via: 'calls', distance: 2,
            site: { path: 'tests/a.spec.ts', line: 1, column: 0 }, site_code: 'testCaller()',
            route: [{ name: 'edited' }, { name: 'coversEdited', via: 'calls' }, { name: 'testCaller', via: 'calls' }],
          },
        ],
      })
      const value = result.isError ? undefined : result.value as { affected?: Record<string, unknown>[] }
      expect(value?.affected?.[0]).not.toHaveProperty('is_test')
      const text = resultText(result)
      expect(text).toContain('Changed files from git diff:')
      expect(text).toContain('  src/a.ts\n')
      expect(text).toContain('  tests/a.spec.ts (test)')
      expect(text).toContain('  src/new.ts (not indexed)')
      expect(text).toContain('    (no indexed declarations)')
      expect(text).toContain('    tests/a.spec.ts:1  function coversEdited (test)')
      expect(text).toContain('Affected by these changes (2):')
      expect(text).toContain('Production callers (1):')
      expect(text).toContain('Tests (1):')
      expect(text).toContain('src/caller.ts:1  function prodCaller  [1 hop, via calls]')
      expect(text).toContain('call site src/caller.ts:1:2: prodCaller()')
      expect(text).toContain('route: edited → prodCaller')
      expect(text).toContain('tests/a.spec.ts:1  function testCaller (test)  [2 hops, via calls]')
      expect(text).toContain('call site tests/a.spec.ts:1:0: testCaller()')
      expect(text).toContain('route: edited → coversEdited → testCaller')
    })

    it('falls back to indexed staleness when git is unavailable and explains an empty change set', async () => {
      const root = await workspace()
      const { port } = gitPort([{ exitCode: 1 }])
      const ctx = await mount(root, { updateCheck: false }, {
        subprocess: port,
        answers: {
          changed: {
            kind: 'changed', source: 'staleness', files: [], entries: [],
            total: 0, truncated: false, ambiguous: false, candidates: [], productionCount: 0, testCount: 0,
          },
        },
      })
      const result = await call(ctx, agent(ctx, root), { operation: 'changed' })
      expect(result.isError).toBe(false)
      const request = seen.find(entry => entry.operation === 'changed')
      expect(request).toMatchObject({ operation: 'changed', projectRoot: root, depth: 2, limit: 20 })
      expect(request).not.toHaveProperty('files')
      expect(result.isError ? undefined : result.value).toMatchObject({
        operation: 'changed', source: 'staleness', files: [], affected: [], production_count: 0, test_count: 0,
      })
      const text = resultText(result)
      expect(text).toContain('Changed files from files changed since indexing (git diff unavailable):')
      expect(text).toContain('No changed files were reported by git diff or the graph store.')
      expect(text).toContain('No indexed declarations depend on these changed files')
    })

    it('projects and renders the tests that depend on a symbol', async () => {
      const root = await workspace({ 'tests/a.spec.ts': 'testCaller()\n' })
      const subject = graphNode({ name: 'main', qualifiedName: 'main', filePath: 'app.ts' })
      const wrapped = graphNode({ name: 'wrapped', qualifiedName: 'wrapped', filePath: 'app.ts' })
      const testCaller = graphNode({
        name: 'testCaller', qualifiedName: 'testCaller', filePath: 'tests/a.spec.ts', isTest: true,
      })
      const edge = (source: string, target: string) => ({
        source: StructgraphNodeId(source), target: StructgraphNodeId(target), kind: 'calls', line: 1,
      })
      const answer = {
        kind: 'tests', subject,
        tests: [{
          node: testCaller, distance: 2, via: 'calls',
          edge: edge('fn:wrapped', 'fn:testCaller'), site: { file: 'tests/a.spec.ts', line: 1, column: 2 },
          path: [
            { node: subject },
            { node: wrapped, edge: edge('fn:main', 'fn:wrapped') },
            { node: testCaller, edge: edge('fn:wrapped', 'fn:testCaller') },
          ],
        }],
        total: 1, truncated: false, ambiguous: false, candidates: [],
      }
      const ctx = await mount(root, { updateCheck: false }, { answers: { tests: answer } })
      const result = await call(ctx, agent(ctx, root), { operation: 'tests', symbol: 'main', path: 'src', depth: 3, limit: 9 })
      expect(result.isError).toBe(false)
      expect(seen.find(entry => entry.operation === 'tests')).toMatchObject({
        operation: 'tests', projectRoot: root, symbol: 'main', path: 'src', depth: 3, limit: 9,
      })
      expect(result.isError ? undefined : result.value).toMatchObject({
        operation: 'tests', project_path: root, symbol: { name: 'main' },
        tests: [{
          name: 'testCaller', path: 'tests/a.spec.ts', is_test: true, via: 'calls', distance: 2,
          site: { path: 'tests/a.spec.ts', line: 1, column: 2 }, site_code: 'testCaller()',
          route: [{ name: 'main' }, { name: 'wrapped', via: 'calls' }, { name: 'testCaller', via: 'calls' }],
        }],
        total: 1, truncated: false, ambiguous: false, candidates: [],
      })
      const text = resultText(result)
      expect(text).toContain('Tests depending on main (1):')
      expect(text).toContain('tests/a.spec.ts:1  function testCaller (test)  [2 hops, via calls]')
      expect(text).toContain('call site tests/a.spec.ts:1:2: testCaller()')
      expect(text).toContain('route: main → wrapped → testCaller')
    })

    it('projects skipped-file issues and status reason counts', async () => {
      const root = await workspace()
      const ctx = await mount(root, { updateCheck: false }, {
        answers: {
          files: {
            kind: 'files', total: 1, truncated: false,
            files: [{ path: 'src/app.ts', language: 'typescript', size: 12, nodeCount: 1, modifiedAt: 1, indexedAt: 2 }],
            issues: [
              { path: 'assets/big.bin', reason: 'too_large', detail: 'file exceeds 1 MiB', indexed: false },
              { path: 'tests/broken.spec.ts', reason: 'parse_error', detail: 'unexpected token', indexed: true },
            ],
            issueTotal: 3, issuesTruncated: true,
          },
          status: {
            kind: 'status', projectRoot: root, fileCount: 1, nodeCount: 1, edgeCount: 0,
            languages: [{ language: 'typescript', fileCount: 1 }], formatVersion: 4, indexedAt: 2,
            staleFileCount: 0, staleFileCountTruncated: false,
            fileIssueCount: 3, fileIssueCounts: { excluded: 1, parse_error: 1, too_large: 1 },
          },
        },
      })
      const owner = agent(ctx, root)
      const files = await call(ctx, owner, { operation: 'files', path: 'src', limit: 2 }, 'files-issues')
      expect(files.isError).toBe(false)
      expect(seen.find(entry => entry.operation === 'files')).toMatchObject({
        operation: 'files', projectRoot: root, path: 'src', limit: 2,
      })
      expect(files.isError ? undefined : files.value).toMatchObject({
        operation: 'files', project_path: root, total: 1, truncated: false,
        files: [{ path: 'src/app.ts', language: 'typescript', size: 12, symbol_count: 1 }],
        issues: [
          { path: 'assets/big.bin', reason: 'too_large', detail: 'file exceeds 1 MiB', indexed: false },
          { path: 'tests/broken.spec.ts', reason: 'parse_error', detail: 'unexpected token', indexed: true },
        ],
        issue_total: 3, issues_truncated: true,
      })
      const filesText = resultText(files)
      expect(filesText).toContain('Skipped, excluded, or failed files (2 of 3 shown):')
      expect(filesText).toContain('assets/big.bin  [too_large]  file exceeds 1 MiB')
      expect(filesText).toContain('tests/broken.spec.ts  [parse_error]  (indexed with parse errors)  unexpected token')
      const status = await call(ctx, owner, { operation: 'status' }, 'status-issues')
      expect(status.isError).toBe(false)
      expect(status.isError ? undefined : status.value).toMatchObject({
        operation: 'status', indexed: true,
        file_issue_count: 3, file_issue_counts: { excluded: 1, parse_error: 1, too_large: 1 },
      })
      expect(resultText(status)).toContain(
        '3 skipped, excluded, or failed files were not fully indexed (excluded 1, parse_error 1, too_large 1). Run "files" to list their paths and reasons before concluding a file does not exist or is unsupported.',
      )
    })

    it('projects test flags and computes impact group counts when the store omits them', async () => {
      const root = await workspace({
        'src/caller.ts': 'prodCaller()\n',
        'tests/a.spec.ts': 'testCaller()\n',
      })
      const subject = graphNode({ name: 'main', qualifiedName: 'main', filePath: 'app.ts' })
      const wrapped = graphNode({ name: 'wrapped', qualifiedName: 'wrapped', filePath: 'app.ts' })
      const prodCaller = graphNode({
        name: 'prodCaller', qualifiedName: 'prodCaller', filePath: 'src/caller.ts',
      })
      const testCaller = graphNode({
        name: 'testCaller', qualifiedName: 'testCaller', filePath: 'tests/a.spec.ts', isTest: true,
      })
      const edge = (source: string, target: string) => ({
        source: StructgraphNodeId(source), target: StructgraphNodeId(target), kind: 'calls', line: 1,
      })
      const answer = {
        kind: 'impact', subject, total: 2, truncated: false, ambiguous: false, candidates: [],
        entries: [
          {
            node: prodCaller, distance: 1, via: 'calls',
            edge: edge('fn:main', 'fn:prodCaller'), site: { file: 'src/caller.ts', line: 1, column: 0 },
            path: [{ node: subject }, { node: prodCaller, edge: edge('fn:main', 'fn:prodCaller') }],
          },
          {
            node: testCaller, distance: 2, via: 'calls',
            edge: edge('fn:wrapped', 'fn:testCaller'), site: { file: 'tests/a.spec.ts', line: 1, column: 0 },
            path: [
              { node: subject },
              { node: wrapped, edge: edge('fn:main', 'fn:wrapped') },
              { node: testCaller, edge: edge('fn:wrapped', 'fn:testCaller') },
            ],
          },
        ],
      }
      const ctx = await mount(root, { updateCheck: false }, { answers: { impact: answer } })
      const result = await call(ctx, agent(ctx, root), { operation: 'impact', symbol: 'main' })
      expect(result.isError).toBe(false)
      expect(result.isError ? undefined : result.value).toMatchObject({
        operation: 'impact', production_count: 1, test_count: 1,
        affected: [
          {
            name: 'prodCaller', via: 'calls', distance: 1, site_code: 'prodCaller()',
            route: [{ name: 'main' }, { name: 'prodCaller' }],
          },
          {
            name: 'testCaller', is_test: true, via: 'calls', distance: 2, site_code: 'testCaller()',
            route: [{ name: 'main' }, { name: 'wrapped' }, { name: 'testCaller' }],
          },
        ],
      })
      const value = result.isError ? undefined : result.value as { affected?: Record<string, unknown>[] }
      expect(value?.affected?.[0]).not.toHaveProperty('is_test')
      const text = resultText(result)
      expect(text).toContain('Changing main can affect (2):')
      expect(text).toContain('Production callers (1):')
      expect(text).toContain('Tests (1):')
      expect(text).toContain('src/caller.ts:1  function prodCaller  [1 hop, via calls]')
      expect(text).toContain('tests/a.spec.ts:1  function testCaller (test)  [2 hops, via calls]')
      expect(text).toContain('route: main → wrapped → testCaller')
    })
  })

  describe('background indexing', () => {
    it('hands a large refresh to a background job and answers with its id', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      const owner = agent(ctx, root)
      const result = await callIndex(ctx, owner, {})
      expect(result.isError).toBe(false)
      // A job means the call did not index anything itself.
      expect(indexed).toEqual([])
      expect(registry.started).toHaveLength(1)
      expect(registry.started[0]?.spec).toMatchObject({
        owner: owner.id,
        kind: 'structgraph-index',
        label: `structgraph index ${root}`,
      })
      const text = resultText(result)
      expect(text).toContain(`Indexing ${root} in the background as job job-1.`)
      expect(text).toContain('job_output job-1')
    })

    it('indexes synchronously below the auto threshold', async () => {
      const root = await sizedWorkspace(999)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      await callIndex(ctx, agent(ctx, root), {})
      expect(registry.started).toHaveLength(0)
      expect(indexed).toEqual([root])
    })

    it('indexes synchronously when no earlier run has sized the workspace', async () => {
      const root = await workspace()
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      await callIndex(ctx, agent(ctx, root), {})
      expect(registry.started).toHaveLength(0)
      expect(indexed).toEqual([root])
    })

    it('decides "auto" by the configured threshold', async () => {
      const root = await sizedWorkspace(4)
      const registry = fakeJobs()
      const ctx = await mount(root, { backgroundIndexThreshold: 4 }, { jobs: registry.jobs })
      await callIndex(ctx, agent(ctx, root), {})
      expect(registry.started).toHaveLength(1)
    })

    it('always uses a job when backgroundIndex is true, however small the workspace', async () => {
      const root = await workspace()
      const registry = fakeJobs()
      const ctx = await mount(root, { backgroundIndex: true }, { jobs: registry.jobs })
      await callIndex(ctx, agent(ctx, root), {})
      expect(registry.started).toHaveLength(1)
      expect(indexed).toEqual([])
    })

    it('never uses a job when backgroundIndex is false, however large the workspace', async () => {
      const root = await sizedWorkspace(5000)
      const registry = fakeJobs()
      const ctx = await mount(root, { backgroundIndex: false }, { jobs: registry.jobs })
      await callIndex(ctx, agent(ctx, root), {})
      expect(registry.started).toHaveLength(0)
      expect(indexed).toEqual([root])
    })

    it('indexes synchronously when the composition has no jobs service', async () => {
      const root = await sizedWorkspace(5000)
      const ctx = await mount(root)
      await callIndex(ctx, agent(ctx, root), {})
      expect(indexed).toEqual([root])
    })

    it('falls back to a synchronous run when the registry refuses the registration', async () => {
      const root = await sizedWorkspace(5000)
      const registry = fakeJobs({ refuse: true })
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      const result = await callIndex(ctx, agent(ctx, root), {})
      expect(result.isError).toBe(false)
      expect(indexed).toEqual([root])
      expect(resultText(result)).toContain('files indexed')
    })

    it('runs the job to completion and reports what it wrote', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      await callIndex(ctx, agent(ctx, root), {})
      const job = registry.started[0] as RecordedJob
      const { output, progress, hooks } = driveJob(job)
      const outcome = await hooks.done
      expect(progress).toEqual([`indexing ${root}`])
      expect(output).toEqual([`Indexed ${root}: 2 files, 5 symbols, 3 relationships.\n`])
      expect(outcome.status).toBe('completed')
      expect(outcome.result).toContain(`Indexed ${root}:`)
      expect(outcome.result).toContain('2 files indexed, 1 skipped, 3 generated files left out.')
    })

    it('reports a failed run through the job instead of throwing', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, {
        jobs: registry.jobs,
        index: () => Promise.reject(new Error('stub exploded')),
      })
      await callIndex(ctx, agent(ctx, root), {})
      const { output, hooks } = driveJob(registry.started[0] as RecordedJob)
      const outcome = await hooks.done
      expect(output).toEqual([`structgraph index failed for ${root}: stub exploded\n`])
      expect(outcome).toEqual({ status: 'failed', detail: 'stub exploded' })
    })

    it('reports a non-Error rejection as its string form', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, {
        jobs: registry.jobs,
        index: () => Promise.reject('plain string'),
      })
      await callIndex(ctx, agent(ctx, root), {})
      const { output, hooks } = driveJob(registry.started[0] as RecordedJob)
      expect(await hooks.done).toEqual({ status: 'failed', detail: 'plain string' })
      expect(output[0]).toContain('plain string')
    })

    it('stops a running job through its cancellation hook', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      let seen: AbortSignal | undefined
      const ctx = await mount(root, undefined, {
        jobs: registry.jobs,
        // Answers only when cancelled, so the job is still running when the hook fires. The up-front
        // check covers the other ordering: the run may start after the abort already happened.
        index: (_projectRoot, signal) => {
          seen = signal
          if (signal?.aborted === true) return Promise.reject(new Error('index aborted'))
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('index aborted')))
          })
        },
      })
      await callIndex(ctx, agent(ctx, root), {})
      const { output, hooks } = driveJob(registry.started[0] as RecordedJob)
      hooks.cancel('the model changed its mind')
      expect(await hooks.done).toEqual({ status: 'failed', detail: 'index aborted' })
      expect(seen?.aborted).toBe(true)
      expect(output).toEqual([`structgraph index failed for ${root}: index aborted\n`])
    })
  })

  it('keeps the rebuild mark while a second indexing run for the same root is still running', async () => {
    const root = await workspace()
    const gates: { promise: Promise<StructgraphIndexReport>; resolve: (report: StructgraphIndexReport) => void }[] = []
    const ctx = await mount(root, { updateCheck: false }, {
      index: (projectRoot) => {
        let resolve!: (report: StructgraphIndexReport) => void
        const promise = new Promise<StructgraphIndexReport>((res) => { resolve = res })
        gates.push({ promise, resolve })
        return promise.then(report => ({ ...report, projectRoot }))
      },
    })
    const owner = agent(ctx, root)
    const first = callIndex(ctx, owner, {}, 'first')
    const second = callIndex(ctx, owner, {}, 'second')
    await vi.waitFor(() => expect(gates).toHaveLength(2))
    gates[0]!.resolve({ ...indexReport, projectRoot: root })
    expect((await first).isError).toBe(false)
    gates[1]!.resolve({ ...indexReport, projectRoot: root })
    expect((await second).isError).toBe(false)
  })

  it('fills optional fields an older store omits with empty lists and zero counts', async () => {
    const root = await workspace()
    const prod = graphNode({ name: 'prodCaller', filePath: 'src/caller.ts' })
    const test = graphNode({ name: 'testCaller', filePath: 'tests/a.spec.ts', isTest: true })
    const ctx = await mount(root, { updateCheck: false }, {
      answers: {
        node: { kind: 'node', node: null, incoming: [], outgoing: [], alternatives: [] },
        callers: { kind: 'callers', subject: null, relations: [], total: 0, truncated: false },
        callees: { kind: 'callees', subject: null, relations: [], total: 0, truncated: false },
        impact: { kind: 'impact', subject: null, entries: [], total: 0, truncated: false },
        tests: { kind: 'tests', subject: null, tests: [], total: 0, truncated: false },
        trace: { kind: 'trace', from: null, to: null, paths: [] },
        symbol_at: { kind: 'symbol_at', symbol: null },
        changed: {
          kind: 'changed', source: 'files',
          files: [{ path: 'src/caller.ts', indexed: true, symbols: [] }],
          entries: [
            { node: prod, distance: 1, via: 'calls' },
            { node: test, distance: 2, via: 'calls' },
          ],
          total: 2, truncated: false,
        },
        unresolved: {
          kind: 'unresolved', total: 1, truncated: false, likelyInternalTotal: 0,
          sites: [{ file: 'src/caller.ts', name: 'helper', source: 'fn:main', likelyExternal: false }],
        },
      },
    })
    const owner = agent(ctx, root)
    expect(valueOf(await call(ctx, owner, { operation: 'node', symbol: 'missing' }))).toMatchObject({
      operation: 'node', symbol: null, incoming: [], outgoing: [], alternatives: [],
      ambiguous: false, candidates: [], code: null,
    })
    for (const operation of ['callers', 'callees'] as const) {
      expect(valueOf(await call(ctx, owner, { operation, symbol: 'main' }))).toMatchObject({
        operation, symbol: null, relations: [], ambiguous: false, candidates: [], total: 0, truncated: false,
      })
    }
    expect(valueOf(await call(ctx, owner, { operation: 'impact', symbol: 'main' }))).toMatchObject({
      symbol: null, affected: [], ambiguous: false, candidates: [], production_count: 0, test_count: 0,
    })
    expect(valueOf(await call(ctx, owner, { operation: 'tests', symbol: 'main' }))).toMatchObject({
      symbol: null, tests: [], ambiguous: false, candidates: [], total: 0, truncated: false,
    })
    expect(valueOf(await call(ctx, owner, { operation: 'trace', from: 'a', to: 'b' }))).toMatchObject({
      from: null, to: null, paths: [], ambiguous: false, from_candidates: [], to_candidates: [],
    })
    expect(valueOf(await call(ctx, owner, { operation: 'symbol_at', file: 'app.ts', line: 1 }))).toMatchObject({
      symbol: null, ambiguous: false, candidates: [], file: 'app.ts', line: 1,
    })
    const changed = valueOf(await call(ctx, owner, { operation: 'changed', path: 'src' }))
    expect(changed).toMatchObject({
      source: 'files', ambiguous: false, production_count: 1, test_count: 1, total: 2, truncated: false,
    })
    expect(changed.affected).toEqual([
      expect.objectContaining({ name: 'prodCaller' }),
      expect.objectContaining({ name: 'testCaller', is_test: true }),
    ])
    const unresolved = valueOf(await call(ctx, owner, { operation: 'unresolved', path: 'src' }))
    expect(unresolved.sites).toEqual([
      { file: 'src/caller.ts', name: 'helper', source: 'fn:main', likely_external: false },
    ])
    expect(unresolved).toMatchObject({ likely_internal_total: 0, total: 1, truncated: false })
    const requestWithPath = (operation: string): { path?: string } | undefined =>
      seen.find(request => request.operation === operation) as unknown as { path?: string } | undefined
    expect(requestWithPath('changed')?.path).toBe('src')
    expect(requestWithPath('unresolved')?.path).toBe('src')
    valueOf(await call(ctx, owner, { operation: 'unresolved' }))
    const unresolvedRequests = seen.filter(request => request.operation === 'unresolved') as unknown as { path?: string }[]
    expect(unresolvedRequests.map(request => request.path)).toEqual(['src', undefined])
  })

  it('projects candidate declarations for every ambiguous lookup', async () => {
    const root = await workspace()
    const candidate = graphNode({ name: 'main', filePath: 'src/main.ts', startLine: 3 })
    const ambiguous = { ambiguous: true, candidates: [candidate] }
    const ctx = await mount(root, { updateCheck: false }, {
      answers: {
        node: { kind: 'node', node: null, incoming: [], outgoing: [], alternatives: [], ...ambiguous },
        callers: { kind: 'callers', subject: null, relations: [], total: 0, truncated: false, ...ambiguous },
        callees: { kind: 'callees', subject: null, relations: [], total: 0, truncated: false, ...ambiguous },
        impact: { kind: 'impact', subject: null, entries: [], total: 0, truncated: false, ...ambiguous },
        tests: { kind: 'tests', subject: null, tests: [], total: 0, truncated: false, ...ambiguous },
        trace: {
          kind: 'trace', from: null, to: null, paths: [], ambiguous: true,
          fromCandidates: [candidate], toCandidates: [candidate],
        },
        symbol_at: { kind: 'symbol_at', symbol: null, ...ambiguous },
      },
    })
    const owner = agent(ctx, root)
    const projected = [expect.objectContaining({ name: 'main', path: 'src/main.ts', line: 3 })]
    for (const operation of ['node', 'callers', 'callees', 'impact', 'tests'] as const) {
      const value = valueOf(await call(ctx, owner, { operation, symbol: 'main' }))
      expect(value.ambiguous).toBe(true)
      expect(value.candidates).toEqual(projected)
    }
    const trace = valueOf(await call(ctx, owner, { operation: 'trace', from: 'a', to: 'b' }))
    expect(trace.from_candidates).toEqual(projected)
    expect(trace.to_candidates).toEqual(projected)
    const at = valueOf(await call(ctx, owner, { operation: 'symbol_at', file: 'src/main.ts', line: 3 }))
    expect(at.ambiguous).toBe(true)
    expect(at.candidates).toEqual(projected)
  })

  it('derives missing issue totals, truncation flags and status counts from older answers', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false }, {
      answers: {
        files: {
          kind: 'files', total: 1, truncated: false,
          files: [{ path: 'app.ts', language: 'typescript', size: 10, nodeCount: 2, modifiedAt: 1, indexedAt: 2, isTest: true }],
          issues: [{ path: 'bad.ts', reason: 'parse_error', detail: 'oops', indexed: true }],
        },
        status: { ...(answers.status as Record<string, unknown>), fileIssueCount: 2 },
      },
    })
    const owner = agent(ctx, root)
    expect(valueOf(await call(ctx, owner, { operation: 'files' }))).toMatchObject({
      files: [{ path: 'app.ts', symbol_count: 2, is_test: true }],
      issues: [{ path: 'bad.ts', reason: 'parse_error', detail: 'oops', indexed: true }],
      issue_total: 1, issues_truncated: false,
    })
    const status = valueOf(await call(ctx, owner, { operation: 'status' }))
    expect(status).toMatchObject({ indexed: true, file_issue_count: 2 })
    expect(status).not.toHaveProperty('file_issue_counts')
  })

  it('returns the bare answer when the store stops claiming the root after answering', async () => {
    const root = await workspace()
    let claims = 0
    const ctx = await mount(root, { updateCheck: false }, {
      indexes: () => Promise.resolve(claims++ === 0),
    })
    const result = await call(ctx, agent(ctx, root), { operation: 'search', query: 'main' })
    expect(result.isError).toBe(false)
    expect(valueOf(result)).not.toHaveProperty('freshness')
    expect(claims).toBe(2)
  })

  it('passes path filters through explore and context searches', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false })
    const owner = agent(ctx, root)
    valueOf(await call(ctx, owner, { operation: 'explore', query: 'main', path: 'src' }))
    valueOf(await call(ctx, owner, { operation: 'context', task: 'main', path: 'src' }))
    const searches = seen.filter(request => request.operation === 'search') as unknown as { path?: string }[]
    expect(searches.length).toBeGreaterThanOrEqual(2)
    expect(searches.every(request => request.path === 'src')).toBe(true)
  })

  it('marks call-site snippets truncated at the shared source budget', async () => {
    const root = await workspace({ 'app.ts': 'alpha()\n' })
    const atLineOne = { ...relation, node: graphNode({ filePath: 'app.ts' }), edge: { ...relation.edge, line: 1 } }
    const ctx = await mount(root, { updateCheck: false, maxSourceChars: 4 }, {
      answers: { callers: { kind: 'callers', subject: graphNode(), relations: [atLineOne], total: 1, truncated: false } },
    })
    const result = await call(ctx, agent(ctx, root), { operation: 'callers', symbol: 'main' })
    expect(valueOf(result).relations).toEqual([
      expect.objectContaining({ site_path: 'app.ts', site_line: 1, site_code: 'alph', site_code_truncated: true }),
    ])
    expect(resultText(result)).toContain('call site app.ts:1: alph …')
  })
})

describe('status against a root no store claims', () => {
  async function mountWithoutStore(root: string): Promise<Context> {
    const ctx = new Context()
    context = ctx
    await ctx.plugin(SessionDataService, [])
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(Structgraph)
    await ctx.plugin(ToolStructgraph)
    return ctx
  }

  function owner(ctx: Context, cwd: string): Agent {
    const scope = ctx.plugin(() => {})
    const id = SessionId('structgraph-unindexed')
    const session = fakeSession(id, cwd)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.register(value)
    return value
  }

  it('answers indexed:false rather than failing when nothing claims the root', async () => {
    const root = await workspace()
    const ctx = await mountWithoutStore(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('unindexed-status'),
      name: 'structgraph',
      arguments: { operation: 'status' },
      agent: owner(ctx, root),
    })
    expect(result.isError).toBe(false)
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toBe(`No index for \`${root}\`. Run structgraph_index to build one.`)
  })

  it('explains a workspace with no index by the failure recorded beside it', async () => {
    const root = await workspace({
      '.structgraph/last-error.json': JSON.stringify({
        failedAt: 1_793_842_027_787, message: 'UNIQUE constraint failed: nodes.id', source: 'tool',
      }),
    })
    const ctx = await mountWithoutStore(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('failed-status'),
      name: 'structgraph',
      arguments: { operation: 'status' },
      agent: owner(ctx, root),
    })
    expect(result.isError).toBe(false)
    // The record is converted to the answer's snake_case shape at this boundary; the on-disk file
    // stays camelCase so the two sides agree with everything else that reads it.
    expect(result.isError ? undefined : result.value).toMatchObject({
      operation: 'status',
      project_path: root,
      indexed: false,
      last_failure: { failed_at: 1_793_842_027_787, message: 'UNIQUE constraint failed: nodes.id', source: 'tool' },
    })
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('The last indexing attempt (tool) failed: UNIQUE constraint failed: nodes.id.')
  })

  it.each([
    ['unparseable', '{not json'],
    ['a bare JSON string', '"boom"'],
    ['null', 'null'],
    ['written without a timestamp', JSON.stringify({ message: 'boom', source: 'auto' })],
    ['whose message is not text', JSON.stringify({ failedAt: 1, message: 2, source: 'auto' })],
    ['naming an unknown source', JSON.stringify({ failedAt: 1, message: 'boom', source: 'manual' })],
  ])('ignores a failure record that is %s', async (_label, content) => {
    const root = await workspace({ '.structgraph/last-error.json': content })
    const ctx = await mountWithoutStore(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('damaged-failure-status'),
      name: 'structgraph',
      arguments: { operation: 'status' },
      agent: owner(ctx, root),
    })
    // A damaged diagnostic must not turn the one status answer that has to work into an error.
    expect(result.isError).toBe(false)
    expect(result.isError ? undefined : result.value).not.toHaveProperty('last_failure')
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toBe(`No index for \`${root}\`. Run structgraph_index to build one.`)
  })
})

describe('remaining display and parsing paths', () => {
  it('counts a repeated task word once, keeping its first spelling', () => {
    expect(taskTerms('Cache cache caching', 5)).toEqual(['caching', 'Cache'])
  })

  it('renders a traced hop whose edge site the indexer never recorded', () => {
    const symbol = toSymbol(graphNode(), { maxDocstringChars: 100, maxSignatureChars: 100 })
    const text = renderStructgraph({
      project_path: '/repo',
      operation: 'trace',
      from: symbol,
      to: symbol,
      paths: [[{ ...symbol }, { ...symbol, via: 'contains' }]],
    })
    expect(text).toContain('[contains]')
    expect(text).not.toContain('at line')
  })
})

describe('answers a store returns when nothing resolves', () => {
  /** A store whose every operation reports "no such symbol" rather than failing. */
  const EMPTY: Record<string, unknown> = {
    search: { kind: 'search', nodes: [graphNode({ filePath: 'gone.ts' })], total: 1, truncated: false },
    node: { kind: 'node', node: null, incoming: [], outgoing: [], alternatives: [] },
    callers: { kind: 'callers', subject: null, relations: [], total: 0, truncated: false },
    callees: { kind: 'callees', subject: null, relations: [], total: 0, truncated: false },
    impact: { kind: 'impact', subject: null, entries: [], total: 0, truncated: false },
    trace: { kind: 'trace', from: graphNode(), to: null, paths: [] },
    files: { kind: 'files', files: [], total: 0, truncated: false },
  }

  async function mountEmpty(root: string): Promise<Context> {
    const ctx = new Context()
    context = ctx
    await ctx.plugin(SessionDataService, [])
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(Structgraph)
    ctx.structgraph.registerStore({
      id: StructgraphStoreId('empty'),
      indexes: () => Promise.resolve(true),
      query: ((request: StructgraphRequest) =>
        Promise.resolve(EMPTY[request.operation])) as StructgraphStoreProvider['query'],
    })
    await ctx.plugin(ToolStructgraph)
    return ctx
  }

  function owner(ctx: Context, cwd: string): Agent {
    const scope = ctx.plugin(() => {})
    const id = SessionId('structgraph-empty')
    const session = fakeSession(id, cwd)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.register(value)
    return value
  }

  it.each([
    ['node', { operation: 'node', symbol: 'gone', include_code: true }],
    ['callers', { operation: 'callers', symbol: 'gone' }],
    ['callees', { operation: 'callees', symbol: 'gone' }],
    ['impact', { operation: 'impact', symbol: 'gone' }],
    ['trace', { operation: 'trace', from: 'main', to: 'gone' }],
  ])('reports %s against an unresolved symbol as a successful answer', async (label, args) => {
    const root = await workspace()
    const ctx = await mountEmpty(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId(`empty-${label}`),
      name: 'structgraph',
      arguments: args,
      agent: owner(ctx, root),
    })
    expect(result.isError).toBe(false)
  })

  it('runs the filtered operations with no filters supplied', async () => {
    const root = await workspace()
    const ctx = await mountEmpty(root)
    const agentValue = owner(ctx, root)
    for (const args of [{ operation: 'search', query: 'gone' }, { operation: 'files' }]) {
      const result = await executeTool(ctx, {
        signal: new AbortController().signal,
        callId: ToolCallId(`bare-${args.operation}`),
        name: 'structgraph',
        arguments: args,
        agent: agentValue,
      })
      expect(result.isError).toBe(false)
    }
  })

  it('explores a file the index names but the workspace no longer holds', async () => {
    const root = await workspace()
    const ctx = await mountEmpty(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('explore-missing'),
      name: 'structgraph',
      arguments: { operation: 'explore', query: 'gone' },
      agent: owner(ctx, root),
    })
    expect(result.isError).toBe(false)
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .toContain('source unavailable for gone.ts')
  })
})

describe('the last shapes a trace answer can take', () => {
  it('renders several routes in the plural', () => {
    const symbol = toSymbol(graphNode(), { maxDocstringChars: 100, maxSignatureChars: 100 })
    const hop = { ...symbol, via: 'calls', site_line: 2 }
    expect(renderStructgraph({
      project_path: '/repo', operation: 'trace', from: symbol, to: symbol,
      paths: [[{ ...symbol }, hop], [{ ...symbol }, hop]],
    })).toContain('2 paths from main to main')
  })

  it('reports a trace whose origin is the unresolved end', async () => {
    const root = await workspace()
    const ctx = new Context()
    context = ctx
    await ctx.plugin(SessionDataService, [])
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(Structgraph)
    ctx.structgraph.registerStore({
      id: StructgraphStoreId('no-origin'),
      indexes: () => Promise.resolve(true),
      query: (() =>
        Promise.resolve({ kind: 'trace', from: null, to: graphNode(), paths: [] })) as StructgraphStoreProvider['query'],
    })
    await ctx.plugin(ToolStructgraph)
    const scope = ctx.plugin(() => {})
    const id = SessionId('structgraph-no-origin')
    const session = fakeSession(id, root)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.register(value)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('trace-no-origin'),
      name: 'structgraph',
      arguments: { operation: 'trace', from: 'gone', to: 'main' },
      agent: value,
    })
    expect(result.isError).toBe(false)
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .toContain('No declaration matches')
  })
})

describe('rendering permutations of an otherwise identical answer', () => {
  const symbol = toSymbol(graphNode(), { maxDocstringChars: 100, maxSignatureChars: 100 })
  const relation = { ...symbol, via: 'calls', site_line: 4, site_count: 2 }
  const base = { project_path: '/repo' }

  it('omits the sections a node answer has nothing for', () => {
    const text = renderStructgraph({
      ...base, operation: 'node', symbol, incoming: [], outgoing: [], alternatives: [], code: null,
    })
    expect(text).not.toContain('Also named this')
    expect(text).not.toContain('Reached by:')
    expect(text).not.toContain('Reaches:')
    expect(text).not.toContain('```')
  })

  it('omits the related section when a task matched no neighbours', () => {
    const text = renderStructgraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], related: [], files: [],
    })
    expect(text).not.toContain('Related:')
  })

  it('renders explored source that carries no start line', () => {
    const text = renderStructgraph({
      ...base, operation: 'explore', total: 1, truncated: false,
      files: [{ path: 'a.ts', symbols: [symbol], code: 'x', truncated: false }],
    })
    expect(text).toContain('  a.ts:')
    expect(text).not.toContain('source truncated')
  })

  it('renders callers whose sites the index placed and counted differently', () => {
    const text = renderStructgraph({
      ...base, operation: 'callers', symbol,
      relations: [{ ...relation, site_count: 1 }],
      total: 1, truncated: false,
    })
    expect(text).toContain('at line 4')
    expect(text).not.toContain('×')
  })

  it('renders a caller the index could not place', () => {
    const text = renderStructgraph({
      ...base, operation: 'callers', symbol,
      relations: [{ ...symbol, via: 'calls', site_count: 1 }],
      total: 1, truncated: false,
    })
    expect(text).not.toContain('at line')
  })

  it('marks truncated source in a task context too', () => {
    const text = renderStructgraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], related: [],
      files: [{ path: 'a.ts', symbols: [], code: 'x', truncated: true }],
    })
    expect(text).toContain('(source truncated)')
  })
})

// ---------------------------------------------------------------------------
// Session-composer routes and the /structgraph command.
//
// Both surfaces attach through conditional injection, so these tests drive them through a minimal
// stand-in host instead of a full Cordis composition: `inject` runs the callback synchronously with
// the fake child, `effect` runs its body and keeps the disposer. That is exactly the contract the
// production code relies on, and it lets every handler be called directly with a fake request and
// response.
// ---------------------------------------------------------------------------

/** The summary shape `readIndexStatus` accepts. */
const PANEL_STATUS = {
  indexedAt: Date.UTC(2026, 10, 3, 1, 57),
  filesIndexed: 12,
  filesMinified: 3,
  nodeCount: 40,
  edgeCount: 30,
  unresolvedCount: 5,
  unresolvedLikelyInternalCount: 2,
}

/**
 * A fake host context: `inject` executes its callback synchronously with a child that carries the
 * same services, and `effect` runs its body so the registration's disposer can be exercised.
 */
function stubHost(services: Record<string, unknown>, options: { injectThrows?: boolean } = {}): {
  ctx: Context
  disposers: (() => void)[]
  injections: string[][]
} {
  const disposers: (() => void)[] = []
  const injections: string[][] = []
  const child = {
    effect(execute: () => () => void) {
      const disposer = execute()
      disposers.push(disposer)
      return disposer
    },
    ...services,
  }
  const ctx = {
    inject(deps: string[], callback: (value: unknown) => void) {
      injections.push(deps)
      if (options.injectThrows === true) throw new Error('service injection failed')
      callback(child)
    },
    ...services,
  } as unknown as Context
  return { ctx, disposers, injections }
}

/** A fake web server that records the routes it is given. */
function fakeWebServer(): { routes: PanelRoute[]; register(route: PanelRoute): () => void } {
  const routes: PanelRoute[] = []
  return {
    routes,
    register(route: PanelRoute) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
}

/** A fake request; an absent body ends the async iterable immediately. */
function panelRequest(url: string, method = 'GET', body?: string | Buffer): PanelRequest {
  return {
    url,
    method,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield body
    },
  }
}

/** Call the one registered route and collect the answer it wrote. */
async function invokePanel(route: PanelRoute | undefined, req: PanelRequest): Promise<{
  statusCode: number
  headers: Record<string, string>
  body: string
}> {
  if (route === undefined) throw new Error('the panel route was not registered')
  const answer = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: '',
    setHeader(name: string, value: string) {
      answer.headers[name] = value
    },
    end(body?: string) {
      answer.body = body ?? ''
    },
  }
  await route.handler(req, answer)
  return answer
}

/** The parsed JSON body of one answer. */
function panelBody(answer: { body: string }): Record<string, unknown> {
  return JSON.parse(answer.body) as Record<string, unknown>
}

/** Register the panel routes over a fake host and hand back the recorded registration. */
function panelSubject(structgraph: Record<string, unknown>, config: PanelConfig = { panel: true }): {
  host: ReturnType<typeof stubHost>
  webServer: ReturnType<typeof fakeWebServer>
  route: PanelRoute | undefined
} {
  const webServer = fakeWebServer()
  const host = stubHost({ webServer, structgraph })
  registerPanelRoutes(host.ctx, config)
  return { host, webServer, route: webServer.routes[0] }
}

/** The URL the browser client requests for one workspace's state. */
function stateUrl(root: string): string {
  return `${PANEL_ROUTE_PREFIX}/state?root=${encodeURIComponent(root)}`
}

describe('the composer status routes', () => {
  it('registers one prefix route under the panel prefix and drops it on disposal', () => {
    const webServer = fakeWebServer()
    const host = stubHost({ webServer, structgraph: {} })
    registerPanelRoutes(host.ctx, { panel: true })
    expect(host.injections).toEqual([['webServer']])
    expect(webServer.routes).toHaveLength(1)
    expect(webServer.routes[0]).toMatchObject({ kind: 'prefix', path: PANEL_ROUTE_PREFIX })
    host.disposers.forEach(dispose => dispose())
    expect(webServer.routes).toEqual([])
  })

  it('registers nothing when the panel is turned off in config', () => {
    const webServer = fakeWebServer()
    const host = stubHost({ webServer, structgraph: {} })
    registerPanelRoutes(host.ctx, { panel: false })
    expect(host.injections).toEqual([])
    expect(webServer.routes).toEqual([])
  })

  it('stays out of the way when the service cannot be injected', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const host = stubHost({}, { injectThrows: true })
      expect(() => registerPanelRoutes(host.ctx, { panel: true })).not.toThrow()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('requires an explicit root even when the host still knows an agent workspace', async () => {
    const root = await workspace({ '.structgraph/status.json': JSON.stringify(PANEL_STATUS) })
    const webServer = fakeWebServer()
    const host = stubHost({
      webServer,
      structgraph: {},
      agents: {
        list: () => [
          { session: { header: { cwd: '/somewhere/else' } } },
          { session: { header: { cwd: root } } },
        ],
      },
    })
    registerPanelRoutes(host.ctx, { panel: true })
    const answer = await invokePanel(webServer.routes[0], panelRequest(`${PANEL_ROUTE_PREFIX}/state`))
    expect(answer.statusCode).toBe(400)
    expect(panelBody(answer)).toEqual({ ok: false, message: 'root 必须是一个存在的绝对路径', messageKey: 'panel.invalidRoot' })
  })

  it('answers a workspace with its summary, freshness, and recorded failure', async () => {
    const failure = { failedAt: PANEL_STATUS.indexedAt + 60_000, message: 'Error: disk full', source: 'auto' }
    const root = await workspace({
      '.structgraph/status.json': JSON.stringify(PANEL_STATUS),
      '.structgraph/last-error.json': JSON.stringify(failure),
    })
    const calls: unknown[] = []
    const { route } = panelSubject({
      async query(request: unknown) {
        calls.push(request)
        return { staleFileCount: 4, staleFileCountTruncated: true }
      },
    })
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(200)
    expect(answer.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(answer.headers['cache-control']).toBe('no-store')
    expect(calls).toEqual([{ operation: 'status', projectRoot: root }])
    expect(panelBody(answer)).toEqual({
      ok: true,
      root,
      status: PANEL_STATUS,
      staleFileCount: 4,
      staleFileCountTruncated: true,
      failure,
    })
  })

  it('keeps the summary usable when the store cannot answer freshness', async () => {
    const root = await workspace({ '.structgraph/status.json': JSON.stringify(PANEL_STATUS) })
    const { route } = panelSubject({
      async query() {
        throw new Error('store unavailable')
      },
    })
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(200)
    expect(panelBody(answer)).toEqual({
      ok: true,
      root,
      status: PANEL_STATUS,
      staleFileCount: null,
      staleFileCountTruncated: false,
      failure: null,
    })
  })

  it('tolerates a trailing slash on the route', async () => {
    const root = await workspace({ '.structgraph/status.json': JSON.stringify(PANEL_STATUS) })
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(`${PANEL_ROUTE_PREFIX}/state/?root=${encodeURIComponent(root)}`))
    expect(answer.statusCode).toBe(200)
  })

  it.each<[string, string]>([
    ['no root parameter', `${PANEL_ROUTE_PREFIX}/state`],
    ['a blank root', `${PANEL_ROUTE_PREFIX}/state?root=%20%20`],
    ['a relative root', `${PANEL_ROUTE_PREFIX}/state?root=${encodeURIComponent('relative/path')}`],
    ['a NUL byte in the root', `${PANEL_ROUTE_PREFIX}/state?root=${encodeURIComponent('/tmp/a\0b')}`],
  ])('answers 400 for %s', async (_label, url) => {
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(url))
    expect(answer.statusCode).toBe(400)
    expect(panelBody(answer)).toEqual({ ok: false, message: 'root 必须是一个存在的绝对路径', messageKey: 'panel.invalidRoot' })
  })

  it('answers 400 for an absolute path that does not exist', async () => {
    const root = await workspace()
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(stateUrl(join(root, 'missing'))))
    expect(answer.statusCode).toBe(400)
  })

  it('answers 400 for a path that is a file rather than a directory', async () => {
    const root = await workspace({ 'a.ts': 'export {}\n' })
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(stateUrl(join(root, 'a.ts'))))
    expect(answer.statusCode).toBe(400)
  })

  it('tells the user how to create a missing index', async () => {
    const root = await workspace()
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(404)
    expect(panelBody(answer)).toEqual({
      ok: false,
      root,
      reason: 'missing',
      message: '这个工作区还没有索引，先跑一次 structgraph_index',
      messageKey: 'panel.stateMissing',
      failure: null,
    })
  })

  it('passes the recorded failure along with an absent index', async () => {
    const failure = { failedAt: PANEL_STATUS.indexedAt, message: 'Error: no permission', source: 'tool' }
    const root = await workspace({ '.structgraph/last-error.json': JSON.stringify(failure) })
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(404)
    expect(panelBody(answer)).toEqual({
      ok: false,
      root,
      reason: 'missing',
      message: '这个工作区还没有索引，先跑一次 structgraph_index',
      messageKey: 'panel.stateMissing',
      failure,
    })
  })

  it('distinguishes an index built before the summary sidecar existed', async () => {
    const root = await workspace({ '.structgraph/structgraph.db': '' })
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(404)
    expect(panelBody(answer)).toEqual({
      ok: false,
      root,
      reason: 'legacy',
      message: '这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 structgraph_index 重建',
      messageKey: 'panel.stateLegacy',
      failure: null,
    })
  })

  it('answers 400 for a summary file it cannot parse', async () => {
    const root = await workspace({ '.structgraph/status.json': '{ not json' })
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(400)
    expect(panelBody(answer)).toEqual({
      ok: false,
      root,
      reason: 'unreadable',
      message: '索引状态文件无法解析，先跑一次 structgraph_index 重建',
      messageKey: 'panel.stateUnreadable',
      failure: null,
    })
  })

  it('answers 404 for an unknown path and defaults a bare request to GET /', async () => {
    const { route } = panelSubject({})
    const unknown = await invokePanel(route, panelRequest(`${PANEL_ROUTE_PREFIX}/nope`))
    expect(unknown.statusCode).toBe(404)
    expect(panelBody(unknown)).toEqual({ ok: false, message: '未知的面板接口', messageKey: 'panel.unknownEndpoint' })
    const bare: PanelRequest = { async *[Symbol.asyncIterator]() {} }
    const defaulted = await invokePanel(route, bare)
    expect(defaulted.statusCode).toBe(404)
    expect(panelBody(defaulted)).toEqual({ ok: false, message: '未知的面板接口', messageKey: 'panel.unknownEndpoint' })
  })

  it('turns an unparseable request target into a JSON failure', async () => {
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest('http://[invalid'))
    expect(answer.statusCode).toBe(500)
    expect(panelBody(answer)).toMatchObject({ ok: false, messageKey: 'panel.requestFailed' })
    expect(String(panelBody(answer).message)).toContain('Invalid URL')
    expect(String(panelBody(answer).diagnostic)).toContain('Invalid URL')
  })

  it('answers 404 for a method the route does not take', async () => {
    const root = await workspace()
    const { route } = panelSubject({})
    const wrongStateMethod = await invokePanel(
      route,
      panelRequest(`${PANEL_ROUTE_PREFIX}/state?root=${encodeURIComponent(root)}`, 'POST'),
    )
    expect(wrongStateMethod.statusCode).toBe(404)
    const wrongReindexMethod = await invokePanel(route, panelRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'GET'))
    expect(wrongReindexMethod.statusCode).toBe(404)
  })

  it('rebuilds a workspace and reports what the run wrote', async () => {
    const root = await workspace()
    const indexed: string[] = []
    const { route } = panelSubject({
      async index(projectRoot: string) {
        indexed.push(projectRoot)
        return { filesIndexed: 2, nodeCount: 5 }
      },
    })
    const answer = await invokePanel(
      route,
      panelRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'POST', JSON.stringify({ root })),
    )
    expect(indexed).toEqual([root])
    expect(answer.statusCode).toBe(200)
    expect(panelBody(answer)).toEqual({
      ok: true,
      message: '已重建：2 文件 / 5 符号',
      messageKey: 'panel.reindexSuccess',
      messageParams: { files: 2, nodes: 5 },
    })
  })

  it('refuses a second rebuild of the same workspace while the first is in flight', async () => {
    const root = await workspace()
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const began = new Promise<void>(resolve => { started = resolve })
    let runs = 0
    const { route } = panelSubject({
      async index() {
        runs += 1
        started()
        await gate
        return { filesIndexed: 1, nodeCount: 1 }
      },
    })
    const url = `${PANEL_ROUTE_PREFIX}/reindex`
    const first = invokePanel(route, panelRequest(url, 'POST', JSON.stringify({ root })))
    await began
    const second = await invokePanel(route, panelRequest(url, 'POST', JSON.stringify({ root })))
    expect(second.statusCode).toBe(409)
    expect(panelBody(second)).toEqual({ ok: false, message: '这个工作区正在重建', messageKey: 'panel.reindexBusy' })
    release()
    expect((await first).statusCode).toBe(200)
    // The in-flight entry is dropped on completion, so the next request is accepted again.
    const third = await invokePanel(route, panelRequest(url, 'POST', JSON.stringify({ root })))
    expect(third.statusCode).toBe(200)
    expect(runs).toBe(2)
  })

  it('reports a failed rebuild without locking the workspace', async () => {
    const root = await workspace()
    let attempts = 0
    const { route } = panelSubject({
      async index() {
        attempts += 1
        if (attempts === 1) throw new Error('disk full')
        return { filesIndexed: 0, nodeCount: 0 }
      },
    })
    const url = `${PANEL_ROUTE_PREFIX}/reindex`
    const failed = await invokePanel(route, panelRequest(url, 'POST', JSON.stringify({ root })))
    expect(failed.statusCode).toBe(500)
    expect(panelBody(failed)).toEqual({
      ok: false,
      message: 'Error: disk full',
      messageKey: 'panel.reindexFailed',
      diagnostic: 'Error: disk full',
    })
    const retried = await invokePanel(route, panelRequest(url, 'POST', JSON.stringify({ root })))
    expect(retried.statusCode).toBe(200)
  })

  it.each<[string, string | Buffer, string, string]>([
    ['a body that is not JSON', Buffer.from('not json'), '请求体不是合法 JSON', 'panel.bodyInvalidJson'],
    ['an empty body', '', '请求体不是合法 JSON', 'panel.bodyInvalidJson'],
    ['a body that is not an object', '"root"', 'root 必须是一个存在的绝对路径', 'panel.invalidRoot'],
    ['a null body', 'null', 'root 必须是一个存在的绝对路径', 'panel.invalidRoot'],
    ['a body whose root is not a string', JSON.stringify({ root: 7 }), 'root 必须是一个存在的绝对路径', 'panel.invalidRoot'],
    ['a body whose root is relative', JSON.stringify({ root: 'relative/path' }), 'root 必须是一个存在的绝对路径', 'panel.invalidRoot'],
  ])('answers 400 for %s', async (_label, body, message, messageKey) => {
    const { route } = panelSubject({})
    const answer = await invokePanel(route, panelRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'POST', body))
    expect(answer.statusCode).toBe(400)
    expect(panelBody(answer)).toEqual({ ok: false, message, messageKey })
  })

  it('refuses a request body larger than the contract allows', async () => {
    const { route } = panelSubject({})
    const body = JSON.stringify({ root: '/tmp' }) + 'x'.repeat(64 * 1024)
    const answer = await invokePanel(route, panelRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'POST', body))
    expect(answer.statusCode).toBe(400)
    expect(panelBody(answer)).toEqual({ ok: false, message: '请求体过大', messageKey: 'panel.bodyTooLarge' })
  })

  it('registers both optional surfaces in a real Cordis composition and drops them on disposal', async () => {
    const root = await workspace()
    const ctx = new Context()
    context = ctx
    await ctx.plugin(SessionDataService, [])
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem, { cwd: root })
    await ctx.plugin(Structgraph)
    const routes: PanelRoute[] = []
    ctx.provide('webServer', {
      register(route: PanelRoute) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    })
    const definitions: CommandDefinition[] = []
    ctx.provide('commands', {
      register(definition: CommandDefinition) {
        definitions.push(definition)
        return () => {
          const index = definitions.indexOf(definition)
          if (index >= 0) definitions.splice(index, 1)
        }
      },
    })
    await ctx.plugin(ToolStructgraph, {})
    await vi.waitFor(() => {
      expect(routes.map(route => route.path)).toEqual([PANEL_ROUTE_PREFIX])
      expect(definitions.map(definition => definition.name)).toEqual([COMMAND_NAME])
    })
    await ctx.fiber.dispose()
    context = undefined
    expect(routes).toEqual([])
    expect(definitions).toEqual([])
  })
})

/** A fake command registry that records the definitions it is given. */
function fakeCommands(): { definitions: CommandDefinition[]; register(definition: CommandDefinition): () => void } {
  const definitions: CommandDefinition[] = []
  return {
    definitions,
    register(definition: CommandDefinition) {
      definitions.push(definition)
      return () => {
        const index = definitions.indexOf(definition)
        if (index >= 0) definitions.splice(index, 1)
      }
    },
  }
}

/** Register the command over a fake host and expose the recorded definition. */
function commandSubject(structgraph: Record<string, unknown>): {
  host: ReturnType<typeof stubHost>
  commands: ReturnType<typeof fakeCommands>
  definition(): CommandDefinition
} {
  const commands = fakeCommands()
  const host = stubHost({ commands, structgraph })
  registerCommands(host.ctx)
  return {
    host,
    commands,
    definition() {
      const found = commands.definitions[0]
      if (found === undefined) throw new Error('the command was not registered')
      return found
    },
  }
}

/** The agent face the command reads its workspace and session identity from. */
function commandOwner(cwd: string, sessionId = 'command-session'): { id: string; session: { id: string; header: { cwd: string } } } {
  return { id: 'agent-command', session: { id: sessionId, header: { cwd } } }
}

/** Call one command handler the way the registry does. */
async function runCommand(
  definition: CommandDefinition,
  rawInput: string,
  options: {
    agent?: { session: { header: { cwd: string } } }
    signal?: AbortSignal
  } = {},
): Promise<CommandResult> {
  return definition.handler({
    rawInput,
    ...options.agent === undefined ? {} : { agent: options.agent },
    ...options.signal === undefined ? {} : { signal: options.signal },
  })
}

describe('the /structgraph command', () => {
  it('surfaces the run to the next prompt assembly, which the command plane never reaches', async () => {
    const root = await workspace()
    const subject = commandSubject({ available: () => Promise.resolve(true), query: () => Promise.resolve({
      kind: 'status', projectRoot: root, fileCount: 2, nodeCount: 5, edgeCount: 3,
      languages: [], formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 3, 0),
      staleFileCount: 0, staleFileCountTruncated: false,
    }) })
    const owner = commandOwner(root, 'session-command')
    const result = await runCommand(subject.definition(), 'status', { agent: owner })
    expect(result.kind).toBe('success')
    const hint = commandRunHint('session-command')
    expect(hint).toContain('the user ran /structgraph status')
    expect(hint).toContain('已索引：2 文件')
    expect(commandRunHint('agent-command')).toBe('')
  })

  it('registers one command with its discovery copy and drops it on disposal', () => {
    const subject = commandSubject({})
    expect(subject.host.injections).toEqual([['commands']])
    const definition = subject.definition()
    expect(definition.definitionId).toBe(COMMAND_DEFINITION_ID)
    expect(definition.name).toBe(COMMAND_NAME)
    expect(definition.description).toBe(COMMAND_DESCRIPTION)
    expect(definition.input).toEqual({ hint: COMMAND_INPUT_HINT })
    expect(typeof definition.handler).toBe('function')
    subject.host.disposers.forEach(dispose => dispose())
    expect(subject.commands.definitions).toEqual([])
  })

  it('stays out of the way when the service cannot be injected', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const host = stubHost({}, { injectThrows: true })
      expect(() => registerCommands(host.ctx)).not.toThrow()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('reports the workspace index as one line', async () => {
    const root = await workspace()
    const calls: unknown[] = []
    const subject = commandSubject({
      async available(projectRoot: string) {
        calls.push(['available', projectRoot])
        return true
      },
      async query(request: unknown) {
        calls.push(['query', request])
        return {
          kind: 'status', projectRoot: root, fileCount: 3, nodeCount: 9, edgeCount: 4, languages: [],
          formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 1, 57), staleFileCount: 0, staleFileCountTruncated: false,
        }
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'success', text: '已索引：3 文件 / 9 声明 / 4 关系（2026-11-03T01:57Z）' })
    expect(calls).toEqual([['available', root], ['query', { operation: 'status', projectRoot: root }]])
  })

  it('adds engine usage to status before any recorded failure', async () => {
    const root = await workspace({
      '.structgraph/status.json': JSON.stringify({
        indexedAt: Date.UTC(2026, 10, 3, 1, 57), filesIndexed: 3, filesMinified: 0, nodeCount: 9, edgeCount: 4,
        unresolvedCount: 0, unresolvedLikelyInternalCount: 0,
        engine: {
          requested: 'auto', actual: 'mixed', nativeFiles: 4,
          fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 },
        },
      }),
      '.structgraph/last-error.json': JSON.stringify({ failedAt: 7, message: 'watch rebuild failed', source: 'watch' }),
    })
    const subject = commandSubject({
      async available() { return true },
      async query() {
        return {
          kind: 'status', projectRoot: root, fileCount: 3, nodeCount: 9, edgeCount: 4, languages: [],
          formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 1, 57), staleFileCount: 0, staleFileCountTruncated: false,
        }
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: '已索引：3 文件 / 9 声明 / 4 关系（2026-11-03T01:57Z）'
        + '\n抽取引擎：请求 auto，实际 mixed；Rust 抽取 4 个文件，JavaScript 回退 3 个文件（原生不可用 1、解析拒绝 2）。'
        + '\n上次索引尝试（watch）失败：watch rebuild failed。可以跑 /structgraph index 重试。',
    })
  })

  it('treats a bare invocation as status', async () => {
    const root = await workspace()
    const calls: string[] = []
    const subject = commandSubject({
      async available() {
        calls.push('available')
        return true
      },
      async query() {
        calls.push('query')
        return {
          kind: 'status', projectRoot: root, fileCount: 1, nodeCount: 1, edgeCount: 0, languages: [],
          formatVersion: 4, indexedAt: null, staleFileCount: 0, staleFileCountTruncated: false,
        }
      },
    })
    const result = await runCommand(subject.definition(), '   ', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'success', text: '已索引：1 文件 / 1 声明 / 0 关系（尚未记录索引时间）' })
    expect(calls).toEqual(['available', 'query'])
  })

  it('points an unindexed workspace at index instead of failing', async () => {
    const root = await workspace()
    let queried = false
    const subject = commandSubject({
      async available() {
        return false
      },
      async query() {
        queried = true
        return undefined
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'success', text: `这个工作区还没有索引：${root}。先跑 /${COMMAND_NAME} index` })
    expect(queried).toBe(false)
  })

  it('names the recorded failure when there is no index to describe', async () => {
    const root = await workspace({
      '.structgraph/last-error.json': JSON.stringify({
        failedAt: 1_793_842_027_787, message: 'UNIQUE constraint failed: nodes.id', source: 'auto',
      }),
    })
    const subject = commandSubject({ async available() { return false } })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    // The sidecar the tool's status answer reads is the same one a human at the composer needs: "no
    // index" and "an index that keeps failing" must not read as the same answer here either.
    expect(result).toEqual({
      kind: 'success',
      text: `这个工作区还没有索引：${root}。先跑 /${COMMAND_NAME} index`
        + '\n上次索引尝试（auto）失败：UNIQUE constraint failed: nodes.id。可以跑 /structgraph index 重试。',
    })
  })

  it('adds the recorded failure to a workspace whose newest refresh broke', async () => {
    const root = await workspace({
      '.structgraph/last-error.json': JSON.stringify({ failedAt: 7, message: 'watch rebuild failed', source: 'watch' }),
    })
    const subject = commandSubject({
      async available() {
        return true
      },
      async query() {
        return {
          kind: 'status', projectRoot: root, fileCount: 2, nodeCount: 5, edgeCount: 3, languages: [],
          formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 3, 0), staleFileCount: 0, staleFileCountTruncated: false,
        }
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    // A usable graph plus a failed newest attempt is its own state; the line describing the graph stays.
    expect(result).toEqual({
      kind: 'success',
      text: '已索引：2 文件 / 5 声明 / 3 关系（2026-11-03T03:00Z）'
        + '\n上次索引尝试（watch）失败：watch rebuild failed。可以跑 /structgraph index 重试。',
    })
  })

  it('surfaces a failed status query as the command error text', async () => {
    const root = await workspace()
    const subject = commandSubject({
      async available() {
        return true
      },
      async query() {
        throw new Error('seam down')
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'error', text: 'Error: seam down' })
  })

  it('rebuilds the workspace and forwards cancellation to the indexer', async () => {
    const root = await workspace()
    const controller = new AbortController()
    const calls: unknown[] = []
    const subject = commandSubject({
      async index(projectRoot: string, signal: AbortSignal | undefined) {
        calls.push([projectRoot, signal])
        return { filesIndexed: 2, nodeCount: 5 }
      },
    })
    const result = await runCommand(subject.definition(), 'index', {
      agent: commandOwner(root),
      signal: controller.signal,
    })
    expect(result).toEqual({ kind: 'success', text: '已重建：2 文件 / 5 符号' })
    expect(calls).toEqual([[root, controller.signal]])
  })

  it('adds engine usage to a rebuild report', async () => {
    const root = await workspace()
    const subject = commandSubject({
      async index() {
        return {
          filesIndexed: 2, nodeCount: 5,
          engine: {
            requested: 'rust', actual: 'rust', nativeFiles: 2,
            fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
          },
        }
      },
    })
    const result = await runCommand(subject.definition(), 'index', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: '已重建：2 文件 / 5 符号\n抽取引擎：请求 rust，实际 rust；Rust 抽取 2 个文件，JavaScript 回退 0 个文件。',
    })
  })

  it('reports a failed rebuild as the command error text', async () => {
    const root = await workspace()
    const subject = commandSubject({
      async index() {
        throw new Error('disk full')
      },
    })
    const result = await runCommand(subject.definition(), 'index', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'error', text: 'Error: disk full' })
  })

  it('lists at most a screenful of indexed files matching a pattern', async () => {
    const root = await workspace()
    const requests: unknown[] = []
    const subject = commandSubject({
      async query(request: unknown) {
        requests.push(request)
        return {
          kind: 'files', total: 5, truncated: false,
          files: [
            { path: 'src/a.ts', language: 'typescript', size: 10, nodeCount: 2, modifiedAt: 1, indexedAt: 2 },
            { path: 'src/b.ts', language: 'typescript', size: 5, nodeCount: 1, modifiedAt: 1, indexedAt: 2 },
          ],
        }
      },
    })
    const result = await runCommand(subject.definition(), 'files *.ts', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: '匹配 *.ts 的已索引文件（显示 2 / 5）：\nsrc/a.ts  typescript  2 声明\nsrc/b.ts  typescript  1 声明',
    })
    expect(requests).toEqual([{ operation: 'files', projectRoot: root, pattern: '*.ts', limit: 10 }])
  })

  it('says so when nothing matches the pattern', async () => {
    const root = await workspace()
    const subject = commandSubject({
      async query() {
        return { kind: 'files', total: 0, truncated: false, files: [] }
      },
    })
    const result = await runCommand(subject.definition(), 'files *.rs', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'success', text: '没有匹配 *.rs 的已索引文件' })
  })

  it('asks for a pattern when files is called without one', async () => {
    const root = await workspace()
    const subject = commandSubject({})
    const result = await runCommand(subject.definition(), 'files', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'error', text: `files 需要一个 pattern。${COMMAND_USAGE}` })
  })

  it('rejects an unknown subcommand with the usage line', async () => {
    const root = await workspace()
    const subject = commandSubject({})
    const result = await runCommand(subject.definition(), 'nope', { agent: commandOwner(root) })
    expect(result).toEqual({ kind: 'error', text: `未知的子命令 "nope"。${COMMAND_USAGE}` })
  })

  it('refuses to guess a workspace when the session has none', async () => {
    const subject = commandSubject({})
    const result = await runCommand(subject.definition(), 'status')
    expect(result).toEqual({
      kind: 'error',
      text: '这个命令需要会话工作区：请在一个绑定了工作区的会话里运行',
    })
  })
})
