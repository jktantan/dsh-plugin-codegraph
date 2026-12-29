import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  STRUCTURE_HINT_TEXT,
  createStructureHintState,
  lastStructureUserText,
  noteStructureIndexJobSettled,
  noteStructureIndexJobStarted,
  noteStructureQueryUse,
  noteStructureToolCompleted,
  observeStructureToolResult,
  registerStructureHint,
  resetStructureHintTask,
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

interface FakeAgentScope {
  readonly names: string[]
  readonly preSteps: PreStepListener[]
  readonly results: ResultListener[]
  on(name: string, listener: unknown): () => boolean
}

function fakeAgentScope(options: { onUnregister?: () => void } = {}): FakeAgentScope {
  const names: string[] = []
  const preSteps: PreStepListener[] = []
  const results: ResultListener[] = []
  let notified = false
  const notify = (): void => {
    if (notified) return
    notified = true
    options.onUnregister?.()
  }
  return {
    names,
    preSteps,
    results,
    on(name: string, listener: unknown) {
      names.push(name)
      const remove = (): boolean => {
        notify()
        const named = names.indexOf(name)
        if (named >= 0) names.splice(named, 1)
        return true
      }
      if (name === 'agent/pre-step') {
        const entry = listener as PreStepListener
        preSteps.push(entry)
        return () => {
          notify()
          const index = preSteps.indexOf(entry)
          if (index >= 0) preSteps.splice(index, 1)
          const named = names.indexOf(name)
          if (named >= 0) names.splice(named, 1)
          return true
        }
      }
      if (name === 'tools/result') {
        const entry = listener as ResultListener
        results.push(entry)
        return () => {
          notify()
          const index = results.indexOf(entry)
          if (index >= 0) results.splice(index, 1)
          const named = names.indexOf(name)
          if (named >= 0) names.splice(named, 1)
          return true
        }
      }
      return remove
    },
  }
}

interface FakeAgentPayload { agent?: { id?: unknown; ctx?: FakeAgentScope } }

function fakeContext(): {
  ctx: Context
  created: ((payload: FakeAgentPayload) => void)[]
  emitDisposed: (payload: FakeAgentPayload) => void
  dispose: () => void
} {
  const created: ((payload: FakeAgentPayload) => void)[] = []
  const disposed: ((payload: FakeAgentPayload) => void)[] = []
  const effectCleanups: (() => unknown)[] = []
  const fake = {
    on(name: string, listener: (payload: FakeAgentPayload) => void) {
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

const injected = { role: 'user', source: { kind: 'recall' }, content: [{ type: 'text', text: 'tool result' }] }

describe('structure-hint coverage edges', () => {
  it('ignores malformed code-tool completion contexts', () => {
    const state = createStructureHintState()
    expect(() => noteStructureToolCompleted(state, null)).not.toThrow()
    expect(() => noteStructureToolCompleted(state, 42)).not.toThrow()
    expect(() => noteStructureToolCompleted(state, { name: 123 })).not.toThrow()
    expect(state.agents.size).toBe(0)
  })

  it('ignores malformed and duplicate background-index bookkeeping', () => {
    const state = createStructureHintState()
    expect(() => noteStructureIndexJobStarted(state, null, 'job-null')).not.toThrow()
    const exec = { name: 'codegraph_index', agent: { id: 'agent-1' } }
    noteStructureIndexJobStarted(state, exec, 'job-first')
    noteStructureIndexJobStarted(state, exec, 'job-second')
    expect(state.trackedIndexCalls.get(exec)?.jobId).toBe('job-first')
    expect(state.trackedIndexCalls.size).toBe(1)
    expect(() => noteStructureIndexJobSettled(state, null, 'job-first', true)).not.toThrow()
    noteStructureIndexJobSettled(state, exec, 'job-first', true)
    noteStructureIndexJobSettled(state, exec, 'job-first', true)
    expect(state.trackedIndexCalls.get(exec)).toMatchObject({ completed: true, failed: false })

    const failedExec = { name: 'codegraph_index', agent: { id: 'agent-1' } }
    noteStructureIndexJobStarted(state, failedExec, 'job-fail')
    noteStructureIndexJobSettled(state, failedExec, 'job-fail', false)
    noteStructureIndexJobSettled(state, failedExec, 'job-fail', false)
    expect(state.trackedIndexCalls.get(failedExec)).toMatchObject({ completed: false, failed: true })
  })

  it('ignores malformed final tool outcomes', () => {
    const state = createStructureHintState()
    expect(() => observeStructureToolResult(state, null, { isError: false })).not.toThrow()
    expect(() => observeStructureToolResult(state, 7, { isError: false })).not.toThrow()
    expect(() => observeStructureToolResult(state, { name: 'read', agent: { id: 'a' } }, null)).not.toThrow()
    expect(() => observeStructureToolResult(state, { name: 'codegraph', agent: { id: 'a' } }, 'bad')).not.toThrow()
    expect(state.agents.size).toBe(0)
  })

  it('keeps another agent’s tracked background call when one agent is disposed', () => {
    const { ctx, created, emitDisposed } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    const scopeA = fakeAgentScope()
    const scopeB = fakeAgentScope()
    for (const listener of created) {
      listener({ agent: { id: 'agent-a', ctx: scopeA } })
      listener({ agent: { id: 'agent-b', ctx: scopeB } })
    }
    noteStructureQueryUse(state, { agent: { id: 'agent-a' } })
    noteStructureQueryUse(state, { agent: { id: 'agent-b' } })
    const trackedB = { name: 'codegraph_index', agent: { id: 'agent-b' } }
    noteStructureIndexJobStarted(state, trackedB, 'job-b')
    emitDisposed({ agent: { id: 'agent-a', ctx: scopeA } })
    expect(state.agents.has('agent-a')).toBe(false)
    expect(state.agents.has('agent-b')).toBe(true)
    expect(state.trackedIndexCalls.get(trackedB)?.jobId).toBe('job-b')
  })

  it('resets only the new task’s agent and releases accepted calls, retaining other agents and tombstones', () => {
    const state = createStructureHintState()
    noteStructureQueryUse(state, { agent: { id: 'agent-1' } })
    const accepted = { name: 'codegraph_index', agent: { id: 'agent-1' } }
    const pending = { name: 'codegraph_index', agent: { id: 'agent-1' } }
    const other = { name: 'codegraph_index', agent: { id: 'agent-2' } }
    noteStructureIndexJobStarted(state, accepted, 'job-accepted')
    noteStructureIndexJobStarted(state, pending, 'job-pending')
    noteStructureIndexJobStarted(state, other, 'job-other')
    observeStructureToolResult(state, accepted, { isError: false })
    expect(state.trackedIndexCalls.get(accepted)?.accepted).toBe(true)
    resetStructureHintTask(state, { agent: { id: 'agent-1' } })
    expect(state.agents.has('agent-1')).toBe(false)
    expect(state.trackedIndexCalls.has(accepted)).toBe(false)
    expect(state.trackedIndexCalls.get(pending)?.abandoned).toBe(true)
    expect(state.trackedIndexCalls.get(other)?.abandoned).toBe(false)
  })

  it('skips malformed content parts and non-string part types in user text detection', () => {
    const message = {
      role: 'user',
      source: { kind: 'user' },
      content: [null, 5, { type: 99 }, { type: 'text', text: '  hello  ' }],
    }
    expect(lastStructureUserText([message])).toBe('hello')
    const textWithNumericPayload = {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 7 }],
    }
    expect(lastStructureUserText([textWithNumericPayload])).toBe('')
  })

  it('tolerates a re-entrant disposal that removes a sibling entry during listener cleanup', () => {
    const { ctx, created, emitDisposed } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    const scope = fakeAgentScope({ onUnregister: () => emitDisposed({ agent: { id: 'agent-a', ctx: scope } }) })
    for (const listener of created) {
      listener({ agent: { id: 'agent-a', ctx: scope } })
      listener({ agent: { id: 'agent-b', ctx: scope } })
    }
    expect(() => emitDisposed({ agent: { id: 'agent-a', ctx: scope } })).not.toThrow()
    expect(scope.names).toEqual([])
  })

  it('keeps fallback-identity state until the last id-less agent is disposed', async () => {
    const { ctx, created, emitDisposed } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    const scopeA = fakeAgentScope()
    const scopeB = fakeAgentScope()
    for (const listener of created) {
      listener({ agent: { ctx: scopeA } })
      listener({ agent: { ctx: scopeB } })
    }
    scopeA.results[0]?.({ name: 'read', agent: {} }, { isError: false })
    expect(state.agents.has('unknown-agent')).toBe(true)
    emitDisposed({ agent: { ctx: scopeA } })
    expect(state.agents.has('unknown-agent')).toBe(true)
    const decision = await scopeB.preSteps[0]?.({ agent: {}, messages: [injected] }, async () => ({ kind: 'enter', messages: [injected] }))
    expect(decision?.messages).toHaveLength(2)
    expect((decision?.messages[1] as { content: { text: string }[] }).content[0]?.text).toBe(STRUCTURE_HINT_TEXT)
    emitDisposed({ agent: { ctx: scopeB } })
    expect(state.agents.has('unknown-agent')).toBe(false)
  })

  it('ignores agent/disposed payloads without a scope', () => {
    const { ctx, emitDisposed } = fakeContext()
    const state = createStructureHintState()
    registerStructureHint(ctx, state)
    expect(() => emitDisposed({})).not.toThrow()
    expect(() => emitDisposed({ agent: { id: 'without-scope' } })).not.toThrow()
  })
})