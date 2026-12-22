/**
 * Model-facing text for each operation's canonical value.
 *
 * Every line leads with `path:line` so a location can be acted on directly, and a truncated answer
 * always says so — a capped list that reads as complete is worse than a short one, because the model
 * concludes it has seen everything.
 * @module @jktantan/dsh-plugin-structgraph-tool/render
 */

import { assertNever } from '@jktantan/dsh-plugin-structgraph-service'
import { engineUsageText } from './engine-usage.ts'
import type { StructgraphToolValue } from './schema.ts'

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
}

/** A symbol as one scannable line. */
function symbolLine(symbol: RenderSymbol): string {
  const exported = symbol.exported ? '' : ' (local)'
  const test = symbol.is_test === true ? ' (test)' : ''
  const signature = symbol.signature === undefined ? '' : `  ${symbol.signature.replaceAll('\n', ' ')}`
  return `${symbol.path}:${symbol.line}  ${symbol.kind} ${symbol.name}${exported}${test}${signature}`
}

/** The `N shown of M` suffix a truncatable list carries. */
function counted(shown: number, total: number, truncated: boolean): string {
  return truncated ? ` (${shown} of ${total} shown)` : ` (${total})`
}

/** A fenced source block, labelled with the line the slice starts at. */
function codeBlock(path: string, code: string | null, startLine: number | undefined): string[] {
  if (code === null) return [`  (source unavailable for ${path})`]
  const from = startLine === undefined ? '' : ` from line ${startLine}`
  return [`  ${path}${from}:`, '```', code, '```']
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
 * invalidating the answer: after `structgraph_index` finishes the model should re-run the query to get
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
    lines.push(`[graph freshness] ${amount} indexed ${noun} changed on disk or went missing since indexing${cap}. Line numbers and edges may be out of date: call structgraph_index, then re-run this query.`)
  }
  if (!freshness.live_rebuild) {
    lines.push('[graph freshness] Live rebuilding is NOT running because watching degraded (the status operation names the code). Edits will not refresh the graph on their own — call structgraph_index after changes, then re-run this query.')
  }
  return lines
}

/** A call site's source line, one line long, clipped by the shared source budget. */
interface SiteLike {
  readonly site_path?: string | undefined
  readonly site_code?: string | undefined
  readonly site_code_truncated?: boolean | undefined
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
  return `The last indexing attempt (${failure.source}) failed: ${message}. Run structgraph_index to retry.`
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
    + 'the graph on their own — run structgraph_index after changes.'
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

/** Render paths the indexer skipped or failed to extract fully, with their reasons. */
function issueLines(
  issues: readonly { readonly path: string; readonly reason: string; readonly detail: string; readonly indexed: boolean }[],
  total: number | undefined,
  truncated: boolean | undefined,
): string[] {
  if (issues.length === 0) return []
  const lines = [`Skipped, excluded, or failed files${counted(issues.length, total ?? issues.length, truncated === true)}:`]
  for (const issue of issues) {
    const detail = issue.detail.replaceAll('\n', ' ').trim()
    const clipped = detail.length > 200 ? `${detail.slice(0, 200)}…` : detail
    const indexed = issue.indexed ? '  (indexed with parse errors)' : ''
    lines.push(`  ${issue.path}  [${issue.reason}]${indexed}${clipped === '' ? '' : `  ${clipped}`}`)
  }
  return lines
}

/** Render the operation-specific body without the freshness qualifier. */
function renderBody(value: StructgraphToolValue): string {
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
      if (value.code !== null) lines.push(...codeBlock(value.symbol.path, value.code, value.symbol.line))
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
        return `Nothing in the index depends on ${value.symbol.name}. Callers may be missing where there is an unresolved or dynamic call; check the "unresolved" operation and fall back to a text search (grep/read) for ${value.symbol.name} before treating the change as safe.`
      }
      const header = `Changing ${value.symbol.name} can affect${counted(value.affected.length, value.total, value.truncated)}:`
      return affectedSectionLines(header, value.affected).join('\n')
    }
    case 'changed': {
      const source = value.source === 'git'
        ? 'git diff'
        : value.source === 'files'
          ? 'supplied file list'
          : 'files changed since indexing (git diff unavailable)'
      const lines = [`Changed files from ${source}:`]
      if (value.files.length === 0) {
        lines.push('  No changed files were reported by git diff or the graph store.')
      }
      for (const file of value.files) {
        const test = file.is_test === true ? ' (test)' : ''
        const indexed = file.indexed ? '' : ' (not indexed)'
        lines.push(`  ${file.path}${test}${indexed}`)
        if (file.symbols.length === 0) lines.push('    (no indexed declarations)')
        else lines.push(...file.symbols.map(symbol => `    ${symbolLine(symbol)}`))
      }
      if (value.affected.length === 0) {
        lines.push('No indexed declarations depend on these changed files within the searched depth. Removed files, declarations that were not indexed, and unresolved or dynamic calls can leave gaps: check "unresolved" and fall back to a text search (grep/read) before treating the change as safe.')
      } else {
        lines.push(...affectedSectionLines(`Affected by these changes${counted(value.affected.length, value.total, value.truncated)}:`, value.affected))
      }
      return lines.join('\n')
    }
    case 'tests': {
      if (value.symbol === null) {
        const candidates = value.candidates ?? []
        if (value.ambiguous === true && candidates.length > 0) return ambiguousSubjectLines(candidates).join('\n')
        return [noMatchLine(value.project_path), TEXT_SEARCH_HINT].join('\n')
      }
      if (value.tests.length === 0) {
        return `No indexed tests depend on ${value.symbol.name} within the searched depth. Tests are recognised by test-file paths and test-named functions; a caller not marked as a test may still exercise this symbol — check "impact" and "unresolved", or fall back to a text search (grep/read).`
      }
      const header = `Tests depending on ${value.symbol.name}${counted(value.tests.length, value.total, value.truncated)}:`
      return [header, ...affectedEntryLines(value.tests)].join('\n')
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
        return `No call path from ${value.from.name} to ${value.to.name} within the searched depth. The flow may cross a dynamic dispatch the index cannot follow. Try a greater max_depth, check the "unresolved" operation for a missing link, or fall back to a text search (grep/read) for the callee's name.`
      }
      const lines = [`${value.paths.length} path${value.paths.length === 1 ? '' : 's'} from ${value.from.name} to ${value.to.name}:`]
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
          ...value.files.map(file => `${file.path}  ${file.language}  ${file.symbol_count} symbols`),
        )
      }
      lines.push(...issueLines(issues, value.issue_total, value.issues_truncated))
      return lines.join('\n')
    }
    case 'outline': {
      if (value.symbols.length === 0) {
        return `No declarations in the index for ${value.file}. The file may be ignored or its language unsupported, or the graph may be stale — check "status", call structgraph_index, or read the file directly.`
      }
      const header = `Outline of ${value.file}${counted(value.symbols.length, value.total, value.truncated)}:`
      return [header, ...value.symbols.map(symbol => `  ${symbolLine(symbol)}`)].join('\n')
    }
    case 'symbol_at': {
      if (value.symbol === null) {
        const candidates = value.candidates ?? []
        if (value.ambiguous === true && candidates.length > 0) {
          return [
            ...ambiguousBlock('Ambiguous position', candidates),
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
          lines.push(`  ${location}  [${kind}]  calls ${site.name}  (source: ${site.source})`)
        }
      }
      if (value.likely_internal_total > 0) {
        lines.push(`${value.likely_internal_total} unresolved call site${value.likely_internal_total === 1 ? ' looks' : 's look'} like a genuine gap: callers, callees, impact and trace may be missing edges into it. Fall back to a text search (grep/read) for ${value.likely_internal_total === 1 ? 'that callee' : 'those callees'}, then consider structgraph_index or a resolver fix.`)
      } else if (value.total > 0) {
        lines.push('All listed sites look external or member-called rather than missing workspace edges; the rest of the graph is more trustworthy, but text search (grep/read) remains the fallback for names this index cannot see.')
      }
      return lines.join('\n')
    }
    case 'status': {
      const failure = value.last_failure === undefined ? undefined : failureLine(value.last_failure)
      const watch = value.watch === undefined ? undefined : watchLine(value.watch)
      if (!value.indexed) {
        const missing = `No index for \`${value.project_path}\`. Run structgraph_index to build one.`
        return [missing, failure, watch].filter(line => line !== undefined).join('\n')
      }
      const languages = (value.languages ?? []).map(entry => `${entry.language} ${entry.file_count}`).join(', ')
      const indexedAt = value.indexed_at
      const indexed = indexedAt === undefined || indexedAt === null ? 'never' : new Date(indexedAt).toISOString()
      const lines = [
        `Index for ${value.project_path} (format version ${value.format_version}):`,
        `${value.file_count} files, ${value.symbol_count} symbols, ${value.edge_count} relationships.`,
        `Languages: ${languages || 'none'}.`,
        `Last indexed: ${indexed}.`,
      ]
      if (value.engine !== undefined) lines.push(engineUsageText(value.engine))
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
        lines.push(`${amount} indexed ${noun} changed on disk or went missing since indexing. Call structgraph_index to refresh.`)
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
      const lines = [`Source for ${value.files.length} file${value.files.length === 1 ? '' : 's'}${value.truncated ? ` (of ${value.total} matched)` : ''}:`]
      for (const file of value.files) {
        lines.push(...file.symbols.map(symbol => symbolLine(symbol)))
        lines.push(...codeBlock(file.path, file.code, file.code_start_line))
        if (file.truncated) lines.push('  (source truncated)')
      }
      return lines.join('\n')
    }
    case 'context': {
      if (value.entry_points.length === 0) {
        return `Nothing in the index matches "${value.task}". Try a narrower task phrase or a synonym, or fall back to a text search (grep/read); the index may also be stale.`
      }
      const shown = value.entry_points.length
      const total = value.total ?? shown
      const truncated = value.truncated === true
      const size = shown < total
        ? ` (${shown} of ${total} shown)`
        : truncated ? ` (${shown} shown; more may exist)` : ` (${total})`
      const lines = [`Context for "${value.task}":`, `Entry points${size}:`]
      lines.push(...value.entry_points.map(symbol => `  ${symbolLine(symbol)}`))
      if (truncated) {
        lines.push('  (entry points may be incomplete: one or more term searches were capped or the entry list was limited — use search with a higher limit, or narrower terms.)')
      }
      if (value.related.length > 0) {
        lines.push('Related:')
        lines.push(...value.related.map(relation => `  [${relation.via}] ${symbolLine(relation)}`))
      }
      for (const file of value.files) {
        lines.push(...codeBlock(file.path, file.code, file.code_start_line))
        if (file.truncated) lines.push('  (source truncated)')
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
      return assertNever(value, 'tool-structgraph output')
  }
}

/**
 * Render one result as the text the model reads.
 * @param value - the canonical value the operation returned.
 * @returns the rendered text.
 */
export function renderStructgraph(value: StructgraphToolValue): string {
  const body = renderBody(value)
  const freshness = 'freshness' in value ? value.freshness : undefined
  if (freshness === undefined) return body
  const warnings = freshnessLines(freshness)
  return warnings.length === 0 ? body : [...warnings, '', body].join('\n')
}
