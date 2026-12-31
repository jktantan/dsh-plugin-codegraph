import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph, { CodegraphNodeId, CodegraphStoreId, normalizeRootPath } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphNode, CodegraphRelation, CodegraphRequest, CodegraphStoreProvider } from '@jktantan/dsh-plugin-codegraph-service'
import * as ToolCodegraph from '../src/index.ts'

type Any = Record<string, any>
const roots: string[] = []
let active: Context | undefined
const seen: CodegraphRequest[] = []

afterEach(async () => {
  await active?.fiber.dispose()
  active = undefined
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-parameter-forwarding-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}

function graphNode(overrides: Partial<CodegraphNode> = {}): CodegraphNode {
  return {
    id: CodegraphNodeId('fn:main'), kind: 'function', name: 'main', qualifiedName: 'main', filePath: 'app.ts',
    language: 'typescript', startLine: 1, endLine: 3, startColumn: 0, endColumn: 0,
    isExported: true, isAsync: false, isStatic: false, isAbstract: false,
    decorators: [], typeParameters: [], updatedAt: 1, ...overrides,
  }
}

function healthyStatus(root: string): unknown {
  return {
    kind: 'status', projectRoot: normalizeRootPath(root), fileCount: 1, nodeCount: 1, edgeCount: 0,
    languages: [], formatVersion: 4, indexedAt: 1, staleFileCount: 0, staleFileCountTruncated: false,
  }
}

function fakeSession(id: SessionId, cwd: string): Session {
  return {
    id, header: { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd },
    inheritedEventCount: 0, seq: 0, snapshotEvents: () => [], eventAt: () => undefined,
  } as unknown as Session
}

type Answer = (request: CodegraphRequest) => unknown

async function mount(root: string, answer: Answer, config: Record<string, unknown> = {}): Promise<Context> {
  seen.length = 0
  const ctx = new Context()
  active = ctx
  await ctx.plugin(SessionDataService, [])
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: root })
  await ctx.plugin(Codegraph)
  const store: CodegraphStoreProvider = {
    id: CodegraphStoreId('forwarding-stub'),
    indexes: () => Promise.resolve(true),
    query: ((request: CodegraphRequest) => {
      seen.push(request)
      return Promise.resolve(answer(request))
    }) as CodegraphStoreProvider['query'],
  }
  ctx.codegraph.registerStore(store)
  await ctx.plugin(ToolCodegraph, { activityPersistence: false, structureHint: false, updateCheck: false, ...config })
  return ctx
}

async function agent(ctx: Context, cwd: string): Promise<Agent> {
  const scope = ctx.plugin(() => {})
  const id = SessionId('codegraph-forwarding')
  const value: Agent = {
    id, options: {}, session: fakeSession(id, cwd),
    model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: scope.ctx,
    followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, wake: () => {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
  }
  ctx.agents.enter(value)
  await ctx.agents.announce(value, 'startup')
  return value
}

async function call(ctx: Context, owner: Agent, args: Record<string, unknown>, id = 'unit') {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId(id), name: 'codegraph', arguments: JSON.stringify(args) }],
    signal: new AbortController().signal, agent: owner,
  })
  const [outcome] = batch.results
  if (outcome === undefined) throw new Error('codegraph produced no result')
  return outcome.result
}

function valueOf(result: Awaited<ReturnType<typeof call>>): Any {
  expect(result.isError).toBe(false)
  return (result as unknown as { value: Any }).value
}

describe('tool parameter forwarding', () => {
  function relationAt(prefix: string, index: number): CodegraphRelation {
    return {
      node: graphNode({
        id: CodegraphNodeId(`fn:${prefix}-${index}`), name: `${prefix}${index}`, qualifiedName: `${prefix}${index}`,
        filePath: 'people.ts', startLine: index, endLine: index,
      }),
      edge: { source: CodegraphNodeId('fn:site'), target: CodegraphNodeId('fn:main'), kind: 'calls', line: index },
      siteCount: 1,
    }
  }

  function contextAnswer(root: string): Answer {
    const allCallees = Array.from({ length: 12 }, (_, index) => relationAt('callee', index + 1))
    return request => {
      switch (request.operation) {
        case 'status':
          return healthyStatus(root)
        case 'search':
          return { kind: 'search', nodes: [graphNode()], total: 1, truncated: false }
        case 'callers':
          return { kind: 'callers', subject: graphNode(), relations: [relationAt('caller', 1)], total: 1, truncated: false }
        case 'callees': {
          const requested = request.limit ?? 0
          return {
            kind: 'callees', subject: graphNode(), relations: allCallees.slice(0, requested),
            total: allCallees.length, truncated: allCallees.length > requested,
          }
        }
        default:
          throw new Error(`unexpected operation ${String(request.operation)}`)
      }
    }
  }

  it('uses the caller-clamped limit for context related queries and the merged list', async () => {
    const root = await workspace({ 'app.ts': 'export function main() {}\n' })
    const ctx = await mount(root, contextAnswer(root), { defaultLimit: 3, maxLimit: 5 })
    const owner = await agent(ctx, root)
    const cases = [
      { args: {}, expectedLimit: 3, names: ['caller1', 'callee1', 'callee2'] },
      { args: { limit: 2 }, expectedLimit: 2, names: ['caller1', 'callee1'] },
      { args: { limit: 4 }, expectedLimit: 4, names: ['caller1', 'callee1', 'callee2', 'callee3'] },
      { args: { limit: 99 }, expectedLimit: 5, names: ['caller1', 'callee1', 'callee2', 'callee3', 'callee4'] },
    ]
    for (const entry of cases) {
      seen.length = 0
      const value = valueOf(await call(ctx, owner, { operation: 'context', task: 'main', ...entry.args }, `limit-${entry.expectedLimit}`))
      const relatedRequests = seen.filter(request => request.operation === 'callers' || request.operation === 'callees')
      expect(relatedRequests).toHaveLength(2)
      expect(relatedRequests.map(request => request.limit)).toEqual([entry.expectedLimit, entry.expectedLimit])
      expect(relatedRequests.map(request => request.operation)).toEqual(['callers', 'callees'])
      expect((value.related as Any[]).map(item => item.name)).toEqual(entry.names)
    }
  })

  it('reports the caller-clamped related total when the output budget trims the list', async () => {
    const root = await workspace({ 'app.ts': 'export function main() {}\n' })
    const ctx = await mount(root, contextAnswer(root), {
      defaultLimit: 3, maxLimit: 5, outputBudgetRenderChars: 1, outputBudgetJsonChars: 1,
    })
    const owner = await agent(ctx, root)
    const value = valueOf(await call(ctx, owner, { operation: 'context', task: 'main', limit: 2 }, 'related-budget'))
    expect(value.truncated_by).toBe('budget')
    expect(value.related_total).toBe(2)
    expect(value.related_truncated).toBe(true)
    expect(value.related.length).toBeLessThan(2)
    expect((value.related as Any[])[0]!.name).toBe('caller1')
  })

  const widgetNodes = [
    graphNode({ id: CodegraphNodeId('class:Widget'), kind: 'class', name: 'Widget', qualifiedName: 'Widget', filePath: 'src/widget.ts', startLine: 1, endLine: 1 }),
    graphNode({ id: CodegraphNodeId('fn:makeWidget'), name: 'makeWidget', qualifiedName: 'makeWidget', filePath: 'src/make.ts', startLine: 1, endLine: 1 }),
    graphNode({ id: CodegraphNodeId('class:Helper'), kind: 'class', name: 'Helper', qualifiedName: 'Helper', filePath: 'src/helper.py', language: 'python', startLine: 1, endLine: 2 }),
  ]
  const widgetFiles = {
    'src/widget.ts': 'export class Widget {}\n',
    'src/make.ts': 'export function makeWidget() {}\n',
    'src/helper.py': 'class Helper:\n    pass\n',
  }
  function exploreAnswer(root: string): Answer {
    return request => {
      if (request.operation === 'status') return healthyStatus(root)
      if (request.operation !== 'search') throw new Error(`unexpected operation ${String(request.operation)}`)
      const nodes = widgetNodes.filter(node => (request.kind === undefined || node.kind === request.kind)
        && (request.language === undefined || node.language === request.language))
      return { kind: 'search', nodes, total: nodes.length, truncated: false }
    }
  }

  it('forwards explore kind and language to the search without inventing absent filters', async () => {
    const root = await workspace(widgetFiles)
    const ctx = await mount(root, exploreAnswer(root))
    const owner = await agent(ctx, root)

    seen.length = 0
    const filtered = valueOf(await call(ctx, owner, {
      operation: 'explore', query: 'Widget', kind: 'class', language: 'typescript', path: 'src', limit: 2,
    }, 'explore-filtered'))
    const filteredRequest = seen.find(request => request.operation === 'search')
    expect(filteredRequest).toMatchObject({ query: 'Widget', path: 'src', kind: 'class', language: 'typescript', limit: 2 })
    expect(filtered.total).toBe(1)
    expect(filtered.files_total).toBe(1)
    expect(filtered.files_truncated).toBe(false)
    expect((filtered.files as Any[]).map(file => file.path)).toEqual(['src/widget.ts'])
    expect((filtered.files as Any[])[0]!.symbols.map((symbol: Any) => symbol.name)).toEqual(['Widget'])

    seen.length = 0
    const unfiltered = valueOf(await call(ctx, owner, { operation: 'explore', query: 'Widget' }, 'explore-plain'))
    const unfilteredRequest = seen.find(request => request.operation === 'search') as Any
    expect(unfilteredRequest).toMatchObject({ query: 'Widget' })
    expect(Object.hasOwn(unfilteredRequest, 'kind')).toBe(false)
    expect(Object.hasOwn(unfilteredRequest, 'language')).toBe(false)
    expect(unfiltered.total).toBe(3)

    seen.length = 0
    const none = valueOf(await call(ctx, owner, { operation: 'explore', query: 'Widget', language: 'rust' }, 'explore-none'))
    expect(seen.find(request => request.operation === 'search')).toMatchObject({ query: 'Widget', language: 'rust' })
    expect(none.total).toBe(0)
    expect(none.files).toEqual([])
    expect(none.files_total).toBe(0)
  })

  it('rejects unknown and wrongly typed query parameters before dispatch', async () => {
    const root = await workspace(widgetFiles)
    const ctx = await mount(root, exploreAnswer(root))
    const owner = await agent(ctx, root)
    seen.length = 0
    const unknown = await call(ctx, owner, { operation: 'explore', query: 'Widget', related_limit: 4 }, 'unknown-param')
    expect(unknown.isError).toBe(true)
    const badKind = await call(ctx, owner, { operation: 'explore', query: 'Widget', kind: 42 }, 'bad-kind')
    expect(badKind.isError).toBe(true)
    const badLanguage = await call(ctx, owner, { operation: 'explore', query: 'Widget', language: false }, 'bad-language')
    expect(badLanguage.isError).toBe(true)
    const badLimit = await call(ctx, owner, { operation: 'explore', query: 'Widget', limit: '2' }, 'bad-limit')
    expect(badLimit.isError).toBe(true)
    expect(seen.filter(request => request.operation === 'search')).toHaveLength(0)
  })
})
