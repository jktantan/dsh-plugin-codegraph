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
import Codegraph, { CodegraphIndexerId, CodegraphNodeId, CodegraphStoreId, resolveWorkspaceStoreDir, scopeForRoots } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphConfigResult, CodegraphNode, CodegraphRequest, CodegraphStoreProvider } from '@jktantan/dsh-plugin-codegraph-service'
import * as ToolCodegraph from '../src/index.ts'
import { renderCodegraph } from '../src/render.ts'
import type { CodegraphToolValue } from '../src/schema.ts'

type ToolResult = Awaited<ReturnType<Context['tools']['execute']>>['results'][number]['result']

function node(overrides: Partial<CodegraphNode> = {}): CodegraphNode {
  return {
    id: CodegraphNodeId('method:setHost'),
    kind: 'method',
    name: 'setHost',
    qualifiedName: 'com.acme.App.setHost',
    filePath: 'src/main/java/com/acme/App.java',
    language: 'java',
    startLine: 5,
    endLine: 7,
    startColumn: 2,
    endColumn: 3,
    isExported: true,
    isAsync: false,
    isStatic: false,
    isAbstract: false,
    decorators: ['Value'],
    typeParameters: [],
    updatedAt: 1,
    ...overrides,
  }
}

const JAVA = node()
const KEY = node({
  id: CodegraphNodeId('config-key:"app.server.host"'),
  kind: 'config_key',
  name: 'app.server.host',
  qualifiedName: 'app.server.host',
  filePath: 'src/main/resources/application.yml',
  language: 'yaml',
  startLine: 4,
  endLine: 4,
  startColumn: 4,
  endColumn: 20,
  decorators: [],
})

const CONFIG: CodegraphConfigResult = {
  kind: 'config',
  available: true,
  coverage: 'partial',
  key: 'app',
  path: './src/',
  sources: [{
    path: 'src/main/resources/application.yml',
    origins: [{ kind: 'start' }, { kind: 'import', declaredBy: { filePath: 'src/main/resources/extra.yml', line: 3, column: 4 } }],
    status: 'partial',
  }],
  totalSources: 1,
  sourcesTruncated: false,
  keys: [{
    key: 'app.server.host',
    node: KEY,
    definitions: [{ filePath: 'src/main/resources/application.yml', line: 4, column: 4, document: 0, fileProfile: 'dev', onProfile: ['local'] }],
    bindings: [{
      source: JAVA, filePath: 'src/main/java/com/acme/App.java', line: 4, column: 2,
      bindingKind: 'value', match: 'exact', lookup: 'app.server.host',
    }],
  }],
  totalKeys: 1,
  truncated: false,
  unmatchedReferences: [{
    source: JAVA, filePath: 'src/main/java/com/acme/App.java', line: 10, column: 2,
    bindingKind: 'configuration-properties', lookup: 'app.missing',
  }],
  totalUnmatchedReferences: 1,
  unmatchedReferencesTruncated: false,
  gaps: [{ kind: 'yaml_parse_error', filePath: 'src/main/resources/application.yml', line: 9, column: 0, detail: 'YAML parse failed' }],
  totalGaps: 1,
  gapsTruncated: false,
}

const EMPTY: CodegraphConfigResult = {
  kind: 'config', available: true, coverage: 'complete',
  sources: [], totalSources: 0, sourcesTruncated: false,
  keys: [], totalKeys: 0, truncated: false,
  unmatchedReferences: [], totalUnmatchedReferences: 0, unmatchedReferencesTruncated: false,
  gaps: [], totalGaps: 0, gapsTruncated: false,
}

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

let active: Context | undefined
afterEach(async () => {
  await active?.fiber.dispose()
  active = undefined
})

async function mount(answer: (request: CodegraphRequest) => unknown = () => CONFIG) {
  const rawRoot = '/repo'
  const root = scopeForRoots([rawRoot], resolveWorkspaceStoreDir(process.env)).roots[0]!
  const seen: CodegraphRequest[] = []
  const ctx = new Context()
  active = ctx
  await ctx.plugin(SessionDataService, [])
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: rawRoot })
  await ctx.plugin(Codegraph)
  const store: CodegraphStoreProvider = {
    id: CodegraphStoreId('config-stub'),
    indexes: () => Promise.resolve(true),
    query: ((request: CodegraphRequest) => {
      seen.push(request)
      return Promise.resolve(answer(request))
    }) as CodegraphStoreProvider['query'],
  }
  ctx.codegraph.registerStore(store)
  ctx.codegraph.registerIndexer({
    id: CodegraphIndexerId('config-stub-indexer'),
    canIndex: () => Promise.resolve(true),
    index: target => {
      const projectRoot = typeof target === 'string' ? target : target.roots[0]!
      return Promise.resolve({
        projectRoot, filesIndexed: 0, filesSkipped: 0, filesMinified: 0, filesReused: 0,
        nodeCount: 0, edgeCount: 0, unresolvedCount: 0, unresolvedLikelyInternalCount: 0, languages: [],
      })
    },
  })
  await ctx.plugin(ToolCodegraph, { updateCheck: false, activityPersistence: false })
  const id = SessionId('config-unit')
  const scope = ctx.plugin(() => {})
  const value: Agent = {
    id, options: {}, session: fakeSession(id, rawRoot),
    model: {} as Agent['model'], inbox: {} as Agent['inbox'], status: 'idle', ctx: scope.ctx,
    followup: () => {}, steer: () => {}, inject: () => {}, send: () => {}, wake: () => {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal), whenIdle: () => Promise.resolve(),
  }
  ctx.agents.enter(value)
  await ctx.agents.announce(value, 'startup')
  return { ctx, owner: value, seen, root }
}

async function call(ctx: Context, owner: Agent, args: Record<string, unknown>, id = 'config-call'): Promise<ToolResult> {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId(id), name: 'codegraph', arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    agent: owner,
  })
  const result = batch.results[0]?.result
  if (result === undefined) throw new Error('codegraph produced no result')
  return result
}

function text(result: ToolResult): string {
  return result.content.map(block => block.type === 'text' ? block.text ?? '' : '').join('')
}

function value(result: ToolResult): Record<string, any> {
  expect(result.isError).toBe(false)
  return result.value as Record<string, any>
}

describe('config through the model-facing codegraph tool', () => {
  it('accepts config/key/path, forwards filters, projects snake_case and renders definitions without values', async () => {
    const { ctx, owner, seen, root } = await mount()
    const result = await call(ctx, owner, { operation: 'config', key: 'app', path: './src/', limit: 7 })
    const forwarded = seen.filter(request => request.operation === 'config')
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).toMatchObject({ operation: 'config', projectRoot: root, key: 'app', path: './src/', limit: 7 })
    const projected = value(result)
    expect(projected).toMatchObject({
      operation: 'config', project_path: root, available: true, coverage: 'partial',
      sources: [{ path: 'src/main/resources/application.yml', status: 'partial', origins: [
        { kind: 'start' },
        { kind: 'import', declared_by: { path: 'src/main/resources/extra.yml', line: 3, column: 4 } },
      ] }],
      total_sources: 1, sources_truncated: false,
      total_keys: 1, truncated: false,
      total_unmatched_references: 1, unmatched_references_truncated: false,
      total_gaps: 1, gaps_truncated: false,
    })
    expect(projected.sources[0].origins[0]).not.toHaveProperty('declared_by')
    expect(projected.keys[0]).toMatchObject({
      key: 'app.server.host',
      node: { name: 'app.server.host', kind: 'config_key', path: 'src/main/resources/application.yml', language: 'yaml' },
      definitions: [{ path: 'src/main/resources/application.yml', line: 4, column: 4, document: 0, file_profile: 'dev', on_profile: ['local'] }],
      bindings: [{
        source: { name: 'setHost', qualified_name: 'com.acme.App.setHost', path: 'src/main/java/com/acme/App.java', line: 5 },
        path: 'src/main/java/com/acme/App.java', line: 4, column: 2, binding_kind: 'value', match: 'exact', lookup: 'app.server.host',
      }],
    })
    expect(projected.unmatched_references).toEqual([{
      source: expect.objectContaining({ name: 'setHost', path: 'src/main/java/com/acme/App.java' }),
      path: 'src/main/java/com/acme/App.java', line: 10, column: 2,
      binding_kind: 'configuration-properties', lookup: 'app.missing',
    }])
    expect(projected.gaps).toEqual([{
      kind: 'yaml_parse_error', path: 'src/main/resources/application.yml', line: 9, column: 0, detail: 'YAML parse failed',
    }])
    const rendered = text(result)
    expect(rendered).toContain(`Spring configuration facts for ${root} key starting at app under ./src/:`)
    expect(rendered).toContain('Coverage: partial.')
    expect(rendered).toContain('app.server.host')
    expect(rendered).toContain('defined at src/main/resources/application.yml:4:4 (document 0; profile dev; on-profile local)')
    expect(rendered).toContain('← src/main/java/com/acme/App.java:4:2 setHost [value, exact app.server.host]')
    expect(rendered).toContain('app.missing')
    expect(rendered).toContain('[yaml_parse_error]')
    // The value must never be exposed by the renderer or projection.
    expect(JSON.stringify(projected)).not.toContain('spring.datasource.password')
  })

  it('defaults limit to 20 and clamps an oversized limit to the configured maximum', async () => {
    const { ctx, owner, seen } = await mount(() => EMPTY)
    value(await call(ctx, owner, { operation: 'config' }, 'config-default'))
    value(await call(ctx, owner, { operation: 'config', limit: 500 }, 'config-over'))
    expect(seen.filter(request => request.operation === 'config').map(request => (request as { limit?: number }).limit)).toEqual([20, 200])
  })

  it.each([0, -1, 1.5, Number.NaN])('rejects an invalid limit %s before querying the store', async (limit) => {
    const { ctx, owner, seen } = await mount()
    const result = await call(ctx, owner, { operation: 'config', limit })
    expect(result.isError).toBe(true)
    expect(seen).toEqual([])
  })

  it('rejects an unknown argument through the tool schema', async () => {
    const { ctx, owner, seen } = await mount()
    const result = await call(ctx, owner, { operation: 'config', bogus: true })
    expect(result.isError).toBe(true)
    expect(seen).toEqual([])
  })

  it('renders an unavailable old graph as not indexed, not as an empty configuration', () => {
    const unavailable: CodegraphConfigResult = {
      kind: 'config', available: false, reason: 'config-not-indexed',
      sources: [], totalSources: 0, sourcesTruncated: false,
      keys: [], totalKeys: 0, truncated: false,
      unmatchedReferences: [], totalUnmatchedReferences: 0, unmatchedReferencesTruncated: false,
      gaps: [], totalGaps: 0, gapsTruncated: false,
    }
    const rendered = renderCodegraph({
      operation: 'config', project_path: '/repo', available: false, reason: 'config-not-indexed',
      sources: [], total_sources: 0, sources_truncated: false,
      keys: [], total_keys: 0, truncated: false,
      unmatched_references: [], total_unmatched_references: 0, unmatched_references_truncated: false,
      gaps: [], total_gaps: 0, gaps_truncated: false,
    } as unknown as CodegraphToolValue)
    expect(rendered).toContain('Spring configuration facts are not indexed for /repo.')
    expect(rendered).toContain('codegraph_index')
    expect(rendered).not.toContain('no configuration keys matched')
    expect(rendered).not.toContain('(none)')
    // The source result's shape above is the same projection input.
    expect(unavailable.available).toBe(false)
  })

  it('renders an indexed but empty configuration distinctly from an unavailable one', () => {
    const rendered = renderCodegraph({
      operation: 'config', project_path: '/repo', available: true, coverage: 'complete',
      sources: [], total_sources: 0, sources_truncated: false,
      keys: [], total_keys: 0, truncated: false,
      unmatched_references: [], total_unmatched_references: 0, unmatched_references_truncated: false,
      gaps: [], total_gaps: 0, gaps_truncated: false,
    } as unknown as CodegraphToolValue)
    expect(rendered).toContain('Coverage: complete.')
    expect(rendered).toContain('(no configuration sources matched)')
    expect(rendered).toContain('(no configuration keys matched)')
    expect(rendered).not.toContain('are not indexed')
  })

  it('reports graph-wide missing gaps for a filtered partial page and truncation counts', () => {
    const rendered = renderCodegraph({
      operation: 'config', project_path: '/repo', available: true, coverage: 'partial', key: 'app',
      sources: [{ path: 'src/main/resources/application.yml', origins: [{ kind: 'start' }], status: 'partial' }],
      total_sources: 2, sources_truncated: true,
      keys: [{
        key: 'app.server.host',
        node: { name: 'app.server.host', qualified_name: 'app.server.host', kind: 'config_key', path: 'src/main/resources/application.yml', line: 4, end_line: 4, language: 'yaml', exported: true },
        definitions: [], bindings: [],
      }],
      total_keys: 5, truncated: true,
      unmatched_references: [], total_unmatched_references: 0, unmatched_references_truncated: false,
      gaps: [], total_gaps: 3, gaps_truncated: true,
    } as unknown as CodegraphToolValue)
    expect(rendered).toContain('Sources (1 of 2 shown):')
    expect(rendered).toContain('Configuration keys (1 of 5 shown):')
    expect(rendered).toContain('Config extraction gaps (0 of 3 shown):')
    expect(rendered).toContain('none shown; 3 gaps exist in the graph outside this filter or page')
    // Filtering does not hide the fact that the whole graph has gaps.
    expect(rendered).toContain('Coverage: partial.')
  })
})

