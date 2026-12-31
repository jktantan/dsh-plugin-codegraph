import { describe, expect, it } from 'vitest'
import { applyOutputBudget, type OutputBudgetLimits } from '../src/output-budget.ts'
import { renderCodegraph } from '../src/render.ts'
import type { CodegraphQueryValue } from '../src/schema.ts'

type Any = Record<string, any>

const TIGHT: OutputBudgetLimits = { renderChars: 1, jsonChars: 1 }
const LONG = 'x'.repeat(80)

function apply(value: Any, limits: OutputBudgetLimits = TIGHT): Any {
  return applyOutputBudget(value as unknown as CodegraphQueryValue, limits) as Any
}

function render(value: Any): string {
  return renderCodegraph(value as unknown as CodegraphQueryValue)
}

function sym(name: string, overrides: Any = {}) {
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

function relation(name: string, overrides: Any = {}) {
  return {
    ...sym(name),
    via: 'calls',
    site_line: 1,
    site_count: 1,
    site_path: 'src/caller.ts',
    site_code: 'call()',
    site_code_truncated: false,
    ...overrides,
  }
}

function affected(name: string, overrides: Any = {}) {
  return {
    ...sym(name),
    via: 'calls',
    distance: 2,
    site: { path: 'src/caller.ts', line: 1 },
    route: [relation('mid')],
    site_code: 'call()',
    ...overrides,
  }
}

function nodeValue(code: string): Any {
  return {
    operation: 'node', project_path: '/repo',
    symbol: sym('boundary', { docstring: LONG, signature: LONG }),
    code, code_truncated: false, alternatives: [], incoming: [], outgoing: [],
    ambiguous: false, candidates: [],
  }
}

function field(name: string) {
  return { name, qualified_name: name, path: 'src/E.java', line: 1, source: 'annotation' }
}

function column(name: string, fields: Any[] = [field(name + '_field')]) {
  return { column: name, has_ddl: true, fields }
}

function entity(name: string) {
  return { name, qualified_name: name, path: 'src/E.java', line: 1, source: 'annotation' }
}

describe('output-budget boundary behavior', () => {
  it('keeps empty node source as an empty string but explicitly omits a one-character source that cannot be shortened in place', () => {
    const emptyOriginal = nodeValue('')
    const empty = apply(emptyOriginal)
    expect(empty.code).toBe('')
    expect(empty.code_omitted).toBeUndefined()
    expect(empty.budget_omitted).toEqual(['docstrings', 'signatures'])
    expect(empty.budget_exceeded).toBe(true)
    const emptyText = render(empty)
    expect(emptyText).not.toContain('source omitted by the output budget')
    expect(emptyText).toContain('Trimmed: docstrings, signatures.')

    const single = apply(nodeValue('x'))
    expect(single.code).toBeNull()
    expect(single.code_omitted).toBe('output_budget')
    expect(single).not.toHaveProperty('code_truncated')
    expect(single.budget_omitted).toEqual(['code', 'docstrings', 'signatures'])
    const singleText = render(single)
    expect(singleText).toContain('source omitted by the output budget')
    expect(singleText).not.toContain('source truncated by the output budget')
  })

  it('leaves trace hops without call-site source untouched instead of claiming that source was omitted', () => {
    const original: Any = {
      operation: 'trace', project_path: '/repo', from: sym('caller'), to: sym('callee'),
      paths: Array.from({ length: 3 }, () => [sym('caller'), relation('mid', { site_code: undefined }), relation('callee', { site_code: undefined })]),
      paths_total: 3, paths_truncated: false, ambiguous: false, from_candidates: [], to_candidates: [],
    }
    for (const path of original.paths) for (const hop of path.slice(1)) delete hop.site_code
    original.paths[0][1].docstring = LONG
    original.paths[0][1].signature = LONG
    const tight = apply(original)
    expect(tight.paths).toHaveLength(1)
    expect(tight.paths_total).toBe(3)
    expect(tight.paths_truncated).toBe(true)
    expect(tight.paths[0][1]).not.toHaveProperty('site_code')
    expect(tight.paths[0][1].site_code_omitted).toBeUndefined()
    expect(tight.budget_omitted).toEqual(['paths', 'docstrings', 'signatures'])
    expect(tight.budget_exceeded).toBe(true)
    const text = render(tight)
    expect(text).toContain('paths from caller to callee (trimmed by the output budget):')
    expect(text).not.toContain('source omitted by the output budget; pass full: true for call-site source')
    expect(text).toContain('call site src/caller.ts:1: (source not included — the call-site source budget is spent or the file could not be read)')
  })

  it('keeps unavailable review tests and sourceless hunks unlabelled while recording missing list totals', () => {
    const risk = {
      test_metadata: true, exported: true, direct_production: 1, transitive_production: 1,
      indexed_tests: 1, direct_tests: 1, transitive_tests: 0, direct_callers_without_indexed_test: 0,
      direct_callers_checked: 1, walk_exhausted: false, unresolved_likely_internal: 0,
      changed_symbols: 1, changed_exported: 1, changed_production_symbols: 1, symbols_without_indexed_test: 0,
    }
    const original: Any = {
      operation: 'review', project_path: '/repo', mode: 'hunks', source: 'git',
      files: [{ path: 'src/a.ts', indexed: true, symbols: [sym('s0', { docstring: LONG, signature: LONG }), sym('s1')], symbols_total: 2, symbols_truncated: false, spans: [{ start: 1, end: 1 }, { start: 2, end: 2 }] }],
      hunks: [
        { path: 'src/a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1 },
        { path: 'src/a.ts', old_start: 5, old_lines: 1, new_start: 5, new_lines: 1, source_omitted: 'deletion_only' },
      ],
      hunks_total: 2, hunks_truncated: false,
      affected: [affected('a0', { docstring: LONG, signature: LONG }), affected('a1')], total: 2, truncated: false,
      tests: null, tests_total: 2, tests_truncated: false,
      skipped: [{ path: 'img.png', reason: 'binary' }, { path: 'old.ts', reason: 'rename' }],
      untracked: ['notes.txt', 'new.ts'],
      symbols_total: 2, symbols_truncated: false, production_count: 2, test_count: 2, risk,
    }
    const tight = apply(original)
    expect(tight.hunks).toHaveLength(1)
    expect(tight.hunks[0]).toMatchObject({ path: 'src/a.ts', old_start: 1 })
    expect(tight.hunks[0]).not.toHaveProperty('code')
    expect(tight.hunks[0].source_omitted).toBeUndefined()
    expect(tight.tests).toBeNull()
    expect(tight).toMatchObject({
      tests_total: 2, tests_truncated: false, total: 2, truncated: true, production_count: 2, test_count: 2,
      hunks_total: 2, hunks_truncated: true, skipped_total: 2, skipped_truncated: true, untracked_total: 2, untracked_truncated: true,
      symbols_total: 2, symbols_truncated: true,
    })
    expect(tight.affected).toHaveLength(1)
    expect(tight.affected[0]).toMatchObject({ name: 'a0', route: [], site_code_omitted: 'output_budget' })
    expect(tight.affected[0]).not.toHaveProperty('site_code')
    expect(tight.files[0]).toMatchObject({ symbols_total: 2, symbols_truncated: true, spans_total: 2, spans_truncated: true })
    expect(tight.files[0].symbols).toHaveLength(1)
    expect(tight.files[0].spans).toHaveLength(1)
    expect(tight.skipped).toEqual([{ path: 'img.png', reason: 'binary' }])
    expect(tight.untracked).toEqual(['notes.txt'])
    expect(tight.budget_omitted).toEqual(['hunks', 'call-site source', 'routes', 'affected', 'files[].symbols', 'files[].spans', 'skipped', 'untracked', 'docstrings', 'signatures'])
    const text = render(tight)
    expect(text).toContain('(hunk source not included)')
    expect(text).not.toContain('hunk source omitted by the output budget')
    expect(text).toContain('Reachable indexed tests: unavailable (test metadata is absent from this graph).')
    expect(text).toContain('Skipped tracked changes (showing first 1):')
    expect(text).toContain('Untracked files (showing first 1) — no diff hunks, so not matched here:')
  })

  it('preserves historical mapping totals on one-item tables and records shorter nested lists without losing them', () => {
    const original: Any = {
      operation: 'mapping', project_path: '/repo', total_tables: 4, truncated: false,
      tables: [
        { table: 'defined', columns: [column('d')], entities: [entity('dE')], columns_total: 9, entities_total: 9 },
        { table: 'fields', columns: [column('a'), { ...column('b'), fields_total: 9 }], entities: [entity('aE')] },
        { table: 'undefined', columns: [column('u')], entities: [entity('uE')] },
        { table: 'big', columns: [{ ...column('g'), fields: [field('g1'), field('g2')] }, { ...column('h'), fields_total: 4 }], entities: [entity('gE1'), entity('gE2')] },
      ],
      issues: [], gaps: [],
    }
    const tight = apply(original)
    expect(tight.tables).toHaveLength(1)
    expect(tight.tables[0]).toMatchObject({ table: 'defined', columns_total: 9, entities_total: 9, columns_truncated: false, entities_truncated: false })
    expect(tight.tables[0].columns).toHaveLength(1)
    expect(tight.tables[0].entities).toHaveLength(1)
    expect(tight.tables[0].columns[0].fields).toHaveLength(1)
    expect(tight.tables[0].columns[0]).not.toHaveProperty('fields_total')
    expect(tight).toMatchObject({ tables_total: 4, tables_truncated: true, columns_total: 14, columns_truncated: true, entities_total: 13, entities_truncated: true })
    expect(tight.budget_omitted).toEqual(['mapping fields', 'mapping entities', 'mapping columns', 'mapping tables'])
    expect(tight.budget_exceeded).toBe(true)
    const text = render(tight)
    expect(text).toContain('table defined')
    expect(text).toContain('d_field')
    expect(text).toContain('dE')
    expect(text).toContain('showing 1 of 4 tables')
  })

  it('derives mapping totals from the actual one-item lists when no per-table or mapping totals were supplied', () => {
    const original: Any = {
      operation: 'mapping', project_path: '/repo', total_tables: 3, truncated: false,
      tables: ['t0', 't1', 't2'].map(name => ({ table: name, columns: [column(name + '_c')], entities: [entity(name + '_e')] })),
      issues: [], gaps: [],
    }
    const tight = apply(original)
    expect(tight.tables).toHaveLength(1)
    expect(tight.tables[0].table).toBe('t0')
    expect(tight.tables[0]).not.toHaveProperty('columns_total')
    expect(tight.tables[0]).not.toHaveProperty('entities_total')
    expect(tight).toMatchObject({
      tables_total: 3, tables_truncated: true, columns_total: 3, columns_truncated: true,
      entities_total: 3, entities_truncated: true,
    })
    expect(tight.budget_omitted).toEqual(['mapping tables'])
    const text = render(tight)
    expect(text).toContain('table t0')
    expect(text).toContain('columns:')
    expect(text).toContain('entities:')
    expect(text).toContain('showing 1 of 3 tables')
  })

  it('does not invent status languages for an older payload that omits them', () => {
    const original: Any = {
      operation: 'status', project_path: '/repo', indexed: true, format_version: 5,
      file_count: 1, symbol_count: 2, edge_count: 1, indexed_at: null,
    }
    const tight = apply(original)
    expect(tight).not.toHaveProperty('languages')
    expect(tight.budget_omitted ?? []).not.toContain('languages')
    expect(tight.budget_exceeded).toBe(true)
    const text = render(tight)
    expect(text).toContain('Languages: none.')
    expect(text).toContain('1 files, 2 symbols, 1 relationships.')
  })

  it('derives the full symbol_at candidate count before trimming an older payload without candidates_total', () => {
    const original: Any = {
      operation: 'symbol_at', project_path: '/repo', file: 'src/a.ts', line: 1, symbol: null, ambiguous: true, candidates_truncated: false,
      candidates: [sym('c0', { docstring: LONG, signature: LONG }), sym('c1', { signature: LONG }), sym('c2', { signature: LONG })],
    }
    const tight = apply(original)
    expect(tight.candidates).toHaveLength(1)
    expect(tight.candidates_total).toBe(3)
    expect(tight.candidates_truncated).toBe(true)
    expect(tight.budget_omitted).toEqual(['docstrings', 'candidates', 'signatures'])
    expect(tight.budget_exceeded).toBe(true)
    const text = render(tight)
    expect(text).toContain('Ambiguous position (1 of 3 candidates shown; trimmed by the output budget):')
    expect(text).toContain('pass full: true or raise the output budget for all candidates')
  })
})
