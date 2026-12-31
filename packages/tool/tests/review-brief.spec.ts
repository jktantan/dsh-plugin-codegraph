import { describe, expect, it } from 'vitest'
import { applyReviewBrief, type ReviewValue } from '../src/review-brief.ts'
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
  direct_production: 1,
  transitive_production: 1,
  indexed_tests: 1,
  direct_tests: 1,
  transitive_tests: 0,
  direct_callers_without_indexed_test: 0,
  direct_callers_checked: 1,
  walk_exhausted: false,
  unresolved_likely_internal: 0,
  changed_symbols: 1,
  changed_exported: 1,
  changed_production_symbols: 1,
  symbols_without_indexed_test: 0,
}

function review(overrides: Record<string, unknown> = {}): ReviewValue {
  const files = [
    {
      path: 'src/a.ts',
      indexed: true,
      symbols: [sym('a1'), sym('a2'), sym('a3')],
      symbols_total: 3,
      symbols_truncated: false,
      spans: [{ start: 1, end: 1 }, { start: 5, end: 5 }],
    },
    {
      path: 'src/b.ts',
      indexed: false,
      symbols: [],
      symbols_total: 0,
      symbols_truncated: false,
      spans: [],
    },
  ]
  const hunks = [
    { path: 'src/a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, code: 'A'.repeat(200), code_start_line: 1 },
    { path: 'src/d.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 0, source_omitted: 'deletion_only' },
    { path: 'src/c.ts', old_start: 2, old_lines: 1, new_start: 2, new_lines: 1 },
    { path: 'src/e.ts', old_start: 3, old_lines: 1, new_start: 3, new_lines: 1, code: 'ok', code_truncated: true },
  ]
  return {
    operation: 'review',
    project_path: '/repo',
    mode: 'hunks',
    source: 'git',
    files,
    hunks,
    hunks_total: 4,
    hunks_truncated: false,
    affected: [entry('prod1'), entry('testAffected', true), entry('prod2')],
    total: 3,
    truncated: false,
    tests: [entry('testA', true), entry('testB', true)],
    tests_total: 2,
    tests_truncated: false,
    skipped: [{ path: 'img.png', reason: 'binary' }, { path: 'old.ts', reason: 'rename' }],
    skipped_total: 2,
    skipped_truncated: false,
    untracked: ['notes.txt'],
    untracked_total: 1,
    untracked_truncated: false,
    symbols_total: 3,
    symbols_truncated: false,
    production_count: 2,
    test_count: 1,
    risk: RISK,
    ...overrides,
  } as unknown as ReviewValue
}

describe('review brief', () => {
  it('returns the original review when it already fits both budgets', () => {
    const original = review()
    expect(applyReviewBrief(original, { renderChars: 1_000_000, jsonChars: 1_000_000 })).toBe(original)
  })

  it('keeps every changed file summary, full counts and trimmed markers under a tight brief budget', () => {
    const original = review()
    const exceeded = applyReviewBrief(original, { renderChars: 1, jsonChars: 1 })
    expect(exceeded.brief).toBe(true)
    expect(exceeded.brief_budget_exceeded).toBe(true)
    expect(exceeded.files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(renderCodegraph(exceeded)).toContain('Review brief budget exceeded:')
    const baseOnly = { ...exceeded } as ReviewValue & { brief_budget_exceeded?: boolean }
    delete baseOnly.brief_budget_exceeded
    const tight = applyReviewBrief(original, {
      renderChars: renderCodegraph(baseOnly).length,
      jsonChars: JSON.stringify(baseOnly).length,
    })
    expect(tight.brief).toBe(true)
    expect(tight.brief_budget_exceeded).toBeUndefined()
    expect(tight.files[0]).toMatchObject({ symbols: [], spans: [], symbols_total: 3, symbols_truncated: true, spans_total: 2, spans_truncated: true })
    expect(tight.files[1]).toMatchObject({ symbols: [], spans: [], symbols_total: 0, symbols_truncated: false, spans_total: 0, spans_truncated: false })
    expect(tight.hunks).toEqual([])
    expect(tight.hunks_total).toBe(4)
    expect(tight.hunks_truncated).toBe(true)
    expect(tight.affected).toEqual([])
    expect(tight.total).toBe(3)
    expect(tight.truncated).toBe(true)
    expect(tight.tests).toEqual([])
    expect(tight.tests_total).toBe(2)
    expect(tight.tests_truncated).toBe(true)
    expect(tight.skipped).toEqual([])
    expect(tight.skipped_truncated).toBe(true)
    // Dropping 'untracked' from brief_trimmed plus the freed budget line lets the tiny path be restored.
    expect(tight.untracked).toEqual(['notes.txt'])
    expect(tight.untracked_truncated).toBe(false)
    expect(tight.symbols_total).toBe(3)
    expect(tight.symbols_truncated).toBe(true)
    expect(tight.production_count).toBe(2)
    expect(tight.test_count).toBe(1)
    expect(tight.affected_total).toBe(3)
    expect(tight.brief_trimmed).toEqual(['symbols', 'spans', 'hunks', 'affected', 'tests', 'skipped'])
    const tightText = renderCodegraph(tight)
    expect(tightText).toContain('Review brief:')
    expect(tightText).toContain('Review brief trimmed: symbols, spans, hunks, affected, tests, skipped.')
    expect(tightText).toContain('Full-result counts: production_count=2, test_count=1, affected_total=3.')
    expect(tightText).toContain('4 hunks exist but are omitted from this brief')
    expect(tightText).toContain('Direct production callers: 3 exist but are omitted from this brief')
    expect(tightText).toContain('Reachable indexed tests: 2 exist but are omitted from this brief')
    expect(tightText).toContain('Skipped tracked changes: 2 reported, omitted from this brief')
    expect(tightText).toContain('Untracked files — no diff hunks, so not matched here:')
    expect(tightText).toContain('  notes.txt')
    expect(tightText).not.toContain('no hunks matched this path filter')
    expect(tightText).not.toContain('No direct production caller')
    expect(tightText).not.toContain('No indexed test reaches these')
    expect(tightText).not.toContain('Untracked files: none reported.')
  })

  it('greedily restores bounded details and trims hunk source to the brief budget', () => {
    const manySymbols = Array.from({ length: 20 }, (_, index) => sym(`s${index}`))
    const files = [
      {
        path: 'src/a.ts',
        indexed: true,
        symbols: manySymbols,
        symbols_total: 20,
        symbols_truncated: false,
        spans: Array.from({ length: 8 }, (_, index) => ({ start: index + 1, end: index + 1 })),
      },
      {
        path: 'src/b.ts',
        indexed: true,
        symbols: [sym('b1'), sym('b2'), sym('b3')],
        symbols_total: 3,
        symbols_truncated: false,
        spans: [],
      },
    ]
    const hunks = [
      { path: 'src/a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, code: 'X'.repeat(20000), code_start_line: 1 },
      { path: 'src/d.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 0, source_omitted: 'deletion_only' },
      { path: 'src/e.ts', old_start: 2, old_lines: 1, new_start: 2, new_lines: 1, code: 'ok', code_truncated: true },
      { path: 'src/c.ts', old_start: 3, old_lines: 1, new_start: 3, new_lines: 1 },
    ]
    const original = review({
      files,
      hunks,
      hunks_total: 4,
      hunks_truncated: false,
      affected: Array.from({ length: 7 }, (_, index) => entry(`p${index}`, index % 2 === 1)),
      total: 7,
      production_count: 4,
      test_count: 3,
      truncated: false,
      tests: [entry('t0', true), entry('t1', true), entry('t2', true), entry('t3', true)],
      tests_total: 4,
      tests_truncated: false,
      skipped: Array.from({ length: 7 }, (_, index) => ({ path: `img${index}.png`, reason: 'binary' })),
      skipped_total: 7,
      skipped_truncated: false,
      untracked: Array.from({ length: 7 }, (_, index) => `u${index}.txt`),
      untracked_total: 7,
      untracked_truncated: false,
      symbols_total: 23,
      symbols_truncated: false,
    })
    expect(renderCodegraph(original).length).toBeGreaterThan(15000)
    const brief = applyReviewBrief(original, { renderChars: 15000, jsonChars: 20000 })
    expect(brief.brief).toBe(true)
    expect(brief.brief_budget_exceeded).toBeUndefined()
    expect(renderCodegraph(brief).length).toBeLessThanOrEqual(15000)
    expect(JSON.stringify(brief).length).toBeLessThanOrEqual(20000)
    expect(brief.files.map((file) => file.symbols.length)).toEqual([2, 2])
    expect(brief.files[0]).toMatchObject({ symbols_total: 20, symbols_truncated: true, spans_total: 8, spans_truncated: true })
    expect(brief.files[0]!.spans).toHaveLength(5)
    expect(brief.files[1]!.spans).toEqual([])
    expect(brief.hunks.map((hunk) => hunk.path)).toEqual(['src/a.ts', 'src/e.ts', 'src/c.ts'])
    expect(brief.hunks[0]).toMatchObject({ code_start_line: 1, code_truncated: true })
    expect(brief.hunks[0]!.code).toHaveLength(2500)
    expect(brief.hunks[0]!.source_omitted).toBeUndefined()
    expect(brief.hunks[1]).toMatchObject({ path: 'src/e.ts', source_omitted: 'brief' })
    expect(brief.hunks[1]!.code).toBeUndefined()
    expect(brief.hunks[2]!.source_omitted).toBeUndefined()
    expect(brief.hunks_truncated).toBe(true)
    expect(brief.affected).toHaveLength(5)
    expect(brief.production_count).toBe(4)
    expect(brief.test_count).toBe(3)
    expect(brief.affected_total).toBe(7)
    expect(brief.brief_trimmed).toEqual(['symbols', 'spans', 'hunks', 'hunk_source', 'affected', 'tests', 'skipped', 'untracked'])
    expect(brief.truncated).toBe(true)
    expect(brief.tests).toHaveLength(3)
    expect(brief.tests_truncated).toBe(true)
    expect(brief.skipped).toHaveLength(5)
    expect(brief.skipped_truncated).toBe(true)
    expect(brief.untracked).toHaveLength(5)
    expect(brief.untracked_truncated).toBe(true)
    expect(brief.symbols_total).toBe(23)
    expect(brief.symbols_truncated).toBe(true)
    const rendered = renderCodegraph(brief)
    expect(rendered).toContain('Review brief:')
    expect(rendered).toContain('hunk source truncated to the brief budget')
    expect(rendered).toContain('hunk source omitted from this brief')
    expect(rendered).toContain('more hunks not shown in this brief')
    expect(rendered).toContain('per-file lists capped in this brief')
    expect(rendered).toContain('showing 2 of 20 intersecting declarations in this brief')
    expect(rendered).toContain('Review brief trimmed: symbols, spans, hunks, hunk_source, affected, tests, skipped, untracked.')
    expect(rendered).toContain('Full-result counts: production_count=4, test_count=3, affected_total=7.')
    expect(rendered).toContain('test list trimmed by this brief or the walk budget')
    expect(rendered).toContain('more skipped paths not shown in this brief')
    expect(rendered).toContain('more untracked paths not shown in this brief')
  })

  it('restores all hunks, code without a start line and pre-truncated hunk source', () => {
    const original = review({
      files: [{ path: 'src/a.ts', indexed: true, symbols: Array.from({ length: 40 }, (_, index) => sym(`s${index}`)), symbols_total: 40, symbols_truncated: false, spans: [{ start: 1, end: 1 }] }],
      hunks: [
        { path: 'src/a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, code: 'abc' },
        { path: 'src/b.ts', old_start: 2, old_lines: 1, new_start: 2, new_lines: 1, code: 'ok', code_truncated: true },
      ],
      hunks_total: 2,
      hunks_truncated: false,
      affected: [entry('p1'), entry('p2')],
      total: 2,
      truncated: true,
      tests: [entry('t1', true)],
      tests_total: null,
      tests_truncated: false,
      skipped: [{ path: 'x.png', reason: 'binary' }],
      skipped_total: 1,
      skipped_truncated: false,
      untracked: ['u.txt'],
      untracked_total: 1,
      untracked_truncated: false,
      symbols_total: 40,
      symbols_truncated: false,
    })
    const brief = applyReviewBrief(original, {
      renderChars: renderCodegraph(original).length - 1,
      jsonChars: JSON.stringify(original).length - 1,
    })
    expect(brief.brief).toBe(true)
    expect(brief.production_count).toBe(2)
    expect(brief.test_count).toBe(1)
    expect(brief.affected_total).toBe(2)
    expect(brief.brief_trimmed).toEqual(['symbols'])
    expect(brief.files[0]!.symbols).toHaveLength(2)
    expect(brief.files[0]!.symbols_truncated).toBe(true)
    expect(brief.hunks).toHaveLength(2)
    expect(brief.hunks[0]).toMatchObject({ path: 'src/a.ts', code: 'abc' })
    expect(brief.hunks[0]!.code_start_line).toBeUndefined()
    expect(brief.hunks[0]!.code_truncated).toBeUndefined()
    expect(brief.hunks[1]).toMatchObject({ path: 'src/b.ts', code: 'ok', code_truncated: true })
    expect(brief.hunks_truncated).toBe(false)
    expect(brief.affected).toHaveLength(2)
    expect(brief.truncated).toBe(true)
    expect(brief.tests).toHaveLength(1)
    expect(brief.tests_total).toBeNull()
    expect(brief.tests_truncated).toBe(false)
    expect(brief.skipped).toHaveLength(1)
    expect(brief.skipped_truncated).toBe(false)
    expect(brief.untracked).toHaveLength(1)
    expect(brief.untracked_truncated).toBe(false)
    expect(brief.symbols_truncated).toBe(true)
  })

  it('keeps a hunk header when its source alone would exceed the JSON budget', () => {
    const original = review({
      files: [{ path: 'src/a.ts', indexed: true, symbols: [sym('a1')], symbols_total: 1, symbols_truncated: false, spans: [{ start: 1, end: 1 }] }],
      hunks: [{ path: 'src/a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, code: 'Z'.repeat(5000), code_start_line: 1 }],
      hunks_total: 1,
      hunks_truncated: false,
      affected: [entry('p1')],
      total: 1,
      truncated: false,
      tests: [entry('t1', true)],
      tests_total: 1,
      tests_truncated: false,
      skipped: [],
      skipped_total: 0,
      skipped_truncated: false,
      untracked: [],
      untracked_total: 0,
      untracked_truncated: false,
      symbols_total: 1,
      symbols_truncated: false,
    })
    const brief = applyReviewBrief(original, { renderChars: 100000, jsonChars: 2000 })
    expect(brief.brief).toBe(true)
    expect(brief.hunks).toHaveLength(1)
    expect(brief.hunks[0]!.path).toBe('src/a.ts')
    expect(brief.hunks[0]!.code).toBeUndefined()
    expect(brief.hunks[0]!.source_omitted).toBe('brief')
    expect(brief.symbols_truncated).toBe(false)
    expect(brief.hunks_truncated).toBe(false)
    expect(brief.brief_trimmed).toEqual(['hunk_source'])
    expect(brief.affected_total).toBe(1)
    expect(brief.production_count).toBe(2)
    expect(brief.test_count).toBe(1)
    expect(renderCodegraph(brief)).toContain('hunk source omitted from this brief')
  })

  it('omits symbol lists when symbolsPerFile is zero', () => {
    const original = review()
    const brief = applyReviewBrief(original, {
      renderChars: renderCodegraph(original).length - 1,
      jsonChars: JSON.stringify(original).length - 1,
    }, { symbolsPerFile: 0 })
    expect(brief.brief).toBe(true)
    expect(brief.files[0]!.symbols).toEqual([])
    expect(brief.files[0]!.symbols_total).toBe(3)
    expect(brief.files[0]!.symbols_truncated).toBe(true)
    expect(brief.symbols_truncated).toBe(true)
    expect(brief.brief_trimmed).toContain('symbols')
    expect(brief.affected_total).toBe(3)
    expect(brief.production_count).toBe(2)
    expect(brief.test_count).toBe(1)
    expect(renderCodegraph(brief)).toContain('3 intersecting declarations omitted from this brief')
  })

  it('uses the reported lists when fallback totals are unknown', () => {
    const original = review({
      mode: 'changed',
      fallback_reason: 'git_unavailable',
      files: [{ path: 'src/a.ts', indexed: true, symbols: Array.from({ length: 40 }, (_, index) => sym(`s${index}`)), symbols_total: 40, symbols_truncated: false, spans: [] }],
      hunks: [],
      hunks_total: 0,
      hunks_truncated: false,
      affected: [],
      total: 0,
      truncated: false,
      tests: null,
      tests_total: null,
      tests_truncated: null,
      skipped: [],
      skipped_total: null,
      skipped_truncated: false,
      untracked: [],
      untracked_total: null,
      untracked_truncated: false,
      symbols_total: 40,
      symbols_truncated: false,
    })
    const brief = applyReviewBrief(original, { renderChars: 2500, jsonChars: 6000 })
    expect(brief.brief).toBe(true)
    expect(brief.skipped).toEqual([])
    expect(brief.skipped_total).toBeNull()
    expect(brief.skipped_truncated).toBe(false)
    expect(brief.untracked).toEqual([])
    expect(brief.untracked_total).toBeNull()
    expect(brief.untracked_truncated).toBe(false)
    expect(brief.files[0]!.symbols).toHaveLength(2)
    expect(brief.files[0]!.symbols_truncated).toBe(true)
    expect(brief.brief_trimmed).toEqual(['symbols'])
    expect(brief.affected_total).toBe(0)
    expect(renderCodegraph(brief)).toContain('Untracked files: unknown (git could not be queried).')
  })

  it('briefs a changed fallback without tests and keeps every skipped and untracked summary', () => {
    const original = review({
      mode: 'changed',
      fallback_reason: 'no_hunks',
      files: [
        { path: 'src/a.ts', indexed: true, symbols: [sym('a1'), sym('a2'), sym('a3')], symbols_total: 3, symbols_truncated: false, spans: [] },
        { path: 'src/b.ts', indexed: true, symbols: [], symbols_total: 3, symbols_truncated: true, spans: [] },
      ],
      hunks: [],
      hunks_total: 0,
      hunks_truncated: false,
      affected: [],
      total: 2,
      truncated: false,
      tests: null,
      tests_total: null,
      tests_truncated: null,
      skipped: Array.from({ length: 10 }, (_, index) => ({ path: `f${index}.png`, reason: 'binary' })),
      skipped_total: 10,
      skipped_truncated: false,
      untracked: Array.from({ length: 10 }, (_, index) => `u${index}.txt`),
      untracked_total: 10,
      untracked_truncated: false,
      symbols_total: 6,
      symbols_truncated: true,
    })
    const brief = applyReviewBrief(original, { renderChars: 2600, jsonChars: 1800 })
    expect(brief.brief).toBe(true)
    expect(brief.mode).toBe('changed')
    expect(brief.fallback_reason).toBe('no_hunks')
    expect(brief.tests).toBeNull()
    expect(brief.tests_total).toBeNull()
    expect(brief.tests_truncated).toBeNull()
    expect(brief.files[0]!.symbols).toHaveLength(2)
    expect(brief.files[0]!.symbols_truncated).toBe(true)
    expect(brief.files[1]!.symbols).toEqual([])
    expect(brief.skipped).toHaveLength(5)
    expect(brief.skipped_truncated).toBe(true)
    expect(brief.untracked).toHaveLength(5)
    expect(brief.untracked_truncated).toBe(true)
    expect(brief.symbols_truncated).toBe(true)
    expect(brief.brief_trimmed).toEqual(['symbols', 'skipped', 'untracked'])
    expect(brief.affected_total).toBe(2)
    const rendered = renderCodegraph(brief)
    expect(rendered).toContain('Review fallback (no_hunks):')
    expect(rendered).toContain('Review brief:')
    expect(rendered).toContain('Changed files from git diff:')
    expect(rendered).toContain('Affected by these changes: 2 exist but are omitted from this brief')
    expect(rendered).not.toContain('No indexed declarations depend on these changed files')
    expect(rendered).toContain('3 indexed declarations omitted from this brief')
    expect(rendered).toContain('showing 2 of 3 indexed declarations in this brief')
    expect(rendered).toContain('more skipped paths not shown in this brief')
    expect(rendered).toContain('more untracked paths not shown in this brief')
  })

  it('keeps the original declaration order for file symbols instead of ranking exported declarations first', () => {
    const original = review({
      files: [{
        path: 'src/a.ts', indexed: true,
        symbols: [sym('local', { exported: false }), sym('public', { exported: true })],
        symbols_total: 2, symbols_truncated: false, spans: [],
      }],
    })
    const limits = {
      renderChars: renderCodegraph(original).length - 1,
      jsonChars: JSON.stringify(original).length - 1,
    }
    const brief = applyReviewBrief(original, limits, { symbolsPerFile: 1 })
    expect(brief.brief).toBe(true)
    expect(brief.files[0]!.symbols.map(symbol => symbol.name)).toEqual(['local'])
    expect(brief.files[0]!.symbols_total).toBe(2)
    expect(brief.files[0]!.symbols_truncated).toBe(true)
    expect(brief.symbols_total).toBe(original.symbols_total)
    expect(brief.brief_trimmed).toContain('symbols')
    const text = renderCodegraph(brief)
    expect(text).toContain('local')
    expect(text).not.toContain(' public')
    expect(text.length).toBeLessThanOrEqual(limits.renderChars)
    expect(JSON.stringify(brief).length).toBeLessThanOrEqual(limits.jsonChars)
  })
})
