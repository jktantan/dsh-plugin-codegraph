import { renderCodegraph } from './render.ts'
import type { CodegraphQueryValue } from './schema.ts'

/** The review value after the brief projection has run. */
export type ReviewValue = Extract<CodegraphQueryValue, { operation: 'review' }>

type ReviewFile = ReviewValue['files'][number]
type ReviewHunk = ReviewValue['hunks'][number]
type ReviewEntry = ReviewValue['affected'][number]
type ReviewSkip = ReviewValue['skipped'][number]
type ReviewTrimmed = NonNullable<ReviewValue['brief_trimmed']>[number]

/** Default character budget for the rendered brief. */
export const REVIEW_BRIEF_RENDER_CHARS = 12000
/** Default character budget for the JSON value the model receives in a PTC program. */
export const REVIEW_BRIEF_JSON_CHARS = 24000
/** Hunk entries a brief may show (their headers and, if room remains, source). */
export const REVIEW_BRIEF_HUNKS = 3
/** Intersecting declarations shown per changed file unless include_symbols is "full". */
export const REVIEW_BRIEF_SYMBOLS_PER_FILE = 2
/** Spans restored per file after the higher-signal details. */
export const REVIEW_BRIEF_SPANS_PER_FILE = 5
/** Direct callers a brief may show. */
export const REVIEW_BRIEF_AFFECTED = 5
/** Reachable indexed tests a brief may show. */
export const REVIEW_BRIEF_TESTS = 3
/** Skipped and untracked paths a brief may show, each list separately. */
export const REVIEW_BRIEF_LISTS = 5
/** Total hunk source characters a brief may carry, shared across its hunks. */
export const REVIEW_BRIEF_CODE_CHARS = 2500

/** Hard character budgets for one review answer. */
export interface ReviewBriefLimits {
  readonly renderChars: number
  readonly jsonChars: number
}

/** Options that depend on the caller's explicit arguments. */
export interface ReviewBriefOptions {
  /** Symbols per file to attempt to restore; defaults to {@link REVIEW_BRIEF_SYMBOLS_PER_FILE}. */
  readonly symbolsPerFile?: number
}

/** What the greedy projection has restored so far. */
interface BriefState {
  readonly files: readonly { readonly symbols: readonly ReviewFile['symbols'][number][]; readonly spans: readonly ReviewFile['spans'][number][] }[]
  readonly hunks: readonly ReviewHunk[]
  readonly affected: readonly ReviewEntry[]
  readonly tests: readonly ReviewEntry[] | null
  readonly skipped: readonly ReviewSkip[]
  readonly untracked: readonly string[]
}

/** Whether a candidate satisfies both budgets. */
function fits(value: ReviewValue, limits: ReviewBriefLimits): boolean {
  return renderCodegraph(value).length <= limits.renderChars && JSON.stringify(value).length <= limits.jsonChars
}

/**
 * Rebuild a review value from the original totals and the currently restored details. Every list
 * keeps its original total, and its truncated flag says whether anything the original answer could
 * have carried is missing from this projection. Full-result counts (production_count, test_count,
 * affected_total) always come from the original value, never from the trimmed lists; brief_trimmed
 * names exactly which parts the brief cut.
 */
function finalize(orig: ReviewValue, state: BriefState): ReviewValue {
  const files = orig.files.map((file, index) => {
    const slot = state.files[index]!
    return {
      ...file,
      symbols: [...slot.symbols],
      spans: [...slot.spans],
      symbols_truncated: file.symbols_truncated || slot.symbols.length < file.symbols_total,
      spans_total: file.spans.length,
      spans_truncated: slot.spans.length < file.spans.length,
    }
  })
  const listedSymbols = state.files.reduce((sum, file) => sum + file.symbols.length, 0)
  const skippedTotal = orig.skipped_total ?? orig.skipped.length
  const untrackedTotal = orig.untracked_total ?? orig.untracked.length
  const tests = state.tests
  const testsTruncated = orig.tests === null || tests === null
    ? null
    : orig.tests_truncated === true || tests.length < (orig.tests_total ?? orig.tests.length)
  const trimmed: ReviewTrimmed[] = []
  if (state.files.some((slot, index) => slot.symbols.length < orig.files[index]!.symbols.length)) trimmed.push('symbols')
  if (state.files.some((slot, index) => slot.spans.length < orig.files[index]!.spans.length)) trimmed.push('spans')
  if (state.hunks.length < orig.hunks.length) trimmed.push('hunks')
  if (state.hunks.some((hunk) => {
    if (hunk.source_omitted === 'brief') return true
    if (hunk.code === undefined) return false
    const original = orig.hunks.find((entry) => entry.path === hunk.path
      && entry.old_start === hunk.old_start && entry.old_lines === hunk.old_lines
      && entry.new_start === hunk.new_start && entry.new_lines === hunk.new_lines
      && entry.root_id === hunk.root_id)
    return original?.code !== undefined && original.code !== hunk.code
  })) trimmed.push('hunk_source')
  if (state.affected.length < orig.affected.length) trimmed.push('affected')
  if (orig.tests !== null && tests !== null && tests.length < orig.tests.length) trimmed.push('tests')
  if (state.skipped.length < orig.skipped.length) trimmed.push('skipped')
  if (state.untracked.length < orig.untracked.length) trimmed.push('untracked')
  return {
    ...orig,
    brief: true,
    files,
    hunks: [...state.hunks],
    affected: [...state.affected],
    tests: tests === null ? null : [...tests],
    skipped: [...state.skipped],
    untracked: [...state.untracked],
    hunks_truncated: orig.hunks_truncated || state.hunks.length < orig.hunks_total,
    symbols_truncated: orig.symbols_truncated || listedSymbols < orig.symbols_total,
    truncated: orig.truncated || state.affected.length < orig.total,
    tests_truncated: testsTruncated,
    skipped_truncated: orig.skipped_truncated || state.skipped.length < skippedTotal,
    untracked_truncated: orig.untracked_truncated || state.untracked.length < untrackedTotal,
    production_count: orig.production_count,
    test_count: orig.test_count,
    affected_total: orig.total,
    brief_trimmed: trimmed,
  }
}

/**
 * Keep a large review answer usable by first reducing it to every changed file's summary and then
 * restoring high-signal details greedily while both the rendered and JSON sizes stay within budget.
 * Small answers that already fit are returned untouched. When even the all-files summary exceeds a
 * budget, every file is still kept and `brief_budget_exceeded` says the target could not be met.
 * @param orig - the complete review value from dispatch.
 * @param limits - hard render and JSON character budgets.
 * @param options - caller-dependent caps.
 * @returns the original value when it fits, otherwise the brief projection.
 */
export function applyReviewBrief(orig: ReviewValue, limits: ReviewBriefLimits, options: ReviewBriefOptions = {}): ReviewValue {
  if (fits(orig, limits)) return orig
  const base: BriefState = {
    files: orig.files.map(() => ({ symbols: [], spans: [] })),
    hunks: [],
    affected: [],
    tests: orig.tests === null ? null : [],
    skipped: [],
    untracked: [],
  }
  let live = base
  let current = finalize(orig, live)
  if (!fits(current, limits)) return { ...current, brief_budget_exceeded: true }
  const tryState = (next: BriefState): boolean => {
    const candidate = finalize(orig, next)
    if (!fits(candidate, limits)) return false
    live = next
    current = candidate
    return true
  }

  // Symbols first, in each changed file's original declaration order (no export or file-size
  // ranking): attempt the first symbolCap entries of every file, stopping a file when one does not fit.
  const symbolCap = options.symbolsPerFile ?? REVIEW_BRIEF_SYMBOLS_PER_FILE
  if (symbolCap > 0) {
    for (let fi = 0; fi < orig.files.length; fi++) {
      const symbols = orig.files[fi]!.symbols
      for (let si = 0; si < Math.min(symbols.length, symbolCap); si++) {
        const symbol = symbols[si]!
        const files = live.files.map((file, index) => index === fi ? { ...file, symbols: [...file.symbols, symbol] } : file)
        if (!tryState({ ...live, files })) break
      }
    }
  }

  // Hunks next, preferring ones that carry source and are not deletion-only. A hunk header is added
  // first; its source is attempted separately so a header can survive when its code does not fit.
  const ranked = orig.hunks
    .map((hunk, index) => ({ hunk, index, signal: (hunk.code === undefined ? 0 : 2) + (hunk.source_omitted === 'deletion_only' ? 0 : 1) }))
    .sort((a, b) => b.signal - a.signal || a.index - b.index)
    .slice(0, REVIEW_BRIEF_HUNKS)
    .sort((a, b) => a.index - b.index)
  let codeRemaining = REVIEW_BRIEF_CODE_CHARS
  for (const { hunk } of ranked) {
    const bare: ReviewHunk = { ...hunk }
    if (bare.code !== undefined) {
      delete bare.code
      delete bare.code_start_line
      delete bare.code_truncated
      bare.source_omitted = 'brief'
    }
    if (!tryState({ ...live, hunks: [...live.hunks, bare] })) break
    if (hunk.code !== undefined && hunk.code.length > 0 && codeRemaining > 0) {
      const code = hunk.code.slice(0, codeRemaining)
      const withCode: ReviewHunk = { ...bare, code }
      if (hunk.code_start_line !== undefined) withCode.code_start_line = hunk.code_start_line
      delete withCode.source_omitted
      if (hunk.code_truncated === true || code.length < hunk.code.length) withCode.code_truncated = true
      const hunks = live.hunks.map((entry, index) => index === live.hunks.length - 1 ? withCode : entry)
      if (tryState({ ...live, hunks })) codeRemaining -= code.length
    }
  }

  for (const entry of orig.affected.slice(0, REVIEW_BRIEF_AFFECTED)) {
    if (!tryState({ ...live, affected: [...live.affected, entry] })) break
  }
  if (orig.tests !== null) {
    for (const entry of orig.tests.slice(0, REVIEW_BRIEF_TESTS)) {
      if (!tryState({ ...live, tests: [...live.tests!, entry] })) break
    }
  }
  for (const entry of orig.skipped.slice(0, REVIEW_BRIEF_LISTS)) {
    if (!tryState({ ...live, skipped: [...live.skipped, entry] })) break
  }
  for (const path of orig.untracked.slice(0, REVIEW_BRIEF_LISTS)) {
    if (!tryState({ ...live, untracked: [...live.untracked, path] })) break
  }
  for (let fi = 0; fi < orig.files.length; fi++) {
    const spans = orig.files[fi]!.spans.slice(0, REVIEW_BRIEF_SPANS_PER_FILE)
    if (spans.length === 0) continue
    const files = live.files.map((file, index) => index === fi ? { ...file, spans: [...spans] } : file)
    tryState({ ...live, files })
  }
  return current
}
