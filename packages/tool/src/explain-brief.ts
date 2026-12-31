/**
 * Deterministic character budgets for `explain` answers.
 *
 * A briefing that would exceed either budget is reduced in a fixed round-robin order until both
 * the rendered text and its JSON fit. Nothing is dropped silently: every list keeps its original
 * total and gains a truncated flag, `brief_trimmed` names the lists cut by this budget, and the
 * renderer says how to narrow the query. Totals, subject, risk and freshness are never trimmed.
 * @module @jktantan/dsh-plugin-codegraph-tool/explain-brief
 */

import { renderCodegraph } from './render.ts'
import type { CodegraphQueryValue } from './schema.ts'

/** The query value narrowed to the `explain` member. */
export type ExplainValue = Extract<CodegraphQueryValue, { operation: 'explain' }>

/** Default rendered-text budget, in JavaScript string characters (UTF-16 code units). */
export const EXPLAIN_BRIEF_RENDER_CHARS = 2500
/** Default JSON budget, in JavaScript string characters (UTF-16 code units). */
export const EXPLAIN_BRIEF_JSON_CHARS = 6000

/** Character budgets an explain answer must fit after briefing. */
export interface ExplainBriefLimits {
  readonly renderChars: number
  readonly jsonChars: number
}

type ExplainList = NonNullable<ExplainValue['brief_trimmed']>[number]

interface ExplainState {
  candidates: ExplainValue['candidates']
  callers: ExplainValue['callers']
  testCallers: ExplainValue['test_callers']
  callees: ExplainValue['callees']
  testCallees: ExplainValue['test_callees']
  tests: ExplainValue['tests']
}

interface ExplainListSource {
  readonly key: ExplainList
  readonly originalLength: number
  readonly items: readonly unknown[]
  readonly get: (state: ExplainState) => readonly unknown[]
  readonly set: (state: ExplainState, items: readonly unknown[]) => ExplainState
}

function fits(value: ExplainValue, limits: ExplainBriefLimits): boolean {
  return renderCodegraph(value).length <= limits.renderChars && JSON.stringify(value).length <= limits.jsonChars
}

/** Keep every original total and flag; only the visible lists shrink. */
function finalize(original: ExplainValue, state: ExplainState): ExplainValue {
  const trimmed: ExplainList[] = []
  if (state.candidates.length < original.candidates.length) trimmed.push('candidates')
  if (state.callers.length < original.callers.length) trimmed.push('callers')
  if (original.test_callers !== null && state.testCallers !== null && state.testCallers.length < original.test_callers.length) trimmed.push('test_callers')
  if (state.callees.length < original.callees.length) trimmed.push('callees')
  if (original.test_callees !== null && state.testCallees !== null && state.testCallees.length < original.test_callees.length) trimmed.push('test_callees')
  if (original.tests !== null && state.tests !== null && state.tests.length < original.tests.length) trimmed.push('tests')
  const testTruncated = (shown: number, originalList: readonly unknown[] | null, originalTruncated: boolean | null, total: number | null): boolean | null =>
    originalList === null || originalTruncated === null || total === null ? null : originalTruncated || shown < total
  return {
    ...original,
    candidates: state.candidates,
    candidates_truncated: original.candidates_truncated || state.candidates.length < original.candidates_total,
    callers: state.callers,
    callers_truncated: original.callers_truncated || state.callers.length < original.callers_total,
    test_callers: state.testCallers,
    test_callers_truncated: testTruncated(state.testCallers?.length ?? 0, original.test_callers, original.test_callers_truncated, original.test_callers_total),
    callees: state.callees,
    callees_truncated: original.callees_truncated || state.callees.length < original.callees_total,
    test_callees: state.testCallees,
    test_callees_truncated: testTruncated(state.testCallees?.length ?? 0, original.test_callees, original.test_callees_truncated, original.test_callees_total),
    tests: state.tests,
    tests_truncated: testTruncated(state.tests?.length ?? 0, original.tests, original.tests_truncated, original.tests_total),
    brief: true,
    brief_trimmed: trimmed,
  }
}

/**
 * Fit one explain value into both character budgets. A value that already fits is returned
 * unchanged. Otherwise lists are filled round-robin in a fixed order, keeping each addition only
 * when the whole answer still fits. An item that does not fit is skipped while later, shorter items
 * in that list are still tried; order within every list is preserved. `brief_trimmed` names lists the budget shortened; an answer
 * whose unshrinkable skeleton already exceeds a budget keeps every fact and sets
 * `brief_budget_exceeded` instead of hiding a list or pretending the answer is complete.
 * @param original - the canonical explain value from the tool's dispatch.
 * @param limits - rendered-text and JSON character budgets.
 * @returns the original value, or a budgeted brief with explicit totals and truncation.
 */
export function applyExplainBrief(original: ExplainValue, limits: ExplainBriefLimits): ExplainValue {
  if (fits(original, limits)) return original
  let state: ExplainState = {
    candidates: [],
    callers: [],
    testCallers: original.test_callers === null ? null : [],
    callees: [],
    testCallees: original.test_callees === null ? null : [],
    tests: original.tests === null ? null : [],
  }
  const skeleton = finalize(original, state)
  if (!fits(skeleton, limits)) return { ...skeleton, brief_budget_exceeded: true }
  const lists: ExplainListSource[] = [
    { key: 'callers', originalLength: original.callers.length, items: original.callers, get: s => s.callers, set: (s, items) => ({ ...s, callers: items as ExplainValue['callers'] }) },
    { key: 'callees', originalLength: original.callees.length, items: original.callees, get: s => s.callees, set: (s, items) => ({ ...s, callees: items as ExplainValue['callees'] }) },
    { key: 'tests', originalLength: original.tests?.length ?? 0, items: original.tests ?? [], get: s => s.tests!, set: (s, items) => ({ ...s, tests: items as ExplainValue['tests'] }) },
    { key: 'test_callers', originalLength: original.test_callers?.length ?? 0, items: original.test_callers ?? [], get: s => s.testCallers!, set: (s, items) => ({ ...s, testCallers: items as ExplainValue['test_callers'] }) },
    { key: 'test_callees', originalLength: original.test_callees?.length ?? 0, items: original.test_callees ?? [], get: s => s.testCallees!, set: (s, items) => ({ ...s, testCallees: items as ExplainValue['test_callees'] }) },
    { key: 'candidates', originalLength: original.candidates.length, items: original.candidates, get: s => s.candidates, set: (s, items) => ({ ...s, candidates: items as ExplainValue['candidates'] }) },
  ]
  // Each list has its own cursor. A large item that does not fit is skipped, not a reason to stop
  // trying the rest of that list: a later shorter item may still fit. Cursors advance exactly once
  // per item, so the loop always terminates after one full round-robin pass over the originals.
  const cursors = new Map<ExplainList, number>()
  let remaining = lists.reduce((total, list) => total + list.items.length, 0)
  while (remaining > 0) {
    for (const list of lists) {
      const index = cursors.get(list.key) ?? 0
      if (index >= list.items.length) continue
      cursors.set(list.key, index + 1)
      remaining -= 1
      const next = list.set(state, [...list.get(state), list.items[index]])
      const candidate = finalize(original, next)
      if (fits(candidate, limits)) state = next
    }
  }
  return finalize(original, state)
}
