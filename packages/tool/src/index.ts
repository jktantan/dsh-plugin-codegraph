/**
 * Model-facing `structgraph` tool family over `ctx.structgraph` and `ctx.fs`. The `structgraph` tool is
 * read-only, with nineteen operations: those the seam answers directly (including `mapping`
 * for the MyBatis table/entity data layer, `explain` for a one-call symbol briefing, `overview` for a module/hub map, `review` for hunk-matched change context, `changed` and `tests` for
 * change/test-aware impact and `unresolved` for missing edges), plus `explore` and `context`,
 * which compose graph queries with source reads because a graph store returns positions
 * and cannot reach a workspace's bytes. A second tool, `structgraph_index`, builds or refreshes the graph on
 * explicit request; it is separate so it can carry its own, much larger timeout budget than a query
 * — `defineTool`'s `timeoutMs` is fixed per registration, not per call, so one operation cannot borrow
 * a bigger budget from within a shared tool.
 *
 * The tools own every default the seam refuses to guess — result limits, traversal depth, source
 * caps — so the seam's requests stay fully specified and a deployment can retune the model's answer
 * size without touching a store. They runtime-inject only `tools`, `structgraph`, `fs`, and
 * `systemPrompt`, and import no store. The Settings panel's HTTP routes (`./panel.ts`) and the human
 * `/structgraph` command (`./command.ts`) attach through conditional injection instead, so a host
 * without a web server or a command registry still gets the whole tool family.
 *
 * Namespace plugin (named exports, no default export).
 * @module @jktantan/dsh-plugin-structgraph-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { assertNever, StructgraphError } from '@jktantan/dsh-plugin-structgraph-service'
import type { StructgraphIndexReport, StructgraphNode, StructgraphRelation, StructgraphRisk } from '@jktantan/dsh-plugin-structgraph-service'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { registerCommands } from './command.ts'
import { readGitChangedPaths, readGitReview } from './changed-files.ts'
import type { GitReviewSkip } from './changed-files.ts'
import { engineValue } from './engine-usage.ts'
import { declarationsOnly, groupByFile, isGeneratedPath, mergeByHits, mergeRelations, taskTerms } from './compose.ts'
import type { FileGroup } from './compose.ts'
import { registerPanelRoutes } from './panel.ts'
import { toAffected, toHop, toRelation, toSymbol } from './projection.ts'
import type { AffectedView, HopView, ProjectionLimits, RelationView, SiteSnippet, SymbolView } from './projection.ts'
import { renderStructgraph } from './render.ts'
import { applyExplainBrief, EXPLAIN_BRIEF_JSON_CHARS, EXPLAIN_BRIEF_RENDER_CHARS } from './explain-brief.ts'
import { applyReviewBrief, REVIEW_BRIEF_JSON_CHARS, REVIEW_BRIEF_RENDER_CHARS, REVIEW_BRIEF_SYMBOLS_PER_FILE } from './review-brief.ts'
import { applyOutputBudget, OUTPUT_BUDGET_JSON_CHARS, OUTPUT_BUDGET_RENDER_CHARS } from './output-budget.ts'
import { STRUCTGRAPH_INDEX_OUTPUT_SCHEMA, STRUCTGRAPH_INDEX_PARAMETERS, STRUCTGRAPH_PARAMETERS, STRUCTGRAPH_QUERY_OUTPUT_SCHEMA } from './schema.ts'
import type { StructgraphIndexToolArgs, StructgraphIndexValue, StructgraphQueryValue, StructgraphToolArgs, StructgraphValueFor } from './schema.ts'
import { readSlice } from './source.ts'
import type { SourceLimits } from './source.ts'
import { agentIdOf, indexStatusHint, readIndexFailureFile, readIndexStatus, readWatchState, sessionIdOf, workspaceOf } from './status-hint.ts'
import { createStructureHintState, noteStructureIndexJobSettled, noteStructureIndexJobStarted, registerStructureHint } from './structure-hint.ts'
import type { StructureHintState } from './structure-hint.ts'
import { commandRunHint } from './command-log.ts'
import { createUpdateChecker, defaultStateFile, DEFAULT_UPDATE_CHECK_INTERVAL_MS, readOwnVersion } from './version-check.ts'
import type { UpdateChecker } from './version-check.ts'

export {
  STRUCTGRAPH_INDEX_OUTPUT_SCHEMA,
  STRUCTGRAPH_INDEX_PARAMETERS,
  STRUCTGRAPH_OPERATIONS,
  STRUCTGRAPH_OUTPUT_SCHEMA,
  STRUCTGRAPH_PARAMETERS,
  STRUCTGRAPH_QUERY_OUTPUT_SCHEMA,
  type StructgraphIndexToolArgs,
  type StructgraphIndexValue,
  type StructgraphQueryValue,
  type StructgraphToolArgs,
  type StructgraphToolOperation,
  type StructgraphToolValue,
  type StructgraphValueFor,
} from './schema.ts'
export { COMMAND_DEFINITION_ID, COMMAND_DESCRIPTION, COMMAND_INPUT_HINT, COMMAND_NAME, COMMAND_USAGE, registerCommands } from './command.ts'
export type { CommandDefinition, CommandDefinitionId, CommandInvocation, CommandRegistry, CommandResult } from './command.ts'
export { declarationsOnly, groupByFile, mergeByHits, mergeRelations, taskTerms } from './compose.ts'
export { PANEL_ROUTE_PREFIX, registerPanelRoutes } from './panel.ts'
export type {
  PanelConfig,
  PanelErrorResponse,
  PanelMessageKey,
  PanelMessageParams,
  PanelReindexResponse,
  PanelRequest,
  PanelResponse,
  PanelRoute,
  PanelStateResponse,
  PanelWebServer,
} from './panel.ts'
export { toAffected, toHop, toRelation, toSymbol } from './projection.ts'
export { GIT_CHANGED_MAX_BYTES, GIT_CHANGED_TIMEOUT_MS, parseUnifiedDiff, readGitChangedPaths, readGitReview } from './changed-files.ts'
export type { GitReviewChange, GitReviewFile, GitReviewHunk, GitReviewSkip, GitSpawnHandle, GitSpawnPort, GitSpawnSpec } from './changed-files.ts'
export { renderStructgraph } from './render.ts'
export { applyExplainBrief, EXPLAIN_BRIEF_JSON_CHARS, EXPLAIN_BRIEF_RENDER_CHARS } from './explain-brief.ts'
export type { ExplainBriefLimits, ExplainValue } from './explain-brief.ts'
export { applyReviewBrief, REVIEW_BRIEF_JSON_CHARS, REVIEW_BRIEF_RENDER_CHARS, REVIEW_BRIEF_SYMBOLS_PER_FILE } from './review-brief.ts'
export { readSlice } from './source.ts'
export { formatIndexedAt, indexStatusHint, readIndexStatus, readWatchState, sessionIdOf, watchStateHint, workspaceOf } from './status-hint.ts'
export { clearCommandRuns, commandRunHint, COMMAND_LOG_WINDOW_MS, recentCommandRun, recordCommandRun } from './command-log.ts'

/** Cordis plugin name for loader diagnostics. */
export const name = 'tool-structgraph'

/** The npm package this code ships as; the registry is asked about this name's own releases. */
export const PACKAGE_NAME = '@jktantan/dsh-plugin-structgraph'

/** Services required by this plugin. */
export const inject = ['tools', 'structgraph', 'fs', 'systemPrompt']

/** Default tool-call timeout budget (ms) for the query-side `structgraph` tool. */
export const DEFAULT_STRUCTGRAPH_TOOL_TIMEOUT_MS = 30_000

/** Default timeout budget (ms) for the `structgraph_index` tool. Indexing a monorepo is a different order of work than a query. */
export const DEFAULT_STRUCTGRAPH_INDEX_TIMEOUT_MS = 300_000

/**
 * Files a workspace's last index must have covered before `backgroundIndex: 'auto'` hands the next run
 * to a background job. A thousand files is roughly the point where a full parse stops fitting in a
 * single tool call's timeout, which is the only reason the job exists.
 */
export const DEFAULT_BACKGROUND_INDEX_THRESHOLD = 1000

/** Files `explore` and `context` read source from when the model does not ask for more. */
export const DEFAULT_SOURCE_FILES = 3

/** Characters of source `explore` and `context` carry per file when the model does not ask for more. */
export const DEFAULT_SOURCE_CHARS = 4000

/** Declarations `changed` lists per file by default; `include_symbols: 'full'` lifts the cap. */
export const DEFAULT_CHANGED_SYMBOLS = 10

/** Entries each caller, callee and reachable-test list carries in `explain` when no `limit` is given. */
export const DEFAULT_EXPLAIN_LIMIT = 5

/** Paths named per list in a `review` answer; totals and truncation flags always carry the rest. */
export const REVIEW_LIST_CAP = 10

/** Why a `review` answer fell back to the existing changed semantics. */
type ReviewFallbackReason = 'git_unavailable' | 'empty_diff' | 'no_hunks'

/** The stable system-prompt guidance positioning the code graph against search and read. */
export const STRUCTGRAPH_PROMPT_TEXT =
  'Use structgraph for structural questions: where a symbol is declared, what calls it, what it calls, what a change reaches, and how one symbol reaches another. It is more precise than grepping a name, which also matches comments, strings and unrelated identifiers. Use search/read for literal text or when structgraph reports no index.\n\nOperations: explain is a compact one-call symbol briefing (subject signature/docstring, direct production/test callers and callees, indexed reachable tests and risk) with a hard character budget; overview maps directory modules, cross-module edge families, hubs and test clues; search, node, outline and symbol_at locate declarations; callers, callees, impact, changed, tests and trace explore relationships (impact adds routes and production_count/test_count; changed maps workspace changes, git diff or files changed since indexing, to symbols and affected callers); status, files and unresolved report index state and gaps (files lists skipped/excluded/failed paths with reasons; unresolved lists call sites the indexer could not resolve); explore and context return related symbols with budgeted source. overview reads no source; it excludes test declarations by default when test metadata exists, and reports module and hub lists with independent truncation flags. node can include source with include_code; explore and context read the top 3 files at 4000 characters each by default, name test/generated files without expanding them, and name files omitted by the budget; pass include_tests, include_generated, max_source_files or max_source_chars to widen that. changed lists at most 10 symbols per file unless include_symbols is "full" (or false to omit the lists). callers, callees, impact and trace carry call-site source. impact, changed and tests also add a compact graph-only risk summary: production fan-in, indexed-test reach, direct production dependents with no indexed test reaching them, and unresolved likely-internal sites. Absent test metadata is reported as unknown, not zero; no indexed test reaching a symbol or caller is not proof it is untested. review maps zero-context new-side hunks of the uncommitted git diff to intersecting indexed declarations and returns compact direct callers, reachable indexed tests and graph-only risk; when git or hunks are unavailable it says so and falls back to whole-file changed semantics (mode "changed"). Large review answers are reduced by default to a brief within the configured render/JSON character budgets: every changed file keeps its summary and totals, details are trimmed with explicit truncated flags and omission reasons, and the answer says what was left out. Pass full: true to return the complete pre-brief detail, or narrow with path, limit or include_symbols. explain answers are reduced to a brief when they exceed explainBriefRenderChars/explainBriefJsonChars (default 2500/6000): subject, risk and every list total/truncation flag remain, brief_trimmed names shortened lists, and path or limit narrows the lookup. List-heavy queries (search, callers, callees, impact, changed, tests, files, outline, unresolved, explore, context, overview) are also held to outputBudgetRenderChars/outputBudgetJsonChars (default 12000/24000): totals and truncated flags stay, truncated_by/budget_reason/budget_omitted name what was shortened, and omitted lists say how many exist. Pass full: true to skip this trim, raise the config caps, or narrow with limit/path/max_source_files/max_source_chars.\n\nNarrow an ambiguous name with path (trace uses from_path/to_path): ties list candidates and ask for a path instead of guessing. When status reports no index, call structgraph_index once; a large run returns a job id (read with job_output). Re-indexing reuses parses for unchanged files. Before editing, check callers/callees/impact; after editing, run structgraph_index before querying again.\n\nResults reflect the last index; newer declarations are absent. A [graph freshness] line means the graph is stale, being rebuilt, or not live-rebuilt — old line numbers and edges may be wrong; refresh and re-run. An empty or suspiciously incomplete answer can mean a missing edge: check unresolved and fall back to grep/read to confirm instead of concluding code is absent. Never treat a file missing from the graph as proof it does not exist; use files and status for skipped, excluded, failed or partially parsed files.'

/** Plugin configuration: the defaults and caps the seam requires the consumer to own. */
export interface Config {
  /** Results returned when the model names no `limit` (default 20). */
  defaultLimit?: number
  /** Largest `limit` honored, whatever the model asks for (default 200). */
  maxLimit?: number
  /** Hops traversed by `impact` and `trace` when the model names no `depth` (default 2). */
  defaultDepth?: number
  /** Largest `depth` honored (default 6). */
  maxDepth?: number
  /** Distinct paths `trace` returns (default 5). */
  maxPaths?: number
  /**
   * Upper bound on files whose source `explore` and `context` read. A call reads at most 3 files
   * unless `max_source_files` raises that, never past this cap (default 5).
   */
  maxSourceFiles?: number
  /** Lines of source carried per file (default 200). */
  maxSourceLines?: number
  /**
   * Upper bound on characters of source carried per file. `explore` and `context` start at 4000
   * unless `max_source_chars` raises that, never past this cap; callers/callees/impact/changed/tests/trace
   * also share it as the total budget for call-site snippets (default 8000).
   */
  maxSourceChars?: number
  /** Total characters of source one `explore` or `context` answer may carry (default 8000). */
  maxTotalSourceChars?: number
  /** Rendered character target above which a large `review` answer is reduced to a brief (default 12000). */
  reviewBriefRenderChars?: number
  /** JSON character target above which a large `review` answer is reduced to a brief (default 24000). */
  reviewBriefJsonChars?: number
  /** Rendered character target above which an `explain` answer is reduced to a brief (default 2500). */
  explainBriefRenderChars?: number
  /** JSON character target above which an `explain` answer is reduced to a brief (default 6000). */
  explainBriefJsonChars?: number
  /** Rendered-character hard cap for list-heavy query answers; `full: true` skips it (default 12000). */
  outputBudgetRenderChars?: number
  /** JSON-character hard cap for list-heavy query answers; `full: true` skips it (default 24000). */
  outputBudgetJsonChars?: number
  /** Characters of documentation carried per symbol (default 400). */
  maxDocstringChars?: number
  /** Characters of signature carried per symbol (default 200). */
  maxSignatureChars?: number
  /** Search terms extracted from a `context` task description (default 6). */
  maxContextTerms?: number
  /**
   * Chinese task words the built-in table does not cover, mapped to the English identifiers to search
   * for instead. Readings are added after the built-in ones, so a custom entry can only widen what a
   * task matches (default empty).
   */
  contextSynonyms?: Record<string, readonly string[]>
  /** Tool-call timeout budget in ms for the query-side `structgraph` tool (default 30000). */
  timeoutMs?: number
  /** Tool-call timeout budget in ms for the `structgraph_index` tool (default 300000). */
  indexTimeoutMs?: number
  /**
   * Whether an indexing run moves to the host's background-job registry: `'auto'` (default) decides by
   * the workspace's last indexed file count, `true` always uses a job when the host offers one, and
   * `false` always runs synchronously inside the tool call.
   */
  backgroundIndex?: 'auto' | boolean
  /** Files the last index must have covered before `'auto'` uses a job (default 1000). */
  backgroundIndexThreshold?: number
  /**
   * Whether to register the Settings panel's HTTP routes and the `/structgraph` command (default true).
   * Both are optional host surfaces: a composition without a web server or a command registry skips
   * them whatever this says, and turning this off is for deployments that want the model-facing tools
   * only.
   */
  panel?: boolean
  /**
   * Whether to ask the registry for a newer release after this plugin's tools are used, and append one
   * notice to the next step when there is one (default true). The notice is a user-role message, so it
   * reaches the model and the user both; it is emitted once per release and never blocks a tool call.
   * Turn this off in an offline or air-gapped deployment, where the check can only time out.
   */
  updateCheck?: boolean
  /**
   * Milliseconds a completed check stays trusted before the next one may start (default six hours).
   * Shorter intervals mean a notice lands sooner after a release; the request itself is one small
   * registry GET, so the cost of a shorter interval is latency nobody waits on, not tokens.
   */
  updateCheckIntervalMs?: number
  /**
   * Nudge the model toward the graph once a task uses a coding or graph tool (default true). Three
   * stages at most once per task, reset by a new genuine user prompt: explore on the first read/search
   * (a successful structgraph_index also arms this stage, but does not count as a query), edit on the
   * first edit if the graph has not been queried, and refresh after an edit until the graph is both
   * re-indexed and re-queried. Only finally successful calls count; a background index also has to
   * finish its job successfully. The system prompt already says the graph is more precise than text
   * search; these are the moment-of-use reminders. They advise rather than block, and cannot fire on
   * a step without a successful code or graph tool action.
   */
  structureHint?: boolean
}

export const Config: z<Config> = z.object({
  defaultLimit: z.number().default(20),
  maxLimit: z.number().default(200),
  defaultDepth: z.number().default(2),
  maxDepth: z.number().default(6),
  maxPaths: z.number().default(5),
  maxSourceFiles: z.number().default(5),
  maxSourceLines: z.number().default(200),
  maxSourceChars: z.number().default(8000),
  maxTotalSourceChars: z.number().default(8000),
  reviewBriefRenderChars: z.number().default(REVIEW_BRIEF_RENDER_CHARS),
  reviewBriefJsonChars: z.number().default(REVIEW_BRIEF_JSON_CHARS),
  explainBriefRenderChars: z.number().default(EXPLAIN_BRIEF_RENDER_CHARS),
  explainBriefJsonChars: z.number().default(EXPLAIN_BRIEF_JSON_CHARS),
  outputBudgetRenderChars: z.number().default(OUTPUT_BUDGET_RENDER_CHARS),
  outputBudgetJsonChars: z.number().default(OUTPUT_BUDGET_JSON_CHARS),
  maxDocstringChars: z.number().default(400),
  maxSignatureChars: z.number().default(200),
  maxContextTerms: z.number().default(6),
  // `dict` types its *input* as mutable arrays while the `Config` field it backs accepts read-only
  // ones; the two differ in a modifier only, so the runtime shape — and the validation — is unchanged.
  contextSynonyms: z.dict(z.array(z.string())).default({}) as z<Record<string, readonly string[]>>,
  timeoutMs: z.number().max(MAX_TIMER_DELAY_MS).default(DEFAULT_STRUCTGRAPH_TOOL_TIMEOUT_MS),
  indexTimeoutMs: z.number().max(MAX_TIMER_DELAY_MS).default(DEFAULT_STRUCTGRAPH_INDEX_TIMEOUT_MS),
  backgroundIndex: z.union([z.const('auto'), z.boolean()]).default('auto'),
  backgroundIndexThreshold: z.number().default(DEFAULT_BACKGROUND_INDEX_THRESHOLD),
  panel: z.boolean().default(true),
  updateCheck: z.boolean().default(true),
  updateCheckIntervalMs: z.number().default(DEFAULT_UPDATE_CHECK_INTERVAL_MS),
  structureHint: z.boolean().default(true),
})

type ResolvedConfig = Required<Config>

/**
 * The project root a call runs against: the model's explicit `project_path`, else the calling
 * agent's session workspace. There is no process-cwd fallback — a graph query that silently answered
 * about a different checkout than the session is working in would be wrong in a way the model cannot
 * detect.
 * @param args - the validated tool arguments.
 * @param exec - the tool-execution context; only its optional `agent` is read.
 * @returns the absolute project root.
 */
export function projectRoot(args: StructgraphToolArgs, exec: ToolExecution): string {
  return resolvedProjectRoot(args.project_path, exec)
}

/**
 * Shared root-resolution logic behind {@link projectRoot} and the index tool's own argument shape.
 * @param explicit - the model's `project_path`, if given.
 * @param exec - the tool-execution context; only its optional `agent` is read.
 * @returns the absolute project root.
 */
function resolvedProjectRoot(explicit: string | undefined, exec: ToolExecution): string {
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  const sessionCwd = exec.agent?.session.header.cwd
  if (sessionCwd === undefined) {
    throw new StructgraphError(
      'the structgraph tool requires a session workspace or an explicit project_path',
      'STRUCTGRAPH_WORKSPACE_REQUIRED',
    )
  }
  return sessionCwd
}

/** Read a required string argument, rejecting an absent or blank value. */
function required(args: StructgraphToolArgs, field: 'symbol' | 'query' | 'task' | 'from' | 'to' | 'file'): string {
  const value = args[field]
  if (value === undefined || value.trim() === '') {
    throw new StructgraphError(
      `the structgraph "${args.operation}" operation requires a non-empty "${field}"`,
      'STRUCTGRAPH_INVALID_REQUEST',
    )
  }
  return value
}

/** Clamp a model-supplied bound into the configured range. */
function bounded(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(1, Math.trunc(value)))
}

/** Project the store's risk summary into the tool's snake_case value. */
function toRiskView(risk: StructgraphRisk) {
  return {
    test_metadata: risk.testMetadata,
    ...risk.exported === undefined ? {} : { exported: risk.exported },
    direct_production: risk.directProduction,
    transitive_production: risk.transitiveProduction,
    indexed_tests: risk.indexedTests,
    direct_tests: risk.directTests,
    transitive_tests: risk.transitiveTests,
    direct_callers_without_indexed_test: risk.directCallersWithoutIndexedTest,
    direct_callers_checked: risk.directCallersChecked,
    walk_exhausted: risk.walkExhausted,
    unresolved_likely_internal: risk.unresolvedLikelyInternal,
    ...risk.changedSymbols === undefined ? {} : { changed_symbols: risk.changedSymbols },
    ...risk.changedExported === undefined ? {} : { changed_exported: risk.changedExported },
    ...risk.changedProductionSymbols === undefined ? {} : { changed_production_symbols: risk.changedProductionSymbols },
    ...risk.symbolsWithoutIndexedTest === undefined ? {} : { symbols_without_indexed_test: risk.symbolsWithoutIndexedTest },
  }
}

/**
 * Register the `structgraph` tool and its system-prompt guidance.
 * @param ctx - the plugin context (must inject `tools`, `structgraph`, `fs`, `systemPrompt`).
 * @param config - the resolved plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig
  for (const field of [
    'defaultLimit', 'maxLimit', 'defaultDepth', 'maxDepth', 'maxPaths', 'maxSourceFiles',
    'maxSourceLines', 'maxSourceChars', 'maxDocstringChars', 'maxSignatureChars', 'maxContextTerms',
    'maxTotalSourceChars',
    'reviewBriefRenderChars', 'reviewBriefJsonChars',
    'explainBriefRenderChars', 'explainBriefJsonChars',
    'outputBudgetRenderChars', 'outputBudgetJsonChars',
  ] as const) {
    assertPositiveInteger(field, resolved[field])
  }
  assertTimer('timeoutMs', resolved.timeoutMs)
  assertTimer('indexTimeoutMs', resolved.indexTimeoutMs)
  assertPositiveInteger('backgroundIndexThreshold', resolved.backgroundIndexThreshold)

  // Version checking is a convenience, never a dependency: turned off, or with an unreachable
  // registry, the tools above behave exactly as before. It only ever speaks after one of them ran —
  // see `version-check.ts` for why that gate exists and what keeps it from repeating.
  const updateChecker = resolved.updateCheck
    ? createUpdateChecker({
        packageName: PACKAGE_NAME,
        currentVersion: readOwnVersion(),
        stateFile: defaultStateFile(PACKAGE_NAME),
        intervalMs: resolved.updateCheckIntervalMs,
      })
    : undefined

  // Shared between the tools and the observer hooks when the hint is enabled. With the hint off no
  // observer is installed to retire tracked background calls, so the state must not be allocated.
  const structureHintState = resolved.structureHint ? createStructureHintState() : undefined

  // A function, not a string: the host re-evaluates it on every assembly, which is what lets the model
  // learn the workspace's index size and freshness for free instead of spending a `status` round-trip.
  ctx.systemPrompt.section({
    name: 'tool:structgraph',
    order: 111,
    // Three parts, each optional except the guidance itself: the static copy, the workspace's index
    // state, and — when the user just ran `/structgraph` — what they asked and what came back. The
    // command plane never reaches the model's messages, so this is the only place it can surface.
    text: assemblyContext => [
      STRUCTGRAPH_PROMPT_TEXT,
      indexStatusHint(workspaceOf(assemblyContext)),
      commandRunHint(sessionIdOf(assemblyContext)),
    ].filter(part => part !== '').join('\n\n'),
  })

  ctx.tools.register(defineTool({
    name: 'structgraph',
    description:
      'Query a pre-built index of the workspace\'s declarations and relationships: where a symbol is declared, what calls it, what it calls, what a change can affect, and how symbols reach each other. Matches declarations, not comments or strings. Answers reflect the last index.',
    parameters: STRUCTGRAPH_PARAMETERS,
    output: {
      schema: STRUCTGRAPH_QUERY_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderStructgraph(value) }],
    },
    timeoutMs: resolved.timeoutMs,
    async execute(args, exec) {
      updateChecker?.noteToolUse(agentIdOf(exec))
      // Reminder progress is recorded by the final-outcome observer, not when the body returns.
      return run(ctx, resolved, args, exec)
    },
    presentCall: args => ({
      card: 'generic' as const,
      title: callTitle(args),
      kind: 'search' as const,
      rawInput: args,
    }),
  }))

  ctx.tools.register(defineTool({
    name: 'structgraph_index',
    description:
      'Build or refresh the structgraph index for a workspace so structgraph can answer. A large run may return a background job id; read its report with job_output.',
    parameters: STRUCTGRAPH_INDEX_PARAMETERS,
    output: {
      schema: STRUCTGRAPH_INDEX_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderStructgraph(value) }],
    },
    timeoutMs: resolved.indexTimeoutMs,
    async execute(args, exec) {
      updateChecker?.noteToolUse(agentIdOf(exec))
      return runIndex(ctx, resolved, args, exec, structureHintState)
    },
    presentCall: args => ({
      card: 'generic' as const,
      title: args.project_path === undefined ? 'structgraph_index' : `structgraph_index ${args.project_path}`,
      kind: 'search' as const,
      rawInput: args,
    }),
  }))

  // Two optional host surfaces. Each registers through `ctx.inject([...])` inside its own module, so
  // a profile that runs no web server or no command registry simply never runs those callbacks — the
  // tools above stay registered either way.
  registerPanelRoutes(ctx, resolved)
  registerCommands(ctx)

  // The notice rides the host's step-admission waterfall: `agent/pre-step` is the one surface a
  // plugin has between a tool result and the next model request, and it is where the host itself
  // inserts its `[model changed: …]` notice. Registering it here (rather than at module scope) keeps
  // the listener tied to this plugin instance's lifetime.
  if (updateChecker !== undefined) registerUpdateNotice(ctx, updateChecker)

  // The staged reminders ride the same waterfall: `agent/pre-step` resets on a new genuine user prompt
  // (including non-RPC surfaces and attachment-only input) and delivers one due stage before the next
  // model request, while the read-only `tools/result` event
  // reports which code tools and graph tools finally succeeded. A background index also waits for its
  // job to complete; neither a started job nor a body that a later policy blocks counts as progress.
  if (structureHintState !== undefined) registerStructureHint(ctx, structureHintState)
}

/**
 * Structural face of the agent lifecycle this plugin listens to.
 *
 * Declared locally, like `tree-sitter`'s `agent/created` face, rather than by importing the agent
 * package: this module needs two event names and two payload shapes, not the whole agent surface,
 * and a static import of a host symbol is exactly what took this plugin off the host once before.
 */
interface AgentLifecycleContext {
  on(name: 'agent/created', listener: (payload: AgentCreatedPayload) => void): () => boolean
}

/** The agent-created payload: the agent, and the scoped context its own hooks register on. */
interface AgentCreatedPayload {
  readonly agent?: {
    readonly id?: unknown
    /** The agent's scope. Registrations on it live and die with this agent. */
    readonly ctx?: AgentScopedContext
  }
}

/**
 * The per-agent context, whose `agent/pre-step` waterfall runs before every model request.
 *
 * `prepend` puts the listener first in the chain; the host's own `[model changed: …]` notice registers
 * the same way, which is why this shape is copied rather than invented.
 */
interface AgentScopedContext {
  on(
    name: 'agent/pre-step',
    listener: (payload: AgentPreStepPayload, next: () => Promise<AgentPreStepDecision>) => Promise<AgentPreStepDecision>,
    options?: { prepend?: boolean },
  ): () => boolean
}

/** What the host passes into the waterfall; only the agent identity is read here. */
interface AgentPreStepPayload {
  readonly agent?: { readonly id?: unknown }
  readonly signal?: AbortSignal
}

/**
 * The admitted-step decision. `reject` carries no messages and must be passed through untouched;
 * `enter` carries the batch that will be sent, which this plugin appends to.
 */
interface AgentPreStepDecision {
  readonly kind: string
  readonly messages: readonly unknown[]
}

/**
 * Append the "a newer release exists" notice to the next admitted step, once per release.
 *
 * Registered per agent rather than globally: the hook is agent-scoped in the host, its `next` only
 * means something inside that scope, and one registration per conversation is what keeps a notice
 * out of a session that never called the tool.
 * @param ctx - the plugin context.
 * @param checker - the shared checker the tool calls already report into.
 */
export function registerUpdateNotice(ctx: Context, checker: UpdateChecker): void {
  const events = ctx as unknown as AgentLifecycleContext
  // Registered inside this effect so the subscription follows the plugin's own lifetime: unloading
  // the plugin must stop future agents from calling into a checker that no longer exists.
  ctx.effect(() => events.on('agent/created', payload => {
    const agentCtx = payload.agent?.ctx
    if (agentCtx === undefined) return
    const agentId = agentIdOf(payload)
    agentCtx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next()
      // A rejected step sends nothing, so there is no conversation to put a notice into.
      if (decision.kind !== 'enter') return decision
      const notice = checker.takeNotice(agentId)
      if (notice === undefined) return decision
      return { ...decision, messages: [...decision.messages, notice] }
    })
  }))
}

/**
 * The one-line label a pending call shows.
 * @param args - the validated tool arguments.
 * @returns the card title naming the operation and whichever subject the operation takes.
 */
export function callTitle(args: StructgraphToolArgs): string {
  const subject = args.symbol ?? args.query ?? args.task
    ?? (args.from === undefined ? undefined : `${args.from} → ${args.to ?? '?'}`)
    ?? args.pattern ?? args.path
  return subject === undefined ? `structgraph ${args.operation}` : `structgraph ${args.operation} ${subject}`
}

/**
 * Build or refresh the on-disk index for one project. The dedicated tool this backs carries its own,
 * much larger timeout budget than a query — indexing a monorepo is a different order of work.
 *
 * A run large enough to outlive the call moves to the host's background-job registry, where it keeps
 * its own timeout-free lifetime and reports through that job instead of this value. Everything that
 * cannot start a job — no registry in the composition, no owning agent, a workspace still small, a
 * refusal from the registry — falls through to the synchronous run, so the tool's answer never depends
 * on a host feature being present.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin configuration.
 * @param args - the index tool's validated arguments.
 * @param exec - the tool-execution context.
 * @param hintState - reminder bookkeeping that follows a started background job to settlement,
 * or `undefined` when the staged reminder is disabled.
 * @returns the index operation's canonical value: a started job, or the finished run's report.
 */
async function runIndex(
  ctx: Context,
  config: ResolvedConfig,
  args: StructgraphIndexToolArgs,
  exec: ToolExecution,
  hintState: StructureHintState | undefined,
): Promise<StructgraphIndexValue> {
  const root = resolvedProjectRoot(args.project_path, exec)
  const jobId = startBackgroundIndex(ctx, config, root, exec, hintState)
  if (jobId !== undefined) {
    return { operation: 'index', project_path: root, status: 'started', job_id: jobId }
  }
  const endRebuild = beginRebuild(root)
  try {
    const report = await ctx.structgraph.index(root, exec.signal)
    return indexReportValue(root, report)
  } finally {
    endRebuild()
  }
}

/**
 * Hand one indexing run to the host's background-job registry, when the host offers one and the run
 * looks large enough to outlive the call.
 *
 * Every reason not to start a job falls back to the synchronous run rather than failing the call: a
 * composition without a job controller is a normal deployment, not an error, and the tool's contract
 * has always been "index it now".
 * @param ctx - the plugin context.
 * @param config - the resolved plugin configuration.
 * @param root - the project root to index.
 * @param exec - the tool-execution context; its agent owns the job.
 * @param hintState - reminder bookkeeping that follows the job to settlement, or `undefined` when
 * the staged reminder is disabled.
 * @returns the started job's id, or `undefined` when this call must index synchronously.
 */
function startBackgroundIndex(
  ctx: Context,
  config: ResolvedConfig,
  root: string,
  exec: ToolExecution,
  hintState: StructureHintState | undefined,
): string | undefined {
  const owner = exec.agent
  if (owner === undefined) return undefined
  // `ctx.get` rather than an `inject` entry: `jobs` is a host composition choice, and requiring it in
  // `inject` would hide this entire tool family from a profile that runs no background jobs. Reading
  // the service optionally is what lets one build serve both kinds of deployment.
  const jobs = ctx.get('jobs') as BackgroundJobRegistry | undefined
  if (jobs === undefined) return undefined
  // Asked last, so a composition without a registry never pays for the status read below.
  if (!backgroundRunWanted(config, root)) return undefined
  let jobId: string | undefined
  try {
    jobId = jobs.start({
      // The registry keys a job by its owning *session id*, not the agent object: it resolves the live
      // agent from that id and hangs the job's teardown (and therefore its cancellation) off it.
      owner: owner.id,
      kind: 'structgraph-index',
      label: `structgraph index ${root}`,
      run: handle => {
        const hooks = runIndexJob(ctx, root, handle)
        // The registry calls run synchronously while starting, so read the id only when the job
        // settles. A failed or cancelled job is not a refresh; a successful one still waits for the
        // starting tool call itself to be finally accepted by the host.
        if (hintState !== undefined) {
          const trackedState = hintState
          void hooks.done.then(
            outcome => noteStructureIndexJobSettled(trackedState, exec, jobId ?? '', outcome.status === 'completed'),
            () => noteStructureIndexJobSettled(trackedState, exec, jobId ?? '', false),
          )
        }
        return hooks
      },
    })
  } catch {
    // No controller serves this agent, or the owner already holds its maximum number of jobs: both
    // mean "do the work here instead", never "fail the model's call".
    return undefined
  }
  if (hintState !== undefined) noteStructureIndexJobStarted(hintState, exec, jobId)
  return jobId
}

/**
 * Whether this run is large enough — or configured — to belong in a background job.
 *
 * `'auto'` reads the previous run's file count from the status sidecar, which is the only size signal
 * available before a run starts and exactly the case a job exists for: a refresh of the workspace that
 * took minutes last time. A workspace with no summary has never been indexed by this plugin, so there
 * is no evidence it is large; it runs synchronously and writes the summary the next call decides from.
 * @param config - the resolved plugin configuration.
 * @param root - the project root to index.
 * @returns whether the caller should try to start a job.
 */
function backgroundRunWanted(config: ResolvedConfig, root: string): boolean {
  if (config.backgroundIndex === false) return false
  if (config.backgroundIndex === true) return true
  const status = readIndexStatus(root)
  return status !== undefined && status.filesIndexed >= config.backgroundIndexThreshold
}

/**
 * The producer body of one background indexing job.
 *
 * Both outcomes are reported twice on purpose: the appended line is the live log while the job is
 * recent, and the returned outcome carries the terminal status plus the report a later `job_output`
 * delivers even after the ring is trimmed. Neither may throw — a rejected `done` breaks the registry's
 * producer contract, which it can only log, leaving the job to look stuck.
 * @param ctx - the plugin context.
 * @param root - the project root to index.
 * @param handle - the job's producer face.
 * @returns the job's cancellation hook and settlement promise.
 */
function runIndexJob(ctx: Context, root: string, handle: BackgroundJobHandle): BackgroundJobHooks {
  const controller = new AbortController()
  // Called while the registry is still building the job record, so it seeds the registered projection
  // instead of racing an update against a job that does not exist yet.
  handle.updateProgress(`indexing ${root}`)
  const done = (async (): Promise<BackgroundJobOutcome> => {
    const endRebuild = beginRebuild(root)
    try {
      const report = await ctx.structgraph.index(root, controller.signal)
      handle.append(`${indexSummaryLine(root, report)}\n`)
      return { status: 'completed', result: renderStructgraph(indexReportValue(root, report)) }
    } catch (error) {
      const message = failureMessage(error)
      handle.append(`structgraph index failed for ${root}: ${message}\n`)
      return { status: 'failed', detail: message }
    } finally {
      endRebuild()
    }
  })()
  return { cancel: () => controller.abort(), done }
}

/**
 * The last indexing failure, converted to the `status` answer's snake_case shape.
 *
 * The reader lives in `status-hint.ts` because `/structgraph status` owes the same explanation; only
 * the wire shape is this boundary's business.
 * @param root - absolute project root.
 * @returns the record in the tool's shape, or undefined when there is none to report.
 */
function readIndexFailure(root: string): StructgraphValueFor<'status'>['last_failure'] {
  const record = readIndexFailureFile(root)
  return record === undefined
    ? undefined
    : { failed_at: record.failedAt, message: record.message, source: record.source }
}

/**
 * The watcher's recorded state, converted to the `status` answer's snake_case shape.
 *
 * Reported only when watching is off. "Watching is on" is what every caller assumes; "watching
 * stopped" is the fact that used to exist nowhere but `console.error`, and it is the one that changes
 * what a caller should do after an edit. The reader lives in `status-hint.ts` because the prompt line
 * owes the same warning.
 * @param root - absolute project root.
 * @returns the degradation in the tool's shape, or undefined when nothing degraded.
 */
function readWatchStateField(root: string): StructgraphValueFor<'status'>['watch'] {
  const record = readWatchState(root)
  if (record === undefined || record.watching) return undefined
  return record.code === undefined
    ? { degraded: true, at: record.at }
    : { degraded: true, code: record.code, at: record.at }
}

/**
 * The canonical value for a finished indexing run.
 * @param root - the indexed project root, as reported to the model.
 * @param report - the indexer's report.
 * @returns the `index` operation's completed-report value.
 */
function indexReportValue(root: string, report: StructgraphIndexReport): StructgraphValueFor<'index'> {
  return {
    operation: 'index',
    project_path: root,
    files_indexed: report.filesIndexed,
    files_skipped: report.filesSkipped,
    files_minified: report.filesMinified,
    symbol_count: report.nodeCount,
    edge_count: report.edgeCount,
    unresolved_count: report.unresolvedCount,
    unresolved_likely_internal_count: report.unresolvedLikelyInternalCount,
    languages: report.languages.map(entry => ({ language: entry.language, file_count: entry.fileCount })),
    ...report.engine === undefined ? {} : { engine: engineValue(report.engine) },
  }
}

/**
 * One line of the counts a finished run wrote, for a job's live log.
 * @param root - the indexed project root.
 * @param report - the indexer's report.
 * @returns the summary line.
 */
function indexSummaryLine(root: string, report: StructgraphIndexReport): string {
  return `Indexed ${root}: ${report.filesIndexed} files, ${report.nodeCount} symbols, ${report.edgeCount} relationships.`
}

/**
 * The text a failed job reports.
 * @param error - whatever the indexer threw.
 * @returns the error's own message when it has one, else its string form.
 */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The slice of the host's background-job registry this plugin calls, declared structurally.
 *
 * `@deepseek-ai/dsh-jobs` is deliberately not a dependency: the service may be absent, which is what
 * the optional lookup tolerates, and importing its types would tie this package's install to a host
 * package it is written to live without. The shape below is the seam's public contract — a job is
 * registered with one owner, one label, and a producer whose settlement promise the registry watches.
 */
interface BackgroundJobRegistry {
  /**
   * Register a job and return its id immediately.
   * @param spec - the job's owner, label, and producer body.
   * @returns the new job's id.
   */
  start(spec: BackgroundJobSpec): string
}

/** One job registration. */
interface BackgroundJobSpec {
  /** Session id of the agent that owns the job; its disposal cancels the work. */
  owner?: string
  /** Stable kind, used for retention and diagnostics (`structgraph-index`). */
  kind: string
  /** Human-readable label shown in job listings and completion notices. */
  label: string
  /** The producer body, invoked once while the registration is still being built. */
  run(handle: BackgroundJobHandle): BackgroundJobHooks
}

/** What a producer may write while its job runs. */
interface BackgroundJobHandle {
  /**
   * Append one chunk of output to the job's log.
   * @param text - the text to append, verbatim.
   */
  append(text: string): void
  /**
   * Replace the job's live progress line.
   * @param line - the new progress line.
   */
  updateProgress(line: string): void
}

/** What a producer hands back so the registry can stop and await it. */
interface BackgroundJobHooks {
  /**
   * Stop the work.
   * @param reason - why the job was stopped, when the caller has a reason.
   */
  cancel(reason?: string): void
  /** Settles once the producer is done, carrying the job's terminal outcome. */
  done: Promise<BackgroundJobOutcome>
}

/** The terminal report a producer settles with. */
interface BackgroundJobOutcome {
  /** Terminal status the registry records. */
  status: 'completed' | 'failed' | 'killed'
  /** Failure detail, when the job failed. */
  detail?: string
  /** The result a `job_output` read delivers, when the job completed. */
  result?: string
}

/**
 * Answer one tool call.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin configuration.
 * @param args - the validated tool arguments.
 * @param exec - the tool-execution context.
 * @returns the canonical value for the requested operation.
 */
async function run(
  ctx: Context,
  config: ResolvedConfig,
  args: StructgraphToolArgs,
  exec: ToolExecution,
): Promise<StructgraphQueryValue> {
  const root = projectRoot(args, exec)
  const value = await dispatch(ctx, config, args, exec, root)
  // `status` already IS the freshness report; every other answer
  // carries the freshness of the graph that produced it, attached here so each operation cannot
  // forget it and the store's result vocabulary stays about the graph rather than about disk drift.
  if (value.operation === 'status') return value
  const answer = await withFreshness(ctx, root, value, exec.signal)
  if (answer.operation === 'explain') {
    return applyExplainBrief(answer, {
      renderChars: config.explainBriefRenderChars,
      jsonChars: config.explainBriefJsonChars,
    })
  }
  if (answer.operation === 'review') {
    if (args.full === true) return answer
    return applyReviewBrief(answer, {
      renderChars: config.reviewBriefRenderChars,
      jsonChars: config.reviewBriefJsonChars,
    }, {
      symbolsPerFile: args.include_symbols === false
        ? 0
        : args.include_symbols === 'full' ? Number.MAX_SAFE_INTEGER : REVIEW_BRIEF_SYMBOLS_PER_FILE,
    })
  }
  if (args.full === true) return answer
  return applyOutputBudget(answer, {
    renderChars: config.outputBudgetRenderChars,
    jsonChars: config.outputBudgetJsonChars,
  })
}

/**
 * Answer one query operation without attaching freshness.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin configuration.
 * @param args - the validated tool arguments.
 * @param exec - the tool-execution context.
 * @param root - the already-resolved project root.
 * @returns the canonical value for the requested operation.
 */
async function dispatch(
  ctx: Context,
  config: ResolvedConfig,
  args: StructgraphToolArgs,
  exec: ToolExecution,
  root: string,
): Promise<StructgraphQueryValue> {
  const limit = bounded(args.limit, config.defaultLimit, config.maxLimit)
  const depth = bounded(args.depth, config.defaultDepth, config.maxDepth)
  const maxSourceFiles = bounded(args.max_source_files, Math.min(DEFAULT_SOURCE_FILES, config.maxSourceFiles), config.maxSourceFiles)
  const maxSourceChars = bounded(args.max_source_chars, Math.min(DEFAULT_SOURCE_CHARS, config.maxSourceChars), config.maxSourceChars)
  // Only `node`, `outline` and `symbol_at` show a docstring on their own; the other operations
  // return many symbols at once, where the prose repeats what the signature and source already say.
  const defaultDocstrings = args.operation === 'node' || args.operation === 'outline' || args.operation === 'symbol_at'
  const projection: ProjectionLimits = {
    maxDocstringChars: config.maxDocstringChars,
    maxSignatureChars: config.maxSignatureChars,
    includeDocstrings: args.include_docstrings ?? defaultDocstrings,
  }
  const source: SourceLimits = { maxLines: config.maxSourceLines, maxChars: config.maxSourceChars }
  const signal = exec.signal

  switch (args.operation) {
    case 'search': {
      const result = await ctx.structgraph.query({
        operation: 'search',
        projectRoot: root,
        query: required(args, 'query'),
        ...args.path === undefined ? {} : { path: args.path },
        ...args.kind === undefined ? {} : { kind: args.kind },
        ...args.language === undefined ? {} : { language: args.language },
        limit,
      }, signal)
      return {
        operation: 'search',
        project_path: root,
        symbols: result.nodes.map(node => toSymbol(node, projection)),
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'node': {
      const result = await ctx.structgraph.query({
        operation: 'node',
        projectRoot: root,
        symbol: required(args, 'symbol'),
        ...args.path === undefined ? {} : { path: args.path },
        limit,
      }, signal)
      const symbol = result.node === null ? null : toSymbol(result.node, projection)
      const code = args.include_code === true && result.node !== null
        ? (await readSlice(ctx, root, result.node.filePath, result.node.startLine, result.node.endLine, source, signal)).code
        : null
      return {
        operation: 'node',
        project_path: root,
        symbol,
        incoming: result.incoming.map(relation => toRelation(relation, projection)),
        outgoing: result.outgoing.map(relation => toRelation(relation, projection)),
        alternatives: result.alternatives.map(node => toSymbol(node, projection)),
        ambiguous: result.ambiguous ?? false,
        candidates: (result.candidates ?? []).map(node => toSymbol(node, projection)),
        code,
      }
    }
    case 'callers':
    case 'callees': {
      const result = await ctx.structgraph.query({
        operation: args.operation,
        projectRoot: root,
        symbol: required(args, 'symbol'),
        ...args.path === undefined ? {} : { path: args.path },
        limit,
      }, signal)
      // Every call site shares one source budget for the whole answer, so a hub with hundreds of
      // callers cannot turn one query into a full-file dump. Callers point at the caller's file;
      // callees point at the subject's file, where the call expression itself lives.
      const budget: SiteBudget = { remaining: config.maxSourceChars }
      const relations: RelationView[] = []
      for (const relation of result.relations) {
        const file = args.operation === 'callers' ? relation.node.filePath : result.subject?.filePath
        const snippet = await readSite(ctx, root, file, relation.edge.line, budget, signal)
        relations.push(toRelation(relation, projection, snippet))
      }
      return {
        operation: args.operation,
        project_path: root,
        symbol: result.subject === null ? null : toSymbol(result.subject, projection),
        relations,
        ambiguous: result.ambiguous ?? false,
        candidates: (result.candidates ?? []).map(node => toSymbol(node, projection)),
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'impact': {
      const result = await ctx.structgraph.query({
        operation: 'impact',
        projectRoot: root,
        symbol: required(args, 'symbol'),
        ...args.path === undefined ? {} : { path: args.path },
        depth,
        limit,
      }, signal)
      const budget: SiteBudget = { remaining: config.maxSourceChars }
      const affected: AffectedView[] = []
      for (const entry of result.entries) {
        const snippet = await readSite(ctx, root, entry.site?.file, entry.site?.line, budget, signal)
        affected.push(toAffected(entry, projection, snippet))
      }
      const productionCount = result.productionCount ?? affected.filter(entry => entry.is_test !== true).length
      const testCount = result.testCount ?? affected.filter(entry => entry.is_test === true).length
      return {
        operation: 'impact',
        project_path: root,
        symbol: result.subject === null ? null : toSymbol(result.subject, projection),
        affected,
        ambiguous: result.ambiguous ?? false,
        candidates: (result.candidates ?? []).map(node => toSymbol(node, projection)),
        production_count: productionCount,
        test_count: testCount,
        ...result.risk === undefined ? {} : { risk: toRiskView(result.risk) },
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'changed': {
      const gitFiles = await readGitChangedPaths(ctx.get('subprocess'), root, signal)
      const result = await ctx.structgraph.query({
        operation: 'changed',
        projectRoot: root,
        ...gitFiles === undefined ? {} : { files: gitFiles, source: 'git' as const },
        ...args.path === undefined ? {} : { path: args.path },
        depth,
        limit,
      }, signal)
      const budget: SiteBudget = { remaining: config.maxSourceChars }
      const affected: AffectedView[] = []
      for (const entry of result.entries) {
        const snippet = await readSite(ctx, root, entry.site?.file, entry.site?.line, budget, signal)
        affected.push(toAffected(entry, projection, snippet))
      }
      const files = result.files.map(file => {
        const symbolsTotal = file.symbols.length
        const symbols = args.include_symbols === false
          ? []
          : file.symbols.slice(0, args.include_symbols === 'full' ? symbolsTotal : DEFAULT_CHANGED_SYMBOLS)
        return {
          path: file.path,
          indexed: file.indexed,
          ...file.isTest === true ? { is_test: true as const } : {},
          symbols: symbols.map(node => toSymbol(node, projection)),
          symbols_total: symbolsTotal,
          symbols_truncated: symbols.length < symbolsTotal,
        }
      })
      return {
        operation: 'changed',
        project_path: root,
        source: result.source,
        files,
        affected,
        ambiguous: result.ambiguous ?? false,
        production_count: result.productionCount ?? affected.filter(entry => entry.is_test !== true).length,
        test_count: result.testCount ?? affected.filter(entry => entry.is_test === true).length,
        ...result.risk === undefined ? {} : { risk: toRiskView(result.risk) },
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'tests': {
      const result = await ctx.structgraph.query({
        operation: 'tests',
        projectRoot: root,
        symbol: required(args, 'symbol'),
        ...args.path === undefined ? {} : { path: args.path },
        depth,
        limit,
      }, signal)
      const budget: SiteBudget = { remaining: config.maxSourceChars }
      const tests: AffectedView[] = []
      for (const entry of result.tests) {
        const snippet = await readSite(ctx, root, entry.site?.file, entry.site?.line, budget, signal)
        tests.push(toAffected(entry, projection, snippet))
      }
      return {
        operation: 'tests',
        project_path: root,
        symbol: result.subject === null ? null : toSymbol(result.subject, projection),
        tests,
        ambiguous: result.ambiguous ?? false,
        candidates: (result.candidates ?? []).map(node => toSymbol(node, projection)),
        ...result.risk === undefined ? {} : { risk: toRiskView(result.risk) },
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'explain': {
      const explainLimit = bounded(args.limit, DEFAULT_EXPLAIN_LIMIT, config.maxLimit)
      const result = await ctx.structgraph.query({
        operation: 'explain',
        projectRoot: root,
        symbol: required(args, 'symbol'),
        ...args.path === undefined ? {} : { path: args.path },
        depth,
        limit: explainLimit,
      }, signal)
      // The subject is the one symbol whose docstring explains the briefing; its neighbours keep
      // the compact projection unless the caller explicitly opts into docstrings everywhere.
      const subjectProjection: ProjectionLimits = { ...projection, includeDocstrings: args.include_docstrings ?? true }
      const detailProjection: ProjectionLimits = { ...projection, includeDocstrings: args.include_docstrings === true }
      const testCallers = result.testCallers === null ? null : result.testCallers.map(relation => toRelation(relation, detailProjection))
      const testCallees = result.testCallees === null ? null : result.testCallees.map(relation => toRelation(relation, detailProjection))
      const tests = result.tests === null ? null : result.tests.map(entry => toAffected(entry, detailProjection))
      return {
        operation: 'explain',
        project_path: root,
        symbol: result.subject === null ? null : toSymbol(result.subject, subjectProjection),
        ambiguous: result.ambiguous,
        candidates: result.candidates.map(node => toSymbol(node, subjectProjection)),
        candidates_total: result.candidates.length,
        candidates_truncated: false,
        test_metadata: result.testMetadata,
        callers: result.callers.map(relation => toRelation(relation, detailProjection)),
        callers_total: result.callersTotal,
        callers_truncated: result.callers.length < result.callersTotal,
        test_callers: testCallers,
        test_callers_total: result.testCallers === null ? null : result.testCallersTotal!,
        test_callers_truncated: testCallers === null ? null : testCallers.length < result.testCallersTotal!,
        callees: result.callees.map(relation => toRelation(relation, detailProjection)),
        callees_total: result.calleesTotal,
        callees_truncated: result.callees.length < result.calleesTotal,
        test_callees: testCallees,
        test_callees_total: result.testCallees === null ? null : result.testCalleesTotal!,
        test_callees_truncated: testCallees === null ? null : testCallees.length < result.testCalleesTotal!,
        tests,
        tests_total: result.testsTotal,
        tests_truncated: tests === null ? null : result.testsTruncated!,
        ...result.risk === undefined ? {} : { risk: toRiskView(result.risk) },
      }
    }
    case 'trace': {
      const fromPath = args.from_path ?? args.path
      const toPath = args.to_path ?? args.path
      const result = await ctx.structgraph.query({
        operation: 'trace',
        projectRoot: root,
        from: required(args, 'from'),
        to: required(args, 'to'),
        ...fromPath === undefined ? {} : { fromPath },
        ...toPath === undefined ? {} : { toPath },
        maxDepth: depth,
        maxPaths: config.maxPaths,
      }, signal)
      const budget: SiteBudget = { remaining: config.maxSourceChars }
      const paths: HopView[][] = []
      for (const path of result.paths) {
        const hops: HopView[] = []
        for (const [index, hop] of path.entries()) {
          // A hop after the first is reached by the previous hop's call expression, so its site
          // lives in the previous declaration's file.
          const file = index === 0 ? undefined : path[index - 1]!.node.filePath
          const snippet = await readSite(ctx, root, file, hop.edge?.line, budget, signal)
          hops.push(toHop(hop, projection, snippet))
        }
        paths.push(hops)
      }
      return {
        operation: 'trace',
        project_path: root,
        from: result.from === null ? null : toSymbol(result.from, projection),
        to: result.to === null ? null : toSymbol(result.to, projection),
        paths,
        ambiguous: result.ambiguous ?? false,
        from_candidates: (result.fromCandidates ?? []).map(node => toSymbol(node, projection)),
        to_candidates: (result.toCandidates ?? []).map(node => toSymbol(node, projection)),
      }
    }
    case 'files': {
      const result = await ctx.structgraph.query({
        operation: 'files',
        projectRoot: root,
        ...args.path === undefined ? {} : { path: args.path },
        ...args.pattern === undefined ? {} : { pattern: args.pattern },
        limit,
      }, signal)
      return {
        operation: 'files',
        project_path: root,
        files: result.files.map(file => ({
          path: file.path,
          language: file.language,
          size: file.size,
          symbol_count: file.nodeCount,
          ...file.isTest === true ? { is_test: true as const } : {},
        })),
        ...result.issues === undefined ? {} : {
          issues: result.issues.map(issue => ({
            path: issue.path,
            reason: issue.reason,
            detail: issue.detail,
            indexed: issue.indexed,
          })),
          issue_total: result.issueTotal ?? result.issues.length,
          issues_truncated: result.issuesTruncated ?? false,
        },
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'status': {
      const available = await ctx.structgraph.available(root, signal)
      // Read before branching, so the answer explains itself in both states: no index at all, and an
      // index whose newest refresh failed. The watcher's state is read here for the same reason — a
      // graph can be present and still never refresh, and that is exactly the case a caller cannot
      // otherwise tell apart from a healthy workspace.
      const failure = readIndexFailure(root)
      const lastFailure = failure === undefined ? {} : { last_failure: failure }
      const watch = readWatchStateField(root)
      const watchState = watch === undefined ? {} : { watch }
      if (!available) {
        return { operation: 'status', project_path: root, indexed: false, ...lastFailure, ...watchState }
      }
      const result = await ctx.structgraph.query({ operation: 'status', projectRoot: root }, signal)
      const engine = readIndexStatus(root)?.engine
      return {
        operation: 'status',
        project_path: root,
        indexed: true,
        file_count: result.fileCount,
        symbol_count: result.nodeCount,
        edge_count: result.edgeCount,
        format_version: result.formatVersion,
        indexed_at: result.indexedAt,
        languages: result.languages.map(entry => ({
          language: entry.language,
          file_count: entry.fileCount,
        })),
        stale_file_count: result.staleFileCount,
        stale_file_count_truncated: result.staleFileCountTruncated,
        ...lastFailure,
        ...watchState,
        ...engine === undefined ? {} : { engine: engineValue(engine) },
        ...result.fileIssueCount === undefined ? {} : {
          file_issue_count: result.fileIssueCount,
          ...result.fileIssueCounts === undefined ? {} : { file_issue_counts: result.fileIssueCounts },
        },
      }
    }
    case 'outline': {
      const result = await ctx.structgraph.query({
        operation: 'outline',
        projectRoot: root,
        file: required(args, 'file'),
        limit,
      }, signal)
      return {
        operation: 'outline',
        project_path: root,
        file: result.file,
        symbols: result.nodes.map(node => toSymbol(node, projection)),
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'symbol_at': {
      const line = args.line
      if (line === undefined || !Number.isInteger(line) || line < 1) {
        throw new StructgraphError(
          'the structgraph "symbol_at" operation requires a positive integer "line"',
          'STRUCTGRAPH_INVALID_REQUEST',
        )
      }
      const column = args.column
      if (column !== undefined && (!Number.isInteger(column) || column < 0)) {
        throw new StructgraphError(
          'the structgraph "symbol_at" operation requires a non-negative integer "column"',
          'STRUCTGRAPH_INVALID_REQUEST',
        )
      }
      const file = required(args, 'file')
      const result = await ctx.structgraph.query({
        operation: 'symbol_at',
        projectRoot: root,
        file,
        line,
        ...column === undefined ? {} : { column },
      }, signal)
      return {
        operation: 'symbol_at',
        project_path: root,
        file,
        line,
        symbol: result.symbol === null ? null : toSymbol(result.symbol, projection),
        ambiguous: result.ambiguous ?? false,
        candidates: (result.candidates ?? []).map(node => toSymbol(node, projection)),
      }
    }
    case 'unresolved': {
      const result = await ctx.structgraph.query({
        operation: 'unresolved',
        projectRoot: root,
        ...args.path === undefined ? {} : { path: args.path },
        limit,
      }, signal)
      return {
        operation: 'unresolved',
        project_path: root,
        sites: result.sites.map(site => ({
          file: site.file,
          ...site.line === undefined ? {} : { line: site.line },
          ...site.column === undefined ? {} : { column: site.column },
          name: site.name,
          source: site.source,
          likely_external: site.likelyExternal,
        })),
        likely_internal_total: result.likelyInternalTotal,
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'overview': {
      const result = await ctx.structgraph.query({
        operation: 'overview',
        projectRoot: root,
        ...args.include_tests === true ? { includeTests: true } : {},
        limit,
      }, signal)
      return {
        operation: 'overview',
        project_path: root,
        test_metadata: result.testMetadata,
        scope: result.scope,
        graph_files: result.graphFiles,
        graph_nodes: result.graphNodes,
        graph_edges: result.graphEdges,
        files: result.files,
        symbols: result.symbols,
        exported: result.exported,
        modules: result.modules.map(entry => ({
          module: entry.module,
          files: entry.files,
          symbols: entry.symbols,
          exported: entry.exported,
          out_calls: entry.outCalls,
          out_imports: entry.outImports,
          out_references: entry.outReferences,
          out_type_of: entry.outTypeOf,
          out_other: entry.outOther,
          in_calls: entry.inCalls,
          in_imports: entry.inImports,
          in_references: entry.inReferences,
          in_type_of: entry.inTypeOf,
          in_other: entry.inOther,
        })),
        module_total: result.moduleTotal,
        modules_truncated: result.modulesTruncated,
        hubs: result.hubs.map(hub => ({
          name: hub.name,
          qualified_name: hub.qualifiedName,
          kind: hub.kind,
          path: hub.filePath,
          line: hub.startLine,
          exported: hub.exported,
          ...hub.isTest === true ? { is_test: true as const } : {},
          incoming: hub.incoming,
          incoming_calls: hub.incomingCalls,
          outgoing: hub.outgoing,
        })),
        hub_total: result.hubTotal,
        hubs_truncated: result.hubsTruncated,
        limit: result.limit,
        unresolved_total: result.unresolvedTotal,
        unresolved_likely_internal: result.unresolvedLikelyInternal,
        tests: result.tests === null ? null : {
          files: result.tests.files,
          symbols: result.tests.symbols,
          production_targets: result.tests.productionTargets,
          edges: result.tests.edges,
        },
      }
    }
    case 'mapping': {
      const result = await ctx.structgraph.query({
        operation: 'mapping',
        projectRoot: root,
        ...args.symbol === undefined ? {} : { symbol: args.symbol },
        ...args.database === undefined ? {} : { database: args.database },
        limit,
      }, signal)
      return {
        operation: 'mapping',
        project_path: root,
        ...result.symbol === undefined ? {} : { symbol: result.symbol },
        ...result.database === undefined ? {} : { database: result.database },
        tables: result.tables.map(table => ({
          ...table.database === undefined ? {} : { database: table.database },
          table: table.table,
          entities: table.entities.map(entity => ({
            name: entity.entityName,
            qualified_name: entity.qualifiedName,
            path: entity.filePath,
            line: entity.line,
            source: entity.source,
          })),
          columns: table.columns.map(column => ({
            column: column.column,
            has_ddl: column.hasDdl,
            fields: column.fields.map(field => ({
              name: field.fieldName,
              qualified_name: field.qualifiedName,
              path: field.filePath,
              line: field.line,
              source: field.source,
            })),
          })),
        })),
        total_tables: result.totalTables,
        truncated: result.truncated,
        issues: result.issues.map(issue => ({
          kind: issue.kind,
          ...issue.database === undefined ? {} : { database: issue.database },
          ...issue.dialect === undefined ? {} : { dialect: issue.dialect },
          ...issue.table === undefined ? {} : { table: issue.table },
          ...issue.column === undefined ? {} : { column: issue.column },
          ...issue.filePath === undefined ? {} : { path: issue.filePath },
          ...issue.line === undefined ? {} : { line: issue.line },
          ...issue.symbol === undefined ? {} : { symbol: issue.symbol },
          detail: issue.detail,
        })),
        gaps: result.gaps.map(gap => ({
          kind: gap.kind,
          ...gap.database === undefined ? {} : { database: gap.database },
          ...gap.dialect === undefined ? {} : { dialect: gap.dialect },
          ...gap.filePath === undefined ? {} : { path: gap.filePath },
          ...gap.line === undefined ? {} : { line: gap.line },
          ...gap.symbol === undefined ? {} : { symbol: gap.symbol },
          detail: gap.detail,
        })),
      }
    }
    case 'review': {
      const diff = await readGitReview(ctx.get('subprocess'), root, signal)
      if (diff === undefined) {
        return reviewFallback(ctx, config, args, root, projection, depth, limit, signal, 'git_unavailable', undefined)
      }
      const scopedHunks = diff.hunks.filter(hunk => inReviewPath(hunk.path, args.path))
      const scopedSkipped = diff.skipped.filter(skip => inReviewPath(skip.path, args.path))
      const scopedUntracked = diff.untracked.filter(path => inReviewPath(path, args.path))
      if (diff.hunks.length === 0) {
        const reason: ReviewFallbackReason = diff.skipped.length === 0 && diff.untracked.length === 0 ? 'empty_diff' : 'no_hunks'
        const paths = [...new Set([...scopedSkipped.map(skip => skip.path), ...scopedUntracked])]
        return reviewFallback(ctx, config, args, root, projection, depth, limit, signal, reason, {
          paths: reason === 'empty_diff' ? [] : paths,
          skipped: scopedSkipped,
          untracked: scopedUntracked,
        })
      }
      const keptHunks = scopedHunks.slice(0, limit)
      const budget: SiteBudget = { remaining: config.maxTotalSourceChars }
      const hunks: Array<{
        path: string
        old_start: number
        old_lines: number
        new_start: number
        new_lines: number
        code?: string
        code_start_line?: number
        code_truncated?: true
        source_omitted?: 'deletion_only' | 'budget' | 'unreadable'
      }> = []
      for (const hunk of keptHunks) {
        const base = {
          path: hunk.path,
          old_start: hunk.oldStart,
          old_lines: hunk.oldLines,
          new_start: hunk.newStart,
          new_lines: hunk.newLines,
        }
        if (hunk.newLines === 0) {
          hunks.push({ ...base, source_omitted: 'deletion_only' })
          continue
        }
        if (budget.remaining <= 0) {
          hunks.push({ ...base, source_omitted: 'budget' })
          continue
        }
        const slice = await readSlice(ctx, root, hunk.path, hunk.newStart, hunk.newStart + hunk.newLines - 1, {
          maxLines: source.maxLines,
          maxChars: Math.min(source.maxChars, budget.remaining),
        }, signal)
        if (slice.code === null) {
          hunks.push({ ...base, source_omitted: 'unreadable' })
          continue
        }
        budget.remaining -= slice.code.length
        hunks.push({
          ...base,
          code: slice.code,
          // readSlice sets startLine whenever code is non-null, which the branch above guarantees.
          code_start_line: slice.startLine!,
          ...slice.truncated ? { code_truncated: true as const } : {},
        })
      }
      const requestFiles = diff.files
        .filter(file => inReviewPath(file.path, args.path))
        .map(file => ({ path: file.path, spans: file.spans.map(span => ({ start: span.start, end: span.end })) }))
      const result = await ctx.structgraph.query({
        operation: 'review',
        projectRoot: root,
        files: requestFiles,
        ...args.path === undefined ? {} : { path: args.path },
        depth,
        limit,
      }, signal)
      const files = result.files.map(file => {
        const symbolsTotal = file.symbols.length
        const symbols = args.include_symbols === false
          ? []
          : file.symbols.slice(0, args.include_symbols === 'full' ? symbolsTotal : DEFAULT_CHANGED_SYMBOLS)
        return {
          path: file.path,
          indexed: file.indexed,
          ...file.isTest === true ? { is_test: true as const } : {},
          symbols: symbols.map(node => toSymbol(node, projection)),
          symbols_total: symbolsTotal,
          symbols_truncated: symbols.length < symbolsTotal,
          spans: file.spans.map(span => ({ start: span.start, end: span.end })),
        }
      })
      const affected: AffectedView[] = []
      for (const entry of result.entries) {
        const snippet = await readSite(ctx, root, entry.site?.file, entry.site?.line, budget, signal)
        affected.push(toAffected(entry, projection, snippet))
      }
      const tests: AffectedView[] = []
      for (const entry of result.tests) {
        const snippet = await readSite(ctx, root, entry.site?.file, entry.site?.line, budget, signal)
        tests.push(toAffected(entry, projection, snippet))
      }
      const skipped = scopedSkipped.slice(0, REVIEW_LIST_CAP)
      const untracked = scopedUntracked.slice(0, REVIEW_LIST_CAP)
      return {
        operation: 'review',
        project_path: root,
        mode: 'hunks' as const,
        source: 'git',
        files,
        hunks,
        hunks_total: scopedHunks.length,
        hunks_truncated: scopedHunks.length > keptHunks.length,
        affected,
        tests,
        tests_total: result.testsTotal,
        tests_truncated: result.testsTruncated,
        skipped,
        skipped_total: scopedSkipped.length,
        skipped_truncated: scopedSkipped.length > skipped.length,
        untracked,
        untracked_total: scopedUntracked.length,
        untracked_truncated: scopedUntracked.length > untracked.length,
        symbols_total: files.reduce((sum, file) => sum + file.symbols_total, 0),
        symbols_truncated: files.some(file => file.symbols_truncated),
        production_count: result.productionCount,
        test_count: result.testCount,
        risk: toRiskView(result.risk),
        total: result.total,
        truncated: result.truncated,
      }
    }
    case 'explore': {
      const result = await ctx.structgraph.query({
        operation: 'search',
        projectRoot: root,
        query: required(args, 'query'),
        ...args.path === undefined ? {} : { path: args.path },
        limit,
      }, signal)
      const declarations = declarationsOnly(result.nodes)
      const filesTotal = countFiles(declarations)
      const groups = groupByFile(declarations, maxSourceFiles)
      const budget: SourceBudget = { remaining: config.maxTotalSourceChars }
      const options: SourceReadOptions = {
        includeTests: args.include_tests === true,
        includeGenerated: args.include_generated === true,
        budget,
      }
      const files: ExploredFileView[] = []
      for (const group of groups) {
        files.push(await explored(ctx, root, group, projection, { ...source, maxChars: maxSourceChars }, options, signal))
      }
      return {
        operation: 'explore',
        project_path: root,
        files,
        files_total: filesTotal,
        files_truncated: groups.length < filesTotal,
        total: result.total,
        truncated: result.truncated || groups.length < filesTotal,
      }
    }
    case 'context': {
      const task = required(args, 'task')
      const terms = taskTerms(task, config.maxContextTerms, config.contextSynonyms)
      const searched = await Promise.all(terms.map(term => ctx.structgraph.query({
        operation: 'search',
        projectRoot: root,
        query: term,
        ...args.path === undefined ? {} : { path: args.path },
        limit,
      }, signal)))
      const merged = mergeByHits(searched.map(result => declarationsOnly(result.nodes)), Number.MAX_SAFE_INTEGER)
      const ranked = merged.slice(0, limit).map(scored => scored.node)
      const related = await relatedTo(ctx, root, ranked, config, maxSourceFiles, signal)
      const filesTotal = countFiles(ranked)
      const groups = groupByFile(ranked, maxSourceFiles)
      const budget: SourceBudget = { remaining: config.maxTotalSourceChars }
      const options: SourceReadOptions = {
        includeTests: args.include_tests === true,
        includeGenerated: args.include_generated === true,
        budget,
      }
      const files: ExploredFileView[] = []
      for (const group of groups) {
        files.push(await explored(ctx, root, group, projection, { ...source, maxChars: maxSourceChars }, options, signal))
      }
      return {
        operation: 'context',
        project_path: root,
        task,
        entry_points: ranked.map(node => toSymbol(node, projection)),
        related: related.map(relation => toRelation(relation, projection)),
        files,
        files_total: filesTotal,
        files_truncated: groups.length < filesTotal,
        total: merged.length,
        // Any term that had more matches than its page, or a merge that hit the entry-point limit,
        // means the list a caller sees may be shorter than the task's real neighbourhood.
        truncated: searched.some(result => result.truncated) || merged.length > limit || groups.length < filesTotal,
      }
    }
    /* v8 ignore next -- exhaustive over the parameter schema's closed operation enum; unreachable. */
    default:
      return assertNever(args.operation, 'tool-structgraph operation')
  }
}

/** How much call-site source one query answer may carry, in characters, shared by all its sites. */
interface SiteBudget {
  remaining: number
}

/** Characters of file source one `explore` or `context` answer may still add. */
interface SourceBudget {
  remaining: number
}

/** Which source `explore` and `context` may read, and the shared budget they spend. */
interface SourceReadOptions {
  includeTests: boolean
  includeGenerated: boolean
  budget: SourceBudget
}

/** The source-and-symbols view of one file, including why its source was left out. */
interface ExploredFileView {
  path: string
  symbols: SymbolView[]
  code: string | null
  code_start_line?: number
  truncated: boolean
  source_omitted?: 'test' | 'generated' | 'budget'
}

/**
 * Read the source line at one call site, if the answer still has budget for it.
 *
 * The path is still reported when the line cannot be read or the budget is spent, because the
 * location itself is actionable; only the code is dropped. Nothing here fails a query: an unreadable
 * file just means this answer carries a site without context.
 * @param ctx - the plugin context.
 * @param root - the project root.
 * @param filePath - the file the call site sits in.
 * @param line - the one-based call-site line, when the index recorded one.
 * @param budget - the mutable character budget shared across this answer's sites.
 * @param signal - aborts the reads.
 * @returns the site snippet, or undefined when the edge carried no location.
 */
async function readSite(
  ctx: Context,
  root: string,
  filePath: string | undefined,
  line: number | undefined,
  budget: SiteBudget,
  signal?: AbortSignal,
): Promise<SiteSnippet | undefined> {
  if (line === undefined || filePath === undefined) return undefined
  if (budget.remaining <= 0) return { site_path: filePath }
  const slice = await readSlice(ctx, root, filePath, line, line, { maxLines: 1, maxChars: budget.remaining }, signal)
  if (slice.code === null) return { site_path: filePath }
  budget.remaining -= slice.code.length
  return {
    site_path: filePath,
    site_code: slice.code,
    ...slice.truncated ? { site_code_truncated: true } : {},
  }
}

/** Indexing runs currently replacing the graph under each project root, keyed by run token. */
const rebuildsInFlight = new Map<string, Set<symbol>>()

/**
 * Mark one indexing run for a root as in flight. The returned end is idempotent, so a finally block
 * and a catch path can both call it without double-decrementing.
 * @param root - the project root being indexed.
 * @returns the function that clears this run's mark.
 */
function beginRebuild(root: string): () => void {
  const token = Symbol('rebuild')
  const running = rebuildsInFlight.get(root) ?? new Set<symbol>()
  running.add(token)
  rebuildsInFlight.set(root, running)
  return () => {
    running.delete(token)
    if (running.size === 0) rebuildsInFlight.delete(root)
  }
}

/**
 * Attach the freshness of the graph that produced a query answer.
 *
 * The store's `status` operation is the only source of disk drift, so it is asked once more, after
 * the answer exists. That read is best-effort: an unavailable store or a failing status must never
 * turn a result the model already has into an error. A rebuild in flight is process-local knowledge
 * the store cannot report, so it is tracked here and stays visible even when the status read fails.
 * @param ctx - the plugin context.
 * @param root - the project root the query ran against.
 * @param value - the query's canonical value.
 * @param signal - aborts the status read.
 * @returns the value with its optional `freshness` attached.
 */
async function withFreshness(
  ctx: Context,
  root: string,
  value: StructgraphQueryValue,
  signal?: AbortSignal,
): Promise<StructgraphQueryValue> {
  let state: { indexedAt: number | null; staleFileCount: number; staleFileCountTruncated: boolean } | undefined
  try {
    if (await ctx.structgraph.available(root, signal)) {
      const result = await ctx.structgraph.query({ operation: 'status', projectRoot: root }, signal)
      state = {
        indexedAt: result.indexedAt,
        staleFileCount: result.staleFileCount,
        staleFileCountTruncated: result.staleFileCountTruncated,
      }
    }
  } catch {
    state = undefined
  }
  const rebuilding = (rebuildsInFlight.get(root)?.size ?? 0) > 0
  if (state === undefined && !rebuilding) return value
  const watch = readWatchState(root)
  const liveRebuild = watch === undefined || watch.watching
  // A healthy graph is the common case and its freshness says nothing the answer does not already
  // assume. Warnings still travel with the value whenever a rebuild is pending, files drifted, or
  // watching stopped; only the all-clear envelope is dropped.
  if (state !== undefined && state.staleFileCount === 0 && !state.staleFileCountTruncated && !rebuilding && liveRebuild) {
    return value
  }
  const freshness = {
    indexed_at: state?.indexedAt ?? null,
    stale_files: state?.staleFileCount ?? 0,
    stale_files_truncated: state?.staleFileCountTruncated ?? false,
    rebuilding,
    live_rebuild: liveRebuild,
  }
  return { ...value, freshness } as StructgraphQueryValue
}

/** How many distinct files a ranked result set spans. */
function countFiles(nodes: readonly StructgraphNode[]): number {
  return new Set(nodes.map(node => node.filePath)).size
}

/** Whether a project-relative path is inside the review's optional path scope. */
function inReviewPath(path: string, scope: string | undefined): boolean {
  if (scope === undefined) return true
  const normalized = scope.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return normalized === '' || path === normalized || path.startsWith(`${normalized}/`)
}

/** Diff facts the fallback needs when no hunk can be used. */
interface ReviewFallbackKnown {
  readonly paths: readonly string[]
  readonly skipped: readonly GitReviewSkip[]
  readonly untracked: readonly string[]
}

/**
 * Fall back to the existing changed semantics when git or the hunk parser cannot supply a precise
 * diff. The answer says `mode: changed` and names the reason, so a caller never mistakes it for a
 * hunk-matched review. Known skipped/untracked lists are preserved and capped with totals; when git
 * itself is unavailable those lists are unknown (null), not empty.
 */
async function reviewFallback(
  ctx: Context,
  config: ResolvedConfig,
  args: StructgraphToolArgs,
  root: string,
  projection: ProjectionLimits,
  depth: number,
  limit: number,
  signal: AbortSignal | undefined,
  reason: ReviewFallbackReason,
  known: ReviewFallbackKnown | undefined,
): Promise<StructgraphQueryValue> {
  const gitFiles = known === undefined
    ? await readGitChangedPaths(ctx.get('subprocess'), root, signal)
    : known.paths
  const result = await ctx.structgraph.query({
    operation: 'changed',
    projectRoot: root,
    ...gitFiles === undefined ? {} : { files: gitFiles, source: 'git' as const },
    ...args.path === undefined ? {} : { path: args.path },
    depth,
    limit,
  }, signal)
  const budget: SiteBudget = { remaining: config.maxSourceChars }
  const affected: AffectedView[] = []
  for (const entry of result.entries) {
    const snippet = await readSite(ctx, root, entry.site?.file, entry.site?.line, budget, signal)
    affected.push(toAffected(entry, projection, snippet))
  }
  const files = result.files.filter(file => inReviewPath(file.path, args.path)).map(file => {
    const symbolsTotal = file.symbols.length
    const symbols = args.include_symbols === false
      ? []
      : file.symbols.slice(0, args.include_symbols === 'full' ? symbolsTotal : DEFAULT_CHANGED_SYMBOLS)
    return {
      path: file.path,
      indexed: file.indexed,
      ...file.isTest === true ? { is_test: true as const } : {},
      symbols: symbols.map(node => toSymbol(node, projection)),
      symbols_total: symbolsTotal,
      symbols_truncated: symbols.length < symbolsTotal,
      spans: [] as { start: number; end: number }[],
    }
  })
  const skippedAll = known?.skipped ?? []
  const untrackedAll = known?.untracked ?? []
  const skipped = skippedAll.slice(0, REVIEW_LIST_CAP)
  const untracked = untrackedAll.slice(0, REVIEW_LIST_CAP)
  const symbolsTotal = files.reduce((sum, file) => sum + file.symbols_total, 0)
  return {
    operation: 'review',
    project_path: root,
    mode: 'changed' as const,
    fallback_reason: reason,
    source: result.source,
    files,
    hunks: [],
    hunks_total: 0,
    hunks_truncated: false,
    affected,
    tests: null,
    tests_total: null,
    tests_truncated: null,
    skipped,
    skipped_total: known === undefined ? null : skippedAll.length,
    skipped_truncated: skippedAll.length > skipped.length,
    untracked,
    untracked_total: known === undefined ? null : untrackedAll.length,
    untracked_truncated: untrackedAll.length > untracked.length,
    symbols_total: symbolsTotal,
    symbols_truncated: files.some(file => file.symbols_truncated),
    production_count: result.productionCount ?? affected.filter(entry => entry.is_test !== true).length,
    test_count: result.testCount ?? affected.filter(entry => entry.is_test === true).length,
    ...result.risk === undefined ? {} : { risk: toRiskView(result.risk) },
    total: result.total,
    truncated: result.truncated,
  }
}

/**
 * Read one file group's source and pair it with the declarations that selected it.
 *
 * Test files and generated or vendored paths are omitted by default so the budget buys the code
 * the reader owns; both are opt-in per call. When the shared budget is spent, the file and its
 * symbols stay in the answer with `source_omitted: 'budget'`, never an empty code string.
 */
async function explored(
  ctx: Context,
  root: string,
  group: FileGroup,
  projection: ProjectionLimits,
  source: SourceLimits,
  options: SourceReadOptions,
  signal?: AbortSignal,
): Promise<ExploredFileView> {
  const view = {
    path: group.path,
    symbols: group.nodes.map(node => toSymbol(node, projection)),
  }
  if (group.nodes.some(node => node.isTest === true) && !options.includeTests) {
    return { ...view, code: null, truncated: false, source_omitted: 'test' }
  }
  if (isGeneratedPath(group.path) && !options.includeGenerated) {
    return { ...view, code: null, truncated: false, source_omitted: 'generated' }
  }
  if (options.budget.remaining <= 0) {
    return { ...view, code: null, truncated: false, source_omitted: 'budget' }
  }
  const slice = await readSlice(
    ctx, root, group.path, group.startLine, group.endLine,
    { ...source, maxChars: Math.min(source.maxChars, options.budget.remaining) }, signal,
  )
  if (slice.code !== null) options.budget.remaining -= slice.code.length
  return {
    ...view,
    code: slice.code,
    ...slice.startLine === undefined ? {} : { code_start_line: slice.startLine },
    truncated: slice.truncated,
  }
}

/**
 * Callers and callees of the highest-ranked declarations a task matched.
 *
 * Only the top declarations are expanded: a task's context is the neighbourhood of what it is about,
 * and querying every match's relations would spend the result budget on the tail of the ranking.
 * @param ctx - the plugin context.
 * @param root - the project root.
 * @param ranked - the task's matched declarations, most relevant first.
 * @param config - the resolved plugin configuration.
  * @param maxSourceFiles - how many top declarations have their relations expanded.
 * @param signal - aborts the queries.
 * @returns the merged relations.
 */
async function relatedTo(
  ctx: Context,
  root: string,
  ranked: readonly StructgraphNode[],
  config: ResolvedConfig,
  maxSourceFiles: number,
  signal?: AbortSignal,
): Promise<StructgraphRelation[]> {
  const seeds = ranked.slice(0, maxSourceFiles)
  const batches = await Promise.all(seeds.flatMap(node => (['callers', 'callees'] as const).map(
    async operation => (await ctx.structgraph.query({
      operation,
      projectRoot: root,
      symbol: node.qualifiedName,
      limit: config.defaultLimit,
    }, signal)).relations,
  )))
  return mergeRelations(batches, config.defaultLimit)
}

/** Reject a non-positive-integer config value at load, so misconfiguration fails loud. */
function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-structgraph: ${field} must be a positive integer`)
  }
}

/** Reject a timer value Node would clamp instead of scheduling as configured. */
function assertTimer(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new Error(`tool-structgraph: ${field} must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}
