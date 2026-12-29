/**
 * The human `/codegraph` slash command.
 *
 * The model-facing tools answer the same questions, but a person at the composer should not have to
 * spend a model turn asking "is this workspace indexed?". This command runs directly against
 * `ctx.codegraph` in the UI's command plane: nothing it returns becomes a model message or a token.
 *
 * Registered through conditional injection (`ctx.inject(['commands'], …)`) for the same reason the
 * panel routes are: the command registry is a host composition choice, and its absence must not hide
 * the tools this plugin also registers. `@deepseek-ai/dsh-commands` is deliberately not imported —
 * the service may be absent, so its public shape is mirrored structurally here.
 * @module @jktantan/dsh-plugin-codegraph-tool/command
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  CodegraphScope, CodegraphScopeInfo, CodegraphStatusResult,
} from '@jktantan/dsh-plugin-codegraph-service'
import { resolveWorkspaceStoreDir, rootId, rootLabels, scopeForRoots } from '@jktantan/dsh-plugin-codegraph-service'
import type { SessionScopeResolution } from '@jktantan/dsh-plugin-codegraph-service'
import { engineUsageText, engineValue } from './engine-usage.ts'
import {
  formatIndexedAt, readIndexFailureFileAt, readIndexStatusAt, readSidecarPaths,
  sessionIdOf, workspaceOf,
} from './status-hint.ts'
import { recordCommandRun } from './command-log.ts'

/** Command name, without the leading slash. */
export const COMMAND_NAME = 'codegraph'

/** One-line discovery copy the UI shows in its command list. */
export const COMMAND_DESCRIPTION = '查看或重建当前会话工作区的代码图谱索引'

/** Input syntax the UI shows after the command name. */
export const COMMAND_INPUT_HINT = '[status|index|files <pattern>]'

/** The usage line every rejection repeats, so one screen never offers half an answer. */
export const COMMAND_USAGE = `用法：/${COMMAND_NAME} ${COMMAND_INPUT_HINT}`

/** Files `files` lists at most: one screenful, not the whole index. */
const MAX_COMMAND_FILES = 10

/**
 * Branded identity of this definition, mirroring `CommandDefinitionId` from
 * `@deepseek-ai/dsh-commands/brand` without importing it.
 *
 * The registry treats the value as an opaque string; the local brand only keeps a plain string from
 * being passed where a stable definition identity is meant.
 */
export type CommandDefinitionId = string & { readonly __commandDefinitionId: 'CommandDefinitionId' }

/** Brand one plugin-namespaced command identity. */
function commandDefinitionId(value: string): CommandDefinitionId {
  return value as CommandDefinitionId
}

/** Stable identity, independent of the display name or the UI's per-run id. */
export const COMMAND_DEFINITION_ID = commandDefinitionId('@jktantan/dsh-plugin-codegraph/command/codegraph')

/** What a handler settles with; mirrors the registry's `success | error` result. */
export type CommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string }

/**
 * The invocation face a command handler receives, declared structurally — only the members this
 * command reads.
 */
export interface CommandInvocation {
  /** Everything after the command name, including its leading separator whitespace. */
  readonly rawInput: string
  /** The receiving agent: its session's id keys the prompt's command memory; its header names the workspace. */
  readonly agent?: {
    readonly id?: unknown
    readonly session?: {
      readonly id?: unknown
      readonly header?: { readonly cwd?: unknown; readonly origin?: unknown }
      readonly snapshotEvents?: () => readonly unknown[]
    }
  }
  /** UI request cancellation, forwarded to every graph call. */
  readonly signal?: AbortSignal
}

/** One command registration, as the registry's `register` takes it. */
export interface CommandDefinition {
  /** Stable plugin-namespaced identity. */
  readonly definitionId: CommandDefinitionId
  /** Lowercase command name, without the slash. */
  readonly name: string
  /** Discovery copy, shown in the UI's command list. */
  readonly description: string
  /** Input syntax shown after the name. */
  readonly input: { readonly hint: string }
  /**
   * Run the command against the receiving agent's workspace.
   * @param invocation - the accepted command line and its context.
   * @returns the settled result the UI renders.
   */
  readonly handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>
}

/** The command registry's registration surface, declared structurally. */
export interface CommandRegistry {
  /**
   * Register one command definition.
   * @param definition - discovery metadata and handler.
   * @returns the disposer unregistering it.
   */
  register(definition: CommandDefinition): () => void
}

/**
 * Register the `/codegraph` command when the host composition provides a command registry.
 * @param ctx - the plugin context (must carry `codegraph`; `commands` is optional).
 */
export function registerCommands(ctx: Context): void {
  try {
    ctx.inject(['commands'], child => {
      const commands = (child as Context & { commands: CommandRegistry }).commands
      child.effect(
        () => commands.register({
          definitionId: COMMAND_DEFINITION_ID,
          name: COMMAND_NAME,
          description: COMMAND_DESCRIPTION,
          input: { hint: COMMAND_INPUT_HINT },
          handler: invocation => runCommand(ctx, invocation),
        }),
        'codegraph: slash command',
      )
    })
  } catch (error) {
    console.warn('[codegraph] commands service unavailable; /codegraph is not registered:', error)
  }
}

/**
 * Parse and dispatch one invocation.
 *
 * A handler that throws makes the registry settle the command as an error from the thrown value
 * instead of from a result, so every expected failure is returned as `kind: 'error'` here; only a
 * defect escapes, and it still surfaces as the command's error.
 * @param ctx - the plugin context carrying `codegraph`.
 * @param invocation - the accepted command line and its context.
 * @returns the settled result.
 */
async function runCommand(ctx: Context, invocation: CommandInvocation): Promise<CommandResult> {
  const result = await dispatchCommand(ctx, invocation)
  // Remember the outcome for the prompt: the host logs a command but never projects it into the
  // model's messages, and the model is the next reader that cares (did the graph just change? did
  // the user already see an answer it cannot?). Recording here rather than inside each subcommand
  // keeps the four return paths from drifting.
  recordCommandRun(sessionIdOf(invocation.agent) ?? '', {
    input: invocation.rawInput.trim(),
    /* v8 ignore next -- every subcommand above returns a `text`; the fallback is the type's, not a path. */
    text: result.text ?? '',
    ok: result.kind === 'success',
    at: Date.now(),
  })
  return result
}

/**
 * Execute one parsed invocation, without recording it.
 * @param ctx - the plugin context carrying `codegraph`.
 * @param invocation - the accepted command line and its context.
 * @returns the settled result.
 */
/** A command target derived from the receiving session, never from a separate user flag. */
interface CommandTarget {
  readonly scope: CodegraphScope
}

interface CommandSessionScopeApi {
  pinnedSessionScope?(sessionId: string): SessionScopeResolution | undefined
  resolveSessionScope?(session: Record<string, unknown>): SessionScopeResolution
}

/**
 * Resolve the invocation's workspace the same way the model-facing tools do: a pinned multi-root
 * scope wins for this turn, otherwise the session is resolved against the workspace registry.
 * Anything unbound falls back to the session's cwd single-root v4 graph, preserving its exact path.
 */
function resolveCommandTarget(ctx: Context, invocation: CommandInvocation): CommandTarget | undefined {
  const root = workspaceOf(invocation.agent)
  if (root === undefined) return undefined
  const sessionId = sessionIdOf(invocation.agent)
  const session = invocation.agent?.session
  const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
  const codegraph = (typeof getter === 'function' ? getter.call(ctx, 'codegraph') : undefined) as CommandSessionScopeApi | undefined
  const fallback = (): CommandTarget => ({ scope: scopeForRoots([root], resolveWorkspaceStoreDir(process.env)) })
  if (sessionId === undefined || codegraph === undefined) return fallback()
  try {
    let resolution = codegraph.pinnedSessionScope?.(sessionId)
    if (resolution === undefined && typeof codegraph.resolveSessionScope === 'function' && typeof session?.snapshotEvents === 'function') {
      const input: Record<string, unknown> = { id: sessionId, cwd: root, session }
      const origin = session?.header?.origin
      if (origin === 'subagent' || origin === 'side' || origin === 'rewind') input['origin'] = origin
      const parentSession = (session?.header as { readonly parentSession?: unknown } | undefined)?.parentSession
      if (typeof parentSession === 'string') input['parentSession'] = parentSession
      resolution = codegraph.resolveSessionScope(input)
    }
    if (resolution !== undefined && resolution.reason !== 'too-large') return { scope: resolution.scope }
    if (resolution?.reason === 'too-large') return undefined
  } catch {
    // A scope lookup is advisory for a human command; fall back to the unambiguous cwd scope.
  }
  return fallback()
}

/**
 * Render the multi-root identity line and one coverage entry per root. Shared by status, index and
 * files so a person always sees which graph and roots an answer describes.
 */
function workspaceLines(scope: CodegraphScope, info?: CodegraphScopeInfo): string[] {
  const roots: readonly {
    rootId: string
    label: string
    path: string
    coverage: 'indexed' | 'unindexed' | 'unavailable'
    filesIndexed?: number
    unavailableReason?: string
  }[] = info?.roots ?? scope.roots.map(path => {
    const id = rootId(path)
    const labels = rootLabels([{ rootId: id, path }])
    return { rootId: id, label: labels.get(id) ?? path, path, coverage: 'unindexed' as const }
  })
  const lines = [`工作区图谱 ${scope.graphId}（${roots.length} 个根${info?.partial === true ? '，部分覆盖' : ''}）：`]
  for (const entry of roots) {
    const files = entry.coverage === 'indexed' && typeof entry.filesIndexed === 'number'
      ? `，${entry.filesIndexed} 文件`
      : ''
    const reason = entry.unavailableReason === undefined ? '' : `（${entry.unavailableReason}）`
    lines.push(`  - [${entry.label}] ${entry.path} <${entry.rootId}> [${entry.coverage}${files}]${reason}`)
  }
  if (info?.partial === true) {
    lines.push('注意：部分根未被索引或不可用；以上数字与遍历结果只是可用根的下界。')
  }
  return lines
}

async function dispatchCommand(ctx: Context, invocation: CommandInvocation): Promise<CommandResult> {
  const target = resolveCommandTarget(ctx, invocation)
  if (target === undefined) {
    return { kind: 'error', text: '这个命令需要会话工作区：请在一个绑定了工作区的会话里运行' }
  }
  const trimmed = invocation.rawInput.trim()
  // The registry keeps the separator whitespace in `rawInput`, so a bare `/codegraph` arrives as an
  // empty string (or spaces) and must still mean `status`.
  const [subcommand = 'status', ...rest] = trimmed === '' ? [] : trimmed.split(/\s+/u)
  try {
    switch (subcommand) {
      case 'status':
        return await statusCommand(ctx, target, invocation.signal)
      case 'index':
        return await indexCommand(ctx, target, invocation.signal)
      case 'files':
        return await filesCommand(ctx, target, rest.join(' '), invocation.signal)
      default:
        return { kind: 'error', text: `未知的子命令 "${subcommand}"。${COMMAND_USAGE}` }
    }
  } catch (error) {
    return { kind: 'error', text: String(error) }
  }
}

/**
 * Report the workspace's index at a glance, including why the last build failed when it did.
 *
 * `available` is asked first so "no index yet" is a helpful answer rather than the seam's
 * `CODEGRAPH_UNAVAILABLE` failure — the same distinction the `status` tool operation makes. The
 * failure sidecar is read beside it: the reason an index is missing is most valuable exactly when no
 * store can answer, and "the newest rebuild broke" is its own state even when a graph exists.
 * @param ctx - the plugin context carrying `codegraph`.
 * @param root - the session workspace root.
 * @param signal - stops the check and the query.
 * @returns one status line, or how to build the missing index.
 */
async function statusCommand(ctx: Context, target: CommandTarget, signal?: AbortSignal): Promise<CommandResult> {
  return workspaceStatusCommand(ctx, target.scope, signal)
}

/** The /codegraph status answer for a session's unified graph scope. */
async function workspaceStatusCommand(ctx: Context, scope: CodegraphScope, signal?: AbortSignal): Promise<CommandResult> {
  const paths = readSidecarPaths(scope)
  const failure = readIndexFailureFileAt(paths)
  const lastFailure = failure === undefined
    ? ''
    : `\n上次索引尝试（${failure.source}）失败：${failure.message}。可以跑 /${COMMAND_NAME} index 重试。`
  let result: Awaited<ReturnType<typeof ctx.codegraph.query>>
  try {
    result = await ctx.codegraph.query({ operation: 'status', scope }, signal)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
    if (code !== 'CODEGRAPH_UNAVAILABLE') return { kind: 'error', text: String(error) }
    const lines = workspaceLines(scope)
    return { kind: 'success', text: `${lines.join('\n')}\n这个工作区图谱还没有索引。先跑 /${COMMAND_NAME} index${lastFailure}\n（${String(error)}）` }
  }
  const status = result as unknown as CodegraphStatusResult & { readonly indexed?: boolean; readonly scope?: unknown }
  const rawScope = status.scope
  const info = typeof rawScope === 'object' && rawScope !== null && (rawScope as { kind?: unknown }).kind === 'graph'
    ? rawScope as CodegraphScopeInfo
    : undefined
  const header = workspaceLines(scope, info).join('\n')
  if (status.indexed === false) {
    return { kind: 'success', text: `${header}\n这个工作区图谱还没有索引。先跑 /${COMMAND_NAME} index${lastFailure}` }
  }
  const engine = readIndexStatusAt(paths)?.engine
  const engineLine = engine === undefined ? '' : `\n${engineUsageText(engineValue(engine), 'zh')}`
  return { kind: 'success', text: `${header}\n${statusLine(status)}${engineLine}${lastFailure}` }
}

/**
 * One line naming the index's size and the moment its summary was written.
 * @param result - the seam's status answer.
 * @returns the rendered line.
 */
function statusLine(result: CodegraphStatusResult): string {
  const built = result.indexedAt === null ? '尚未记录索引时间' : formatIndexedAt(result.indexedAt)
  return `已索引：${result.fileCount} 文件 / ${result.nodeCount} 声明 / ${result.edgeCount} 关系（${built}）`
}

/**
 * Build or refresh the workspace's index right now.
 *
 * Unlike the model-facing tool this never moves to a background job: a human ran a command and is
 * waiting for its answer, and the command plane has no `job_output` equivalent to read later.
 * @param ctx - the plugin context carrying `codegraph`.
 * @param target - the resolved single root or multi-root workspace scope.
 * @param signal - stops the run.
 * @returns the completed run's summary line.
 */
async function indexCommand(ctx: Context, target: CommandTarget, signal?: AbortSignal): Promise<CommandResult> {
  const scope = target.scope
  const report = await ctx.codegraph.index(scope, signal)
  let info: CodegraphScopeInfo | undefined
  try {
    const status = await ctx.codegraph.query({ operation: 'status', scope }, signal)
    const rawScope = (status as unknown as { scope?: unknown }).scope
    if (typeof rawScope === 'object' && rawScope !== null && (rawScope as { kind?: unknown }).kind === 'graph') {
      info = rawScope as CodegraphScopeInfo
    }
  } catch {
    // The build already succeeded; the identity header without coverage details is still accurate.
  }
  const header = workspaceLines(scope, info).join('\n')
  const engine = report.engine === undefined ? '' : `\n${engineUsageText(engineValue(report.engine), 'zh')}`
  const partial = info?.partial === true ? '（部分根可用）' : ''
  return { kind: 'success', text: `${header}\n已重建 ${scope.graphId}：${report.filesIndexed} 文件 / ${report.nodeCount} 符号${partial}${engine}` }
}

/**
 * List indexed files matching a pattern, capped at one screenful.
 * @param ctx - the plugin context carrying `codegraph`.
 * @param target - the resolved single root or multi-root workspace scope.
 * @param pattern - the caller's pattern; may be a substring or glob, as the store defines it.
 * @param signal - stops the query.
 * @returns the matching files, or why the request is unusable.
 */
async function filesCommand(
  ctx: Context,
  target: CommandTarget,
  pattern: string,
  signal?: AbortSignal,
): Promise<CommandResult> {
  if (pattern === '') return { kind: 'error', text: `files 需要一个 pattern。${COMMAND_USAGE}` }
  const scope = target.scope
  const ids = scope.roots.map(path => rootId(path))
  const labels = rootLabels(scope.roots.map((path, index) => ({ rootId: ids[index]!, path })))
  const found: { label: string; path: string; language: string; nodeCount: number }[] = []
  let total = 0
  let info: CodegraphScopeInfo | undefined
  for (const [index, path] of scope.roots.entries()) {
    const id = ids[index]!
    const result = await ctx.codegraph.query(
      { operation: 'files', scope, root: id, pattern, limit: MAX_COMMAND_FILES },
      signal,
    )
    const rawScope = (result as unknown as { scope?: unknown }).scope
    if (info === undefined && typeof rawScope === 'object' && rawScope !== null && (rawScope as { kind?: unknown }).kind === 'graph') {
      info = rawScope as CodegraphScopeInfo
    }
    total += result.total
    for (const file of result.files) {
      found.push({ label: labels.get(id) ?? path, path: file.path, language: file.language, nodeCount: file.nodeCount })
    }
  }
  const lines = workspaceLines(scope, info)
  if (found.length === 0) {
    return { kind: 'success', text: `${lines.join('\n')}\n没有匹配 ${pattern} 的已索引文件` }
  }
  found.sort((a, b) => a.label.localeCompare(b.label) || a.path.localeCompare(b.path))
  const shown = found.slice(0, MAX_COMMAND_FILES)
  return {
    kind: 'success',
    text: `${lines.join('\n')}\n匹配 ${pattern} 的已索引文件（显示 ${shown.length} / ${total}）：\n${shown.map(file => `[${file.label}] ${file.path}  ${file.language}  ${file.nodeCount} 声明`).join('\n')}`,
  }
}
