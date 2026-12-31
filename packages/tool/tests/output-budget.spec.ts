import { describe, expect, it } from 'vitest'
import {
  applyOutputBudget,
  OUTPUT_BUDGET_JSON_CHARS,
  OUTPUT_BUDGET_RENDER_CHARS,
  type OutputBudgetLimits,
} from '../src/output-budget.ts'
import { renderCodegraph } from '../src/render.ts'
import type { CodegraphQueryValue } from '../src/schema.ts'

type Any = Record<string, any>

const TIGHT: OutputBudgetLimits = { renderChars: 1, jsonChars: 1 }
const LONG = 'x'.repeat(80)

function apply(value: Any, limits: OutputBudgetLimits = TIGHT): Any {
  return applyOutputBudget(value as unknown as CodegraphQueryValue, limits) as Any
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

function hop(name: string) {
  return relation(name)
}

function affected(name: string, overrides: Any = {}) {
  return {
    ...sym(name),
    via: 'calls',
    distance: 2,
    site: { path: 'src/caller.ts', line: 1 },
    route: [hop('mid')],
    site_code: 'call()',
    ...overrides,
  }
}

function searchValue(count = 5, extras: Any = {}) {
  return {
    operation: 'search',
    project_path: '/repo',
    symbols: Array.from({ length: count }, (_, index) => sym(`s${index}`, { docstring: LONG, signature: LONG })),
    total: count,
    truncated: false,
    ...extras,
  }
}

function callersValue(count = 4, withSite = true) {
  return {
    operation: 'callers',
    project_path: '/repo',
    symbol: sym('target'),
    relations: Array.from({ length: count }, (_, index) => relation(`caller${index}`, {
      docstring: LONG,
      signature: LONG,
      ...withSite && index % 2 === 0 ? {} : { site_code: undefined },
    })),
    ambiguous: false,
    candidates: [],
    total: count,
    truncated: false,
  }
}

function calleesValue(count = 4) {
  return {
    operation: 'callees',
    project_path: '/repo',
    symbol: sym('target'),
    relations: Array.from({ length: count }, (_, index) => relation(`callee${index}`, { docstring: LONG, signature: LONG })),
    ambiguous: false,
    candidates: [],
    total: count,
    truncated: false,
  }
}

function impactValue(entries: Any[]) {
  return {
    operation: 'impact',
    project_path: '/repo',
    symbol: sym('target'),
    affected: entries,
    ambiguous: false,
    candidates: [],
    production_count: entries.filter(entry => entry.is_test !== true).length,
    test_count: entries.filter(entry => entry.is_test === true).length,
    total: entries.length,
    truncated: false,
  }
}

function changedValue(fileCount = 2, affectedEntries: Any[] = []) {
  return {
    operation: 'changed',
    project_path: '/repo',
    source: 'git',
    files: Array.from({ length: fileCount }, (_, index) => ({
      path: `src/f${index}.ts`,
      indexed: true,
      symbols: [sym(`a${index}`, { docstring: LONG, signature: LONG }), sym(`b${index}`), sym(`c${index}`)],
      symbols_total: 3,
      symbols_truncated: false,
    })),
    affected: affectedEntries,
    production_count: affectedEntries.filter(entry => entry.is_test !== true).length,
    test_count: affectedEntries.filter(entry => entry.is_test === true).length,
    total: affectedEntries.length,
    truncated: false,
  }
}

function testsValue(count = 4) {
  const tests = Array.from({ length: count }, (_, index) => affected(`test${index}`, {
    is_test: true,
    path: 'tests/a.spec.ts',
    docstring: LONG,
    signature: LONG,
  }))
  return {
    operation: 'tests',
    project_path: '/repo',
    symbol: sym('target'),
    tests,
    ambiguous: false,
    candidates: [],
    total: count,
    truncated: false,
  }
}

function filesValue(fileCount = 3, issueCount = 3) {
  return {
    operation: 'files',
    project_path: '/repo',
    files: Array.from({ length: fileCount }, (_, index) => ({ path: `f${index}.ts`, language: 'typescript', size: 10, symbol_count: 1 })),
    issues: Array.from({ length: issueCount }, (_, index) => ({ path: `bad${index}.ts`, reason: 'excluded', detail: 'detail', indexed: false })),
    issue_total: issueCount,
    issues_truncated: false,
    total: fileCount,
    truncated: false,
  }
}

function outlineValue(count = 5) {
  return {
    operation: 'outline',
    project_path: '/repo',
    file: 'src/a.ts',
    symbols: Array.from({ length: count }, (_, index) => sym(`s${index}`, { docstring: LONG, signature: LONG })),
    total: count,
    truncated: false,
  }
}

function unresolvedValue(count = 4) {
  return {
    operation: 'unresolved',
    project_path: '/repo',
    sites: Array.from({ length: count }, (_, index) => ({ file: 'src/a.ts', line: index + 1, column: 0, name: 'missing', source: 'missing()', likely_external: false })),
    total: count,
    truncated: false,
    likely_internal_total: count,
  }
}

function exploredFile(index: number, code: string | null = LONG) {
  return {
    path: `src/e${index}.ts`,
    indexed: true,
    code,
    code_start_line: 1,
    truncated: false,
    symbols: [sym(`s${index}`, { docstring: LONG, signature: LONG })],
  }
}

function exploreValue(fileCount = 3) {
  return {
    operation: 'explore',
    project_path: '/repo',
    files: Array.from({ length: fileCount }, (_, index) => exploredFile(index)),
    files_total: fileCount,
    files_truncated: false,
    truncated: false,
  }
}

function contextValue() {
  return {
    operation: 'context',
    project_path: '/repo',
    task: 'ship',
    entry_points: Array.from({ length: 5 }, (_, index) => sym(`entry${index}`, { docstring: LONG, signature: LONG })),
    total: 5,
    truncated: false,
    related: Array.from({ length: 4 }, (_, index) => relation(`related${index}`, { docstring: LONG, signature: LONG })),
    files: [exploredFile(0), exploredFile(1), exploredFile(2)],
    files_total: 3,
    files_truncated: false,
  }
}

function module(name: string) {
  return {
    module: name, files: 1, symbols: 1, exported: 1,
    out_calls: 0, out_imports: 0, out_references: 0, out_type_of: 0, out_other: 0,
    in_calls: 0, in_imports: 0, in_references: 0, in_type_of: 0, in_other: 0,
  }
}

function hub(name: string) {
  return { name, qualified_name: name, kind: 'function', path: 'src/a.ts', line: 1, exported: true, incoming: 1, incoming_calls: 1, outgoing: 0 }
}

function overviewValue(count = 4) {
  return {
    operation: 'overview',
    project_path: '/repo',
    test_metadata: true,
    scope: 'production',
    graph_files: 1,
    graph_nodes: 4,
    graph_edges: 2,
    files: 1,
    symbols: 4,
    exported: 4,
    modules: Array.from({ length: count }, (_, index) => module(`m${index}`)),
    module_total: count,
    modules_truncated: false,
    hubs: Array.from({ length: count }, (_, index) => hub(`h${index}`)),
    hub_total: count,
    hubs_truncated: false,
    limit: 20,
    unresolved_total: 0,
    unresolved_likely_internal: 0,
    tests: { files: 0, symbols: 0, production_targets: 0, edges: 0 },
  }
}

function configValue(count = 2) {
  return {
    operation: 'config',
    project_path: '/repo',
    available: true,
    coverage: 'complete',
    sources: Array.from({ length: count }, (_, index) => ({
      path: `src/main/resources/application-${index}.yml`,
      origins: [{ kind: 'start' }],
      status: 'indexed',
    })),
    total_sources: count,
    sources_truncated: false,
    keys: Array.from({ length: count }, (_, index) => {
      const java = sym(`set${index}`)
      return {
        key: `app.key${index}`,
        node: sym(`app.key${index}`, { kind: 'config_key', language: 'yaml' }),
        definitions: [{ path: `src/main/resources/application-${index}.yml`, line: 1, column: 0, document: 0 }],
        bindings: [{
          source: java,
          path: 'src/main/java/App.java', line: 3, column: 2,
          binding_kind: 'value', match: 'exact', lookup: `app.key${index}`,
        }],
      }
    }),
    total_keys: count,
    truncated: false,
    unmatched_references: Array.from({ length: count }, (_, index) => ({
      source: sym(`missing${index}`),
      path: 'src/main/java/App.java', line: 9, column: 2,
      binding_kind: 'configuration-properties', lookup: `app.missing${index}`,
    })),
    total_unmatched_references: count,
    unmatched_references_truncated: false,
    gaps: Array.from({ length: count }, (_, index) => ({
      kind: 'yaml_parse_error', path: `src/main/resources/application-${index}.yml`, line: 4, column: 0, detail: 'YAML parse failed',
    })),
    total_gaps: count,
    gaps_truncated: false,
  }
}

describe('output budget', () => {
  it('returns a fitting answer unchanged and leaves non-budgeted operations alone', () => {
    const small = { ...searchValue(1), symbols: [sym('only')] }
    expect(apply(small, { renderChars: OUTPUT_BUDGET_RENDER_CHARS, jsonChars: OUTPUT_BUDGET_JSON_CHARS })).toBe(small)
    const status = { operation: 'status', project_path: '/repo', indexed: false }
    expect(apply(status)).toBe(status)
    const node = { operation: 'node', project_path: '/repo', symbol: null }
    expect(apply(node)).toBe(node)
  })

  it('budgets every list-heavy operation and names what it shortened', () => {
    const cases: Array<[string, Any, string[]]> = [
      ['search', searchValue(), ['docstrings', 'symbols', 'signatures']],
      ['callers', callersValue(), ['call-site source', 'relations', 'docstrings', 'signatures']],
      ['callees', calleesValue(), ['call-site source', 'relations', 'docstrings', 'signatures']],
      ['impact', impactValue([affected('a0', { docstring: LONG, signature: LONG }), affected('a1', { route: undefined }), affected('a2'), affected('a3')]), ['call-site source', 'routes', 'affected', 'docstrings', 'signatures']],
      ['changed', changedValue(2, [affected('a0', { docstring: LONG, signature: LONG }), affected('a1'), affected('a2'), affected('a3')]), ['call-site source', 'routes', 'affected', 'files[].symbols', 'files', 'docstrings', 'signatures']],
      ['tests', testsValue(), ['call-site source', 'routes', 'tests', 'docstrings', 'signatures']],
      ['files', filesValue(), ['issues', 'files']],
      ['outline', outlineValue(), ['docstrings', 'symbols', 'signatures']],
      ['unresolved', unresolvedValue(), ['sites']],
      ['explore', exploreValue(), ['files[].source', 'files', 'docstrings', 'signatures']],
      ['context', contextValue(), ['call-site source', 'files[].source', 'related', 'entry_points', 'files', 'docstrings', 'signatures']],
      ['overview', overviewValue(), ['hubs', 'modules']],
      ['config', configValue(), ['keys', 'unmatched_references', 'sources', 'gaps']],
    ]
    for (const [operation, value, omitted] of cases) {
      const result = apply(value)
      expect(result.operation, operation).toBe(operation)
      expect(result.truncated_by, operation).toBe('budget')
      expect(result.budget_reason, operation).toBe('both')
      expect(result.budget_omitted, operation).toEqual(omitted)
      expect(result.budget_exceeded, operation).toBe(true)
      const text = renderCodegraph(result as unknown as CodegraphQueryValue)
      expect(text, operation).toContain('Output budget (both):')
      expect(text, operation).toContain('Trimmed: ' + omitted.join(', ') + '.')
      expect(text, operation).toContain('Budget exceeded:')
    }
  })

  it('trims each config list independently and preserves its totals and truncation flags', () => {
    const trimmed = apply(configValue(3)) as Any
    expect(trimmed.keys).toHaveLength(1)
    expect(trimmed.unmatched_references).toHaveLength(1)
    expect(trimmed.sources).toHaveLength(1)
    expect(trimmed.gaps).toHaveLength(1)
    expect(trimmed.total_keys).toBe(3)
    expect(trimmed.total_unmatched_references).toBe(3)
    expect(trimmed.total_sources).toBe(3)
    expect(trimmed.total_gaps).toBe(3)
    expect(trimmed.truncated).toBe(true)
    expect(trimmed.unmatched_references_truncated).toBe(true)
    expect(trimmed.sources_truncated).toBe(true)
    expect(trimmed.gaps_truncated).toBe(true)
    expect(trimmed.budget_omitted).toEqual(['keys', 'unmatched_references', 'sources', 'gaps'])
  })

  it('chooses render, json or both independently and handles empty omission lists', () => {
    const single = { ...searchValue(1), symbols: [sym('only', { signature: LONG })] }
    const renderOnly = apply(single, { renderChars: 10, jsonChars: 1_000_000 })
    expect(renderOnly.budget_reason).toBe('render')
    expect(renderOnly.budget_omitted).toEqual(['signatures'])
    expect(renderOnly.budget_exceeded).toBe(true)
    expect(renderCodegraph(renderOnly as unknown as CodegraphQueryValue)).toContain('Output budget (render):')

    const jsonOnly = apply(single, { renderChars: 1_000_000, jsonChars: 10 })
    expect(jsonOnly.budget_reason).toBe('json')
    expect(jsonOnly.budget_exceeded).toBe(true)
    expect(renderCodegraph(jsonOnly as unknown as CodegraphQueryValue)).toContain('Output budget (json):')

    const bare = { ...searchValue(1), symbols: [sym('only')] }
    const renderNoList = apply(bare, { renderChars: 10, jsonChars: 1_000_000 })
    expect(renderNoList.budget_omitted).toEqual([])
    expect(renderCodegraph(renderNoList as unknown as CodegraphQueryValue)).not.toContain('Trimmed: ')

    const noReason = { ...bare, truncated_by: 'budget' }
    const noReasonText = renderCodegraph(noReason as unknown as CodegraphQueryValue)
    expect(noReasonText).toContain('Output budget (both):')
    expect(noReasonText).not.toContain('Trimmed: ')
    expect(noReasonText).not.toContain('Budget exceeded:')

    const noOmitted = { ...bare, truncated_by: 'budget', budget_reason: 'render' }
    expect(renderCodegraph(noOmitted as unknown as CodegraphQueryValue)).toContain('Output budget (render):')
  })

  it('stops at the largest trimmed list that fits and preserves the total', () => {
    const original = searchValue(5)
    const candidate = {
      ...original,
      symbols: original.symbols.slice(0, 2),
      truncated: true,
      truncated_by: 'budget',
      budget_reason: 'json',
      budget_omitted: ['docstrings', 'symbols'],
    }
    const jsonChars = JSON.stringify(candidate).length
    const result = apply(original, { renderChars: 1_000_000, jsonChars })
    expect(result.symbols).toHaveLength(2)
    expect(result.total).toBe(5)
    expect(result.truncated).toBe(true)
    expect(result.budget_reason).toBe('json')
    expect(result.budget_omitted).toEqual(['docstrings', 'symbols'])
    expect(result.budget_exceeded).toBeUndefined()
    const text = renderCodegraph(result as unknown as CodegraphQueryValue)
    expect(text).toContain('Declarations (2 of 5 shown):')
    expect(text).not.toContain('Budget exceeded:')
  })

  it('keeps non-source files intact while omitting only the tail of the source list', () => {
    const huge = 'y'.repeat(4000)
    const original = { ...exploreValue(3), files: [exploredFile(0, huge), exploredFile(1, huge), exploredFile(2, huge)] }
    const testOmitted = { ...exploredFile(1, null), source_omitted: 'test' }
    const originalFiles = [original.files[0], testOmitted, original.files[2]]
    const source = { ...original, files: originalFiles }
    const omitted: Any = { ...originalFiles[2], code: null, source_omitted: 'output_budget', truncated: true }
    delete omitted.code_start_line
    const candidate = {
      ...source,
      files: [originalFiles[0], testOmitted, omitted],
      truncated_by: 'budget',
      budget_reason: 'json',
      budget_omitted: ['files[].source'],
    }
    const limits = { renderChars: renderCodegraph(candidate as unknown as CodegraphQueryValue).length, jsonChars: JSON.stringify(candidate).length }
    const result = apply(source, limits)
    expect(result.files).toHaveLength(3)
    expect(result.files[0].code).toBe(huge)
    expect(result.files[1]).toEqual(testOmitted)
    expect(result.files[2].source_omitted).toBe('output_budget')
    expect(result.files[2].code).toBeNull()
    expect(result.files[2].code_start_line).toBeUndefined()
    expect(result.files_truncated).toBe(false)
    expect(result.budget_omitted).toEqual(['files[].source'])
    expect(renderCodegraph(result as unknown as CodegraphQueryValue)).toContain('source omitted by the output budget; pass full: true, raise the output budget, or narrow the query')

    const noSources = { ...exploreValue(1), files: [{ ...exploredFile(0, null), source_omitted: 'test' }] }
    const noSourcesResult = apply(noSources)
    expect(noSourcesResult.files[0].source_omitted).toBe('test')
    expect(noSourcesResult.budget_omitted).toEqual(['docstrings', 'signatures'])
    expect(noSourcesResult.budget_exceeded).toBe(true)
  })

  it('trims changed file symbol lists with a shared cap and marks each file', () => {
    const original = changedValue(2)
    const tight = apply(original)
    expect(tight.files).toHaveLength(1)
    expect(tight.files_total).toBe(2)
    expect(tight.files_truncated).toBe(true)
    expect(tight.files[0].symbols).toHaveLength(1)
    expect(tight.files[0].symbols_total).toBe(3)
    expect(tight.files[0].symbols_truncated).toBe(true)
    expect(tight.budget_omitted).toContain('files[].symbols')
    const tightText = renderCodegraph(tight as unknown as CodegraphQueryValue)
    expect(tightText).toContain('showing 1 of 3 indexed declarations; the output budget trimmed this list; pass full: true and include_symbols: "full" to list all')
    expect(tightText).toContain('1 more changed files not shown; pass full: true, narrow with path, or raise the output budget')

    const candidateFiles = original.files.map((file: Any) => ({ ...file, symbols: file.symbols.slice(0, 2), symbols_truncated: true }))
    const candidate = { ...original, files: candidateFiles, truncated_by: 'budget', budget_reason: 'json', budget_omitted: ['files[].symbols'] }
    const limits = { renderChars: 1_000_000, jsonChars: JSON.stringify(candidate).length }
    const best = apply(original, limits)
    expect(best.files).toHaveLength(2)
    expect(best.files[0].symbols).toHaveLength(2)
    expect(best.files[0].symbols_truncated).toBe(true)
    expect(best.files[1].symbols).toHaveLength(2)
    expect(best.budget_exceeded).toBeUndefined()
  })

  it('skips symbol trimming when no file has more than one symbol and when issues are absent', () => {
    const single = { ...changedValue(1), files: [{ ...changedValue(1).files[0], symbols: [sym('only')], symbols_total: 1 }] }
    const result = apply(single)
    expect(result.budget_omitted).not.toContain('files[].symbols')
    expect(result.budget_exceeded).toBe(true)

    const noIssues: Any = { ...filesValue(2, 0) }
    delete noIssues.issues
    const filesResult = apply(noIssues)
    expect(filesResult.budget_omitted).toEqual(['files'])
    expect(filesResult.files).toHaveLength(1)
  })

  it('preserves full production and test counts when affected entries are trimmed', () => {
    const testFirst = apply(impactValue([affected('testFirst', { is_test: true }), affected('prod', { is_test: false })]))
    expect(testFirst.affected).toHaveLength(1)
    expect(testFirst.test_count).toBe(1)
    expect(testFirst.production_count).toBe(1)
    expect(testFirst.total).toBe(2)
    const prodFirst = apply(impactValue([affected('prod', { is_test: false }), affected('testSecond', { is_test: true })]))
    expect(prodFirst.affected).toHaveLength(1)
    expect(prodFirst.test_count).toBe(1)
    expect(prodFirst.production_count).toBe(1)
    expect(prodFirst.total).toBe(2)
    const changed = apply(changedValue(2, [
      affected('testFirst', { is_test: true }),
      affected('prod0', { is_test: false }),
      affected('prod1', { is_test: false }),
      affected('prod2', { is_test: false }),
    ]))
    expect(changed.affected.length).toBeLessThan(4)
    expect(changed.production_count).toBe(3)
    expect(changed.test_count).toBe(1)
    expect(changed.total).toBe(4)
  })

  it('marks dropped call-site source and routes without claiming the files are unreadable', () => {
    const callers = apply(callersValue(4))
    expect(callers.relations[0].site_code).toBeUndefined()
    expect(callers.relations[0].site_code_truncated).toBeUndefined()
    expect(callers.relations[0].site_code_omitted).toBe('output_budget')
    expect(renderCodegraph(callers as unknown as CodegraphQueryValue)).toContain('call site src/caller.ts:1: (source omitted by the output budget; pass full: true for call-site source)')

    const noSite = apply(callersValue(4, false))
    expect(noSite.budget_omitted).not.toContain('call-site source')
    expect(noSite.relations[0].site_code_omitted).toBeUndefined()

    const impact = apply(impactValue([affected('a0', { docstring: LONG, signature: LONG }), affected('a1', { route: undefined }), affected('a2'), affected('a3')]))
    expect(impact.affected[0].route).toEqual([])
    expect(impact.affected[0].site_code_omitted).toBe('output_budget')
    expect(impact.budget_omitted).toContain('routes')
    const impactNoRoute = apply(impactValue([affected('a0', { route: undefined }), affected('a1', { route: undefined })]))
    expect(impactNoRoute.budget_omitted).not.toContain('routes')
    expect(impactNoRoute.affected[0].route).toBeUndefined()
  })

  it('renders budget explanations for trimmed changed files, explore/context file lists and overview', () => {
    const changed = {
      ...changedValue(2),
      files: [
        { path: 'src/a.ts', indexed: true, symbols: [], symbols_total: 2, symbols_truncated: true },
        { path: 'src/b.ts', indexed: false, symbols: [], symbols_total: 0, symbols_truncated: false },
      ],
      files_total: 3,
      files_truncated: true,
      affected: [],
      truncated: true,
      truncated_by: 'budget',
      budget_reason: 'render',
      budget_omitted: ['files[].symbols'],
    }
    const changedText = renderCodegraph(changed as unknown as CodegraphQueryValue)
    expect(changedText).toContain('2 indexed declarations omitted by the output budget; pass full: true and include_symbols: "full" to list them')
    expect(changedText).toContain('1 more changed files not shown; pass full: true, narrow with path, or raise the output budget')
    const changedWithoutTotal = { ...changed, files: [changed.files[0]], files_total: undefined }
    expect(renderCodegraph(changedWithoutTotal as unknown as CodegraphQueryValue)).toContain('0 more changed files not shown; pass full: true, narrow with path, or raise the output budget')

    const exploreSingle = { ...exploreValue(1), files_total: 2, files_truncated: true, truncated: true, truncated_by: 'budget', budget_reason: 'render', budget_omitted: ['files'] }
    const exploreSingleText = renderCodegraph(exploreSingle as unknown as CodegraphQueryValue)
    expect(exploreSingleText).toContain('Source for 1 file (of 2):')
    expect(exploreSingleText).toContain('1 more matching file not shown in this budget; pass full: true, narrow the query or path, or raise the output budget')
    const explorePlural = { ...exploreSingle, files_total: 3 }
    expect(renderCodegraph(explorePlural as unknown as CodegraphQueryValue)).toContain('2 more matching files not shown in this budget; pass full: true, narrow the query or path, or raise the output budget')

    const context = apply(contextValue())
    const contextText = renderCodegraph(context as unknown as CodegraphQueryValue)
    expect(contextText).toContain('Entry points (1 of 5 shown):')
    expect(contextText).toContain('Related (1 of 4 shown; trimmed by the output budget):')
    expect(contextText).toContain('pass full: true or narrow with path for the complete related list')
    expect(contextText).toContain('Source files (1 of 3):')
    expect(contextText).toContain('2 more matching files not shown in this budget; pass full: true, narrow the task or path, or raise the output budget')
    expect(contextText).toContain('results may be incomplete')

    const overview = apply(overviewValue(4))
    const overviewText = renderCodegraph(overview as unknown as CodegraphQueryValue)
    expect(overviewText).toContain('Modules by symbols (1 of 4 shown)')
    expect(overviewText).toContain('Hubs by incoming edges (1 of 4 shown):')
    expect(overviewText).toContain('3 more modules not shown; raise limit for more, up to 200.')
    expect(overviewText).toContain('3 more symbols not shown; raise limit for more, up to 200.')
  })
})
