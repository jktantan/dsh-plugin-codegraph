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
import ToolRuntime, { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph, { CodegraphIndexerId, CodegraphNodeId, CodegraphStoreId, normalizeRootPath, resolveWorkspaceStoreDir, rootId, rootLabels, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphIndexReport, CodegraphNode, CodegraphRequest, CodegraphStoreProvider } from '@jktantan/dsh-plugin-codegraph-service'
import * as ToolCodegraph from '../src/index.ts'
import { callTitle, projectRoot, queryActivitySubject } from '../src/index.ts'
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
import { renderCodegraph as renderCodegraphTyped } from '../src/render.ts'
import { CODEGRAPH_OPERATIONS, CODEGRAPH_PARAMETERS } from '../src/schema.ts'
import type { CodegraphToolValue } from '../src/schema.ts'
import { readSlice } from '../src/source.ts'
import { GIT_CHANGED_MAX_BYTES, GIT_CHANGED_TIMEOUT_MS, parseUnifiedDiff, readGitChangedPaths, readGitReview } from '../src/changed-files.ts'
import type { GitSpawnPort, GitSpawnSpec } from '../src/changed-files.ts'

// Probe the reminder-state allocation made by the plugin wiring without changing its behavior.
const hintStateProbe = vi.hoisted(() => ({ active: false, states: [] as unknown[] }))
vi.mock('../src/structure-hint.ts', async importOriginal => {
  const actual = (await importOriginal()) as typeof import('../src/structure-hint.ts')
  return {
    ...actual,
    createStructureHintState: (...args: Parameters<typeof actual.createStructureHintState>) => {
      const state = actual.createStructureHintState(...args)
      if (hintStateProbe.active) hintStateProbe.states.push(state)
      return state
    },
  }
})

const roots: string[] = []
let context: Context | undefined

/** Render one fixture value; fixtures intentionally cover legacy and partial shapes the schema no longer types. */
function renderCodegraph(value: unknown): string {
  return renderCodegraphTyped(value as CodegraphToolValue)
}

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
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-codegraph-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}

/** The unified scope a session's cwd resolves to in this process. */
function scopeOf(root: string) {
  return scopeForRoots([root], resolveWorkspaceStoreDir(process.env))
}

/** The unified graph store paths for one root. */
function graphPathsOf(root: string) {
  const scope = scopeOf(root)
  return workspaceGraphPaths(scope.storeDir, scope.graphId)
}

/** The root label the unified scope reports for one root. */
function labelOf(root: string): string {
  const path = normalizeRootPath(root)
  const id = rootId(path)
  return rootLabels([{ rootId: id, path }]).get(id) ?? path
}

/** Write one sidecar file under the root's unified graph store, creating its directory.
 *  A unified store always carries a database beside its sidecars; touch the marker so readers that
 *  fall back to legacy v4 sidecars when the unified database is absent choose this store. */
async function writeGraphFile(root: string, file: string, text: string): Promise<void> {
  const paths = graphPathsOf(root)
  const target = join(paths.directory, file)
  await mkdir(join(target, '..'), { recursive: true })
  if (file !== 'codegraph.db') await writeFile(paths.database, '', { flag: 'a' })
  await writeFile(target, text)
}


/**
 * Execute one tool through the DSH 0.4 batch API and return its single result, keeping the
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
function graphNode(overrides: Partial<CodegraphNode> = {}): CodegraphNode {
  return {
    id: CodegraphNodeId('fn:main'),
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
    const edge = { source: CodegraphNodeId('a'), target: CodegraphNodeId('b'), kind: 'calls', line: 9 }
    expect(toRelation({ node: graphNode(), edge, siteCount: 3 }, LIMITS))
      .toMatchObject({ via: 'calls', site_line: 9, site_count: 3 })
    const placeless = { source: CodegraphNodeId('a'), target: CodegraphNodeId('b'), kind: 'contains' }
    expect(toRelation({ node: graphNode(), edge: placeless, siteCount: 1 }, LIMITS).site_line).toBeUndefined()
    expect(toAffected({ node: graphNode(), distance: 2, via: 'references' } as unknown as Parameters<typeof toAffected>[0], LIMITS))
      .toMatchObject({ distance: 2, via: 'references' })
    expect(toHop({ node: graphNode(), edge }, LIMITS)).toMatchObject({ via: 'calls', site_line: 9 })
    expect(toHop({ node: graphNode() }, LIMITS).via).toBeUndefined()
  })

  it('passes an explicitly known snippet truncation flag through every projection', () => {
    const edge = { source: CodegraphNodeId('a'), target: CodegraphNodeId('b'), kind: 'calls', line: 9 }
    const snippet = { site_path: 'a.ts', site_code: 'x', site_code_truncated: true }
    expect(toRelation({ node: graphNode(), edge, siteCount: 1 }, LIMITS, snippet).site_code_truncated).toBe(true)
    expect(toRelation({ node: graphNode(), edge, siteCount: 1 }, LIMITS, { ...snippet, site_code_truncated: false }).site_code_truncated).toBe(false)
    expect(toAffected({ node: graphNode(), distance: 1, via: 'calls' } as unknown as Parameters<typeof toAffected>[0], LIMITS, snippet).site_code_truncated).toBe(true)
    expect(toAffected({ node: graphNode(), distance: 1, via: 'calls' } as unknown as Parameters<typeof toAffected>[0], LIMITS, { ...snippet, site_code_truncated: false }).site_code_truncated).toBe(false)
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

  it('keeps synonym candidates that are stopwords when written literally in English', () => {
    expect(taskTerms('file fix use the', 6)).toEqual([])
    expect(taskTerms('修改文件', 6)).toEqual(['修改文件', 'file'])
    expect(taskTerms('修复文件', 6)).toEqual(['修复文件', 'fix', 'file', 'repair'])
  })

  it('expands common development actions and code concepts to their likely identifiers', () => {
    expect(taskTerms('调用', 6)).toEqual(['调用', 'call', 'invoke'])
    expect(taskTerms('影响', 6)).toEqual(['影响', 'impact', 'affected'])
    expect(taskTerms('重构', 6)).toEqual(['重构', 'refactor', 'restructure'])
    for (const [word, expected] of [
      ['调用方', ['caller', 'call', 'callers', 'invoke']],
      ['引用', ['reference', 'references', 'ref']],
      ['审查', ['review', 'audit']],
      ['评审', ['review', 'audit']],
      ['依赖', ['dependency', 'dependencies', 'depend']],
      ['函数', ['function', 'func']],
      ['方法', ['method', 'function']],
      ['类型', ['type', 'kind']],
      ['模块', ['module', 'package']],
      ['仓库', ['repository', 'repo']],
      ['变更', ['change', 'changed', 'changes']],
      ['修复', ['fix', 'repair']],
      ['声明', ['declaration', 'declare', 'declarations']],
      ['字段', ['field', 'column']],
      ['实现', ['implementation', 'implements', 'impl']],
      ['索引', ['index', 'indexer', 'indexed']],
      ['图谱', ['graph', 'codegraph']],
      ['符号', ['symbol', 'symbols']],
    ] as const) {
      expect(taskTerms(word, 6), word).toEqual([word, ...expected])
    }
  })

  it('gives every built-in word candidates that survive literal stopword filtering', () => {
    for (const [word, candidates] of ZH_SYNONYMS) {
      const terms = taskTerms(word, 16)
      expect(terms.length, word).toBeGreaterThan(1)
      expect(terms[0], word).toBe(word)
      for (const candidate of candidates) expect(terms, word + ' -> ' + candidate).toContain(candidate)
    }
  })

  it('appends deployment synonyms after every built-in reading', () => {
    expect(taskTerms('调用', 10, { 调用: ['invokeMember'] }))
      .toEqual(['调用', 'call', 'invoke', 'invokeMember'])
    expect(expandTerms(['影响'], { 影响: ['impacted'] }))
      .toEqual(['影响', 'impact', 'affected', 'impacted'])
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
    const edge = { source: CodegraphNodeId('a'), target: CodegraphNodeId('b'), kind: 'calls' }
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

  it.each<[string, unknown, RegExp]>([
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
    ['a trace with no route', { ...base, operation: 'trace', from: symbol, to: local, paths: [] }, /Try a greater depth/],
    ['an empty file list', { ...base, operation: 'files', files: [], total: 0, truncated: false }, /No indexed file matches/],
    ['an empty explore', { ...base, operation: 'explore', files: [], total: 0, truncated: false }, /No declaration matches/],
    ['an empty context', { ...base, operation: 'context', task: 'ship it', entry_points: [], related: [], files: [] }, /Nothing in the index matches "ship it"/],
  ])('renders %s', (_label, value, pattern) => {
    expect(renderCodegraph(value)).toMatch(pattern)
  })

  it('renders a node with alternatives, both edge directions, and its source', () => {
    const text = renderCodegraph({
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
    const text = renderCodegraph({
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
    expect(renderCodegraph({
      ...base, operation: 'impact', symbol,
      affected: [{ ...symbol, via: 'calls', distance: 1 }, { ...symbol, via: 'calls', distance: 2 }],
      total: 2, truncated: false,
    })).toMatch(/1 hop,.*\n.*2 hops,/s)
    const traced = renderCodegraph({
      ...base, operation: 'trace', from: symbol, to: local,
      paths: [[{ ...symbol }, { ...local, via: 'calls', site_line: 7 }]],
    })
    expect(traced).toContain('1 path from main to inner')
    expect(traced).toContain('[calls at line 7]')
  })

  it('qualifies query answers with stale, rebuilding and degraded-watcher warnings, but not fresh ones', () => {
    const fresh = renderCodegraph({
      ...base, operation: 'search', symbols: [symbol], total: 1, truncated: false,
      freshness: { indexed_at: 1, stale_files: 0, stale_files_truncated: false, rebuilding: false, live_rebuild: true },
    })
    expect(fresh).not.toContain('[graph freshness]')

    const stale = renderCodegraph({
      ...base, operation: 'search', symbols: [symbol], total: 1, truncated: false,
      freshness: { indexed_at: 1, stale_files: 2, stale_files_truncated: true, rebuilding: false, live_rebuild: true },
    })
    expect(stale).toContain('[graph freshness] at least 2 indexed files changed on disk or went missing since indexing (the check was capped).')
    expect(stale).toContain('call codegraph_index, then re-run this query.')
    expect(stale.indexOf('[graph freshness]')).toBeLessThan(stale.indexOf('Declarations'))

    const rebuilding = renderCodegraph({
      ...base, operation: 'node', symbol, incoming: [], outgoing: [], alternatives: [], code: null,
      freshness: { indexed_at: null, stale_files: 0, stale_files_truncated: false, rebuilding: true, live_rebuild: false },
    })
    expect(rebuilding).toContain('[graph freshness] An index rebuild is in progress')
    expect(rebuilding).toContain('Live rebuilding is NOT running because watching degraded')
    expect(rebuilding).toContain('re-run this query for current line numbers and edges')
  })

  it('renders ambiguous subjects with candidates and path guidance instead of claiming no match', () => {
    const other = { ...symbol, path: 'src/other.ts', line: 9 }
    const nodeText = renderCodegraph({
      ...base, operation: 'node', symbol: null, incoming: [], outgoing: [], alternatives: [], code: null,
      ambiguous: true, candidates: [symbol, other],
    })
    expect(nodeText).toContain('Ambiguous name: 2 declarations match equally in the index:')
    expect(nodeText).toContain('app.ts:1  function main')
    expect(nodeText).toContain('src/other.ts:9  function main')
    expect(nodeText).toContain('Re-run with "path"')
    expect(nodeText).toContain('"outline"')

    const traceText = renderCodegraph({
      ...base, operation: 'trace', from: null, to: symbol, paths: [], ambiguous: true,
      from_candidates: [symbol, other], to_candidates: [],
    })
    expect(traceText).toContain('Ambiguous from declaration: 2 declarations match equally in the index:')
    expect(traceText).toContain('Re-run with "from_path" and/or "to_path"')
  })

  it('renders outlines, position lookups and unresolved sites with their counts', () => {
    expect(renderCodegraph({
      ...base, operation: 'outline', file: 'src/a.ts', symbols: [symbol, local], total: 3, truncated: true,
    })).toBe([
      'Outline of src/a.ts (2 of 3 shown):',
      '  app.ts:1  function main',
      '  app.ts:1  function inner (local)  a b',
    ].join('\n'))

    expect(renderCodegraph({
      ...base, operation: 'symbol_at', file: 'src/a.ts', line: 4, symbol: null, ambiguous: true,
      candidates: [symbol, { ...symbol, path: 'src/other.ts', line: 5 }],
    })).toContain('Ambiguous position: 2 declarations match equally in the index:')
    expect(renderCodegraph({ ...base, operation: 'symbol_at', file: 'src/a.ts', line: 9, symbol: null, ambiguous: false, candidates: [] }))
      .toContain('No declaration covers src/a.ts:9 in the index.')
    expect(renderCodegraph({ ...base, operation: 'symbol_at', file: 'src/a.ts', line: 1, symbol, ambiguous: false, candidates: [] }))
      .toContain('Symbol at src/a.ts:1:\n  app.ts:1  function main')

    const unresolved = renderCodegraph({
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
    expect(renderCodegraph({ ...base, operation: 'unresolved', sites: [], total: 0, truncated: false, likely_internal_total: 0 }))
      .toContain('No unresolved call sites are recorded')
  })

  it('renders call-site source, impact routes and context truncation markers', () => {
    const withSite = {
      ...relation, site_path: 'caller.ts', site_code: '  return helper()', site_code_truncated: false,
    }
    const callers = renderCodegraph({
      ...base, operation: 'callers', symbol, relations: [withSite], total: 1, truncated: false,
    })
    expect(callers).toContain('app.ts:1  function main at line 4 ×2\n  call site caller.ts:4: return helper()')

    const exhausted = renderCodegraph({
      ...base, operation: 'callers', symbol,
      relations: [withSite, { ...withSite, name: 'second', site_path: 'other.ts', site_code: undefined }],
      total: 2, truncated: false,
    })
    expect(exhausted).toContain('call site other.ts:4: (source not included — the call-site source budget is spent or the file could not be read)')

    const impact = renderCodegraph({
      ...base, operation: 'impact', symbol, total: 1, truncated: false,
      affected: [{
        ...symbol, name: 'dependent', via: 'calls', distance: 2,
        site: { path: 'caller.ts', line: 4, column: 2 }, site_code: '  helper()', site_code_truncated: false,
        route: [symbol, { ...symbol, name: 'middle', via: 'calls', site_line: 8 }, { ...symbol, name: 'dependent', via: 'calls', site_line: 12 }],
      }],
    })
    expect(impact).toContain('call site caller.ts:4:2: helper()')
    expect(impact).toContain('  route: main → middle → dependent')

    const context = renderCodegraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], total: 3, truncated: true,
      related: [], files: [],
    })
    expect(context).toContain('Entry points (1 of 3 shown):')
    expect(context).toContain('results may be incomplete')
    expect(renderCodegraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], total: 3, truncated: true, related: [], files: [],
    })).toContain('(1 of 3 shown)')
  })

  it('renders index status, including an index that has never run', () => {
    expect(renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 2, symbol_count: 5, edge_count: 3,
      format_version: 4, indexed_at: 0, languages: [{ language: 'typescript', file_count: 2 }],
    })).toContain('Languages: typescript 2.')
    expect(renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 0, symbol_count: 0, edge_count: 0,
      format_version: 4, indexed_at: null, languages: [],
    })).toMatch(/Languages: none\.\nLast indexed: never\./)
  })

  it('tells the model how to build a missing index rather than failing', () => {
    expect(renderCodegraph({ ...base, operation: 'status', indexed: false }))
      .toBe('No index for `/repo`. Run codegraph_index to build one.')
  })

  it('renders engine usage after the status facts and before any failure', () => {
    const text = renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 2, symbol_count: 5, edge_count: 3,
      format_version: 4, indexed_at: 0, languages: [{ language: 'typescript', file_count: 2 }], engine: ENGINE,
      last_failure: { failed_at: 1, message: 'disk full', source: 'tool' },
    })
    expect(text).toContain(
      'Languages: typescript 2.\nLast indexed: 1970-01-01T00:00:00.000Z.\n'
      + 'Extraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).\n'
      + 'The last indexing attempt (tool) failed: disk full.',
    )
    expect(renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 2, symbol_count: 5, edge_count: 3,
      format_version: 4, indexed_at: 0, languages: [],
    })).not.toContain('Extraction engine:')
  })

  it('renders a degraded watcher in both status shapes, quoting the reason', () => {
    const watch = { degraded: true as const, code: 'WATCH_COST_EXCEEDED', at: Date.UTC(2026, 10, 3, 2, 5) }
    // A graph that exists and nothing refreshing it is one more fact about the answer, not a
    // replacement for the size and freshness lines the caller asked for.
    expect(renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], watch,
    })).toContain('Live rebuilding is NOT running (WATCH_COST_EXCEEDED): watching degraded at 2026-11-03T02:05:00.000Z.')

    // "No index" and "no watcher" can both be true; the caller needs both sentences.
    expect(renderCodegraph({ ...base, operation: 'status', indexed: false, watch }))
      .toContain('Live rebuilding is NOT running (WATCH_COST_EXCEEDED)')

    // A record without a code still says the half that matters.
    expect(renderCodegraph({
      ...base, operation: 'status', indexed: false, watch: { degraded: true as const, at: 0 },
    })).toContain('Live rebuilding is NOT running: watching degraded')
  })

  it('names the last failure in both status shapes, clipping a long reason', () => {
    const failure = { failed_at: 1, message: 'UNIQUE constraint failed: nodes.id', source: 'auto' }
    expect(renderCodegraph({ ...base, operation: 'status', indexed: false, last_failure: failure }))
      .toBe(
        'No index for `/repo`. Run codegraph_index to build one.\n' +
        'The last indexing attempt (auto) failed: UNIQUE constraint failed: nodes.id. Run codegraph_index to retry.',
      )
    // A usable graph plus a failed refresh is its own state: the failure line is added, and the rest
    // of the answer keeps describing the graph that exists.
    expect(renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], last_failure: failure,
    })).toContain('The last indexing attempt (auto) failed: UNIQUE constraint failed: nodes.id.')

    // A run's message is often an entire SQLite complaint; one status line keeps the opening, which
    // is where the diagnosis is.
    const clipped = renderCodegraph({
      ...base, operation: 'status', indexed: false,
      last_failure: { failed_at: 1, message: 'x'.repeat(240), source: 'watch' },
    })
    expect(clipped).toContain(`${'x'.repeat(200)}…`)
    expect(clipped).not.toContain('x'.repeat(201))
  })

  it('treats a status answer with no languages array the same as an empty one', () => {
    const text = renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 0, symbol_count: 0, edge_count: 0,
      format_version: 4, indexed_at: null,
    })
    expect(text).toContain('Languages: none.')
  })

  it('says nothing extra about staleness when nothing is stale', () => {
    const text = renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 0, stale_file_count_truncated: false,
    })
    expect(text).not.toContain('codegraph_index to refresh')
  })

  it('names codegraph_index when the index has drifted from disk', () => {
    const one = renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 1, stale_file_count_truncated: false,
    })
    expect(one).toContain('1 indexed file changed on disk or went missing since indexing. Call codegraph_index to refresh.')

    const many = renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 3, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 3, stale_file_count_truncated: false,
    })
    expect(many).toContain('3 indexed files changed on disk or went missing since indexing.')

    const capped = renderCodegraph({
      ...base, operation: 'status', indexed: true, file_count: 1, symbol_count: 1, edge_count: 0,
      format_version: 4, indexed_at: 0, languages: [], stale_file_count: 1, stale_file_count_truncated: true,
    })
    expect(capped).toContain('at least 1 indexed files changed on disk or went missing since indexing.')
  })

  it('renders an index report in plain-fact style, distinguishing genuine gaps from likely-external noise', () => {
    const text = renderCodegraph({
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
    const text = renderCodegraph({
      ...base, operation: 'index', files_indexed: 0, files_skipped: 0, files_minified: 0, symbol_count: 0,
      edge_count: 0, unresolved_count: 0, unresolved_likely_internal_count: 0, languages: [],
    })
    expect(text).toContain('Every call site resolved.')
    expect(text).toContain('Languages: none.')
  })

  it('appends engine usage to an index report and leaves an unreported run unadorned', () => {
    const text = renderCodegraph({
      ...base, operation: 'index', files_indexed: 2, files_skipped: 0, files_minified: 0, symbol_count: 5,
      edge_count: 3, unresolved_count: 0, unresolved_likely_internal_count: 0, languages: [], engine: ENGINE,
    })
    expect(text).toContain(
      'Languages: none.\nExtraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).',
    )
    expect(renderCodegraph({
      ...base, operation: 'index', status: 'started', job_id: 'job-7',
    })).not.toContain('Extraction engine:')
  })

  it('says a background run has no report yet and how to fetch it', () => {
    const text = renderCodegraph({ ...base, operation: 'index', status: 'started', job_id: 'job-7' })
    expect(text).toBe(
      'Indexing /repo in the background as job job-7. The run outlives this call — read its report with job_output job-7, or stop it with job_kill.',
    )
  })

  it('renders explored and contextual files, including unreadable ones', () => {
    expect(renderCodegraph({
      ...base, operation: 'explore', total: 2, truncated: true,
      files: [
        { path: 'a.ts', symbols: [symbol], code: 'code', code_start_line: 1, truncated: true },
        { path: 'b.ts', symbols: [], code: null, truncated: false },
      ],
    })).toMatch(/source truncated[\s\S]*source unavailable for b\.ts/)
    expect(renderCodegraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], related: [relation],
      files: [{ path: 'a.ts', symbols: [], code: 'x', truncated: false }],
    })).toContain('Related:')
  })

  it('renders a single indexed file listing', () => {
    expect(renderCodegraph({
      ...base, operation: 'files', total: 1, truncated: false,
      files: [{ path: 'a.ts', language: 'typescript', size: 10, symbol_count: 2 }],
    })).toContain('a.ts  typescript  2 symbols')
  })

  it('renders ambiguous callers, callees and impact with candidates', () => {
    for (const operation of ['callers', 'callees'] as const) {
      const text = renderCodegraph({
        ...base, operation, symbol: null, relations: [], ambiguous: true,
        candidates: [symbol], total: 0, truncated: false,
      })
      expect(text).toContain('Ambiguous name: 1 declarations match equally in the index:')
      expect(text).not.toContain('No declaration matches')
    }
    const impact = renderCodegraph({
      ...base, operation: 'impact', symbol: null, affected: [], ambiguous: true,
      candidates: [symbol], total: 0, truncated: false, production_count: 0, test_count: 0,
    })
    expect(impact).toContain('Ambiguous name: 1 declarations match equally in the index:')
    expect(impact).not.toContain('No declaration matches')
  })

  it('renders the tests operation for ambiguous, missing and present subjects', () => {
    const ambiguous = renderCodegraph({
      ...base, operation: 'tests', symbol: null, tests: [], ambiguous: true,
      candidates: [symbol], total: 0, truncated: false,
    })
    expect(ambiguous).toContain('Ambiguous name: 1 declarations match equally in the index:')
    const legacy = renderCodegraph({
      ...base, operation: 'tests', symbol: null, tests: [], ambiguous: false,
      total: 0, truncated: false,
    } as unknown as CodegraphToolValue)
    expect(legacy).toContain('No declaration matches')
    const missing = renderCodegraph({
      ...base, operation: 'tests', symbol: null, tests: [], ambiguous: false,
      candidates: [], total: 0, truncated: false,
    })
    expect(missing).toContain('No declaration matches')
    const none = renderCodegraph({
      ...base, operation: 'tests', symbol, tests: [], ambiguous: false,
      candidates: [], total: 0, truncated: false,
    })
    expect(none).toContain('No indexed tests depend on main')
    const found = renderCodegraph({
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
    const both = renderCodegraph({
      ...base, operation: 'trace', from: null, to: null, paths: [], ambiguous: false,
      from_candidates: [], to_candidates: [symbol],
    })
    expect(both).toContain('No declaration matches in /repo.')
    expect(both).toContain('Ambiguous to declaration: 1 declarations match equally in the index:')
    expect(both).not.toContain('Ambiguous from declaration')

    const fromOnly = renderCodegraph({
      ...base, operation: 'trace', from: null, to: symbol, paths: [], ambiguous: true,
      from_candidates: [symbol], to_candidates: [],
    })
    expect(fromOnly).toContain('Ambiguous from declaration')
    expect(fromOnly).not.toContain('Ambiguous to declaration')
    expect(fromOnly).not.toContain('No declaration matches')

    const toMissing = renderCodegraph({
      ...base, operation: 'trace', from: symbol, to: null, paths: [], ambiguous: false,
      from_candidates: [], to_candidates: [symbol],
    })
    expect(toMissing).toContain('Ambiguous to declaration')
    expect(toMissing).not.toContain('Ambiguous from declaration')
    expect(toMissing).not.toContain('No declaration matches')

    const toNull = renderCodegraph({
      ...base, operation: 'trace', from: null, to: null, paths: [], ambiguous: true,
      from_candidates: [symbol], to_candidates: [],
    })
    expect(toNull).toContain('Ambiguous from declaration')
    expect(toNull).toContain('No declaration matches in /repo.')
  })

  it('renders file issues when no file matches, clipping details and omitting empty ones', () => {
    const text = renderCodegraph({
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
    expect(renderCodegraph({
      ...base, operation: 'outline', file: 'src/none.ts', symbols: [], total: 0, truncated: false,
    })).toContain('No declarations in the index for src/none.ts.')
    const documented = renderCodegraph({
      ...base, operation: 'symbol_at', file: 'app.ts', line: 1,
      symbol: { ...symbol, docstring: 'Does\nthings.' }, ambiguous: false, candidates: [],
    })
    expect(documented).toContain('Symbol at app.ts:1:\n  app.ts:1  function main\n  Does\n  things.')
    const legacy = renderCodegraph({
      ...base, operation: 'symbol_at', file: 'app.ts', line: 2, symbol: null, ambiguous: false,
    } as unknown as CodegraphToolValue)
    expect(legacy).toContain('No declaration covers app.ts:2 in the index.')
  })

  it('renders unresolved sites that all look external and the plural gap wording', () => {
    const sites = [
      { file: 'a.ts', line: 1, name: 'log', source: 'fn:main', likely_external: true },
      { file: 'b.ts', name: 'map', source: 'fn:main', likely_external: true },
    ]
    const external = renderCodegraph({
      ...base, operation: 'unresolved', sites, total: 2, truncated: false, likely_internal_total: 0,
    })
    expect(external).toContain('All listed sites look external or member-called rather than missing workspace edges')
    expect(external).toContain('a.ts:1  [likely external (not a workspace declaration)]')
    expect(external).toContain('b.ts  [likely external (not a workspace declaration)]')
    const plural = renderCodegraph({
      ...base, operation: 'unresolved', sites, total: 2, truncated: false, likely_internal_total: 2,
    })
    expect(plural).toContain('2 unresolved call sites look like a genuine gap')
    expect(plural).toContain('for those callees')
  })

  it('renders an impact whose callers are all tests without a production section', () => {
    const text = renderCodegraph({
      ...base, operation: 'impact', symbol, total: 1, truncated: false, ambiguous: false, candidates: [],
      production_count: 0, test_count: 1,
      affected: [{ ...symbol, name: 'coversMain', path: 'tests/app.spec.ts', is_test: true, via: 'calls', distance: 1, route: [] }],
    })
    expect(text).toContain('Changing main can affect (1):')
    expect(text).toContain('Tests (1):')
    expect(text).not.toContain('Production callers')
  })

  it('renders blank and truncated call-site snippets, both changed sources and context truncation', () => {
    const blank = renderCodegraph({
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
      } as unknown as CodegraphToolValue
      expect(renderCodegraph(value)).toContain(phrase)
    }
    const context = renderCodegraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], total: 1, truncated: true,
      related: [], files: [],
    })
    expect(context).toContain('Entry points (1 shown; more may exist):')
  })

  it('renders review fallback without a reason and with affected callers', () => {
    const fallback = {
      ...base, operation: 'review', mode: 'changed', source: 'staleness',
      files: [], hunks: [], hunks_total: 0, hunks_truncated: false,
      affected: [], tests: null, tests_total: null, tests_truncated: null,
      skipped: [], skipped_total: null, skipped_truncated: false,
      untracked: [], untracked_total: null, untracked_truncated: false,
      symbols_total: 0, symbols_truncated: false, production_count: 0, test_count: 0,
      total: 0, truncated: false,
    }
    const empty = renderCodegraph(fallback as unknown as CodegraphToolValue)
    expect(empty).toContain('Review fallback (unspecified):')
    expect(empty).toContain('Changed files from files changed since indexing (git diff unavailable):')
    expect(empty).toContain('No indexed declarations depend on these changed files')
    expect(empty).toContain('Indexed test reach: not computed in changed fallback')
    expect(empty).toContain('Untracked files: unknown (git could not be queried).')

    const affected = { ...symbol, via: 'calls', distance: 1, site: { path: 'app.ts', line: 1 }, route: [] }
    const withCallers = renderCodegraph({ ...fallback, affected: [affected], total: 1 } as unknown as CodegraphToolValue)
    expect(withCallers).toContain('Affected by these changes (1):')
    expect(withCallers).toContain('app.ts:1')
  })

  it('renders hunk review gaps with absent test metadata and no matched hunks', () => {
    const risk = {
      test_metadata: false, exported: true, direct_production: 0, transitive_production: 0,
      indexed_tests: null, direct_tests: null, transitive_tests: null,
      direct_callers_without_indexed_test: null, direct_callers_checked: 0,
      walk_exhausted: false, unresolved_likely_internal: null,
    }
    const value = {
      ...base, operation: 'review', mode: 'hunks', source: 'git',
      files: [], hunks: [], hunks_total: 0, hunks_truncated: false,
      affected: [], tests: null, tests_total: null, tests_truncated: null,
      skipped: [], skipped_total: 0, skipped_truncated: false,
      untracked: [], untracked_total: 0, untracked_truncated: false,
      symbols_total: 0, symbols_truncated: false, production_count: 0, test_count: 0,
      total: 0, truncated: false, risk,
    }
    const text = renderCodegraph(value as unknown as CodegraphToolValue)
    expect(text).toContain('  (no hunks matched this path filter)')
    expect(text).toContain('  (no files with hunks matched this path filter)')
    expect(text).toContain('No direct caller in the index reaches these matched declarations')
    expect(text).toContain('Reachable indexed tests: unavailable (test metadata is absent from this graph).')
    expect(text).toContain('test metadata is absent from this graph (test_nodes/test_files), so production/test fan-in and indexed-test reach are unknown, not zero')
    expect(text).toContain('unresolved likely-internal call sites are not recorded in this graph')
    expect(text).toContain('Hunk matching uses indexed line ranges')

    const affected = { ...symbol, via: 'calls', distance: 1, site: { path: 'app.ts', line: 1 }, route: [] }
    const withCallers = renderCodegraph({ ...value, affected: [affected], total: 1 } as unknown as CodegraphToolValue)
    expect(withCallers).toContain('Direct callers (test metadata absent; production/test cannot be separated) (1):')
  })

  it('renders sparse hunks, capped test reach and the walk-budget lower bound', () => {
    const risk = {
      test_metadata: true, exported: true, direct_production: 1, transitive_production: 1,
      indexed_tests: 1, direct_tests: 1, transitive_tests: 0,
      direct_callers_without_indexed_test: 0, direct_callers_checked: 1,
      walk_exhausted: false, unresolved_likely_internal: 0,
    }
    const affected = { ...symbol, via: 'calls', distance: 1, site: { path: 'app.ts', line: 1 }, route: [] }
    const cover = { ...symbol, name: 'coversMain', path: 'tests/app.spec.ts', is_test: true, via: 'calls', distance: 1, site: { path: 'tests/app.spec.ts', line: 1 }, route: [] }
    const value = {
      ...base, operation: 'review', mode: 'hunks', source: 'git',
      files: [], hunks: [
        { path: 'a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, code: 'x' },
        { path: 'b.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1 },
      ], hunks_total: 2, hunks_truncated: false,
      affected: [affected], tests: [cover], tests_total: null, tests_truncated: true,
      skipped: [], skipped_total: 0, skipped_truncated: false,
      untracked: [], untracked_total: 0, untracked_truncated: false,
      symbols_total: 0, symbols_truncated: false, production_count: 1, test_count: 1,
      total: 1, truncated: false, risk,
    }
    const text = renderCodegraph(value as unknown as CodegraphToolValue)
    expect(text).toContain('  a.ts:')
    expect(text).toContain('  b.ts  old 1+1 -> new 1+1')
    expect(text).toContain('    (hunk source not included)')
    expect(text).toContain('Direct production callers (1):')
    expect(text).toContain('Reachable indexed tests (1 of 1 shown):')
    expect(text).toContain('(test reach is capped or the walk budget was reached; counts are lower bounds)')

    const lower = renderCodegraph({ ...value, tests: [], tests_total: 0, tests_truncated: true } as unknown as CodegraphToolValue)
    expect(lower).toContain('The walk budget was reached, so this is a lower bound.')
  })

  it('renders status file issues with missing or empty reason counts', () => {
    const baseStatus = {
      ...base, operation: 'status' as const, indexed: true, file_count: 1, symbol_count: 1,
      edge_count: 0, format_version: 4, indexed_at: 0, languages: [],
    }
    const single = renderCodegraph({ ...baseStatus, file_issue_count: 1 })
    expect(single).toContain('1 skipped, excluded, or failed file was not fully indexed. Run "files"')
    expect(single).not.toContain('parse_error')
    const withCounts = renderCodegraph({
      ...baseStatus, file_issue_count: 2, file_issue_counts: { excluded: 0, parse_error: 2 },
    })
    expect(withCounts).toContain('2 skipped, excluded, or failed files were not fully indexed (parse_error 2).')
  })
})

describe('call labelling and workspace resolution', () => {
  it('labels a call by whichever subject the operation takes', () => {
    expect(callTitle({ operation: 'callers', symbol: 'main' })).toBe('codegraph callers main')
    expect(callTitle({ operation: 'search', query: 'main' })).toBe('codegraph search main')
    expect(callTitle({ operation: 'context', task: 'ship it' })).toBe('codegraph context ship it')
    expect(callTitle({ operation: 'trace', from: 'a', to: 'b' })).toBe('codegraph trace a → b')
    expect(callTitle({ operation: 'trace', from: 'a' })).toBe('codegraph trace a → ?')
    expect(callTitle({ operation: 'files', pattern: '*.ts' })).toBe('codegraph files *.ts')
    expect(callTitle({ operation: 'files', path: 'src' })).toBe('codegraph files src')
    expect(callTitle({ operation: 'status' })).toBe('codegraph status')
    expect(callTitle({ operation: 'symbol_at', file: 'src/app.ts', line: 42 })).toBe('codegraph symbol_at src/app.ts:42')
    expect(callTitle({ operation: 'symbol_at', file: 'src/app.ts', line: 42, column: 3 })).toBe('codegraph symbol_at src/app.ts:42')
    expect(callTitle({ operation: 'outline', file: 'src/app.ts' })).toBe('codegraph outline src/app.ts')
    const longPath = 'src/' + 'nested/'.repeat(20) + 'file.ts'
    const clipped = callTitle({ operation: 'outline', file: 'src/  ' + longPath })
    expect(clipped.length).toBeLessThanOrEqual('codegraph outline '.length + 120)
    expect(clipped.endsWith('...')).toBe(true)
    expect(clipped).toContain('codegraph outline src/ src/nested/')
    expect(clipped).not.toContain('  ')

    // The recorded activity subject shares the location-aware shape and the same display clipping.
    expect(queryActivitySubject({ operation: 'symbol_at', file: 'src/app.ts', line: 42 })).toBe('src/app.ts:42')
    expect(queryActivitySubject({ operation: 'symbol_at', file: 'src/app.ts', line: 42, column: 3 })).toBe('src/app.ts:42')
    expect(queryActivitySubject({ operation: 'outline', file: 'src/app.ts' })).toBe('src/app.ts')
    expect(queryActivitySubject({ operation: 'outline', file: 'src/  ' + longPath })).toBe(clipped.slice('codegraph outline '.length))
    expect(queryActivitySubject({ operation: 'status' })).toBeUndefined()
  })

  it('prefers an explicit project path over the session workspace', () => {
    const exec = { agent: { session: { header: { cwd: '/session' } } } } as never
    expect(projectRoot({ project_path: '/explicit' }, exec)).toBe(normalizeRootPath('/explicit'))
    expect(projectRoot({ project_path: '   ' }, exec)).toBe(normalizeRootPath('/session'))
    expect(projectRoot({}, exec)).toBe(normalizeRootPath('/session'))
  })

  it('refuses to guess a workspace when neither is available', () => {
    expect(() => projectRoot({}, {} as never))
      .toThrow(/requires a session workspace or an explicit project_path/)
  })
})

describe('the tool plugin', () => {
  /** A store that records the request it received and answers with a minimal valid result. */
  const relation = {
    node: graphNode({ name: 'caller', filePath: 'caller.ts' }),
    edge: { source: CodegraphNodeId('a'), target: CodegraphNodeId('fn:main'), kind: 'calls', line: 4 },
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
    explain: {
      kind: 'explain', subject: graphNode({ signature: 'main(): void', docstring: 'Entry point.' }),
      ambiguous: false, candidates: [], testMetadata: true,
      callers: [relation], callersTotal: 1,
      testCallers: [], testCallersTotal: 0,
      callees: [relation], calleesTotal: 1,
      testCallees: [], testCalleesTotal: 0,
      tests: [{ node: graphNode({ name: 'testDep', filePath: 'tests/app.spec.ts', isTest: true }), distance: 1, via: 'calls' }],
      testsTotal: 1, testsTruncated: false,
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
    overview: {
      kind: 'overview', testMetadata: true, symbolScope: 'production',
      scope: { kind: 'graph', graphId: 'g-overview-basic', legacy: false, partial: false, roots: [] },
      graphFiles: 1, graphNodes: 1, graphEdges: 0, files: 1, symbols: 1, exported: 1,
      modules: [{
        module: '.', files: 1, symbols: 1, exported: 1,
        outCalls: 0, outImports: 0, outReferences: 0, outTypeOf: 0, outOther: 0,
        inCalls: 0, inImports: 0, inReferences: 0, inTypeOf: 0, inOther: 0,
      }],
      moduleTotal: 1, modulesTruncated: false,
      hubs: [{
        name: 'main', qualifiedName: 'main', kind: 'function', filePath: 'app.ts', startLine: 1,
        exported: true, incoming: 0, incomingCalls: 0, outgoing: 0,
      }],
      hubTotal: 1, hubsTruncated: false, limit: 20,
      unresolvedTotal: 0, unresolvedLikelyInternal: 0,
      tests: { files: 0, symbols: 0, productionTargets: 0, edges: 0 },
    },
  }
  const healthyStatus = (root: string): Record<string, unknown> => ({
    kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 1, nodeCount: 1, edgeCount: 0,
    languages: [], formatVersion: 4, indexedAt: 1, staleFileCount: 0, staleFileCountTruncated: false,
  })
  const seen: CodegraphRequest[] = []
  const indexed: string[] = []
  const indexReport: CodegraphIndexReport = {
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
      index?: (projectRoot: string, signal: AbortSignal | undefined) => Promise<CodegraphIndexReport>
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
    await ctx.plugin(Codegraph)
    if (options.jobs !== undefined) ctx.provide('jobs', options.jobs)
    if (options.subprocess !== undefined) ctx.provide('subprocess', options.subprocess)
    const store: CodegraphStoreProvider = {
      id: CodegraphStoreId('stub'),
      indexes: options.indexes ?? (() => Promise.resolve(true)),
      query: ((request: CodegraphRequest) => {
        seen.push(request)
        return Promise.resolve(options.answers?.[request.operation] ?? answers[request.operation])
      }) as CodegraphStoreProvider['query'],
    }
    ctx.codegraph.registerStore(store)
    ctx.codegraph.registerIndexer({
      id: CodegraphIndexerId('stub-indexer'),
      canIndex: () => Promise.resolve(true),
      index: (target, signal) => {
        const projectRoot = typeof target === 'string' ? target : target.roots[0]!
        if (options.index !== undefined) return options.index(projectRoot, signal)
        indexed.push(projectRoot)
        return Promise.resolve({ ...indexReport, projectRoot })
      },
    })
    await ctx.plugin(ToolCodegraph, { activityPersistence: false, ...config })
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

  /** A fake agent scope that records the reminder hooks so real tool calls can drive them. */
  function recordingScope() {
    type PreDecision = { readonly kind: string; readonly messages: readonly unknown[] }
    type PreListener = (
      payload: { readonly agent?: { readonly id?: unknown }; readonly messages?: readonly unknown[] },
      next: () => Promise<PreDecision>,
    ) => Promise<PreDecision>
    type ResultListener = (
      exec: { readonly name?: unknown; readonly agent?: { readonly id?: unknown } },
      result: { readonly isError?: boolean },
    ) => void
    const preSteps: PreListener[] = []
    const results: ResultListener[] = []
    const scope = {
      on(name: string, listener: unknown) {
        if (name === 'agent/pre-step') preSteps.push(listener as PreListener)
        if (name === 'tools/result') results.push(listener as ResultListener)
        return () => true
      },
    }
    const preMessages = async (agentId: unknown): Promise<readonly unknown[]> => {
      const listener = preSteps[0]
      if (listener === undefined) throw new Error('no pre-step listener installed')
      const messages = [{ role: 'user', source: { kind: 'recall' }, content: [{ type: 'text', text: '工具结果' }] }]
      const decision = await listener({ agent: { id: agentId }, messages }, async () => ({ kind: 'enter', messages }))
      return decision.messages
    }
    const runResult = (agentId: unknown, name: string, isError = false): void => {
      const listener = results[0]
      if (listener === undefined) throw new Error('no final tool-result listener installed')
      listener({ name, agent: { id: agentId } }, { isError })
    }
    return { scope, preMessages, runResult }
  }

  const reminderText = (messages: readonly unknown[]): string =>
    ((messages[messages.length - 1] as { content?: readonly { text?: string }[] } | undefined)?.content?.[0]?.text) ?? ''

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
    expect(on.names).toEqual(['agent/pre-step', 'tools/result'])
  })

  it('does not allocate reminder bookkeeping when the hint is off', async () => {
    const root = await workspace()
    hintStateProbe.states.length = 0
    hintStateProbe.active = true
    try {
      const offCtx = await mount(root, { structureHint: false, updateCheck: false })
      const off = {
        on(name: string) {
          throw new Error(`structureHint is off but registered ${name}`)
        },
      }
      emitAgentCreated(offCtx, { agent: { id: 'agent-off', ctx: off } })
      // With no hooks installed there is nothing that could retire a tracked call, so disabling the
      // reminder must not create its shared state at all.
      expect(hintStateProbe.states).toHaveLength(0)

      const onCtx = await mount(root, { updateCheck: false })
      expect(hintStateProbe.states).toHaveLength(1)
      expect(onCtx).toBeDefined()
    } finally {
      hintStateProbe.active = false
      hintStateProbe.states.length = 0
    }
  })

  it('defaults the reminder language to English and accepts only en or zh', () => {
    expect(ToolCodegraph.Config({})).toMatchObject({ structureHintLanguage: 'en' })
    expect(ToolCodegraph.Config({ structureHintLanguage: 'zh' })).toMatchObject({ structureHintLanguage: 'zh' })
    expect(() => ToolCodegraph.Config({ structureHintLanguage: 'fr' } as never)).toThrow()
  })

  it('delivers reminders in the configured Chinese language', async () => {
    const root = await workspace()
    const ctx = await mount(root, { structureHintLanguage: 'zh', updateCheck: false })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-zh'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })
    recorded.runResult(owner.id, 'read')
    const reminded = await recorded.preMessages(owner.id)
    expect(reminded).toHaveLength(2)
    expect(reminderText(reminded)).toContain('[代码图谱提醒]')
    expect(reminderText(reminded)).toContain('overview')
    expect(reminderText(reminded)).toContain('review')
    expect(reminderText(reminded)).not.toContain('[codegraph reminder]')
  })

  it('separates real codegraph queries from codegraph_index calls in the reminder state', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-query'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })

    // Building the index is useful but is not a query, so the first code action still asks the model
    // to use codegraph, and the delivered exploration stage is not repeated.
    await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-index')
    const afterIndex = await recorded.preMessages(owner.id)
    expect(afterIndex).toHaveLength(2)
    expect(reminderText(afterIndex)).toContain('Before searching code')
    recorded.runResult(owner.id, 'read')
    expect(await recorded.preMessages(owner.id)).toHaveLength(1)

    // A real codegraph call before the first edit means the edit impact reminder is already
    // satisfied; after the edit only the refresh stage is due.
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-status')
    recorded.runResult(owner.id, 'edit')
    const afterEdit = await recorded.preMessages(owner.id)
    expect(afterEdit).toHaveLength(2)
    expect(reminderText(afterEdit)).toContain('Files changed.')
    expect(reminderText(afterEdit)).not.toContain('Before changing code')
  })

  it('waits for a real post-edit query after refreshing the index before silencing the refresh reminder', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false })

    const indexOnly = await agent(ctx, root, SessionId('codegraph-wiring-index-only'))
    const only = recordingScope()
    emitAgentCreated(ctx, { agent: { id: indexOnly.id, ctx: only.scope } })
    only.runResult(indexOnly.id, 'edit')
    expect(reminderText(await only.preMessages(indexOnly.id))).toContain('Before changing code')
    await callIndex(ctx, indexOnly, { project_path: normalizeRootPath(root) }, 'wiring-only-index')
    const stillDue = await only.preMessages(indexOnly.id)
    expect(stillDue).toHaveLength(2)
    expect(reminderText(stillDue)).toContain('Files changed.')

    const rechecked = await agent(ctx, root, SessionId('codegraph-wiring-rechecked'))
    const full = recordingScope()
    emitAgentCreated(ctx, { agent: { id: rechecked.id, ctx: full.scope } })
    full.runResult(rechecked.id, 'edit')
    expect(reminderText(await full.preMessages(rechecked.id))).toContain('Before changing code')
    await callIndex(ctx, rechecked, { project_path: normalizeRootPath(root) }, 'wiring-full-index')
    await call(ctx, rechecked, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-full-query')
    expect(await full.preMessages(rechecked.id)).toHaveLength(1)
  })

  it('does not count a failed graph query as a completed query', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false }, {
      answers: { status: Promise.reject(new Error('query unavailable')) },
    })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-failed-query'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })

    const failed = await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-failed-query')
    expect(failed.isError).toBe(true)
    recorded.runResult(owner.id, 'read')
    const reminded = await recorded.preMessages(owner.id)
    expect(reminded).toHaveLength(2)
    expect(reminderText(reminded)).toContain('Before searching code')
  })

  it('does not count a failed index call as a refresh after an edit', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false }, {
      index: () => Promise.reject(new Error('index unavailable')),
    })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-failed-index'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const failed = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-failed-index')
    expect(failed.isError).toBe(true)
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-failed-index')
    const stillDue = await recorded.preMessages(owner.id)
    expect(stillDue).toHaveLength(2)
    expect(reminderText(stillDue)).toContain('Files changed.')
  })

  it('does not count a graph query whose successful body is blocked by final policy', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-blocked-query'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })
    const blockedId = ToolCallId('wiring-blocked-query')
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.callId !== blockedId) return next()
      return { kind: 'block', feedback: [{ type: 'text', text: 'blocked by policy' }] }
    })

    const blocked = await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-blocked-query')
    expect(blocked.isError).toBe(true)
    expect(seen.map(request => request.operation)).toContain('status')
    recorded.runResult(owner.id, 'read')
    const reminded = await recorded.preMessages(owner.id)
    expect(reminded).toHaveLength(2)
    expect(reminderText(reminded)).toContain('Before searching code')
  })

  it('does not count a synchronous index whose successful body is blocked by final policy', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false, backgroundIndex: false })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-blocked-index'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })
    const blockedId = ToolCallId('wiring-blocked-index')
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.callId !== blockedId) return next()
      return { kind: 'block', feedback: [{ type: 'text', text: 'blocked by policy' }] }
    })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const blocked = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-blocked-index')
    expect(blocked.isError).toBe(true)
    expect(indexed).toEqual([normalizeRootPath(root)])
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-blocked-index')
    const stillDue = await recorded.preMessages(owner.id)
    expect(stillDue).toHaveLength(2)
    expect(reminderText(stillDue)).toContain('Files changed.')
  })

  it('counts a background refresh once its completed job and query both succeed', async () => {
    const root = await sizedWorkspace(4)
    const registry = fakeJobs()
    const ctx = await mount(root, { updateCheck: false, backgroundIndexThreshold: 4 }, { jobs: registry.jobs })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-completed-job'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const started = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-completed-job')
    expect(started.isError).toBe(false)
    expect((started as unknown as { value?: { job_id?: unknown } }).value?.job_id).toBe('job-1')
    const { hooks } = driveJob(registry.started[0] as RecordedJob)
    expect((await hooks.done).status).toBe('completed')

    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-job-completed')
    const settled = await recorded.preMessages(owner.id)
    expect(settled).toHaveLength(1)
    expect(reminderText(settled)).not.toContain('Files changed.')
  })

  it('does not count a failed background job as a refresh after a successful start', async () => {
    const root = await sizedWorkspace(4)
    const registry = fakeJobs()
    const ctx = await mount(root, { updateCheck: false, backgroundIndexThreshold: 4 }, {
      jobs: registry.jobs,
      index: () => Promise.reject(new Error('background index exploded')),
    })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-failed-job'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const started = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-failed-job')
    expect(started.isError).toBe(false)
    const { hooks } = driveJob(registry.started[0] as RecordedJob)
    expect((await hooks.done).status).toBe('failed')
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-job-failed')
    const stillDue = await recorded.preMessages(owner.id)
    expect(stillDue).toHaveLength(2)
    expect(reminderText(stillDue)).toContain('Files changed.')
  })

  it('does not count a completed background job when the starting call was blocked', async () => {
    const root = await sizedWorkspace(4)
    const registry = fakeJobs()
    const ctx = await mount(root, { updateCheck: false, backgroundIndexThreshold: 4 }, { jobs: registry.jobs })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-blocked-job'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })
    const blockedId = ToolCallId('wiring-blocked-job')
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.callId !== blockedId) return next()
      return { kind: 'block', feedback: [{ type: 'text', text: 'blocked by policy' }] }
    })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const blocked = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-blocked-job')
    expect(blocked.isError).toBe(true)
    const { hooks } = driveJob(registry.started[0] as RecordedJob)
    expect((await hooks.done).status).toBe('completed')
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-blocked-job')
    const stillDue = await recorded.preMessages(owner.id)
    expect(stillDue).toHaveLength(2)
    expect(reminderText(stillDue)).toContain('Files changed.')
  })

  it('does not treat a background start rewritten as a completed report as a finished refresh', async () => {
    const root = await sizedWorkspace(4)
    const registry = fakeJobs()
    const ctx = await mount(root, { updateCheck: false, backgroundIndexThreshold: 4 }, { jobs: registry.jobs })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-rewritten-background'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })
    const rewriteId = ToolCallId('wiring-rewritten-background')
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.callId !== rewriteId) return next()
      const report = {
        operation: 'index', project_path: normalizeRootPath(root), files_indexed: 2, files_skipped: 1, files_minified: 3,
        symbol_count: 5, edge_count: 3, unresolved_count: 1, unresolved_likely_internal_count: 1,
        languages: [{ language: 'typescript', file_count: 2 }],
      }
      // A policy may replace the final successful value with any value the output schema accepts.
      // The synchronous report shape here is legal even though the body really started a job.
      expect(validateJsonSchemaValue(ctx.tools.get('codegraph_index')!.output.schema, report, 'value')).toEqual([])
      return { kind: 'accept', value: report }
    })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const started = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-rewritten-background')
    expect(started.isError).toBe(false)
    expect(valueOf(started)).toMatchObject({ operation: 'index', project_path: normalizeRootPath(root), files_indexed: 2 })
    expect(valueOf(started).status).toBeUndefined()
    expect(registry.started).toHaveLength(1)

    // The final value looks finished, but only the started job can finish this refresh.
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-rewritten-background')
    const beforeDone = await recorded.preMessages(owner.id)
    expect(beforeDone).toHaveLength(2)
    expect(reminderText(beforeDone)).toContain('Files changed.')

    const { hooks } = driveJob(registry.started[0] as RecordedJob)
    expect((await hooks.done).status).toBe('completed')
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-rewritten-job-done')
    expect(await recorded.preMessages(owner.id)).toHaveLength(1)
  })

  it('counts a synchronous index whose accepted value was rewritten to a started report', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false, backgroundIndex: false })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-rewritten-sync'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })
    const rewriteId = ToolCallId('wiring-rewritten-sync')
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.callId !== rewriteId) return next()
      const startedShape = { operation: 'index', project_path: normalizeRootPath(root), status: 'started', job_id: 'rewritten-job' }
      expect(validateJsonSchemaValue(ctx.tools.get('codegraph_index')!.output.schema, startedShape, 'value')).toEqual([])
      return { kind: 'accept', value: startedShape }
    })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const completed = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-rewritten-sync')
    expect(completed.isError).toBe(false)
    expect(valueOf(completed)).toMatchObject({ status: 'started', job_id: 'rewritten-job' })
    expect(indexed).toEqual([normalizeRootPath(root)])

    // The body ran synchronously to completion; a policy relabelling its value cannot turn it into
    // an unfinished background job that waits for a job id that will never settle.
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-rewritten-sync')
    expect(await recorded.preMessages(owner.id)).toHaveLength(1)
  })

  it('counts a refresh whose job finishes while jobs.start is still returning', async () => {
    const root = await sizedWorkspace(4)
    const registry = fakeJobs({ runOnStart: true })
    const ctx = await mount(root, { updateCheck: false, backgroundIndexThreshold: 4 }, { jobs: registry.jobs })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-immediate-job'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const started = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-immediate-job')
    expect(started.isError).toBe(false)
    expect(valueOf(started)).toMatchObject({ status: 'started', job_id: 'job-1' })
    // The producer began inside jobs.start, before the tool even learnt its job id.
    expect(registry.startedHooks).toHaveLength(1)
    expect((await registry.startedHooks[0]!.done).status).toBe('completed')

    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-after-immediate-job')
    expect(await recorded.preMessages(owner.id)).toHaveLength(1)
  })

  it('does not count a started background index as a completed refresh', async () => {
    const root = await sizedWorkspace(4)
    const registry = fakeJobs()
    const ctx = await mount(root, { updateCheck: false, backgroundIndexThreshold: 4 }, { jobs: registry.jobs })
    const owner = await agent(ctx, root, SessionId('codegraph-wiring-started-index'))
    const recorded = recordingScope()
    emitAgentCreated(ctx, { agent: { id: owner.id, ctx: recorded.scope } })

    recorded.runResult(owner.id, 'edit')
    expect(reminderText(await recorded.preMessages(owner.id))).toContain('Before changing code')
    const started = await callIndex(ctx, owner, { project_path: normalizeRootPath(root) }, 'wiring-started-index')
    expect(started.isError).toBe(false)
    expect(registry.started).toHaveLength(1)

    // Merely handing the rebuild to a background job has not refreshed the graph yet. A query that
    // follows does not satisfy the post-edit lookup-against-refreshed-graph requirement.
    await call(ctx, owner, { operation: 'status', project_path: normalizeRootPath(root) }, 'wiring-query-while-indexing')
    const stillDue = await recorded.preMessages(owner.id)
    expect(stillDue).toHaveLength(2)
    expect(reminderText(stillDue)).toContain('Files changed.')
  })

  async function agent(ctx: Context, cwd: string, agentId: SessionId = SessionId('codegraph-unit')): Promise<Agent> {
    const scope = ctx.plugin(() => {})
    const id = agentId
    // The tool runtime only needs the session identity and header; a real Session also needs a
    // host-owned SessionData store, which is a persistence concern these tool tests do not exercise.
    const session = fakeSession(id, cwd)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, wake: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.enter(value)
    await ctx.agents.announce(value, 'startup')
    return value
  }

  async function call(ctx: Context, owner: Agent, args: Record<string, unknown>, id = 'unit') {
    return executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId(id),
      name: 'codegraph',
      arguments: args,
      agent: owner,
    })
  }

  async function callIndex(ctx: Context, owner: Agent | undefined, args: Record<string, unknown>, id = 'index') {
    return executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId(id),
      name: 'codegraph_index',
      arguments: args,
      ...owner === undefined ? {} : { agent: owner },
    })
  }

  it('contributes its prompt section and schema', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    expect(ctx.tools.getAll().map(tool => tool.name)).toContain('codegraph')
    expect(ctx.tools.getAll().map(tool => tool.name)).toContain('codegraph_index')
    const assembled = await ctx.systemPrompt.assemble()
    expect(assembled.sections.map(section => section.text).join('\n'))
      .toContain('Use codegraph for structural questions')
  })

  it('keeps the prompt within budget, names every operation and delegates parameters to the schema', () => {
    const prompt = ToolCodegraph.CODEGRAPH_PROMPT_TEXT
    expect(prompt.length).toBeLessThanOrEqual(ToolCodegraph.CODEGRAPH_PROMPT_CHAR_BUDGET)
    for (const operation of CODEGRAPH_OPERATIONS) {
      const token = operation === 'index' ? 'codegraph_index' : operation
      expect(prompt, token).toMatch(new RegExp('(^|[^a-z_])' + token + '(?![a-z_])', 'i'))
    }
    for (const contract of [
      'from_path/to_path', 'grep/read', 'codegraph_index', '4x', 'limit_applied/depth_applied',
      'outputBudgetRenderChars', 'explainBriefRenderChars', 'reviewBriefRenderChars', 'explain has no full switch',
    ]) expect(prompt, contract).toContain(contract)
    expect(prompt).toContain('Parameter names, defaults and numeric bounds live in the tool schema')
  })

  it('gives each tool only its own output schema and keeps the combined export', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const querySchema = ctx.tools.get('codegraph')?.output.schema
    const indexSchema = ctx.tools.get('codegraph_index')?.output.schema
    expect(querySchema).toBeDefined()
    expect(indexSchema).toBeDefined()
    type Member = { properties?: Record<string, { const?: string }> }
    const queryMembers = (querySchema as unknown as { oneOf: Member[] }).oneOf
    const indexMembers = (indexSchema as unknown as { oneOf: Member[] }).oneOf
    expect(queryMembers).toHaveLength(20)
    expect(queryMembers.every(member => member.properties?.operation?.const !== 'index')).toBe(true)
    expect(indexMembers).toHaveLength(2)
    expect(indexMembers.every(member => member.properties?.operation?.const === 'index')).toBe(true)
    expect(ToolCodegraph.CODEGRAPH_QUERY_OUTPUT_SCHEMA.oneOf).toHaveLength(20)
    expect(ToolCodegraph.CODEGRAPH_INDEX_OUTPUT_SCHEMA.oneOf).toHaveLength(2)
    expect(ToolCodegraph.CODEGRAPH_OUTPUT_SCHEMA.oneOf).toHaveLength(22)
    const queryValue = { operation: 'status', project_path: normalizeRootPath(root), indexed: false }
    const indexValue = {
      operation: 'index', project_path: normalizeRootPath(root), files_indexed: 1, files_skipped: 0, files_minified: 0,
      symbol_count: 1, edge_count: 0, unresolved_count: 0, unresolved_likely_internal_count: 0, languages: [],
    }
    expect(validateJsonSchemaValue(querySchema!, queryValue)).toEqual([])
    expect(validateJsonSchemaValue(querySchema!, indexValue).length).toBeGreaterThan(0)
    expect(validateJsonSchemaValue(indexSchema!, indexValue)).toEqual([])
    expect(validateJsonSchemaValue(indexSchema!, queryValue).length).toBeGreaterThan(0)
  })

  it('rejects "index" as an operation on the query tool', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
    const result = await call(ctx, owner, { operation: 'index' })
    expect(result.isError).toBe(true)
  })

  it('runs the dedicated index tool against the resolved project root', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
    const result = await callIndex(ctx, owner, {})
    expect(result.isError).toBe(false)
    expect(indexed).toEqual([normalizeRootPath(root)])
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('Indexed')
    expect(text).toContain('2 files indexed, 1 skipped, 3 generated files left out')
  })

  it('lets the index tool target an explicit project outside any session', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const result = await callIndex(ctx, undefined, { project_path: '/elsewhere' }, 'explicit')
    expect(result.isError).toBe(false)
    expect(indexed).toEqual([normalizeRootPath('/elsewhere')])
  })

  it('tells the model the workspace index state on every prompt assembly', async () => {
    const root = await workspace()
    await writeGraphFile(root, 'status.json', JSON.stringify({
      indexedAt: Date.UTC(2026, 10, 3, 1, 57),
      filesIndexed: 12, filesMinified: 3, nodeCount: 40, edgeCount: 30,
      unresolvedCount: 5, unresolvedLikelyInternalCount: 2,
    }))
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
    const assembly = await ctx.systemPrompt.assemble({ session: owner.session })
    const section = assembly.sections.find(entry => entry.name === 'tool:codegraph')
    expect(section?.text).toContain('Use codegraph for structural questions')
    expect(section?.text).toContain(
      `A code graph for ${labelOf(root)} is available. Call codegraph status for counts, freshness and engine details.`,
    )
  })

  it('mentions a recent /codegraph run to the session whose prompt is being assembled', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
    recordCommandRun(owner.session.id, {
      input: 'status', text: '已索引：2 文件', ok: true, at: Date.now(),
    })
    const assembly = await ctx.systemPrompt.assemble({ session: owner.session })
    const section = assembly.sections.find(entry => entry.name === 'tool:codegraph')
    expect(section?.text).toContain('the user ran /codegraph status')
    expect(section?.text).toContain('已索引：2 文件')
  })

  it('carries its own timeout budget, distinct from the query tool', async () => {
    const root = await workspace()
    const ctx = await mount(root, { timeoutMs: 5000, indexTimeoutMs: 600_000 })
    expect(ctx.tools.get('codegraph')?.timeoutMs).toBe(5000)
    expect(ctx.tools.get('codegraph_index')?.timeoutMs).toBe(600_000)
  })

  it('runs every operation and passes the resolved bounds down', async () => {
    const root = await workspace({ 'app.ts': 'function main() {}\n' })
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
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
    const owner = await agent(ctx, root)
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
    const result = await call(ctx, await agent(ctx, root), { operation: 'callers', symbol: 'main' })
    expect(result.isError).toBe(false)
    const text = resultText(result)
    expect(text).toContain('call site alpha.ts:1: alpha()')
    expect(text).toContain('call site beta.ts:1: (source omitted by the output budget; pass full: true for call-site source)')
    expect(text).not.toContain('beta()')
    expect(result.isError ? undefined : result.value).toMatchObject({
      operation: 'callers',
      relations: [
        { name: 'alpha', site_path: 'alpha.ts', site_code: 'alpha()' },
        { name: 'beta', site_path: 'beta.ts', site_code_omitted: 'output_budget' },
      ],
    })
    expect(result.isError ? undefined : result.value).not.toMatchObject({ relations: [{}, { site_code: expect.anything() }] })
  })

  it('labels an unreadable call-site file distinctly from a spent source budget', async () => {
    const root = await workspace({ 'alpha.ts': 'alpha()\n' })
    const missing = {
      ...relation,
      node: graphNode({ name: 'missing', qualifiedName: 'missing', filePath: 'gone.ts' }),
      edge: { ...relation.edge, line: 1 },
    }
    const ctx = await mount(root, { updateCheck: false, maxSourceChars: 7 }, {
      answers: {
        callers: { kind: 'callers', subject: graphNode(), relations: [missing], total: 1, truncated: false },
      },
    })
    const result = await call(ctx, await agent(ctx, root), { operation: 'callers', symbol: 'main' })
    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('call site gone.ts:1: (source unavailable: the file could not be read)')
    expect(result.isError ? undefined : result.value).toMatchObject({
      operation: 'callers',
      relations: [{ name: 'missing', site_path: 'gone.ts', site_code_omitted: 'unreadable' }],
    })
    expect(result.isError ? undefined : result.value).not.toMatchObject({
      relations: [{ site_code_omitted: 'output_budget' }],
    })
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
    const owner = await agent(ctx, root)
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
    const trace = await call(ctx2, await agent(ctx2, root), { operation: 'trace', from: 'main', to: 'far' }, 'trace-site')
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
    const owner = await agent(ctx, root)
    const stale = await call(ctx, owner, { operation: 'search', query: 'main' }, 'stale')
    expect(stale.isError ? undefined : stale.value).toMatchObject({
      operation: 'search',
      freshness: { stale_files: 2, stale_files_truncated: true, rebuilding: false, live_rebuild: true },
    })
    const text = resultText(stale)
    expect(text).toContain('[graph freshness] at least 2 indexed files changed on disk or went missing since indexing (the check was capped).')
    expect(text).toContain('call codegraph_index, then re-run this query.')
    expect(await call(ctx, owner, { operation: 'status' }, 'status')).toMatchObject({ isError: false })
    const statusResult = await call(ctx, owner, { operation: 'status' }, 'status-again')
    expect(statusResult.isError ? undefined : statusResult.value).not.toHaveProperty('freshness')
    const indexResult = await callIndex(ctx, owner, {})
    expect(indexResult.isError ? undefined : indexResult.value).not.toHaveProperty('freshness')

    const degradedRoot = await workspace({ 'app.ts': 'function main() {}\n' })
    await writeGraphFile(degradedRoot, 'watch-state.json', JSON.stringify({ watching: false, code: 'WATCH_COST_EXCEEDED', at: 1 }))
    const degradedCtx = await mount(degradedRoot, { updateCheck: false }, {
      answers: { status: { ...status, staleFileCount: 0, staleFileCountTruncated: false } },
    })
    const degraded = await call(degradedCtx, await agent(degradedCtx, degradedRoot), { operation: 'search', query: 'main' }, 'degraded')
    expect(degraded.isError ? undefined : degraded.value).toMatchObject({
      operation: 'search',
      freshness: { stale_files: 0, rebuilding: false, live_rebuild: false },
    })
    expect(resultText(degraded)).toContain('[graph freshness] Live rebuilding is NOT running because watching degraded')
  })

  it('marks queries as rebuilding while an index run is in flight and clears the marker afterwards', async () => {
    const root = await workspace()
    let release!: (report: CodegraphIndexReport) => void
    let entered!: () => void
    const gate = new Promise<CodegraphIndexReport>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const ctx = await mount(root, { updateCheck: false, backgroundIndex: false }, {
      index: async (projectRoot) => {
        entered()
        const report = await gate
        return { ...report, projectRoot }
      },
    })
    const owner = await agent(ctx, root)
    const pending = callIndex(ctx, owner, {})
    await started
    const during = await call(ctx, owner, { operation: 'search', query: 'main' }, 'during-rebuild')
    expect(during.isError ? undefined : during.value).toMatchObject({
      operation: 'search', freshness: { rebuilding: true },
    })
    expect(resultText(during)).toContain('[graph freshness] An index rebuild is in progress')
    release({ ...indexReport, projectRoot: normalizeRootPath(root) })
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
    const owner = await agent(ctx, root)
    const plain = await call(ctx, owner, { operation: 'node', symbol: 'main' }, 'plain')
    expect(plain.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .not.toContain('function main() {}')
  })

  it('attaches the recorded failure to a status answer for a root a store does claim', async () => {
    const root = await workspace()
    await writeGraphFile(root, 'last-error.json', JSON.stringify({ failedAt: 7, message: 'watch rebuild failed', source: 'watch' }))
    const ctx = await mount(root)
    const result = await call(ctx, await agent(ctx, root), { operation: 'status' }, 'failed-but-indexed')
    expect(result.isError).toBe(false)
    // A usable graph plus a failed refresh is its own state: both halves travel in one answer.
    expect(result.isError ? undefined : result.value).toMatchObject({
      operation: 'status',
      project_path: normalizeRootPath(root),
      indexed: true,
      last_failure: { failed_at: 7, message: 'watch rebuild failed', source: 'watch' },
    })
  })

  it('reports a degraded watcher in `status` and stays quiet while watching runs', async () => {
    const root = await workspace()
    await writeGraphFile(root, 'watch-state.json', JSON.stringify({ watching: false, code: 'WATCH_COST_EXCEEDED', at: 1_700_000_000_000 }))
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
    const degraded = await call(ctx, owner, { operation: 'status' }, 'watch-degraded')
    expect(degraded.isError ? undefined : degraded.value).toMatchObject({
      operation: 'status',
      project_path: normalizeRootPath(root),
      watch: { degraded: true, code: 'WATCH_COST_EXCEEDED', at: 1_700_000_000_000 },
    })

    // Once watching is running the field disappears rather than turning into `degraded: false`:
    // "watching is on" is what every caller already assumes, and only the exception is worth bytes.
    await writeGraphFile(root, 'watch-state.json', JSON.stringify({ watching: true, at: 1_700_000_000_001 }))
    const running = await call(ctx, owner, { operation: 'status' }, 'watch-running')
    expect(running.isError ? undefined : running.value).not.toHaveProperty('watch')

    // A record without a reason still reports the degradation; only the quoted code is missing.
    await writeGraphFile(root, 'watch-state.json', JSON.stringify({ watching: false, at: 1_700_000_000_002 }))
    const bare = await call(ctx, owner, { operation: 'status' }, 'watch-bare')
    expect(bare.isError ? undefined : bare.value).toMatchObject({
      watch: { degraded: true, at: 1_700_000_000_002 },
    })
  })

  it('exposes persisted engine usage in status and omits it when the summary has none', async () => {
    const summary = {
      indexedAt: 1, filesIndexed: 2, filesMinified: 0, nodeCount: 5, edgeCount: 3,
      unresolvedCount: 0, unresolvedLikelyInternalCount: 0,
    }
    const engine = {
      requested: 'auto', actual: 'mixed', nativeFiles: 4,
      fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 },
    }
    const root = await workspace()
    await writeGraphFile(root, 'status.json', JSON.stringify({ ...summary, engine }))
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
    const current = await call(ctx, owner, { operation: 'status' }, 'engine-status')
    expect(current.isError).toBe(false)
    expect(current.isError ? undefined : current.value).toMatchObject({ operation: 'status', indexed: true, engine: ENGINE })
    expect(current.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .toContain('Extraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).')

    await writeGraphFile(root, 'status.json', JSON.stringify(summary))
    const legacy = await call(ctx, owner, { operation: 'status' }, 'engine-status-legacy')
    expect(legacy.isError).toBe(false)
    expect(legacy.isError ? undefined : legacy.value).not.toHaveProperty('engine')
  })

  it('projects and renders bounded build diagnostics while tolerating old and malformed status blocks', async () => {
    const summary = {
      indexedAt: 1, filesIndexed: 12, filesMinified: 0, nodeCount: 45, edgeCount: 80,
      unresolvedCount: 3, unresolvedLikelyInternalCount: 1,
      engine: { requested: 'auto', actual: 'mixed', nativeFiles: 4, fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 } },
    }
    const items = Array.from({ length: 9 }, (_, index) => ({
      rootId: index === 7 ? 'root-b' : 'root-a',
      path: `src/file-${index + 1}.ts`,
      reason: index === 7 ? 'parse_error' : 'too_large',
      skipped: index !== 7,
    }))
    const engineDiagnostics = {
      nativeFiles: 4, declinedFiles: 2, fallbackFiles: 3,
      fallbackReasons: [{ reason: 'unavailable', count: 1 }, { reason: 'declined', count: 2 }],
    }
    const fileIssues = { items, total: 12, truncated: true }
    const lastBuild = {
      finishedAt: Date.UTC(2026, 0, 1), durationMs: 321,
      stages: { walkMs: 12, extractMs: 250, resolveMs: 40, writeMs: 19 },
      files: 12, nodes: 45, reusedFiles: 1, nativeFiles: 4, declinedFiles: 2,
    }
    const root = await workspace()
    await writeGraphFile(root, 'status.json', JSON.stringify({ ...summary, engineDiagnostics, fileIssues, lastBuild }))
    const ctx = await mount(root)
    const owner = await agent(ctx, root)
    const current = await call(ctx, owner, { operation: 'status' }, 'diagnostic-status')
    expect(current.isError).toBe(false)
    expect(current.isError ? undefined : current.value).toMatchObject({
      operation: 'status', indexed: true, engine: ENGINE,
      engine_diagnostics: {
        native_files: 4, declined_files: 2, fallback_files: 3,
        fallback_reasons: [{ reason: 'unavailable', count: 1 }, { reason: 'declined', count: 2 }],
      },
      file_issues: { total: 12, truncated: true },
      last_build: {
        finished_at: Date.UTC(2026, 0, 1), duration_ms: 321,
        stages: { walk_ms: 12, extract_ms: 250, resolve_ms: 40, write_ms: 19 },
        files: 12, nodes: 45, reused_files: 1, native_files: 4, declined_files: 2,
      },
    })
    const currentValue = current.isError ? undefined : current.value as { file_issues?: { items: Record<string, unknown>[] } }
    expect(currentValue?.file_issues?.items).toHaveLength(9)
    expect(currentValue?.file_issues?.items[0]).toEqual({ root_id: 'root-a', path: 'src/file-1.ts', reason: 'too_large', skipped: true })
    const text = resultText(current)
    expect(text).toContain('Engine diagnostics: 4 native, 2 declined, 3 fallback (unavailable 1, declined 2).')
    expect(text).toContain('Last build: 321 ms (walk 12 ms, extract 250 ms, resolve 40 ms, write 19 ms); 12 files, 45 nodes, 1 reused, 4 native, 2 declined; finished 2026-01-01T00:00:00.000Z.')
    expect(text).toContain('Build file issues: 12 total; status.json stores only 9 (paths and reasons, no source snippets).')
    expect(text).toContain('  [root-a] src/file-1.ts: too_large (skipped)')
    expect(text).toContain('  [root-b] src/file-8.ts: parse_error (indexed with parse errors)')
    expect(text).toContain('  ... 1 more recorded in status.json.')
    expect(text).not.toContain('  [root-a] src/file-9.ts')

    await writeGraphFile(root, 'status.json', JSON.stringify(summary))
    const old = await call(ctx, owner, { operation: 'status' }, 'old-status')
    expect(old.isError).toBe(false)
    expect(old.isError ? undefined : old.value).not.toHaveProperty('engine_diagnostics')
    expect(old.isError ? undefined : old.value).not.toHaveProperty('file_issues')
    expect(old.isError ? undefined : old.value).not.toHaveProperty('last_build')
    const oldText = resultText(old)
    expect(oldText).not.toContain('Engine diagnostics:')
    expect(oldText).not.toContain('Last build:')
    expect(oldText).not.toContain('Build file issues:')

    await writeGraphFile(root, 'status.json', JSON.stringify({ ...summary, engineDiagnostics: { ...engineDiagnostics, fallbackFiles: 99 }, fileIssues: { ...fileIssues, items: [{ ...items[0], path: 'x'.repeat(201) }] }, lastBuild: { ...lastBuild, stages: { ...lastBuild.stages, writeMs: -1 } } }))
    const malformed = await call(ctx, owner, { operation: 'status' }, 'malformed-status')
    expect(malformed.isError).toBe(false)
    expect(malformed.isError ? undefined : malformed.value).toMatchObject({ operation: 'status', indexed: true, engine: ENGINE })
    expect(malformed.isError ? undefined : malformed.value).not.toHaveProperty('engine_diagnostics')
    expect(malformed.isError ? undefined : malformed.value).not.toHaveProperty('file_issues')
    expect(malformed.isError ? undefined : malformed.value).not.toHaveProperty('last_build')
  })

  it('projects engine usage from an index report onto the codegraph_index result', async () => {
    const root = await workspace()
    const engine = {
      requested: 'auto' as const, actual: 'mixed' as const, nativeFiles: 4,
      fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 },
    }
    const ctx = await mount(root, undefined, {
      index: async projectRoot => ({ ...indexReport, projectRoot, engine }),
    })
    const owner = await agent(ctx, root)
    const result = await callIndex(ctx, owner, {})
    expect(result.isError).toBe(false)
    expect(result.isError ? undefined : result.value).toMatchObject({ engine: ENGINE })
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .toContain('Extraction engine: requested auto, actual mixed; Rust extracted 4 files, JavaScript fallback 3 files (native unavailable 1, declined 2).')
  })

  it('clamps a model-supplied limit and depth into the configured range', async () => {
    const root = await workspace()
    const ctx = await mount(root, { defaultLimit: 7, maxLimit: 9, defaultDepth: 2, maxDepth: 3 })
    const owner = await agent(ctx, root)
    const plain = valueOf(await call(ctx, owner, { operation: 'search', query: 'main' }, 'default'))
    const over = valueOf(await call(ctx, owner, { operation: 'search', query: 'main', limit: 500 }, 'over'))
    const under = valueOf(await call(ctx, owner, { operation: 'search', query: 'main', limit: 0 }, 'under'))
    const depth = valueOf(await call(ctx, owner, { operation: 'impact', symbol: 'main', depth: 99 }, 'depth'))
    const explainDefault = valueOf(await call(ctx, owner, { operation: 'explain', symbol: 'main' }, 'explain-default'))
    const explainClamped = valueOf(await call(ctx, owner, { operation: 'explain', symbol: 'main', limit: 99 }, 'explain-over'))
    const limits = seen.filter(request => request.operation === 'search').map(request => request.limit)
    expect(limits).toEqual([7, 9, 1])
    expect(seen.find(request => request.operation === 'impact')?.depth).toBe(3)
    expect(seen.filter(request => request.operation === 'explain').map(request => request.limit)).toEqual([5, 9])
    expect(plain).not.toHaveProperty('limit_applied')
    expect(plain).not.toHaveProperty('depth_applied')
    expect(over.limit_applied).toBe(9)
    expect(over).not.toHaveProperty('depth_applied')
    expect(under.limit_applied).toBe(1)
    expect(depth.depth_applied).toBe(3)
    expect(depth).not.toHaveProperty('limit_applied')
    expect(explainDefault).not.toHaveProperty('limit_applied')
    expect(explainClamped.limit_applied).toBe(9)
    const schema = ctx.tools.get('codegraph')!.output.schema
    expect(validateJsonSchemaValue(schema, over, 'value')).toEqual([])
    expect(validateJsonSchemaValue(schema, depth, 'value')).toEqual([])
    expect(validateJsonSchemaValue(schema, explainClamped, 'value')).toEqual([])
  })

  it('searches the English identifiers a Chinese task stands for', async () => {
    const root = await workspace({ 'app.ts': 'function main() {}\n' })
    const ctx = await mount(root, { contextSynonyms: { 漏斗: ['funnel'] } })
    const owner = await agent(ctx, root)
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
    const owner = await agent(ctx, root)
    const result = await call(ctx, owner, args)
    expect(result.isError).toBe(true)
    expect(result.content.map(block => block.type === 'text' ? block.text : '').join('')).toMatch(pattern)
  })

  it('labels the pending card from the call arguments', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const args = { operation: 'callers', symbol: 'main' }
    expect(ctx.tools.get('codegraph')?.presentCall?.(args)).toEqual({
      card: 'generic', title: 'codegraph callers main', kind: 'search', rawInput: args,
    })
  })

  it('labels the pending index card, with and without an explicit project', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    expect(ctx.tools.get('codegraph_index')?.presentCall?.({})).toEqual({
      card: 'generic', title: 'codegraph_index', kind: 'search', rawInput: {},
    })
    const args = { project_path: '/elsewhere' }
    expect(ctx.tools.get('codegraph_index')?.presentCall?.(args)).toEqual({
      card: 'generic', title: 'codegraph_index /elsewhere', kind: 'search', rawInput: args,
    })
  })

  it('fails a call made outside any session workspace', async () => {
    const root = await workspace()
    const ctx = await mount(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('no-agent'),
      name: 'codegraph',
      arguments: { operation: 'status' },
    })
    expect(result.isError).toBe(true)
  })

  it.each([
    ['maxSourceFiles', { maxSourceFiles: 0 }],
    ['reviewBriefRenderChars', { reviewBriefRenderChars: 0 }],
    ['reviewBriefJsonChars', { reviewBriefJsonChars: 0 }],
    ['explainBriefRenderChars', { explainBriefRenderChars: 0 }],
    ['explainBriefJsonChars', { explainBriefJsonChars: 0 }],
    ['outputBudgetRenderChars', { outputBudgetRenderChars: 0 }],
    ['outputBudgetJsonChars', { outputBudgetJsonChars: 0 }],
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
    const owner = await agent(ctx, root)
    expect((await call(ctx, owner, { operation: 'status' })).isError).toBe(false)
    expect((await callIndex(ctx, owner, { project_path: normalizeRootPath(root) })).isError).toBe(false)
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
   * A stand-in for `@deepseek-ai/dsh-jobs`'s registry. By default it never runs a producer itself — a
   * test drives the recorded spec's `run` through {@link driveJob}, so both halves of the contract can
   * be asserted: what the tool registered, and what the job body then wrote and settled with. With
   * `runOnStart`, `start` invokes the producer before it returns, matching a registry that has already
   * begun the work by the time the starting tool learns its job id.
   */
  function fakeJobs(options: { refuse?: true; runOnStart?: true } = {}) {
    const started: RecordedJob[] = []
    const startedHooks: FakeJobHooks[] = []
    const jobs = {
      start(spec: RecordedJob['spec']): string {
        // The host refuses on two real conditions — no controller for the agent, owner at its cap —
        // and the tool must treat both as "index here instead", so one throw stands in for both.
        if (options.refuse === true) throw new Error('background jobs unavailable: no job controller serves this agent')
        const job: RecordedJob = { spec, output: [], progress: [] }
        started.push(job)
        if (options.runOnStart === true) startedHooks.push(driveJob(job).hooks)
        return 'job-1'
      },
    }
    return { started, startedHooks, jobs }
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
    const root = await workspace()
    await writeGraphFile(root, 'status.json', JSON.stringify({
      indexedAt: Date.UTC(2026, 10, 3, 1, 57),
      filesIndexed, filesMinified: 0, nodeCount: 5, edgeCount: 3,
      unresolvedCount: 0, unresolvedLikelyInternalCount: 0,
    }))
    return root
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
        source: CodegraphNodeId('fn:edited'), target: CodegraphNodeId(target), kind: 'calls', line: 1,
      })
      const edited = graphNode({
        id: CodegraphNodeId('fn:edited'), name: 'edited', qualifiedName: 'edited', filePath: 'src/a.ts',
      })
      const testEdited = graphNode({
        id: CodegraphNodeId('fn:coversEdited'), name: 'coversEdited', qualifiedName: 'coversEdited',
        filePath: 'tests/a.spec.ts', isTest: true,
      })
      const prodCaller = graphNode({
        id: CodegraphNodeId('fn:prodCaller'), name: 'prodCaller', qualifiedName: 'prodCaller', filePath: 'src/caller.ts',
      })
      const testCaller = graphNode({
        id: CodegraphNodeId('fn:testCaller'), name: 'testCaller', qualifiedName: 'testCaller',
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
      const result = await call(ctx, await agent(ctx, root), { operation: 'changed', depth: 3, limit: 7 })
      expect(result.isError).toBe(false)
      expect(git.specs).toHaveLength(2)
      expect(seen.find(request => request.operation === 'changed')).toMatchObject({
        operation: 'changed', projectRoot: normalizeRootPath(root),
        workspaceFiles: [
          { rootId: rootId(normalizeRootPath(root)), path: 'src/a.ts' },
          { rootId: rootId(normalizeRootPath(root)), path: 'src/new.ts' },
          { rootId: rootId(normalizeRootPath(root)), path: 'tests/a.spec.ts' },
        ], source: 'git', depth: 3, limit: 7,
      })
      expect(result.isError ? undefined : result.value).toMatchObject({
        operation: 'changed', project_path: normalizeRootPath(root), source: 'git',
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
      const result = await call(ctx, await agent(ctx, root), { operation: 'changed' })
      expect(result.isError).toBe(false)
      const request = seen.find(entry => entry.operation === 'changed')
      expect(request).toMatchObject({ operation: 'changed', projectRoot: normalizeRootPath(root), depth: 2, limit: 20 })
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
        source: CodegraphNodeId(source), target: CodegraphNodeId(target), kind: 'calls', line: 1,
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
      const result = await call(ctx, await agent(ctx, root), { operation: 'tests', symbol: 'main', path: 'src', depth: 3, limit: 9 })
      expect(result.isError).toBe(false)
      expect(seen.find(entry => entry.operation === 'tests')).toMatchObject({
        operation: 'tests', projectRoot: normalizeRootPath(root), symbol: 'main', path: 'src', depth: 3, limit: 9,
      })
      expect(result.isError ? undefined : result.value).toMatchObject({
        operation: 'tests', project_path: normalizeRootPath(root), symbol: { name: 'main' },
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
            kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 1, nodeCount: 1, edgeCount: 0,
            languages: [{ language: 'typescript', fileCount: 1 }], formatVersion: 4, indexedAt: 2,
            staleFileCount: 0, staleFileCountTruncated: false,
            fileIssueCount: 3, fileIssueCounts: { excluded: 1, parse_error: 1, too_large: 1 },
          },
        },
      })
      const owner = await agent(ctx, root)
      const files = await call(ctx, owner, { operation: 'files', path: 'src', limit: 2 }, 'files-issues')
      expect(files.isError).toBe(false)
      expect(seen.find(entry => entry.operation === 'files')).toMatchObject({
        operation: 'files', projectRoot: normalizeRootPath(root), path: 'src', limit: 2,
      })
      expect(files.isError ? undefined : files.value).toMatchObject({
        operation: 'files', project_path: normalizeRootPath(root), total: 1, truncated: false,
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
        source: CodegraphNodeId(source), target: CodegraphNodeId(target), kind: 'calls', line: 1,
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
      const result = await call(ctx, await agent(ctx, root), { operation: 'impact', symbol: 'main' })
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
    it('parses zero-context hunks into new-side spans and reports unmappable blocks', () => {
      const diff = [
        'diff --git a/src/a.ts b/src/a.ts',
        'index 111..222 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -10,2 +10,3 @@ function a()',
        '@@ -20 +21 @@',
        '@@ -30,0 +31 @@',
        'diff --git a/src/new.ts b/src/new.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/new.ts',
        '@@ -0,0 +1,2 @@',
        'diff --git a/src/gone.ts b/src/gone.ts',
        'deleted file mode 100644',
        '--- a/src/gone.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        'diff --git a/img.png b/img.png',
        'Binary files a/img.png and b/img.png differ',
        'diff --git a/old.ts b/new.ts',
        'similarity index 90%',
        'rename from old.ts',
        'rename to new.ts',
        'diff --git a/mode.ts b/mode.ts',
        'old mode 100644',
        'new mode 100755',
        'diff --git a/bad.ts b/bad.ts',
        '--- a/bad.ts',
        '+++ b/bad.ts',
        '@@ broken header',
        'diff --git a/weird.ts b/weird.ts',
        '--- weird.ts',
        '+++ weird.ts',
        '@@ -1 +1 @@',
        'diff --git old.ts b/odd.ts',
        '--- old.ts',
        '+++ b/odd.ts',
        '@@ -1 +1 @@',
        'diff --git malformed-without-second-path',
        '...',
        '@@ -1 +1 @@',
        'diff --git a/dup.ts b/dup.ts',
        '--- a/dup.ts',
        '+++ b/dup.ts',
        '@@ -1 +1 @@',
        'diff --git a/dup.ts b/dup.ts',
        '--- a/dup.ts',
        '+++ b/dup.ts',
        '@@ -5,2 +5,2 @@',
        'diff --git a/del.ts b/del.ts',
        '--- a/del.ts',
        '+++ b/del.ts',
        '@@ -1,2 +0,0 @@',
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -40 +40 @@',
      ].join('\n')
      const parsed = parseUnifiedDiff(diff)
      expect(parsed.files).toEqual([
        { path: 'src/a.ts', spans: [{ start: 10, end: 12 }, { start: 21, end: 21 }, { start: 31, end: 31 }, { start: 40, end: 40 }] },
        { path: 'src/new.ts', spans: [{ start: 1, end: 2 }] },
        { path: 'weird.ts', spans: [{ start: 1, end: 1 }] },
        { path: 'odd.ts', spans: [{ start: 1, end: 1 }] },
        { path: 'dup.ts', spans: [{ start: 1, end: 1 }, { start: 5, end: 6 }] },
        { path: 'del.ts', spans: [{ start: 1, end: 1 }] },
      ])
      expect(parsed.hunks[0]).toEqual({ path: 'src/a.ts', oldStart: 10, oldLines: 2, newStart: 10, newLines: 3 })
      expect(parsed.hunks[1]).toEqual({ path: 'src/a.ts', oldStart: 20, oldLines: 1, newStart: 21, newLines: 1 })
      expect(parsed.hunks.find(hunk => hunk.path === 'src/new.ts')).toEqual({ path: 'src/new.ts', oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 })
      expect(parsed.hunks.find(hunk => hunk.path === 'del.ts')).toEqual({ path: 'del.ts', oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 })
      expect(parsed.skipped).toEqual([
        { path: 'src/gone.ts', reason: 'deleted' },
        { path: 'img.png', reason: 'binary' },
        { path: 'new.ts', reason: 'rename' },
        { path: 'mode.ts', reason: 'hunkless' },
        { path: 'bad.ts', reason: 'unparsed' },
      ])
      expect(parseUnifiedDiff('')).toEqual({ files: [], hunks: [], skipped: [] })
      expect(parseUnifiedDiff('leading text\n@@ -1 +1 @@\n')).toEqual({ files: [], hunks: [], skipped: [] })
    })

    it('reads a review diff through git and refuses clipped, failed or cancelled output', async () => {
      const root = '/workspace'
      const diff = [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -3 +3 @@',
      ].join('\n')
      const { port, specs } = gitPort([{ text: diff }, { text: 'notes.txt\0new.ts\0' }])
      const review = await readGitReview(port, root)
      expect(review).toEqual({
        files: [{ path: 'src/a.ts', spans: [{ start: 3, end: 3 }] }],
        hunks: [{ path: 'src/a.ts', oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 }],
        skipped: [],
        untracked: ['notes.txt', 'new.ts'],
      })
      expect(specs.map(spec => spec.argv)).toEqual([
        ['git', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--unified=0', '--no-renames', '--relative', 'HEAD', '--'],
        ['git', 'ls-files', '--others', '--exclude-standard', '-z'],
      ])
      expect(await readGitReview(null, root)).toBeUndefined()
      expect(await readGitReview({}, root)).toBeUndefined()
      const aborted = new AbortController()
      aborted.abort()
      const { port: preAborted, specs: noSpecs } = gitPort([])
      expect(await readGitReview(preAborted, root, aborted.signal)).toBeUndefined()
      expect(noSpecs).toHaveLength(0)
      expect(await readGitReview(gitPort([{ text: diff, exitCode: 1 }]).port, root)).toBeUndefined()
      expect(await readGitReview(gitPort([{ text: diff }, { text: 'x\0', lossy: true }]).port, root)).toBeUndefined()
      expect(await readGitReview(gitPort([{ text: diff, lossy: true }]).port, root)).toBeUndefined()
      expect(await readGitReview(gitPort([{ noStdout: true }]).port, root)).toBeUndefined()
    })

    function graphRisk(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        testMetadata: true, directProduction: 1, transitiveProduction: 2,
        indexedTests: 2, directTests: 1, transitiveTests: 1,
        directCallersWithoutIndexedTest: 1, directCallersChecked: 1, walkExhausted: false,
        unresolvedLikelyInternal: 3, changedSymbols: 2, changedExported: 1,
        changedProductionSymbols: 2, symbolsWithoutIndexedTest: 1, ...overrides,
      }
    }

    it('runs a hunk-matched review with a shared source budget, explicit omissions and risk', async () => {
      const root = await workspace({
        'src/a.ts': 'line1\nline2\nline3\n',
        'src/new.ts': 'export const n = 1\n',
        'src/b.ts': 'b\n',
        'src/caller.ts': 'prodCaller()\n',
        'tests/a.spec.ts': 'testCaller()\n',
      })
      const edited = graphNode({
        id: CodegraphNodeId('fn:edited'), name: 'edited', qualifiedName: 'edited', filePath: 'src/a.ts',
      })
      const prodCaller = graphNode({
        id: CodegraphNodeId('fn:prodCaller'), name: 'prodCaller', qualifiedName: 'prodCaller', filePath: 'src/caller.ts',
      })
      const testCaller = graphNode({
        id: CodegraphNodeId('fn:testCaller'), name: 'testCaller', qualifiedName: 'testCaller',
        filePath: 'tests/a.spec.ts', isTest: true,
      })
      const edgeTo = (target: string) => ({
        source: CodegraphNodeId('fn:edited'), target: CodegraphNodeId(target), kind: 'calls', line: 1,
      })
      const reviewAnswer = {
        kind: 'review',
        files: [
          { path: 'src/a.ts', indexed: true, symbols: [edited], spans: [{ start: 1, end: 1 }] },
          { path: 'src/new.ts', indexed: false, symbols: [], spans: [{ start: 1, end: 1 }] },
        ],
        entries: [{
          node: prodCaller, distance: 1, via: 'calls', edge: edgeTo('fn:prodCaller'),
          site: { file: 'src/caller.ts', line: 1, column: 0 },
          path: [{ node: edited }, { node: prodCaller, edge: edgeTo('fn:prodCaller') }],
        }],
        total: 1, truncated: false,
        tests: [{
          node: testCaller, distance: 1, via: 'calls', edge: edgeTo('fn:testCaller'),
          site: { file: 'tests/a.spec.ts', line: 1, column: 0 },
          path: [{ node: edited }, { node: testCaller, edge: edgeTo('fn:testCaller') }],
        }],
        testsTotal: 1, testsTruncated: false, productionCount: 1, testCount: 1,
        risk: graphRisk(),
      }
      const diff = [
        'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-old', '+line1',
        'diff --git a/src/missing.ts b/src/missing.ts', '--- a/src/missing.ts', '+++ b/src/missing.ts', '@@ -1 +1 @@', '-a', '+b',
        'diff --git a/src/deleted.ts b/src/deleted.ts', '--- a/src/deleted.ts', '+++ b/src/deleted.ts', '@@ -1 +0,0 @@', '-gone',
        'diff --git a/src/new.ts b/src/new.ts', '--- /dev/null', '+++ b/src/new.ts', '@@ -0,0 +1 @@', '+export const n = 1',
        'diff --git a/src/b.ts b/src/b.ts', '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1 +1 @@', '-old', '+b',
        'diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ',
      ].join('\n') + '\n'
      const git = gitPort([{ text: diff }, { text: 'notes.txt\0' }])
      // The review call-site reserve is half of this total (11 characters), leaving 11 for hunk
      // source. The hunk loop spends 11 (5 + 1 + 5), then the same call sites share the reserve.
      const ctx = await mount(root, { updateCheck: false, maxTotalSourceChars: 22 }, {
        subprocess: git.port, answers: { review: reviewAnswer },
      })
      const result = await call(ctx, await agent(ctx, root), { operation: 'review', depth: 2, limit: 10 })
      expect(result.isError, JSON.stringify(result)).toBe(false)
      const value = result.isError ? undefined : result.value as Record<string, any>
      expect(value).toMatchObject({
        operation: 'review', project_path: normalizeRootPath(root), mode: 'hunks', source: 'git',
        hunks_total: 5, hunks_truncated: false, symbols_total: 1, symbols_truncated: false,
        production_count: 1, test_count: 1, total: 1, truncated: false,
        skipped: [{ path: 'img.png', reason: 'binary' }], skipped_total: 1, skipped_truncated: false,
        untracked: ['notes.txt'], untracked_total: 1, untracked_truncated: false,
      })
      expect(value?.hunks).toMatchObject([
        { path: 'src/a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, code: 'line1', code_start_line: 1 },
        { path: 'src/b.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, code: 'b', code_start_line: 1 },
        { path: 'src/deleted.ts', source_omitted: 'deletion_only' },
        { path: 'src/missing.ts', source_omitted: 'unreadable' },
        { path: 'src/new.ts', code_start_line: 1, code_truncated: true },
      ])
      expect(value?.hunks[4].code).toBe('expor')
      expect(value?.hunks[4]).not.toHaveProperty('source_omitted')
      expect(value?.files[1]).toMatchObject({ path: 'src/new.ts', indexed: false, symbols: [], symbols_total: 0, symbols_truncated: false })
      expect(value?.affected[0]).toMatchObject({ name: 'prodCaller', distance: 1, site_code: 'prodCaller(', site_code_truncated: true })
      expect(value?.tests[0]).toMatchObject({ name: 'testCaller', is_test: true, distance: 1, site_code_omitted: 'output_budget' })
      expect(value?.tests[0].site_code).toBeUndefined()
      expect(value?.risk).toMatchObject({
        test_metadata: true, changed_symbols: 2, changed_exported: 1, changed_production_symbols: 2,
        symbols_without_indexed_test: 1, indexed_tests: 2, direct_callers_without_indexed_test: 1,
        unresolved_likely_internal: 3,
      })
      const reviewRequest = seen.find(request => request.operation === 'review')
      expect(reviewRequest).toMatchObject({ operation: 'review', projectRoot: normalizeRootPath(root), depth: 2, limit: 10 })
      expect((reviewRequest as { workspaceFiles?: unknown }).workspaceFiles).toEqual([
        { rootId: rootId(normalizeRootPath(root)), path: 'src/a.ts', spans: [{ start: 1, end: 1 }] },
        { rootId: rootId(normalizeRootPath(root)), path: 'src/missing.ts', spans: [{ start: 1, end: 1 }] },
        { rootId: rootId(normalizeRootPath(root)), path: 'src/deleted.ts', spans: [{ start: 1, end: 1 }] },
        { rootId: rootId(normalizeRootPath(root)), path: 'src/new.ts', spans: [{ start: 1, end: 1 }] },
        { rootId: rootId(normalizeRootPath(root)), path: 'src/b.ts', spans: [{ start: 1, end: 1 }] },
      ])
      const text = resultText(result)
      expect(text).toContain(`Review for ${normalizeRootPath(root)} (hunk-matched; zero-context new-side line spans):`)
      expect(text).toContain('Hunks (5):')
      expect(text).toContain('src/a.ts  old 1+1 -> new 1+1')
      expect(text).toContain('    (hunk source unavailable: the file could not be read)')
      expect(text).toContain('    (deletion-only hunk; anchored at new-side deletion point line 1; matching may hit an adjacent declaration)')
      expect(text).toContain('    (hunk source truncated; narrow the review or raise max_source_chars)')
      expect(text).toContain('Intersecting declarations: 1 across 2 files.')
      expect(text).toContain('Direct production callers (1):')
      expect(text).toContain('Reachable indexed tests (1):')
      expect(text).toContain('call site src/caller.ts:1:0: prodCaller( …')
      expect(text).toContain('call site tests/a.spec.ts:1:0: (source omitted by the output budget; pass full: true for call-site source)')
      expect(text).not.toContain('prodCaller()')
      expect(text).not.toContain('testCaller()')
      expect(text).toContain('no indexed test reaches 1 of 1 checked direct production dependents (1 total; at most 20 checked)')
      expect(text).toContain('Graph-only risk:')
      expect(text).toContain('Hunk matching uses indexed line ranges:')
      expect(text).toContain('Skipped tracked changes:')
      expect(text).toContain('Untracked files — no diff hunks, so not matched here:')
    })

    it('reserves call-site source under a shared budget so many hunks cannot starve affected snippets', async () => {
      const hunkCount = 25
      const files = Object.fromEntries(Array.from({ length: hunkCount }, (_, index) => [`src/h${index}.ts`, 'abcd\n']))
      files['src/callers.ts'] = Array.from({ length: 10 }, (_, index) => `c${index}()`).join('\n') + '\n'
      const root = await workspace(files)
      const edited = graphNode({
        id: CodegraphNodeId('fn:edited'), name: 'edited', qualifiedName: 'edited', filePath: 'src/h0.ts',
      })
      const edgeTo = (target: string, line = 1) => ({
        source: CodegraphNodeId('fn:edited'), target: CodegraphNodeId(target), kind: 'calls', line,
      })
      const entries = Array.from({ length: 10 }, (_, index) => {
        const name = `c${index}`
        const caller = graphNode({
          id: CodegraphNodeId(`fn:${name}`), name, qualifiedName: name, filePath: 'src/callers.ts',
        })
        return {
          node: caller, distance: 1, via: 'calls', edge: edgeTo(`fn:${name}`, index + 1),
          site: { file: 'src/callers.ts', line: index + 1, column: 0 },
          path: [{ node: edited }, { node: caller, edge: edgeTo(`fn:${name}`, index + 1) }],
        }
      })
      const reviewAnswer = {
        kind: 'review', files: [], entries, total: entries.length, truncated: false,
        tests: [], testsTotal: 0, testsTruncated: false, productionCount: entries.length, testCount: 0,
        risk: graphRisk({
          directProduction: entries.length, transitiveProduction: entries.length,
          indexedTests: 0, directTests: 0, transitiveTests: 0,
          directCallersWithoutIndexedTest: entries.length, directCallersChecked: entries.length,
          changedSymbols: 1, changedExported: 1, changedProductionSymbols: 1, symbolsWithoutIndexedTest: 1,
        }),
      }
      const diff = Array.from({ length: hunkCount }, (_, index) => [
        `diff --git a/src/h${index}.ts b/src/h${index}.ts`,
        `--- a/src/h${index}.ts`, `+++ b/src/h${index}.ts`,
        '@@ -1 +1 @@', '-old', '+abcd',
      ].join('\n')).join('\n') + '\n'
      // Total 120, maxSourceChars 20: reserve 20 for call sites, leave 100 for hunks.
      // 25 hunks x 4 characters spend that hunk allowance exactly; the returned reserve then
      // still shows five call-site snippets instead of starving every caller.
      const git = gitPort([{ text: diff }, { text: '' }])
      const ctx = await mount(root, { updateCheck: false, maxTotalSourceChars: 120, maxSourceChars: 20 }, {
        subprocess: git.port, answers: { review: reviewAnswer },
      })
      const result = await call(ctx, await agent(ctx, root), { operation: 'review', full: true, limit: 30 })
      expect(result.isError, JSON.stringify(result)).toBe(false)
      const value = result.value as Record<string, any>
      expect(value.hunks).toHaveLength(hunkCount)
      expect(value.hunks.every((hunk: any) => hunk.code === 'abcd')).toBe(true)
      expect(value.hunks_total).toBe(hunkCount)
      expect(value.hunks_truncated).toBe(false)
      expect(value.affected).toHaveLength(10)
      expect(value.production_count).toBe(10)
      expect(value.test_count).toBe(0)
      expect(value.total).toBe(10)
      expect(value.affected.slice(0, 5).map((entry: any) => entry.site_code)).toEqual(['c0()', 'c1()', 'c2()', 'c3()', 'c4()'])
      expect(value.affected[5]).toMatchObject({ site_code_omitted: 'output_budget' })
      expect(value.affected[5].site_code).toBeUndefined()
      expect(value.affected[5].site).toMatchObject({ path: 'src/callers.ts', line: 6 })
      expect(value).not.toHaveProperty('truncated_by')
      const text = resultText(result)
      expect(text).toContain('call site src/callers.ts:1:0: c0()')
      expect(text).toContain('call site src/callers.ts:5:0: c4()')
      expect(text).toContain('call site src/callers.ts:6:0: (source omitted by the output budget; pass full: true for call-site source)')
      expect(value.affected.slice(0, 5).reduce((total: number, entry: any) => total + entry.site_code.length, 0)).toBe(20)

      // full: true skips the review brief but not the generic output budget: with normal caps 50/100
      // its finite full-detail allowance is 200/400, so the oversized full review is still trimmed.
      const tightGit = gitPort([{ text: diff }, { text: '' }])
      const tight = await mount(root, {
        updateCheck: false, maxTotalSourceChars: 120, maxSourceChars: 20,
        outputBudgetRenderChars: 50, outputBudgetJsonChars: 100,
      }, { subprocess: tightGit.port, answers: { review: reviewAnswer } })
      const tightResult = await call(tight, await agent(tight, root), { operation: 'review', full: true, limit: 30 })
      expect(tightResult.isError, JSON.stringify(tightResult)).toBe(false)
      const tightValue = tightResult.value as Record<string, any>
      expect(tightValue).toMatchObject({
        operation: 'review', truncated_by: 'budget', budget_exceeded: true,
        hunks_total: hunkCount, production_count: 10, test_count: 0, total: 10,
      })
      expect(tightValue.budget_reason).toBe('both')
      expect(tightValue.budget_omitted.length).toBeGreaterThan(0)
      expect(tightValue.budget_omitted).toContain('hunk source')
      expect(tightValue.hunks.length).toBeLessThan(hunkCount)
      expect(tightValue.affected.length).toBeLessThan(10)
      const tightText = resultText(tightResult)
      expect(tightText).toContain('Output budget (both):')
      expect(tightText).toContain('Budget exceeded:')
    })

    it('caps review hunks and intersecting declarations while keeping totals and full opt-in', async () => {
      const root = await workspace({ 'src/a.ts': 'a1\na2\na3\na4\na5\na6\na7\na8\na9\na10\na11\na12\n' })
      const symbols = Array.from({ length: 12 }, (_, index) => graphNode({
        id: CodegraphNodeId(`fn:s${index}`), name: `s${index}`, qualifiedName: `s${index}`, filePath: 'src/a.ts',
      }))
      const reviewAnswer = {
        kind: 'review',
        files: [{ path: 'src/a.ts', indexed: true, symbols, spans: [{ start: 1, end: 3 }] }],
        entries: [], total: 0, truncated: false, tests: [], testsTotal: 0, testsTruncated: false,
        productionCount: 0, testCount: 0, risk: graphRisk({
          directProduction: 0, transitiveProduction: 0, indexedTests: 0, directTests: 0, transitiveTests: 0,
          directCallersWithoutIndexedTest: 0, directCallersChecked: 0, changedSymbols: 12, changedExported: 12,
          changedProductionSymbols: 12, symbolsWithoutIndexedTest: 12, unresolvedLikelyInternal: 0,
        }),
      }
      const diff = [
        'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,3 +1,3 @@', '--- a', '+++ b',
        '@@ -8,2 +8,2 @@', '--- c', '+++ d',
      ].join('\n') + '\n'
      const git = gitPort([
        { text: diff }, { text: '' },
        { text: diff }, { text: '' },
        { text: diff }, { text: '' },
      ])
      const ctx = await mount(root, { updateCheck: false }, { subprocess: git.port, answers: { review: reviewAnswer } })
      const owner = await agent(ctx, root)
      const first = await call(ctx, owner, { operation: 'review', limit: 1 }, 'review-default')
      const firstValue = valueOf(first)
      expect(firstValue).toMatchObject({ hunks_total: 2, hunks_truncated: true, symbols_total: 12, symbols_truncated: true })
      expect((firstValue.hunks as unknown[])).toHaveLength(1)
      expect((firstValue.files as { symbols: unknown[] }[])[0]!.symbols).toHaveLength(10)
      const firstText = resultText(first)
      expect(firstText).toContain('Hunks (1 of 2 shown):')
      expect(firstText).toContain('1 more hunks not shown; raise limit. Callers, reachable tests and risk cover all parsed hunks.')
      expect(firstText).toContain('Intersecting declarations: 12 across 1 file (per-file lists capped; pass include_symbols: "full" to expand).')
      expect(firstText).toContain('(showing 10 of 12 intersecting declarations; pass include_symbols: "full" to list all)')
      expect(firstText).toContain('No direct production caller in the index reaches these matched declarations within the searched depth.')
      expect(firstText).toContain('No indexed test reaches these matched declarations within the searched depth.')
      expect(firstText).not.toContain('no indexed test reaches 0 of')

      const second = await call(ctx, owner, { operation: 'review', limit: 1, include_symbols: 'full' }, 'review-full')
      const secondValue = valueOf(second)
      expect(secondValue).toMatchObject({ symbols_total: 12, symbols_truncated: false })
      expect((secondValue.files as { symbols: unknown[] }[])[0]!.symbols).toHaveLength(12)
      expect(resultText(second)).not.toContain('pass include_symbols: "full" to list all')

      const third = await call(ctx, owner, { operation: 'review', limit: 1, include_symbols: false }, 'review-omitted')
      const thirdValue = valueOf(third)
      expect(thirdValue).toMatchObject({ symbols_total: 12, symbols_truncated: true })
      expect((thirdValue.files as { symbols: unknown[] }[])[0]!.symbols).toEqual([])
      expect(resultText(third)).toContain('(12 intersecting declarations omitted; pass include_symbols: "full" to list them)')
      expect(seen.filter(request => request.operation === 'review')).toHaveLength(3)
    })

    it('falls back to whole-file changed semantics with an explicit reason and known lists', async () => {
      const emptyRoot = await workspace()
      const emptyChanged = {
        kind: 'changed', source: 'git', files: [], entries: [], total: 0, truncated: false,
        ambiguous: false, candidates: [], productionCount: 0, testCount: 0,
      }
      const emptyGit = gitPort([{ text: '' }, { text: '' }])
      const emptyCtx = await mount(emptyRoot, { updateCheck: false }, {
        subprocess: emptyGit.port, answers: { changed: emptyChanged },
      })
      const emptyResult = await call(emptyCtx, await agent(emptyCtx, emptyRoot), { operation: 'review' })
      expect(emptyResult.isError).toBe(false)
      const emptyValue = valueOf(emptyResult)
      expect(emptyValue).toMatchObject({
        mode: 'changed', fallback_reason: 'empty_diff', source: 'git', files: [], hunks: [],
        hunks_total: 0, hunks_truncated: false, tests: null, tests_total: null, tests_truncated: null,
        skipped: [], skipped_total: 0, skipped_truncated: false,
        untracked: [], untracked_total: 0, untracked_truncated: false,
      })
      expect(emptyValue).not.toHaveProperty('risk')
      expect(emptyGit.specs).toHaveLength(2)
      expect(seen.find(request => request.operation === 'changed')).toMatchObject({
        operation: 'changed', projectRoot: normalizeRootPath(emptyRoot), workspaceFiles: [], source: 'git',
      })
      const emptyText = resultText(emptyResult)
      expect(emptyText).toContain('Review fallback (empty_diff): precise hunk matching was unavailable, so this uses whole-file changed semantics and is NOT hunk-matched.')
      expect(emptyText).toContain('Changed files from git diff:')
      expect(emptyText).toContain('No changed files were reported by git diff or the graph store.')
      expect(emptyText).toContain('No indexed declarations depend on these changed files within the searched depth.')
      expect(emptyText).toContain('Indexed test reach: not computed in changed fallback; use tests or impact on a matched symbol.')
      expect(emptyText).toContain('Untracked files: none reported.')
      expect(emptyText).not.toContain('Skipped tracked changes')

      const listRoot = await workspace()
      const skippedPaths = Array.from({ length: 11 }, (_, index) => `img${index}.png`)
      const untrackedPaths = Array.from({ length: 11 }, (_, index) => `notes${index}.txt`)
      const listDiff = skippedPaths.map(path => [
        `diff --git a/${path} b/${path}`, `Binary files a/${path} and b/${path} differ`,
      ].join('\n')).join('\n') + '\n'
      const listChanged = {
        kind: 'changed', source: 'git',
        files: [{ path: 'img0.png', indexed: false, symbols: [] }],
        entries: [], total: 0, truncated: false, ambiguous: false, candidates: [], productionCount: 0, testCount: 0,
      }
      const listGit = gitPort([{ text: listDiff }, { text: untrackedPaths.map(path => path + '\0').join('') }])
      const listCtx = await mount(listRoot, { updateCheck: false }, {
        subprocess: listGit.port, answers: { changed: listChanged },
      })
      const listResult = await call(listCtx, await agent(listCtx, listRoot), { operation: 'review' })
      const listValue = valueOf(listResult)
      expect(listValue).toMatchObject({
        mode: 'changed', fallback_reason: 'no_hunks', source: 'git',
        skipped_total: 11, skipped_truncated: true, untracked_total: 11, untracked_truncated: true,
        production_count: 0, test_count: 0,
      })
      expect(listValue.skipped).toHaveLength(10)
      expect(listValue.untracked).toHaveLength(10)
      expect((listValue.files as { spans: unknown[] }[])[0]!.spans).toEqual([])
      const listRequest = seen.filter(request => request.operation === 'changed').at(-1)
      expect(listRequest).toMatchObject({
        operation: 'changed', projectRoot: normalizeRootPath(listRoot), source: 'git',
        workspaceFiles: [...skippedPaths, ...untrackedPaths]
          .sort((a, b) => a.localeCompare(b, 'en'))
          .map(path => ({ rootId: rootId(normalizeRootPath(listRoot)), path })),
      })
      const listText = resultText(listResult)
      expect(listText).toContain('Review fallback (no_hunks):')
      expect(listText).toContain('  img0.png (not indexed)')
      expect(listText).toContain('    (no indexed declarations)')
      expect(listText).toContain('Skipped tracked changes (showing first 10):')
      expect(listText).toContain('  (more skipped paths not shown; review only maps files with usable text hunks)')
      expect(listText).toContain('Untracked files (showing first 10) — no diff hunks, so not matched here:')
      expect(listText).toContain('  (more untracked paths not shown; use changed or explore for whole files)')

      const failRoot = await workspace()
      const failChanged = {
        kind: 'changed', source: 'staleness', files: [], entries: [], total: 0, truncated: false,
        ambiguous: false, candidates: [], productionCount: 0, testCount: 0, risk: graphRisk({
          testMetadata: false, directProduction: null, transitiveProduction: null, indexedTests: null,
          directTests: null, transitiveTests: null, directCallersWithoutIndexedTest: null,
          directCallersChecked: 0, changedSymbols: 0, changedExported: 0, changedProductionSymbols: null,
          symbolsWithoutIndexedTest: null, unresolvedLikelyInternal: null,
        }),
      }
      const failGit = gitPort([{ exitCode: 1 }, { exitCode: 1 }])
      const failCtx = await mount(failRoot, { updateCheck: false }, {
        subprocess: failGit.port, answers: { changed: failChanged },
      })
      const failResult = await call(failCtx, await agent(failCtx, failRoot), { operation: 'review' })
      const failValue = valueOf(failResult)
      expect(failValue).toMatchObject({
        mode: 'changed', fallback_reason: 'git_unavailable', source: 'staleness',
        skipped: [], skipped_total: null, skipped_truncated: false,
        untracked: [], untracked_total: null, untracked_truncated: false,
      })
      expect(failValue.risk).toMatchObject({ test_metadata: false, unresolved_likely_internal: null })
      expect(failGit.specs).toHaveLength(1)
      const failRequest = seen.filter(request => request.operation === 'changed').at(-1)
      expect(failRequest).toMatchObject({ operation: 'changed', projectRoot: normalizeRootPath(failRoot) })
      expect(failRequest).not.toHaveProperty('files')
      expect(failRequest).not.toHaveProperty('source')
      const failText = resultText(failResult)
      expect(failText).toContain('Review fallback (git_unavailable):')
      expect(failText).toContain('Changed files from files changed since indexing (git diff unavailable):')
      expect(failText).toContain('Untracked files: unknown (git could not be queried).')
      expect(failText).toContain('test metadata is absent from this graph')
      expect(failText).not.toContain('Skipped tracked changes')
    })

    it('filters review hunks, skipped and untracked paths to the supplied scope', async () => {
      const root = await workspace({ 'src/a.ts': 'a\n', 'tests/a.spec.ts': 't\n' })
      const edited = graphNode({
        id: CodegraphNodeId('fn:edited'), name: 'edited', qualifiedName: 'edited', filePath: 'src/a.ts',
      })
      const reviewAnswer = {
        kind: 'review',
        files: [{ path: 'src/a.ts', indexed: true, symbols: [edited], spans: [{ start: 1, end: 1 }] }],
        entries: [], total: 0, truncated: false, tests: [], testsTotal: 0, testsTruncated: false,
        productionCount: 0, testCount: 0, risk: graphRisk({
          directProduction: 0, transitiveProduction: 0, indexedTests: 0, directTests: 0, transitiveTests: 0,
          directCallersWithoutIndexedTest: 0, directCallersChecked: 0, changedSymbols: 1, changedExported: 1,
          changedProductionSymbols: 1, symbolsWithoutIndexedTest: 1, unresolvedLikelyInternal: 0,
        }),
      }
      const diff = [
        'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-a', '+a',
        'diff --git a/tests/a.spec.ts b/tests/a.spec.ts', '--- a/tests/a.spec.ts', '+++ b/tests/a.spec.ts', '@@ -1 +1 @@', '-t', '+t',
        'diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ',
      ].join('\n') + '\n'
      const git = gitPort([
        { text: diff }, { text: 'src/a.ts\0tests/a.spec.ts\0notes.txt\0' },
        { text: diff }, { text: 'src/a.ts\0tests/a.spec.ts\0notes.txt\0' },
        { text: diff }, { text: 'src/a.ts\0tests/a.spec.ts\0notes.txt\0' },
      ])
      const ctx = await mount(root, { updateCheck: false }, { subprocess: git.port, answers: { review: reviewAnswer } })
      const owner = await agent(ctx, root)
      const prefix = await call(ctx, owner, { operation: 'review', path: './src/' }, 'review-prefix')
      const prefixValue = valueOf(prefix)
      expect(prefixValue).toMatchObject({
        hunks_total: 1, skipped_total: 0, skipped_truncated: false,
        untracked: ['src/a.ts'], untracked_total: 1, untracked_truncated: false,
      })
      expect((prefixValue.hunks as { path: string }[]).map(hunk => hunk.path)).toEqual(['src/a.ts'])
      expect(seen.filter(request => request.operation === 'review').at(-1)).toMatchObject({
        operation: 'review', projectRoot: normalizeRootPath(root), path: './src/',
        workspaceFiles: [{ rootId: rootId(normalizeRootPath(root)), path: 'src/a.ts', spans: [{ start: 1, end: 1 }] }],
      })
      const prefixText = resultText(prefix)
      expect(prefixText).toContain('  src/a.ts  old 1+1 -> new 1+1')
      expect(prefixText).not.toContain('tests/a.spec.ts  old')
      expect(prefixText).not.toContain('img.png')
      expect(prefixText).not.toContain('notes.txt')

      const all = await call(ctx, owner, { operation: 'review', path: './' }, 'review-all')
      const allValue = valueOf(all)
      expect(allValue).toMatchObject({ hunks_total: 2, skipped_total: 1, untracked_total: 3 })
      expect(seen.filter(request => request.operation === 'review').at(-1)).toMatchObject({
        workspaceFiles: [
          { rootId: rootId(normalizeRootPath(root)), path: 'src/a.ts', spans: [{ start: 1, end: 1 }] },
          { rootId: rootId(normalizeRootPath(root)), path: 'tests/a.spec.ts', spans: [{ start: 1, end: 1 }] },
        ],
      })

      const exact = await call(ctx, owner, { operation: 'review', path: 'src/a.ts' }, 'review-exact')
      const exactValue = valueOf(exact)
      expect(exactValue).toMatchObject({ hunks_total: 1, skipped_total: 0, untracked: ['src/a.ts'], untracked_total: 1 })
      expect(seen.filter(request => request.operation === 'review').at(-1)).toMatchObject({
        path: 'src/a.ts', workspaceFiles: [{ rootId: rootId(normalizeRootPath(root)), path: 'src/a.ts', spans: [{ start: 1, end: 1 }] }],
      })
    })

    it('falls back with scoped files, callers and opted-in symbol lists', async () => {
      const root = await workspace({
        'src/caller.ts': 'prodCaller()\n',
        'tests/a.spec.ts': 'testCaller()\n',
        'src/a.ts': 'export function a() {}\n',
        'src/test.spec.ts': 'export function testEdited() {}\n',
        'other/x.ts': 'ignored\n',
      })
      const editedNodes = Array.from({ length: 12 }, (_, index) => graphNode({
        id: CodegraphNodeId(`fn:edited${index}`), name: `edited${index}`, qualifiedName: `edited${index}`,
        filePath: 'src/a.ts', startLine: index + 1, endLine: index + 1,
      }))
      const testEdited = graphNode({
        id: CodegraphNodeId('fn:testEdited'), name: 'testEdited', qualifiedName: 'testEdited',
        filePath: 'src/test.spec.ts', isTest: true,
      })
      const prodCaller = graphNode({
        id: CodegraphNodeId('fn:prodCaller'), name: 'prodCaller', qualifiedName: 'prodCaller', filePath: 'src/caller.ts',
      })
      const testCaller = graphNode({
        id: CodegraphNodeId('fn:testCaller'), name: 'testCaller', qualifiedName: 'testCaller',
        filePath: 'tests/a.spec.ts', isTest: true,
      })
      const changedAnswer = {
        kind: 'changed', source: 'git',
        files: [
          { path: 'src/a.ts', indexed: true, symbols: editedNodes },
          { path: 'src/test.spec.ts', indexed: true, isTest: true, symbols: [testEdited] },
          { path: 'other/x.ts', indexed: true, symbols: [graphNode({ name: 'ignored', filePath: 'other/x.ts' })] },
        ],
        entries: [
          { node: prodCaller, distance: 1, via: 'calls', site: { file: 'src/caller.ts', line: 1, column: 2 } },
          { node: testCaller, distance: 1, via: 'calls', site: { file: 'tests/a.spec.ts', line: 1, column: 0 } },
        ],
        total: 2, truncated: false, ambiguous: false, candidates: [],
        // productionCount/testCount are omitted on purpose: the tool derives them from affected.
      }
      const diff = [
        'diff --git a/src/img.png b/src/img.png',
        'Binary files a/src/img.png and b/src/img.png differ',
      ].join('\n') + '\n'
      const git = gitPort([
        { text: diff }, { text: '' },
      ])
      const ctx = await mount(root, { updateCheck: false }, { subprocess: git.port, answers: { changed: changedAnswer } })
      const owner = await agent(ctx, root)
      const full = await call(ctx, owner, { operation: 'review', path: 'src', include_symbols: 'full' }, 'review-fallback-full')
      const fullValue = valueOf(full)
      expect(fullValue).toMatchObject({
        mode: 'changed', fallback_reason: 'no_hunks', source: 'git', tests: null, tests_total: null,
        symbols_total: 13, symbols_truncated: false, production_count: 1, test_count: 1, total: 2, truncated: false,
        skipped: [{ path: 'src/img.png', reason: 'binary' }], skipped_total: 1, skipped_truncated: false,
        files: [
          { path: 'src/a.ts', symbols_total: 12, symbols_truncated: false },
          { path: 'src/test.spec.ts', is_test: true, symbols_total: 1, symbols_truncated: false },
        ],
        affected: [
          { name: 'prodCaller', site_code: 'prodCaller()' },
          { name: 'testCaller', is_test: true, site_code: 'testCaller()' },
        ],
      })
      expect((fullValue.files as { symbols: unknown[] }[])[0]?.symbols).toHaveLength(12)
      expect(seen.filter(request => request.operation === 'changed').at(-1)).toMatchObject({
        operation: 'changed', projectRoot: normalizeRootPath(root), path: 'src', workspaceFiles: [{ rootId: rootId(normalizeRootPath(root)), path: 'src/img.png' }], source: 'git',
      })
      const fullText = resultText(full)
      expect(fullText).toContain('Affected by these changes (2):')
      expect(fullText).toContain('src/test.spec.ts (test)')
      expect(fullText).not.toContain('other/x.ts')

      const none = await call(ctx, owner, { operation: 'review', path: 'src', include_symbols: false }, 'review-fallback-none')
      const noneValue = valueOf(none)
      expect(noneValue).toMatchObject({
        symbols_total: 13, symbols_truncated: true,
        files: [
          { path: 'src/a.ts', symbols: [], symbols_total: 12, symbols_truncated: true },
          { path: 'src/test.spec.ts', is_test: true, symbols: [], symbols_total: 1, symbols_truncated: true },
        ],
      })
      expect(resultText(none)).toContain('(12 indexed declarations omitted; pass include_symbols: "full" to list them)')
    })

    it('marks test files in hunk-matched review answers', async () => {
      const root = await workspace({ 'tests/a.spec.ts': 'test()\n' })
      const testEdited = graphNode({
        id: CodegraphNodeId('fn:testEdited'), name: 'testEdited', qualifiedName: 'testEdited',
        filePath: 'tests/a.spec.ts', isTest: true,
      })
      const diff = [
        'diff --git a/tests/a.spec.ts b/tests/a.spec.ts',
        '--- a/tests/a.spec.ts',
        '+++ b/tests/a.spec.ts',
        '@@ -1 +1 @@',
      ].join('\n') + '\n'
      const git = gitPort([{ text: diff }, { text: '' }])
      const reviewAnswer = {
        kind: 'review',
        files: [{ path: 'tests/a.spec.ts', indexed: true, isTest: true, symbols: [testEdited], spans: [{ start: 1, end: 1 }] }],
        entries: [], total: 0, truncated: false, tests: [], testsTotal: 0, testsTruncated: false,
        productionCount: 0, testCount: 0,
        risk: graphRisk({
          directProduction: 0, transitiveProduction: 0, indexedTests: 0, directTests: 0, transitiveTests: 0,
          directCallersWithoutIndexedTest: 0, directCallersChecked: 0, changedSymbols: 1, changedExported: 0,
          changedProductionSymbols: 0, symbolsWithoutIndexedTest: 0, unresolvedLikelyInternal: 0,
        }),
      }
      const ctx = await mount(root, { updateCheck: false }, { subprocess: git.port, answers: { review: reviewAnswer } })
      const result = await call(ctx, await agent(ctx, root), { operation: 'review' }, 'review-test-file')
      const value = valueOf(result)
      expect(value).toMatchObject({ mode: 'hunks', symbols_total: 1, files: [{ path: 'tests/a.spec.ts', is_test: true }] })
      expect(resultText(result)).toContain('tests/a.spec.ts (test)')
      expect(resultText(result)).toContain('Intersecting declarations: 1 across 1 file.')
    })

    it('reduces a large review to a bounded brief and expands it with full and include_symbols', async () => {
      const line1 = 'a'.repeat(300)
      const line3 = 'c'.repeat(300)
      const root = await workspace({ 'src/a.ts': `${line1}\nb\n${line3}\n`, 'src/caller.ts': 'prodCaller()\n', 'tests/a.spec.ts': 'testCaller()\n' })
      const diff = [
        'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
        '@@ -1 +1 @@', '-old', '+a', '@@ -3 +3 @@', '-old', '+c',
      ].join('\n') + '\n'
      const edited = graphNode({ id: CodegraphNodeId('fn:edited'), name: 'edited', qualifiedName: 'edited', filePath: 'src/a.ts' })
      const extraSymbols = Array.from({ length: 11 }, (_, index) => `edited${index + 2}`).map((name) => graphNode({
        id: CodegraphNodeId(`fn:${name}`), name, qualifiedName: name, filePath: 'src/a.ts', startLine: 2,
      }))
      const prodCallers = Array.from({ length: 8 }, (_, index) => graphNode({
        id: CodegraphNodeId(`fn:prodCaller${index}`), name: `prodCaller${index}`, qualifiedName: `prodCaller${index}`, filePath: 'src/caller.ts',
      }))
      const testCallers = Array.from({ length: 5 }, (_, index) => graphNode({
        id: CodegraphNodeId(`fn:testCaller${index}`), name: `testCaller${index}`, qualifiedName: `testCaller${index}`, filePath: 'tests/a.spec.ts', isTest: true,
      }))
      const edgeTo = (target: string) => ({ source: CodegraphNodeId('fn:edited'), target: CodegraphNodeId(target), kind: 'calls', line: 1 })
      const affectedEntry = (node: ReturnType<typeof graphNode>) => ({
        node, distance: 1, via: 'calls', edge: edgeTo(node.id),
        site: { file: node.filePath, line: 1, column: 0 },
        path: [{ node: edited }, { node, edge: edgeTo(node.id) }],
      })
      const reviewAnswer = {
        kind: 'review',
        files: [{ path: 'src/a.ts', indexed: true, symbols: [edited, ...extraSymbols], spans: [{ start: 1, end: 1 }, { start: 3, end: 3 }] }],
        entries: prodCallers.map(affectedEntry),
        total: 8, truncated: false,
        tests: testCallers.map(affectedEntry),
        testsTotal: 5, testsTruncated: false, productionCount: 8, testCount: 5,
        risk: graphRisk({ directProduction: 8, transitiveProduction: 1, indexedTests: 5, directTests: 2, transitiveTests: 3, directCallersWithoutIndexedTest: 1, directCallersChecked: 8, changedSymbols: 12, changedExported: 12, changedProductionSymbols: 12, symbolsWithoutIndexedTest: 1 }),
      }
      const ctxFull = await mount(root, { updateCheck: false }, { subprocess: gitPort([{ text: diff }, { text: '' }]).port, answers: { review: reviewAnswer } })
      const fullResult = await call(ctxFull, await agent(ctxFull, root), { operation: 'review' }, 'review-brief-full')
      const fullValue = valueOf(fullResult)
      expect(fullValue.brief).toBeUndefined()
      const fullRender = resultText(fullResult).length
      const fullJson = JSON.stringify(fullValue).length
      expect(fullRender).toBeGreaterThan(3000)
      expect(fullJson).toBeGreaterThan(6000)
      const renderBudget = 3000
      const jsonBudget = 6000
      const ctx = await mount(root, { updateCheck: false, reviewBriefRenderChars: renderBudget, reviewBriefJsonChars: jsonBudget }, { subprocess: gitPort([{ text: diff }, { text: '' }, { text: diff }, { text: '' }, { text: diff }, { text: '' }]).port, answers: { review: reviewAnswer } })
      const owner = await agent(ctx, root)
      const briefResult = await call(ctx, owner, { operation: 'review' }, 'review-brief-default')
      const brief = valueOf(briefResult)
      expect(brief.brief).toBe(true)
      expect(brief.brief_budget_exceeded).toBeUndefined()
      expect(resultText(briefResult).length).toBeLessThanOrEqual(renderBudget)
      expect(JSON.stringify(brief).length).toBeLessThanOrEqual(jsonBudget)
      expect((brief.files as unknown[]).length).toBe(1)
      expect((brief.files as any[])[0]).toMatchObject({ path: 'src/a.ts', symbols_total: 12, symbols_truncated: true, spans_total: 2 })
      expect((brief.files as any[])[0].symbols.length).toBeLessThanOrEqual(2)
      expect(resultText(briefResult)).toContain('Review brief:')
      const fullAgain = await call(ctx, owner, { operation: 'review', full: true }, 'review-brief-expanded')
      const expanded = valueOf(fullAgain)
      expect(expanded.brief).toBeUndefined()
      expect((expanded.files as any[])[0].symbols).toHaveLength(10)
      expect(expanded.affected).toHaveLength(8)
      expect(expanded.tests).toHaveLength(5)
      expect(resultText(fullAgain).length).toBeGreaterThan(renderBudget)
      const omittedResult = await call(ctx, owner, { operation: 'review', include_symbols: false }, 'review-brief-omitted')
      const omitted = valueOf(omittedResult)
      expect(omitted.brief).toBe(true)
      expect((omitted.files as any[])[0].symbols).toEqual([])
      expect((omitted.files as any[])[0].symbols_truncated).toBe(true)
      expect(omitted.symbols_truncated).toBe(true)
      expect(resultText(omittedResult)).toContain('12 intersecting declarations omitted from this brief')
      const wideCtx = await mount(root, { updateCheck: false, reviewBriefRenderChars: fullRender - 1, reviewBriefJsonChars: fullJson - 1 }, { subprocess: gitPort([{ text: diff }, { text: '' }]).port, answers: { review: reviewAnswer } })
      const wideResult = await call(wideCtx, await agent(wideCtx, root), { operation: 'review', include_symbols: 'full' }, 'review-brief-wide-symbols')
      const wide = valueOf(wideResult)
      expect(wide.brief).toBe(true)
      expect((wide.files as any[])[0].symbols).toHaveLength(12)
      expect((wide.files as any[])[0].symbols_truncated).toBe(false)
      expect(resultText(wideResult).length).toBeLessThanOrEqual(fullRender - 1)
      expect(JSON.stringify(wide).length).toBeLessThanOrEqual(fullJson - 1)
    })
  })

  describe('background indexing', () => {
    it('hands a large refresh to a background job and answers with its id', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      const owner = await agent(ctx, root)
      const result = await callIndex(ctx, owner, {})
      expect(result.isError).toBe(false)
      // A job means the call did not index anything itself.
      expect(indexed).toEqual([])
      expect(registry.started).toHaveLength(1)
      expect(registry.started[0]?.spec).toMatchObject({
        owner: owner.id,
        kind: 'codegraph-index',
        label: `codegraph index ${scopeOf(root).graphId}`,
      })
      const text = resultText(result)
      expect(text).toContain(`Indexing ${normalizeRootPath(root)} in the background as job job-1.`)
      expect(text).toContain('job_output job-1')
    })

    it('indexes synchronously below the auto threshold', async () => {
      const root = await sizedWorkspace(999)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      await callIndex(ctx, await agent(ctx, root), {})
      expect(registry.started).toHaveLength(0)
      expect(indexed).toEqual([normalizeRootPath(root)])
    })

    it('indexes synchronously when no earlier run has sized the workspace', async () => {
      const root = await workspace()
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      await callIndex(ctx, await agent(ctx, root), {})
      expect(registry.started).toHaveLength(0)
      expect(indexed).toEqual([normalizeRootPath(root)])
    })

    it('decides "auto" by the configured threshold', async () => {
      const root = await sizedWorkspace(4)
      const registry = fakeJobs()
      const ctx = await mount(root, { backgroundIndexThreshold: 4 }, { jobs: registry.jobs })
      await callIndex(ctx, await agent(ctx, root), {})
      expect(registry.started).toHaveLength(1)
    })

    it('always uses a job when backgroundIndex is true, however small the workspace', async () => {
      const root = await workspace()
      const registry = fakeJobs()
      const ctx = await mount(root, { backgroundIndex: true }, { jobs: registry.jobs })
      await callIndex(ctx, await agent(ctx, root), {})
      expect(registry.started).toHaveLength(1)
      expect(indexed).toEqual([])
    })

    it('never uses a job when backgroundIndex is false, however large the workspace', async () => {
      const root = await sizedWorkspace(5000)
      const registry = fakeJobs()
      const ctx = await mount(root, { backgroundIndex: false }, { jobs: registry.jobs })
      await callIndex(ctx, await agent(ctx, root), {})
      expect(registry.started).toHaveLength(0)
      expect(indexed).toEqual([normalizeRootPath(root)])
    })

    it('indexes synchronously when the composition has no jobs service', async () => {
      const root = await sizedWorkspace(5000)
      const ctx = await mount(root)
      await callIndex(ctx, await agent(ctx, root), {})
      expect(indexed).toEqual([normalizeRootPath(root)])
    })

    it('falls back to a synchronous run when the registry refuses the registration', async () => {
      const root = await sizedWorkspace(5000)
      const registry = fakeJobs({ refuse: true })
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      const result = await callIndex(ctx, await agent(ctx, root), {})
      expect(result.isError).toBe(false)
      expect(indexed).toEqual([normalizeRootPath(root)])
      expect(resultText(result)).toContain('files indexed')
    })

    it('runs the job to completion and reports what it wrote', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, { jobs: registry.jobs })
      await callIndex(ctx, await agent(ctx, root), {})
      const job = registry.started[0] as RecordedJob
      const { output, progress, hooks } = driveJob(job)
      const outcome = await hooks.done
      const label = `workspace ${scopeOf(root).graphId}`
      expect(progress).toEqual([`indexing ${label}`])
      expect(output).toEqual([`Indexed ${label}: 2 files, 5 symbols, 3 relationships.\n`])
      expect(outcome.status).toBe('completed')
      expect(outcome.result).toContain(`Indexed ${normalizeRootPath(root)}:`)
      expect(outcome.result).toContain('2 files indexed, 1 skipped, 3 generated files left out.')
    })

    it('reports a failed run through the job instead of throwing', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, {
        jobs: registry.jobs,
        index: () => Promise.reject(new Error('stub exploded')),
      })
      await callIndex(ctx, await agent(ctx, root), {})
      const { output, hooks } = driveJob(registry.started[0] as RecordedJob)
      const outcome = await hooks.done
      expect(output).toEqual([`codegraph index failed for workspace ${scopeOf(root).graphId}: stub exploded\n`])
      expect(outcome).toEqual({ status: 'failed', detail: 'stub exploded' })
    })

    it('reports a non-Error rejection as its string form', async () => {
      const root = await sizedWorkspace(1000)
      const registry = fakeJobs()
      const ctx = await mount(root, undefined, {
        jobs: registry.jobs,
        index: () => Promise.reject('plain string'),
      })
      await callIndex(ctx, await agent(ctx, root), {})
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
      await callIndex(ctx, await agent(ctx, root), {})
      const { output, hooks } = driveJob(registry.started[0] as RecordedJob)
      hooks.cancel('the model changed its mind')
      expect(await hooks.done).toEqual({ status: 'failed', detail: 'index aborted' })
      expect(seen?.aborted).toBe(true)
      expect(output).toEqual([`codegraph index failed for workspace ${scopeOf(root).graphId}: index aborted\n`])
    })
  })

  it('keeps the rebuild mark while a second indexing run for the same root is still running', async () => {
    const root = await workspace()
    const gates: { promise: Promise<CodegraphIndexReport>; resolve: (report: CodegraphIndexReport) => void }[] = []
    const ctx = await mount(root, { updateCheck: false }, {
      index: (projectRoot) => {
        let resolve!: (report: CodegraphIndexReport) => void
        const promise = new Promise<CodegraphIndexReport>((res) => { resolve = res })
        gates.push({ promise, resolve })
        return promise.then(report => ({ ...report, projectRoot }))
      },
    })
    const owner = await agent(ctx, root)
    const first = callIndex(ctx, owner, {}, 'first')
    const second = callIndex(ctx, owner, {}, 'second')
    await vi.waitFor(() => expect(gates).toHaveLength(2))
    gates[0]!.resolve({ ...indexReport, projectRoot: normalizeRootPath(root) })
    expect((await first).isError).toBe(false)
    gates[1]!.resolve({ ...indexReport, projectRoot: normalizeRootPath(root) })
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
    const owner = await agent(ctx, root)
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
    const owner = await agent(ctx, root)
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
    const owner = await agent(ctx, root)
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
    const result = await call(ctx, await agent(ctx, root), { operation: 'search', query: 'main' })
    expect(result.isError).toBe(false)
    expect(valueOf(result)).not.toHaveProperty('freshness')
    expect(claims).toBe(2)
  })

  it('passes path filters through explore and context searches', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false })
    const owner = await agent(ctx, root)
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
    const result = await call(ctx, await agent(ctx, root), { operation: 'callers', symbol: 'main' })
    expect(valueOf(result).relations).toEqual([
      expect.objectContaining({ site_path: 'app.ts', site_line: 1, site_code: 'alph', site_code_truncated: true }),
    ])
    expect(resultText(result)).toContain('call site app.ts:1: alph …')
  })

  it('caps changed file symbols by default and expands or omits them on request', async () => {
    const root = await workspace({ 'app.ts': 'export function main() {}\n' })
    const nodes = Array.from({ length: 12 }, (_, index) => graphNode({
      id: CodegraphNodeId(`fn:sym${index}`), name: `sym${index}`, qualifiedName: `sym${index}`,
    }))
    const changedAnswer = {
      kind: 'changed', source: 'staleness', files: [{ path: 'app.ts', indexed: true, symbols: nodes }],
      entries: [], total: 0, truncated: false, ambiguous: false, candidates: [], productionCount: 0, testCount: 0,
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { changed: changedAnswer } })
    const owner = await agent(ctx, root)
    type ChangedValue = { files: { path: string; symbols: { name: string }[]; symbols_total: number; symbols_truncated: boolean }[] }

    const capped = await call(ctx, owner, { operation: 'changed' }, 'changed-default')
    const cappedValue = valueOf(capped) as unknown as ChangedValue
    expect(cappedValue.files[0]).toMatchObject({ symbols_total: 12, symbols_truncated: true })
    expect(cappedValue.files[0]!.symbols.map(symbol => symbol.name)).toEqual(nodes.slice(0, 10).map(node => node.name))
    expect(resultText(capped)).toContain('showing 10 of 12 indexed declarations; pass include_symbols: "full" to list all')

    const full = await call(ctx, owner, { operation: 'changed', include_symbols: 'full' }, 'changed-full')
    const fullValue = valueOf(full) as unknown as ChangedValue
    expect(fullValue.files[0]).toMatchObject({ symbols_total: 12, symbols_truncated: false })
    expect(fullValue.files[0]!.symbols).toHaveLength(12)
    expect(resultText(full)).toContain('sym11')
    expect(resultText(full)).not.toContain('showing 10 of 12')

    const omitted = await call(ctx, owner, { operation: 'changed', include_symbols: false }, 'changed-false')
    const omittedValue = valueOf(omitted) as unknown as ChangedValue
    expect(omittedValue.files[0]).toMatchObject({ symbols: [], symbols_total: 12, symbols_truncated: true })
    expect(resultText(omitted)).toContain('(12 indexed declarations omitted; pass include_symbols: "full" to list them)')
  })

  it('includes docstrings only for single-symbol operations unless explicitly requested', async () => {
    const root = await workspace({ 'app.ts': 'export function main() {}\n' })
    const docNode = graphNode({ signature: 'main()', docstring: 'Explains the entry point' })
    const callerNode = graphNode({ name: 'caller', filePath: 'caller.ts', docstring: 'Caller documentation' })
    const callerRelation = { ...relation, node: callerNode }
    const ctx = await mount(root, { updateCheck: false }, { answers: {
      search: { kind: 'search', nodes: [docNode], total: 1, truncated: false },
      node: { kind: 'node', node: docNode, incoming: [], outgoing: [], alternatives: [], ambiguous: false, candidates: [] },
      outline: { kind: 'outline', file: 'app.ts', nodes: [docNode], total: 1, truncated: false },
      symbol_at: { kind: 'symbol_at', symbol: docNode, ambiguous: false, candidates: [] },
      callers: { kind: 'callers', subject: docNode, relations: [callerRelation], total: 1, truncated: false },
    } })
    const owner = await agent(ctx, root)
    type SymbolValue = { symbols: { docstring?: string }[] }
    type NodeValue = { symbol: { docstring?: string } }
    type RelationValue = { relations: { docstring?: string }[] }

    const searchDefault = await call(ctx, owner, { operation: 'search', query: 'main' }, 'search-doc-default')
    expect((valueOf(searchDefault) as unknown as SymbolValue).symbols[0]?.docstring).toBeUndefined()
    expect(resultText(searchDefault)).not.toContain('Explains the entry point')
    const searchOptIn = await call(ctx, owner, { operation: 'search', query: 'main', include_docstrings: true }, 'search-doc-in')
    expect((valueOf(searchOptIn) as unknown as SymbolValue).symbols[0]?.docstring).toContain('Explains the entry point')

    const nodeDefault = await call(ctx, owner, { operation: 'node', symbol: 'main' }, 'node-doc-default')
    expect((valueOf(nodeDefault) as unknown as NodeValue).symbol.docstring).toContain('Explains the entry point')
    const nodeOptOut = await call(ctx, owner, { operation: 'node', symbol: 'main', include_docstrings: false }, 'node-doc-out')
    expect((valueOf(nodeOptOut) as unknown as NodeValue).symbol.docstring).toBeUndefined()

    const outline = await call(ctx, owner, { operation: 'outline', file: 'app.ts' }, 'outline-doc-default')
    expect((valueOf(outline) as unknown as SymbolValue).symbols[0]?.docstring).toContain('Explains the entry point')
    const at = await call(ctx, owner, { operation: 'symbol_at', file: 'app.ts', line: 1 }, 'at-doc-default')
    expect((valueOf(at) as unknown as NodeValue).symbol.docstring).toContain('Explains the entry point')

    const callersDefault = await call(ctx, owner, { operation: 'callers', symbol: 'main' }, 'callers-doc-default')
    expect((valueOf(callersDefault) as unknown as RelationValue).relations[0]?.docstring).toBeUndefined()
    const callersOptIn = await call(ctx, owner, { operation: 'callers', symbol: 'main', include_docstrings: true }, 'callers-doc-in')
    expect((valueOf(callersOptIn) as unknown as RelationValue).relations[0]?.docstring).toContain('Caller documentation')
  })

  it('omits healthy freshness from the answer and keeps a stale warning', async () => {
    const root = await workspace({ 'app.ts': 'export function main() {}\n' })
    const healthy = {
      kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 1, nodeCount: 1, edgeCount: 0,
      languages: [{ language: 'typescript', fileCount: 1 }], formatVersion: 4, indexedAt: 1,
      staleFileCount: 0, staleFileCountTruncated: false,
    }
    const freshCtx = await mount(root, { updateCheck: false }, { answers: { status: healthy } })
    const fresh = await call(freshCtx, await agent(freshCtx, root), { operation: 'search', query: 'main' }, 'fresh-envelope')
    expect(valueOf(fresh)).not.toHaveProperty('freshness')
    expect(resultText(fresh)).not.toContain('graph freshness')
  })

  it('keeps the freshness envelope when files changed since indexing', async () => {
    const root = await workspace({ 'app.ts': 'export function main() {}\n' })
    const stale = {
      kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 1, nodeCount: 1, edgeCount: 0,
      languages: [{ language: 'typescript', fileCount: 1 }], formatVersion: 4, indexedAt: 1,
      staleFileCount: 2, staleFileCountTruncated: false,
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { status: stale } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'search', query: 'main' }, 'stale-envelope')
    expect(valueOf(result).freshness).toMatchObject({ stale_files: 2, rebuilding: false, live_rebuild: true })
    expect(resultText(result)).toContain('graph freshness')
  })

  it('omits test and generated source from explore by default and includes it on request', async () => {
    const root = await workspace({
      'src/a.ts': 'export function a() {}\n', 'src/b.ts': 'export function b() {}\n',
      'src/c.ts': 'export function c() {}\n', 'src/d.ts': 'export function d() {}\n',
      'tests/t.spec.ts': 'export function testA() {}\n', 'dist/gen.js': 'function gen() {}\n',
    })
    const nodes = [
      graphNode({ id: CodegraphNodeId('fn:testA'), name: 'testA', qualifiedName: 'testA', filePath: 'tests/t.spec.ts', isTest: true }),
      graphNode({ id: CodegraphNodeId('fn:gen'), name: 'gen', qualifiedName: 'gen', filePath: 'dist/gen.js' }),
      graphNode({ id: CodegraphNodeId('fn:a'), name: 'a', qualifiedName: 'a', filePath: 'src/a.ts' }),
      graphNode({ id: CodegraphNodeId('fn:b'), name: 'b', qualifiedName: 'b', filePath: 'src/b.ts' }),
      graphNode({ id: CodegraphNodeId('fn:c'), name: 'c', qualifiedName: 'c', filePath: 'src/c.ts' }),
      graphNode({ id: CodegraphNodeId('fn:d'), name: 'd', qualifiedName: 'd', filePath: 'src/d.ts' }),
    ]
    const ctx = await mount(root, { updateCheck: false, maxSourceFiles: 10 }, { answers: {
      search: { kind: 'search', nodes, total: nodes.length, truncated: false },
    } })
    const owner = await agent(ctx, root)
    type ExploreValue = { files: { path: string; code: string | null; source_omitted?: string }[]; files_total: number; files_truncated: boolean; truncated: boolean }

    const result = await call(ctx, owner, { operation: 'explore', query: 'a' }, 'explore-omitted')
    const value = valueOf(result) as unknown as ExploreValue
    expect(value).toMatchObject({ files_total: 6, files_truncated: true, truncated: true })
    expect(value.files.map(file => file.path)).toEqual(['tests/t.spec.ts', 'dist/gen.js', 'src/a.ts'])
    expect(value.files[0]).toMatchObject({ code: null, source_omitted: 'test' })
    expect(value.files[1]).toMatchObject({ code: null, source_omitted: 'generated' })
    expect(value.files[2]?.code).toContain('export function a')
    expect(resultText(result)).toContain('source omitted (test file; pass include_tests: true to include it)')
    expect(resultText(result)).toContain('source omitted (generated or vendored path; pass include_generated: true to include it)')

    const included = await call(ctx, owner, {
      operation: 'explore', query: 'a', include_tests: true, include_generated: true, max_source_files: 6,
    }, 'explore-included')
    const includedValue = valueOf(included) as unknown as ExploreValue
    expect(includedValue).toMatchObject({ files_total: 6, files_truncated: false, truncated: false })
    expect(includedValue.files).toHaveLength(6)
    expect(includedValue.files[0]?.code).toContain('export function testA')
    expect(includedValue.files[1]?.code).toContain('function gen')
  })

  it('enforces per-file and total source budgets in explore and labels what was omitted', async () => {
    const longLine = 'x'.repeat(6000)
    const root = await workspace({
      'src/a.ts': longLine, 'src/b.ts': longLine, 'src/c.ts': longLine, 'src/d.ts': longLine,
    })
    const nodes = ['a', 'b', 'c', 'd'].map(name => graphNode({
      id: CodegraphNodeId(`fn:${name}`), name, qualifiedName: name, filePath: `src/${name}.ts`,
    }))
    const ctx = await mount(root, { updateCheck: false }, { answers: {
      search: { kind: 'search', nodes, total: nodes.length, truncated: false },
    } })
    const owner = await agent(ctx, root)
    type ExploreValue = { files: { path: string; code: string | null; truncated: boolean; source_omitted?: string }[]; files_total: number; files_truncated: boolean }

    const result = await call(ctx, owner, { operation: 'explore', query: 'x' }, 'explore-budget')
    const value = valueOf(result) as unknown as ExploreValue
    expect(value).toMatchObject({ files_total: 4, files_truncated: true })
    expect(value.files).toHaveLength(3)
    expect(value.files[0]?.code).toHaveLength(4000)
    expect(value.files[0]).toMatchObject({ truncated: true })
    expect(value.files[1]?.code).toHaveLength(4000)
    expect(value.files[2]).toMatchObject({ code: null, source_omitted: 'budget' })
    expect(resultText(result)).toContain(': source truncated (per-file source length limit reached, not an output-budget trim; raise max_source_chars or narrow the query)')
    expect(resultText(result)).toContain('source omitted (source budget spent; narrow the query, raise max_source_chars, or raise max_source_files)')
    expect(resultText(result)).toContain('1 more matching file not shown; narrow the query or path, or raise max_source_files')

    const all = await call(ctx, owner, { operation: 'explore', query: 'x', max_source_files: 4 }, 'explore-budget-all')
    const allValue = valueOf(all) as unknown as ExploreValue
    expect(allValue).toMatchObject({ files_total: 4, files_truncated: false })
    expect(allValue.files[2]).toMatchObject({ code: null, source_omitted: 'budget' })
    expect(allValue.files[3]).toMatchObject({ code: null, source_omitted: 'budget' })

    const narrow = await call(ctx, owner, { operation: 'explore', query: 'x', max_source_chars: 100 }, 'explore-budget-chars')
    const narrowValue = valueOf(narrow) as unknown as ExploreValue
    expect(narrowValue.files[0]?.code).toHaveLength(100)
    expect(narrowValue.files[0]).toMatchObject({ truncated: true })
  })

  it('bounds context source files and exposes the total and expansion hint', async () => {
    const root = await workspace({
      'src/a.ts': 'export function a() {}\n', 'src/b.ts': 'export function b() {}\n',
      'src/c.ts': 'export function c() {}\n', 'src/d.ts': 'export function d() {}\n',
    })
    const nodes = ['a', 'b', 'c', 'd'].map(name => graphNode({
      id: CodegraphNodeId(`fn:${name}`), name, qualifiedName: name, filePath: `src/${name}.ts`,
    }))
    const subject = nodes[0]!
    const ctx = await mount(root, { updateCheck: false }, { answers: {
      search: { kind: 'search', nodes, total: nodes.length, truncated: false },
      callers: { kind: 'callers', subject, relations: [], total: 0, truncated: false },
      callees: { kind: 'callees', subject, relations: [], total: 0, truncated: false },
    } })
    const owner = await agent(ctx, root)
    type ContextValue = { files: { path: string; code: string | null }[]; files_total: number; files_truncated: boolean; truncated: boolean }

    const result = await call(ctx, owner, { operation: 'context', task: 'main' }, 'context-budget')
    const value = valueOf(result) as unknown as ContextValue
    expect(value).toMatchObject({ files_total: 4, files_truncated: true, truncated: true })
    expect(value.files.map(file => file.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
    expect(value.files.every(file => typeof file.code === 'string')).toBe(true)
    expect(resultText(result)).toContain('Source files (3 of 4):')
    expect(resultText(result)).toContain('1 more matching file not shown; narrow the task or path, or raise max_source_files')
    expect(resultText(result)).toContain('results may be incomplete')

    const all = await call(ctx, owner, { operation: 'context', task: 'main', max_source_files: 4 }, 'context-all')
    const allValue = valueOf(all) as unknown as ContextValue
    expect(allValue).toMatchObject({ files_total: 4, files_truncated: false, truncated: false })
    expect(allValue.files).toHaveLength(4)
    expect(resultText(all)).toContain('Source files (4):')
    expect(resultText(all)).not.toContain('more matching file')

    const narrower = await call(ctx, owner, { operation: 'context', task: 'main', max_source_files: 2 }, 'context-two-more')
    expect(resultText(narrower)).toContain('2 more matching files not shown; narrow the task or path, or raise max_source_files')
  })
  it('maps overview to snake_case and renders bounded modules, hubs and test clues', async () => {
    const root = await workspace({ 'src/a.ts': 'export function alpha() {}\n' })
    const production = {
      kind: 'overview', testMetadata: true, symbolScope: 'production',
      scope: { kind: 'graph', graphId: 'g-overview-mapped', legacy: false, partial: true, roots: [] },
      workspaceScope: { kind: 'graph', graphId: 'g-stale-workspace', legacy: false, partial: false, roots: [] },
      graphFiles: 7, graphNodes: 9, graphEdges: 12,
      files: 6, symbols: 6, exported: 2,
      modules: [
        { module: 'packages/tool', files: 2, symbols: 2, exported: 1, outCalls: 1, outImports: 0, outReferences: 0, outTypeOf: 1, outOther: 0, inCalls: 0, inImports: 0, inReferences: 1, inTypeOf: 0, inOther: 0 },
        { module: '.', files: 1, symbols: 1, exported: 0, outCalls: 0, outImports: 0, outReferences: 0, outTypeOf: 0, outOther: 1, inCalls: 0, inImports: 0, inReferences: 0, inTypeOf: 1, inOther: 0 },
      ],
      moduleTotal: 5, modulesTruncated: true,
      hubs: [
        { name: 'alpha', qualifiedName: 'src/a.ts:alpha', kind: 'function', filePath: 'src/a.ts', startLine: 1, exported: true, incoming: 2, incomingCalls: 1, outgoing: 2 },
        { name: 'beta', qualifiedName: 'src/b.ts:beta', kind: 'function', filePath: 'src/b.ts', startLine: 3, exported: false, incoming: 1, incomingCalls: 0, outgoing: 0 },
      ],
      hubTotal: 6, hubsTruncated: true, limit: 2,
      unresolvedTotal: 3, unresolvedLikelyInternal: 1,
      tests: { files: 1, symbols: 2, productionTargets: 3, edges: 4 },
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { overview: production, status: healthyStatus(root) } })
    const owner = await agent(ctx, root)
    const result = await call(ctx, owner, { operation: 'overview', limit: 2 }, 'overview-mapped')
    expect(seen.find(request => request.operation === 'overview')).toMatchObject({ operation: 'overview', projectRoot: normalizeRootPath(root), limit: 2 })
    const value = valueOf(result)
    expect(value).toMatchObject({
      operation: 'overview', project_path: normalizeRootPath(root), test_metadata: true, symbol_scope: 'production',
      scope: { kind: 'graph', graphId: 'g-overview-mapped', legacy: false, partial: true, roots: [] },
      graph_files: 7, graph_nodes: 9, graph_edges: 12, files: 6, symbols: 6, exported: 2,
      module_total: 5, modules_truncated: true, hub_total: 6, hubs_truncated: true, limit: 2,
      unresolved_total: 3, unresolved_likely_internal: 1,
      tests: { files: 1, symbols: 2, production_targets: 3, edges: 4 },
    })
    expect(value.modules).toEqual([
      { module: 'packages/tool', files: 2, symbols: 2, exported: 1, out_calls: 1, out_imports: 0, out_references: 0, out_type_of: 1, out_other: 0, in_calls: 0, in_imports: 0, in_references: 1, in_type_of: 0, in_other: 0 },
      { module: '.', files: 1, symbols: 1, exported: 0, out_calls: 0, out_imports: 0, out_references: 0, out_type_of: 0, out_other: 1, in_calls: 0, in_imports: 0, in_references: 0, in_type_of: 1, in_other: 0 },
    ])
    expect(value.hubs).toEqual([
      { name: 'alpha', qualified_name: 'src/a.ts:alpha', kind: 'function', path: 'src/a.ts', line: 1, exported: true, incoming: 2, incoming_calls: 1, outgoing: 2 },
      { name: 'beta', qualified_name: 'src/b.ts:beta', kind: 'function', path: 'src/b.ts', line: 3, exported: false, incoming: 1, incoming_calls: 0, outgoing: 0 },
    ])
    const text = resultText(result)
    expect(text).toContain(`Code graph overview for ${normalizeRootPath(root)}: 7 files, 9 nodes, 12 relationships.`)
    expect(text).toContain('Scope: production scope (test declarations excluded) — 6 files, 6 symbols, 2 exported.')
    expect(text).toContain('Test metadata is present; pass include_tests: true to include test code in modules and hubs.')
    expect(text).toContain('Modules by symbols (2 of 5 shown) (directory groups; cross-module edges only, contains excluded):')
    expect(text).toContain('  packages/tool  files 2, symbols 2, exported 1 | out calls/imports/references/type_of/other 1/0/0/1/0 | in calls/imports/references/type_of/other 0/0/1/0/0')
    expect(text).toContain('  (3 more modules not shown; raise limit for more, up to 200.)')
    expect(text).toContain('Hubs by incoming edges (2 of 6 shown):')
    expect(text).toContain('  alpha (function) src/a.ts:1  in 2 (calls 1), out 2')
    expect(text).toContain('  beta (function) src/b.ts:3  in 1 (calls 0), out 0 (local)')
    expect(text).toContain('  (4 more symbols not shown; raise limit for more, up to 200.)')
    expect(text).toContain('Test clues (graph presence only, not coverage): 1 test files, 2 test symbols; 4 resolved test→production edges touch 3 production symbols.')
    expect(text).toContain('Unresolved call sites: 3 total, 1 likely internal (possible missing edges); fall back to grep/read for those names.')
    expect(text).toContain('Counts cover resolved graph edges only.')
  })

  it('renders overview without test metadata, clues or unresolved data as explicit gaps', async () => {
    const root = await workspace()
    const empty = {
      kind: 'overview', testMetadata: false, symbolScope: 'all',
      scope: { kind: 'graph', graphId: 'g-overview-empty', legacy: false, partial: false, roots: [] },
      graphFiles: 2, graphNodes: 3, graphEdges: 1, files: 2, symbols: 3, exported: 1,
      modules: [], moduleTotal: 0, modulesTruncated: false,
      hubs: [], hubTotal: 0, hubsTruncated: false, limit: 20,
      unresolvedTotal: null, unresolvedLikelyInternal: null, tests: null,
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { overview: empty, status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'overview' }, 'overview-empty')
    const value = valueOf(result)
    expect(value).toMatchObject({
      operation: 'overview', test_metadata: false, symbol_scope: 'all', tests: null,
      unresolved_total: null, unresolved_likely_internal: null, modules: [], hubs: [],
    })
    const text = resultText(result)
    expect(text).toContain('Test metadata is absent from this graph, so test and production code cannot be separated; figures cover the whole graph and no test clues are reported.')
    expect(text).toContain('No indexed files in this scope.')
    expect(text).toContain('No indexed symbols in this scope.')
    expect(text).toContain('Test clues: unavailable in this graph.')
    expect(text).toContain('Unresolved call sites: this graph does not record them.')
  })

  it('includes test code in overview modules and hubs only when requested', async () => {
    const root = await workspace()
    const all = {
      kind: 'overview', testMetadata: true, symbolScope: 'all',
      scope: { kind: 'graph', graphId: 'g-overview-all', legacy: false, partial: false, roots: [] },
      graphFiles: 3, graphNodes: 5, graphEdges: 4, files: 3, symbols: 5, exported: 1,
      modules: [{ module: 'packages/tool', files: 3, symbols: 5, exported: 1, outCalls: 1, outImports: 0, outReferences: 0, outTypeOf: 0, outOther: 0, inCalls: 0, inImports: 0, inReferences: 0, inTypeOf: 0, inOther: 0 }],
      moduleTotal: 1, modulesTruncated: false,
      hubs: [
        { name: 'alpha', qualifiedName: 'src/a.ts:alpha', kind: 'function', filePath: 'src/a.ts', startLine: 1, exported: true, incoming: 2, incomingCalls: 1, outgoing: 1 },
        { name: 'tester', qualifiedName: 'tests/t.spec.ts:tester', kind: 'function', filePath: 'tests/t.spec.ts', startLine: 4, exported: false, isTest: true, incoming: 1, incomingCalls: 1, outgoing: 0 },
      ],
      hubTotal: 2, hubsTruncated: false, limit: 20,
      unresolvedTotal: 0, unresolvedLikelyInternal: 0,
      tests: { files: 1, symbols: 1, productionTargets: 1, edges: 1 },
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { overview: all, status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'overview', include_tests: true }, 'overview-tests')
    expect(seen.find(request => request.operation === 'overview')).toMatchObject({ operation: 'overview', projectRoot: normalizeRootPath(root), includeTests: true, limit: 20 })
    const value = valueOf(result)
    expect(value).toMatchObject({ symbol_scope: 'all', modules_truncated: false, hubs_truncated: false })
    expect((value.hubs as { is_test?: boolean }[])[1]?.is_test).toBe(true)
    const text = resultText(result)
    expect(text).toContain('Scope: all declarations — 3 files, 5 symbols, 1 exported.')
    expect(text).toContain('Scope includes test code; pass include_tests: false (the default) for production only.')
    expect(text).toContain('Modules by symbols (1) (directory groups; cross-module edges only, contains excluded):')
    expect(text).toContain('Hubs by incoming edges (2):')
    expect(text).toContain('  tester (function) tests/t.spec.ts:4  in 1 (calls 1), out 0 (local) (test)')
    expect(text).toContain('Unresolved call sites: 0 total, 0 likely internal (possible missing edges); fall back to grep/read for those names.')
  })

  it('projects and renders a compact graph-only risk summary for a symbol', async () => {
    const root = await workspace()
    const risk = {
      testMetadata: true, exported: true,
      directProduction: 2, transitiveProduction: 3,
      indexedTests: 1, directTests: 0, transitiveTests: 1,
      directCallersWithoutIndexedTest: 1, directCallersChecked: 2,
      walkExhausted: false, unresolvedLikelyInternal: 4,
    }
    const ctx = await mount(root, { updateCheck: false }, {
      answers: { impact: { ...(answers.impact as object), risk }, status: healthyStatus(root) },
    })
    const result = await call(ctx, await agent(ctx, root), { operation: 'impact', symbol: 'main' })
    const value = valueOf(result)
    expect(value.risk).toEqual({
      test_metadata: true, exported: true,
      direct_production: 2, transitive_production: 3,
      indexed_tests: 1, direct_tests: 0, transitive_tests: 1,
      direct_callers_without_indexed_test: 1, direct_callers_checked: 2,
      walk_exhausted: false, unresolved_likely_internal: 4,
    })
    const text = resultText(result)
    expect(text).toContain('Risk (within searched depth): exported symbol; direct production dependents 2; transitive production dependents 3; indexed tests 1 (direct 0, transitive 1); no indexed test reaches 1 of 2 checked direct production dependents (2 total; at most 20 checked); unresolved likely-internal call sites 4 (graph-wide).')
    expect(text).toContain('Graph-only risk: dynamic/unresolved calls and external callers may be missing; no indexed test reaching a symbol or caller is not proof it is untested.')
    expect(text).not.toContain('Walk budget reached:')
  })

  it('reports absent test metadata as unknown rather than zero in a risk summary', async () => {
    const root = await workspace()
    const risk = {
      testMetadata: false, exported: false,
      directProduction: null, transitiveProduction: null,
      indexedTests: null, directTests: null, transitiveTests: null,
      directCallersWithoutIndexedTest: null, directCallersChecked: 0,
      walkExhausted: false, unresolvedLikelyInternal: null,
    }
    const ctx = await mount(root, { updateCheck: false }, {
      answers: { impact: { ...(answers.impact as object), risk }, status: healthyStatus(root) },
    })
    const result = await call(ctx, await agent(ctx, root), { operation: 'impact', symbol: 'main' })
    const value = valueOf(result)
    expect(value.risk).toEqual({
      test_metadata: false, exported: false,
      direct_production: null, transitive_production: null,
      indexed_tests: null, direct_tests: null, transitive_tests: null,
      direct_callers_without_indexed_test: null, direct_callers_checked: 0,
      walk_exhausted: false, unresolved_likely_internal: null,
    })
    const text = resultText(result)
    expect(text).toContain('Risk: local (not exported) symbol; test metadata is absent from this graph (test_nodes/test_files), so production/test fan-in and indexed-test reach are unknown, not zero; unresolved likely-internal call sites are not recorded in this graph.')
    expect(text).toContain('Graph-only risk:')
  })

  it('renders zero direct dependents once and flags a walk budget as a lower bound', async () => {
    const root = await workspace()
    const risk = {
      testMetadata: true, exported: true,
      directProduction: 0, transitiveProduction: 0,
      indexedTests: 1, directTests: 1, transitiveTests: 0,
      directCallersWithoutIndexedTest: 0, directCallersChecked: 0,
      walkExhausted: true, unresolvedLikelyInternal: 0,
    }
    const ctx = await mount(root, { updateCheck: false }, {
      answers: { tests: { ...(answers.tests as object), risk }, status: healthyStatus(root) },
    })
    const result = await call(ctx, await agent(ctx, root), { operation: 'tests', symbol: 'main' })
    const text = resultText(result)
    expect(text).toContain('Risk (within searched depth): exported symbol; direct production dependents 0; transitive production dependents 0; indexed tests 1 (direct 1, transitive 0); unresolved likely-internal call sites 0 (graph-wide).')
    expect(text.match(/direct production dependents 0/g)).toHaveLength(1)
    expect(text).toContain('Walk budget reached: fan-in and indexed-test counts are lower bounds, and unchecked dependents are unknown.')
  })

  it('projects and renders a changed risk summary within the path scope', async () => {
    const root = await workspace()
    const risk = {
      testMetadata: true,
      directProduction: 1, transitiveProduction: 2,
      indexedTests: 2, directTests: 1, transitiveTests: 1,
      directCallersWithoutIndexedTest: 1, directCallersChecked: 1,
      walkExhausted: false, unresolvedLikelyInternal: null,
      changedSymbols: 4, changedExported: 2,
      changedProductionSymbols: 3, symbolsWithoutIndexedTest: 2,
    }
    const ctx = await mount(root, { updateCheck: false }, {
      answers: { changed: { ...(answers.changed as object), risk }, status: healthyStatus(root) },
    })
    const result = await call(ctx, await agent(ctx, root), { operation: 'changed' })
    const value = valueOf(result)
    expect(value.risk).toEqual({
      test_metadata: true,
      direct_production: 1, transitive_production: 2,
      indexed_tests: 2, direct_tests: 1, transitive_tests: 1,
      direct_callers_without_indexed_test: 1, direct_callers_checked: 1,
      walk_exhausted: false, unresolved_likely_internal: null,
      changed_symbols: 4, changed_exported: 2,
      changed_production_symbols: 3, symbols_without_indexed_test: 2,
    })
    const text = resultText(result)
    expect(text).toContain('Risk (within searched depth, path scope): 4 changed declarations (2 exported); no indexed test reaches 2 of 3 changed production symbols; indexed tests reaching changed symbols 2 (direct 1, transitive 1); no indexed test reaches 1 of 1 checked direct production dependents (1 total; at most 20 checked); unresolved likely-internal call sites are not recorded in this graph.')
    expect(text).toContain('Graph-only risk:')
  })

  it('reports changed risk without test metadata as unknown', async () => {
    const root = await workspace()
    const unknown = {
      testMetadata: false,
      directProduction: null, transitiveProduction: null,
      indexedTests: null, directTests: null, transitiveTests: null,
      directCallersWithoutIndexedTest: null, directCallersChecked: 0,
      walkExhausted: false, unresolvedLikelyInternal: 5,
      changedSymbols: 1, changedExported: 0,
      changedProductionSymbols: null, symbolsWithoutIndexedTest: null,
    }
    const ctx = await mount(root, { updateCheck: false }, {
      answers: { changed: { ...(answers.changed as object), risk: unknown }, status: healthyStatus(root) },
    })
    const result = await call(ctx, await agent(ctx, root), { operation: 'changed' })
    expect(resultText(result)).toContain('Risk: 1 changed declarations (0 exported); test metadata is absent from this graph (test_nodes/test_files), so production/test fan-in and indexed-test reach are unknown, not zero; unresolved likely-internal call sites 5 (graph-wide).')
  })

  it('maps and renders a compact explain briefing with default docstrings and opt-in neighbours', async () => {
    const root = await workspace()
    const risk = {
      testMetadata: true, exported: true, directProduction: 1, transitiveProduction: 0,
      indexedTests: 1, directTests: 1, transitiveTests: 0,
      directCallersWithoutIndexedTest: 0, directCallersChecked: 1,
      walkExhausted: false, unresolvedLikelyInternal: 2,
    }
    const explainAnswer = {
      kind: 'explain',
      subject: graphNode({ name: 'target', qualifiedName: 'target', filePath: 'src/lib.ts', startLine: 3, endLine: 9, signature: 'target(input: string): number', docstring: 'The target docs.', isExported: true }),
      ambiguous: false, candidates: [], testMetadata: true,
      callers: [{ node: graphNode({ name: 'prodCaller', filePath: 'src/app.ts', docstring: 'Caller docs.' }), edge: { source: CodegraphNodeId('fn:prodCaller'), target: CodegraphNodeId('fn:target'), kind: 'calls', line: 12 }, siteCount: 2 }],
      callersTotal: 1,
      testCallers: [{ node: graphNode({ name: 'testCaller', filePath: 'tests/lib.spec.ts', isTest: true }), edge: { source: CodegraphNodeId('fn:testCaller'), target: CodegraphNodeId('fn:target'), kind: 'calls', line: 4 }, siteCount: 1 }],
      testCallersTotal: 1,
      callees: [{ node: graphNode({ name: 'prodCallee', filePath: 'src/helper.ts' }), edge: { source: CodegraphNodeId('fn:target'), target: CodegraphNodeId('fn:prodCallee'), kind: 'calls', line: 20 }, siteCount: 1 }],
      calleesTotal: 1,
      testCallees: [{ node: graphNode({ name: 'testCallee', filePath: 'tests/helper.spec.ts', isTest: true }), edge: { source: CodegraphNodeId('fn:target'), target: CodegraphNodeId('fn:testCallee'), kind: 'calls', line: 8 }, siteCount: 1 }],
      testCalleesTotal: 1,
      tests: [{ node: graphNode({ name: 'coversTarget', filePath: 'tests/lib.spec.ts', isTest: true }), distance: 1, via: 'calls' }],
      testsTotal: 1, testsTruncated: false,
      risk,
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { explain: explainAnswer, status: healthyStatus(root) } })
    const owner = await agent(ctx, root)
    const result = await call(ctx, owner, { operation: 'explain', symbol: 'target', path: 'src/lib.ts', limit: 3 }, 'explain-mapped')
    expect(result.isError).toBe(false)
    expect(seen.find(request => request.operation === 'explain')).toMatchObject({ operation: 'explain', projectRoot: normalizeRootPath(root), symbol: 'target', path: 'src/lib.ts', limit: 3 })
    const value = valueOf(result) as Record<string, any>
    expect(value).toMatchObject({
      operation: 'explain', project_path: normalizeRootPath(root),
      symbol: { name: 'target', path: 'src/lib.ts', line: 3, signature: 'target(input: string): number', docstring: 'The target docs.' },
      ambiguous: false, test_metadata: true,
      callers_total: 1, callers_truncated: false, test_callers_total: 1, test_callers_truncated: false,
      callees_total: 1, callees_truncated: false, test_callees_total: 1, test_callees_truncated: false,
      tests_total: 1, tests_truncated: false, candidates_total: 0, candidates_truncated: false,
      risk: {
        test_metadata: true, exported: true, direct_production: 1, transitive_production: 0,
        indexed_tests: 1, direct_tests: 1, transitive_tests: 0,
        direct_callers_without_indexed_test: 0, direct_callers_checked: 1,
        walk_exhausted: false, unresolved_likely_internal: 2,
      },
    })
    expect(value.callers[0]).toMatchObject({ name: 'prodCaller', via: 'calls', site_line: 12, site_count: 2 })
    expect(value.callers[0].docstring).toBeUndefined()
    expect(value.test_callers[0]).toMatchObject({ name: 'testCaller', is_test: true, site_line: 4, site_count: 1 })
    expect(value.test_callees[0]).toMatchObject({ name: 'testCallee', is_test: true, site_line: 8, site_count: 1 })
    const text = resultText(result)
    expect(text).toContain('Explain src/lib.ts:3  function target  target(input: string): number:')
    expect(text).toContain('  The target docs.')
    expect(text).toContain('Direct production callers (1):')
    expect(text).toContain('  src/app.ts:1  function prodCaller  [call at src/app.ts:12]  ×2 calls')
    expect(text).toContain('Direct test callers (1):')
    expect(text).toContain('  tests/lib.spec.ts:1  function testCaller (test)  [call at tests/lib.spec.ts:4]')
    expect(text).toContain('Direct production callees (1):')
    expect(text).toContain('Direct test callees (1):')
    expect(text).toContain('  tests/helper.spec.ts:1  function testCallee (test)  [call at tests/helper.spec.ts:8]')
    expect(text).toContain('Reachable indexed tests (1):')
    expect(text).toContain('Risk (within searched depth): exported symbol;')
    expect(text).not.toContain('Graph-only risk:')
    expect(text).toContain('Graph-only briefing: callers and callees are direct calls edges only (not references, imports or instantiates). Dynamic or unresolved calls and external callers may be missing; no indexed test reaching a symbol or caller is not proof it is untested. Use grep/read when a result looks incomplete.')
    expect(text).not.toContain('Explain brief:')

    const detailed = await call(ctx, owner, { operation: 'explain', symbol: 'target', include_docstrings: true }, 'explain-docstrings')
    expect((valueOf(detailed) as Record<string, any>).callers[0].docstring).toBe('Caller docs.')
    const plain = await call(ctx, owner, { operation: 'explain', symbol: 'target', include_docstrings: false }, 'explain-plain')
    const plainValue = valueOf(plain) as Record<string, any>
    expect(plainValue.symbol.docstring).toBeUndefined()
    expect(plainValue.callers[0].docstring).toBeUndefined()
    expect(resultText(plain)).not.toContain('The target docs.')
  })

  it('lists ambiguous explain candidates without guessing and forwards path', async () => {
    const root = await workspace()
    const runA = graphNode({ id: CodegraphNodeId('fn:runA'), name: 'run', qualifiedName: 'src/a.ts:run', filePath: 'src/a.ts' })
    const runB = graphNode({ id: CodegraphNodeId('fn:runB'), name: 'run', qualifiedName: 'src/b.ts:run', filePath: 'src/b.ts' })
    const ctx = await mount(root, { updateCheck: false }, { answers: {
      explain: {
        kind: 'explain', subject: null, ambiguous: true, candidates: [runA, runB], testMetadata: true,
        callers: [], callersTotal: 0, testCallers: [], testCallersTotal: 0,
        callees: [], calleesTotal: 0, testCallees: [], testCalleesTotal: 0,
        tests: [], testsTotal: 0, testsTruncated: false,
      },
      status: healthyStatus(root),
    } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'explain', symbol: 'run' }, 'explain-ambiguous')
    expect(seen.find(request => request.operation === 'explain')).toMatchObject({ operation: 'explain', projectRoot: normalizeRootPath(root), symbol: 'run' })
    const value = valueOf(result) as Record<string, any>
    expect(value).toMatchObject({
      operation: 'explain', symbol: null, ambiguous: true, candidates_total: 2, candidates_truncated: false,
      callers_total: 0, test_callers_total: 0, callees_total: 0, test_callees_total: 0,
      tests_total: 0, tests_truncated: false,
    })
    expect(value).not.toHaveProperty('risk')
    expect(value.candidates.map((candidate: { path: string }) => candidate.path)).toEqual(['src/a.ts', 'src/b.ts'])
    const text = resultText(result)
    expect(text).toContain('Ambiguous name (2):')
    expect(text).toContain('  src/a.ts:1  function run')
    expect(text).toContain('Re-run with "path" set to the file or directory of the declaration you mean; no symbol was guessed.')
    expect(text).not.toContain('No indexed test reaches')
    expect(text).not.toContain('Graph-only briefing')
  })

  it('keeps explain test groups and reach unknown on a graph without test metadata', async () => {
    const root = await workspace()
    const unknownRisk = {
      testMetadata: false, exported: false, directProduction: null, transitiveProduction: null,
      indexedTests: null, directTests: null, transitiveTests: null,
      directCallersWithoutIndexedTest: null, directCallersChecked: 0,
      walkExhausted: false, unresolvedLikelyInternal: null,
    }
    const testCallerRelation = { node: graphNode({ name: 'testCaller', filePath: 'tests/app.spec.ts', isTest: true }), edge: { source: CodegraphNodeId('fn:testCaller'), target: CodegraphNodeId('fn:main'), kind: 'calls', line: 8 }, siteCount: 1 }
    const ctx = await mount(root, { updateCheck: false }, { answers: {
      explain: {
        kind: 'explain', subject: graphNode({ isExported: false }), ambiguous: false, candidates: [], testMetadata: false,
        callers: [relation, testCallerRelation], callersTotal: 2,
        testCallers: null, testCallersTotal: null,
        callees: [], calleesTotal: 0, testCallees: null, testCalleesTotal: null,
        tests: null, testsTotal: null, testsTruncated: null,
        risk: unknownRisk,
      },
      status: healthyStatus(root),
    } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'explain', symbol: 'main' }, 'explain-old-graph')
    const value = valueOf(result) as Record<string, any>
    expect(value).toMatchObject({
      test_metadata: false, callers_total: 2, test_callers: null, test_callers_total: null, test_callers_truncated: null,
      callees_total: 0, test_callees: null, test_callees_total: null, test_callees_truncated: null,
      tests: null, tests_total: null, tests_truncated: null,
      risk: { test_metadata: false, exported: false, direct_production: null, indexed_tests: null, unresolved_likely_internal: null },
    })
    expect(value.callers).toHaveLength(2)
    const text = resultText(result)
    expect(text).toContain('Direct callers (test metadata absent; production/test cannot be separated) (2):')
    expect(text).toContain('Direct callees (test metadata absent; production/test cannot be separated): none in the index.')
    expect(text).toContain('Reachable indexed tests: unavailable (test metadata is absent from this graph).')
    expect(text).toContain('Risk: local (not exported) symbol; test metadata is absent from this graph (test_nodes/test_files), so production/test fan-in and indexed-test reach are unknown, not zero; unresolved likely-internal call sites are not recorded in this graph.')
    expect(text).toContain('Graph-only briefing:')
    expect(text).not.toContain('Direct test callers')
    expect(text).not.toContain('No indexed test reaches')
  })

  it('trims a large explain answer to its hard character budgets and preserves totals', async () => {
    const root = await workspace()
    const long = 'VeryLongProductionCallerNameThatConsumesTheCharacterBudget'
    const callers = Array.from({ length: 30 }, (_, index) => ({
      node: graphNode({ name: `${long}${index}`, qualifiedName: `${long}${index}`, filePath: `src/callers/file${index}.ts` }),
      edge: { source: CodegraphNodeId(`fn:c${index}`), target: CodegraphNodeId('fn:main'), kind: 'calls', line: index + 1 },
      siteCount: 1,
    }))
    const tests = Array.from({ length: 12 }, (_, index) => ({
      node: graphNode({ name: `VeryLongIndexedTestName${index}`, qualifiedName: `VeryLongIndexedTestName${index}`, filePath: `tests/file${index}.spec.ts`, isTest: true }),
      distance: 1, via: 'calls',
    }))
    const risk = {
      testMetadata: true, exported: true, directProduction: 30, transitiveProduction: 0,
      indexedTests: 12, directTests: 12, transitiveTests: 0,
      directCallersWithoutIndexedTest: 30, directCallersChecked: 20,
      walkExhausted: false, unresolvedLikelyInternal: 1,
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: {
      explain: {
        kind: 'explain', subject: graphNode(), ambiguous: false, candidates: [], testMetadata: true,
        callers, callersTotal: callers.length, testCallers: [], testCallersTotal: 0,
        callees: [], calleesTotal: 0, testCallees: [], testCalleesTotal: 0,
        tests, testsTotal: tests.length, testsTruncated: false, risk,
      },
      status: healthyStatus(root),
    } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'explain', symbol: 'main', limit: 30 }, 'explain-budget')
    expect(result.isError).toBe(false)
    const value = valueOf(result) as Record<string, any>
    const text = resultText(result)
    expect(value.brief).toBe(true)
    expect(value.callers_total).toBe(30)
    expect(value.tests_total).toBe(12)
    expect(value.callers.length).toBeGreaterThan(0)
    expect(value.callers.length).toBeLessThan(30)
    expect(value.callers_truncated).toBe(true)
    expect(value.tests.length).toBeLessThan(12)
    expect(value.tests_truncated).toBe(true)
    expect(value.brief_trimmed).toContain('callers')
    expect(value.brief_trimmed).toContain('tests')
    expect(value.callers.length).toBeLessThanOrEqual(30)
    expect(text.length).toBeLessThanOrEqual(2500)
    expect(JSON.stringify(value).length).toBeLessThanOrEqual(6000)
    expect(text).toContain('Explain brief: lists are trimmed to the configured character budget; totals, truncated flags and brief_trimmed still name what was shortened.')
    expect(text).toContain('trimmed to fit the brief character budget')
    expect(text).not.toContain('No indexed test reaches')
    expect(value.risk).toMatchObject({ direct_production: 30, indexed_tests: 12, direct_callers_without_indexed_test: 30, direct_callers_checked: 20 })
  })

  it('keeps every fact and flags a brief whose skeleton exceeds the configured budget', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false, explainBriefRenderChars: 1, explainBriefJsonChars: 1 }, { answers: { status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'explain', symbol: 'main' }, 'explain-tiny')
    expect(result.isError).toBe(false)
    const value = valueOf(result) as Record<string, any>
    expect(value).toMatchObject({
      brief: true, brief_budget_exceeded: true, callers: [], callers_total: 1, callees: [], callees_total: 1,
      tests: [], tests_total: 1, test_callers: [], test_callers_total: 0,
      symbol: { name: 'main' },
    })
    const text = resultText(result)
    expect(text).toContain('Explain brief: lists are trimmed to the configured character budget; totals, truncated flags and brief_trimmed still name what was shortened.')
    expect(text).toContain('Brief budget exceeded: subject, risk and totals alone exceed the configured budget; nothing was hidden. Raise explainBriefRenderChars/explainBriefJsonChars in config, or use node/callers directly.')
    expect(text).toContain('Direct production callers: 1 exist but are omitted from this brief')
    expect(text).toContain('Reachable indexed tests: 1 exist but are omitted from this brief')
  })

  it('holds large changed, explore and context answers to the configured output budgets and restores them with full', async () => {
    const files = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`src/f${index}.ts`, 'const value = ' + 'a'.repeat(2000)]))
    const root = await workspace(files)
    const bigSearch = {
      kind: 'search', total: 8, truncated: false,
      nodes: Array.from({ length: 8 }, (_, index) => graphNode({
        id: CodegraphNodeId(`fn:main${index}`), name: `main${index}`, qualifiedName: `main${index}`, filePath: `src/f${index}.ts`,
      })),
    }
    const bigChanged = {
      kind: 'changed', source: 'staleness', total: 4, truncated: false, ambiguous: false, candidates: [], productionCount: 4, testCount: 0,
      files: Array.from({ length: 4 }, (_, index) => ({
        path: `src/f${index}.ts`, indexed: true,
        symbols: Array.from({ length: 12 }, (_, inner) => graphNode({
          id: CodegraphNodeId(`fn:ch${index}_${inner}`), name: `ch${index}_${inner}`, qualifiedName: `ch${index}_${inner}`, filePath: `src/f${index}.ts`,
        })),
      })),
      entries: Array.from({ length: 4 }, (_, index) => ({
        node: graphNode({ id: CodegraphNodeId(`fn:dep${index}`), name: `dep${index}`, qualifiedName: `dep${index}` }), distance: 1, via: 'calls',
      })),
    }
    const ctx = await mount(root, { updateCheck: false, outputBudgetRenderChars: 2500, outputBudgetJsonChars: 5000 }, {
      answers: { status: healthyStatus(root), changed: bigChanged, search: bigSearch },
    })
    const owner = await agent(ctx, root)

    const changed = await call(ctx, owner, { operation: 'changed' }, 'changed-budget')
    const changedValue = valueOf(changed)
    expect(changedValue.truncated_by).toBe('budget')
    expect(changedValue.budget_reason).toBe('both')
    expect((changedValue.budget_omitted as unknown[]).length).toBeGreaterThan(0)
    expect(changedValue.total).toBe(4)
    expect(changedValue.files_total === undefined || changedValue.files_total === 4).toBe(true)
    expect((changedValue.files as unknown[]).length).toBeLessThanOrEqual(4)
    const changedText = resultText(changed)
    expect(changedText).toContain('Output budget (both):')
    const changedFull = await call(ctx, owner, { operation: 'changed', full: true }, 'changed-full')
    const changedFullValue = valueOf(changedFull)
    expect(changedFullValue.truncated_by).toBeUndefined()
    expect((changedFullValue.files as unknown[])).toHaveLength(4)
    expect((changedFullValue.affected as unknown[])).toHaveLength(4)
    expect((changedFullValue.files as Array<{ symbols: unknown[] }>)[0]!.symbols).toHaveLength(10)
    expect(resultText(changedFull)).not.toContain('Output budget (')

    const explore = await call(ctx, owner, { operation: 'explore', query: 'main' }, 'explore-budget')
    const exploreValue = valueOf(explore)
    expect(exploreValue.truncated_by).toBe('budget')
    expect(exploreValue.budget_omitted).toContain('files[].source')
    expect((exploreValue.files as unknown[]).length).toBeLessThanOrEqual(3)
    expect(resultText(explore)).toContain('Output budget (both):')
    const exploreFull = await call(ctx, owner, { operation: 'explore', query: 'main', full: true }, 'explore-full')
    const exploreFullValue = valueOf(exploreFull)
    expect(exploreFullValue.truncated_by).toBeUndefined()
    expect(exploreFullValue.files).toHaveLength(3)
    expect((exploreFullValue.files as Array<{ code: string | null }>)[0]!.code).toBeTruthy()

    const context = await call(ctx, owner, { operation: 'context', task: 'main' }, 'context-budget')
    const contextValue = valueOf(context)
    expect(contextValue.truncated_by).toBe('budget')
    expect((contextValue.budget_omitted as unknown[]).length).toBeGreaterThan(0)
    expect(resultText(context)).toContain('Output budget (both):')
    const contextFull = await call(ctx, owner, { operation: 'context', task: 'main', full: true }, 'context-full')
    const contextFullValue = valueOf(contextFull)
    expect(contextFullValue.truncated_by).toBeUndefined()
    expect(contextFullValue.entry_points).toHaveLength(8)
    expect(contextFullValue.files).toHaveLength(3)

    const tight = await mount(root, { updateCheck: false, outputBudgetRenderChars: 50, outputBudgetJsonChars: 100 }, {
      answers: { status: healthyStatus(root), changed: bigChanged, search: bigSearch },
    })
    const tightOwner = await agent(tight, root)
    const tightChanged = await call(tight, tightOwner, { operation: 'changed', full: true }, 'changed-full-tight')
    const tightChangedValue = valueOf(tightChanged)
    expect(tightChangedValue.truncated_by).toBe('budget')
    expect(tightChangedValue.budget_exceeded).toBe(true)
    expect((tightChangedValue.budget_omitted as unknown[]).length).toBeGreaterThan(0)
    expect(resultText(tightChanged)).toContain('Output budget (')
    expect(resultText(tightChanged)).toContain('Budget exceeded:')
  })

  it('projects and renders a MyBatis mapping report with issues and extraction gaps', async () => {
    const root = await workspace()
    const mappingAnswer = {
      kind: 'mapping', symbol: 'order_status', totalTables: 1, truncated: false,
      tables: [{
        tableId: 'table:t_order', table: 't_order',
        entities: [{ entityId: 'class:Order', entityName: 'Order', qualifiedName: 'com.shop.Order', filePath: 'src/main/java/Order.java', line: 1, source: 'annotation' }],
        columns: [
          { column: 'order_status', columnId: 'column:t_order.order_status', hasDdl: true, fields: [{ fieldId: 'field:Order.status', fieldName: 'status', qualifiedName: 'com.shop.Order.status', filePath: 'src/main/java/Order.java', line: 7, source: 'annotation' }] },
          { column: 'missing_ddl', columnId: 'column:t_order.missing_ddl', hasDdl: false, fields: [{ fieldId: 'field:Order.note', fieldName: 'note', qualifiedName: 'com.shop.Order.note', filePath: 'src/main/java/Order.java', line: 10, source: 'annotation' }] },
          { column: 'remark', columnId: 'column:t_order.remark', hasDdl: true, fields: [] },
        ],
      }],
      issues: [{ kind: 'entity_column_without_ddl', table: 't_order', column: 'missing_ddl', filePath: 'src/main/java/Order.java', line: 10, symbol: 'com.shop.Order.note', detail: 'Entity field com.shop.Order.note maps to t_order.missing_ddl, which has no DDL definition' }],
      gaps: [{ kind: 'dynamic_table_name', filePath: 'src/mapper/OrderMapper.xml', line: 18, symbol: 'byTable', detail: 'table name is dynamic: {tableName}' }],
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { mapping: mappingAnswer, status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'mapping', symbol: 'order_status' }, 'mapping-report')
    expect(seen.find(request => request.operation === 'mapping')).toMatchObject({ operation: 'mapping', projectRoot: normalizeRootPath(root), symbol: 'order_status', limit: 20 })
    const value = valueOf(result)
    expect(value).toMatchObject({
      operation: 'mapping', project_path: normalizeRootPath(root), symbol: 'order_status', total_tables: 1, truncated: false,
      tables: [
        {
          table: 't_order',
          entities: [{ name: 'Order', qualified_name: 'com.shop.Order', path: 'src/main/java/Order.java', line: 1, source: 'annotation' }],
          columns: [
            { column: 'order_status', has_ddl: true, fields: [{ name: 'status', qualified_name: 'com.shop.Order.status', path: 'src/main/java/Order.java', line: 7, source: 'annotation' }] },
            { column: 'missing_ddl', has_ddl: false, fields: [{ name: 'note', qualified_name: 'com.shop.Order.note', path: 'src/main/java/Order.java', line: 10, source: 'annotation' }] },
            { column: 'remark', has_ddl: true, fields: [] },
          ],
        },
      ],
      issues: [{ kind: 'entity_column_without_ddl', table: 't_order', column: 'missing_ddl', path: 'src/main/java/Order.java', line: 10, symbol: 'com.shop.Order.note', detail: 'Entity field com.shop.Order.note maps to t_order.missing_ddl, which has no DDL definition' }],
      gaps: [{ kind: 'dynamic_table_name', path: 'src/mapper/OrderMapper.xml', line: 18, symbol: 'byTable', detail: 'table name is dynamic: {tableName}' }],
    })
    // Graph-internal ids are not part of the model-facing projection.
    expect(JSON.stringify(value)).not.toContain('table:t_order')
    const text = resultText(result)
    expect(text).toContain(`SQL table ↔ entity mapping for ${normalizeRootPath(root)} matching order_status (1):`)
    expect(text).toContain('table t_order')
    expect(text).toContain('    src/main/java/Order.java:1  Order  [annotation]')
    expect(text).toContain('      ← src/main/java/Order.java:7  com.shop.Order.status  [annotation]')
    expect(text).toContain('    missing_ddl  (no DDL definition)')
    expect(text).toContain('      ← src/main/java/Order.java:10  com.shop.Order.note  [annotation]')
    expect(text).toContain('    remark\n      (no mapped entity field)')
    expect(text).toContain(`Mapping issues (1):\n  [entity_column_without_ddl] src/main/java/Order.java:10 com.shop.Order.note  Entity field com.shop.Order.note maps to t_order.missing_ddl, which has no DDL definition`)
    expect(text).toContain(`Data extraction gaps (1):\n  [dynamic_table_name] src/mapper/OrderMapper.xml:18 byTable  table name is dynamic: {tableName}`)
  })

  it('forwards database, projects group metadata and renders database labels in mapping groups', async () => {
    const root = await workspace()
    expect(CODEGRAPH_PARAMETERS.database).toMatchObject({ type: 'string' })
    const mappingAnswer = {
      kind: 'mapping', symbol: 'users', database: 'report', totalTables: 1, truncated: false,
      tables: [{
        database: 'report', tableId: 'table:report:users', table: 'users',
        entities: [{ entityId: 'class:ReportUser', entityName: 'ReportUser', qualifiedName: 'com.report.ReportUser', filePath: 'src/ReportUser.java', line: 1, source: 'annotation' }],
        columns: [
          { column: 'email', columnId: 'column:report:users.email', hasDdl: true, fields: [{ fieldId: 'field:ReportUser.email', fieldName: 'email', qualifiedName: 'com.report.ReportUser.email', filePath: 'src/ReportUser.java', line: 4, source: 'annotation' }] },
          { column: 'report_only', columnId: 'column:report:users.report_only', hasDdl: true, fields: [] },
        ],
      }],
      issues: [{ kind: 'sql_column_without_entity', database: 'report', table: 'users', column: 'report_only', filePath: 'db/report.sql', line: 4, detail: 'SQL column users.report_only has no mapped entity field' }],
      gaps: [
        { kind: 'unsupported_database_id', database: 'report', dialect: 'postgres', filePath: 'src/mapper/ReportMapper.xml', line: 7, symbol: 'findAll', detail: 'unsupported databaseId: oracle' },
        { kind: 'legacy_untagged', filePath: 'src/legacy.sql', line: 1, detail: 'no database metadata' },
      ],
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { mapping: mappingAnswer, status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'mapping', symbol: 'users', database: 'report', limit: 5 }, 'mapping-database')
    expect(result.isError).toBe(false)
    expect(seen.find(request => request.operation === 'mapping')).toMatchObject({ operation: 'mapping', projectRoot: normalizeRootPath(root), symbol: 'users', database: 'report', limit: 5 })
    const value = valueOf(result)
    expect(value).toMatchObject({
      operation: 'mapping', project_path: normalizeRootPath(root), symbol: 'users', database: 'report', total_tables: 1, truncated: false,
      tables: [{
        database: 'report', table: 'users',
        entities: [{ name: 'ReportUser', qualified_name: 'com.report.ReportUser', path: 'src/ReportUser.java', line: 1, source: 'annotation' }],
        columns: [
          { column: 'email', has_ddl: true, fields: [{ name: 'email', qualified_name: 'com.report.ReportUser.email', path: 'src/ReportUser.java', line: 4, source: 'annotation' }] },
          { column: 'report_only', has_ddl: true, fields: [] },
        ],
      }],
      issues: [{ kind: 'sql_column_without_entity', database: 'report', table: 'users', column: 'report_only', path: 'db/report.sql', line: 4, detail: 'SQL column users.report_only has no mapped entity field' }],
      gaps: [
        { kind: 'unsupported_database_id', database: 'report', dialect: 'postgres', path: 'src/mapper/ReportMapper.xml', line: 7, symbol: 'findAll', detail: 'unsupported databaseId: oracle' },
        { kind: 'legacy_untagged', path: 'src/legacy.sql', line: 1, detail: 'no database metadata' },
      ],
    })
    // Internal table/column ids stay out of both the structured value and rendered text.
    expect(JSON.stringify(value)).not.toContain('table:report:users')
    expect(validateJsonSchemaValue(ctx.tools.get('codegraph')!.output.schema, value)).toEqual([])
    const untaggedGap = (value.gaps as Record<string, unknown>[])[1]!
    expect(untaggedGap).not.toHaveProperty('database')
    expect(untaggedGap).not.toHaveProperty('dialect')
    const text = resultText(result)
    expect(text).toContain(`SQL table ↔ entity mapping for ${normalizeRootPath(root)} matching users for database report (1):`)
    expect(text).toContain('table report.users')
    expect(text).toContain(`Mapping issues (1):\n  [sql_column_without_entity] (report) db/report.sql:4  SQL column users.report_only has no mapped entity field`)
    expect(text).toContain(`Data extraction gaps (2):\n  [unsupported_database_id] (report, postgres) src/mapper/ReportMapper.xml:7 findAll  unsupported databaseId: oracle`)
    expect(text).toContain(`  [legacy_untagged] src/legacy.sql:1  no database metadata`)
    expect(text).not.toContain('(undefined')
  })

  it('renders mapping truncation and an empty report honestly', async () => {
    const root = await workspace()
    const truncated = {
      kind: 'mapping', tables: [{ table: 't_order', entities: [], columns: [] }],
      totalTables: 3, truncated: true, issues: [], gaps: [],
    }
    const ctx = await mount(root, { updateCheck: false }, { answers: { mapping: truncated, status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'mapping', limit: 1 }, 'mapping-truncated')
    expect(seen.find(request => request.operation === 'mapping')).toMatchObject({ operation: 'mapping', projectRoot: normalizeRootPath(root), limit: 1 })
    const value = valueOf(result)
    expect(value).toMatchObject({ operation: 'mapping', total_tables: 3, truncated: true })
    expect(value.symbol).toBeUndefined()
    const text = resultText(result)
    expect(text).toContain(`SQL table ↔ entity mapping for ${normalizeRootPath(root)} (1 of 3 shown):`)
    expect(text).toContain('  entities: (none mapped)')
    expect(text).toContain('  columns: (none known)')
    expect(text).toContain('  (2 more tables not shown; raise limit for more, or pass symbol to narrow.)')
    expect(text).not.toContain('Mapping issues')
    expect(text).not.toContain('Data extraction gaps')

    const empty = { kind: 'mapping', symbol: 't_missing', tables: [], totalTables: 0, truncated: false, issues: [], gaps: [] }
    const emptyCtx = await mount(root, { updateCheck: false }, { answers: { mapping: empty, status: healthyStatus(root) } })
    const emptyResult = await call(emptyCtx, await agent(emptyCtx, root), { operation: 'mapping', symbol: 't_missing' }, 'mapping-empty')
    expect(resultText(emptyResult)).toContain(`No indexed SQL tables matching t_missing in ${normalizeRootPath(root)}.`)
  })

  it('shows the active database filter in empty mapping reports', async () => {
    const root = await workspace()
    const empty = { kind: 'mapping', database: 'report', tables: [], totalTables: 0, truncated: false, issues: [], gaps: [] }
    const ctx = await mount(root, { updateCheck: false }, { answers: { mapping: empty, status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'mapping', database: 'report' }, 'mapping-empty-database')
    expect(result.isError).toBe(false)
    expect(seen.find(request => request.operation === 'mapping')).toMatchObject({ operation: 'mapping', projectRoot: normalizeRootPath(root), database: 'report', limit: 20 })
    expect(valueOf(result)).toMatchObject({ operation: 'mapping', project_path: normalizeRootPath(root), database: 'report', tables: [], total_tables: 0 })
    expect(resultText(result)).toContain(`No indexed SQL tables for database report in ${normalizeRootPath(root)}.`)
  })

  it('leaves small queries untrimmed under the default output budgets', async () => {
    const root = await workspace()
    const ctx = await mount(root, { updateCheck: false }, { answers: { status: healthyStatus(root) } })
    const result = await call(ctx, await agent(ctx, root), { operation: 'search', query: 'main' }, 'search-small')
    expect(result.isError).toBe(false)
    const value = valueOf(result)
    expect(value.truncated_by).toBeUndefined()
    expect(resultText(result)).not.toContain('Output budget (')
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
    await ctx.plugin(Codegraph)
    await ctx.plugin(ToolCodegraph, { activityPersistence: false })
    return ctx
  }

  function owner(ctx: Context, cwd: string): Agent {
    const scope = ctx.plugin(() => {})
    const id = SessionId('codegraph-unindexed')
    const session = fakeSession(id, cwd)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, wake: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.enter(value)
    return value
  }

  /** The text a single-root unindexed status renders: graph scope block plus the missing-index line. */
  function unindexedStatusText(root: string, suffix?: string): string {
    const scope = scopeOf(root)
    const path = normalizeRootPath(root)
    const id = rootId(path)
    const label = labelOf(root)
    const body = `No index for \`${path}\`. Run codegraph_index to build one.${suffix === undefined ? '' : `\n${suffix}`}`
    return `Workspace graph ${scope.graphId}: ${label} (${id}) [unindexed] ${path}\n\n${body}`
  }

  it('answers indexed:false rather than failing when nothing claims the root', async () => {
    const root = await workspace()
    const ctx = await mountWithoutStore(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('unindexed-status'),
      name: 'codegraph',
      arguments: { operation: 'status' },
      agent: owner(ctx, root),
    })
    expect(result.isError, JSON.stringify(result)).toBe(false)
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toBe(unindexedStatusText(root))
  })

  it('explains a workspace with no index by the failure recorded beside it', async () => {
    const root = await workspace()
    await writeGraphFile(root, 'last-error.json', JSON.stringify({
        failedAt: 1_793_842_027_787, message: 'UNIQUE constraint failed: nodes.id', source: 'tool',
      }))
    const ctx = await mountWithoutStore(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('failed-status'),
      name: 'codegraph',
      arguments: { operation: 'status' },
      agent: owner(ctx, root),
    })
    expect(result.isError).toBe(false)
    // The record is converted to the answer's snake_case shape at this boundary; the on-disk file
    // stays camelCase so the two sides agree with everything else that reads it.
    expect(result.isError ? undefined : result.value).toMatchObject({
      operation: 'status',
      project_path: normalizeRootPath(root),
      indexed: false,
      last_failure: { failed_at: 1_793_842_027_787, message: 'UNIQUE constraint failed: nodes.id', source: 'tool' },
    })
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toBe(unindexedStatusText(root, 'The last indexing attempt (tool) failed: UNIQUE constraint failed: nodes.id. Run codegraph_index to retry.'))
  })

  it.each([
    ['unparseable', '{not json'],
    ['a bare JSON string', '"boom"'],
    ['null', 'null'],
    ['written without a timestamp', JSON.stringify({ message: 'boom', source: 'auto' })],
    ['whose message is not text', JSON.stringify({ failedAt: 1, message: 2, source: 'auto' })],
    ['naming an unknown source', JSON.stringify({ failedAt: 1, message: 'boom', source: 'manual' })],
  ])('ignores a failure record that is %s', async (_label, content) => {
    const root = await workspace()
    await writeGraphFile(root, 'last-error.json', content)
    const ctx = await mountWithoutStore(root)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('damaged-failure-status'),
      name: 'codegraph',
      arguments: { operation: 'status' },
      agent: owner(ctx, root),
    })
    // A damaged diagnostic must not turn the one status answer that has to work into an error.
    expect(result.isError).toBe(false)
    expect(result.isError ? undefined : result.value).not.toHaveProperty('last_failure')
    const text = result.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toBe(unindexedStatusText(root))
  })
})

describe('remaining display and parsing paths', () => {
  it('counts a repeated task word once, keeping its first spelling', () => {
    expect(taskTerms('Cache cache caching', 5)).toEqual(['caching', 'Cache'])
  })

  it('renders a traced hop whose edge site the indexer never recorded', () => {
    const symbol = toSymbol(graphNode(), { maxDocstringChars: 100, maxSignatureChars: 100 })
    const text = renderCodegraph({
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
    await ctx.plugin(Codegraph)
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('empty'),
      indexes: () => Promise.resolve(true),
      query: ((request: CodegraphRequest) =>
        Promise.resolve(EMPTY[request.operation])) as CodegraphStoreProvider['query'],
    })
    await ctx.plugin(ToolCodegraph, { activityPersistence: false })
    return ctx
  }

  function owner(ctx: Context, cwd: string): Agent {
    const scope = ctx.plugin(() => {})
    const id = SessionId('codegraph-empty')
    const session = fakeSession(id, cwd)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, wake: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.enter(value)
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
      name: 'codegraph',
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
        name: 'codegraph',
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
      name: 'codegraph',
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
    expect(renderCodegraph({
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
    await ctx.plugin(Codegraph)
    ctx.codegraph.registerStore({
      id: CodegraphStoreId('no-origin'),
      indexes: () => Promise.resolve(true),
      query: (() =>
        Promise.resolve({ kind: 'trace', from: null, to: graphNode(), paths: [] })) as unknown as CodegraphStoreProvider['query'],
    })
    await ctx.plugin(ToolCodegraph, { activityPersistence: false })
    const scope = ctx.plugin(() => {})
    const id = SessionId('codegraph-no-origin')
    const session = fakeSession(id, root)
    const value: Agent = {
      id, options: {}, session,
      model: {} as Agent['model'],
      inbox: {} as Agent['inbox'],
      status: 'idle', ctx: scope.ctx,
      followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, wake: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.enter(value)
    const result = await executeTool(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId('trace-no-origin'),
      name: 'codegraph',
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
    const text = renderCodegraph({
      ...base, operation: 'node', symbol, incoming: [], outgoing: [], alternatives: [], code: null,
    })
    expect(text).not.toContain('Also named this')
    expect(text).not.toContain('Reached by:')
    expect(text).not.toContain('Reaches:')
    expect(text).not.toContain('```')
  })

  it('omits the related section when a task matched no neighbours', () => {
    const text = renderCodegraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], related: [], files: [],
    })
    expect(text).not.toContain('Related:')
  })

  it('renders explored source that carries no start line', () => {
    const text = renderCodegraph({
      ...base, operation: 'explore', total: 1, truncated: false,
      files: [{ path: 'a.ts', symbols: [symbol], code: 'x', truncated: false }],
    })
    expect(text).toContain('  a.ts:')
    expect(text).not.toContain('source truncated')
  })

  it('renders callers whose sites the index placed and counted differently', () => {
    const text = renderCodegraph({
      ...base, operation: 'callers', symbol,
      relations: [{ ...relation, site_count: 1 }],
      total: 1, truncated: false,
    })
    expect(text).toContain('at line 4')
    expect(text).not.toContain('×')
  })

  it('renders a caller the index could not place', () => {
    const text = renderCodegraph({
      ...base, operation: 'callers', symbol,
      relations: [{ ...symbol, via: 'calls', site_count: 1 }],
      total: 1, truncated: false,
    })
    expect(text).not.toContain('at line')
  })

  it('marks truncated source in a task context too', () => {
    const text = renderCodegraph({
      ...base, operation: 'context', task: 'ship', entry_points: [symbol], related: [],
      files: [{ path: 'a.ts', symbols: [], code: 'x', truncated: true }],
    })
    expect(text).toContain('a.ts: source truncated (per-file source length limit reached, not an output-budget trim; raise max_source_chars or narrow the query)')
    expect(text).not.toContain('(source truncated)')
  })

  it('appends a risk summary to empty impact and tests answers', () => {
    const risk = {
      test_metadata: true, exported: true,
      direct_production: 0, transitive_production: 0,
      indexed_tests: 0, direct_tests: 0, transitive_tests: 0,
      direct_callers_without_indexed_test: 0, direct_callers_checked: 0,
      walk_exhausted: false, unresolved_likely_internal: 0,
    }
    const impactText = renderCodegraph({
      ...base, operation: 'impact', symbol, affected: [], total: 0, truncated: false,
      production_count: 0, test_count: 0, risk,
    })
    expect(impactText).toContain('Risk (within searched depth): exported symbol;')
    const testsText = renderCodegraph({
      ...base, operation: 'tests', symbol, tests: [], total: 0, truncated: false, risk,
    })
    expect(testsText).toContain('Risk (within searched depth): exported symbol;')
  })

  it('renders explain lookups with no match or an omitted candidate list', () => {
    const empty = {
      ...base, operation: 'explain', symbol: null, ambiguous: false, candidates: [], candidates_total: 0, candidates_truncated: false,
      test_metadata: true, callers: [], callers_total: 0, callers_truncated: false,
      test_callers: [], test_callers_total: 0, test_callers_truncated: false,
      callees: [], callees_total: 0, callees_truncated: false,
      test_callees: [], test_callees_total: 0, test_callees_truncated: false,
      tests: [], tests_total: 0, tests_truncated: false,
    }
    const none = renderCodegraph(empty as unknown as CodegraphToolValue)
    expect(none).toContain('No declaration matches in /repo.')
    expect(none).toContain('An empty graph answer is not proof the code is absent')
    expect(none).not.toContain('Graph-only briefing')
    const tied = renderCodegraph({ ...empty, ambiguous: true } as unknown as CodegraphToolValue)
    expect(tied).toContain('No declaration matches in /repo.')
    const omitted = renderCodegraph({ ...empty, ambiguous: true, candidates_total: 3, brief: true } as unknown as CodegraphToolValue)
    expect(omitted).toContain('Ambiguous name: 3 declarations match equally in the index, but the candidate list is omitted from this brief; pass path to narrow the lookup.')
    expect(omitted).toContain('Explain brief:')
  })

  it('renders explain non-brief gaps with explicit totals and capped lists', () => {
    const value = {
      ...base, operation: 'explain', symbol, ambiguous: false, candidates: [], candidates_total: 0, candidates_truncated: false,
      test_metadata: true,
      callers: [{ ...relation, site_path: 'src/site.ts' }, { ...symbol, via: 'calls', site_count: 1 }], callers_total: 5, callers_truncated: true,
      test_callers: [], test_callers_total: 2, test_callers_truncated: false,
      callees: [], callees_total: 3, callees_truncated: false,
      test_callees: [], test_callees_total: 0, test_callees_truncated: false,
      tests: [], tests_total: 4, tests_truncated: false,
    }
    const text = renderCodegraph(value as unknown as CodegraphToolValue)
    expect(text).toContain('  app.ts:1  function main  [call at src/site.ts:4]  ×2 calls')
    expect(text).toContain('  (capped by limit; raise limit or narrow with path)')
    expect(text).toContain('Direct test callers: 2 exist but are not listed here; raise limit or narrow with path.')
    expect(text).toContain('Direct production callees: 3 exist but are not listed here; raise limit or narrow with path.')
    expect(text).toContain('Reachable indexed tests: 4 exist but are not listed here; some matched entries could not be projected. Pass path to narrow, or call tests directly.')
  })

  it('renders explain empty test reach and a non-brief truncated test list', () => {
    const value = {
      ...base, operation: 'explain', symbol, ambiguous: false, candidates: [], candidates_total: 0, candidates_truncated: false,
      test_metadata: true,
      callers: [], callers_total: 0, callers_truncated: false,
      test_callers: [], test_callers_total: 0, test_callers_truncated: false,
      callees: [], callees_total: 0, callees_truncated: false,
      test_callees: [], test_callees_total: 0, test_callees_truncated: false,
      tests: [], tests_total: 0, tests_truncated: false,
    }
    const none = renderCodegraph(value as unknown as CodegraphToolValue)
    expect(none).toContain('No indexed test reaches main within the searched depth. This is not proof it is untested')
    expect(none).not.toContain('The walk budget was reached')
    const lower = renderCodegraph({ ...value, tests_truncated: true } as unknown as CodegraphToolValue)
    expect(lower).toContain('The walk budget was reached, so this is a lower bound.')
    const cover = { ...symbol, name: 'coversMain', path: 'tests/app.spec.ts', is_test: true, via: 'calls', distance: 1, site: { path: 'tests/app.spec.ts', line: 1 }, route: [] }
    const many = renderCodegraph({ ...value, tests: [cover], tests_total: 5, tests_truncated: true } as unknown as CodegraphToolValue)
    expect(many).toContain('Reachable indexed tests (1 of 5 shown):')
    expect(many).toContain('  (test reach is capped by limit or the walk budget; counts are lower bounds)')
  })


})

// ---------------------------------------------------------------------------
// Session-composer routes and the /codegraph command.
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
function panelSubject(codegraph: Record<string, unknown>, config: PanelConfig = { panel: true }): {
  host: ReturnType<typeof stubHost>
  webServer: ReturnType<typeof fakeWebServer>
  route: PanelRoute | undefined
} {
  const webServer = fakeWebServer()
  const host = stubHost({ webServer, codegraph })
  registerPanelRoutes(host.ctx, config)
  return { host, webServer, route: webServer.routes[0] }
}

/** The URL the browser client requests for one workspace's state. */
function stateUrl(root: string): string {
  return `${PANEL_ROUTE_PREFIX}/state?root=${encodeURIComponent(root)}`
}

/** Create a workspace and write its unified-graph sidecars into the graph store. */
async function panelWorkspace(files: Record<string, string> = {}): Promise<string> {
  const root = await workspace()
  for (const [name, text] of Object.entries(files)) await writeGraphFile(root, name, text)
  return root
}

/** The scope block a single-root panel answer carries before/after the unified graph exists. */
function panelScope(root: string, coverage: 'indexed' | 'unindexed'): Record<string, unknown> {
  const scope = scopeOf(root)
  const ids = scope.roots.map(path => rootId(path))
  const labels = rootLabels(scope.roots.map((path, index) => ({ rootId: ids[index]!, path })))
  return {
    kind: 'graph',
    graphId: scope.graphId,
    legacy: false,
    roots: scope.roots.map((path, index) => ({
      rootId: ids[index]!,
      label: labels.get(ids[index]!) ?? path,
      path,
      coverage,
    })),
    partial: false,
  }
}

describe('the composer status routes', () => {
  it('registers one prefix route under the panel prefix and drops it on disposal', () => {
    const webServer = fakeWebServer()
    const host = stubHost({ webServer, codegraph: {} })
    registerPanelRoutes(host.ctx, { panel: true })
    expect(host.injections).toEqual([['webServer']])
    expect(webServer.routes).toHaveLength(1)
    expect(webServer.routes[0]).toMatchObject({ kind: 'prefix', path: PANEL_ROUTE_PREFIX })
    host.disposers.forEach(dispose => dispose())
    expect(webServer.routes).toEqual([])
  })

  it('registers nothing when the panel is turned off in config', () => {
    const webServer = fakeWebServer()
    const host = stubHost({ webServer, codegraph: {} })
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
    const root = await panelWorkspace({ 'status.json': JSON.stringify(PANEL_STATUS) })
    const webServer = fakeWebServer()
    const host = stubHost({
      webServer,
      codegraph: {},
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
    const root = await panelWorkspace({
      'status.json': JSON.stringify(PANEL_STATUS),
      'last-error.json': JSON.stringify(failure),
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
    expect(calls).toEqual([{ operation: 'status', scope: scopeOf(root) }])
    expect(panelBody(answer)).toEqual({
      ok: true,
      root,
      scope: panelScope(root, 'indexed'),
      indexed: true,
      building: false,
      status: PANEL_STATUS,
      staleFileCount: 4,
      staleFileCountTruncated: true,
      failure,
      watch: null,
    })
  })

  it('keeps the summary usable when the store cannot answer freshness', async () => {
    const root = await panelWorkspace({ 'status.json': JSON.stringify(PANEL_STATUS) })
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
      scope: panelScope(root, 'indexed'),
      indexed: true,
      building: false,
      status: PANEL_STATUS,
      staleFileCount: null,
      staleFileCountTruncated: false,
      failure: null,
      watch: null,
    })
  })

  it('tolerates a trailing slash on the route', async () => {
    const root = await panelWorkspace({ 'status.json': JSON.stringify(PANEL_STATUS) })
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

  it('reports an unindexed workspace with the scope that is missing', async () => {
    const root = await workspace()
    const { route } = panelSubject({ async query() { return { indexed: false } } })
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(200)
    expect(panelBody(answer)).toEqual({
      ok: true,
      root,
      scope: panelScope(root, 'unindexed'),
      indexed: false,
      building: false,
      status: null,
      staleFileCount: null,
      staleFileCountTruncated: false,
      failure: null,
      watch: null,
    })
  })

  it('passes the recorded failure along with an absent index', async () => {
    const failure = { failedAt: PANEL_STATUS.indexedAt, message: 'Error: no permission', source: 'tool' }
    const root = await panelWorkspace({ 'last-error.json': JSON.stringify(failure) })
    const { route } = panelSubject({ async query() { return { indexed: false } } })
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(200)
    expect(panelBody(answer)).toEqual({
      ok: true,
      root,
      scope: panelScope(root, 'unindexed'),
      indexed: false,
      building: false,
      status: null,
      staleFileCount: null,
      staleFileCountTruncated: false,
      failure,
      watch: null,
    })
  })

  it('reports an indexed graph that has no summary sidecar', async () => {
    const root = await panelWorkspace({ 'codegraph.db': '' })
    const calls: unknown[] = []
    const { route } = panelSubject({
      async query(request: unknown) {
        calls.push(request)
        return {
          indexed: true,
          indexedAt: PANEL_STATUS.indexedAt - 5_000,
          fileCount: 7,
          filesMinified: 2,
          nodeCount: 19,
          edgeCount: 23,
          unresolvedCount: 3,
          unresolvedLikelyInternalCount: 1,
          languages: [
            { language: 'typescript', fileCount: 5 },
            { language: 'javascript', fileCount: 2 },
          ],
          staleFileCount: 4,
          staleFileCountTruncated: true,
        }
      },
    })
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(200)
    expect(calls).toEqual([{ operation: 'status', scope: scopeOf(root) }])
    expect(panelBody(answer)).toEqual({
      ok: true,
      root,
      scope: panelScope(root, 'indexed'),
      indexed: true,
      building: false,
      status: {
        indexedAt: PANEL_STATUS.indexedAt - 5_000,
        filesIndexed: 7,
        filesMinified: 2,
        nodeCount: 19,
        edgeCount: 23,
        unresolvedCount: 3,
        unresolvedLikelyInternalCount: 1,
        languages: [
          { language: 'typescript', fileCount: 5 },
          { language: 'javascript', fileCount: 2 },
        ],
      },
      staleFileCount: 4,
      staleFileCountTruncated: true,
      failure: null,
      watch: null,
    })
  })

  it('treats a summary file it cannot parse as absent', async () => {
    const root = await panelWorkspace({ 'status.json': '{ not json' })
    const { route } = panelSubject({
      async query() {
        return {
          indexed: true,
          indexedAt: PANEL_STATUS.indexedAt - 10_000,
          fileCount: 9,
          nodeCount: 21,
          edgeCount: 18,
          languages: [{ language: 'typescript', fileCount: 9 }],
          staleFileCount: 2,
          staleFileCountTruncated: false,
        }
      },
    })
    const answer = await invokePanel(route, panelRequest(stateUrl(root)))
    expect(answer.statusCode).toBe(200)
    expect(panelBody(answer)).toEqual({
      ok: true,
      root,
      scope: panelScope(root, 'indexed'),
      indexed: true,
      building: false,
      status: {
        indexedAt: PANEL_STATUS.indexedAt - 10_000,
        filesIndexed: 9,
        filesMinified: 0,
        nodeCount: 21,
        edgeCount: 18,
        unresolvedCount: 0,
        unresolvedLikelyInternalCount: 0,
        languages: [{ language: 'typescript', fileCount: 9 }],
      },
      staleFileCount: 2,
      staleFileCountTruncated: false,
      failure: null,
      watch: null,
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
    const indexed: unknown[] = []
    const { route } = panelSubject({
      async index(scope: unknown) {
        indexed.push(scope)
        return { filesIndexed: 2, nodeCount: 5 }
      },
    })
    const answer = await invokePanel(
      route,
      panelRequest(`${PANEL_ROUTE_PREFIX}/reindex`, 'POST', JSON.stringify({ root })),
    )
    expect(indexed).toEqual([scopeOf(root)])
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
    await ctx.plugin(Codegraph)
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
    await ctx.plugin(ToolCodegraph, { activityPersistence: false })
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
function commandSubject(codegraph: Record<string, unknown>): {
  host: ReturnType<typeof stubHost>
  commands: ReturnType<typeof fakeCommands>
  definition(): CommandDefinition
} {
  const commands = fakeCommands()
  const host = stubHost({ commands, codegraph })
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

/** The unified graph scope block a command prints for one root. */
function commandHeader(root: string, coverage: 'indexed' | 'unindexed', files = 0): string {
  const scope = scopeOf(root)
  const path = normalizeRootPath(root)
  const id = rootId(path)
  const label = labelOf(root)
  const count = coverage === 'indexed' ? `，${files} 文件` : ''
  return `工作区图谱 ${scope.graphId}（1 个根）：\n  - [${label}] ${path} <${id}> [${coverage}${count}]`
}

/** The scope info a real unified status answer carries, for command request stubs. */
function commandScope(root: string, coverage: 'indexed' | 'unindexed', files = 0): Record<string, unknown> {
  const scope = scopeOf(root)
  const path = normalizeRootPath(root)
  const id = rootId(path)
  const label = labelOf(root)
  return {
    kind: 'graph',
    graphId: scope.graphId,
    legacy: false,
    partial: false,
    roots: [{ rootId: id, label, path, coverage, ...coverage === 'indexed' ? { filesIndexed: files } : {} }],
  }
}

describe('the /codegraph command', () => {
  it('surfaces the run to the next prompt assembly, which the command plane never reaches', async () => {
    const root = await workspace()
    const subject = commandSubject({ query: () => Promise.resolve({
      kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 2, nodeCount: 5, edgeCount: 3,
      languages: [], formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 3, 0),
      staleFileCount: 0, staleFileCountTruncated: false,
      scope: commandScope(root, 'indexed', 2),
    }) })
    const owner = commandOwner(root, 'session-command')
    const result = await runCommand(subject.definition(), 'status', { agent: owner })
    expect(result.kind).toBe('success')
    const hint = commandRunHint('session-command')
    expect(hint).toContain('the user ran /codegraph status')
    expect(hint).toContain(`工作区图谱 ${scopeOf(root).graphId}`)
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
      async query(request: unknown) {
        calls.push(['query', request])
        return {
          kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 3, nodeCount: 9, edgeCount: 4, languages: [],
          formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 1, 57), staleFileCount: 0, staleFileCountTruncated: false,
          scope: commandScope(root, 'indexed', 3),
        }
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'indexed', 3)}\n已索引：3 文件 / 9 声明 / 4 关系（2026-11-03T01:57Z）`,
    })
    expect(calls).toEqual([['query', { operation: 'status', scope: scopeOf(root) }]])
  })

  it('adds engine usage to status before any recorded failure', async () => {
    const root = await workspace()
    await writeGraphFile(root, 'status.json', JSON.stringify({
        indexedAt: Date.UTC(2026, 10, 3, 1, 57), filesIndexed: 3, filesMinified: 0, nodeCount: 9, edgeCount: 4,
        unresolvedCount: 0, unresolvedLikelyInternalCount: 0,
        engine: {
          requested: 'auto', actual: 'mixed', nativeFiles: 4,
          fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 },
        },
      }))
    await writeGraphFile(root, 'last-error.json', JSON.stringify({ failedAt: 7, message: 'watch rebuild failed', source: 'watch' }))
    const subject = commandSubject({
      async query() {
        return {
          kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 3, nodeCount: 9, edgeCount: 4, languages: [],
          formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 1, 57), staleFileCount: 0, staleFileCountTruncated: false,
          scope: commandScope(root, 'indexed', 3),
        }
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'indexed', 3)}\n已索引：3 文件 / 9 声明 / 4 关系（2026-11-03T01:57Z）`
        + '\n抽取引擎：请求 auto，实际 mixed；Rust 抽取 4 个文件，JavaScript 回退 3 个文件（原生不可用 1、解析拒绝 2）。'
        + '\n上次索引尝试（watch）失败：watch rebuild failed。可以跑 /codegraph index 重试。',
    })
  })

  it('treats a bare invocation as status', async () => {
    const root = await workspace()
    const calls: string[] = []
    const subject = commandSubject({
      async query() {
        calls.push('query')
        return {
          kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 1, nodeCount: 1, edgeCount: 0, languages: [],
          formatVersion: 4, indexedAt: null, staleFileCount: 0, staleFileCountTruncated: false,
          scope: commandScope(root, 'indexed', 1),
        }
      },
    })
    const result = await runCommand(subject.definition(), '   ', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'indexed', 1)}\n已索引：1 文件 / 1 声明 / 0 关系（尚未记录索引时间）`,
    })
    expect(calls).toEqual(['query'])
  })

  it('points an unindexed workspace at index instead of failing', async () => {
    const root = await workspace()
    let queried = false
    const subject = commandSubject({
      async query() {
        queried = true
        return { indexed: false, scope: commandScope(root, 'unindexed') }
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'unindexed')}\n这个工作区图谱还没有索引。先跑 /${COMMAND_NAME} index`,
    })
    expect(queried).toBe(true)
  })

  it('names the recorded failure when there is no index to describe', async () => {
    const root = await workspace()
    await writeGraphFile(root, 'last-error.json', JSON.stringify({
        failedAt: 1_793_842_027_787, message: 'UNIQUE constraint failed: nodes.id', source: 'auto',
      }))
    const subject = commandSubject({ async query() { return { indexed: false } } })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    // The sidecar the tool's status answer reads is the same one a human at the composer needs: "no
    // index" and "an index that keeps failing" must not read as the same answer here either.
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'unindexed')}\n这个工作区图谱还没有索引。先跑 /${COMMAND_NAME} index`
        + '\n上次索引尝试（auto）失败：UNIQUE constraint failed: nodes.id。可以跑 /codegraph index 重试。',
    })
  })

  it('adds the recorded failure to a workspace whose newest refresh broke', async () => {
    const root = await workspace()
    await writeGraphFile(root, 'last-error.json', JSON.stringify({ failedAt: 7, message: 'watch rebuild failed', source: 'watch' }))
    const subject = commandSubject({
      async query() {
        return {
          kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 2, nodeCount: 5, edgeCount: 3, languages: [],
          formatVersion: 4, indexedAt: Date.UTC(2026, 10, 3, 3, 0), staleFileCount: 0, staleFileCountTruncated: false,
          scope: commandScope(root, 'indexed', 2),
        }
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    // A usable graph plus a failed newest attempt is its own state; the line describing the graph stays.
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'indexed', 2)}\n已索引：2 文件 / 5 声明 / 3 关系（2026-11-03T03:00Z）`
        + '\n上次索引尝试（watch）失败：watch rebuild failed。可以跑 /codegraph index 重试。',
    })
  })

  it('reports a genuine status query failure as an error instead of a missing index', async () => {
    const root = await workspace()
    const subject = commandSubject({
      async query() {
        throw new Error('seam down')
      },
    })
    const result = await runCommand(subject.definition(), 'status', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'error',
      text: 'Error: seam down',
    })
  })

  it('rebuilds the workspace and forwards cancellation to the indexer', async () => {
    const root = await workspace()
    const controller = new AbortController()
    const calls: unknown[] = []
    const subject = commandSubject({
      async index(scope: unknown, signal: AbortSignal | undefined) {
        calls.push([scope, signal])
        return { filesIndexed: 2, nodeCount: 5 }
      },
      async query() { return { scope: commandScope(root, 'indexed', 2) } },
    })
    const result = await runCommand(subject.definition(), 'index', {
      agent: commandOwner(root),
      signal: controller.signal,
    })
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'indexed', 2)}\n已重建 ${scopeOf(root).graphId}：2 文件 / 5 符号`,
    })
    expect(calls).toEqual([[scopeOf(root), controller.signal]])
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
      async query() { return { scope: commandScope(root, 'indexed', 2) } },
    })
    const result = await runCommand(subject.definition(), 'index', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'indexed', 2)}\n已重建 ${scopeOf(root).graphId}：2 文件 / 5 符号\n抽取引擎：请求 rust，实际 rust；Rust 抽取 2 个文件，JavaScript 回退 0 个文件。`,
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
      text: `${commandHeader(root, 'unindexed')}\n匹配 *.ts 的已索引文件（显示 2 / 5）：\n[${labelOf(root)}] src/a.ts  typescript  2 声明\n[${labelOf(root)}] src/b.ts  typescript  1 声明`,
    })
    expect(requests).toEqual([{
      operation: 'files', scope: scopeOf(root), root: rootId(normalizeRootPath(root)), pattern: '*.ts', limit: 10,
    }])
  })

  it('says so when nothing matches the pattern', async () => {
    const root = await workspace()
    const subject = commandSubject({
      async query() {
        return { kind: 'files', total: 0, truncated: false, files: [] }
      },
    })
    const result = await runCommand(subject.definition(), 'files *.rs', { agent: commandOwner(root) })
    expect(result).toEqual({
      kind: 'success',
      text: `${commandHeader(root, 'unindexed')}\n没有匹配 *.rs 的已索引文件`,
    })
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
