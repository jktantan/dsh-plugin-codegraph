// Proves the three-package seam works as an assembled application, not just as units: a cordis.yml
// booted through the real Loader mounts the Service Definition, the SQLite store, and this tool,
// and the model-facing `codegraph` tool answers real operations from real unified graphs (and legacy v4 fixtures) on disk.
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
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
import Codegraph, { resolveWorkspaceStoreDir, rootId, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import * as FsLocal from '@deepseek-ai/dsh-fs-local'
import * as CodegraphSqlite from '@jktantan/dsh-plugin-codegraph-sqlite'
import * as CodegraphTreeSitter from '@jktantan/dsh-plugin-codegraph-tree-sitter'
import * as ToolCodegraph from '@jktantan/dsh-plugin-codegraph-tool'
import { seedProject } from '../../sqlite/tests/fixture.ts'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  // A recursive remove walks the tree and then rmdirs; an indexer finishing its own write in
  // that window makes the final rmdir fail with ENOTEMPTY. Node's rm retries exactly these
  // transient codes, which is the documented way to make test cleanup coexist with a quiescing
  // background job.
  if (root !== undefined) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  root = undefined
})

const APP_SOURCE = [
  'export function main() {',
  '  helper()',
  '  helper()',
  '}',
].join('\n')

/** A two-file project whose graph records one caller, one callee, and one unreferenced symbol. */
const SEED = {
  nodes: [
    { id: 'file:src/app.ts', kind: 'file', name: 'app.ts', qualifiedName: 'src/app.ts', filePath: 'src/app.ts', startLine: 1, endLine: 4 },
    { id: 'fn:main', kind: 'function', name: 'main', filePath: 'src/app.ts', startLine: 1, endLine: 4, signature: '()', isExported: true },
    { id: 'fn:helper', kind: 'function', name: 'helper', filePath: 'src/util.ts', startLine: 2, endLine: 4, signature: '(): void', isExported: true, docstring: 'Does the work.' },
    { id: 'import:helper', kind: 'import', name: 'helper', filePath: 'src/app.ts', startLine: 1, endLine: 1 },
    { id: 'fn:orphan', kind: 'function', name: 'orphan', filePath: 'src/util.ts', startLine: 8, endLine: 9 },
  ],
  edges: [
    { source: 'file:src/app.ts', target: 'fn:main', kind: 'contains' },
    { source: 'fn:main', target: 'fn:helper', kind: 'calls', line: 2 },
    { source: 'fn:main', target: 'fn:helper', kind: 'calls', line: 3 },
  ],
  files: [
    { path: 'src/app.ts', nodeCount: 2, text: APP_SOURCE },
    { path: 'src/util.ts', nodeCount: 2, text: 'export function helper(): void {}\n' },
  ],
}

/** A Session face with identity, workspace, and an empty committed log for prompt projection reads. */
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

function agent(ctx: Context, cwd: string): Agent {
  const scope = ctx.plugin(() => {})
  const id = SessionId('codegraph-loader-agent')
  const session = fakeSession(id, cwd)
  const value: Agent = {
    id,
    options: {},
    session,
    model: {} as Agent['model'],
    inbox: {} as Agent['inbox'],
    status: 'idle',
    ctx: scope.ctx,
    followup: () => {},
    steer: () => {},
    inject: () => {},
    send: () => {},
    wake: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  ctx.agents.enter(value)
  return value
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** The unified graph scope a single-root session resolves to under the default store. */
function graphScope(root: string) {
  const scope = scopeForRoots([root], resolveWorkspaceStoreDir(process.env))
  const normalized = scope.roots[0]!
  const id = rootId(normalized)
  const label = normalized.split('/').filter(Boolean).pop() ?? normalized
  return { scope, normalized, id, label, paths: workspaceGraphPaths(scope.storeDir, scope.graphId) }
}

/** The rendered status text for a scope with no graph yet. */
function missingStatusText(root: string): string {
  const target = graphScope(root)
  return [
    `Workspace graph ${target.scope.graphId} (1 roots, 0 indexed):`,
    `  - ${target.label} (${target.id}) [unindexed] ${target.normalized}`,
    '',
    `No index for \`${target.normalized}\`. Run codegraph_index to build one.`,
  ].join('\n')
}

/**
 * Boot a cordis.yml mounting the whole seam over a seeded project.
 * @param projectRoot - the seeded project the filesystem and store resolve against.
 * @param toolConfigLines - YAML lines nested under the tool's `config:` key.
 * @returns the booted context.
 */
async function boot(projectRoot: string, toolConfigLines: readonly string[] = []): Promise<Context> {
  const configPath = join(projectRoot, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session-data'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-registry-native'",
    "- name: '@deepseek-ai/dsh-fs-local'",
    '  config:',
    `    cwd: ${JSON.stringify(projectRoot)}`,
    "- name: '@jktantan/dsh-plugin-codegraph-service'",
    "- name: '@jktantan/dsh-plugin-codegraph-sqlite'",
    "- name: '@jktantan/dsh-plugin-codegraph-tool'",
    '  config:',
    '    activityPersistence: false',
    ...toolConfigLines,
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = `${pathToFileURL(projectRoot).href}/`
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session-data', SessionDataService],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-registry-native', NativeToolRegistry],
    ['@deepseek-ai/dsh-fs-local', FsLocal],
    ['@jktantan/dsh-plugin-codegraph-service', Codegraph],
    ['@jktantan/dsh-plugin-codegraph-sqlite', CodegraphSqlite],
    ['@jktantan/dsh-plugin-codegraph-tool', ToolCodegraph],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

async function call(ctx: Context, owner: Agent, args: Record<string, unknown>, id = 'call') {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId(id), name: 'codegraph', arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    agent: owner,
  })
  const [outcome] = batch.results
  if (outcome === undefined) throw new Error('tool codegraph produced no result')
  return outcome.result
}

async function callIndexTool(ctx: Context, owner: Agent) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId('index'), name: 'codegraph_index', arguments: '{}' }],
    signal: new AbortController().signal,
    agent: owner,
  })
  const [outcome] = batch.results
  if (outcome === undefined) throw new Error('tool codegraph_index produced no result')
  return outcome.result
}

describe('tool-codegraph real Loader composition through cordis.yml', () => {
  it('answers structural questions from a graph on disk', async () => {
    root = await seedProject(SEED)
    const ctx = await boot(root)
    const owner = agent(ctx, root)

    const status = await call(ctx, owner, { operation: 'status' }, 'status')
    expect(status.isError).toBe(false)
    expect(resultText(status)).toContain('2 files, 5 symbols, 3 relationships')

    const callers = await call(ctx, owner, { operation: 'callers', symbol: 'helper' }, 'callers')
    expect(callers.isError).toBe(false)
    // Two call sites collapse into ONE caller carrying the repeat count.
    expect(resultText(callers)).toContain('src/app.ts:1  function main')
    expect(resultText(callers)).toContain('×2')
    expect(resultText(callers)).toContain('Callers of helper (1)')

    const callees = await call(ctx, owner, { operation: 'callees', symbol: 'main' }, 'callees')
    expect(resultText(callees)).toContain('src/util.ts:2  function helper')

    const none = await call(ctx, owner, { operation: 'callers', symbol: 'orphan' }, 'none')
    expect(none.isError).toBe(false)
    expect(resultText(none)).toContain('none in the index')
  }, 30_000)

  it('resolves a name to its declaration rather than its import', async () => {
    root = await seedProject(SEED)
    const ctx = await boot(root)
    const owner = agent(ctx, root)

    const result = await call(ctx, owner, { operation: 'node', symbol: 'helper' })
    expect(result.isError).toBe(false)
    const text = resultText(result)
    // `import:helper` shares the name exactly; declaration ranking must still win.
    expect(text).toContain('src/util.ts:2  function helper')
    expect(text).toContain('Does the work.')
  }, 30_000)

  it('reads source through ctx.fs for the composed operations', async () => {
    root = await seedProject(SEED)
    const ctx = await boot(root)
    const owner = agent(ctx, root)

    const result = await call(ctx, owner, { operation: 'explore', query: 'main' })
    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('export function main() {')
  }, 30_000)

  it('traces a call path and reports when none exists', async () => {
    root = await seedProject(SEED)
    const ctx = await boot(root)
    const owner = agent(ctx, root)

    const found = await call(ctx, owner, { operation: 'trace', from: 'main', to: 'helper' }, 'trace-found')
    expect(resultText(found)).toContain('1 path from main to helper')

    const missing = await call(ctx, owner, { operation: 'trace', from: 'helper', to: 'main' }, 'trace-missing')
    expect(missing.isError).toBe(false)
    expect(resultText(missing)).toContain('No call path from helper to main')
  }, 30_000)

  it('honors a cordis.yml result limit on the model-facing answer', async () => {
    root = await seedProject(SEED)
    const ctx = await boot(root, ['    defaultLimit: 1', '    maxLimit: 1'])
    const owner = agent(ctx, root)

    const result = await call(ctx, owner, { operation: 'search', query: 'helper', limit: 50 })
    // The model asked for 50; the deployment's cap decides, and the answer says it was capped.
    expect(resultText(result)).toContain('(1 of 2 shown)')
  }, 30_000)

  it('answers status honestly rather than failing when no store indexes the requested project', async () => {
    root = await seedProject(SEED)
    const ctx = await boot(root)
    const owner = agent(ctx, root)

    const result = await call(ctx, owner, { operation: 'status', project_path: '/nonexistent/project' })
    expect(result.isError).toBe(false)
    expect(resultText(result)).toBe(missingStatusText('/nonexistent/project'))
  }, 30_000)

  it('fails loud on every other operation when no store indexes the requested project', async () => {
    root = await seedProject(SEED)
    const ctx = await boot(root)
    const owner = agent(ctx, root)

    const result = await call(ctx, owner, { operation: 'search', query: 'main', project_path: '/nonexistent/project' })
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain(`the code graph "${graphScope('/nonexistent/project').scope.graphId}" has not been indexed`)
  }, 30_000)
})

/**
 * Boot a cordis.yml mounting the whole seam PLUS the self-built tree-sitter indexer, over a fresh
 * workspace with real source on disk (no pre-seeded graph).
 * @param projectRoot - the fresh workspace the filesystem, indexer, and store all resolve against.
 * @returns the booted context.
 */
async function bootWithIndexer(projectRoot: string): Promise<Context> {
  const configPath = join(projectRoot, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session-data'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-registry-native'",
    "- name: '@deepseek-ai/dsh-fs-local'",
    '  config:',
    `    cwd: ${JSON.stringify(projectRoot)}`,
    "- name: '@jktantan/dsh-plugin-codegraph-service'",
    "- name: '@jktantan/dsh-plugin-codegraph-sqlite'",
    "- name: '@jktantan/dsh-plugin-codegraph-tree-sitter'",
    '  config:',
    '    watch: false', // this test exercises Loader composition, not live watching
    // The test drives `codegraph_index` by hand; a session-start build racing it for the same index
    // files is not what this composition is being asked about, so automatic indexing is disabled.
    '    autoIndexOnSession: false',
    "- name: '@jktantan/dsh-plugin-codegraph-tool'",
    '  config:',
    '    activityPersistence: false',
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = `${pathToFileURL(projectRoot).href}/`
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session-data', SessionDataService],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-registry-native', NativeToolRegistry],
    ['@deepseek-ai/dsh-fs-local', FsLocal],
    ['@jktantan/dsh-plugin-codegraph-service', Codegraph],
    ['@jktantan/dsh-plugin-codegraph-sqlite', CodegraphSqlite],
    ['@jktantan/dsh-plugin-codegraph-tree-sitter', CodegraphTreeSitter],
    ['@jktantan/dsh-plugin-codegraph-tool', ToolCodegraph],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

describe('codegraph_index real Loader composition through cordis.yml', () => {
  it('builds a real unified codegraph.db in the workspace store from source on disk, then answers a query', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tool-codegraph-index-'))
    await writeFile(join(root, 'app.ts'), [
      'export function main() {',
      '  helper()',
      '}',
      'export function helper() {}',
      '',
    ].join('\n'))
    const ctx = await bootWithIndexer(root)
    const owner = agent(ctx, root)
    const databasePath = graphScope(root).paths.database

    const before = await call(ctx, owner, { operation: 'status' }, 'before')
    expect(before.isError).toBe(false)
    expect(resultText(before)).toBe(missingStatusText(root))
    await expect(access(databasePath)).rejects.toThrow()

    const indexBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('index'), name: 'codegraph_index', arguments: '{}' }],
      signal: new AbortController().signal,
      agent: owner,
    })
    const indexOutcome = indexBatch.results[0]
    if (indexOutcome === undefined) throw new Error('tool codegraph_index produced no result')
    const indexResult = indexOutcome.result
    expect(indexResult.isError).toBe(false)
    expect(resultText(indexResult)).toContain('files indexed')

    // The tool answered from an on-disk write, not merely an in-memory report: the real file is there.
    await expect(access(databasePath)).resolves.toBeUndefined()

    const after = await call(ctx, owner, { operation: 'status' }, 'after')
    expect(after.isError).toBe(false)
    expect(resultText(after)).toMatch(/^Index for .*\n1 files, \d+ symbols, \d+ relationships\./m)

    const search = await call(ctx, owner, { operation: 'search', query: 'helper' }, 'search')
    expect(resultText(search)).toContain('function helper')
  }, 30_000)

  it('reports modified and deleted files through real tool freshness, then clears them on reindex', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-tool-codegraph-freshness-'))
    await writeFile(join(root, 'app.ts'), [
      'export function main() {',
      '  helper()',
      '}',
      'export function helper() {}',
      '',
    ].join('\n'))
    const ctx = await bootWithIndexer(root)
    const owner = agent(ctx, root)
    const initialIndex = await callIndexTool(ctx, owner)
    expect(initialIndex.isError).toBe(false)

    const fresh = await call(ctx, owner, { operation: 'search', query: 'helper' }, 'fresh')
    expect(fresh.isError ? undefined : fresh.value).toMatchObject({ operation: 'search' })
    expect(fresh.isError ? undefined : fresh.value).not.toHaveProperty('freshness')
    expect(resultText(fresh)).not.toContain('[graph freshness]')
    const statusBefore = await call(ctx, owner, { operation: 'status' }, 'status-before')
    expect(statusBefore.isError ? undefined : statusBefore.value).toMatchObject({
      operation: 'status', stale_file_count: 0, stale_file_count_truncated: false,
    })
    const indexedAtBefore = statusBefore.isError
      ? undefined
      : (statusBefore.value as { indexed_at: number | null }).indexed_at
    expect(indexedAtBefore).toEqual(expect.any(Number))

    await writeFile(join(root, 'app.ts'), 'export function main() { helper() }\nexport function helper() { return 2 }\n')
    const modified = await call(ctx, owner, { operation: 'search', query: 'helper' }, 'modified')
    expect(modified.isError ? undefined : modified.value).toMatchObject({
      operation: 'search', freshness: { stale_files: 1, stale_files_truncated: false },
    })
    expect(resultText(modified)).toContain('[graph freshness] 1 indexed file changed on disk or went missing since indexing.')

    await new Promise(resolve => setTimeout(resolve, 15))
    const reindexed = await callIndexTool(ctx, owner)
    expect(reindexed.isError).toBe(false)
    const refreshed = await call(ctx, owner, { operation: 'search', query: 'helper' }, 'refreshed')
    expect(refreshed.isError ? undefined : refreshed.value).toMatchObject({ operation: 'search' })
    expect(refreshed.isError ? undefined : refreshed.value).not.toHaveProperty('freshness')
    expect(resultText(refreshed)).not.toContain('[graph freshness]')
    const statusAfter = await call(ctx, owner, { operation: 'status' }, 'status-after')
    const indexedAtAfter = statusAfter.isError
      ? undefined
      : (statusAfter.value as { indexed_at: number | null }).indexed_at
    expect(indexedAtAfter).toEqual(expect.any(Number))
    expect(indexedAtAfter as number).toBeGreaterThan(indexedAtBefore as number)

    await rm(join(root, 'app.ts'))
    const deleted = await call(ctx, owner, { operation: 'search', query: 'helper' }, 'deleted')
    expect(deleted.isError ? undefined : deleted.value).toMatchObject({
      operation: 'search', freshness: { stale_files: 1, stale_files_truncated: false },
    })
    expect(resultText(deleted)).toContain('[graph freshness] 1 indexed file changed on disk or went missing since indexing.')
    const reindexedAfterDelete = await callIndexTool(ctx, owner)
    expect(reindexedAfterDelete.isError).toBe(false)
    expect(resultText(reindexedAfterDelete)).toContain('0 files indexed')
    const afterDelete = await call(ctx, owner, { operation: 'search', query: 'helper' }, 'after-delete')
    expect(afterDelete.isError ? undefined : afterDelete.value).toMatchObject({ operation: 'search' })
    expect(afterDelete.isError ? undefined : afterDelete.value).not.toHaveProperty('freshness')
    const finalStatus = await call(ctx, owner, { operation: 'status' }, 'final-status')
    expect(finalStatus.isError ? undefined : finalStatus.value).toMatchObject({
      operation: 'status', stale_file_count: 0, stale_file_count_truncated: false,
    })
  }, 30_000)
})
