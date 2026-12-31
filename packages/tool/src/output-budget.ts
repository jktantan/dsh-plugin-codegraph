/**
 * Deterministic hard output budgets for the list-heavy read-only queries.
 *
 * A large answer is reduced step by step, lowest-signal detail first, until both its rendered text and its JSON fit
 * the configured caps. Every step preserves the existing totals and sets the matching truncated flags; the
 * metadata (`truncated_by`, `budget_reason`, `budget_omitted`) names what was shortened and how to recover it.
 * The graph query itself is never re-run and no query semantics or ordering change. `full: true` keeps the
 * pre-brief detail but is still held to a finite multiple of these caps; no answer is unbounded.
 * @module @jktantan/dsh-plugin-codegraph-tool/output-budget
 */

import { renderCodegraph } from './render.ts'
import type { CodegraphQueryValue } from './schema.ts'

/** Default rendered-character cap for a budgeted answer. */
export const OUTPUT_BUDGET_RENDER_CHARS = 12000
/** Default JSON-character cap for a budgeted answer. */
export const OUTPUT_BUDGET_JSON_CHARS = 24000
/** Multiple of the configured render cap that bounds a `full: true` answer. */
export const OUTPUT_FULL_BUDGET_MULTIPLIER = 4
/** Default rendered-character cap for a `full: true` answer. */
export const OUTPUT_FULL_BUDGET_RENDER_CHARS = OUTPUT_BUDGET_RENDER_CHARS * OUTPUT_FULL_BUDGET_MULTIPLIER
/** Default JSON-character cap for a `full: true` answer. */
export const OUTPUT_FULL_BUDGET_JSON_CHARS = OUTPUT_BUDGET_JSON_CHARS * OUTPUT_FULL_BUDGET_MULTIPLIER

/** Per-answer character caps. */
export interface OutputBudgetLimits {
  readonly renderChars: number
  readonly jsonChars: number
}

/**
 * Finite hard caps for a `full: true` answer: the same multiple of the configured normal caps.
 * @param limits - the configured normal-answer caps.
 * @returns the caps applied to a full-detail answer.
 */
export function fullOutputBudgetLimits(limits: OutputBudgetLimits): OutputBudgetLimits {
  return {
    renderChars: limits.renderChars * OUTPUT_FULL_BUDGET_MULTIPLIER,
    jsonChars: limits.jsonChars * OUTPUT_FULL_BUDGET_MULTIPLIER,
  }
}

/** Which cap made the answer too large. */
export type OutputBudgetReason = 'render' | 'json' | 'both'

type BudgetedOperation = 'search' | 'node' | 'callers' | 'callees' | 'impact' | 'changed' | 'tests' | 'trace' | 'files' | 'status' | 'outline' | 'symbol_at' | 'unresolved' | 'mapping' | 'explore' | 'context' | 'overview' | 'config' | 'review'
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
      const list = record[key]
      if (!Array.isArray(list)) continue
      next[key] = (list as AnyRecord[]).map(entry => {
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
      const list = record[key]
      if (!Array.isArray(list)) continue
      next[key] = (list as AnyRecord[]).map(entry => {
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

/** Find the largest shared per-item cap below the current maximum that still fits. */
function trimToFittingCap(
  max: number,
  omitted: Set<string>,
  limits: OutputBudgetLimits,
  reason: OutputBudgetReason,
  build: (keep: number) => BudgetedValue,
): BudgetedValue {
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

/** Shorten `node.code` to the largest prefix that fits and mark the cut. */
function trimNodeCode(value: BudgetedValue, omitted: Set<string>, limits: OutputBudgetLimits, reason: OutputBudgetReason): BudgetedValue | undefined {
  const record = value as AnyRecord
  if (typeof record.code !== 'string' || record.code.length <= 1) return undefined
  omitted.add('code')
  const code = record.code as string
  return trimToFittingCap(code.length, omitted, limits, reason, keep => ({ ...record, code: code.slice(0, keep), code_truncated: true } as BudgetedValue))
}

/** Remove an oversized node's source entirely; the explicit marker distinguishes budget from unreadable. */
function omitNodeCodeStep(): Step {
  return (value, omitted) => {
    const record = value as AnyRecord
    if (typeof record.code !== 'string' || record.code.length === 0) return undefined
    const copy: AnyRecord = { ...record, code: null, code_omitted: 'output_budget' }
    delete copy.code_truncated
    omitted.add('code')
    return copy as BudgetedValue
  }
}

/** Drop call-site source from every hop of every traced path, keeping each site path and marker. */
function dropHopSiteStep(): Step {
  return (value, omitted) => {
    const record = value as AnyRecord
    let changed = false
    const paths = (record.paths as AnyRecord[][]).map(path => path.map(hop => {
      if (hop.site_code === undefined) return hop
      changed = true
      const copy = { ...hop }
      delete copy.site_code
      delete copy.site_code_truncated
      copy.site_code_omitted = 'output_budget'
      return copy
    }))
    if (!changed) return undefined
    omitted.add('call-site source')
    return { ...record, paths } as BudgetedValue
  }
}

/** Record mapping-wide totals once; later nested trims preserve them without recomputing from shortened lists. */
function mappingBase(record: AnyRecord): AnyRecord {
  const tables = record.tables as AnyRecord[]
  const issues = record.issues as AnyRecord[]
  const gaps = record.gaps as AnyRecord[]
  const columnsTotal = tables.reduce((sum, table) => sum + ((table.columns_total as number | undefined) ?? (table.columns as AnyRecord[]).length), 0)
  const entitiesTotal = tables.reduce((sum, table) => sum + ((table.entities_total as number | undefined) ?? (table.entities as AnyRecord[]).length), 0)
  return {
    ...record,
    tables_total: record.tables_total ?? tables.length,
    tables_truncated: record.tables_truncated === true,
    columns_total: record.columns_total ?? columnsTotal,
    columns_truncated: record.columns_truncated === true,
    entities_total: record.entities_total ?? entitiesTotal,
    entities_truncated: record.entities_truncated === true,
    issues_total: record.issues_total ?? issues.length,
    issues_truncated: record.issues_truncated === true,
    gaps_total: record.gaps_total ?? gaps.length,
    gaps_truncated: record.gaps_truncated === true,
  }
}

/** Shrink every column's mapped fields to one shared cap, preserving each column's original total. */
function trimMappingFields(value: BudgetedValue, omitted: Set<string>, limits: OutputBudgetLimits, reason: OutputBudgetReason): BudgetedValue | undefined {
  const record = mappingBase(value as AnyRecord)
  const tables = record.tables as AnyRecord[]
  const max = tables.reduce((largest, table) => Math.max(largest, ...(table.columns as AnyRecord[]).map(column => (column.fields as AnyRecord[]).length)), 0)
  if (max <= 1) return undefined
  omitted.add('mapping fields')
  return trimToFittingCap(max, omitted, limits, reason, keep => ({
    ...record,
    tables: tables.map(table => ({
      ...table,
      columns: (table.columns as AnyRecord[]).map(column => {
        const fields = column.fields as AnyRecord[]
        if (fields.length <= keep && column.fields_total === undefined) return column
        return {
          ...column,
          fields: fields.slice(0, keep),
          fields_total: column.fields_total ?? fields.length,
          fields_truncated: column.fields_truncated === true || fields.length > keep,
        }
      }),
    })),
  } as BudgetedValue))
}

/** Shrink every table's entity list to one shared cap, preserving each table's original total. */
function trimMappingEntities(value: BudgetedValue, omitted: Set<string>, limits: OutputBudgetLimits, reason: OutputBudgetReason): BudgetedValue | undefined {
  const record = mappingBase(value as AnyRecord)
  const tables = record.tables as AnyRecord[]
  const max = tables.reduce((largest, table) => Math.max(largest, (table.entities as AnyRecord[]).length), 0)
  if (max <= 1) return undefined
  omitted.add('mapping entities')
  return trimToFittingCap(max, omitted, limits, reason, keep => ({
    ...record,
    entities_truncated: true,
    tables: tables.map(table => {
      const entities = table.entities as AnyRecord[]
      if (entities.length <= keep && table.entities_total === undefined) return table
      return {
        ...table,
        entities: entities.slice(0, keep),
        entities_total: table.entities_total ?? entities.length,
        entities_truncated: table.entities_truncated === true || entities.length > keep,
      }
    }),
  } as BudgetedValue))
}

/** Shrink every table's column list to one shared cap, preserving each table's original total. */
function trimMappingColumns(value: BudgetedValue, omitted: Set<string>, limits: OutputBudgetLimits, reason: OutputBudgetReason): BudgetedValue | undefined {
  const record = mappingBase(value as AnyRecord)
  const tables = record.tables as AnyRecord[]
  const max = tables.reduce((largest, table) => Math.max(largest, (table.columns as AnyRecord[]).length), 0)
  if (max <= 1) return undefined
  omitted.add('mapping columns')
  return trimToFittingCap(max, omitted, limits, reason, keep => ({
    ...record,
    columns_truncated: true,
    tables: tables.map(table => {
      const columns = table.columns as AnyRecord[]
      if (columns.length <= keep && table.columns_total === undefined) return table
      return {
        ...table,
        columns: columns.slice(0, keep),
        columns_total: table.columns_total ?? columns.length,
        columns_truncated: table.columns_truncated === true || columns.length > keep,
      }
    }),
  } as BudgetedValue))
}

/** Shrink a review file's spans to one shared per-file cap and record each affected file's total. */
function trimReviewSpans(value: BudgetedValue, omitted: Set<string>, limits: OutputBudgetLimits, reason: OutputBudgetReason): BudgetedValue | undefined {
  const record = value as AnyRecord
  const files = record.files as AnyRecord[]
  const max = files.reduce((largest, file) => Math.max(largest, (file.spans as AnyRecord[]).length), 0)
  if (max <= 1) return undefined
  omitted.add('files[].spans')
  return trimToFittingCap(max, omitted, limits, reason, keep => ({
    ...record,
    files: files.map(file => {
      const spans = file.spans as AnyRecord[]
      if (spans.length <= keep) return file
      return {
        ...file,
        spans: spans.slice(0, keep),
        spans_total: file.spans_total ?? spans.length,
        spans_truncated: true,
      }
    }),
  } as BudgetedValue))
}

/** Drop hunk source from a full-detail review while keeping its headers and an explicit budget marker. */
function dropReviewHunkSourceStep(): Step {
  return (value, omitted) => {
    const record = value as AnyRecord
    let changed = false
    const hunks = (record.hunks as AnyRecord[]).map(hunk => {
      if (hunk.code === undefined) return hunk
      changed = true
      const copy = { ...hunk }
      delete copy.code
      delete copy.code_start_line
      delete copy.code_truncated
      copy.source_omitted = 'output_budget'
      return copy
    })
    if (!changed) return undefined
    omitted.add('hunk source')
    return { ...record, hunks } as BudgetedValue
  }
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
    case 'node':
      steps.push(
        (current, omitted) => trimNodeCode(current, omitted, limits, reason),
        omitNodeCodeStep(),
        stripStep('docstring', 'docstrings'),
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
    case 'trace':
      steps.push(
        dropHopSiteStep(),
        (current, omitted) => trimList(current, (current as AnyRecord).paths, 'paths', omitted, limits, reason, (base, kept) => ({ ...base, paths: kept, paths_truncated: true } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
        stripStep('signature', 'signatures'),
      )
      break
    case 'status':
      steps.push(
        (current, omitted) => trimList(current, (current as AnyRecord).languages ?? [], 'languages', omitted, limits, reason, (base, kept) => ({
          ...base,
          languages: kept,
          languages_total: (base as AnyRecord).languages_total ?? ((base as AnyRecord).languages as any[]).length,
          languages_truncated: true,
        } as BudgetedValue)),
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
    case 'symbol_at':
      steps.push(
        stripStep('docstring', 'docstrings'),
        (current, omitted) => trimList(current, (current as AnyRecord).candidates, 'candidates', omitted, limits, reason, (base, kept) => ({
          ...base,
          candidates: kept,
          candidates_total: (base as AnyRecord).candidates_total ?? ((base as AnyRecord).candidates as any[]).length,
          candidates_truncated: true,
        } as BudgetedValue)),
        stripStep('signature', 'signatures'),
      )
      break
    case 'mapping':
      steps.push(
        (current, omitted) => trimMappingFields(current, omitted, limits, reason),
        (current, omitted) => trimMappingEntities(current, omitted, limits, reason),
        (current, omitted) => trimMappingColumns(current, omitted, limits, reason),
        (current, omitted) => {
          const record = mappingBase(current as AnyRecord)
          const tables = record.tables as AnyRecord[]
          return trimList(current, tables, 'mapping tables', omitted, limits, reason, (_base, kept) => {
            const keptColumns = kept.reduce((sum: number, table: AnyRecord) => sum + ((table.columns_total as number | undefined) ?? (table.columns as AnyRecord[]).length), 0)
            const keptEntities = kept.reduce((sum: number, table: AnyRecord) => sum + ((table.entities_total as number | undefined) ?? (table.entities as AnyRecord[]).length), 0)
            return {
              ...record,
              tables: kept,
              tables_truncated: true,
              columns_truncated: record.columns_truncated === true || keptColumns < (record.columns_total as number),
              entities_truncated: record.entities_truncated === true || keptEntities < (record.entities_total as number),
            } as BudgetedValue
          })
        },
        (current, omitted) => {
          const record = mappingBase(current as AnyRecord)
          return trimList(current, record.issues as AnyRecord[], 'issues', omitted, limits, reason, (_base, kept) => ({ ...record, issues: kept, issues_truncated: true } as BudgetedValue))
        },
        (current, omitted) => {
          const record = mappingBase(current as AnyRecord)
          return trimList(current, record.gaps as AnyRecord[], 'gaps', omitted, limits, reason, (_base, kept) => ({ ...record, gaps: kept, gaps_truncated: true } as BudgetedValue))
        },
      )
      break
    case 'review':
      steps.push(
        dropReviewHunkSourceStep(),
        (current, omitted) => trimList(current, (current as AnyRecord).hunks, 'hunks', omitted, limits, reason, (base, kept) => ({ ...base, hunks: kept, hunks_truncated: true } as BudgetedValue)),
        dropSiteCodeStep(['affected', 'tests']),
        dropRoutesStep(['affected', 'tests']),
        (current, omitted) => trimList(current, (current as AnyRecord).affected, 'affected', omitted, limits, reason, trimmedAffected),
        (current, omitted) => {
          const tests = (current as AnyRecord).tests
          if (!Array.isArray(tests)) return undefined
          return trimList(current, tests, 'tests', omitted, limits, reason, (base, kept) => ({ ...base, tests: kept, tests_truncated: true } as BudgetedValue))
        },
        (current, omitted) => {
          const next = trimChangedFileSymbols(current, omitted, limits, reason)
          return next === undefined ? undefined : { ...next, symbols_truncated: true } as BudgetedValue
        },
        (current, omitted) => trimReviewSpans(current, omitted, limits, reason),
        (current, omitted) => trimList(current, (current as AnyRecord).skipped, 'skipped', omitted, limits, reason, (base, kept) => ({
          ...base,
          skipped: kept,
          skipped_total: (base as AnyRecord).skipped_total ?? ((base as AnyRecord).skipped as any[]).length,
          skipped_truncated: true,
        } as BudgetedValue)),
        (current, omitted) => trimList(current, (current as AnyRecord).untracked, 'untracked', omitted, limits, reason, (base, kept) => ({
          ...base,
          untracked: kept,
          untracked_total: (base as AnyRecord).untracked_total ?? ((base as AnyRecord).untracked as any[]).length,
          untracked_truncated: true,
        } as BudgetedValue)),
        stripStep('docstring', 'docstrings'),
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
    case 'node':
    case 'callers':
    case 'callees':
    case 'impact':
    case 'changed':
    case 'tests':
    case 'trace':
    case 'files':
    case 'status':
    case 'outline':
    case 'symbol_at':
    case 'unresolved':
    case 'mapping':
    case 'explore':
    case 'context':
    case 'overview':
    case 'config':
    case 'review':
      return true
    default:
      return false
  }
}

/**
 * Reduce a query answer to the configured character caps. A value that already fits is returned unchanged;
 * a reduced value carries `truncated_by: 'budget'` and names every shortened part. The caller passes
 * `fullOutputBudgetLimits(config)` for a `full: true` answer so even full detail stays finite.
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
