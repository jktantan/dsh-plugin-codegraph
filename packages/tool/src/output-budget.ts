/**
 * Deterministic hard output budgets for the list-heavy read-only queries.
 *
 * A large answer is reduced step by step, lowest-signal detail first, until both its rendered text and its JSON fit
 * the configured caps. Every step preserves the existing totals and sets the matching truncated flags; the
 * metadata (`truncated_by`, `budget_reason`, `budget_omitted`) names what was shortened and how to recover it.
 * The graph query itself is never re-run and no query semantics or ordering change.
 * @module @jktantan/dsh-plugin-codegraph-tool/output-budget
 */

import { renderCodegraph } from './render.ts'
import type { CodegraphQueryValue } from './schema.ts'

/** Default rendered-character cap for a budgeted answer. */
export const OUTPUT_BUDGET_RENDER_CHARS = 12000
/** Default JSON-character cap for a budgeted answer. */
export const OUTPUT_BUDGET_JSON_CHARS = 24000

/** Per-answer character caps. */
export interface OutputBudgetLimits {
  readonly renderChars: number
  readonly jsonChars: number
}

/** Which cap made the answer too large. */
export type OutputBudgetReason = 'render' | 'json' | 'both'

type BudgetedOperation = 'search' | 'callers' | 'callees' | 'impact' | 'changed' | 'tests' | 'files' | 'outline' | 'unresolved' | 'explore' | 'context' | 'overview' | 'config'
type BudgetedValue = Extract<CodegraphQueryValue, { operation: BudgetedOperation }>
type AnyRecord = Record<string, any>
type Step = (value: BudgetedValue, omitted: Set<string>) => BudgetedValue | undefined

function overBudget(value: BudgetedValue, limits: OutputBudgetLimits): OutputBudgetReason | undefined {
  const renderOver = renderCodegraph(value).length > limits.renderChars
  const jsonOver = JSON.stringify(value).length > limits.jsonChars
  if (renderOver && jsonOver) return 'both'
  if (renderOver) return 'render'
  if (jsonOver) return 'json'
  return undefined
}

function fits(value: BudgetedValue, limits: OutputBudgetLimits): boolean {
  return overBudget(value, limits) === undefined
}

function withMeta(value: BudgetedValue, reason: OutputBudgetReason, omitted: ReadonlySet<string>, exceeded: boolean): BudgetedValue {
  return {
    ...value,
    truncated_by: 'budget',
    budget_reason: reason,
    budget_omitted: [...omitted],
    ...exceeded ? { budget_exceeded: true } : {},
  } as BudgetedValue
}

function fitsMeta(value: BudgetedValue, reason: OutputBudgetReason, omitted: ReadonlySet<string>, limits: OutputBudgetLimits): boolean {
  return fits(withMeta(value, reason, omitted, false), limits)
}

/** Shrink one list to the largest tail-trimmed length that fits, or to one entry when even that is too large. */
function trimList(
  value: BudgetedValue,
  items: readonly any[],
  label: string,
  omitted: Set<string>,
  limits: OutputBudgetLimits,
  reason: OutputBudgetReason,
  build: (value: BudgetedValue, kept: any[]) => BudgetedValue,
): BudgetedValue | undefined {
  if (items.length <= 1) return undefined
  omitted.add(label)
  let low = 1
  let high = items.length - 1
  let best: number | undefined
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = build(value, items.slice(0, mid))
    if (fitsMeta(candidate, reason, omitted, limits)) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return build(value, items.slice(0, best ?? 1))
}

/** Remove one optional field from every object in the tree. */
function stripFields(input: any, fields: ReadonlySet<string>): { value: any; changed: boolean } {
  if (Array.isArray(input)) {
    let changed = false
    const value = input.map(item => {
      const result = stripFields(item, fields)
      if (result.changed) changed = true
      return result.value
    })
    return { value: changed ? value : input, changed }
  }
  if (input !== null && typeof input === 'object') {
    let changed = false
    const value: AnyRecord = {}
    for (const [key, entry] of Object.entries(input)) {
      if (fields.has(key)) {
        changed = true
        continue
      }
      const result = stripFields(entry, fields)
      if (result.changed) changed = true
      value[key] = result.value
    }
    return { value: changed ? value : input, changed }
  }
  return { value: input, changed: false }
}

function stripStep(field: string, label: string): Step {
  return (value, omitted) => {
    const result = stripFields(value, new Set([field]))
    if (!result.changed) return undefined
    omitted.add(label)
    return result.value as BudgetedValue
  }
}

/** Drop call-site source from relations/affected entries, leaving an explicit marker so the renderer does not call it unreadable. */
function dropSiteCodeStep(keys: readonly string[]): Step {
  return (value, omitted) => {
    const record = value as AnyRecord
    let changed = false
    const next: AnyRecord = { ...record }
    for (const key of keys) {
      const list = record[key] as AnyRecord[]
      next[key] = list.map(entry => {
        if (entry.site_code === undefined) return entry
        changed = true
        const copy = { ...entry }
        delete copy.site_code
        delete copy.site_code_truncated
        copy.site_code_omitted = 'output_budget'
        return copy
      })
    }
    if (!changed) return undefined
    omitted.add('call-site source')
    return next as BudgetedValue
  }
}

/** Drop transitive route names from affected entries; distance, via and site remain. */
function dropRoutesStep(keys: readonly string[]): Step {
  return (value, omitted) => {
    const record = value as AnyRecord
    let changed = false
    const next: AnyRecord = { ...record }
    for (const key of keys) {
      const list = record[key] as AnyRecord[]
      next[key] = list.map(entry => {
        if (!Array.isArray(entry.route) || entry.route.length === 0) return entry
        changed = true
        return { ...entry, route: [] }
      })
    }
    if (!changed) return undefined
    omitted.add('routes')
    return next as BudgetedValue
  }
}

/** Omit source from the lowest-ranked (tail) files first, keeping the earlier files' source. */
function omitSourceTail(
  value: BudgetedValue,
  omitted: Set<string>,
  limits: OutputBudgetLimits,
  reason: OutputBudgetReason,
): BudgetedValue | undefined {
  const record = value as AnyRecord
  const files = record.files as AnyRecord[]
  const sourceIndexes = files
    .map((file, index) => file.code === null || file.source_omitted !== undefined ? -1 : index)
    .filter(index => index >= 0)
  if (sourceIndexes.length === 0) return undefined
  omitted.add('files[].source')
  const sourceIndexSet = new Set(sourceIndexes)
  const build = (keep: number): BudgetedValue => {
    const keepSet = new Set(sourceIndexes.slice(0, keep))
    return {
      ...record,
      files: files.map((file, index) => {
        if (!sourceIndexSet.has(index) || keepSet.has(index)) return file
        const copy = { ...file }
        delete copy.code_start_line
        copy.code = null
        copy.source_omitted = 'output_budget'
        copy.truncated = true
        return copy
      }),
    } as BudgetedValue
  }
  let low = 0
  let high = sourceIndexes.length - 1
  let best: number | undefined
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (fitsMeta(build(mid), reason, omitted, limits)) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return build(best ?? 0)
}

/** Shrink every changed file's declaration list to the largest shared cap that fits. */
function trimChangedFileSymbols(
  value: BudgetedValue,
  omitted: Set<string>,
  limits: OutputBudgetLimits,
  reason: OutputBudgetReason,
): BudgetedValue | undefined {
  const record = value as AnyRecord
  const files = record.files as AnyRecord[]
  const max = files.reduce((largest, file) => Math.max(largest, file.symbols.length), 0)
  if (max <= 1) return undefined
  omitted.add('files[].symbols')
  const build = (keep: number): BudgetedValue => ({
    ...record,
    files: files.map(file => {
      const symbols = file.symbols.slice(0, keep)
      return { ...file, symbols, symbols_truncated: symbols.length < file.symbols_total }
    }),
  } as BudgetedValue)
  let low = 1
  let high = max - 1
  let best: number | undefined
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    if (fitsMeta(build(mid), reason, omitted, limits)) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return build(best ?? 1)
}

function trimmedAffected(base: BudgetedValue, kept: any[]): BudgetedValue {
  // production_count/test_count describe the full filtered surface from dispatch; trimming the
  // returned entries for the output budget must never rewrite those counts.
  return {
    ...base,
    affected: kept,
    truncated: true,
  } as BudgetedValue
}

function makeSteps(value: BudgetedValue, limits: OutputBudgetLimits, reason: OutputBudgetReason): Step[] {
  const steps: Step[] = []
  switch (value.operation) {
    case 'search':
      steps.push(
        stripStep('docstring', 'docstrings'),
        (current, omitted) => trimList(current, (current as AnyRecord).symbols, 'symbols', omitted, limits, reason, (base, kept) => ({ ...base, symbols: kept, truncated: true } as BudgetedValue)),
        stripStep('signature', 'signatures'),
      )
      break
    case 'callers':
    case 'callees':
      steps.push(
        dropSiteCodeStep(['relations']),
        (current, omitted) => trimList(current, (current as AnyRecord).relations, 'relations', omitted, limits, reason, (base, kept) => ({ ...base, relations: kept, truncated: true } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'impact':
      steps.push(
        dropSiteCodeStep(['affected']),
        dropRoutesStep(['affected']),
        (current, omitted) => trimList(current, (current as AnyRecord).affected, 'affected', omitted, limits, reason, trimmedAffected),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'changed':
      steps.push(
        dropSiteCodeStep(['affected']),
        dropRoutesStep(['affected']),
        (current, omitted) => trimList(current, (current as AnyRecord).affected, 'affected', omitted, limits, reason, trimmedAffected),
        (current, omitted) => trimChangedFileSymbols(current, omitted, limits, reason),
        (current, omitted) => trimList(current, (current as AnyRecord).files, 'files', omitted, limits, reason, (base, kept) => ({ ...base, files: kept, files_total: (base as AnyRecord).files.length, files_truncated: true } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'tests':
      steps.push(
        dropSiteCodeStep(['tests']),
        dropRoutesStep(['tests']),
        (current, omitted) => trimList(current, (current as AnyRecord).tests, 'tests', omitted, limits, reason, (base, kept) => ({ ...base, tests: kept, truncated: true } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'files':
      steps.push(
        (current, omitted) => {
          const issues = (current as AnyRecord).issues
          if (!Array.isArray(issues)) return undefined
          return trimList(current, issues, 'issues', omitted, limits, reason, (base, kept) => ({ ...base, issues: kept, issue_total: (base as AnyRecord).issues.length, issues_truncated: true } as BudgetedValue))
        },
        (current, omitted) => trimList(current, (current as AnyRecord).files, 'files', omitted, limits, reason, (base, kept) => ({ ...base, files: kept, truncated: true } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'outline':
      steps.push(
        stripStep('docstring', 'docstrings'),
        (current, omitted) => trimList(current, (current as AnyRecord).symbols, 'symbols', omitted, limits, reason, (base, kept) => ({ ...base, symbols: kept, truncated: true } as BudgetedValue)),
        stripStep('signature', 'signatures'),
      )
      break
    case 'unresolved':
      steps.push(
        (current, omitted) => trimList(current, (current as AnyRecord).sites, 'sites', omitted, limits, reason, (base, kept) => ({ ...base, sites: kept, truncated: true } as BudgetedValue)),
      )
      break
    case 'explore':
      steps.push(
        (current, omitted) => omitSourceTail(current, omitted, limits, reason),
        (current, omitted) => trimList(current, (current as AnyRecord).files, 'files', omitted, limits, reason, (base, kept) => ({ ...base, files: kept, files_truncated: true, truncated: true } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'context':
      steps.push(
        dropSiteCodeStep(['related']),
        (current, omitted) => omitSourceTail(current, omitted, limits, reason),
        (current, omitted) => trimList(current, (current as AnyRecord).related, 'related', omitted, limits, reason, (base, kept) => ({ ...base, related: kept, related_total: (base as AnyRecord).related.length, related_truncated: true, truncated: true } as BudgetedValue)),
        (current, omitted) => trimList(current, (current as AnyRecord).entry_points, 'entry_points', omitted, limits, reason, (base, kept) => ({ ...base, entry_points: kept, entry_points_total: (base as AnyRecord).entry_points.length, entry_points_truncated: true, truncated: true } as BudgetedValue)),
        (current, omitted) => trimList(current, (current as AnyRecord).files, 'files', omitted, limits, reason, (base, kept) => ({ ...base, files: kept, files_truncated: true, truncated: true } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'config':
      steps.push(
        (current, omitted) => trimList(current, (current as AnyRecord).keys, 'keys', omitted, limits, reason, (base, kept) => ({ ...base, keys: kept, truncated: true } as BudgetedValue)),
        (current, omitted) => trimList(current, (current as AnyRecord).unmatched_references, 'unmatched_references', omitted, limits, reason, (base, kept) => ({ ...base, unmatched_references: kept, unmatched_references_truncated: true } as BudgetedValue)),
        (current, omitted) => trimList(current, (current as AnyRecord).sources, 'sources', omitted, limits, reason, (base, kept) => ({ ...base, sources: kept, sources_truncated: true } as BudgetedValue)),
        (current, omitted) => trimList(current, (current as AnyRecord).gaps, 'gaps', omitted, limits, reason, (base, kept) => ({ ...base, gaps: kept, gaps_truncated: true } as BudgetedValue)),
      )
      break
    case 'overview':
      steps.push(
        (current, omitted) => trimList(current, (current as AnyRecord).hubs, 'hubs', omitted, limits, reason, (base, kept) => ({ ...base, hubs: kept, hubs_truncated: true } as BudgetedValue)),
        (current, omitted) => trimList(current, (current as AnyRecord).modules, 'modules', omitted, limits, reason, (base, kept) => ({ ...base, modules: kept, modules_truncated: true } as BudgetedValue)),
      )
      break
  }
  return steps
}

function isBudgeted(value: CodegraphQueryValue): value is BudgetedValue {
  switch (value.operation) {
    case 'search':
    case 'callers':
    case 'callees':
    case 'impact':
    case 'changed':
    case 'tests':
    case 'files':
    case 'outline':
    case 'unresolved':
    case 'explore':
    case 'context':
    case 'overview':
    case 'config':
      return true
    default:
      return false
  }
}

/**
 * Reduce a list-heavy query answer to the configured character caps. A value that already fits is returned unchanged;
 * a reduced value carries `truncated_by: 'budget'` and names every shortened part. `full: true` is handled by the caller.
 * @param value - the canonical query answer after freshness was attached.
 * @param limits - render and JSON character caps.
 * @returns the original value or the reduced answer with budget metadata.
 */
export function applyOutputBudget(value: CodegraphQueryValue, limits: OutputBudgetLimits): CodegraphQueryValue {
  if (!isBudgeted(value)) return value
  const reason = overBudget(value, limits)
  if (reason === undefined) return value
  const omitted = new Set<string>()
  const steps = makeSteps(value, limits, reason)
  let current = value
  for (const step of steps) {
    const next = step(current, omitted)
    if (next === undefined) continue
    current = next
    const candidate = withMeta(current, reason, omitted, false)
    if (fits(candidate, limits)) return candidate
  }
  return withMeta(current, reason, omitted, true)
}
