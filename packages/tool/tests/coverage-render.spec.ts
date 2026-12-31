import { describe, expect, it } from 'vitest'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { renderCodegraph as renderCodegraphTyped } from '../src/render.ts'
import { CODEGRAPH_PARAMETERS, CODEGRAPH_QUERY_OUTPUT_SCHEMA } from '../src/schema.ts'
import type { CodegraphToolValue } from '../src/schema.ts'

function render(value: unknown): string {
  return renderCodegraphTyped(value as CodegraphToolValue)
}

const statusBase = { operation: 'status', project_path: '/repo', indexed: false }

describe('render coverage edges', () => {
  it('renders a hunk whose source was omitted for the source budget', () => {
    const text = render({
      operation: 'review',
      project_path: '/repo',
      mode: 'hunks',
      source: 'git',
      files: [],
      hunks: [{ path: 'src/a.ts', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, source_omitted: 'budget' }],
      hunks_total: 1,
      hunks_truncated: false,
      affected: [],
      tests: null,
      tests_total: null,
      tests_truncated: null,
      skipped: [],
      skipped_total: 0,
      skipped_truncated: false,
      untracked: [],
      untracked_total: 0,
      untracked_truncated: false,
      symbols_total: 0,
      symbols_truncated: false,
      production_count: 0,
      test_count: 0,
      total: 0,
      truncated: false,
      risk: {
        test_metadata: true,
        exported: true,
        direct_production: 0,
        transitive_production: 0,
        indexed_tests: 0,
        direct_tests: 0,
        transitive_tests: 0,
        direct_callers_without_indexed_test: 0,
        direct_callers_checked: 0,
        walk_exhausted: false,
        unresolved_likely_internal: 0,
      },
    })
    expect(text).toContain('(hunk source omitted: source budget spent; narrow the review or raise max_source_chars)')
  })

  it('renders config coverage default and every gap location shape', () => {
    const text = render({
      operation: 'config',
      project_path: '/repo',
      available: true,
      sources: [],
      total_sources: 0,
      sources_truncated: false,
      keys: [],
      total_keys: 0,
      truncated: false,
      unmatched_references: [],
      total_unmatched_references: 0,
      unmatched_references_truncated: false,
      gaps: [
        { kind: 'no_path', detail: 'first' },
        { kind: 'path_only', path: 'a.yml', detail: 'second' },
        { kind: 'path_line', path: 'a.yml', line: 7, detail: 'third' },
        { kind: 'full', path: 'a.yml', line: 7, column: 3, detail: 'fourth' },
      ],
      total_gaps: 4,
      gaps_truncated: false,
    })
    expect(text).toContain('Coverage: complete.')
    expect(text).toContain('  [no_path]  first')
    expect(text).toContain('  [path_only] a.yml  second')
    expect(text).toContain('  [path_line] a.yml:7  third')
    expect(text).toContain('  [full] a.yml:7:3  fourth')
  })

  it('renders mapping issues and gaps with omitted path and line fields', () => {
    const text = render({
      operation: 'mapping',
      project_path: '/repo',
      total_tables: 0,
      truncated: false,
      tables: [],
      issues: [
        { kind: 'issue_no_path', detail: 'i0' },
        { kind: 'issue_path', path: 'x.java', detail: 'i1' },
        { kind: 'issue_line', path: 'x.java', line: 9, detail: 'i2' },
      ],
      gaps: [
        { kind: 'gap_no_path', detail: 'g0' },
        { kind: 'gap_path', path: 'y.xml', detail: 'g1' },
        { kind: 'gap_line', path: 'y.xml', line: 4, detail: 'g2' },
      ],
    })
    expect(text).toContain('  [issue_no_path]  i0')
    expect(text).toContain('  [issue_path] x.java  i1')
    expect(text).toContain('  [issue_line] x.java:9  i2')
    expect(text).toContain('  [gap_no_path]  g0')
    expect(text).toContain('  [gap_path] y.xml  g1')
    expect(text).toContain('  [gap_line] y.xml:4  g2')
  })

  it('omits workspace scope bytes for null, wrong kind, and non-array roots scopes', () => {
    expect(render({ ...statusBase, scope: null })).not.toContain('Workspace graph')
    expect(render({ ...statusBase, scope: { kind: 'other', roots: [] } })).not.toContain('Workspace graph')
    expect(render({ ...statusBase, scope: { kind: 'graph', roots: 'not-an-array' } })).not.toContain('Workspace graph')
    expect(render({ ...statusBase, scope: 'not-an-object' })).not.toContain('Workspace graph')
  })

  it('renders workspace scope with fallback graph id, labels, coverage, ids and paths', () => {
    const text = render({
      ...statusBase,
      scope: {
        kind: 'graph',
        roots: [
          { label: 'App', rootId: 'r1', path: '/a', coverage: 'indexed', filesIndexed: 3 },
          { rootId: 'r2' },
          {},
          { label: 'Gone', coverage: 'unavailable', path: '/gone', unavailableReason: 'missing' },
        ],
      },
    })
    expect(text).toContain('Workspace graph unknown (4 roots, 1 indexed):')
    expect(text).toContain('  - App (r1) [indexed, 3 files] /a')
    expect(text).toContain('  - r2 (r2) [unknown] ')
    expect(text).toContain('  - root [unknown] ')
    expect(text).toContain('  - Gone [unavailable] /gone — missing')

    const named = render({
      ...statusBase,
      scope: {
        kind: 'graph',
        graphId: 'g-abc',
        partial: true,
        roots: [{ label: 'Only', rootId: 'r9', path: '/only', coverage: 'indexed' }],
      },
    })
    expect(named).toContain('Workspace graph g-abc: Only (r9) [indexed, partial coverage] /only')
    expect(named).toContain('[graph scope] Partial coverage: roots above that are not indexed or unavailable are missing from this answer')
    expect(named).not.toContain('1 roots')
  })

  it('keeps single-root coverage signals compact and labels root-level legacy metadata', () => {
    const single = render({
      ...statusBase,
      scope: {
        kind: 'graph', graphId: 'g-one', partial: true, legacy: true, legacyAvailable: true,
        roots: [{ label: 'Only', rootId: 'r1', path: '/only', coverage: 'indexed', filesIndexed: 1 }],
      },
    })
    expect(single).toContain('Workspace graph g-one: Only (r1) [indexed, 1 file, partial coverage, legacy graph, legacy graph available] /only')
    expect(single).toContain('[graph scope] Partial coverage:')
    expect(single).not.toContain('roots,')

    const multi = render({
      ...statusBase,
      scope: {
        kind: 'graph', graphId: 'g-two', legacy: true, legacyAvailable: true,
        roots: [
          { label: 'A', path: '/a', coverage: 'indexed', filesIndexed: 1 },
          { label: 'B', path: '/b', coverage: 'unavailable', unavailableReason: 'unreadable' },
        ],
      },
    })
    expect(multi).toContain('Workspace graph g-two (2 roots, 1 indexed, legacy graph, legacy graph available):')
    expect(multi).toContain('  - A [indexed, 1 file] /a')
    expect(multi).toContain('  - B [unavailable] /b — unreadable')
    expect(multi).not.toContain('partial coverage')
  })

  it('renders review brief trim markers and full-result counts separately from omitted lists', () => {
    const risk = {
      test_metadata: true,
      exported: true,
      direct_production: 3,
      transitive_production: 0,
      indexed_tests: 2,
      direct_tests: 0,
      transitive_tests: 2,
      direct_callers_without_indexed_test: 3,
      direct_callers_checked: 3,
      walk_exhausted: false,
      unresolved_likely_internal: 0,
    }
    const text = render({
      operation: 'review',
      project_path: '/repo',
      mode: 'hunks',
      source: 'git',
      files: [],
      hunks: [],
      hunks_total: 4,
      hunks_truncated: true,
      affected: [],
      total: 5,
      truncated: true,
      tests: [],
      tests_total: 2,
      tests_truncated: true,
      skipped: [],
      skipped_total: 0,
      skipped_truncated: false,
      untracked: [],
      untracked_total: 0,
      untracked_truncated: false,
      symbols_total: 0,
      symbols_truncated: false,
      production_count: 3,
      test_count: 2,
      brief: true,
      brief_trimmed: ['hunks', 'affected', 'tests'],
      affected_total: 5,
      risk,
    })
    expect(text).toContain('Review brief:')
    expect(text).toContain('Review brief trimmed: hunks, affected, tests.')
    expect(text).toContain('Full-result counts: production_count=3, test_count=2, affected_total=5.')
    expect(text).toContain('Full-result counts (production_count, test_count, affected_total) describe the whole filtered result')
    expect(text).toContain('4 hunks exist but are omitted from this brief')
    expect(text).toContain('Direct production callers: 5 exist but are omitted from this brief')
    expect(text).toContain('Reachable indexed tests: 2 exist but are omitted from this brief')
  })

  it('accepts review brief trim markers and full-result counts in the tool output schema', () => {
    const value = {
      operation: 'review',
      project_path: '/repo',
      mode: 'hunks',
      source: 'git',
      files: [],
      hunks: [],
      hunks_total: 4,
      hunks_truncated: true,
      affected: [],
      total: 5,
      truncated: true,
      tests: [],
      tests_total: 2,
      tests_truncated: true,
      skipped: [],
      skipped_total: 0,
      skipped_truncated: false,
      untracked: [],
      untracked_total: 0,
      untracked_truncated: false,
      symbols_total: 0,
      symbols_truncated: false,
      production_count: 3,
      test_count: 2,
      brief: true,
      brief_trimmed: ['symbols', 'spans', 'hunks', 'hunk_source', 'affected', 'tests', 'skipped', 'untracked'],
      affected_total: 5,
      risk: {
        test_metadata: true,
        exported: true,
        direct_production: 3,
        transitive_production: 0,
        indexed_tests: 2,
        direct_tests: 0,
        transitive_tests: 2,
        direct_callers_without_indexed_test: 3,
        direct_callers_checked: 3,
        walk_exhausted: false,
        unresolved_likely_internal: 0,
      },
    }
    const schema = CODEGRAPH_QUERY_OUTPUT_SCHEMA as never
    expect(validateJsonSchemaValue(schema, value as never)).toEqual([])
    expect(validateJsonSchemaValue(schema, { ...value, brief_trimmed: ['not-a-marker'] } as never).length).toBeGreaterThan(0)
  })

  it('suggests the real trace parameter name when no call path is found', () => {
    const text = render({
      operation: 'trace',
      project_path: '/repo',
      from: { name: 'caller' },
      to: { name: 'callee' },
      paths: [],
    })
    expect(text).toContain('Try a greater depth,')
    expect(text).not.toContain('max_depth')
    expect(Object.hasOwn(CODEGRAPH_PARAMETERS, 'depth')).toBe(true)
    expect(Object.hasOwn(CODEGRAPH_PARAMETERS, 'max_depth')).toBe(false)
  })
})