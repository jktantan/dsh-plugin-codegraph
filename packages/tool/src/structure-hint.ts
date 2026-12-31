/**
 * The staged "use the code graph" reminders for a coding task.
 *
 * The system prompt already says the graph is more precise than text search. This module nudges at
 * the moments where that matters without blocking any tool:
 *
 * - **First code tool action, not user wording.** Grepping, reading, or editing is the concrete
 *   signal that a coding task is underway; injected context and keyword tables are not needed.
 * - **Separate query and index state.** Calling codegraph_index builds or refreshes the graph; it
 *   is not a codegraph query and must not silence the reminder to look at the graph.
 * - **One reminder per stage, at most one per model request.** The exploration stage points at
 *   search/explain, the edit stage at callers/impact, and the refresh stage at re-indexing and then
 *   re-querying affected symbols. A new genuine user prompt resets the stages, including prompts from
 *   non-RPC surfaces and attachment-only inputs. Injected context, malformed entries, and the
 *   installed timeline's two generated task notices (which share role 'user' and source.kind 'user')
 *   do not.
 * - **It advises, never blocks.** The read-only `tools/result` observer watches final successful
 *   outcomes of code tools and both graph tools, and `agent/pre-step` appends a notice to the next
 *   admitted step. A started background index counts only after the job completes and its starting
 *   call is finally accepted; a blocked, failed, cancelled, or abandoned run changes no stage.
 *
 * The tool runtime cannot attach a message to a pre-execute allow decision. A reminder produced by
 * the first edit therefore reaches the next model request, after that edit completed; if the model
 * explored first, the exploration reminder is already there before the edit. The edit reminder says
 * so explicitly and asks the model to check impact before further edits and refresh afterwards.
 * @module @jktantan/dsh-plugin-codegraph-tool/structure-hint
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { agentIdOf } from './status-hint.ts'

/** Source kind on every reminder, so later steps and tests can tell them from typed user input. */
export const STRUCTURE_HINT_SOURCE_KIND = 'codegraph-hint'

/** The three nudges a task can receive, in the order they become relevant. */
export type StructureHintStage = 'explore' | 'edit' | 'refresh'

/** Code-tool families the hook watches; the two graph tools are observed by their exact names. */
export type CodeToolKind = 'explore' | 'edit'

const EXPLORE_TOOLS = new Set([
  'read',
  'read_file',
  'diff',
  'read_files',
  'read_many_files',
  'read_multiple_files',
  'view',
  'view_file',
  'cat',
  'glob',
  'grep',
  'search',
  'search_files',
  'grep_search',
  'find',
  'find_files',
  'rg',
  'ripgrep',
  'ls',
  'list_dir',
  'list_files',
  'file_search',
  'codebase_search',
  'semantic_search',
  'code_search',
  'ops_grep',
  'ops_glob',
  'ops_inspect_local_file',
  'ops_read',
  'ops_read_file',
  'ops_read_files',
])

const EDIT_TOOLS = new Set([
  'edit',
  'edit_file',
  'multi_edit',
  'multi_edit_file',
  'str_replace',
  'str_replace_editor',
  'replace',
  'replace_in_file',
  'write',
  'write_file',
  'write_files',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'apply_patch',
  'patch',
  'patch_file',
  'notebook_edit',
  'ops_edit_file',
  'ops_write_file',
  'ops_remove',
  'ops_move',
  'ops_copy',
  'copy',
  'move',
])

/**
 * Classify a model-facing tool name as a read/search or edit action.
 *
 * Both the full name and the last namespace segment are checked, so a plugin-prefixed name such as
 * mcp__fs__read_file behaves like read_file. Graph tools and generic tools (shell, jobs, todos,
 * questions) deliberately return undefined: the former have explicit callbacks, the latter are not
 * reliable signals that code is being inspected or changed.
 * @param name - the tool name reported by the host.
 * @returns the code tool family, or undefined when the tool is not watched.
 */
export function classifyCodeTool(name: unknown): CodeToolKind | undefined {
  if (typeof name !== 'string') return undefined
  const normalized = name.trim().toLowerCase()
  if (normalized === '') return undefined
  if (EDIT_TOOLS.has(normalized)) return 'edit'
  if (EXPLORE_TOOLS.has(normalized)) return 'explore'
  const parts = normalized.split(/__|[./:]/)
  const tail = parts[parts.length - 1] ?? normalized
  if (EDIT_TOOLS.has(tail)) return 'edit'
  if (EXPLORE_TOOLS.has(tail)) return 'explore'
  return undefined
}

/**
 * A message-shaped reminder, structurally identical to what dsh-llm's createUserMessage builds.
 *
 * Built as a plain object rather than through @deepseek-ai/dsh-llm: that package moves exports
 * between minor releases, and a static import of a symbol that later moves takes the whole plugin
 * out of the host.
 */
export interface StructureHintMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: {
    readonly kind: string
    readonly form: 'notice'
    readonly summary: string
  }
}

/** Language of the model-facing reminders. English is the default model-facing contract. */
export type StructureHintLanguage = 'en' | 'zh'

interface StructureHintCopy {
  readonly text: string
  readonly summary: string
}

/**
 * Every reminder sentence for one language.
 *
 * The routing sentence is repeated in all three stages so any single reminder teaches the full
 * workflow: overview/context for broad tasks, changed for file changes, config for Spring keys,
 * impact before edits, review before wrap-up. The original safety instructions (path disambiguation,
 * indexing is not querying, freshness, and text-search fallback) stay in every language.
 */
const HINT_COPY: Record<StructureHintLanguage, Record<StructureHintStage, StructureHintCopy>> = {
  en: {
    explore: {
      text: '[codegraph reminder] Before searching code, query the existing index with codegraph instead of relying only on grep/read: '
        + 'use search/node to find declarations and callers, outline/symbol_at to locate a place in a file, explain for a compact symbol briefing, and trace for call chains; '
        + 'when a name is ambiguous, narrow it with path (from_path/to_path for trace). '
        + 'For broad tasks, use overview or context; inspect file changes with changed; read Spring configuration keys with config; check impact before changing code; and use review before wrapping up. '
        + 'If the workspace has no index yet, call codegraph_index first; indexing is not querying, so still call codegraph afterwards. '
        + 'When an empty result or an unresolved note may mean a missing edge, fall back to text search (grep/read) to confirm.',
      summary: 'codegraph: query the code graph before searching code',
    },
    edit: {
      text: '[codegraph reminder] Before changing code, use codegraph to see call sites and the impact surface: '
        + 'impact shows which call sites and paths a change can reach, callers/callees show direct upstream and downstream symbols, and tests shows reachable tests; '
        + 'when a name is ambiguous, narrow it with path (from_path/to_path for trace). '
        + 'For broad tasks, use overview or context; inspect file changes with changed; read Spring configuration keys with config; check impact before changing code; and use review before wrapping up. '
        + 'If you already edited a file before querying the graph, check impact before continuing; '
        + 'after editing, call codegraph_index to refresh the index and re-query affected symbols. '
        + 'When an empty result or an unresolved note may mean a missing edge, fall back to text search (grep/read) to confirm.',
      summary: 'codegraph: check callers and impact before editing',
    },
    refresh: {
      text: '[codegraph reminder] Files changed. Before querying, call codegraph_index to refresh the index, then re-query callers, impact and tests for affected symbols; '
        + 'indexing is not querying, so call codegraph again after refreshing. '
        + 'If a result carries a [graph freshness] stale/rebuilding note, old line numbers and edges may have changed; refresh and re-run. '
        + 'For broad tasks, use overview or context; inspect file changes with changed; read Spring configuration keys with config; check impact before changing code; and use review before wrapping up. '
        + 'When an empty result or an unresolved note may mean a missing edge, fall back to text search (grep/read) to confirm.',
      summary: 'codegraph: refresh the index and re-query after editing',
    },
  },
  zh: {
    explore: {
      text: '[代码图谱提醒] 开始查代码前，先用 codegraph 查已有索引，而不是只靠 grep/read：'
        + 'search/node 找声明与调用方，outline/symbol_at 定位文件某处，explain 看紧凑符号说明，trace 看调用链；'
        + '名字有歧义时加 path（trace 用 from_path/to_path）限定。'
        + '大范围任务先用 overview 或 context 了解模块、中心符号和相关源码，文件改动看 changed，Spring 配置键看 config；改动前用 impact，收尾前用 review。'
        + '工作区还没建索引时先调 codegraph_index；建索引不等于查询，之后仍要用 codegraph 查询。'
        + '空结果或 unresolved 提示可能漏边时，回退到文本搜索（grep/read）确认。',
      summary: 'codegraph: 查代码前先查询代码图谱',
    },
    edit: {
      text: '[代码图谱提醒] 修改代码前先用 codegraph 看清调用方和影响面：'
        + 'impact 看改动会到达哪些调用点与路径，callers/callees 看直接上下游，tests 看可达测试；'
        + '名字有歧义时加 path（trace 用 from_path/to_path）限定。'
        + '大范围任务先用 overview 或 context 了解模块、中心符号和相关源码，文件改动看 changed，Spring 配置键看 config；改动前用 impact，收尾前用 review。'
        + '如果刚才已经改过文件而此前还没查过图谱，先补查影响面再继续修改；'
        + '改完后先调 codegraph_index 刷新索引并重新查询受影响符号。'
        + '空结果或 unresolved 提示可能漏边时，回退到文本搜索（grep/read）确认。',
      summary: 'codegraph: 修改前先查调用方和影响面',
    },
    refresh: {
      text: '[代码图谱提醒] 文件已改动。查询前先调 codegraph_index 刷新索引，再重新查询受影响符号的调用方、影响面和测试；'
        + '建索引不等于查询，刷新后仍要重新调用 codegraph。'
        + '若结果带 [graph freshness] 的 stale/rebuilding 提示，旧行号与旧边可能已被改动，刷新后重跑。'
        + '大范围任务先用 overview 或 context 了解模块、中心符号和相关源码，文件改动看 changed，Spring 配置键看 config；改动前用 impact，收尾前用 review。'
        + '空结果或 unresolved 提示可能漏边时，回退到文本搜索（grep/read）确认。',
      summary: 'codegraph: 修改后刷新索引并重新查询',
    },
  },
}

/** Stage 1 (English default): which graph operations answer an exploration question, and the text-search fallback. */
export const STRUCTURE_HINT_TEXT = HINT_COPY.en.explore.text

/** Stage 2 (English default): what to check before changing code, including what to do if the edit already happened. */
export const STRUCTURE_EDIT_HINT_TEXT = HINT_COPY.en.edit.text

/** Stage 3 (English default): refresh the graph after an edit, then re-query; an index alone is not a query. */
export const STRUCTURE_REFRESH_HINT_TEXT = HINT_COPY.en.refresh.text

/** What one agent has done in its current user task. */
export interface StructureHintAgentState {
  /** A codegraph query ran; codegraph_index does not set this. */
  hasQueried: boolean
  /** An exploration/edit/index action ran; the initial reminder waits for this signal. */
  sawCodeTool: boolean
  /** At least one edit tool completed successfully in this task. */
  hasEdited: boolean
  /** Whether a graph query had already happened when the first edit completed. */
  hadQueryBeforeFirstEdit: boolean
  /** codegraph_index ran after the current edit. */
  hasIndexedSinceEdit: boolean
  /** A codegraph query ran after the index refreshed the current edit. */
  hasQueriedSinceIndex: boolean
  /** Stages already delivered in this task; each is delivered at most once. */
  readonly hinted: Set<StructureHintStage>
}

/**
 * One background index call, keyed by the host's tool-execution object identity. `callId` is only a
 * correlation token (providers and batches may reuse it across agents and concurrent calls), so it
 * cannot own this record. A post-execute policy may also rewrite the final value's report shape.
 */
export interface TrackedStructureIndexCall {
  readonly agentKey: string
  readonly jobId: string
  /** The starting tool call reached its final successful outcome. */
  accepted: boolean
  /** Its background job reached the completed outcome. */
  completed: boolean
  /** Its background job settled without completing. */
  failed: boolean
  /** A new user task superseded this call; a late final is swallowed but never credited. */
  abandoned: boolean
}

/** Per-registration bookkeeping shared by the hook and the graph tools. */
export interface StructureHintState {
  /** Language of every reminder built from this state. */
  readonly language: StructureHintLanguage
  readonly agents: Map<string, StructureHintAgentState>
  /**
   * Background index calls whose final outcome and job settlement have not both been observed.
   * The key is the execution object passed by the host to both the tool body and tools/result.
   * Records live only while an outcome can still arrive, plus reset tombstones until their final
   * result is swallowed; disposal and plugin cleanup release them.
   */
  readonly trackedIndexCalls: Map<object, TrackedStructureIndexCall>
}

/** A fresh state object; one per plugin registration. */
export function createStructureHintState(language: StructureHintLanguage = 'en'): StructureHintState {
  return { language, agents: new Map(), trackedIndexCalls: new Map() }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function agentKey(context: unknown): string {
  return agentIdOf(context) ?? 'unknown-agent'
}

/** Forget an agent completely after disposal: its unregistered listeners can observe nothing more. */
function forgetStructureHintAgent(state: StructureHintState, key: string): void {
  state.agents.delete(key)
  for (const [execution, tracked] of state.trackedIndexCalls) {
    if (tracked.agentKey === key) state.trackedIndexCalls.delete(execution)
  }
}

function agentStateFor(state: StructureHintState, key: string): StructureHintAgentState {
  let agent = state.agents.get(key)
  if (agent === undefined) {
    agent = {
      hasQueried: false,
      sawCodeTool: false,
      hasEdited: false,
      hadQueryBeforeFirstEdit: false,
      hasIndexedSinceEdit: false,
      hasQueriedSinceIndex: false,
      hinted: new Set(),
    }
    state.agents.set(key, agent)
  }
  return agent
}

/**
 * Record a completed, successful read/search/edit tool call observed by the hook.
 * @param state - the per-registration bookkeeping.
 * @param context - the tool execution carrying a name and agent id.
 */
export function noteStructureToolCompleted(state: StructureHintState, context: unknown): void {
  const name = isRecord(context) ? context.name : undefined
  const kind = classifyCodeTool(name)
  if (kind === undefined) return
  const agent = agentStateFor(state, agentKey(context))
  agent.sawCodeTool = true
  if (kind === 'explore') return
  // The edit reminder is about checking impact before changing code. A later query cannot make
  // that check have happened earlier, so only the state at the first edit decides whether to skip it.
  if (!agent.hasEdited) agent.hadQueryBeforeFirstEdit = agent.hasQueried
  agent.hasEdited = true
  agent.hasIndexedSinceEdit = false
  agent.hasQueriedSinceIndex = false
}

/**
 * Record a codegraph query. This is the only function that turns hasQueried on; a successful
 * query after an edit and its re-index also completes the post-edit refresh.
 * @param state - the per-registration bookkeeping.
 * @param context - the tool execution carrying the agent id.
 */
export function noteStructureQueryUse(state: StructureHintState, context: unknown): void {
  const agent = agentStateFor(state, agentKey(context))
  agent.hasQueried = true
  if (agent.hasEdited && agent.hasIndexedSinceEdit) agent.hasQueriedSinceIndex = true
}

/**
 * Record a codegraph_index run. It builds state but never sets hasQueried; after an edit it starts
 * a new refresh cycle that requires a subsequent codegraph query to complete.
 * @param state - the per-registration bookkeeping.
 * @param context - the tool execution carrying the agent id.
 */
export function noteStructureIndexUse(state: StructureHintState, context: unknown): void {
  const agent = agentStateFor(state, agentKey(context))
  agent.sawCodeTool = true
  if (agent.hasEdited) {
    agent.hasIndexedSinceEdit = true
    agent.hasQueriedSinceIndex = false
  }
}

/**
 * Remember a background index call as soon as the registry has accepted its job. Neither the
 * agent's final tool outcome nor the job's completion is known yet, so this alone changes no stage.
 * The execution object is the same host-owned reference that later settles the job and publishes
 * tools/result; call ids are deliberately not used as keys because they need not be unique.
 * @param state - the per-registration bookkeeping.
 * @param context - the host's tool-execution object that started the job.
 * @param jobId - the id returned by the background-job registry.
 */
export function noteStructureIndexJobStarted(state: StructureHintState, context: unknown, jobId: string): void {
  if (!isRecord(context) || state.trackedIndexCalls.has(context)) return
  state.trackedIndexCalls.set(context, {
    agentKey: agentKey(context),
    jobId,
    accepted: false,
    completed: false,
    failed: false,
    abandoned: false,
  })
}

/**
 * Record how a started background job settled. Only a completed job whose starting call also ends
 * as a successful, accepted tool result counts as a refresh; failed jobs, cancellation, a blocked
 * start, or a task reset/discarded agent all leave the refresh stage due.
 * @param state - the per-registration bookkeeping.
 * @param context - the host's tool-execution object that started the job.
 * @param jobId - the id returned by the background-job registry.
 * @param completed - whether the job reached its completed outcome.
 */
export function noteStructureIndexJobSettled(
  state: StructureHintState,
  context: unknown,
  jobId: string,
  completed: boolean,
): void {
  if (!isRecord(context)) return
  const tracked = state.trackedIndexCalls.get(context)
  if (tracked === undefined || tracked.jobId !== jobId) return
  if (tracked.completed || tracked.failed) return
  if (!completed) {
    tracked.failed = true
    // If the final success was already consumed, no event can ever complete this credit.
    // Otherwise retain the record as a tombstone so a late final success is still recognized
    // as this background call rather than mistaken for a synchronous index.
    if (tracked.accepted) state.trackedIndexCalls.delete(context)
    return
  }
  tracked.completed = true
  if (tracked.abandoned || !tracked.accepted) return
  state.trackedIndexCalls.delete(context)
  noteStructureIndexUse(state, { agent: { id: tracked.agentKey } })
}

/**
 * Advance the reminder state from the host's final tool outcome. The graph tools are observed here
 * rather than when their body returns: a later policy may still block, abort, or fail the call.
 * Only a final success counts, and a started background index additionally waits for its job.
 * @param state - the per-registration bookkeeping.
 * @param context - the host's tool-execution object (the same reference the tools received).
 * @param result - the final outcome published by the host.
 */
export function observeStructureToolResult(state: StructureHintState, context: unknown, result: unknown): void {
  if (!isRecord(context) || !isRecord(result)) return
  const succeeded = result.isError === false
  if (context.name === 'codegraph') {
    if (succeeded) noteStructureQueryUse(state, context)
    return
  }
  if (context.name === 'codegraph_index') {
    const tracked = state.trackedIndexCalls.get(context)
    if (!succeeded) {
      if (tracked !== undefined) state.trackedIndexCalls.delete(context)
      return
    }
    // Our own start record, not the final value (which a post-execute policy may replace) or a
    // reusable call id, decides whether this execution is a background index.
    if (tracked === undefined) {
      // Synchronous work only needs its successful final outcome; it has no job to await.
      noteStructureIndexUse(state, context)
      return
    }
    if (tracked.abandoned || tracked.failed) {
      state.trackedIndexCalls.delete(context)
      return
    }
    tracked.accepted = true
    if (!tracked.completed) return
    state.trackedIndexCalls.delete(context)
    noteStructureIndexUse(state, { agent: { id: tracked.agentKey } })
    return
  }
  if (succeeded) noteStructureToolCompleted(state, context)
}

/**
 * Clear every stage for an agent when a new user prompt starts a task. Background calls owned by
 * the previous task can never credit the new one. A call whose final success was already seen can
 * be released now; any other call keeps an abandoned tombstone until its late final arrives, so
 * that late result is swallowed instead of looking like a fresh synchronous index.
 * @param state - the per-registration bookkeeping.
 * @param context - anything carrying the agent id.
 */
export function resetStructureHintTask(state: StructureHintState, context: unknown): void {
  const key = agentKey(context)
  state.agents.delete(key)
  for (const [execution, tracked] of state.trackedIndexCalls) {
    if (tracked.agentKey !== key) continue
    if (tracked.accepted) state.trackedIndexCalls.delete(execution)
    else tracked.abandoned = true
  }
}

// Installed DSH timeline storage.ts builds exactly these task notices through createUserMessage
// with source { kind: 'user' } (no rpcId or form), then delivers them via agent.followup. These
// two are the known non-user-originated generated notices with that bare shape. Human /plan and
// /goal messages in that shape originate from user actions, and imported history is not live
// steering input. Keep the notices' generated framing anchored so ordinary bare prompts from
// ACP, SDK and headless still count.
const TIMELINE_CONTINUATION_NOTICE = /^Continue task tree "(?:[^"\\]|\\.)*" \([^\n]+\) from its saved progress\. Tasks active at the checkpoint: [^\n]*\. Preserve other user pauses and recheck blockers\.$/
const TIMELINE_REMOVAL_NOTICE = /^User removed task tree "(?:[^"\\]|\\.)*" \([^\n]+\) from this session\. Leave it removed unless the user requests it again\.$/

function isGeneratedTimelineNotice(text: string): boolean {
  return TIMELINE_CONTINUATION_NOTICE.test(text) || TIMELINE_REMOVAL_NOTICE.test(text)
}

/**
 * The text of the last genuine user message in this batch.
 *
 * Role 'user' with source.kind 'user' is the host's broad user-input identity, not proof of a typed
 * Web prompt: ACP, SDK and headless prompts are genuine and have no rpcId, while the installed
 * timeline's continuation and task-removal notices also use that bare shape. A text-only message
 * without rpcId that exactly matches either generated notice is therefore excluded. Any genuine
 * shape with a non-text attachment counts even when its text is empty or whitespace. Injected
 * context, tool results, this module's own notice and other producer kinds are excluded as before.
 * @param messages - the batch the host is about to send.
 * @returns the trimmed text (empty for an attachment-only prompt), or undefined when none is present.
 */
export function lastStructureUserText(messages: readonly unknown[] | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!isRecord(message) || message.role !== 'user') continue
    const source = message.source
    if (!isRecord(source) || source.kind !== 'user') continue
    const content = message.content
    if (!Array.isArray(content)) continue
    const texts: string[] = []
    let hasAttachment = false
    for (const part of content) {
      if (!isRecord(part)) continue
      if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
      else if (typeof part.type === 'string') hasAttachment = true
    }
    const text = texts.join('\n').trim()
    if (!hasAttachment && text === '') continue
    const hasRpcId = typeof source.rpcId === 'string' && source.rpcId.trim() !== ''
    if (!hasAttachment && !hasRpcId && isGeneratedTimelineNotice(text)) continue
    return text
  }
  return undefined
}

/**
 * Build a reminder for one stage.
 * @param stage - which moment the reminder belongs to (default explore).
 * @param language - reminder language (default en, the model-facing contract).
 * @returns a message-shaped notice with its own id and stage summary.
 */
export function buildStructureHint(stage: StructureHintStage = 'explore', language: StructureHintLanguage = 'en'): StructureHintMessage {
  const copy = HINT_COPY[language][stage]
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: copy.text }],
    source: {
      kind: STRUCTURE_HINT_SOURCE_KIND,
      form: 'notice',
      summary: copy.summary,
    },
  }
}

/** Pick and consume the next due stage, so a step never carries two reminders at once. */
function takeStructureHint(state: StructureHintState, key: string): StructureHintMessage | undefined {
  const agent = state.agents.get(key)
  if (agent === undefined) return undefined
  let stage: StructureHintStage | undefined
  if (agent.hasEdited && !agent.hadQueryBeforeFirstEdit && !agent.hinted.has('edit')) {
    // An edit without an earlier query is more specific than the general exploration nudge; it
    // supersedes that stage instead of arriving after it. A query after the edit does not undo it.
    stage = 'edit'
  } else if (agent.sawCodeTool && !agent.hasEdited && !agent.hasQueried && !agent.hinted.has('explore')) {
    stage = 'explore'
  } else if (
    agent.hasEdited
    && !agent.hinted.has('refresh')
    && !(agent.hasIndexedSinceEdit && agent.hasQueriedSinceIndex)
  ) {
    stage = 'refresh'
  }
  if (stage === undefined) return undefined
  agent.hinted.add(stage)
  return buildStructureHint(stage, state.language)
}

/** The agent lifecycle surface this module listens to; declared locally rather than imported. */
interface AgentLifecycleContext {
  on(name: 'agent/created', listener: (payload: AgentLifecyclePayload) => void): () => boolean
  on(name: 'agent/disposed', listener: (payload: AgentLifecyclePayload) => void): () => boolean
}

/** The agent lifecycle payloads: the agent and the scoped context its own hooks live on. */
interface AgentLifecyclePayload {
  readonly agent?: {
    readonly id?: unknown
    readonly ctx?: AgentScopedContext
  }
}

interface AgentPreStepPayload {
  readonly agent?: { readonly id?: unknown }
  readonly messages?: readonly unknown[]
  readonly signal?: AbortSignal
}

interface AgentPreStepDecision {
  readonly kind: string
  readonly messages: readonly unknown[]
}

interface ToolExecutionLike {
  readonly callId?: unknown
  readonly name?: unknown
  readonly agent?: { readonly id?: unknown }
}

interface ToolExecutionResultLike {
  readonly isError?: boolean
  readonly value?: unknown
}

type PreStepListener = (
  payload: AgentPreStepPayload,
  next: () => Promise<AgentPreStepDecision>,
) => Promise<AgentPreStepDecision>

type ResultListener = (exec: ToolExecutionLike, result: ToolExecutionResultLike) => void

/** The per-agent context carrying the admission waterfall and final-result observer this module joins. */
interface AgentScopedContext {
  on(name: 'agent/pre-step', listener: PreStepListener): () => boolean
  on(name: 'tools/result', listener: ResultListener): () => boolean
}

/**
 * Install the staged reminders on every agent the host creates.
 *
 * The pre-step hook resets on genuine user input and delivers at most one due stage after next()
 * admits the step. The host's `tools/result` event reports the final, already-decided outcome;
 * observing only successes there cannot change or block a tool decision. Neither hook denies a call.
 * @param ctx - the plugin context.
 * @param state - the per-registration bookkeeping shared with the graph tools.
 */
export function registerStructureHint(ctx: Context, state: StructureHintState): void {
  const events = ctx as unknown as AgentLifecycleContext
  ctx.effect(() => {
    interface InstalledHooks {
      readonly key: string
      readonly scope: AgentScopedContext
      readonly unregister: (() => boolean)[]
    }
    const installed: InstalledHooks[] = []
    const remove = (entry: InstalledHooks): void => {
      const index = installed.indexOf(entry)
      if (index < 0) return
      installed.splice(index, 1)
      for (const unregister of entry.unregister) unregister()
      // Agents without ids share a fallback identity; only forget their state with the last one.
      if (!installed.some(other => other.key === entry.key)) forgetStructureHintAgent(state, entry.key)
    }

    const offCreated = events.on('agent/created', payload => {
      const agentCtx = payload.agent?.ctx
      if (agentCtx === undefined) return
      const key = agentIdOf(payload) ?? 'unknown-agent'
      const unregister: (() => boolean)[] = []
      unregister.push(agentCtx.on('agent/pre-step', async (stepPayload, next) => {
        // A rejected request still means the user started a new task; stale stages must not survive.
        if (lastStructureUserText(stepPayload.messages) !== undefined) {
          resetStructureHintTask(state, { agent: { id: key } })
        }
        const decision = await next()
        // A rejected step sends nothing, so keep the reminder due for a later admitted request.
        if (decision.kind !== 'enter') return decision
        const hint = takeStructureHint(state, key)
        if (hint === undefined) return decision
        return { ...decision, messages: [...decision.messages, hint] }
      }))
      unregister.push(agentCtx.on('tools/result', (exec, result) => {
        // This is the final outcome after post-execute policies. A denied, blocked, or failed action
        // never advances the stages, and an observer cannot alter a decision. Pass the host's own
        // execution object: background index starts and settlements are keyed by this identity.
        observeStructureToolResult(state, exec, result)
      }))
      installed.push({ key, scope: agentCtx, unregister })
    })
    const offDisposed = events.on('agent/disposed', payload => {
      const agentCtx = payload.agent?.ctx
      if (agentCtx === undefined) return
      for (const entry of installed.filter(candidate => candidate.scope === agentCtx)) remove(entry)
    })

    // Agent scopes normally unwind their own listeners; this also covers unloading the plugin while
    // an agent stays alive. The plugin owns these registrations, so it must release them itself.
    return () => {
      offCreated()
      offDisposed()
      for (const entry of installed.splice(0)) {
        for (const unregister of entry.unregister) unregister()
      }
      state.agents.clear()
      state.trackedIndexCalls.clear()
    }
  })
}
