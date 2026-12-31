import { describe, expect, it } from 'vitest'
import { applyExplainBrief, type ExplainValue } from '../src/explain-brief.ts'
import { renderCodegraph } from '../src/render.ts'

function sym(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    qualified_name: name,
    kind: 'function',
    path: 'src/a.ts',
    line: 1,
    end_line: 1,
    language: 'typescript',
    exported: true,
    ...overrides,
  }
}

function rel(name: string, overrides: Record<string, unknown> = {}) {
  return { ...sym(name), via: 'calls', site_line: 1, site_count: 1, site_path: 'src/a.ts', ...overrides }
}

function entry(name: string, isTest = false) {
  return {
    ...sym(name, { path: isTest ? 'tests/a.spec.ts' : 'src/caller.ts' }),
    via: 'calls',
    distance: 1,
    site: { path: isTest ? 'tests/a.spec.ts' : 'src/caller.ts', line: 1 },
    route: [],
    ...(isTest ? { is_test: true } : {}),
  }
}

const RISK = {
  test_metadata: true,
  exported: true,
  direct_production: 2,
  transitive_production: 1,
  indexed_tests: 1,
  direct_tests: 1,
  transitive_tests: 0,
  direct_callers_without_indexed_test: 1,
  direct_callers_checked: 2,
  walk_exhausted: false,
  unresolved_likely_internal: 0,
}

function explain(overrides: Record<string, unknown> = {}): ExplainValue {
  return {
    operation: 'explain',
    project_path: '/repo',
    symbol: sym('target', { signature: 'target(): void', docstring: 'Does the target.' }),
    ambiguous: false,
    candidates: [],
    candidates_total: 0,
    candidates_truncated: false,
    test_metadata: true,
    callers: [rel('callerA'), rel('callerB')],
    callers_total: 2,
    callers_truncated: false,
    test_callers: [rel('testCaller', { path: 'tests/a.spec.ts', is_test: true })],
    test_callers_total: 1,
    test_callers_truncated: false,
    callees: [rel('calleeA')],
    callees_total: 1,
    callees_truncated: false,
    test_callees: [rel('testCallee', { path: 'tests/a.spec.ts', is_test: true })],
    test_callees_total: 1,
    test_callees_truncated: false,
    tests: [entry('testA', true)],
    tests_total: 1,
    tests_truncated: false,
    risk: RISK,
    ...overrides,
  } as unknown as ExplainValue
}

describe('explain brief', () => {
  it('returns the original explain when it already fits both budgets', () => {
    const original = explain()
    expect(applyExplainBrief(original, { renderChars: 1_000_000, jsonChars: 1_000_000 })).toBe(original)
  })

  it('keeps every fact and marks all lists truncated when only the skeleton fits', () => {
    const original = explain()
    const exceeded = applyExplainBrief(original, { renderChars: 1, jsonChars: 1 })
    expect(exceeded.brief).toBe(true)
    expect(exceeded.brief_budget_exceeded).toBe(true)
    expect(exceeded.callers_total).toBe(2)
    expect(exceeded.test_callers_total).toBe(1)
    expect(exceeded.tests_total).toBe(1)
    expect(exceeded.risk).toEqual(RISK)
    expect(renderCodegraph(exceeded)).toContain('Brief budget exceeded:')
    const skeleton = { ...exceeded } as ExplainValue & { brief_budget_exceeded?: boolean }
    delete skeleton.brief_budget_exceeded
    const tight = applyExplainBrief(original, {
      renderChars: renderCodegraph(skeleton).length,
      jsonChars: JSON.stringify(skeleton).length,
    })
    expect(tight.brief).toBe(true)
    expect(tight.brief_budget_exceeded).toBeUndefined()
    expect(tight.callers).toEqual([])
    expect(tight.callees).toEqual([])
    expect(tight.test_callers).toEqual([])
    expect(tight.test_callees).toEqual([])
    expect(tight.tests).toEqual([])
    expect(tight.callers_truncated).toBe(true)
    expect(tight.test_callers_truncated).toBe(true)
    expect(tight.callees_truncated).toBe(true)
    expect(tight.test_callees_truncated).toBe(true)
    expect(tight.tests_truncated).toBe(true)
    expect(tight.brief_trimmed).toEqual(['callers', 'test_callers', 'callees', 'test_callees', 'tests'])
    expect(tight.callers_total).toBe(2)
    expect(tight.test_callers_total).toBe(1)
    expect(tight.callees_total).toBe(1)
    expect(tight.test_callees_total).toBe(1)
    expect(tight.tests_total).toBe(1)
    expect(tight.risk).toEqual(RISK)
    const text = renderCodegraph(tight)
    expect(text).toContain('Explain brief:')
    expect(text).toContain('Direct production callers: 2 exist but are omitted from this brief')
    expect(text).toContain('Direct test callers: 1 exist but are omitted from this brief')
    expect(text).toContain('Direct production callees: 1 exist but are omitted from this brief')
    expect(text).toContain('Direct test callees: 1 exist but are omitted from this brief')
    expect(text).toContain('Reachable indexed tests: 1 exist but are omitted from this brief')
    expect(text).toContain('Graph-only briefing:')
    expect(text).not.toContain('No indexed test reaches')
  })

  it('fills high-signal lists until both budgets stop it, naming trimmed lists', () => {
    const original = explain({
      callers: Array.from({ length: 12 }, (_, index) => rel(`productionCallerWithLongName${index}`)),
      callers_total: 12,
      callees: Array.from({ length: 12 }, (_, index) => rel(`productionCalleeWithLongName${index}`)),
      callees_total: 12,
      test_callers: Array.from({ length: 12 }, (_, index) => rel(`testCallerWithLongName${index}`, { path: 'tests/a.spec.ts', is_test: true })),
      test_callers_total: 12,
      test_callees: Array.from({ length: 12 }, (_, index) => rel(`testCalleeWithLongName${index}`, { path: 'tests/a.spec.ts', is_test: true })),
      test_callees_total: 12,
      tests: Array.from({ length: 12 }, (_, index) => entry(`testWithLongName${index}`, true)),
      tests_total: 12,
    })
    const brief = applyExplainBrief(original, { renderChars: 2500, jsonChars: 6000 })
    expect(brief.brief).toBe(true)
    expect(brief.brief_budget_exceeded).toBeUndefined()
    expect(renderCodegraph(brief).length).toBeLessThanOrEqual(2500)
    expect(JSON.stringify(brief).length).toBeLessThanOrEqual(6000)
    expect(brief.callers.length).toBeGreaterThan(0)
    expect(brief.callees.length).toBeGreaterThan(0)
    expect(brief.callers.length).toBeLessThan(12)
    expect(brief.callers_truncated).toBe(true)
    expect(brief.callees_truncated).toBe(true)
    expect(brief.tests_truncated).toBe(true)
    expect(brief.callers_total).toBe(12)
    expect(brief.brief_trimmed).toEqual(expect.arrayContaining(['callers', 'callees']))
    expect(renderCodegraph(brief)).toContain('(trimmed to fit the brief character budget; pass path to narrow, or call the dedicated operation for the full list)')
    expect(renderCodegraph(brief)).toContain('Graph-only briefing:')
  })

  it('keeps limit-truncated lists named as capped by limit when the brief does not trim them', () => {
    const original = explain({
      callers: [rel('onlyListedCaller')],
      callers_total: 5,
      callers_truncated: true,
      callees: [rel('onlyListedCallee')],
      callees_total: 5,
      callees_truncated: true,
      test_callers: [],
      test_callers_total: 3,
      test_callers_truncated: true,
      test_callees: [],
      test_callees_total: 2,
      test_callees_truncated: true,
      tests: Array.from({ length: 30 }, (_, index) => entry(`hugeTestNameThatConsumesBudget${index}`, true)),
      tests_total: 30,
    })
    const brief = applyExplainBrief(original, { renderChars: 2500, jsonChars: 6000 })
    expect(brief.brief).toBe(true)
    expect(brief.callers).toHaveLength(1)
    expect(brief.callees).toHaveLength(1)
    expect(brief.callers_truncated).toBe(true)
    expect(brief.tests!.length).toBeLessThan(30)
    expect(brief.brief_trimmed).toContain('tests')
    expect(brief.brief_trimmed).not.toContain('callers')
    const text = renderCodegraph(brief)
    expect(text).toContain('Direct production callers (1 of 5 shown):')
    expect(text).toContain('Direct production callees (1 of 5 shown):')
    expect(text).toContain('Direct test callers: 3 exist but are omitted from this brief; call the dedicated operation for the full list.')
    expect(text).toContain('Direct test callees: 2 exist but are omitted from this brief; call the dedicated operation for the full list.')
    expect(text).toContain('  (capped by limit; raise limit or narrow with path)')
  })

  it('trims ambiguous candidates while keeping the total and the no-guess hint', () => {
    const original = explain({
      symbol: null,
      ambiguous: true,
      candidates: Array.from({ length: 60 }, (_, index) => sym(`duplicateNameWithALongSuffix${index}`, { path: `src/deeply/nested/file${index}.ts` })),
      candidates_total: 60,
      callers: [],
      callers_total: 0,
      test_callers: null,
      test_callers_total: null,
      test_callers_truncated: null,
      callees: [],
      callees_total: 0,
      test_callees: null,
      test_callees_total: null,
      test_callees_truncated: null,
      tests: null,
      tests_total: null,
      tests_truncated: null,
      risk: undefined,
    })
    const brief = applyExplainBrief(original, { renderChars: 2500, jsonChars: 6000 })
    expect(brief.brief).toBe(true)
    expect(brief.symbol).toBeNull()
    expect(brief.candidates.length).toBeGreaterThan(0)
    expect(brief.candidates.length).toBeLessThan(60)
    expect(brief.candidates_total).toBe(60)
    expect(brief.candidates_truncated).toBe(true)
    expect(brief.test_callers).toBeNull()
    expect(brief.test_callers_truncated).toBeNull()
    expect(brief.test_callees).toBeNull()
    expect(brief.test_callees_truncated).toBeNull()
    expect(brief.tests).toBeNull()
    expect(brief.tests_truncated).toBeNull()
    expect(brief.brief_trimmed).toEqual(['candidates'])
    const text = renderCodegraph(brief)
    expect(text).toContain('Ambiguous name (')
    expect(text).toContain('Re-run with "path" set to the file or directory of the declaration you mean; no symbol was guessed.')
    expect(text).toContain('(candidate list trimmed to fit this brief; pass path to narrow, or call search with a higher limit)')
  })

  it('keeps unknown totals and truncation flags unknown instead of inventing zeroes', () => {
    const original = explain({
      test_callers: [],
      test_callers_total: null,
      test_callers_truncated: null,
      test_callees: [],
      test_callees_total: 0,
      test_callees_truncated: null,
      tests: Array.from({ length: 30 }, (_, index) => entry(`hugeTestNameThatConsumesBudget${index}`, true)),
      tests_total: null,
      tests_truncated: false,
      callers: Array.from({ length: 30 }, (_, index) => rel(`productionCallerWithLongName${index}`)),
      callers_total: 30,
    })
    const brief = applyExplainBrief(original, { renderChars: 2500, jsonChars: 6000 })
    expect(brief.brief).toBe(true)
    expect(brief.test_callers).toEqual([])
    expect(brief.test_callers_total).toBeNull()
    expect(brief.test_callers_truncated).toBeNull()
    expect(brief.test_callees).toEqual([])
    expect(brief.test_callees_total).toBe(0)
    expect(brief.test_callees_truncated).toBeNull()
    expect(brief.tests!.length).toBeLessThan(30)
    expect(brief.tests_total).toBeNull()
    expect(brief.tests_truncated).toBeNull()
  })

  it('keeps null test lists null while trimming callers in a brief', () => {
    const original = explain({
      test_metadata: false,
      test_callers: null, test_callers_total: null, test_callers_truncated: null,
      test_callees: null, test_callees_total: null, test_callees_truncated: null,
      tests: null, tests_total: null, tests_truncated: null,
      callers: Array.from({ length: 30 }, (_, index) => rel(`productionCallerWithLongName${index}`)),
      callers_total: 30,
    })
    const brief = applyExplainBrief(original, { renderChars: 2500, jsonChars: 6000 })
    expect(brief.brief).toBe(true)
    expect(brief.test_callers).toBeNull()
    expect(brief.test_callees).toBeNull()
    expect(brief.tests).toBeNull()
    expect(brief.test_callers_truncated).toBeNull()
    expect(brief.test_callees_truncated).toBeNull()
    expect(brief.tests_truncated).toBeNull()
    expect(brief.callers.length).toBeLessThan(30)
    expect(brief.brief_trimmed).toContain('callers')
  })

  it('renders a reachable test compactly when its call-site line is unknown', () => {
    const value = explain({
      tests: [{ ...entry('testA', true), distance: 2, site: { path: 'tests/a.spec.ts' } }],
      tests_total: 1,
    })
    const text = renderCodegraph(value)
    expect(text).toContain('  tests/a.spec.ts:1  function testA (test)  [2 hops, via calls]')
    expect(text).not.toContain('call at tests/a.spec.ts')
  })

  it('skips an oversized list item and still admits a later shorter item from the same list', () => {
    const small = rel('smallCaller')
    const oversized = rel('z'.repeat(1200))
    const emptyLists = {
      test_callers: [], test_callers_total: 0, test_callers_truncated: false,
      callees: [], callees_total: 0, callees_truncated: false,
      test_callees: [], test_callees_total: 0, test_callees_truncated: false,
      tests: [], tests_total: 0, tests_truncated: false,
      candidates: [], candidates_total: 0, candidates_truncated: false,
      test_metadata: false,
    }
    const original = explain({ ...emptyLists, test_metadata: true, callers: [oversized, small], callers_total: 2 })
    const exceeded = applyExplainBrief(original, { renderChars: 1, jsonChars: 1 })
    expect(exceeded.brief_budget_exceeded).toBe(true)
    const limits = {
      renderChars: renderCodegraph(exceeded).length + 600,
      jsonChars: JSON.stringify(exceeded).length + 900,
    }
    expect(renderCodegraph(original).length).toBeGreaterThan(limits.renderChars)
    expect(JSON.stringify(original).length).toBeGreaterThan(limits.jsonChars)
    const brief = applyExplainBrief(original, limits)
    expect(brief.brief).toBe(true)
    expect(brief.callers.map(item => item.name)).toEqual(['smallCaller'])
    expect(brief.callers_total).toBe(2)
    expect(brief.callers_truncated).toBe(true)
    expect(brief.brief_trimmed).toEqual(['callers'])
    const text = renderCodegraph(brief)
    expect(text).toContain('Direct production callers (1 of 2 shown):')
    expect(text).toContain('smallCaller')
    expect(text).toContain('trimmed to fit the brief character budget')
    expect(text).not.toContain('zzzzzzzzzzzzzzzz')
    expect(text.length).toBeLessThanOrEqual(limits.renderChars)
    expect(JSON.stringify(brief).length).toBeLessThanOrEqual(limits.jsonChars)
  })

  it('reports an accurate empty brief and truncation flags when no item in a list fits', () => {
    const oversized = rel('z'.repeat(1200))
    const original = explain({
      test_callers: [], test_callers_total: 0, test_callers_truncated: false,
      callees: [], callees_total: 0, callees_truncated: false,
      test_callees: [], test_callees_total: 0, test_callees_truncated: false,
      tests: [], tests_total: 0, tests_truncated: false,
      candidates: [], candidates_total: 0, candidates_truncated: false,
      test_metadata: false,
      callers: [oversized, oversized], callers_total: 5, callers_truncated: false,
    })
    const exceeded = applyExplainBrief(original, { renderChars: 1, jsonChars: 1 })
    const skeleton = { ...exceeded }
    delete skeleton.brief_budget_exceeded
    const limits = { renderChars: renderCodegraph(skeleton).length, jsonChars: JSON.stringify(skeleton).length }
    const brief = applyExplainBrief(original, limits)
    expect(brief.brief).toBe(true)
    expect(brief.brief_budget_exceeded).toBeUndefined()
    expect(brief.callers).toEqual([])
    expect(brief.callers_total).toBe(5)
    expect(brief.callers_truncated).toBe(true)
    expect(brief.brief_trimmed).toEqual(['callers'])
    expect(renderCodegraph(brief).length).toBeLessThanOrEqual(limits.renderChars)
    expect(JSON.stringify(brief).length).toBeLessThanOrEqual(limits.jsonChars)
  })
})
