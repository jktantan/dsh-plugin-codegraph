/**
 * Model-facing text for each operation's canonical value.
 *
 * Every line leads with `path:line` so a location can be acted on directly, and a truncated answer
 * always says so — a capped list that reads as complete is worse than a short one, because the model
 * concludes it has seen everything.
 * @module @jktantan/dsh-plugin-codegraph-tool/render
 */

import { assertNever } from '@jktantan/dsh-plugin-codegraph-service'
import { engineUsageText } from './engine-usage.ts'
import type { CodegraphToolValue } from './schema.ts'

/** The fields one rendered declaration needs; the wider tool values remain structurally assignable. */
interface RenderSymbol {
  name: string
  kind: string
  path: string
  line: number
  exported: boolean
  is_test?: boolean
  signature?: string
  docstring?: string
  root_label?: string
}

/** True while rendering an answer whose workspace has exactly one root, where labels add no information. */
let singleRootRender = false

/** Prefix a location with its workspace root label on multi-root graphs; single-root text is untouched. */
function rootTag(label: string | undefined): string {
  return label === undefined || singleRootRender ? '' : `[${label}] `
}

/** A symbol as one scannable line. */
function symbolLine(symbol: RenderSymbol, includeSignature = true): string {
  const exported = symbol.exported ? '' : ' (local)'
  const test = symbol.is_test === true ? ' (test)' : ''
  const signature = !includeSignature || symbol.signature === undefined ? '' : `  ${symbol.signature.replaceAll('\n', ' ')}`
  return `${rootTag(symbol.root_label)}${symbol.path}:${symbol.line}  ${symbol.kind} ${symbol.name}${exported}${test}${signature}`
}

/** The `N shown of M` suffix a truncatable list carries. */
function counted(shown: number, total: number, truncated: boolean): string {
  return truncated ? ` (${shown} of ${total} shown)` : ` (${total})`
}

/** A fenced source block, labelled with the line the slice starts at. */
function codeBlock(path: string, code: string | null, startLine: number | undefined, rootLabel?: string): string[] {
  const tagged = `${rootTag(rootLabel)}${path}`
  if (code === null) return [`  (source unavailable for ${tagged})`]
  const from = startLine === undefined ? '' : ` from line ${startLine}`
  return [`  ${tagged}${from}:`, '```', code, '```']
}

/** The source-or-omission view shared by `explore` and `context` files. */
interface RenderExploredFile {
  readonly path: string
  readonly root_label?: string | undefined
  readonly code: string | null
  readonly code_start_line?: number | undefined
  readonly source_omitted?: 'test' | 'generated' | 'budget' | 'output_budget' | undefined
  readonly truncated?: boolean | undefined
}

/**
 * Render one explored file's source, or the reason it was left out and the parameter that includes it.
 * Omission and truncation are stated explicitly so a missing or shortened body is never read as
 * the whole file. A missing/unreadable source, the per-file source budget, and output-budget
 * trimming are distinct causes with different ways to recover more: `full: true` only restores
 * source removed by the output budget; reading more of one file needs `max_source_chars`, and
 * reading more files needs `max_source_files` (or narrower query/path filters).
 * @param file - one file in an explore/context answer.
 * @returns the fenced source block plus its explicit truncation note, or a one-line omission marker.
 */
function exploredBlock(file: RenderExploredFile): string[] {
  const tagged = `${rootTag(file.root_label)}${file.path}`
  if (file.source_omitted === 'test') return [`  ${tagged}: source omitted (test file; pass include_tests: true to include it)`]
  if (file.source_omitted === 'generated') return [`  ${tagged}: source omitted (generated or vendored path; pass include_generated: true to include it)`]
  if (file.source_omitted === 'budget') return [`  ${tagged}: source omitted (source budget spent; narrow the query, raise max_source_chars, or raise max_source_files)`]
  if (file.source_omitted === 'output_budget') return [`  ${tagged}: source omitted by the output budget; pass full: true, raise the output budget, or narrow the query`]
  const block = codeBlock(file.path, file.code, file.code_start_line, file.root_label)
  if (file.truncated === true && file.code !== null) {
    block.push(`  ${tagged}: source truncated (per-file source length limit reached, not an output-budget trim; raise max_source_chars or narrow the query)`)
  }
  return block
}

/**
 * What an empty graph answer does not prove.
 *
 * A wrong line number or a missing edge sends the model to edit the wrong code, while an empty list
 * tends to be read as "does not exist". Saying out loud that the graph only holds what the indexer
 * resolved, and naming the text-search fallback, is the one recovery this layer can offer.
 */
const TEXT_SEARCH_HINT = 'An empty graph answer is not proof the code is absent: unresolved or dynamic calls, untyped member calls and files the indexer skipped leave gaps. Fall back to a text search (grep/read) of the workspace when the result looks wrong or when an edge may be missing.'

/** The first sentence of every unmatched lookup; kept stable because callers quote it. */
function noMatchLine(projectPath: string): string {
  return `No declaration matches in ${projectPath}.`
}

/** One block naming every declaration tied for a name. */
function ambiguousBlock(label: string, candidates: readonly RenderSymbol[]): string[] {
  return [
    `${label}: ${candidates.length} declarations match equally in the index:`,
    ...candidates.map(candidate => `  ${symbolLine(candidate)}`),
  ]
}

/**
 * How to disambiguate one null subject with candidates: by a path filter, not by guessing.
 * @param candidates - the declarations tied at the lookup.
 * @returns the rendered lines.
 */
function ambiguousSubjectLines(candidates: readonly RenderSymbol[]): string[] {
  return [
    ...ambiguousBlock('Ambiguous name', candidates),
    'Re-run with "path" set to the file or directory of the declaration you mean; "outline" on one of these files shows its full declaration order.',
  ]
}

/** A fresh-enough marker for the query answer itself. */
interface FreshnessView {
  readonly indexed_at: number | null
  readonly stale_files: number
  readonly stale_files_truncated: boolean
  readonly rebuilding: boolean
  readonly live_rebuild: boolean
}

/**
 * Lines that qualify a whole answer when the graph behind it is moving or out of date.
 *
 * The graph was already read by the time these appear, so the lines explain the risk rather than
 * invalidating the answer: after `codegraph_index` finishes the model should re-run the query to get
 * current line numbers and edges.
 * @param freshness - the state attached by the tool after a best-effort status read.
 * @returns zero or more warning lines to put before the body.
 */
function freshnessLines(freshness: FreshnessView): string[] {
  const lines: string[] = []
  if (freshness.rebuilding) {
    lines.push('[graph freshness] An index rebuild is in progress for this workspace; these results may come from the graph it is replacing. Wait for the run to finish, then re-run this query for current line numbers and edges.')
  }
  if (freshness.stale_files > 0) {
    const amount = freshness.stale_files_truncated ? `at least ${freshness.stale_files}` : `${freshness.stale_files}`
    const noun = freshness.stale_files === 1 && !freshness.stale_files_truncated ? 'file' : 'files'
    const cap = freshness.stale_files_truncated ? ' (the check was capped)' : ''
    lines.push(`[graph freshness] ${amount} indexed ${noun} changed on disk or went missing since indexing${cap}. Line numbers and edges may be out of date: call codegraph_index, then re-run this query.`)
  }
  if (!freshness.live_rebuild) {
    lines.push('[graph freshness] Live rebuilding is NOT running because watching degraded (the status operation names the code). Edits will not refresh the graph on their own — call codegraph_index after changes, then re-run this query.')
  }
  return lines
}

/** A call site's source line, one line long, clipped by the shared source budget. */
interface SiteLike {
  readonly site_path?: string | undefined
  readonly site_code?: string | undefined
  readonly site_code_truncated?: boolean | undefined
  readonly site_code_omitted?: 'output_budget' | 'unreadable' | undefined
}

/**
 * Render one call site with its source. A site whose source was not read still names its location:
 * the model can then use `node`/`explore` on that file instead of mistaking silence for absence.
 * @param site - the projected relation, hop or affected entry carrying the site fields.
 * @param line - the one-based call-site line, when the edge recorded one.
 * @param indent - leading spaces that nest the line under its declaration.
 * @param column - the zero-based call-site column, when known.
 * @returns zero or more rendered lines.
 */
function siteContextLines(site: SiteLike, line: number | undefined, indent: string, column?: number): string[] {
  if (site.site_path === undefined) return []
  let location = site.site_path
  if (line !== undefined) location += `:${line}`
  if (column !== undefined) location += `:${column}`
  if (site.site_code === undefined) {
    if (site.site_code_omitted === 'output_budget') {
      return [`${indent}call site ${location}: (source omitted by the output budget; pass full: true for call-site source)`]
    }
    if (site.site_code_omitted === 'unreadable') {
      return [`${indent}call site ${location}: (source unavailable: the file could not be read)`]
    }
    return [`${indent}call site ${location}: (source not included — the call-site source budget is spent or the file could not be read)`]
  }
  const code = site.site_code.replaceAll('\n', ' ').trim()
  return [`${indent}call site ${location}: ${code === '' ? '(blank line)' : code}${site.site_code_truncated === true ? ' …' : ''}`]
}

/** How much of a failed run's own message one rendered status line keeps. */
const MAX_FAILURE_MESSAGE_CHARS = 200

/**
 * One line naming the last failed indexing attempt, clipped rather than quoted in full.
 *
 * A run's message is often an entire SQLite or parser complaint, and a `status` answer is read to
 * decide what to do next — the beginning of the reason is what carries the diagnosis. The source is
 * named because "a background refresh failed" and "your explicit build failed" call for different
 * responses.
 * @param failure - the record the tool read off disk.
 * @returns the rendered line.
 */
function failureLine(failure: { message: string; source: string }): string {
  const message = failure.message.length > MAX_FAILURE_MESSAGE_CHARS
    ? `${failure.message.slice(0, MAX_FAILURE_MESSAGE_CHARS)}…`
    : failure.message
  return `The last indexing attempt (${failure.source}) failed: ${message}. Run codegraph_index to retry.`
}

/**
 * One line saying automatic rebuilding is off, for a `status` answer that would otherwise read as a
 * healthy index.
 *
 * The reason is quoted, not paraphrased: `WATCH_COST_EXCEEDED` and `WATCH_LIMIT_EXCEEDED` name
 * different budgets, and a caller deciding whether to raise one needs the one that actually tripped.
 * @param watch - the degradation record the tool read off disk.
 * @returns the rendered line.
 */
function watchLine(watch: { readonly code?: string; readonly at: number }): string {
  const reason = watch.code === undefined ? '' : ` (${watch.code})`
  const at = new Date(watch.at).toISOString()
  return `Live rebuilding is NOT running${reason}: watching degraded at ${at}. Edits will not refresh `
    + 'the graph on their own — run codegraph_index after changes.'
}

/** One impacted declaration entry; wider schema values stay structurally assignable. */
interface RenderAffected extends RenderSymbol {
  readonly via: string
  readonly distance: number
  readonly site?: {
    readonly path: string
    readonly line?: number
    readonly column?: number
  } | undefined
  readonly site_code?: string | undefined
  readonly site_code_truncated?: boolean | undefined
  readonly site_code_omitted?: 'output_budget' | 'unreadable' | undefined
  readonly route?: readonly { readonly name: string }[] | undefined
}

/** Render impact entries with their hop, call-site source and route. */
function affectedEntryLines(entries: readonly RenderAffected[]): string[] {
  const lines: string[] = []
  for (const entry of entries) {
    lines.push(`${symbolLine(entry)}  [${entry.distance} hop${entry.distance === 1 ? '' : 's'}, via ${entry.via}]`)
    if (entry.site !== undefined) {
      lines.push(...siteContextLines({
        site_path: entry.site.path,
        site_code: entry.site_code,
        site_code_truncated: entry.site_code_truncated,
        site_code_omitted: entry.site_code_omitted,
      }, entry.site.line, '  ', entry.site.column))
    }
    if (entry.route !== undefined && entry.route.length > 0) {
      lines.push(`  route: ${entry.route.map(hop => hop.name).join(' → ')}`)
    }
  }
  return lines
}

/**
 * Render an affected set, splitting test callers out whenever the index marked any.
 * A production-only answer keeps the historical ungrouped lines.
 */
function affectedSectionLines(header: string, entries: readonly RenderAffected[]): string[] {
  const tests = entries.filter(entry => entry.is_test === true)
  if (tests.length === 0) return [header, ...affectedEntryLines(entries)]
  const production = entries.filter(entry => entry.is_test !== true)
  const lines = [header]
  if (production.length > 0) {
    lines.push(`Production callers (${production.length}):`, ...affectedEntryLines(production))
  }
  lines.push(`Tests (${tests.length}):`, ...affectedEntryLines(tests))
  return lines
}

/** One changed/review file with its capped declaration list. */
interface RenderChangedFile {
  readonly path: string
  readonly root_label?: string | undefined
  readonly indexed: boolean
  readonly is_test?: boolean | undefined
  readonly symbols: readonly RenderSymbol[]
  readonly symbols_total: number
  readonly symbols_truncated: boolean
}

/** Render a changed-file list, keeping omission and truncation explicit. */
function changedFileLines(files: readonly RenderChangedFile[], brief = false, budget = false): string[] {
  const lines: string[] = []
  for (const file of files) {
    const test = file.is_test === true ? ' (test)' : ''
    const indexed = file.indexed ? '' : ' (not indexed)'
    lines.push(`  ${rootTag(file.root_label)}${file.path}${test}${indexed}`)
    if (file.symbols_total === 0) {
      lines.push('    (no indexed declarations)')
    } else if (file.symbols.length === 0) {
      lines.push(budget
        ? `    (${file.symbols_total} indexed declarations omitted by the output budget; pass full: true and include_symbols: "full" to list them)`
        : brief
          ? `    (${file.symbols_total} indexed declarations omitted from this brief; pass full: true for details or include_symbols: "full" to list them)`
          : `    (${file.symbols_total} indexed declarations omitted; pass include_symbols: "full" to list them)`)
    } else {
      lines.push(...file.symbols.map(symbol => `    ${symbolLine(symbol)}`))
      if (file.symbols_truncated) {
        lines.push(budget
          ? `    (showing ${file.symbols.length} of ${file.symbols_total} indexed declarations; the output budget trimmed this list; pass full: true and include_symbols: "full" to list all)`
          : brief
            ? `    (showing ${file.symbols.length} of ${file.symbols_total} indexed declarations in this brief; pass full: true for all details)`
            : `    (showing ${file.symbols.length} of ${file.symbols_total} indexed declarations; pass include_symbols: "full" to list all)`)
      }
    }
  }
  return lines
}

/** A note for explore/context when file entries were tail-trimmed by the output budget or by max_source_files. */
function moreFilesNote(remaining: number, budget: boolean, target: 'query' | 'task'): string {
  const files = remaining === 1 ? 'file' : 'files'
  return budget
    ? `  (${remaining} more matching ${files} not shown in this budget; pass full: true, narrow the ${target} or path, or raise the output budget)`
    : `  (${remaining} more matching ${files} not shown; narrow the ${target} or path, or raise max_source_files)`
}

/** Lines explaining that a general answer was reduced to fit the configured hard character budgets. */
function budgetLines(value: {
  readonly truncated_by?: 'budget' | undefined
  readonly budget_reason?: 'render' | 'json' | 'both' | undefined
  readonly budget_omitted?: readonly string[] | undefined
  readonly budget_exceeded?: boolean | undefined
}): string[] {
  if (value.truncated_by !== 'budget') return []
  const reason = value.budget_reason ?? 'both'
  const omitted = value.budget_omitted !== undefined && value.budget_omitted.length > 0
    ? ` Trimmed: ${value.budget_omitted.join(', ')}.`
    : ''
  const lines = [`Output budget (${reason}): this answer was trimmed to fit the configured render/JSON character caps; totals and truncated flags are preserved.${omitted} Pass full: true for a larger finite full-detail budget, raise outputBudgetRenderChars/outputBudgetJsonChars in config, or narrow the request (limit, path, max_source_files, max_source_chars).`]
  if (value.budget_exceeded === true) {
    lines.push('Budget exceeded: the remaining skeleton alone is larger than the configured budget; no further list or source could be removed without hiding totals. Narrow the request, raise the budget, or use full: true.')
  }
  return lines
}

/** How a changed answer obtained its file list. */
function changedSourceLabel(source: string): string {
  return source === 'git'
    ? 'git diff'
    : source === 'files'
      ? 'supplied file list'
      : 'files changed since indexing (git diff unavailable)'
}

/** How a review answer was reduced to the default brief, and whether its all-files summary alone exceeded the budget. */
function reviewBriefLines(value: {
  readonly brief?: boolean | undefined
  readonly brief_budget_exceeded?: boolean | undefined
  readonly brief_trimmed?: readonly string[] | undefined
  readonly affected_total?: number | undefined
  readonly production_count?: number | undefined
  readonly test_count?: number | undefined
}): string[] {
  if (value.brief !== true) return []
  const lines = ['Review brief: this answer exceeded the configured character budgets, so details are trimmed while every changed file keeps its summary and totals. Full-result counts (production_count, test_count, affected_total) describe the whole filtered result and are never recomputed from the trimmed lists. Pass full: true for the complete pre-brief detail (still bounded by limit, include_symbols and path), or narrow the review with path/limit/include_symbols.']
  if ((value.brief_trimmed?.length ?? 0) > 0) {
    lines.push(`Review brief trimmed: ${value.brief_trimmed!.join(', ')}.`)
  }
  lines.push(`Full-result counts: production_count=${value.production_count ?? 0}, test_count=${value.test_count ?? 0}, affected_total=${value.affected_total ?? 0}.`)
  if (value.brief_budget_exceeded === true) {
    lines.push('Review brief budget exceeded: the all-files summary alone is larger than the configured budget; no changed file was hidden. Pass path to narrow the file set.')
  }
  return lines
}

/** Skipped/untracked path lists shared by precise and fallback review answers. */
function reviewListLines(value: {
  readonly skipped: readonly { readonly path: string; readonly reason: string }[]
  readonly skipped_total: number | null
  readonly skipped_truncated: boolean
  readonly untracked: readonly string[]
  readonly untracked_total: number | null
  readonly untracked_truncated: boolean
}, brief = false): string[] {
  const lines: string[] = []
  if (value.skipped.length > 0) {
    const shown = value.skipped_truncated ? ` (showing first ${value.skipped.length})` : ''
    lines.push(`Skipped tracked changes${shown}:`)
    for (const skip of value.skipped) lines.push(`  ${skip.path}  [${skip.reason}]`)
    if (value.skipped_truncated) {
      lines.push(brief
        ? '  (more skipped paths not shown in this brief; pass full: true for all reported paths)'
        : '  (more skipped paths not shown; review only maps files with usable text hunks)')
    }
  } else if (value.skipped_total !== null && value.skipped_total > 0) {
    lines.push(`Skipped tracked changes: ${value.skipped_total} reported, omitted from this brief; pass full: true for all reported paths.`)
  }
  if (value.untracked_total === null) {
    lines.push('Untracked files: unknown (git could not be queried).')
  } else if (value.untracked.length === 0) {
    lines.push(value.untracked_total > 0
      ? `Untracked files: ${value.untracked_total} reported, omitted from this brief; pass full: true for all reported paths.`
      : 'Untracked files: none reported.')
  } else {
    const shown = value.untracked_truncated ? ` (showing first ${value.untracked.length})` : ''
    lines.push(`Untracked files${shown} — no diff hunks, so not matched here:`)
    for (const path of value.untracked) lines.push(`  ${path}`)
    if (value.untracked_truncated) {
      lines.push(brief
        ? '  (more untracked paths not shown in this brief; pass full: true for all reported paths)'
        : '  (more untracked paths not shown; use changed or explore for whole files)')
    }
  }
  return lines
}

/** The compact risk summary attached to impact, changed and tests answers. */
/** One resolved call relation as the compact explain briefing shows it. */
interface RenderRelation extends RenderSymbol {
  readonly via: string
  readonly site_line?: number | undefined
  readonly site_count: number
  readonly site_path?: string | undefined
}

/**
 * Render one direct-relation list of an explain briefing.
 *
 * A list trimmed by the character budget and one capped by the requested limit are different
 * promises, so the closing line names whichever applies instead of letting a short list read as complete.
 */
function explainRelationLines(
  label: string,
  relations: readonly RenderRelation[],
  total: number,
  truncated: boolean,
  brief: boolean,
  trimmed: readonly string[],
  key: string,
): string[] {
  if (relations.length === 0) {
    if (total === 0) return [`${label}: none in the index.`]
    return [brief
      ? `${label}: ${total} exist but are omitted from this brief; call the dedicated operation for the full list.`
      : `${label}: ${total} exist but are not listed here; raise limit or narrow with path.`]
  }
  const lines = [`${label}${counted(relations.length, total, truncated)}:`]
  for (const relation of relations) {
    const site = relation.site_line === undefined ? '' : `  [call at ${relation.site_path ?? relation.path}:${relation.site_line}]`
    const many = relation.site_count > 1 ? `  ×${relation.site_count} calls` : ''
    lines.push(`  ${symbolLine(relation, false)}${site}${many}`)
  }
  if (truncated) {
    lines.push(trimmed.includes(key)
      ? '  (trimmed to fit the brief character budget; pass path to narrow, or call the dedicated operation for the full list)'
      : '  (capped by limit; raise limit or narrow with path)')
  }
  return lines
}

/** Reachable tests in a briefing stay one compact line each; the tests operation carries snippets and routes. */
function explainTestLines(entries: readonly RenderAffected[]): string[] {
  const lines: string[] = []
  for (const entry of entries) {
    const site = entry.site?.line === undefined ? '' : `; call at ${entry.site.path}:${entry.site.line}`
    lines.push(`  ${symbolLine(entry, false)}  [${entry.distance} hop${entry.distance === 1 ? '' : 's'}, via ${entry.via}${site}]`)
  }
  return lines
}

/** The closing caveat every explain briefing carries, whatever the graph found. */
const EXPLAIN_CAVEAT = 'Graph-only briefing: callers and callees are direct calls edges only (not references, imports or instantiates). Dynamic or unresolved calls and external callers may be missing; no indexed test reaching a symbol or caller is not proof it is untested. Use grep/read when a result looks incomplete.'

/** Explain-only budget notes: what was shortened and how to get more without repeating the call shape. */
function explainBriefLines(value: {
  readonly brief?: boolean | undefined
  readonly brief_budget_exceeded?: boolean | undefined
}): string[] {
  if (value.brief !== true) return []
  const lines = ['Explain brief: lists are trimmed to the configured character budget; totals, truncated flags and brief_trimmed still name what was shortened. Pass path to narrow, or call callers/callees/tests directly for the full list.']
  if (value.brief_budget_exceeded === true) {
    lines.push('Brief budget exceeded: subject, risk and totals alone exceed the configured budget; nothing was hidden. Raise explainBriefRenderChars/explainBriefJsonChars in config, or use node/callers directly.')
  }
  return lines
}

/** The compact risk summary attached to impact, changed and tests answers. */
interface RenderRisk {
  readonly test_metadata: boolean
  readonly exported?: boolean | undefined
  readonly direct_production: number | null
  readonly transitive_production: number | null
  readonly indexed_tests: number | null
  readonly direct_tests: number | null
  readonly transitive_tests: number | null
  readonly direct_callers_without_indexed_test: number | null
  readonly direct_callers_checked: number
  readonly walk_exhausted: boolean
  readonly unresolved_likely_internal: number | null
  readonly changed_symbols?: number | undefined
  readonly changed_exported?: number | undefined
  readonly changed_production_symbols?: number | null | undefined
  readonly symbols_without_indexed_test?: number | null | undefined
}

/**
 * Render graph-derived risk facts without turning them into a safety verdict.
 *
 * The counts cover resolved edges within the searched depth only. Dynamic or unresolved calls and
 * callers outside the workspace can be missing, and a graph without test metadata cannot tell test
 * code from production code — those counts are reported as unknown, never as zero.
 * @param risk - the risk summary from the store.
 * @returns the risk line, an optional budget warning, and the graph-only caveat.
 */
function riskLines(risk: RenderRisk, includeCaveat = true): string[] {
  const lines: string[] = []
  const changed = risk.changed_symbols === undefined
    ? undefined
    : `${risk.changed_symbols} changed declarations (${risk.changed_exported} exported)`
  const subject = risk.exported === undefined
    ? undefined
    : `${risk.exported ? 'exported' : 'local (not exported)'} symbol`
  const unresolved = risk.unresolved_likely_internal === null
    ? 'unresolved likely-internal call sites are not recorded in this graph'
    : `unresolved likely-internal call sites ${risk.unresolved_likely_internal} (graph-wide)`
  const parts: string[] = []
  if (changed !== undefined) parts.push(changed)
  if (subject !== undefined) parts.push(subject)
  if (!risk.test_metadata) {
    parts.push('test metadata is absent from this graph (test_nodes/test_files), so production/test fan-in and indexed-test reach are unknown, not zero')
    parts.push(unresolved)
    lines.push(`Risk: ${parts.join('; ')}.`)
  } else {
    const gap = risk.direct_production !== null && risk.direct_production > 0
      ? `no indexed test reaches ${risk.direct_callers_without_indexed_test} of ${risk.direct_callers_checked} checked direct production dependents (${risk.direct_production} total; at most 20 checked)`
      : undefined
    if (changed !== undefined) {
      parts.push(`no indexed test reaches ${risk.symbols_without_indexed_test} of ${risk.changed_production_symbols} changed production symbols`)
      parts.push(`indexed tests reaching changed symbols ${risk.indexed_tests} (direct ${risk.direct_tests}, transitive ${risk.transitive_tests})`)
    } else {
      parts.push(`direct production dependents ${risk.direct_production}`)
      parts.push(`transitive production dependents ${risk.transitive_production}`)
      parts.push(`indexed tests ${risk.indexed_tests} (direct ${risk.direct_tests}, transitive ${risk.transitive_tests})`)
    }
    if (gap !== undefined) parts.push(gap)
    parts.push(unresolved)
    lines.push(`Risk (within searched depth${changed === undefined ? '' : ', path scope'}): ${parts.join('; ')}.`)
    if (risk.walk_exhausted) {
      lines.push('Walk budget reached: fan-in and indexed-test counts are lower bounds, and unchecked dependents are unknown.')
    }
  }
  if (includeCaveat) lines.push('Graph-only risk: dynamic/unresolved calls and external callers may be missing; no indexed test reaching a symbol or caller is not proof it is untested.')
  return lines
}

/** Render paths the indexer skipped or failed to extract fully, with their reasons. */
function issueLines(
  issues: readonly { readonly path: string; readonly root_label?: string | undefined; readonly reason: string; readonly detail: string; readonly indexed: boolean }[],
  total: number | undefined,
  truncated: boolean | undefined,
): string[] {
  if (issues.length === 0) return []
  const lines = [`Skipped, excluded, or failed files${counted(issues.length, total ?? issues.length, truncated === true)}:`]
  for (const issue of issues) {
    const detail = issue.detail.replaceAll('\n', ' ').trim()
    const clipped = detail.length > 200 ? `${detail.slice(0, 200)}…` : detail
    const indexed = issue.indexed ? '  (indexed with parse errors)' : ''
    lines.push(`  ${rootTag(issue.root_label)}${issue.path}  [${issue.reason}]${indexed}${clipped === '' ? '' : `  ${clipped}`}`)
  }
  return lines
}

/** Render the operation-specific body without the freshness qualifier. */
function renderBody(value: CodegraphToolValue): string {
  switch (value.operation) {
    case 'search': {
      if (value.symbols.length === 0) return [noMatchLine(value.project_path), TEXT_SEARCH_HINT].join('\n')
      const header = `Declarations${counted(value.symbols.length, value.total, value.truncated)}:`
      return [header, ...value.symbols.map(symbol => symbolLine(symbol))].join('\n')
    }
    case 'node': {
      if (value.symbol === null) {
        const candidates = value.candidates ?? []
        if (value.ambiguous === true && candidates.length > 0) return ambiguousSubjectLines(candidates).join('\n')
        return [noMatchLine(value.project_path), TEXT_SEARCH_HINT].join('\n')
      }
      const lines = [symbolLine(value.symbol)]
      if (value.symbol.docstring !== undefined) lines.push(`  ${value.symbol.docstring.replaceAll('\n', '\n  ')}`)
      if (value.alternatives.length > 0) {
        lines.push(`Also named this${counted(value.alternatives.length, value.alternatives.length, false)}:`)
        lines.push(...value.alternatives.map(symbol => `  ${symbolLine(symbol)}`))
      }
      if (value.incoming.length > 0) {
        lines.push('Reached by:')
        lines.push(...value.incoming.map(relation => `  [${relation.via}] ${symbolLine(relation)}`))
      }
      if (value.outgoing.length > 0) {
        lines.push('Reaches:')
        lines.push(...value.outgoing.map(relation => `  [${relation.via}] ${symbolLine(relation)}`))
      }
      if (value.code !== null) {
        lines.push(...codeBlock(value.symbol.path, value.code, value.symbol.line, value.symbol.root_label))
        if (value.code_truncated === true) {
          lines.push('  (source truncated by the output budget; pass full: true for more source, or narrow the request)')
        }
      } else if (value.code_omitted === 'output_budget') {
        lines.push('  (source omitted by the output budget; pass full: true or raise the output budget to include it)')
      }
      return lines.join('\n')
    }
    case 'callers':
    case 'callees': {
      if (value.symbol === null) {
        const candidates = value.candidates ?? []
        if (value.ambiguous === true && candidates.length > 0) return ambiguousSubjectLines(candidates).join('\n')
        return [noMatchLine(value.project_path), TEXT_SEARCH_HINT].join('\n')
      }
      const direction = value.operation === 'callers' ? 'Callers of' : 'Called by'
      if (value.relations.length === 0) {
        return `${direction} ${symbolLine(value.symbol)}: none in the index. Missing edges are common for dynamic calls, callbacks and untyped member calls; check the "unresolved" operation and fall back to a text search (grep/read) for ${value.symbol.name} before concluding there are no ${value.operation}.`
      }
      const header = `${direction} ${value.symbol.name}${counted(value.relations.length, value.total, value.truncated)}:`
      const lines = [header]
      for (const relation of value.relations) {
        const site = relation.site_line === undefined ? '' : ` at line ${relation.site_line}`
        const repeats = relation.site_count > 1 ? ` ×${relation.site_count}` : ''
        lines.push(`${symbolLine(relation)}${site}${repeats}`)
        lines.push(...siteContextLines(relation, relation.site_line, '  '))
      }
      return lines.join('\n')
    }
    case 'impact': {
      if (value.symbol === null) {
        const candidates = value.candidates ?? []
        if (value.ambiguous === true && candidates.length > 0) return ambiguousSubjectLines(candidates).join('\n')
        return [noMatchLine(value.project_path), TEXT_SEARCH_HINT].join('\n')
      }
      if (value.affected.length === 0) {
        const lines = [`Nothing in the index depends on ${value.symbol.name}. Callers may be missing where there is an unresolved or dynamic call; check the "unresolved" operation and fall back to a text search (grep/read) for ${value.symbol.name} before treating the change as safe.`]
        if (value.risk !== undefined) lines.push(...riskLines(value.risk))
        return lines.join('\n')
      }
      const header = `Changing ${value.symbol.name} can affect${counted(value.affected.length, value.total, value.truncated)}:`
      const lines = affectedSectionLines(header, value.affected)
      if (value.risk !== undefined) lines.push(...riskLines(value.risk))
      return lines.join('\n')
    }
    case 'changed': {
      const lines = [`Changed files from ${changedSourceLabel(value.source)}:`]
      const budgetOmitted = value.budget_omitted ?? []
      const budgetSymbols = value.truncated_by === 'budget' && budgetOmitted.includes('files[].symbols')
      if (value.files.length === 0) {
        lines.push('  No changed files were reported by git diff or the graph store.')
      }
      lines.push(...changedFileLines(value.files, false, budgetSymbols))
      if (value.files_truncated === true) {
        const total = value.files_total ?? value.files.length
        lines.push(`  (${total - value.files.length} more changed files not shown; pass full: true, narrow with path, or raise the output budget)`)
      }
      if (value.affected.length === 0) {
        lines.push('No indexed declarations depend on these changed files within the searched depth. Removed files, declarations that were not indexed, and unresolved or dynamic calls can leave gaps: check "unresolved" and fall back to a text search (grep/read) before treating the change as safe.')
      } else {
        lines.push(...affectedSectionLines(`Affected by these changes${counted(value.affected.length, value.total, value.truncated)}:`, value.affected))
      }
      if (value.risk !== undefined) lines.push(...riskLines(value.risk))
      return lines.join('\n')
    }
    case 'review': {
      const brief = value.brief === true
      if (value.mode === 'changed') {
        const lines = [
          `Review fallback (${value.fallback_reason ?? 'unspecified'}): precise hunk matching was unavailable, so this uses whole-file changed semantics and is NOT hunk-matched.`,
          `Changed files from ${changedSourceLabel(value.source)}:`,
          ...reviewBriefLines(value),
        ]
        if (value.files.length === 0) {
          lines.push('  No changed files were reported by git diff or the graph store.')
        }
        lines.push(...changedFileLines(value.files, brief))
        if (value.affected.length === 0) {
          lines.push(brief && value.total > 0
            ? `Affected by these changes: ${value.total} exist but are omitted from this brief; pass full: true for caller details, or narrow with path.`
            : 'No indexed declarations depend on these changed files within the searched depth. Removed files, declarations that were not indexed, and unresolved or dynamic calls can leave gaps: check "unresolved" and fall back to a text search (grep/read) before treating the change as safe.')
        } else {
          lines.push(...affectedSectionLines(`Affected by these changes${counted(value.affected.length, value.total, value.truncated)}:`, value.affected))
        }
        lines.push('Indexed test reach: not computed in changed fallback; use tests or impact on a matched symbol.')
        if (value.risk !== undefined) lines.push(...riskLines(value.risk))
        lines.push(...reviewListLines(value, brief))
        return lines.join('\n')
      }
      const lines = [`Review for ${value.project_path} (hunk-matched; zero-context new-side line spans):`, ...reviewBriefLines(value)]
      lines.push(`Hunks${counted(value.hunks.length, value.hunks_total, value.hunks_truncated)}:`)
      if (value.hunks.length === 0) {
        lines.push(brief && value.hunks_total > 0
          ? `  (${value.hunks_total} hunks exist but are omitted from this brief; pass full: true for details or narrow with path)`
          : '  (no hunks matched this path filter)')
      }
      for (const hunk of value.hunks) {
        lines.push(`  ${rootTag(hunk.root_label)}${hunk.path}  old ${hunk.old_start}+${hunk.old_lines} -> new ${hunk.new_start}+${hunk.new_lines}`)
        if (hunk.source_omitted === 'deletion_only') {
          lines.push(`    (deletion-only hunk; anchored at new-side deletion point line ${Math.max(1, hunk.new_start)}; matching may hit an adjacent declaration)`)
        } else if (hunk.source_omitted === 'brief') {
          lines.push('    (hunk source omitted from this brief; pass full: true for hunk source)')
        } else if (hunk.source_omitted === 'budget') {
          lines.push('    (hunk source omitted: source budget spent; narrow the review or raise max_source_chars)')
        } else if (hunk.source_omitted === 'unreadable') {
          lines.push('    (hunk source unavailable: the file could not be read)')
        } else if (hunk.source_omitted === 'output_budget') {
          lines.push('    (hunk source omitted by the output budget; pass full: true for hunk source, raise the output budget, or narrow the review)')
        } else if (hunk.code !== undefined) {
          const from = hunk.code_start_line === undefined ? '' : ` from line ${hunk.code_start_line}`
          lines.push(`  ${rootTag(hunk.root_label)}${hunk.path}${from}:`, '```', hunk.code, '```')
          if (hunk.code_truncated === true) {
            lines.push(brief
              ? '    (hunk source truncated to the brief budget; pass full: true for the full source)'
              : '    (hunk source truncated; narrow the review or raise max_source_chars)')
          }
        } else {
          lines.push('    (hunk source not included)')
        }
      }
      if (value.hunks_truncated && value.hunks.length > 0) {
        lines.push(brief
          ? `  (${value.hunks_total - value.hunks.length} more hunks not shown in this brief; pass full: true, narrow with path, or raise limit. Callers, reachable tests and risk cover all parsed hunks.)`
          : `  (${value.hunks_total - value.hunks.length} more hunks not shown; raise limit. Callers, reachable tests and risk cover all parsed hunks.)`)
      }
      const truncatedSymbols = value.symbols_truncated
        ? brief
          ? ' (per-file lists capped in this brief; pass full: true for all details)'
          : ' (per-file lists capped; pass include_symbols: "full" to expand)'
        : ''
      lines.push(`Intersecting declarations: ${value.symbols_total} across ${value.files.length} file${value.files.length === 1 ? '' : 's'}${truncatedSymbols}.`)
      if (value.files.length === 0) {
        lines.push('  (no files with hunks matched this path filter)')
      }
      for (const file of value.files) {
        const test = file.is_test === true ? ' (test)' : ''
        const indexed = file.indexed ? '' : ' (not indexed)'
        lines.push(`  ${rootTag(file.root_label)}${file.path}${test}${indexed}`)
        if (file.symbols_total === 0) {
          lines.push('    (no indexed declaration intersects these hunks; the file may be unindexed, skipped, or the graph stale)')
        } else if (file.symbols.length === 0) {
          lines.push(brief
            ? `    (${file.symbols_total} intersecting declarations omitted from this brief; pass full: true for details or include_symbols: "full" to list them)`
            : `    (${file.symbols_total} intersecting declarations omitted; pass include_symbols: "full" to list them)`)
        } else {
          lines.push(...file.symbols.map(symbol => `    ${symbolLine(symbol)}`))
          if (file.symbols_truncated) {
            lines.push(brief
              ? `    (showing ${file.symbols.length} of ${file.symbols_total} intersecting declarations in this brief; pass full: true for all details)`
              : `    (showing ${file.symbols.length} of ${file.symbols_total} intersecting declarations; pass include_symbols: "full" to list all)`)
          }
        }
      }
      if (value.affected.length === 0) {
        const kind = value.risk!.test_metadata ? 'production ' : ''
        lines.push(brief && value.total > 0
          ? `Direct ${kind}callers: ${value.total} exist but are omitted from this brief; pass full: true for caller details, or narrow with path.`
          : `No direct ${kind}caller in the index reaches these matched declarations within the searched depth. Removed declarations, unindexed files, unresolved or dynamic calls can hide callers: check "unresolved" and fall back to a text search (grep/read) before treating the change as safe.`)
      } else {
        const label = value.risk!.test_metadata
          ? `Direct production callers${counted(value.affected.length, value.total, value.truncated)}:`
          : `Direct callers (test metadata absent; production/test cannot be separated)${counted(value.affected.length, value.total, value.truncated)}:`
        lines.push(...affectedSectionLines(label, value.affected))
      }
      if (value.tests === null) {
        lines.push('Reachable indexed tests: unavailable (test metadata is absent from this graph).')
      } else if (value.tests.length === 0) {
        if (brief && value.tests_total !== null && value.tests_total > 0) {
          lines.push(`Reachable indexed tests: ${value.tests_total} exist but are omitted from this brief; pass full: true for test details, or narrow with path.`)
        } else {
          const budget = value.tests_truncated === true ? ' The walk budget was reached, so this is a lower bound.' : ''
          lines.push(`No indexed test reaches these matched declarations within the searched depth.${budget} This is not proof they are untested: test detection is path/name based, and dynamic or unresolved calls may be missing.`)
        }
      } else {
        const total = value.tests_total ?? value.tests.length
        const truncated = value.tests_truncated === true
        lines.push(`Reachable indexed tests${counted(value.tests.length, total, truncated)}:`)
        lines.push(...affectedEntryLines(value.tests))
        if (truncated) lines.push(brief
          ? '  (test list trimmed by this brief or the walk budget; pass full: true for all reachable tests)'
          : '  (test reach is capped or the walk budget was reached; counts are lower bounds)')
      }
      lines.push(...riskLines(value.risk!))
      lines.push('Hunk matching uses indexed line ranges: if the graph is stale or lines shifted since indexing, matched declarations may be wrong; check freshness/status and reindex. Deletion-only hunks are anchored at the deletion point and may match an adjacent declaration.')
      lines.push(...reviewListLines(value, brief))
      return lines.join('\n')
    }
    case 'tests': {
      if (value.symbol === null) {
        const candidates = value.candidates ?? []
        if (value.ambiguous === true && candidates.length > 0) return ambiguousSubjectLines(candidates).join('\n')
        return [noMatchLine(value.project_path), TEXT_SEARCH_HINT].join('\n')
      }
      if (value.tests.length === 0) {
        const lines = [`No indexed tests depend on ${value.symbol.name} within the searched depth. Tests are recognised by test-file paths and test-named functions; a caller not marked as a test may still exercise this symbol — check "impact" and "unresolved", or fall back to a text search (grep/read).`]
        if (value.risk !== undefined) lines.push(...riskLines(value.risk))
        return lines.join('\n')
      }
      const header = `Tests depending on ${value.symbol.name}${counted(value.tests.length, value.total, value.truncated)}:`
      const lines = [header, ...affectedEntryLines(value.tests)]
      if (value.risk !== undefined) lines.push(...riskLines(value.risk))
      return lines.join('\n')
    }
    case 'explain': {
      const brief = value.brief === true
      const trimmed = value.brief_trimmed ?? []
      const lines: string[] = []
      if (value.symbol === null) {
        if (value.ambiguous) {
          if (value.candidates.length > 0) {
            lines.push(`Ambiguous name${counted(value.candidates.length, value.candidates_total, value.candidates_truncated)}:`)
            for (const candidate of value.candidates) lines.push(`  ${symbolLine(candidate)}`)
            lines.push('Re-run with "path" set to the file or directory of the declaration you mean; no symbol was guessed.')
            if (value.candidates_truncated) lines.push('  (candidate list trimmed to fit this brief; pass path to narrow, or call search with a higher limit)')
          } else if (value.candidates_total > 0) {
            lines.push(`Ambiguous name: ${value.candidates_total} declarations match equally in the index, but the candidate list is omitted from this brief; pass path to narrow the lookup.`)
          } else {
            lines.push(noMatchLine(value.project_path), TEXT_SEARCH_HINT)
          }
        } else {
          lines.push(noMatchLine(value.project_path), TEXT_SEARCH_HINT)
        }
        lines.push(...explainBriefLines(value))
        return lines.join('\n')
      }
      lines.push(`Explain ${symbolLine(value.symbol)}:`)
      if (value.symbol.docstring !== undefined) lines.push(`  ${value.symbol.docstring.replaceAll('\n', '\n  ')}`)
      if (value.test_metadata) {
        lines.push(...explainRelationLines('Direct production callers', value.callers, value.callers_total, value.callers_truncated, brief, trimmed, 'callers'))
        lines.push(...explainRelationLines('Direct test callers', value.test_callers!, value.test_callers_total!, value.test_callers_truncated === true, brief, trimmed, 'test_callers'))
        lines.push(...explainRelationLines('Direct production callees', value.callees, value.callees_total, value.callees_truncated, brief, trimmed, 'callees'))
        lines.push(...explainRelationLines('Direct test callees', value.test_callees!, value.test_callees_total!, value.test_callees_truncated === true, brief, trimmed, 'test_callees'))
      } else {
        lines.push(...explainRelationLines('Direct callers (test metadata absent; production/test cannot be separated)', value.callers, value.callers_total, value.callers_truncated, brief, trimmed, 'callers'))
        lines.push(...explainRelationLines('Direct callees (test metadata absent; production/test cannot be separated)', value.callees, value.callees_total, value.callees_truncated, brief, trimmed, 'callees'))
      }
      if (value.tests === null) {
        lines.push('Reachable indexed tests: unavailable (test metadata is absent from this graph).')
      } else if (value.tests.length === 0) {
        if (value.tests_total !== null && value.tests_total > 0) {
          lines.push(brief
            ? `Reachable indexed tests: ${value.tests_total} exist but are omitted from this brief; call tests directly for the full list.`
            : `Reachable indexed tests: ${value.tests_total} exist but are not listed here; some matched entries could not be projected. Pass path to narrow, or call tests directly.`)
        } else {
          const budget = value.tests_truncated === true ? ' The walk budget was reached, so this is a lower bound.' : ''
          lines.push(`No indexed test reaches ${value.symbol.name} within the searched depth.${budget} This is not proof it is untested: test detection is path/name based, and dynamic or unresolved calls may be missing.`)
        }
      } else {
        const total = value.tests_total!
        const truncated = value.tests_truncated === true
        lines.push(`Reachable indexed tests${counted(value.tests.length, total, truncated)}:`)
        lines.push(...explainTestLines(value.tests))
        if (truncated) lines.push(brief
          ? '  (test list trimmed by this brief or the walk budget; pass path to narrow, or call tests directly for the full list)'
          : '  (test reach is capped by limit or the walk budget; counts are lower bounds)')
      }
      if (value.risk !== undefined) lines.push(...riskLines(value.risk, false))
      lines.push(...explainBriefLines(value))
      lines.push(EXPLAIN_CAVEAT)
      return lines.join('\n')
    }
    case 'trace': {
      if (value.from === null || value.to === null) {
        const fromCandidates = value.from_candidates ?? []
        const toCandidates = value.to_candidates ?? []
        if (fromCandidates.length > 0 || toCandidates.length > 0) {
          const lines: string[] = []
          if (fromCandidates.length > 0) lines.push(...ambiguousBlock('Ambiguous from declaration', fromCandidates))
          else if (value.from === null) lines.push(noMatchLine(value.project_path))
          if (toCandidates.length > 0) lines.push(...ambiguousBlock('Ambiguous to declaration', toCandidates))
          else if (value.to === null) lines.push(noMatchLine(value.project_path))
          lines.push('Re-run with "from_path" and/or "to_path" (or "path" when both ends share a directory) set to the file or directory of the declaration you mean.')
          return lines.join('\n')
        }
        return [noMatchLine(value.project_path), TEXT_SEARCH_HINT].join('\n')
      }
      if (value.paths.length === 0) {
        return `No call path from ${value.from.name} to ${value.to.name} within the searched depth. The flow may cross a dynamic dispatch the index cannot follow. Try a greater depth, check the "unresolved" operation for a missing link, or fall back to a text search (grep/read) for the callee's name.`
      }
      const shown = value.paths.length
      // `paths_total` counts the routes the traversal produced. Output-budget trimming can only
      // reduce `paths`, leaving that total intact, so shown < total identifies an output trim.
      // `paths_truncated` alone is the traversal-budget flag; without a total it is an older
      // result whose cause is unknown, and it is never guessed in either direction.
      const reportedTotal = typeof value.paths_total === 'number' && value.paths_total > shown ? value.paths_total : shown
      const outputTrimmed = reportedTotal > shown
      const traversalTruncated = !outputTrimmed && value.paths_truncated === true && value.paths_total !== undefined
      const unknownTruncation = !outputTrimmed && value.paths_truncated === true && value.paths_total === undefined
      const lines: string[] = []
      if (outputTrimmed) {
        lines.push(`${shown} of ${reportedTotal} paths from ${value.from.name} to ${value.to.name} (trimmed by the output budget):`)
        lines.push('  (more paths exist; pass full: true or raise the output budget for them. Route and call-site source may also be trimmed.)')
      } else if (traversalTruncated) {
        lines.push(`${shown} path${shown === 1 ? '' : 's'} from ${value.from.name} to ${value.to.name} (traversal budget reached; this is a lower bound):`)
        lines.push('  (the shortest-path sweep stopped at its traversal budget, so more paths may exist; this is not an output-budget trim, and full: true cannot recover them. Narrow the query or raise maxPaths if configured.)')
      } else if (unknownTruncation) {
        lines.push(`${shown} path${shown === 1 ? '' : 's'} from ${value.from.name} to ${value.to.name} (truncation reported; the cause is unknown):`)
        lines.push('  (the list may be incomplete: pass full: true or raise the output budget if it was an output trim, or check whether the traversal budget stopped the sweep.)')
      } else {
        lines.push(`${shown} path${shown === 1 ? '' : 's'} from ${value.from.name} to ${value.to.name}:`)
      }
      value.paths.forEach((path, index) => {
        lines.push(`Path ${index + 1}:`)
        for (const hop of path) {
          const via = hop.via === undefined ? '' : ` [${hop.via}${hop.site_line === undefined ? '' : ` at line ${hop.site_line}`}]`
          lines.push(`  ${symbolLine(hop)}${via}`)
          lines.push(...siteContextLines(hop, hop.site_line, '    '))
        }
      })
      return lines.join('\n')
    }
    case 'files': {
      const issues = value.issues ?? []
      if (value.files.length === 0 && issues.length === 0) {
        return `No indexed file matches in ${value.project_path}. The file list only covers files the indexer walked (excluded, minified, generated and unsupported files are absent); use glob or grep to search the workspace directly.`
      }
      const lines: string[] = []
      if (value.files.length === 0) {
        lines.push(`No indexed file matches in ${value.project_path}; the recorded paths below were skipped, excluded or not fully indexed.`)
      } else {
        lines.push(
          `Indexed files${counted(value.files.length, value.total, value.truncated)}:`,
          ...value.files.map(file => `${rootTag(file.root_label)}${file.path}  ${file.language}  ${file.symbol_count} symbols`),
        )
      }
      lines.push(...issueLines(issues, value.issue_total, value.issues_truncated))
      return lines.join('\n')
    }
    case 'outline': {
      if (value.symbols.length === 0) {
        return `No declarations in the index for ${value.file}. The file may be ignored or its language unsupported, or the graph may be stale — check "status", call codegraph_index, or read the file directly.`
      }
      const header = `Outline of ${value.file}${counted(value.symbols.length, value.total, value.truncated)}:`
      return [header, ...value.symbols.map(symbol => `  ${symbolLine(symbol)}`)].join('\n')
    }
    case 'symbol_at': {
      if (value.symbol === null) {
        const candidates = value.candidates ?? []
        if (value.ambiguous === true && candidates.length > 0) {
          const total = value.candidates_total ?? candidates.length
          const header = value.candidates_truncated === true
            ? `Ambiguous position (${candidates.length} of ${total} candidates shown; trimmed by the output budget):`
            : `Ambiguous position: ${candidates.length} declarations match equally in the index:`
          return [
            header,
            ...candidates.map(candidate => `  ${symbolLine(candidate)}`),
            ...(value.candidates_truncated === true ? ['  (pass full: true or raise the output budget for all candidates, or add "column" to pick one)'] : []),
            'Add "column" (zero-based) on this line to pick the exact declaration, or use "outline" for the declaration list of this file.',
          ].join('\n')
        }
        return `No declaration covers ${value.file}:${value.line} in the index. Try "outline" on this file, add or check "column", or read the file directly — the position may be outside the indexed declarations or the graph may be stale.`
      }
      const lines = [`Symbol at ${value.file}:${value.line}:`, `  ${symbolLine(value.symbol)}`]
      if (value.symbol.docstring !== undefined) lines.push(`  ${value.symbol.docstring.replaceAll('\n', '\n  ')}`)
      return lines.join('\n')
    }
    case 'unresolved': {
      const header = `Unresolved call sites${counted(value.sites.length, value.total, value.truncated)}:`
      const lines: string[] = []
      if (value.sites.length === 0) {
        lines.push(`No unresolved call sites are recorded in ${value.project_path} for this filter. That is not proof every edge is present: an older graph may not record them, so fall back to a text search (grep/read) if callers look incomplete.`)
      } else {
        lines.push(header)
        for (const site of value.sites) {
          let location = site.file
          if (site.line !== undefined) location += `:${site.line}${site.column === undefined ? '' : `:${site.column}`}`
          const kind = site.likely_external ? 'likely external (not a workspace declaration)' : 'possible missing edge'
          lines.push(`  ${rootTag(site.root_label)}${location}  [${kind}]  calls ${site.name}  (source: ${site.source})`)
        }
      }
      if (value.likely_internal_total > 0) {
        lines.push(`${value.likely_internal_total} unresolved call site${value.likely_internal_total === 1 ? ' looks' : 's look'} like a genuine gap: callers, callees, impact and trace may be missing edges into it. Fall back to a text search (grep/read) for ${value.likely_internal_total === 1 ? 'that callee' : 'those callees'}, then consider codegraph_index or a resolver fix.`)
      } else if (value.total > 0) {
        lines.push('All listed sites look external or member-called rather than missing workspace edges; the rest of the graph is more trustworthy, but text search (grep/read) remains the fallback for names this index cannot see.')
      }
      return lines.join('\n')
    }
    case 'overview': {
      const symbolScope = value.symbol_scope
      const scopeLabel = symbolScope === 'production'
        ? 'production scope (test declarations excluded)'
        : 'all declarations'
      const lines = [
        `Code graph overview for ${value.project_path}: ${value.graph_files} files, ${value.graph_nodes} nodes, ${value.graph_edges} relationships.`,
        `Scope: ${scopeLabel} — ${value.files} files, ${value.symbols} symbols, ${value.exported} exported.`,
      ]
      if (value.test_metadata) {
        lines.push(symbolScope === 'production'
          ? 'Test metadata is present; pass include_tests: true to include test code in modules and hubs.'
          : 'Scope includes test code; pass include_tests: false (the default) for production only.')
      } else {
        lines.push('Test metadata is absent from this graph, so test and production code cannot be separated; figures cover the whole graph and no test clues are reported.')
      }
      if (value.modules.length === 0) {
        lines.push('No indexed files in this scope.')
      } else {
        lines.push(`Modules by symbols${counted(value.modules.length, value.module_total, value.modules_truncated)} (directory groups; cross-module edges only, contains excluded):`)
        for (const module of value.modules) {
          lines.push(`  ${rootTag(module.root_label)}${module.module}  files ${module.files}, symbols ${module.symbols}, exported ${module.exported} | out calls/imports/references/type_of/other ${module.out_calls}/${module.out_imports}/${module.out_references}/${module.out_type_of}/${module.out_other} | in calls/imports/references/type_of/other ${module.in_calls}/${module.in_imports}/${module.in_references}/${module.in_type_of}/${module.in_other}`)
        }
        if (value.modules_truncated) {
          lines.push(`  (${value.module_total - value.modules.length} more modules not shown; raise limit for more, up to 200.)`)
        }
      }
      if (value.hubs.length === 0) {
        lines.push('No indexed symbols in this scope.')
      } else {
        lines.push(`Hubs by incoming edges${counted(value.hubs.length, value.hub_total, value.hubs_truncated)}:`)
        for (const hub of value.hubs) {
          lines.push(`  ${rootTag(hub.root_label)}${hub.name} (${hub.kind}) ${hub.path}:${hub.line}  in ${hub.incoming} (calls ${hub.incoming_calls}), out ${hub.outgoing}${hub.exported ? '' : ' (local)'}${hub.is_test === true ? ' (test)' : ''}`)
        }
        if (value.hubs_truncated) {
          lines.push(`  (${value.hub_total - value.hubs.length} more symbols not shown; raise limit for more, up to 200.)`)
        }
      }
      if (value.tests === null) {
        lines.push('Test clues: unavailable in this graph.')
      } else {
        lines.push(`Test clues (graph presence only, not coverage): ${value.tests.files} test files, ${value.tests.symbols} test symbols; ${value.tests.edges} resolved test→production edges touch ${value.tests.production_targets} production symbols.`)
      }
      if (value.unresolved_total === null) {
        lines.push('Unresolved call sites: this graph does not record them.')
      } else {
        lines.push(`Unresolved call sites: ${value.unresolved_total} total, ${value.unresolved_likely_internal} likely internal (possible missing edges); fall back to grep/read for those names.`)
      }
      lines.push('Counts cover resolved graph edges only. Drill into one change or symbol with changed, impact, callers, callees or tests; an empty or surprising answer is not proof that code is absent.')
      return lines.join('\n')
    }
    case 'config': {
      if (!value.available) {
        return `Spring configuration facts are not indexed for ${value.project_path}. Rebuild the graph with codegraph_index to index the Spring YAML configuration bridge.`
      }
      const scope = `${value.key === undefined ? '' : ` key starting at ${value.key}`}${value.path === undefined ? '' : ` under ${value.path}`}`
      const lines: string[] = [`Spring configuration facts for ${value.project_path}${scope}:`]
      lines.push(`Coverage: ${value.coverage ?? 'complete'}.`)
      lines.push(`Sources${counted(value.sources.length, value.total_sources, value.sources_truncated)}:`)
      if (value.sources.length === 0) lines.push('  (no configuration sources matched)')
      for (const source of value.sources) {
        const origins = source.origins.map(origin => origin.declared_by === undefined
          ? origin.kind
          : `${origin.kind} from ${origin.declared_by.path}:${origin.declared_by.line}:${origin.declared_by.column}`).join(', ')
        lines.push(`  ${rootTag(source.root_label)}${source.path} [${source.status}] (${origins})`)
      }
      lines.push(`Configuration keys${counted(value.keys.length, value.total_keys, value.truncated)}:`)
      if (value.keys.length === 0) lines.push('  (no configuration keys matched)')
      for (const entry of value.keys) {
        lines.push(`  ${entry.key}  ${symbolLine(entry.node)}`)
        for (const definition of entry.definitions) {
          const profiles = [definition.file_profile === undefined ? '' : `profile ${definition.file_profile}`, ...(definition.on_profile === undefined ? [] : [`on-profile ${definition.on_profile.join(', ')}`])].filter(part => part !== '').join('; ')
          lines.push(`    defined at ${rootTag(definition.root_label)}${definition.path}:${definition.line}:${definition.column} (document ${definition.document}${profiles === '' ? '' : `; ${profiles}`})`)
        }
        for (const binding of entry.bindings) {
          lines.push(`    ← ${rootTag(binding.root_label)}${binding.path}:${binding.line}:${binding.column} ${binding.source.name} [${binding.binding_kind}, ${binding.match} ${binding.lookup}]`)
        }
      }
      lines.push(`Unmatched Java bindings${counted(value.unmatched_references.length, value.total_unmatched_references, value.unmatched_references_truncated)}:`)
      if (value.unmatched_references.length === 0) lines.push('  (none)')
      for (const reference of value.unmatched_references) {
        lines.push(`  ${rootTag(reference.root_label)}${reference.path}:${reference.line}:${reference.column} ${reference.source.name} [${reference.binding_kind} ${reference.lookup}]`)
      }
      lines.push(`Config extraction gaps${counted(value.gaps.length, value.total_gaps, value.gaps_truncated)}:`)
      if (value.gaps.length === 0) {
        lines.push(value.total_gaps === 0 ? '  (none)' : `  (none shown; ${value.total_gaps} gaps exist in the graph outside this filter or page)`)
      }
      for (const gap of value.gaps) {
        const where = gap.path === undefined ? '' : ` ${gap.path}${gap.line === undefined ? '' : `:${gap.line}${gap.column === undefined ? '' : `:${gap.column}`}`}`
        lines.push(`  ${rootTag(gap.root_label)}[${gap.kind}]${where}  ${gap.detail}`)
      }
      return lines.join('\n')
    }
    case 'mapping': {
      const symbolScope = value.symbol === undefined ? '' : ` matching ${value.symbol}`
      const scope = `${symbolScope}${value.database === undefined || value.database === '' ? '' : ` for database ${value.database}`}`
      // Group metadata is present on new graphs; legacy answers without it keep the old shape.
      const groupTag = (database: string | undefined, dialect: string | undefined): string => {
        if (database === undefined || database === '') return ''
        return ` (${database}${dialect === undefined || dialect === '' ? '' : `, ${dialect}`})`
      }
      const lines: string[] = []
      if (value.tables.length === 0) {
        lines.push(`No indexed SQL tables${scope} in ${value.project_path}.`)
      } else {
        const tablesTrimmed = value.tables_truncated === true
        lines.push(`SQL table ↔ entity mapping for ${value.project_path}${scope}${counted(value.tables.length, value.total_tables, value.truncated || tablesTrimmed)}:`)
        for (const table of value.tables) {
          const tableName = table.database === undefined || table.database === '' ? table.table : `${table.database}.${table.table}`
          lines.push(`table ${tableName}`)
          if (table.entities.length === 0) {
            lines.push('  entities: (none mapped)')
          } else {
            const entityTotal = table.entities_total ?? table.entities.length
            lines.push(table.entities_truncated === true
              ? `  entities (${table.entities.length} of ${entityTotal} shown; trimmed by the output budget):`
              : '  entities:')
            for (const entity of table.entities) {
              lines.push(`    ${rootTag(entity.root_label)}${entity.path}:${entity.line}  ${entity.name}  [${entity.source}]`)
            }
            if (table.entities_truncated === true) {
              lines.push(`    (${entityTotal - table.entities.length} more mapped entities omitted; pass full: true or raise the output budget)`)
            }
          }
          if (table.columns.length === 0) {
            lines.push('  columns: (none known)')
          } else {
            const columnTotal = table.columns_total ?? table.columns.length
            lines.push(table.columns_truncated === true
              ? `  columns (${table.columns.length} of ${columnTotal} shown; trimmed by the output budget):`
              : '  columns:')
            for (const column of table.columns) {
              lines.push(`    ${column.column}${column.has_ddl ? '' : '  (no DDL definition)'}`)
              if (column.fields.length === 0) {
                lines.push('      (no mapped entity field)')
              } else {
                for (const field of column.fields) {
                  lines.push(`      ← ${rootTag(field.root_label)}${field.path}:${field.line}  ${field.qualified_name}  [${field.source}]`)
                }
                if (column.fields_truncated === true) {
                  lines.push(`      (showing ${column.fields.length} of ${column.fields_total ?? column.fields.length} mapped entity fields; pass full: true or raise the output budget for all)`)
                }
              }
            }
            if (table.columns_truncated === true) {
              lines.push(`    (${columnTotal - table.columns.length} more columns omitted; pass full: true or raise the output budget)`)
            }
          }
        }
        if (tablesTrimmed) {
          const tablesTotal = value.tables_total ?? value.total_tables
          lines.push(`  (showing ${value.tables.length} of ${tablesTotal} tables; pass full: true or raise the output budget for all, or pass symbol to narrow.)`)
        }
        if (value.truncated) {
          lines.push(`  (${value.total_tables - value.tables.length} more tables not shown; raise limit for more, or pass symbol to narrow.)`)
        }
      }
      if (value.issues.length > 0 || value.issues_truncated === true || (value.issues_total ?? 0) > 0) {
        const issueTotal = value.issues_total ?? value.issues.length
        const issuesTrimmed = value.issues_truncated === true
        lines.push(`Mapping issues${counted(value.issues.length, issueTotal, issuesTrimmed)}:`)
        for (const issue of value.issues) {
          const where = issue.path === undefined ? '' : ` ${issue.path}${issue.line === undefined ? '' : `:${issue.line}`}`
          lines.push(`  [${issue.kind}]${groupTag(issue.database, issue.dialect)}${rootTag(issue.root_label)}${where}${issue.symbol === undefined ? '' : ` ${issue.symbol}`}  ${issue.detail}`)
        }
        if (issuesTrimmed) lines.push('  (more mapping issues omitted by the output budget; pass full: true or raise the output budget for all)')
      }
      if (value.gaps.length > 0 || value.gaps_truncated === true || (value.gaps_total ?? 0) > 0) {
        const gapTotal = value.gaps_total ?? value.gaps.length
        const gapsTrimmed = value.gaps_truncated === true
        lines.push(`Data extraction gaps${counted(value.gaps.length, gapTotal, gapsTrimmed)}:`)
        for (const gap of value.gaps) {
          const where = gap.path === undefined ? '' : ` ${gap.path}${gap.line === undefined ? '' : `:${gap.line}`}`
          lines.push(`  [${gap.kind}]${groupTag(gap.database, gap.dialect)}${rootTag(gap.root_label)}${where}${gap.symbol === undefined ? '' : ` ${gap.symbol}`}  ${gap.detail}`)
        }
        if (gapsTrimmed) lines.push('  (more data extraction gaps omitted by the output budget; pass full: true or raise the output budget for all)')
      }
      return lines.join('\n')
    }
    case 'status': {
      const failure = value.last_failure === undefined ? undefined : failureLine(value.last_failure)
      const watch = value.watch === undefined ? undefined : watchLine(value.watch)
      if (!value.indexed) {
        const missing = `No index for \`${value.project_path}\`. Run codegraph_index to build one.`
        return [missing, failure, watch].filter(line => line !== undefined).join('\n')
      }
      const languageEntries = value.languages ?? []
      const languages = languageEntries.map(entry => `${entry.language} ${entry.file_count}`).join(', ')
      const languageTotal = value.languages_total ?? languageEntries.length
      const languageLine = value.languages_truncated === true
        ? `Languages: ${languages || 'none'}${counted(languageEntries.length, languageTotal, true)} — trimmed by the output budget; pass full: true or raise the output budget for all.`
        : `Languages: ${languages || 'none'}.`
      const indexedAt = value.indexed_at
      const indexed = indexedAt === undefined || indexedAt === null ? 'never' : new Date(indexedAt).toISOString()
      const lines = [
        `Index for ${value.project_path} (format version ${value.format_version}):`,
        `${value.file_count} files, ${value.symbol_count} symbols, ${value.edge_count} relationships.`,
        languageLine,
        `Last indexed: ${indexed}.`,
      ]
      if (value.engine !== undefined) lines.push(engineUsageText(value.engine))
      if (value.engine_diagnostics !== undefined) {
        const diagnostics = value.engine_diagnostics
        const reasons = diagnostics.fallback_reasons.map(entry => `${entry.reason} ${entry.count}`).join(', ')
        lines.push(`Engine diagnostics: ${diagnostics.native_files} native, ${diagnostics.declined_files} declined, ${diagnostics.fallback_files} fallback${reasons === '' ? '' : ` (${reasons})`}.`)
      }
      if (value.last_build !== undefined) {
        const build = value.last_build
        const finished = new Date(build.finished_at)
        const finishedText = Number.isNaN(finished.getTime()) ? 'unknown time' : finished.toISOString()
        lines.push(`Last build: ${build.duration_ms} ms (walk ${build.stages.walk_ms} ms, extract ${build.stages.extract_ms} ms, resolve ${build.stages.resolve_ms} ms, write ${build.stages.write_ms} ms); ${build.files} files, ${build.nodes} nodes, ${build.reused_files} reused, ${build.native_files} native, ${build.declined_files} declined; finished ${finishedText}.`)
      }
      if (value.file_issues !== undefined) {
        const issues = value.file_issues
        lines.push(`Build file issues: ${issues.total} total${issues.truncated ? `; status.json stores only ${issues.items.length} (paths and reasons, no source snippets)` : ''}.`)
        const shown = issues.items.slice(0, 8)
        for (const issue of shown) {
          lines.push(`  [${issue.root_id}] ${issue.path}: ${issue.reason}${issue.skipped ? ' (skipped)' : ' (indexed with parse errors)'}`)
        }
        if (issues.items.length > shown.length) lines.push(`  ... ${issues.items.length - shown.length} more recorded in status.json.`)
      }
      if (failure !== undefined) lines.push(failure)
      // Appended, not substituted: "the graph is here and nothing refreshes it" is one more fact
      // about this workspace, and dropping the size/freshness lines for it would hide what the
      // caller asked for.
      if (watch !== undefined) lines.push(watch)
      const stale = value.stale_file_count
      // Undefined only when a caller builds a partial value directly (as some tests do); the tool's
      // own `status` handler always sets this alongside `indexed: true`.
      if (stale !== undefined && stale > 0) {
        const truncated = value.stale_file_count_truncated === true
        const amount = truncated ? `at least ${stale}` : `${stale}`
        const noun = stale === 1 && !truncated ? 'file' : 'files'
        lines.push(`${amount} indexed ${noun} changed on disk or went missing since indexing. Call codegraph_index to refresh.`)
      }
      const fileIssueCount = value.file_issue_count
      if (fileIssueCount !== undefined && fileIssueCount > 0) {
        const counts = Object.entries(value.file_issue_counts ?? {})
          .filter(([, count]) => typeof count === 'number' && count > 0)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([reason, count]) => `${reason} ${count}`)
          .join(', ')
        lines.push(`${fileIssueCount} skipped, excluded, or failed file${fileIssueCount === 1 ? ' was' : 's were'} not fully indexed${counts === '' ? '' : ` (${counts})`}. Run "files" to list their paths and reasons before concluding a file does not exist or is unsupported.`)
      }
      return lines.join('\n')
    }
    case 'explore': {
      if (value.files.length === 0) {
        return `No declaration matches in ${value.project_path}. Source exploration only lists indexed declarations; use grep/read or the "files" operation to inspect the file directly if the graph may be stale or the language unsupported.`
      }
      const budgetOmitted = value.budget_omitted ?? []
      const budgetFiles = value.truncated_by === 'budget' && budgetOmitted.includes('files')
      const lines = [`Source for ${value.files.length} file${value.files.length === 1 ? '' : 's'}${value.files_truncated ? ` (of ${value.files_total})` : ''}:`]
      if (value.files_truncated) {
        lines.push(moreFilesNote(value.files_total - value.files.length, budgetFiles, 'query'))
      } else if (value.truncated) {
        lines.push('  (the matched declaration list was capped; narrow the query or raise limit)')
      }
      for (const file of value.files) {
        lines.push(...file.symbols.map(symbol => symbolLine(symbol)))
        lines.push(...exploredBlock(file))
      }
      return lines.join('\n')
    }
    case 'context': {
      if (value.entry_points.length === 0) {
        return `Nothing in the index matches "${value.task}". Try a narrower task phrase or a synonym, or fall back to a text search (grep/read); the index may also be stale.`
      }
      const shown = value.entry_points.length
      const total = value.entry_points_total ?? value.total ?? shown
      const truncated = value.truncated === true
      const size = shown < total
        ? ` (${shown} of ${total} shown)`
        : truncated ? ` (${shown} shown; more may exist)` : ` (${total})`
      const lines = [`Context for "${value.task}":`, `Entry points${size}:`]
      lines.push(...value.entry_points.map(symbol => `  ${symbolLine(symbol)}`))
      if (truncated) {
        lines.push('  (results may be incomplete: one or more term searches were capped, the entry list was limited, or the file list was capped — use narrower terms, search with a higher limit, or max_source_files.)')
      }
      if (value.related.length > 0) {
        const relatedTotal = value.related_total
        lines.push(relatedTotal === undefined ? 'Related:' : `Related (${value.related.length} of ${relatedTotal} shown; trimmed by the output budget):`)
        lines.push(...value.related.map(relation => `  [${relation.via}] ${symbolLine(relation)}`))
        if (relatedTotal !== undefined) lines.push('  (pass full: true or narrow with path for the complete related list)')
      }
      if (value.files.length > 0) {
        lines.push(`Source files (${value.files.length}${value.files_truncated ? ` of ${value.files_total}` : ''}):`)
      }
      const budgetOmitted = value.budget_omitted ?? []
      const budgetFiles = value.truncated_by === 'budget' && budgetOmitted.includes('files')
      if (value.files_truncated) {
        lines.push(moreFilesNote(value.files_total - value.files.length, budgetFiles, 'task'))
      }
      for (const file of value.files) {
        lines.push(...exploredBlock(file))
      }
      return lines.join('\n')
    }
    case 'index': {
      // A background run has no report to render yet. Saying so, and naming the job that will carry
      // it, is the whole answer: the model must not read "started" as "indexed" and query a graph the
      // run is still replacing.
      if ('status' in value) {
        return `Indexing ${value.project_path} in the background as job ${value.job_id}. The run outlives this call — read its report with job_output ${value.job_id}, or stop it with job_kill.`
      }
      const languages = value.languages.map(entry => `${entry.language} ${entry.file_count}`).join(', ')
      const unresolved = value.unresolved_count === 0
        ? 'Every call site resolved.'
        : `${value.unresolved_likely_internal_count} of ${value.unresolved_count} unresolved call sites look like genuine gaps; the rest are member calls or already-imported names, never workspace-edge candidates.`
      const lines = [
        `Indexed ${value.project_path}:`,
        `${value.files_indexed} files indexed, ${value.files_skipped} skipped${value.files_minified === 0 ? '' : `, ${value.files_minified} generated files left out`}.`,
        `${value.symbol_count} symbols, ${value.edge_count} relationships. ${unresolved}`,
        `Languages: ${languages || 'none'}.`,
      ]
      if (value.engine !== undefined) lines.push(engineUsageText(value.engine))
      return lines.join('\n')
    }
    /* v8 ignore next -- exhaustive over the output schema's closed union; unreachable. */
    default:
      return assertNever(value, 'tool-codegraph output')
  }
}

/**
 * Render one result as the text the model reads.
 * @param value - the canonical value the operation returned.
 * @returns the rendered text.
 */
export function renderCodegraph(value: CodegraphToolValue): string {
  const previousSingleRoot = singleRootRender
  const scopeValue = (value as unknown as { readonly scope?: { readonly roots?: unknown } }).scope
  singleRootRender = scopeValue !== null && typeof scopeValue === 'object' && Array.isArray(scopeValue.roots) && scopeValue.roots.length === 1
  try {
    const scope = scopeLines(value as unknown as { readonly scope?: unknown })
    const body = renderBody(value)
    const budget = budgetLines(value as Parameters<typeof budgetLines>[0])
    const rendered = budget.length === 0 ? body : `${body}\n${budget.join('\n')}`
    const freshness = 'freshness' in value ? value.freshness : undefined
    const warnings = freshness === undefined ? [] : freshnessLines(freshness)
    const prefix = [...scope, ...warnings]
    return prefix.length === 0 ? rendered : [...prefix, '', rendered].join('\n')
  } finally {
    singleRootRender = previousSingleRoot
  }
}

/** One root as the tool's workspace scope carries it. */
interface RenderWorkspaceRoot {
  readonly rootId?: string
  readonly label?: string
  readonly path?: string
  readonly coverage?: string
  readonly unavailableReason?: string
  readonly filesIndexed?: number
}

/** Plural-aware root metadata rendered inside one scope summary flag list. */
function rootStatus(root: RenderWorkspaceRoot): string {
  const flags = [root.coverage ?? 'unknown']
  if (root.filesIndexed !== undefined) flags.push(`${root.filesIndexed} file${root.filesIndexed === 1 ? '' : 's'}`)
  return flags.join(', ')
}

/**
 * Render the scope header for any graph-scoped answer: graph identity, roots and their coverage,
 * plus graph-level partial and legacy signals. A single-root graph stays on one compact line,
 * because its path already identifies the root and a hash plus a second root row adds no useful
 * context; multi-root graphs keep the explicit per-root rows and partial-coverage warning. Any
 * answer whose `scope.kind` is `'graph'` renders this block; answers without a graph scope render
 * unchanged.
 */
function scopeLines(value: { readonly scope?: unknown }): string[] {
  const scope = value.scope
  if (scope === null || typeof scope !== 'object') return []
  const candidate = scope as {
    readonly kind?: unknown
    readonly graphId?: unknown
    readonly roots?: unknown
    readonly partial?: unknown
    readonly legacy?: unknown
    readonly legacyAvailable?: unknown
  }
  if (candidate.kind !== 'graph' || !Array.isArray(candidate.roots)) return []
  const roots = candidate.roots as readonly RenderWorkspaceRoot[]
  const indexed = roots.filter(root => root.coverage === 'indexed').length
  const partial = candidate.partial === true
  const legacy = candidate.legacy === true
  const legacyAvailable = candidate.legacyAvailable === true
  const graphId = typeof candidate.graphId === 'string' ? candidate.graphId : 'unknown'
  if (roots.length === 1) {
    const root = roots[0]!
    const label = root.label ?? root.rootId ?? 'root'
    const id = root.rootId === undefined ? '' : ` (${root.rootId})`
    const flags = [rootStatus(root)]
    if (partial) flags.push('partial coverage')
    if (legacy) flags.push('legacy graph')
    if (legacyAvailable) flags.push('legacy graph available')
    const reason = root.unavailableReason === undefined ? '' : ` — ${root.unavailableReason}`
    const lines = [`Workspace graph ${graphId}: ${label}${id} [${flags.join(', ')}] ${root.path ?? ''}${reason}`]
    if (partial) {
      lines.push('[graph scope] Partial coverage: roots above that are not indexed or unavailable are missing from this answer; totals and affected sets are lower bounds for those roots.')
    }
    return lines
  }
  const summary = [`${roots.length} root${roots.length === 1 ? '' : 's'}`, `${indexed} indexed`]
  if (partial) summary.push('partial coverage')
  if (legacy) summary.push('legacy graph')
  if (legacyAvailable) summary.push('legacy graph available')
  const lines = [`Workspace graph ${graphId} (${summary.join(', ')}):`]
  for (const root of roots) {
    const label = root.label ?? root.rootId ?? 'root'
    const id = root.rootId === undefined ? '' : ` (${root.rootId})`
    const reason = root.unavailableReason === undefined ? '' : ` — ${root.unavailableReason}`
    lines.push(`  - ${label}${id} [${rootStatus(root)}] ${root.path ?? ''}${reason}`)
  }
  if (partial) {
    lines.push('[graph scope] Partial coverage: roots above that are not indexed or unavailable are missing from this answer; totals and affected sets are lower bounds for those roots.')
  }
  return lines
}
