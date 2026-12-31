import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { StructureHintLanguage, StructureHintMessage } from '../src/structure-hint.ts'
import {
  buildStructureHint,
  classifyCodeTool,
  createStructureHintState,
  lastStructureUserText,
  noteStructureIndexJobSettled,
  noteStructureIndexJobStarted,
  noteStructureIndexUse,
  noteStructureQueryUse,
  registerStructureHint,
  STRUCTURE_EDIT_HINT_TEXT,
  STRUCTURE_HINT_SOURCE_KIND,
  STRUCTURE_HINT_TEXT,
  STRUCTURE_REFRESH_HINT_TEXT,
} from '../src/structure-hint.ts'

interface StepDecision {
  kind: string
  messages: readonly unknown[]
}

type PreStepListener = (
  payload: { agent?: { id?: unknown }; messages?: readonly unknown[] },
  next: () => Promise<StepDecision>,
) => Promise<StepDecision>

interface TestToolExecution {
  callId?: unknown
  name?: unknown
  agent?: { id?: unknown }
}

type ResultListener = (
  exec: TestToolExecution,
  result: { isError?: boolean; value?: unknown },
) => void

/** An agent scope that records the hooks the plugin installs on it. */
interface FakeAgentScope {
  readonly names: string[]
  readonly preSteps: PreStepListener[]
  readonly results: ResultListener[]
  on(name: string, listener: unknown): () => boolean
}

function fakeAgentScope(): FakeAgentScope {
  const names: string[] = []
  const preSteps: PreStepListener[] = []
  const results: ResultListener[] = []
  return {
    names,
    preSteps,
    results,
    on(name: string, listener: unknown) {
      names.push(name)
      const remove = (): boolean => {
        const named = names.indexOf(name)
        if (named >= 0) names.splice(named, 1)
        return true
      }
      if (name === 'agent/pre-step') {
        const entry = listener as PreStepListener
        preSteps.push(entry)
        return () => {
          const index = preSteps.indexOf(entry)
          if (index >= 0) preSteps.splice(index, 1)
          return remove()
        }
      }
      if (name === 'tools/result') {
        const entry = listener as ResultListener
        results.push(entry)
        return () => {
          const index = results.indexOf(entry)
          if (index >= 0) results.splice(index, 1)
          return remove()
        }
      }
      return remove
    },
  }
}

function fakeContext(): {
  ctx: Context
  created: ((payload: { agent?: { id?: unknown; ctx?: FakeAgentScope } }) => void)[]
  emitDisposed: (payload: { agent?: { id?: unknown; ctx?: FakeAgentScope } }) => void
  dispose: () => void
} {
  type AgentPayload = { agent?: { id?: unknown; ctx?: FakeAgentScope } }
  const created: ((payload: AgentPayload) => void)[] = []
  const disposed: ((payload: AgentPayload) => void)[] = []
  const effectCleanups: (() => unknown)[] = []
  const fake = {
    on(name: string, listener: (payload: AgentPayload) => void) {
      if (name === 'agent/created') created.push(listener)
      if (name === 'agent/disposed') disposed.push(listener)
      return () => true
    },
    effect(run: () => unknown) {
      const cleanup = run()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup as () => unknown)
      return cleanup
    },
  }
  return {
    ctx: fake as unknown as Context,
    created,
    emitDisposed(payload) {
      for (const listener of [...disposed]) listener(payload)
    },
    dispose() {
      for (const cleanup of effectCleanups.splice(0)) cleanup()
    },
  }
}

function userMessage(text: string): unknown {
  return { role: 'user', source: { kind: 'user', rpcId: 'rpc-user-input' }, content: [{ type: 'text', text }] }
}

/** A genuine prompt from a surface that does not mint the Web RPC id (ACP, SDK, headless). */
function nonRpcUserMessage(text: string): unknown {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function attachmentPrompt(parts: readonly unknown[]): unknown {
  return { role: 'user', source: { kind: 'user', rpcId: 'rpc-image-only' }, content: parts }
}

// The installed host's timeline storage.ts builds these two notices with createUserMessage and
// source { kind: 'user' } only (no form, no rpcId), then delivers them through agent.followup.
function timelineContinuationNotice(title = '旧任务', id = 'tree-1', progress = 'task-a'): unknown {
  return nonRpcUserMessage(
    `Continue task tree ${JSON.stringify(title)} (${id}) from its saved progress. Tasks active at the checkpoint: ${progress}. Preserve other user pauses and recheck blockers.`,
  )
}

function timelineRemovalNotice(title = '旧任务', id = 'tree-1'): unknown {
  return nonRpcUserMessage(
    `User removed task tree ${JSON.stringify(title)} (${id}) from this session. Leave it removed unless the user requests it again.`,
  )
}

function injectedMessage(text: string): unknown {
  return { role: 'user', source: { kind: 'recall' }, content: [{ type: 'text', text }] }
}

function mountOneAgent(language?: StructureHintLanguage): {
  scope: FakeAgentScope
  state: ReturnType<typeof createStructureHintState>
} {
  const { ctx, created } = fakeContext()
  const state = createStructureHintState(language)
  registerStructureHint(ctx, state)
  const scope = fakeAgentScope()
  for (const listener of created) listener({ agent: { id: 'agent-1', ctx: scope } })
  return { scope, state }
}

async function enter(
  scope: FakeAgentScope,
  messages: readonly unknown[] = [],
  agentId: unknown = 'agent-1',
): Promise<StepDecision> {
  const listener = scope.preSteps[0]
  if (listener === undefined) throw new Error('no pre-step listener installed')
  // A real admitted step always carries at least one pending message (the new input or a tool
  // result). An empty batch in a test means "no genuine user text", not "zero messages sent".
  const batch = messages.length === 0 ? [injectedMessage('工具结果')] : messages
  return listener({ agent: { id: agentId }, messages: batch }, async () => ({ kind: 'enter', messages: batch }))
}

async function execute(
  scope: FakeAgentScope,
  name: string,
  options: { isError?: boolean; agentId?: unknown; callId?: string; value?: unknown; exec?: TestToolExecution } = {},
): Promise<void> {
  const listener = scope.results[0]
  if (listener === undefined) throw new Error('no final tool-result listener installed')
  const exec = options.exec ?? { callId: options.callId, name, agent: { id: options.agentId ?? 'agent-1' } }
  listener(exec, { isError: options.isError ?? false, value: options.value })
}

function startedIndexResult(root: string, jobId: string): unknown {
  return { operation: 'index', project_path: root, status: 'started', job_id: jobId }
}

function successfulGraphResult(name: 'codegraph' | 'codegraph_index', value: unknown): { callId: string; value: unknown } {
  return {
    callId: name === 'codegraph_index' ? 'call-background-index' : 'call-query',
    value: name === 'codegraph_index'
      ? value
      : { operation: 'status', project_root: '/repo', indexed: true, symbols: 1, edges: 0 },
  }
}

function mountTwoAgents(): {
  state: ReturnType<typeof createStructureHintState>
  a: FakeAgentScope
  b: FakeAgentScope
} {
  const { ctx, created } = fakeContext()
  const state = createStructureHintState()
  registerStructureHint(ctx, state)
  const a = fakeAgentScope()
  const b = fakeAgentScope()
  for (const listener of created) {
    listener({ agent: { id: 'agent-a', ctx: a } })
    listener({ agent: { id: 'agent-b', ctx: b } })
  }
  return { state, a, b }
}

function messageText(message: unknown): string {
  return (message as StructureHintMessage).content[0]?.text ?? ''
}

describe('classifyCodeTool', () => {
  it('recognizes read, search and edit tools across common naming styles', () => {
    for (const name of ['read', 'grep', 'glob', 'diff', 'ops_inspect_local_file', 'ops_grep', 'ops_read_files', 'read_file', 'mcp__fs__read_file', 'mcp__ops__ops_read_files', 'OPS_READ_FILES']) {
      expect(classifyCodeTool(name), name).toBe('explore')
    }
    for (const name of ['edit', 'write', 'multi_edit', 'apply_patch', 'ops_edit_file', 'copy', 'move', 'ops_copy', 'mcp__fs__move']) {
      expect(classifyCodeTool(name), name).toBe('edit')
    }
  })

  it('does not treat non-code or graph-only tools as code edits or searches', () => {
    for (const name of ['todo_write', 'ask_user_question', 'present', 'bash', 'subagent', 'codegraph', 'codegraph_index', 'write_todo', '', undefined, 42]) {
      expect(classifyCodeTool(name), String(name)).toBeUndefined()
    }
  })
})

describe('lastStructureUserText', () => {
  it('reads the last genuine user input', () => {
    expect(lastStructureUserText([userMessage('第一句'), userMessage('谁调用了它')])).toBe('谁调用了它')
  })

  it('reads a genuine prompt from a non-RPC surface too', () => {
    expect(lastStructureUserText([injectedMessage('旧上下文'), nonRpcUserMessage('这个模块的定义在哪')])).toBe('这个模块的定义在哪')
  })

  it('recognizes attachment-only and whitespace-plus-attachment prompts', () => {
    expect(lastStructureUserText([attachmentPrompt([{ type: 'image' }])])).toBe('')
    expect(lastStructureUserText([attachmentPrompt([{ type: 'text', text: '  \n ' }, { type: 'image' }])])).toBe('')
    expect(lastStructureUserText([attachmentPrompt([{ type: 'text', text: '看图修复' }, { type: 'image' }])])).toBe('看图修复')
    const bareAttachment = { role: 'user', source: { kind: 'user' }, content: [{ type: 'file' }] }
    expect(lastStructureUserText([bareAttachment])).toBe('')
  })

  it('ignores injected context, generated timeline notices and the reminder itself', () => {
    expect(lastStructureUserText([userMessage('谁调用了它'), injectedMessage('回忆片段：谁调用'), buildStructureHint()])).toBe('谁调用了它')
    expect(lastStructureUserText([
      timelineContinuationNotice(),
      timelineRemovalNotice('带 "引号" 与 \\ 反斜杠的任务'),
      buildStructureHint(),
      injectedMessage('谁调用'),
    ])).toBeUndefined()
  })

  it('returns undefined for missing, empty, or malformed batches', () => {
    expect(lastStructureUserText([])).toBeUndefined()
    expect(lastStructureUserText(undefined)).toBeUndefined()
    const malformed = [
      null,
      'plain text entry',
      { role: 'assistant', source: { kind: 'user' }, content: [{ type: 'text', text: '谁调用' }] },
      { role: 'user', source: { kind: 'user' }, content: 'who calls this' },
      { role: 'user', source: { kind: 'user' }, content: [] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] },
      { role: 'user', source: { kind: 'timeline-priority', form: 'notice', summary: 'priority' }, content: [{ type: 'text', text: 'priority changed' }] },
      { role: 'user', source: { kind: 'recall' }, content: [{ type: 'text', text: '旧记忆' }] },
    ]
    expect(lastStructureUserText(malformed)).toBeUndefined()
  })
})

describe('stage reminders', () => {
  it('builds the exploration reminder for the default stage', () => {
    const hint = buildStructureHint()
    expect(hint.role).toBe('user')
    expect(hint.source.kind).toBe(STRUCTURE_HINT_SOURCE_KIND)
    expect(hint.source.form).toBe('notice')
    expect(messageText(hint)).toBe(STRUCTURE_HINT_TEXT)
    expect(STRUCTURE_HINT_TEXT).not.toMatch(/\p{Script=Han}/u)
    for (const expected of ['search/node', 'outline/symbol_at', 'explain', 'trace', 'from_path/to_path', 'indexing is not querying', 'unresolved', 'fall back to text search', 'grep/read', 'overview', 'context', 'changed', 'config', 'impact', 'review']) {
      expect(STRUCTURE_HINT_TEXT).toContain(expected)
    }
  })

  it('builds a pre-edit reminder focused on callers and impact', () => {
    const hint = buildStructureHint('edit')
    expect(hint.source.kind).toBe(STRUCTURE_HINT_SOURCE_KIND)
    expect(hint.source.form).toBe('notice')
    expect(messageText(hint)).toBe(STRUCTURE_EDIT_HINT_TEXT)
    expect(STRUCTURE_EDIT_HINT_TEXT).not.toMatch(/\p{Script=Han}/u)
    for (const expected of ['impact', 'callers/callees', 'tests', 'path', 'from_path/to_path', 'already edited', 'refresh the index and re-query', 'unresolved', 'fall back to text search', 'overview', 'context', 'changed', 'config', 'review']) {
      expect(STRUCTURE_EDIT_HINT_TEXT).toContain(expected)
    }
  })

  it('builds a post-edit reminder to refresh and then re-query', () => {
    const hint = buildStructureHint('refresh')
    expect(hint.source.kind).toBe(STRUCTURE_HINT_SOURCE_KIND)
    expect(hint.source.form).toBe('notice')
    expect(messageText(hint)).toBe(STRUCTURE_REFRESH_HINT_TEXT)
    expect(STRUCTURE_REFRESH_HINT_TEXT).not.toMatch(/\p{Script=Han}/u)
    for (const expected of ['codegraph_index', 'indexing is not querying', 're-query', '[graph freshness]', 'stale/rebuilding', 'refresh and re-run', 'unresolved', 'fall back to text search', 'overview', 'context', 'changed', 'config', 'impact', 'review']) {
      expect(STRUCTURE_REFRESH_HINT_TEXT).toContain(expected)
    }
  })

  it('keeps the Chinese reminders, including the routing guidance, selectable by language', () => {
    const explore = buildStructureHint('explore', 'zh')
    expect(messageText(explore)).toContain('[代码图谱提醒]')
    for (const expected of ['search/node', 'outline/symbol_at', 'explain', 'trace', 'from_path/to_path', '建索引不等于查询', 'unresolved', '回退到文本搜索', 'overview', 'context', 'changed', 'config', 'impact', 'review']) {
      expect(messageText(explore)).toContain(expected)
    }
    expect(explore.source.summary).toBe('codegraph: 查代码前先查询代码图谱')
    const edit = buildStructureHint('edit', 'zh')
    expect(messageText(edit)).not.toBe(messageText(buildStructureHint('edit')))
    for (const expected of ['impact', 'callers/callees', 'tests', 'from_path/to_path', '补查影响面', '刷新索引并重新查询', 'unresolved', 'overview', 'context', 'changed', 'config', 'review']) {
      expect(messageText(edit)).toContain(expected)
    }
    const refresh = buildStructureHint('refresh', 'zh')
    expect(messageText(refresh)).not.toBe(messageText(buildStructureHint('refresh')))
    for (const expected of ['codegraph_index', '建索引不等于查询', '重新查询', '[graph freshness]', '刷新后重跑', 'unresolved', '回退到文本搜索', 'overview', 'context', 'changed', 'config', 'impact', 'review']) {
      expect(messageText(refresh)).toContain(expected)
    }
  })

  it('delivers reminders in the language captured by the state', async () => {
    const en = mountOneAgent()
    await execute(en.scope, 'read')
    const enStep = await enter(en.scope)
    expect(messageText(enStep.messages[1])).toBe(STRUCTURE_HINT_TEXT)
    expect(en.state.language).toBe('en')

    const zh = mountOneAgent('zh')
    await execute(zh.scope, 'read')
    const zhStep = await enter(zh.scope)
    expect(zh.state.language).toBe('zh')
    expect(messageText(zhStep.messages[1])).toContain('[代码图谱提醒]')
    expect(messageText(zhStep.messages[1])).toContain('overview')
    expect(messageText(zhStep.messages[1])).toBe(messageText(buildStructureHint('explore', 'zh')))
  })

  it('gives each stage its own summary and message identity', () => {
    const hints = [buildStructureHint('explore'), buildStructureHint('edit'), buildStructureHint('refresh')]
    expect(new Set(hints.map(hint => hint.id)).size).toBe(3)
    expect(new Set(hints.map(hint => hint.source.summary)).size).toBe(3)
  })
})

describe('the staged hook', () => {
  it('waits for the first code tool action instead of matching user wording', async () => {
    const { scope } = mountOneAgent()
    const decision = await enter(scope, [userMessage('谁调用了这个函数？帮我重构一下')])
    expect(decision.messages).toHaveLength(1)
  })

  it('appends the exploration reminder after the first successful read/search tool', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'grep')

    const first = await enter(scope, [injectedMessage('工具结果')])
    expect(first.kind).toBe('enter')
    expect(first.messages).toHaveLength(2)
    expect(messageText(first.messages[1])).toBe(STRUCTURE_HINT_TEXT)

    const second = await enter(scope, [injectedMessage('下一轮工具结果')])
    expect(second.messages).toHaveLength(1)
  })

  it('ignores failed code tools and unrelated tools', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'todo_write')
    await execute(scope, 'read', { isError: true })
    expect((await enter(scope)).messages).toHaveLength(1)

    await execute(scope, 'read')
    expect((await enter(scope)).messages).toHaveLength(2)
  })

  it('observes only final tool outcomes and never joins the decision waterfall', async () => {
    const { scope } = mountOneAgent()
    expect(scope.names).toEqual(['agent/pre-step', 'tools/result'])
    await execute(scope, 'edit')
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)

    // A failed final outcome is not a successful code action. The pending refresh reminder is still
    // due from the successful edit; the failed read neither advances nor consumes another stage.
    await execute(scope, 'read', { isError: true })
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)
    expect((await enter(scope)).messages).toHaveLength(1)
  })

  it('does not remind when an exploration query already ran', async () => {
    const { scope, state } = mountOneAgent()
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })
    await execute(scope, 'read')
    expect((await enter(scope)).messages).toHaveLength(1)
  })

  it('does not count codegraph_index as a query', async () => {
    const { scope, state } = mountOneAgent()
    noteStructureIndexUse(state, { agent: { id: 'agent-1' } })
    expect(state.agents.get('agent-1')?.hasQueried).toBe(false)

    const afterIndex = await enter(scope)
    expect(afterIndex.messages).toHaveLength(2)
    expect(messageText(afterIndex.messages[1])).toBe(STRUCTURE_HINT_TEXT)

    // Still not queried: the first edit gets its own impact reminder.
    await execute(scope, 'edit')
    const afterEdit = await enter(scope)
    expect(afterEdit.messages).toHaveLength(2)
    expect(messageText(afterEdit.messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)
  })

  it('marks queried only through the query callback', async () => {
    const { state } = mountOneAgent()
    noteStructureIndexUse(state, { agent: { id: 'agent-1' } })
    expect(state.agents.get('agent-1')?.hasQueried).toBe(false)
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })
    expect(state.agents.get('agent-1')?.hasQueried).toBe(true)
  })

  it('delivers the edit reminder first when the first action is already an edit, then the refresh reminder', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'edit')

    const editStep = await enter(scope)
    expect(editStep.messages).toHaveLength(2)
    expect(messageText(editStep.messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)

    const refreshStep = await enter(scope)
    expect(refreshStep.messages).toHaveLength(2)
    expect(messageText(refreshStep.messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)

    expect((await enter(scope)).messages).toHaveLength(1)
  })

  it('skips the edit reminder after an earlier graph query but still asks to refresh after an edit', async () => {
    const { scope, state } = mountOneAgent()
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })
    await execute(scope, 'edit')

    const decision = await enter(scope)
    expect(decision.messages).toHaveLength(2)
    expect(messageText(decision.messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)
    expect((await enter(scope)).messages).toHaveLength(1)
  })

  it('suppresses the refresh reminder when indexing and re-querying already happened after the edit', async () => {
    const { scope, state } = mountOneAgent()
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })
    await execute(scope, 'edit')
    noteStructureIndexUse(state, { agent: { id: 'agent-1' } })
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })

    expect((await enter(scope)).messages).toHaveLength(1)
  })

  it('still asks to re-query when only the index was refreshed after an edit', async () => {
    const { scope, state } = mountOneAgent()
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })
    await execute(scope, 'edit')
    noteStructureIndexUse(state, { agent: { id: 'agent-1' } })

    const decision = await enter(scope)
    expect(decision.messages).toHaveLength(2)
    expect(messageText(decision.messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)
  })

  it('counts a background index that completes before its starting call is finally accepted', async () => {
    const { scope, state } = mountOneAgent()
    const agent = { id: 'agent-1' }
    const exec: TestToolExecution = { name: 'codegraph_index', agent, callId: 'call-background-index' }
    noteStructureQueryUse(state, { agent })
    await execute(scope, 'edit')

    noteStructureIndexJobStarted(state, exec, 'job-early')
    noteStructureIndexJobSettled(state, exec, 'job-early', true)
    // The job is done, but its starting call has not yet reached its final successful outcome.
    expect(state.agents.get('agent-1')?.hasIndexedSinceEdit).toBe(false)
    expect(state.trackedIndexCalls.size).toBe(1)
    expect(state.trackedIndexCalls.get(exec)).toMatchObject({ jobId: 'job-early', accepted: false, completed: true })

    await execute(scope, 'codegraph_index', {
      exec,
      value: startedIndexResult('/repo', 'job-early'),
    })
    expect(state.agents.get('agent-1')?.hasIndexedSinceEdit).toBe(true)
    expect(state.agents.get('agent-1')?.sawCodeTool).toBe(true)
    expect(state.trackedIndexCalls.size).toBe(0)

    await execute(scope, 'codegraph', {
      ...successfulGraphResult('codegraph', undefined),
      agentId: 'agent-1',
    })
    expect(state.agents.get('agent-1')?.hasQueried).toBe(true)
    expect(state.agents.get('agent-1')?.hasQueriedSinceIndex).toBe(true)
    expect((await enter(scope)).messages).toHaveLength(1)
  })

  it('ignores a background start result that arrives after a new task reset', async () => {
    const { scope, state } = mountOneAgent()
    const agent = { id: 'agent-1' }
    const exec: TestToolExecution = { name: 'codegraph_index', agent, callId: 'call-late-start' }
    await execute(scope, 'edit')
    noteStructureIndexJobStarted(state, exec, 'job-late-start')

    const fresh = await enter(scope, [userMessage('修复另一个问题')])
    expect(fresh.messages).toHaveLength(1)
    expect(state.agents.has('agent-1')).toBe(false)
    // Keep a tombstone for this execution so its late success cannot look like a fresh synchronous index.
    expect(state.trackedIndexCalls.get(exec)).toMatchObject({ abandoned: true, accepted: false })

    // The job belongs to the abandoned task: neither its starting call nor its eventual completion
    // may recreate the new task's state.
    await execute(scope, 'codegraph_index', {
      exec,
      value: startedIndexResult('/repo', 'job-late-start'),
    })
    expect(state.agents.has('agent-1')).toBe(false)
    noteStructureIndexJobSettled(state, exec, 'job-late-start', true)
    expect(state.agents.has('agent-1')).toBe(false)
    expect(state.trackedIndexCalls.size).toBe(0)
  })

  it('ignores a background completion after the user starts a new task', async () => {
    const { scope, state } = mountOneAgent()
    const agent = { id: 'agent-1' }
    const exec: TestToolExecution = { name: 'codegraph_index', agent, callId: 'call-background-index' }
    await execute(scope, 'edit')
    noteStructureIndexJobStarted(state, exec, 'job-old-task')
    expect(state.trackedIndexCalls.size).toBe(1)

    const fresh = await enter(scope, [userMessage('修复另一个问题')])
    expect(fresh.messages).toHaveLength(1)
    expect(state.agents.has('agent-1')).toBe(false)
    expect(state.trackedIndexCalls.get(exec)).toMatchObject({ abandoned: true, completed: false })

    noteStructureIndexJobSettled(state, exec, 'job-old-task', true)
    expect(state.agents.has('agent-1')).toBe(false)
    // The job completed, but its call has not yet delivered a final tool outcome. The abandoned
    // tombstone must survive so that late outcome is swallowed rather than credited to the new task.
    expect(state.trackedIndexCalls.get(exec)).toMatchObject({ abandoned: true, completed: true, accepted: false })

    await execute(scope, 'codegraph_index', { exec, value: startedIndexResult('/repo', 'job-old-task') })
    expect(state.agents.has('agent-1')).toBe(false)
    expect(state.trackedIndexCalls.size).toBe(0)
  })

  it('keys background jobs by execution identity and job id, not by reusable call ids', async () => {
    const { scope, state } = mountOneAgent()
    const agent = { id: 'agent-1' }
    await execute(scope, 'edit')
    const execA: TestToolExecution = { name: 'codegraph_index', agent, callId: 'call-shared' }
    const execB: TestToolExecution = { name: 'codegraph_index', agent: { id: 'agent-2' }, callId: 'call-shared' }
    noteStructureIndexJobStarted(state, execA, 'job-a')

    // Another execution object with the same call id and an invented job id must not settle or
    // accept this job. A wrong job id on the owning execution must not either.
    noteStructureIndexJobSettled(state, execB, 'job-a', true)
    noteStructureIndexJobSettled(state, execA, 'job-other', true)
    expect(state.trackedIndexCalls.get(execA)).toMatchObject({ jobId: 'job-a', accepted: false, completed: false })
    expect(state.trackedIndexCalls.size).toBe(1)

    // An unregistered successful execution is a synchronous index for its own agent, not the start
    // of this background job, and must leave this job's pending credit untouched.
    await execute(scope, 'codegraph_index', {
      exec: execB,
      value: startedIndexResult('/repo', 'job-a'),
    })
    expect(state.trackedIndexCalls.get(execA)).toMatchObject({ accepted: false, completed: false })
    expect(state.agents.get('agent-1')?.hasIndexedSinceEdit).toBe(false)
    expect(state.agents.get('agent-2')?.hasIndexedSinceEdit ?? false).toBe(false)

    await execute(scope, 'codegraph_index', { exec: execA, value: startedIndexResult('/repo', 'job-a') })
    expect(state.agents.get('agent-1')?.hasIndexedSinceEdit).toBe(false)
    expect(state.trackedIndexCalls.get(execA)).toMatchObject({ accepted: true, completed: false })
    noteStructureIndexJobSettled(state, execA, 'job-a', true)
    expect(state.agents.get('agent-1')?.hasIndexedSinceEdit).toBe(true)
    expect(state.trackedIndexCalls.size).toBe(0)
  })

  it('does not let a query that preceded the index satisfy the post-edit refresh', async () => {
    const { scope, state } = mountOneAgent()
    await execute(scope, 'edit')
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })
    noteStructureIndexUse(state, { agent: { id: 'agent-1' } })

    // First the edit reminder is due because no query existed when the edit happened; the query
    // arrived before the index and so cannot double as the post-refresh lookup.
    const editStep = await enter(scope)
    expect(messageText(editStep.messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)
    const refreshStep = await enter(scope)
    expect(messageText(refreshStep.messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)
  })

  it('reminds at most once for each stage in one task', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'read')
    expect((await enter(scope)).messages).toHaveLength(2)

    await execute(scope, 'edit')
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)

    await execute(scope, 'edit')
    await execute(scope, 'read')
    const extra = await enter(scope)
    expect(extra.messages).toHaveLength(1)
    expect((await enter(scope)).messages).toHaveLength(1)
  })

  it('resets the stages for a new genuine user task', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'read')
    expect((await enter(scope)).messages).toHaveLength(2)
    await execute(scope, 'edit')
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)

    const newTask = await enter(scope, [userMessage('再帮我看看另一个模块')])
    expect(newTask.messages).toHaveLength(1)

    await execute(scope, 'grep')
    const remindedAgain = await enter(scope, [injectedMessage('工具结果')])
    expect(remindedAgain.messages).toHaveLength(2)
    expect(messageText(remindedAgain.messages[1])).toBe(STRUCTURE_HINT_TEXT)
  })

  it('drops pending stages from the previous task when new user input arrives', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'edit')
    const newTask = await enter(scope, [userMessage('先别改这个了，帮我查另一个问题')])
    expect(newTask.messages).toHaveLength(1)

    // The next tool in the new task starts from its own first stage, not the old task's refresh.
    await execute(scope, 'read')
    const decision = await enter(scope)
    expect(messageText(decision.messages[1])).toBe(STRUCTURE_HINT_TEXT)
  })

  it('resets completed stages for a new task from a non-RPC surface', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'read')
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_HINT_TEXT)
    await execute(scope, 'edit')
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)

    const newTask = await enter(scope, [nonRpcUserMessage('看一下这个新问题的实现')])
    expect(newTask.messages).toHaveLength(1)

    await execute(scope, 'grep')
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_HINT_TEXT)
  })

  it('resets stages for attachment-only and whitespace-plus-attachment prompts', async () => {
    const prompts: readonly unknown[] = [
      attachmentPrompt([{ type: 'image' }]),
      attachmentPrompt([{ type: 'text', text: '  \n ' }, { type: 'image' }]),
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'file' }] },
    ]
    for (const prompt of prompts) {
      const { scope } = mountOneAgent()
      await execute(scope, 'read')
      expect((await enter(scope)).messages).toHaveLength(2)

      const newTask = await enter(scope, [prompt])
      expect(newTask.messages).toHaveLength(1)

      await execute(scope, 'grep')
      expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_HINT_TEXT)
    }
  })

  it('still resets when a genuine RPC prompt quotes a generated timeline notice', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'read')
    expect((await enter(scope)).messages).toHaveLength(2)

    const quote = `Continue task tree "任务" (tree-1) from its saved progress. Tasks active at the checkpoint: task-a. Preserve other user pauses and recheck blockers.`
    const newTask = await enter(scope, [userMessage(quote)])
    expect(newTask.messages).toHaveLength(1)

    await execute(scope, 'grep')
    expect(messageText((await enter(scope)).messages[1])).toBe(STRUCTURE_HINT_TEXT)
  })

  it('does not reset on injected context', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'edit')
    const decision = await enter(scope, [injectedMessage('后台任务完成')])
    expect(messageText(decision.messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)
  })

  it('does not reset stages for host-generated user notices without RPC provenance', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'read')
    const explored = await enter(scope, [timelineRemovalNotice()])
    expect(explored.messages).toHaveLength(2)
    expect(messageText(explored.messages[1])).toBe(STRUCTURE_HINT_TEXT)

    await execute(scope, 'edit')
    const edited = await enter(scope, [timelineContinuationNotice()])
    expect(messageText(edited.messages[1])).toBe(STRUCTURE_EDIT_HINT_TEXT)
    const refresh = await enter(scope, [timelineRemovalNotice('另一个 "带引号" 任务', 'tree-2')])
    expect(messageText(refresh.messages[1])).toBe(STRUCTURE_REFRESH_HINT_TEXT)
  })

  it('passes a rejected step through untouched and keeps the reminder due', async () => {
    const { scope } = mountOneAgent()
    await execute(scope, 'read')
    const reject = { kind: 'reject', messages: [] }
    const decision = await scope.preSteps[0]?.({ agent: { id: 'agent-1' }, messages: [] }, async () => reject)
    expect(decision).toEqual(reject)
    expect((await enter(scope)).messages).toHaveLength(2)
  })

  it('keeps agents apart', async () => {
    const { ctx, created } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    const a = fakeAgentScope()
    const b = fakeAgentScope()
    for (const listener of created) {
      listener({ agent: { id: 'agent-a', ctx: a } })
      listener({ agent: { id: 'agent-b', ctx: b } })
    }

    await execute(a, 'read', { agentId: 'agent-a' })
    const decisionA = await enter(a, [], 'agent-a')
    const decisionB = await enter(b, [], 'agent-b')
    expect(decisionA.messages).toHaveLength(2)
    expect(decisionB.messages).toHaveLength(1)

    await execute(b, 'read', { agentId: 'agent-b' })
    expect((await enter(b, [], 'agent-b')).messages).toHaveLength(2)
  })

  it('ignores an agent created without a scope', () => {
    const { ctx, created } = fakeContext()
    registerStructureHint(ctx, createStructureHintState())
    expect(() => {
      for (const listener of created) listener({ agent: {} })
    }).not.toThrow()
  })

  it('keys an agent without an id under one fallback identity', async () => {
    const { ctx, created } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    const scope = fakeAgentScope()
    for (const listener of created) listener({ agent: { ctx: scope } })

    await execute(scope, 'read', { exec: { name: 'read' } })
    const first = await enter(scope, [], undefined)
    expect(first.messages).toHaveLength(2)
    const second = await enter(scope, [], undefined)
    expect(second.messages).toHaveLength(1)
  })

  it('unregisters an agent hooks and forgets its task state on agent/disposed', async () => {
    const { ctx, created, emitDisposed } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    const scope = fakeAgentScope()
    for (const listener of created) listener({ agent: { id: 'agent-1', ctx: scope } })
    await execute(scope, 'read')
    expect(state.agents.has('agent-1')).toBe(true)
    const exec: TestToolExecution = { name: 'codegraph_index', agent: { id: 'agent-1' }, callId: 'call-disposed' }
    noteStructureIndexJobStarted(state, exec, 'job-disposed')
    expect(state.trackedIndexCalls.size).toBe(1)

    emitDisposed({ agent: { id: 'agent-1', ctx: scope } })
    expect(scope.names).toEqual([])
    expect(state.agents.has('agent-1')).toBe(false)
    // Disposal unregisters the result observer, so no late outcome can reach this agent; release
    // all call records immediately instead of retaining tombstones nobody can consume.
    expect(state.trackedIndexCalls.size).toBe(0)
  })

  it('removes installed agent hooks and clears task state when the plugin is disposed', async () => {
    const { ctx, created, dispose } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    const scope = fakeAgentScope()
    for (const listener of created) listener({ agent: { id: 'agent-1', ctx: scope } })
    await execute(scope, 'read')
    const exec: TestToolExecution = { name: 'codegraph_index', agent: { id: 'agent-1' }, callId: 'call-plugin-disposed' }
    noteStructureIndexJobStarted(state, exec, 'job-plugin-disposed')
    expect(state.agents.size).toBe(1)
    expect(state.trackedIndexCalls.size).toBe(1)

    dispose()
    expect(scope.names).toEqual([])
    expect(state.agents.size).toBe(0)
    expect(state.trackedIndexCalls.size).toBe(0)
  })

  it('keeps concurrent agents apart even when their tool calls share one call id', async () => {
    const { state, a, b } = mountTwoAgents()
    await execute(a, 'edit', { agentId: 'agent-a' })
    await execute(b, 'edit', { agentId: 'agent-b' })
    const execA: TestToolExecution = { callId: 'call-0', name: 'codegraph_index', agent: { id: 'agent-a' } }
    const execB: TestToolExecution = { callId: 'call-0', name: 'codegraph_index', agent: { id: 'agent-b' } }
    noteStructureIndexJobStarted(state, execA, 'job-a')
    noteStructureIndexJobStarted(state, execB, 'job-b')

    // B's starting call is finally accepted first, then A's job completes while A's final is still
    // outstanding. Neither agent has both halves of its own refresh yet.
    await execute(b, 'codegraph_index', { exec: execB, value: startedIndexResult('/repo', 'job-b') })
    noteStructureIndexJobSettled(state, execA, 'job-a', true)
    expect(state.agents.get('agent-a')?.hasIndexedSinceEdit).toBe(false)
    expect(state.agents.get('agent-b')?.hasIndexedSinceEdit).toBe(false)

    // A's final is blocked by policy. It must discard only A's background call, not B's credit.
    await execute(a, 'codegraph_index', { exec: execA, isError: true })
    noteStructureIndexJobSettled(state, execB, 'job-b', true)
    expect(state.agents.get('agent-a')?.hasIndexedSinceEdit).toBe(false)
    expect(state.agents.get('agent-b')?.hasIndexedSinceEdit).toBe(true)
  })

  it('never credits a late successful final as synchronous when both calls share an id and their jobs fail', async () => {
    const { state, a, b } = mountTwoAgents()
    await execute(a, 'edit', { agentId: 'agent-a' })
    await execute(b, 'edit', { agentId: 'agent-b' })
    const execA: TestToolExecution = { callId: 'call-0', name: 'codegraph_index', agent: { id: 'agent-a' } }
    const execB: TestToolExecution = { callId: 'call-0', name: 'codegraph_index', agent: { id: 'agent-b' } }
    noteStructureIndexJobStarted(state, execA, 'job-a')
    noteStructureIndexJobStarted(state, execB, 'job-b')

    // Both starting calls finish successfully before either job settles. A shared id must not let B's
    // success look like a synchronous index or let A's provenance consume B's outcome.
    await execute(b, 'codegraph_index', { exec: execB, value: startedIndexResult('/repo', 'job-b') })
    await execute(a, 'codegraph_index', { exec: execA, value: startedIndexResult('/repo', 'job-a') })
    expect(state.agents.get('agent-a')?.hasIndexedSinceEdit).toBe(false)
    expect(state.agents.get('agent-b')?.hasIndexedSinceEdit).toBe(false)

    noteStructureIndexJobSettled(state, execA, 'job-a', false)
    noteStructureIndexJobSettled(state, execB, 'job-b', false)
    expect(state.agents.get('agent-a')?.hasIndexedSinceEdit).toBe(false)
    expect(state.agents.get('agent-b')?.hasIndexedSinceEdit).toBe(false)
    expect(state.trackedIndexCalls.size).toBe(0)
  })

  it('keeps a failed job tombstone until its late final and does not need a call id', async () => {
    const { scope, state } = mountOneAgent()
    const agent = { id: 'agent-1' }
    await execute(scope, 'edit')
    const exec: TestToolExecution = { name: 'codegraph_index', agent }
    noteStructureIndexJobStarted(state, exec, 'job-failed-early')
    noteStructureIndexJobSettled(state, exec, 'job-failed-early', false)
    // The final success arrives later with a sync-looking value, but this execution is known to have
    // started a job and that job failed, so it must never be mistaken for a completed refresh.
    await execute(scope, 'codegraph_index', {
      exec,
      value: { operation: 'index', project_root: '/repo', status: 'completed', summary: { files_indexed: 1 } },
    })
    expect(state.agents.get('agent-1')?.hasIndexedSinceEdit).toBe(false)
    expect(state.trackedIndexCalls.size).toBe(0)
  })
})
