/**
 * Model-facing `codegraph` tool family over `ctx.codegraph` and `ctx.fs`. The `codegraph` tool is
 * read-only, with twenty operations: those the seam answers directly (including `mapping`
 * for the MyBatis table/entity data layer, `config` for Spring YAML configuration keys and
 * their Java bindings, `explain` for a one-call symbol briefing, `overview` for a module/hub map, `review` for hunk-matched change context, `changed` and `tests` for
 * change/test-aware impact and `unresolved` for missing edges), plus `explore` and `context`,
 * which compose graph queries with source reads because a graph store returns positions
 * and cannot reach a workspace's bytes. A second tool, `codegraph_index`, builds or refreshes the graph on
 * explicit request; it is separate so it can carry its own, much larger timeout budget than a query
 * — `defineTool`'s `timeoutMs` is fixed per registration, not per call, so one operation cannot borrow
 * a bigger budget from within a shared tool.
 *
 * The tools own every default the seam refuses to guess — result limits, traversal depth, source
 * caps — so the seam's requests stay fully specified and a deployment can retune the model's answer
 * size without touching a store. They runtime-inject only `tools`, `codegraph`, `fs`, and
 * `systemPrompt`, and import no store. The panel's HTTP routes (`./panel.ts`, serving the status
 * pill and the session dashboard) and the human `/codegraph` command (`./command.ts`) attach through
 * conditional injection instead, so a host
 * without a web server or a command registry still gets the whole tool family.
 *
 * Namespace plugin (named exports, no default export).
 * @module @jktantan/dsh-plugin-codegraph-tool
 */
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { assertNever, CodegraphError, normalizeRootPath, resolveActivitySessionsDir, resolveActivityStoreDir, resolveWorkspaceStoreDir, rootId as rootIdOf, rootLabels, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { CodegraphChangedRequest, CodegraphIndexReport, CodegraphNode, CodegraphRelation, CodegraphReviewRequest, CodegraphRisk, CodegraphRequest, CodegraphScope, CodegraphScopeInfo, CodegraphService } from '@jktantan/dsh-plugin-codegraph-service';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { registerCommands } from "./command.js";
import { collectWorkspaceChanged, collectWorkspaceReview } from "./changed-files.js";
import type { GitReviewSkip, WorkspaceGitChanged, WorkspaceGitReview } from "./changed-files.js";
import { engineValue } from "./engine-usage.js";
import { declarationsOnly, groupByFile, isGeneratedPath, mergeByHits, mergeRelations, taskTerms } from "./compose.js";
import { registerPanelRoutes } from "./panel.js";
import { rootStamp, toAffected, toHop, toRelation, toSymbol } from "./projection.js";
import type { ProjectionLimits, SiteSnippet } from "./projection.js";
import type { FileGroup } from "./compose.js";
import { renderCodegraph } from "./render.js";
import { applyExplainBrief, EXPLAIN_BRIEF_JSON_CHARS, EXPLAIN_BRIEF_RENDER_CHARS } from "./explain-brief.js";
import { applyReviewBrief, REVIEW_BRIEF_JSON_CHARS, REVIEW_BRIEF_RENDER_CHARS, REVIEW_BRIEF_SYMBOLS_PER_FILE } from "./review-brief.js";
import { applyOutputBudget, fullOutputBudgetLimits, OUTPUT_BUDGET_JSON_CHARS, OUTPUT_BUDGET_RENDER_CHARS } from "./output-budget.js";
import { CODEGRAPH_APPLIED_BOUNDS, CODEGRAPH_INDEX_OUTPUT_SCHEMA, CODEGRAPH_INDEX_PARAMETERS, CODEGRAPH_PARAMETERS, CODEGRAPH_QUERY_OUTPUT_SCHEMA } from "./schema.js";
import type { CodegraphIndexToolArgs, CodegraphIndexValue, CodegraphQueryValue, CodegraphToolArgs, CodegraphValueFor } from "./schema.js";
import { readSlice } from "./source.js";
import type { SourceLimits } from "./source.js";
import { agentIdOf, indexStatusHint, indexStatusHintForTarget, readIndexFailureFileAt, readIndexStatusAt, readSidecarPaths, readWatchStateAt, sessionIdOf, workspaceOf } from "./status-hint.js";
import { createStructureHintState, noteStructureIndexJobSettled, noteStructureIndexJobStarted, registerStructureHint } from "./structure-hint.js";
import type { StructureHintLanguage, StructureHintState } from "./structure-hint.js";
import { commandRunHint } from "./command-log.js";
import { createToolActivityTracker } from "./activity.js";
import { startActivityCleanup } from "./activity-cleanup.js";
import type { ActivityCleanupContext } from "./activity-cleanup.js";
import { createFileActivityStore } from "./activity-store.js";
import { createUpdateChecker, defaultStateFile, DEFAULT_UPDATE_CHECK_INTERVAL_MS, readOwnVersion } from "./version-check.js";
import type { UpdateChecker } from "./version-check.js";
export { CODEGRAPH_INDEX_OUTPUT_SCHEMA, CODEGRAPH_INDEX_PARAMETERS, CODEGRAPH_OPERATIONS, CODEGRAPH_OUTPUT_SCHEMA, CODEGRAPH_PARAMETERS, CODEGRAPH_QUERY_OUTPUT_SCHEMA, } from "./schema.js";
export { COMMAND_DEFINITION_ID, COMMAND_DESCRIPTION, COMMAND_INPUT_HINT, COMMAND_NAME, COMMAND_USAGE, registerCommands } from "./command.js";
export { declarationsOnly, groupByFile, mergeByHits, mergeRelations, taskTerms } from "./compose.js";
export { PANEL_ROUTE_PREFIX, registerPanelRoutes } from "./panel.js";
export { toAffected, toHop, toRelation, toSymbol } from "./projection.js";
export { GIT_CHANGED_MAX_BYTES, GIT_CHANGED_TIMEOUT_MS, parseUnifiedDiff, readGitChangedPaths, readGitReview } from "./changed-files.js";
export { renderCodegraph } from "./render.js";
export { applyExplainBrief, EXPLAIN_BRIEF_JSON_CHARS, EXPLAIN_BRIEF_RENDER_CHARS } from "./explain-brief.js";
export { applyReviewBrief, REVIEW_BRIEF_JSON_CHARS, REVIEW_BRIEF_RENDER_CHARS, REVIEW_BRIEF_SYMBOLS_PER_FILE } from "./review-brief.js";
export { readSlice } from "./source.js";
export { formatIndexedAt, indexStatusHint, readIndexStatus, readWatchState, sessionIdOf, watchStateHint, workspaceOf } from "./status-hint.js";
export { clearCommandRuns, commandRunHint, COMMAND_LOG_WINDOW_MS, recentCommandRun, recordCommandRun } from "./command-log.js";
export { createToolActivityTracker } from "./activity.js";
export type { ToolActivityName, ToolActivitySummary, ToolCallRecord, ToolCallRequest, ToolCallOutcome, ToolActivityTracker, ToolActivityTrackerOptions } from "./activity.js";
export { ACTIVITY_FILE_DOMAIN, ACTIVITY_FILE_PATTERN, ACTIVITY_FILE_VERSION, ACTIVITY_TEMP_FILE_PATTERN, MAX_ACTIVITY_ERROR_CHARS, MAX_ACTIVITY_FILE_BYTES, MAX_ACTIVITY_OPERATION_CHARS, MAX_ACTIVITY_RECENT_CALLS, MAX_ACTIVITY_SESSION_ID_LENGTH, MAX_ACTIVITY_STATUS_CHARS, MAX_ACTIVITY_SUBJECT_CHARS, activityFileHash, activityFileName, activityFilePath, canonicalActivitySessionId, createFileActivityStore, serializePersistedActivity, validatePersistedActivity } from "./activity-store.js";
export type { ActivityFileEntry, ActivityStore, FileActivityStore, FileActivityStoreOptions, PersistedActivityV1, PersistedToolCallRecord } from "./activity-store.js";
export { reconcileActivityFiles, startActivityCleanup } from "./activity-cleanup.js";
export type { ActivityCleanupContext, ActivityCleanupReport, ActivityCleanupTracker, ReconcileActivityOptions, StartActivityCleanupOptions } from "./activity-cleanup.js";
/** Cordis plugin name for loader diagnostics. */
export const name = 'tool-codegraph';
/** The npm package this code ships as; the registry is asked about this name's own releases. */
export const PACKAGE_NAME = '@jktantan/dsh-plugin-codegraph';
/** Services required by this plugin. */
export const inject = ['tools', 'codegraph', 'fs', 'systemPrompt'];
/** Default tool-call timeout budget (ms) for the query-side `codegraph` tool. */
export const DEFAULT_CODEGRAPH_TOOL_TIMEOUT_MS = 30_000;
/** Default timeout budget (ms) for the `codegraph_index` tool. Indexing a monorepo is a different order of work than a query. */
export const DEFAULT_CODEGRAPH_INDEX_TIMEOUT_MS = 300_000;
/**
 * Files a workspace's last index must have covered before `backgroundIndex: 'auto'` hands the next run
 * to a background job. A thousand files is roughly the point where a full parse stops fitting in a
 * single tool call's timeout, which is the only reason the job exists.
 */
export const DEFAULT_BACKGROUND_INDEX_THRESHOLD = 1000;
/** Files `explore` and `context` read source from when the model does not ask for more. */
export const DEFAULT_SOURCE_FILES = 3;
/** Characters of source `explore` and `context` carry per file when the model does not ask for more. */
export const DEFAULT_SOURCE_CHARS = 4000;
/** Declarations `changed` lists per file by default; `include_symbols: 'full'` lifts the cap. */
export const DEFAULT_CHANGED_SYMBOLS = 10;
/** Entries each caller, callee and reachable-test list carries in `explain` when no `limit` is given. */
export const DEFAULT_EXPLAIN_LIMIT = 5;
/** Paths named per list in a `review` answer; totals and truncation flags always carry the rest. */
export const REVIEW_LIST_CAP = 10;
/** The stable system-prompt guidance positioning the code graph against search and read. */
/** Maximum characters the static prompt may occupy; tests guard against regrowing the verbose contract. */
export const CODEGRAPH_PROMPT_CHAR_BUDGET = 4500;
/** Concise routing and safety guidance; parameter mechanics belong to the tool schema. */
export const CODEGRAPH_PROMPT_TEXT = "Use codegraph for structural questions: where a symbol is declared, what calls it, what it calls, what a change affects, and how symbols reach each other. It is more precise than grepping a name; use search/read for literal text or when codegraph reports no index.\n\nRoute by question: search, node, outline and symbol_at locate declarations (node include_code reads source). callers, callees and impact show direct relations, reverse impact and routes; changed maps workspace/git changes to declarations and affected callers; tests lists reachable indexed tests; trace follows paths between symbols. explain is a compact one-call briefing (signature, direct callers/callees, reachable tests and risk); overview maps modules, hubs and test clues without reading source. review maps uncommitted hunks to intersecting declarations, direct callers, tests and risk, and says when it falls back to whole-file changed mode. explore and context combine search with source (test/generated files may be named without expansion); status, files and unresolved report index state, skipped files and missing edges. mapping covers SQL tables/entities/columns and consistency gaps; config covers Spring YAML keys and Java @Value/@ConfigurationProperties bindings only, never values or generic YAML/XML.\n\nDiscipline: narrow ambiguous names with path (trace uses from_path/to_path); ties list candidates, never guess. Results reflect the last index, so new declarations are absent. Call codegraph_index when status reports no index or freshness warns stale, rebuilding or degraded, then re-run the query; before editing inspect callers/callees/impact, and after editing refresh and re-query. Re-indexing reuses parses for unchanged files. An empty or suspicious answer can mean a missing edge: check unresolved and fall back to grep/read to confirm; a file absent from the graph is not proof it does not exist. Absent test metadata is unknown, not zero, and no reachable indexed test is not proof a symbol is untested.\n\nAnswers keep scope, totals and explicit truncation flags. Parameter names, defaults and numeric bounds live in the tool schema; limit/depth clamping is echoed as limit_applied/depth_applied. explain is reduced past explainBriefRenderChars/explainBriefJsonChars (brief_trimmed names cut lists); review past reviewBriefRenderChars/reviewBriefJsonChars (brief_trimmed and brief_budget_exceeded); other long answers past outputBudgetRenderChars/outputBudgetJsonChars (truncated_by, budget_reason, budget_omitted, plus code/paths/candidates/mapping/site omission flags). Narrow with path, limit or include_symbols, or pass full: true for a larger finite cap of 4x the configured budget; explain has no full switch.";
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
  /** Rendered-character hard cap for budgeted query answers; `full: true` raises it to 4x rather than removing the cap (default 12000). */
  outputBudgetRenderChars?: number
  /** JSON-character hard cap for budgeted query answers; `full: true` raises it to 4x rather than removing the cap (default 24000). */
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
  /** Tool-call timeout budget in ms for the query-side `codegraph` tool (default 30000). */
  timeoutMs?: number
  /** Tool-call timeout budget in ms for the `codegraph_index` tool (default 300000). */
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
   * Whether to register the panel's HTTP routes (the `/dsh-plugin-codegraph/api/*` status and reindex
   * API used by the status pill and session dashboard) and the `/codegraph` command (default true).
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
   * (a successful codegraph_index also arms this stage, but does not count as a query), edit on the
   * first edit if the graph has not been queried, and refresh after an edit until the graph is both
   * re-indexed and re-queried. Only finally successful calls count; a background index also has to
   * finish its job successfully. The system prompt already says the graph is more precise than text
   * search; these are the moment-of-use reminders. They advise rather than block, and cannot fire on
   * a step without a successful code or graph tool action.
   */
  structureHint?: boolean
  /**
   * Language of the staged structure reminders (default 'en'). English matches the model-facing
   * prompt contract; 'zh' keeps the reminders in Chinese. Any other value is rejected by the config
   * schema.
   */
  structureHintLanguage?: StructureHintLanguage
  /**
   * Persist per-session tool-call activity under `$DSH_HOME/codegraph/activity` and remove files
   * whose session no longer exists (default true). Turn this off for a purely process-local tracker
   * that writes no files and starts no cleanup timer.
   */
  activityPersistence?: boolean
}

type ResolvedConfig = Required<Config>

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
    timeoutMs: z.number().max(MAX_TIMER_DELAY_MS).default(DEFAULT_CODEGRAPH_TOOL_TIMEOUT_MS),
    indexTimeoutMs: z.number().max(MAX_TIMER_DELAY_MS).default(DEFAULT_CODEGRAPH_INDEX_TIMEOUT_MS),
    backgroundIndex: z.union([z.const('auto'), z.boolean()]).default('auto'),
    backgroundIndexThreshold: z.number().default(DEFAULT_BACKGROUND_INDEX_THRESHOLD),
    panel: z.boolean().default(true),
    updateCheck: z.boolean().default(true),
    updateCheckIntervalMs: z.number().default(DEFAULT_UPDATE_CHECK_INTERVAL_MS),
    structureHint: z.boolean().default(true),
    structureHintLanguage: z.union([z.const('en'), z.const('zh')]).default('en'),
    activityPersistence: z.boolean().default(true),
});
/**
 * The project root a call runs against: the model's explicit `project_path`, else the calling
 * agent's session workspace. There is no process-cwd fallback — a graph query that silently answered
 * about a different checkout than the session is working in would be wrong in a way the model cannot
 * detect.
 * @param args - the validated tool arguments.
 * @param exec - the tool-execution context; only its optional `agent` is read.
 * @returns the absolute project root.
 */
type ToolTargetArgs = { readonly project_path?: string; readonly root?: string };
export function projectRoot(args: ToolTargetArgs, exec: ToolExecution): string {
    return scopeForRoots([resolvedProjectRoot(args.project_path, exec)], resolveWorkspaceStoreDir(process.env)).roots[0] ?? '';
}
/** Whether the service object exposes the session-scope methods of a real 0.4 host. */
function hasSessionScopeApi(codegraph: CodegraphService | undefined): boolean {
    const candidate = codegraph;
    return typeof candidate?.pinnedSessionScope === 'function' && typeof candidate?.resolveSessionScope === 'function';
}
/** One root of a unified tool target, with its stable identity and unique label. */
export interface ToolRoot {
    readonly rootId: string;
    readonly label: string;
    readonly path: string;
}
/** The resolved unified graph target of one tool call. */
interface ToolRootCoverage {
    rootId: string;
    label: string;
    path: string;
    coverage: 'indexed' | 'unindexed' | 'unavailable';
    unavailableReason?: 'missing' | 'unreadable';
    filesIndexed?: number;
}
interface ToolScopeInfo {
    kind: 'graph';
    graphId: string;
    legacy: boolean;
    legacyAvailable?: boolean;
    roots: ToolRootCoverage[];
    partial: boolean;
}
interface ScopeHolder {
    scope?: ToolScopeInfo;
}
function outputScope(scope: CodegraphScopeInfo): ToolScopeInfo {
    return {
        kind: 'graph',
        graphId: scope.graphId,
        legacy: scope.legacy,
        ...scope.legacyAvailable === undefined ? {} : { legacyAvailable: scope.legacyAvailable },
        roots: scope.roots.map(root => ({
            rootId: root.rootId,
            label: root.label,
            path: root.path,
            coverage: root.coverage,
            ...root.unavailableReason === undefined ? {} : { unavailableReason: root.unavailableReason },
            ...root.filesIndexed === undefined ? {} : { filesIndexed: root.filesIndexed },
        })),
        partial: scope.partial,
    };
}
interface BackgroundJobRegistry {
    start(spec: BackgroundJobSpec): string;
}
interface BackgroundJobSpec {
    owner?: string;
    kind: string;
    label: string;
    run(handle: BackgroundJobHandle): BackgroundJobHooks;
}
interface BackgroundJobHandle {
    append(line: string): void;
    updateProgress(text: string): void;
}
interface BackgroundJobHooks {
    cancel(reason?: string): void;
    done: Promise<BackgroundJobOutcome>;
}
interface BackgroundJobOutcome {
    status: 'completed' | 'failed' | 'killed';
    detail?: string;
    result?: unknown;
}
/** The resolved unified graph target of one tool call. */
export interface ToolTarget {
    readonly scope: CodegraphScope;
    readonly projectPath: string;
    readonly explicitProject: boolean;
    readonly roots: readonly ToolRoot[];
    readonly byId: ReadonlyMap<string, ToolRoot>;
    readonly cwdRootId?: string;
    readonly selectedRootId?: string;
}
/** Build a tool target from a unified scope, deriving root identities and labels. */
function buildTarget(scope: CodegraphScope, explicitProject: boolean, cwd: string | undefined): ToolTarget {
    const ids = scope.roots.map(path => rootIdOf(path));
    const entries = scope.roots.map((path, index) => ({ rootId: ids[index] ?? '', path }));
    const labelMap = rootLabels(entries);
    const roots: ToolRoot[] = entries.map(entry => ({
        rootId: entry.rootId,
        label: labelMap.get(entry.rootId) ?? entry.path,
        path: entry.path,
    }));
    const byId = new Map(roots.map(root => [root.rootId, root]));
    const cwdKey = cwd === undefined ? undefined : normalizeRootPath(cwd);
    const cwdRootId = cwdKey === undefined ? undefined : roots.find(root => normalizeRootPath(root.path) === cwdKey)?.rootId;
    return {
        scope: { roots: [...scope.roots], graphId: scope.graphId, storeDir: scope.storeDir },
        projectPath: roots[0]?.path ?? '',
        explicitProject,
        roots,
        byId,
        ...cwdRootId === undefined ? {} : { cwdRootId },
    };
}
/** Structured, JSON-safe details attached to actionable root-selection failures. */
export type ToolErrorDetails =
    | { readonly reason: 'root-ambiguous'; readonly requestedRoot: string; readonly candidates: readonly ToolRoot[]; readonly next: string }
    | { readonly reason: 'root-unknown'; readonly requestedRoot: string; readonly roots: readonly ToolRoot[]; readonly next: string }
    | { readonly reason: 'workspace-too-large'; readonly rootCount: number; readonly maxWorkspaceRoots?: number; readonly roots: readonly ToolRoot[]; readonly next: string };
/** A CodegraphError that keeps its original code and class while carrying structured details. */
export type ToolErrorWithDetails = CodegraphError & { readonly details: ToolErrorDetails };
function actionableError(message: string, code: string, details: ToolErrorDetails): ToolErrorWithDetails {
    const error = new CodegraphError(message, code) as CodegraphError & { details?: ToolErrorDetails };
    error.details = details;
    return error as ToolErrorWithDetails;
}
/**
 * Apply the optional root selector to an already resolved target. Unknown and ambiguous labels
 * fail with the original CodegraphError codes plus candidate roots, structured details and a next step.
 */
export function selectRoot(target: ToolTarget, rootArg: string | undefined): ToolTarget {
    if (rootArg === undefined)
        return target;
    const selectedRootId = target.roots.some(root => root.rootId === rootArg)
        ? rootArg
        : (() => {
            const matches = target.roots.filter(root => root.label === rootArg);
            if (matches.length === 1)
                return matches[0]?.rootId ?? rootArg;
            if (matches.length > 1) {
                const next = `Pass root as one of these rootIds: ${matches.map(root => root.rootId).join(', ')} (or use project_path for one independent root).`;
                throw actionableError(`root label "${rootArg}" is ambiguous; use a rootId. Candidates: ${matches.map(root => `${root.label} [rootId: ${root.rootId}, path: ${root.path}]`).join('; ')}. ${next}`, 'CODEGRAPH_ROOT_AMBIGUOUS', { reason: 'root-ambiguous', requestedRoot: rootArg, candidates: matches, next });
            }
            const next = 'Pass root using one of the listed rootIds or labels, or use project_path for one independent root.';
            throw actionableError(`unknown workspace root "${rootArg}". Available roots: ${target.roots.map(root => `${root.label} [rootId: ${root.rootId}, path: ${root.path}]`).join('; ') || '(none)'}. ${next}`, 'CODEGRAPH_ROOT_REQUIRED', { reason: 'root-unknown', requestedRoot: rootArg, roots: target.roots, next });
        })();
    return { ...target, selectedRootId };
}
/**
 * Resolve a codegraph call target from the tool arguments and the calling session. An explicit
 * project_path selects the unified graph of that one root. Otherwise the session's pinned scope
 * (or a fresh synchronous resolution) supplies the target; every session resolves to a single-root
 * or workspace scope of the same unified format.
 */
export function resolveToolTarget(ctx: Context, args: ToolTargetArgs, exec: ToolExecution): ToolTarget {
    const explicit = args.project_path !== undefined && args.project_path.trim() !== '' ? args.project_path : undefined;
    const rootArg = 'root' in args && typeof args.root === 'string' && args.root.trim() !== '' ? args.root.trim() : undefined;
    if (explicit !== undefined) {
        if (rootArg !== undefined) {
            throw new CodegraphError('"project_path" and "root" cannot be combined; project_path selects one root', 'CODEGRAPH_INVALID_REQUEST');
        }
        return buildTarget(scopeForRoots([explicit], resolveWorkspaceStoreDir(process.env)), true, undefined);
    }
    const session = exec.agent?.session;
    const cwd = session?.header.cwd;
    if (session === undefined || cwd === undefined) {
        throw new CodegraphError('the codegraph tool requires a session workspace or an explicit project_path', 'CODEGRAPH_WORKSPACE_REQUIRED');
    }
    const codegraph = ctx.get('codegraph');
    if (codegraph === undefined || !hasSessionScopeApi(codegraph)) {
        // Legacy test doubles and 0.1-style services only know the session cwd.
        return selectRoot(buildTarget(scopeForRoots([cwd], resolveWorkspaceStoreDir(process.env)), false, cwd), rootArg);
    }
    let resolution = codegraph.pinnedSessionScope(session.id);
    if (resolution === undefined) {
        resolution = codegraph.resolveSessionScope({ id: session.id, ...session.header === undefined ? {} : { header: session.header } });
    }
    if (resolution.reason === 'too-large') {
        const target = buildTarget(resolution.scope, false, cwd);
        const maxWorkspaceRoots = typeof codegraph.workspaceStoreOptions === 'function'
            ? codegraph.workspaceStoreOptions().maxWorkspaceRoots
            : undefined;
        const limit = maxWorkspaceRoots === undefined ? 'the configured maximum' : `maxWorkspaceRoots=${maxWorkspaceRoots}`;
        const next = `Query one root with project_path, or reduce the workspace to at most ${maxWorkspaceRoots ?? 'the configured maximum'} roots.`;
        throw actionableError(`the session workspace has too many roots for a code graph: ${target.roots.length} roots exceed ${limit}. ${next} Workspace roots: ${target.roots.map(root => `${root.label} [rootId: ${root.rootId}, path: ${root.path}]`).join('; ')}.`, 'CODEGRAPH_WORKSPACE_TOO_LARGE', {
            reason: 'workspace-too-large',
            rootCount: target.roots.length,
            ...maxWorkspaceRoots === undefined ? {} : { maxWorkspaceRoots },
            roots: target.roots,
            next,
        });
    }
    return selectRoot(buildTarget(resolution.scope, false, cwd), rootArg);
}
/** Prompt-time index state for the assembling session; synchronous and never opens SQLite. */
function promptIndexStatusHint(ctx: Context, assemblyContext: { readonly session?: { readonly id?: string; readonly header?: { readonly cwd?: string } } }): string {
    const cwd = workspaceOf(assemblyContext);
    const session = assemblyContext.session;
    const codegraph = ctx.get('codegraph');
    if (cwd !== undefined && session?.id !== undefined && codegraph !== undefined && hasSessionScopeApi(codegraph)) {
        try {
            const resolution = codegraph.pinnedSessionScope(session.id)
                ?? codegraph.resolveSessionScope({ id: session.id, ...session.header === undefined ? {} : { header: session.header } });
            if (resolution.reason !== 'too-large') {
                const target = buildTarget(resolution.scope, false, cwd);
                return indexStatusHintForTarget({
                    kind: 'graph',
                    graphId: target.scope.graphId,
                    storeDir: target.scope.storeDir,
                    roots: target.roots.map(root => ({ label: root.label, path: root.path })),
                });
            }
        }
        catch {
            // Prompt assembly must never fail because a workspace could not be resolved; fall back to cwd.
        }
    }
    return indexStatusHint(cwd);
}
/** Absolute path of the root that owns a source file's root stamp. */
function sourceRootPath(target: ToolTarget, rootId: string | undefined): string {
    const found = rootId === undefined ? undefined : target.byId.get(rootId);
    return found?.path ?? target.projectPath;
}
/** Per-root git availability summary in the tool's snake_case output shape. */
function workspaceGitView(items: readonly WorkspaceGitChanged[]) {
    return items.map(item => ({
        root_id: item.rootId,
        root_label: item.rootLabel,
        path: item.path,
        available: item.available,
        ...item.reason === undefined ? {} : { reason: item.reason },
        files: [...item.files],
    }));
}
/** Per-root git availability summary for workspace review results. */
function workspaceReviewGitView(items: readonly WorkspaceGitReview[]) {
    return items.map(item => ({
        root_id: item.rootId,
        root_label: item.rootLabel,
        path: item.path,
        available: item.available,
        ...item.reason === undefined ? {} : { reason: item.reason },
        files: item.review === undefined ? [] : [...item.review.files.map(file => file.path), ...item.review.untracked],
    }));
}
/** Rewrite a query request to the resolved unified scope for this target. */
function rewriteWorkspaceRequest(request: CodegraphRequest, target: ToolTarget): CodegraphRequest {
    const out: Record<string, unknown> = { ...request };
    delete out.projectRoot;
    delete out.roots;
    out.scope = target.scope;
    if (out.root === undefined) {
        if (target.selectedRootId !== undefined) {
            out.root = target.selectedRootId;
        }
        else if (out.operation !== 'changed' && out.operation !== 'review' && target.cwdRootId !== undefined) {
            const locators = ['path', 'pattern', 'file', 'from_path', 'to_path', 'file_path'];
            if (locators.some(key => out[key] !== undefined))
                out.root = target.cwdRootId;
        }
    }
    return out as unknown as CodegraphRequest;
}
/**
 * Context facade whose codegraph service speaks unified workspace requests for this target and
 * records the scope each answer reports, so every tool result can carry it without per-operation
 * plumbing.
 */
function scopedToolContext(ctx: Context, target: ToolTarget, holder: ScopeHolder): Context {
    const service = ctx.codegraph;
    const wrapped = {
        query: async (request: CodegraphRequest, signal?: AbortSignal) => {
            const answer = await service.query(rewriteWorkspaceRequest(request, target), signal);
            // Prefer the unified graph scope on every answer. workspaceScope is only a deprecated
            // fallback for an older service; reading it first masked partial/legacy coverage.
            if (answer.scope !== undefined && typeof answer.scope !== 'string') {
                holder.scope = outputScope(answer.scope);
            }
            else {
                // Structural read keeps compatibility with older service answers without coupling
                // this fallback to the deprecated property declaration.
                const legacy = answer as unknown as { workspaceScope?: CodegraphScopeInfo };
                if (legacy.workspaceScope !== undefined)
                    holder.scope = outputScope(legacy.workspaceScope);
            }
            return answer;
        },
        available: (_target: string | CodegraphScope, signal?: AbortSignal) => service.available(target.scope, signal),
    };
    return new Proxy(ctx, {
        get(base, property) {
            if (property === 'codegraph')
                return wrapped;
            const value = Reflect.get(base, property, base);
            return typeof value === 'function' ? value.bind(base) : value;
        },
    });
}
/** Build the fallback scope for a status answer when no unified graph exists yet. */
function unindexedScope(target: ToolTarget): ToolScopeInfo {
    return {
        kind: 'graph',
        graphId: target.scope.graphId,
        legacy: false,
        roots: target.roots.map(root => ({
            rootId: root.rootId,
            label: root.label,
            path: root.path,
            coverage: 'unindexed',
        })),
        partial: false,
    };
}
/**
 * Shared root-resolution logic behind {@link projectRoot} and the index tool's own argument shape.
 * @param explicit - the model's `project_path`, if given.
 * @param exec - the tool-execution context; only its optional `agent` is read.
 * @returns the absolute project root.
 */
function resolvedProjectRoot(explicit: string | undefined, exec: ToolExecution): string {
    if (explicit !== undefined && explicit.trim() !== '')
        return explicit;
    const sessionCwd = exec.agent?.session.header.cwd;
    if (sessionCwd === undefined) {
        throw new CodegraphError('the codegraph tool requires a session workspace or an explicit project_path', 'CODEGRAPH_WORKSPACE_REQUIRED');
    }
    return sessionCwd;
}
/** Read a required string argument, rejecting an absent or blank value. */
function required(args: CodegraphToolArgs, field: 'symbol' | 'query' | 'task' | 'from' | 'to' | 'file'): string {
    const value = args[field];
    if (value === undefined || value.trim() === '') {
        throw new CodegraphError(`the codegraph "${args.operation}" operation requires a non-empty "${field}"`, 'CODEGRAPH_INVALID_REQUEST');
    }
    return value;
}
/** Clamp a model-supplied bound into the configured range. */
function bounded(value: number | undefined, fallback: number, max: number): number {
    if (value === undefined || !Number.isFinite(value))
        return fallback;
    return Math.min(max, Math.max(1, Math.trunc(value)));
}
/** Project the store's risk summary into the tool's snake_case value. */
function toRiskView(risk: CodegraphRisk) {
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
    };
}
/**
 * Register the `codegraph` tool and its system-prompt guidance.
 * @param ctx - the plugin context (must inject `tools`, `codegraph`, `fs`, `systemPrompt`).
 * @param config - the resolved plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
    const resolved = config as ResolvedConfig;
    const numericFields = [
        'defaultLimit', 'maxLimit', 'defaultDepth', 'maxDepth', 'maxPaths', 'maxSourceFiles',
        'maxSourceLines', 'maxSourceChars', 'maxDocstringChars', 'maxSignatureChars', 'maxContextTerms',
        'maxTotalSourceChars',
        'reviewBriefRenderChars', 'reviewBriefJsonChars',
        'explainBriefRenderChars', 'explainBriefJsonChars',
        'outputBudgetRenderChars', 'outputBudgetJsonChars',
    ] as const;
    for (const field of numericFields) {
        assertPositiveInteger(field, resolved[field]);
    }
    assertTimer('timeoutMs', resolved.timeoutMs);
    assertTimer('indexTimeoutMs', resolved.indexTimeoutMs);
    assertPositiveInteger('backgroundIndexThreshold', resolved.backgroundIndexThreshold);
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
        : undefined;
    // Shared between the tools and the observer hooks when the hint is enabled. With the hint off no
    // observer is installed to retire tracked background calls, so the state must not be allocated.
    const structureHintState = resolved.structureHint
        ? createStructureHintState(resolved.structureHintLanguage)
        : undefined;
    // Proof of what this session actually invoked. The wrappers record at execute entry, so prompt
    // text, cached status, or panel refreshes can never be mistaken for a tool call. When persistence
    // is enabled the tracker lazily loads history from and saves settlements to the activity store;
    // persistence failures are contained by the store and never alter a tool result.
    const activityStore = resolved.activityPersistence
        ? createFileActivityStore({ directory: resolveActivityStoreDir(process.env) })
        : undefined;
    const activity = activityStore === undefined
        ? createToolActivityTracker()
        : createToolActivityTracker({ store: activityStore });
    if (activityStore !== undefined) {
        // Startup sweep + periodic reconciliation + debounced lifecycle hints. Unloading disposes the
        // timers/listeners but deliberately leaves persisted activity files in place.
        ctx.effect(() => startActivityCleanup(ctx as unknown as ActivityCleanupContext, activityStore, activity, {
            sessionsDirectory: resolveActivitySessionsDir(process.env),
        }));
    }
    // A function, not a string: the host re-evaluates it on every assembly, which is what lets the model
    // learn the workspace's index size and freshness for free instead of spending a `status` round-trip.
    ctx.systemPrompt.section({
        name: 'tool:codegraph',
        order: 111,
        // Three parts, each optional except the guidance itself: the static copy, the workspace's index
        // state, and — when the user just ran `/codegraph` — what they asked and what came back. The
        // command plane never reaches the model's messages, so this is the only place it can surface.
        text: assemblyContext => [
            CODEGRAPH_PROMPT_TEXT,
            promptIndexStatusHint(ctx, assemblyContext),
            commandRunHint(sessionIdOf(assemblyContext)),
        ].filter(part => part !== '').join('\n\n'),
    });
    ctx.tools.register(defineTool({
        name: 'codegraph',
        description: 'Query a pre-built index of the workspace\'s declarations and relationships: where a symbol is declared, what calls it, what it calls, what a change can affect, and how symbols reach each other. config reports Spring configuration keys and Java bindings without values or generic YAML/XML symbols. Matches declarations, not comments or strings. Answers reflect the last index.',
        parameters: CODEGRAPH_PARAMETERS,
        output: {
            schema: CODEGRAPH_QUERY_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: renderCodegraph(value) }],
        },
        timeoutMs: resolved.timeoutMs,
        async execute(args, exec) {
            updateChecker?.noteToolUse(agentIdOf(exec));
            const subject = queryActivitySubject(args);
            // Reminder progress is recorded by the final-outcome observer, not when the body returns.
            return activity.track(executionSessionIdOf(exec), {
                tool: 'codegraph',
                operation: args.operation,
                ...subject === undefined ? {} : { subject },
            }, () => run(ctx, resolved, args, exec));
        },
        presentCall: args => ({
            card: 'generic',
            title: callTitle(args),
            kind: 'search',
            rawInput: args,
        }),
    }));
    ctx.tools.register(defineTool({
        name: 'codegraph_index',
        description: 'Build or refresh the codegraph index for a workspace so codegraph can answer. A large run may return a background job id; read its report with job_output.',
        parameters: CODEGRAPH_INDEX_PARAMETERS,
        output: {
            schema: CODEGRAPH_INDEX_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: renderCodegraph(value) }],
        },
        timeoutMs: resolved.indexTimeoutMs,
        async execute(args, exec) {
            updateChecker?.noteToolUse(agentIdOf(exec));
            const subject = args.project_path === undefined ? undefined : clipActivitySubject(args.project_path);
            return activity.track(executionSessionIdOf(exec), {
                tool: 'codegraph_index',
                operation: 'index',
                ...subject === undefined ? {} : { subject },
            }, () => runIndex(ctx, resolved, args, exec, structureHintState), value => 'status' in value && value.status === 'started'
                ? { status: 'started', background: true }
                : { status: 'completed' });
        },
        presentCall: args => ({
            card: 'generic',
            title: args.project_path === undefined ? 'codegraph_index' : `codegraph_index ${args.project_path}`,
            kind: 'search',
            rawInput: args,
        }),
    }));
    // Two optional host surfaces. Each registers through `ctx.inject([...])` inside its own module, so
    // a profile that runs no web server or no command registry simply never runs those callbacks — the
    // tools above stay registered either way.
    registerPanelRoutes(ctx, resolved, activity);
    registerCommands(ctx);
    // The notice rides the host's step-admission waterfall: `agent/pre-step` is the one surface a
    // plugin has between a tool result and the next model request, and it is where the host itself
    // inserts its `[model changed: …]` notice. Registering it here (rather than at module scope) keeps
    // the listener tied to this plugin instance's lifetime.
    if (updateChecker !== undefined)
        registerUpdateNotice(ctx, updateChecker);
    // The staged reminders ride the same waterfall: `agent/pre-step` resets on a new genuine user prompt
    // (including non-RPC surfaces and attachment-only input) and delivers one due stage before the next
    // model request, while the read-only `tools/result` event
    // reports which code tools and graph tools finally succeeded. A background index also waits for its
    // job to complete; neither a started job nor a body that a later policy blocks counts as progress.
    if (structureHintState !== undefined)
        registerStructureHint(ctx, structureHintState);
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
    const events = ctx;
    // Registered inside this effect so the subscription follows the plugin's own lifetime: unloading
    // the plugin must stop future agents from calling into a checker that no longer exists.
    ctx.effect(() => events.on('agent/created', payload => {
        const agentCtx = payload.agent?.ctx;
        if (agentCtx === undefined)
            return undefined;
        const agentId = agentIdOf(payload);
        agentCtx.on('agent/pre-step', async (_payload, next) => {
            const decision = await next();
            // A rejected step sends nothing, so there is no conversation to put a notice into.
            if (decision.kind !== 'enter')
                return decision;
            const notice = checker.takeNotice(agentId);
            if (notice === undefined)
                return decision;
            return { ...decision, messages: [...decision.messages, notice as unknown as (typeof decision.messages)[number]] };
        });
        return undefined;
    }));
}
/**
 * The one-line label a pending call shows.
 * @param args - the validated tool arguments.
 * @returns the card title naming the operation and whichever subject the operation takes.
 */
export function callTitle(args: CodegraphToolArgs): string {
    const subject = querySubject(args);
    return subject === undefined ? `codegraph ${args.operation}` : `codegraph ${args.operation} ${clipActivitySubject(subject)}`;
}
/**
 * Collapse whitespace and cap a displayed call subject so one huge argument cannot bloat the panel.
 * The cap is 120 characters; a clipped subject ends in an explicit "...", never a silent cut. This
 * is display-only truncation: activity records keep the same schema and call ids still identify calls.
 */
function clipActivitySubject(value: string): string {
    const compact = value.replace(/\s+/gu, ' ').trim();
    return compact.length > 120 ? compact.slice(0, 117) + '...' : compact;
}
/** One-line location subject shared by the pending card and activity log. */
function querySubject(args: CodegraphToolArgs): string | undefined {
    if (args.operation === 'symbol_at' && args.file !== undefined && args.file !== '') {
        return args.line === undefined ? args.file : `${args.file}:${args.line}`;
    }
    if (args.operation === 'outline' && args.file !== undefined && args.file !== '') return args.file;
    const subject = args.symbol ?? args.query ?? args.task
        ?? (args.from === undefined ? undefined : `${args.from} → ${args.to ?? '?'}`)
        ?? args.pattern ?? args.key ?? args.path;
    return subject === undefined || subject === '' ? undefined : subject;
}
/**
 * The clipped subject stored on a recorded query activity (and shown on the pending card).
 * @param args - the validated tool arguments.
 * @returns the whitespace-collapsed, 120-character-capped subject, or undefined when the call has none.
 */
export function queryActivitySubject(args: CodegraphToolArgs): string | undefined {
    const subject = querySubject(args);
    return subject === undefined ? undefined : clipActivitySubject(subject);
}
/** The owning session id for telemetry: invocation context first, then the agent's public session. */
function executionSessionIdOf(exec: ToolExecution): string | undefined {
    const direct = sessionIdOf(exec);
    if (direct !== undefined) return direct;
    const id = exec.agent?.session?.id;
    return typeof id === 'string' && id.trim() !== '' ? id : undefined;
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
async function runIndex(ctx: Context, config: ResolvedConfig, args: CodegraphIndexToolArgs, exec: ToolExecution, hintState: StructureHintState | undefined): Promise<CodegraphIndexValue> {
    const target = resolveToolTarget(ctx, args, exec);
    const key = indexTargetKey(target);
    const jobId = startBackgroundIndex(ctx, config, target, exec, hintState);
    if (jobId !== undefined) {
        return { operation: 'index', project_path: target.projectPath, status: 'started', job_id: jobId };
    }
    const endRebuild = beginRebuild(key);
    try {
        const report = await ctx.codegraph.index(indexScope(target), exec.signal);
        return indexReportValue(target, report);
    }
    finally {
        endRebuild();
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
function startBackgroundIndex(ctx: Context, config: ResolvedConfig, target: ToolTarget, exec: ToolExecution, hintState: StructureHintState | undefined): string | undefined {
    const owner = exec.agent;
    if (owner === undefined)
        return undefined;
    // `ctx.get` rather than an `inject` entry: `jobs` is a host composition choice, and requiring it in
    // `inject` would hide this entire tool family from a profile that runs no background jobs. Reading
    // the service optionally is what lets one build serve both kinds of deployment.
    const jobs = ctx.get('jobs') as BackgroundJobRegistry | undefined;
    if (jobs === undefined)
        return undefined;
    // Asked last, so a composition without a registry never pays for the status read below.
    if (!backgroundRunWanted(config, target))
        return undefined;
    let jobId: string | undefined;
    try {
        jobId = jobs.start({
            // The registry keys a job by its owning *session id*, not the agent object: it resolves the live
            // agent from that id and hangs the job's teardown (and therefore its cancellation) off it.
            owner: owner.id,
            kind: 'codegraph-index',
            label: `codegraph index ${target.scope.graphId}`,
            run: handle => {
                const hooks = runIndexJob(ctx, target, handle);
                // The registry calls run synchronously while starting, so read the id only when the job
                // settles. A failed or cancelled job is not a refresh; a successful one still waits for the
                // starting tool call itself to be finally accepted by the host.
                if (hintState !== undefined) {
                    const trackedState = hintState;
                    void hooks.done.then(outcome => noteStructureIndexJobSettled(trackedState, exec, jobId ?? '', outcome.status === 'completed'), () => noteStructureIndexJobSettled(trackedState, exec, jobId ?? '', false));
                }
                return hooks;
            },
        });
    }
    catch {
        // No controller serves this agent, or the owner already holds its maximum number of jobs: both
        // mean "do the work here instead", never "fail the model's call".
        return undefined;
    }
    if (hintState !== undefined)
        noteStructureIndexJobStarted(hintState, exec, jobId);
    return jobId;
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
function backgroundRunWanted(config: ResolvedConfig, target: ToolTarget): boolean {
    if (config.backgroundIndex === false)
        return false;
    if (config.backgroundIndex === true)
        return true;
    const status = readIndexStatusAt(workspaceGraphPaths(target.scope.storeDir, target.scope.graphId));
    return status !== undefined && status.filesIndexed >= config.backgroundIndexThreshold;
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
function runIndexJob(ctx: Context, target: ToolTarget, handle: BackgroundJobHandle): BackgroundJobHooks {
    const controller = new AbortController();
    const key = indexTargetKey(target);
    const label = `workspace ${target.scope.graphId}`;
    // Called while the registry is still building the job record, so it seeds the registered projection
    // instead of racing an update against a job that does not exist yet.
    handle.updateProgress(`indexing ${label}`);
    const done = (async (): Promise<BackgroundJobOutcome> => {
        const endRebuild = beginRebuild(key);
        try {
            const report = await ctx.codegraph.index(indexScope(target), controller.signal);
            handle.append(`${indexSummaryLine(label, report)}\n`);
            return { status: 'completed', result: renderCodegraph(indexReportValue(target, report)) };
        }
        catch (error) {
            const message = failureMessage(error);
            handle.append(`codegraph index failed for ${label}: ${message}\n`);
            return { status: 'failed', detail: message };
        }
        finally {
            endRebuild();
        }
    })();
    return { cancel: () => controller.abort(), done };
}
/**
 * The canonical value for a finished indexing run.
 * @param root - the indexed project root, as reported to the model.
 * @param report - the indexer's report.
 * @returns the `index` operation's completed-report value.
 */
function indexReportValue(target: ToolTarget, report: CodegraphIndexReport): CodegraphValueFor<'index'> {
    const scope = reportScope(report);
    const value: CodegraphIndexValue = {
        operation: 'index',
        project_path: target.projectPath,
        files_indexed: report.filesIndexed,
        files_skipped: report.filesSkipped,
        files_minified: report.filesMinified,
        symbol_count: report.nodeCount,
        edge_count: report.edgeCount,
        unresolved_count: report.unresolvedCount,
        unresolved_likely_internal_count: report.unresolvedLikelyInternalCount,
        languages: report.languages.map(entry => ({ language: entry.language, file_count: entry.fileCount })),
        ...report.engine === undefined ? {} : { engine: engineValue(report.engine) },
        ...scope === undefined ? {} : { scope },
    };
    return value;
}
/** The rebuild token for a target: its unified graph id. */
function indexTargetKey(target: ToolTarget): string {
    return target.scope.graphId;
}
/** The service scope a tool target indexes or queries. */
function indexScope(target: ToolTarget): CodegraphScope {
    return target.scope;
}
/** The scope summary for a completed build, verified against the report's coverage list. */
function reportScope(report: CodegraphIndexReport): ToolScopeInfo | undefined {
    if (report.graphId === undefined || report.roots === undefined)
        return undefined;
    return {
        kind: 'graph',
        graphId: report.graphId,
        legacy: false,
        roots: report.roots.map(root => ({
            rootId: root.rootId,
            label: root.label,
            path: root.path,
            coverage: root.coverage,
            ...root.unavailableReason === undefined ? {} : { unavailableReason: root.unavailableReason },
            ...root.filesIndexed === undefined ? {} : { filesIndexed: root.filesIndexed },
        })),
        partial: report.partial ?? false,
    };
}
/**
 * One line of the counts a finished run wrote, for a job's live log.
 * @param root - the indexed project root.
 * @param report - the indexer's report.
 * @returns the summary line.
 */
function indexSummaryLine(root: string, report: CodegraphIndexReport): string {
    return `Indexed ${root}: ${report.filesIndexed} files, ${report.nodeCount} symbols, ${report.edgeCount} relationships.`;
}
/**
 * The text a failed job reports.
 * @param error - whatever the indexer threw.
 * @returns the error's own message when it has one, else its string form.
 */
function failureMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
const CONFIG_ARGUMENT_NAMES = ['operation', 'project_path', 'root', 'key', 'path', 'limit'] as const;
/** Reject misspelled or unsupported top-level arguments, naming the accepted surface. */
function assertKnownArguments(args: CodegraphToolArgs, accepted: readonly string[], subject: string): void {
    for (const name of Object.keys(args)) {
        if (!accepted.includes(name))
            throw new CodegraphError(subject + ' does not accept the argument "' + name + '"; accepted arguments: ' + accepted.join(', '), 'CODEGRAPH_INVALID_REQUEST');
    }
}
/**
 * Echo the effective limit/depth when a caller-supplied numeric bound was clamped by config.
 * Only operations that actually consume that bound (CODEGRAPH_APPLIED_BOUNDS) emit a field, and
 * only when clamping changed the requested value; omitted/defaulted bounds stay implicit.
 */
function withAppliedBounds<T extends CodegraphQueryValue>(value: T, args: CodegraphToolArgs, config: ResolvedConfig): T {
    const used: readonly ('limit' | 'depth')[] = CODEGRAPH_APPLIED_BOUNDS[value.operation];
    const applied: { limit_applied?: number; depth_applied?: number } = {};
    if (used.includes('limit') && typeof args.limit === 'number' && Number.isFinite(args.limit)) {
        const effective = value.operation === 'explain'
            ? bounded(args.limit, DEFAULT_EXPLAIN_LIMIT, config.maxLimit)
            : bounded(args.limit, config.defaultLimit, config.maxLimit);
        if (effective !== args.limit) applied.limit_applied = effective;
    }
    if (used.includes('depth') && typeof args.depth === 'number' && Number.isFinite(args.depth)) {
        const effective = bounded(args.depth, config.defaultDepth, config.maxDepth);
        if (effective !== args.depth) applied.depth_applied = effective;
    }
    return Object.keys(applied).length === 0 ? value : { ...value, ...applied } as T;
}
/**
 * Answer one tool call.
 * @param ctx - the plugin context.
 * @param config - the resolved plugin configuration.
 * @param args - the validated tool arguments.
 * @param exec - the tool-execution context.
 * @returns the canonical value for the requested operation.
 */
async function run(ctx: Context, config: ResolvedConfig, args: CodegraphToolArgs, exec: ToolExecution): Promise<CodegraphQueryValue> {
    // The implicit parameter map is an open object, so the host schema checks the types of known
    // fields but cannot reject an unknown field on its own. Never let a misspelled argument look
    // like it was applied: fail loudly before dispatch.
    const configOperation = args.operation === 'config';
    assertKnownArguments(args, configOperation ? CONFIG_ARGUMENT_NAMES : Object.keys(CODEGRAPH_PARAMETERS), configOperation ? 'the codegraph "config" operation' : 'the codegraph tool');
    const target = resolveToolTarget(ctx, args, exec);
    const root = target.projectPath;
    const holder: ScopeHolder = {};
    const callCtx = scopedToolContext(ctx, target, holder);
    const value = withAppliedBounds(await dispatch(callCtx, config, args, exec, target), args, config);
    const withScope = <T extends CodegraphQueryValue>(result: T): T => {
        const scope = holder.scope ?? unindexedScope(target);
        if (result.operation === 'overview') {
            const answerScope = result.scope as unknown;
            const legacy = result.symbol_scope ?? (typeof answerScope === 'string' ? answerScope : undefined);
            // The overview answer's own graph scope is authoritative; the holder is only a fallback for an
            // older answer that carried the former string symbol filter in this field.
            const resolved = typeof answerScope === 'object' && answerScope !== null
                ? answerScope
                : scope;
            return { ...result, ...legacy === undefined ? {} : { symbol_scope: legacy }, scope: resolved as CodegraphValueFor<'overview'>['scope'] } as T;
        }
        if ('scope' in result)
            return result;
        return { ...result, scope } as T;
    };
    // `status` already IS the freshness report; every other answer
    // carries the freshness of the graph that produced it, attached here so each operation cannot
    // forget it and the store's result vocabulary stays about the graph rather than about disk drift.
    const budgetLimits = {
        renderChars: config.outputBudgetRenderChars,
        jsonChars: config.outputBudgetJsonChars,
    };
    // `status` already IS the freshness report; every other answer carries the freshness of the graph
    // that produced it. Attachment happens before any presentation budget, so a cut can never erase it.
    const answer = value.operation === 'status'
        ? value
        : await withFreshness(callCtx, root, value, exec.signal, target);
    if (answer.operation === 'explain') {
        return applyExplainBrief(withScope(answer), {
            renderChars: config.explainBriefRenderChars,
            jsonChars: config.explainBriefJsonChars,
        });
    }
    if (answer.operation === 'review' && args.full !== true) {
        const brief = applyReviewBrief(withScope(answer), {
            renderChars: config.reviewBriefRenderChars,
            jsonChars: config.reviewBriefJsonChars,
        }, {
            symbolsPerFile: args.include_symbols === false
                ? 0
                : args.include_symbols === 'full' ? Number.MAX_SAFE_INTEGER : REVIEW_BRIEF_SYMBOLS_PER_FILE,
        });
        return applyOutputBudget(brief, budgetLimits);
    }
    // `full` still means "complete pre-brief detail", but it is a larger finite allowance rather
    // than an unbounded dump: every operation is kept inside the configured caps times the multiplier.
    return applyOutputBudget(withScope(answer), args.full === true ? fullOutputBudgetLimits(budgetLimits) : budgetLimits);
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
async function dispatch(ctx: Context, config: ResolvedConfig, args: CodegraphToolArgs, exec: ToolExecution, target: ToolTarget): Promise<CodegraphQueryValue> {
    const root = target.projectPath;
    const limit = bounded(args.limit, config.defaultLimit, config.maxLimit);
    const depth = bounded(args.depth, config.defaultDepth, config.maxDepth);
    const maxSourceFiles = bounded(args.max_source_files, Math.min(DEFAULT_SOURCE_FILES, config.maxSourceFiles), config.maxSourceFiles);
    const maxSourceChars = bounded(args.max_source_chars, Math.min(DEFAULT_SOURCE_CHARS, config.maxSourceChars), config.maxSourceChars);
    // Only `node`, `outline` and `symbol_at` show a docstring on their own; the other operations
    // return many symbols at once, where the prose repeats what the signature and source already say.
    const defaultDocstrings = args.operation === 'node' || args.operation === 'outline' || args.operation === 'symbol_at';
    const projection = {
        maxDocstringChars: config.maxDocstringChars,
        maxSignatureChars: config.maxSignatureChars,
        includeDocstrings: args.include_docstrings ?? defaultDocstrings,
    };
    const source = { maxLines: config.maxSourceLines, maxChars: config.maxSourceChars };
    const signal = exec.signal;
    switch (args.operation) {
        case 'search': {
            const result = await ctx.codegraph.query({
                operation: 'search',
                projectRoot: root,
                query: required(args, 'query'),
                ...args.path === undefined ? {} : { path: args.path },
                ...args.kind === undefined ? {} : { kind: args.kind },
                ...args.language === undefined ? {} : { language: args.language },
                limit,
            }, signal);
            return {
                operation: 'search',
                project_path: root,
                symbols: result.nodes.map(node => toSymbol(node, projection)),
                total: result.total,
                truncated: result.truncated,
            };
        }
        case 'node': {
            const result = await ctx.codegraph.query({
                operation: 'node',
                projectRoot: root,
                symbol: required(args, 'symbol'),
                ...args.path === undefined ? {} : { path: args.path },
                limit,
            }, signal);
            const symbol = result.node === null ? null : toSymbol(result.node, projection);
            const slice = args.include_code === true && result.node !== null
                ? await readSlice(ctx, sourceRootPath(target, result.node.rootId), result.node.filePath, result.node.startLine, result.node.endLine, source, signal)
                : undefined;
            const code = slice?.code ?? null;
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
                ...slice?.truncated === true && code !== null ? { code_truncated: true } : {},
            };
        }
        case 'callers':
        case 'callees': {
            const result = await ctx.codegraph.query({
                operation: args.operation,
                projectRoot: root,
                symbol: required(args, 'symbol'),
                ...args.path === undefined ? {} : { path: args.path },
                limit,
            }, signal);
            // Every call site shares one source budget for the whole answer, so a hub with hundreds of
            // callers cannot turn one query into a full-file dump. Callers point at the caller's file;
            // callees point at the subject's file, where the call expression itself lives.
            const budget = { remaining: config.maxSourceChars };
            const relations = [];
            for (const relation of result.relations) {
                const file = args.operation === 'callers' ? relation.node.filePath : result.subject?.filePath;
                const sourceRoot = args.operation === 'callers' ? relation.node.rootId : result.subject?.rootId;
                const snippet = await readSite(ctx, sourceRootPath(target, sourceRoot), file, relation.edge.line, budget, signal);
                relations.push(withSiteOmission(toRelation(relation, projection, snippet), snippet));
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
            };
        }
        case 'impact': {
            const result = await ctx.codegraph.query({
                operation: 'impact',
                projectRoot: root,
                symbol: required(args, 'symbol'),
                ...args.path === undefined ? {} : { path: args.path },
                depth,
                limit,
            }, signal);
            const budget = { remaining: config.maxSourceChars };
            const affected = [];
            for (const entry of result.entries) {
                const snippet = await readSite(ctx, sourceRootPath(target, entry.site?.rootId), entry.site?.file, entry.site?.line, budget, signal);
                affected.push(withSiteOmission(toAffected(entry, projection, snippet), snippet));
            }
            const productionCount = result.productionCount ?? affected.filter(entry => entry.is_test !== true).length;
            const testCount = result.testCount ?? affected.filter(entry => entry.is_test === true).length;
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
            };
        }
        case 'changed': {
            const workspaceGit = await collectWorkspaceChanged(ctx.get('subprocess'), target.roots
                .filter(item => target.selectedRootId === undefined || item.rootId === target.selectedRootId)
                .map(item => ({ rootId: item.rootId, rootLabel: item.label, path: item.path })), signal);
            const gitFiles = workspaceGit.some(item => item.available)
                ? workspaceGit.filter(item => item.available).flatMap(item => item.files.map(path => ({ rootId: item.rootId, path })))
                : undefined;
            const changedRequest: CodegraphChangedRequest = {
                operation: 'changed',
                projectRoot: root,
                ...gitFiles === undefined ? {} : { workspaceFiles: gitFiles, source: 'git' as const },
                ...args.path === undefined ? {} : { path: args.path },
                depth,
                limit,
            };
            const result = await ctx.codegraph.query(changedRequest, signal);
            const budget = { remaining: config.maxSourceChars };
            const affected = [];
            for (const entry of result.entries) {
                const snippet = await readSite(ctx, sourceRootPath(target, entry.site?.rootId), entry.site?.file, entry.site?.line, budget, signal);
                affected.push(withSiteOmission(toAffected(entry, projection, snippet), snippet));
            }
            const files = result.files.map(file => {
                const symbolsTotal = file.symbols.length;
                const symbols = args.include_symbols === false
                    ? []
                    : file.symbols.slice(0, args.include_symbols === 'full' ? symbolsTotal : DEFAULT_CHANGED_SYMBOLS);
                return {
                    ...rootStamp(file),
                    path: file.path,
                    indexed: file.indexed,
                    ...file.isTest === true ? { is_test: true } : {},
                    symbols: symbols.map(node => toSymbol(node, projection)),
                    symbols_total: symbolsTotal,
                    symbols_truncated: symbols.length < symbolsTotal,
                };
            });
            return {
                operation: 'changed',
                project_path: root,
                source: result.source,
                ...workspaceGit === undefined ? {} : { git_roots: workspaceGitView(workspaceGit) },
                files,
                affected,
                ambiguous: result.ambiguous ?? false,
                production_count: result.productionCount ?? affected.filter(entry => entry.is_test !== true).length,
                test_count: result.testCount ?? affected.filter(entry => entry.is_test === true).length,
                ...result.risk === undefined ? {} : { risk: toRiskView(result.risk) },
                total: result.total,
                truncated: result.truncated,
            };
        }
        case 'tests': {
            const result = await ctx.codegraph.query({
                operation: 'tests',
                projectRoot: root,
                symbol: required(args, 'symbol'),
                ...args.path === undefined ? {} : { path: args.path },
                depth,
                limit,
            }, signal);
            const budget = { remaining: config.maxSourceChars };
            const tests = [];
            for (const entry of result.tests) {
                const snippet = await readSite(ctx, sourceRootPath(target, entry.site?.rootId), entry.site?.file, entry.site?.line, budget, signal);
                tests.push(withSiteOmission(toAffected(entry, projection, snippet), snippet));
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
            };
        }
        case 'explain': {
            const explainLimit = bounded(args.limit, DEFAULT_EXPLAIN_LIMIT, config.maxLimit);
            const result = await ctx.codegraph.query({
                operation: 'explain',
                projectRoot: root,
                symbol: required(args, 'symbol'),
                ...args.path === undefined ? {} : { path: args.path },
                depth,
                limit: explainLimit,
            }, signal);
            // The subject is the one symbol whose docstring explains the briefing; its neighbours keep
            // the compact projection unless the caller explicitly opts into docstrings everywhere.
            const subjectProjection = { ...projection, includeDocstrings: args.include_docstrings ?? true };
            const detailProjection = { ...projection, includeDocstrings: args.include_docstrings === true };
            const testCallers = result.testCallers === null ? null : result.testCallers.map(relation => toRelation(relation, detailProjection));
            const testCallees = result.testCallees === null ? null : result.testCallees.map(relation => toRelation(relation, detailProjection));
            const tests = result.tests === null ? null : result.tests.map(entry => toAffected(entry, detailProjection));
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
                test_callers_total: result.testCallers === null ? null : result.testCallersTotal,
                test_callers_truncated: testCallers === null ? null : testCallers.length < (result.testCallersTotal ?? 0),
                callees: result.callees.map(relation => toRelation(relation, detailProjection)),
                callees_total: result.calleesTotal,
                callees_truncated: result.callees.length < result.calleesTotal,
                test_callees: testCallees,
                test_callees_total: result.testCallees === null ? null : result.testCalleesTotal,
                test_callees_truncated: testCallees === null ? null : testCallees.length < (result.testCalleesTotal ?? 0),
                tests,
                tests_total: result.testsTotal,
                tests_truncated: tests === null ? null : result.testsTruncated,
                ...result.risk === undefined ? {} : { risk: toRiskView(result.risk) },
            };
        }
        case 'trace': {
            const fromPath = args.from_path ?? args.path;
            const toPath = args.to_path ?? args.path;
            const result = await ctx.codegraph.query({
                operation: 'trace',
                projectRoot: root,
                from: required(args, 'from'),
                to: required(args, 'to'),
                ...fromPath === undefined ? {} : { fromPath },
                ...toPath === undefined ? {} : { toPath },
                maxDepth: depth,
                maxPaths: config.maxPaths,
            }, signal);
            const budget = { remaining: config.maxSourceChars };
            const paths = [];
            for (const path of result.paths) {
                const hops = [];
                for (const [index, hop] of path.entries()) {
                    // A hop after the first is reached by the previous hop's call expression, so its site
                    // lives in the previous declaration's file.
                    const previous = index === 0 ? undefined : path[index - 1];
                    const file = previous?.node.filePath;
                    const sourceRoot = previous?.node.rootId;
                    const snippet = await readSite(ctx, sourceRootPath(target, sourceRoot), file, hop.edge?.line, budget, signal);
                    hops.push(withSiteOmission(toHop(hop, projection, snippet), snippet));
                }
                paths.push(hops);
            }
            return {
                operation: 'trace',
                project_path: root,
                from: result.from === null ? null : toSymbol(result.from, projection),
                to: result.to === null ? null : toSymbol(result.to, projection),
                paths,
                paths_total: (result as typeof result & { readonly pathsTotal?: number }).pathsTotal ?? result.paths.length,
                paths_truncated: (result as typeof result & { readonly pathsTruncated?: boolean }).pathsTruncated === true,
                ambiguous: result.ambiguous ?? false,
                from_candidates: (result.fromCandidates ?? []).map(node => toSymbol(node, projection)),
                to_candidates: (result.toCandidates ?? []).map(node => toSymbol(node, projection)),
            };
        }
        case 'files': {
            const result = await ctx.codegraph.query({
                operation: 'files',
                projectRoot: root,
                ...args.path === undefined ? {} : { path: args.path },
                ...args.pattern === undefined ? {} : { pattern: args.pattern },
                limit,
            }, signal);
            return {
                operation: 'files',
                project_path: root,
                files: result.files.map(file => ({
                    ...rootStamp(file),
                    path: file.path,
                    language: file.language,
                    size: file.size,
                    symbol_count: file.nodeCount,
                    ...file.isTest === true ? { is_test: true } : {},
                })),
                ...result.issues === undefined ? {} : {
                    issues: result.issues.map(issue => ({
                        ...rootStamp(issue),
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
            };
        }
        case 'status': {
            const paths = readSidecarPaths(target.scope);
            const failure = readIndexFailureFileAt(paths);
            const lastFailure = failure === undefined ? {} : { last_failure: { failed_at: failure.failedAt, message: failure.message, source: failure.source } };
            const watchRecord = readWatchStateAt(paths);
            const watch = watchRecord === undefined || watchRecord.watching
                ? undefined
                : (watchRecord.code === undefined ? { degraded: true, at: watchRecord.at } : { degraded: true, code: watchRecord.code, at: watchRecord.at });
            const watchState = watch === undefined ? {} : { watch };
            const available = await ctx.codegraph.available(root, signal);
            if (!available) {
                return { operation: 'status', project_path: root, indexed: false, ...lastFailure, ...watchState };
            }
            const result = await ctx.codegraph.query({ operation: 'status', projectRoot: root }, signal);
            if (result.indexed === false) {
                return { operation: 'status', project_path: root, indexed: false, ...lastFailure, ...watchState };
            }
            const statusRecord = readIndexStatusAt(paths);
            const engine = statusRecord?.engine;
            const engineDiagnostics = statusRecord?.engineDiagnostics;
            const diagnosticsValue = engineDiagnostics === undefined ? {} : {
                engine_diagnostics: {
                    native_files: engineDiagnostics.nativeFiles,
                    declined_files: engineDiagnostics.declinedFiles,
                    fallback_files: engineDiagnostics.fallbackFiles,
                    fallback_reasons: engineDiagnostics.fallbackReasons.map(entry => ({ reason: entry.reason, count: entry.count })),
                },
            };
            const fileIssues = statusRecord?.fileIssues;
            const fileIssuesValue = fileIssues === undefined ? {} : {
                file_issues: {
                    items: fileIssues.items.map(issue => ({ root_id: issue.rootId, path: issue.path, reason: issue.reason, skipped: issue.skipped })),
                    total: fileIssues.total,
                    truncated: fileIssues.truncated,
                },
            };
            const lastBuild = statusRecord?.lastBuild;
            const lastBuildValue = lastBuild === undefined ? {} : {
                last_build: {
                    finished_at: lastBuild.finishedAt,
                    duration_ms: lastBuild.durationMs,
                    stages: {
                        walk_ms: lastBuild.stages.walkMs,
                        extract_ms: lastBuild.stages.extractMs,
                        resolve_ms: lastBuild.stages.resolveMs,
                        write_ms: lastBuild.stages.writeMs,
                    },
                    files: lastBuild.files,
                    nodes: lastBuild.nodes,
                    reused_files: lastBuild.reusedFiles,
                    native_files: lastBuild.nativeFiles,
                    declined_files: lastBuild.declinedFiles,
                },
            };
            return {
                operation: 'status',
                project_path: root,
                indexed: true,
                file_count: result.fileCount,
                symbol_count: result.nodeCount,
                edge_count: result.edgeCount,
                format_version: result.formatVersion,
                indexed_at: result.indexedAt,
                languages: result.languages.map(entry => ({ language: entry.language, file_count: entry.fileCount })),
                stale_file_count: result.staleFileCount,
                stale_file_count_truncated: result.staleFileCountTruncated,
                ...lastFailure,
                ...watchState,
                ...engine === undefined ? {} : { engine: engineValue(engine) },
                ...diagnosticsValue,
                ...fileIssuesValue,
                ...lastBuildValue,
                ...result.fileIssueCount === undefined ? {} : {
                    file_issue_count: result.fileIssueCount,
                    ...result.fileIssueCounts === undefined ? {} : { file_issue_counts: result.fileIssueCounts },
                },
            };
        }
        case 'outline': {
            const result = await ctx.codegraph.query({
                operation: 'outline',
                projectRoot: root,
                file: required(args, 'file'),
                limit,
            }, signal);
            return {
                operation: 'outline',
                project_path: root,
                file: result.file,
                symbols: result.nodes.map(node => toSymbol(node, projection)),
                total: result.total,
                truncated: result.truncated,
            };
        }
        case 'symbol_at': {
            const line = args.line;
            if (line === undefined || !Number.isInteger(line) || line < 1) {
                throw new CodegraphError('the codegraph "symbol_at" operation requires a positive integer "line"', 'CODEGRAPH_INVALID_REQUEST');
            }
            const column = args.column;
            if (column !== undefined && (!Number.isInteger(column) || column < 0)) {
                throw new CodegraphError('the codegraph "symbol_at" operation requires a non-negative integer "column"', 'CODEGRAPH_INVALID_REQUEST');
            }
            const file = required(args, 'file');
            const result = await ctx.codegraph.query({
                operation: 'symbol_at',
                projectRoot: root,
                file,
                line,
                ...column === undefined ? {} : { column },
            }, signal);
            const candidates = (result.candidates ?? []).map(node => toSymbol(node, projection));
            return {
                operation: 'symbol_at',
                project_path: root,
                file,
                line,
                symbol: result.symbol === null ? null : toSymbol(result.symbol, projection),
                ambiguous: result.ambiguous ?? false,
                candidates,
                candidates_total: candidates.length,
                candidates_truncated: false,
            };
        }
        case 'unresolved': {
            const result = await ctx.codegraph.query({
                operation: 'unresolved',
                projectRoot: root,
                ...args.path === undefined ? {} : { path: args.path },
                limit,
            }, signal);
            return {
                operation: 'unresolved',
                project_path: root,
                sites: result.sites.map(site => ({
                    ...rootStamp(site),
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
            };
        }
        case 'overview': {
            const result = await ctx.codegraph.query({
                operation: 'overview',
                projectRoot: root,
                ...args.include_tests === true ? { includeTests: true } : {},
                limit,
            }, signal);
            return {
                operation: 'overview',
                project_path: root,
                test_metadata: result.testMetadata,
                scope: outputScope(result.scope),
                symbol_scope: result.symbolScope,
                graph_files: result.graphFiles,
                graph_nodes: result.graphNodes,
                graph_edges: result.graphEdges,
                files: result.files,
                symbols: result.symbols,
                exported: result.exported,
                modules: result.modules.map(entry => ({
                    ...rootStamp(entry),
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
                    ...rootStamp(hub),
                    name: hub.name,
                    qualified_name: hub.qualifiedName,
                    kind: hub.kind,
                    path: hub.filePath,
                    line: hub.startLine,
                    exported: hub.exported,
                    ...hub.isTest === true ? { is_test: true } : {},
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
                ...result.root === undefined ? {} : { root: { root_id: result.root.rootId, root_label: result.root.rootLabel } },
                ...result.crossRootEdgesExcluded === undefined ? {} : { cross_root_edges_excluded: result.crossRootEdgesExcluded },
            };
        }
        case 'config': {
            for (const name of Object.keys(args)) {
                if (!['operation', 'project_path', 'root', 'key', 'path', 'limit'].includes(name)) {
                    throw new CodegraphError(`the codegraph "config" operation does not accept the argument "${name}"`, 'CODEGRAPH_INVALID_REQUEST');
                }
            }
            if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit <= 0)) {
                throw new CodegraphError('the codegraph "config" operation requires a positive integer "limit"', 'CODEGRAPH_INVALID_REQUEST');
            }
            const result = await ctx.codegraph.query({
                operation: 'config',
                projectRoot: root,
                ...args.key === undefined ? {} : { key: args.key },
                ...args.path === undefined ? {} : { path: args.path },
                limit,
            }, signal);
            return {
                operation: 'config',
                project_path: root,
                available: result.available,
                ...result.reason === undefined ? {} : { reason: result.reason },
                ...result.coverage === undefined ? {} : { coverage: result.coverage },
                ...result.key === undefined ? {} : { key: result.key },
                ...result.path === undefined ? {} : { path: result.path },
                sources: result.sources.map(source => ({
                    ...rootStamp(source),
                    path: source.path,
                    origins: source.origins.map(origin => ({
                        kind: origin.kind,
                        ...origin.declaredBy === undefined ? {} : {
                            declared_by: { path: origin.declaredBy.filePath, line: origin.declaredBy.line, column: origin.declaredBy.column },
                        },
                    })),
                    status: source.status,
                })),
                total_sources: result.totalSources,
                sources_truncated: result.sourcesTruncated,
                keys: result.keys.map(entry => ({
                    ...rootStamp(entry),
                    key: entry.key,
                    node: toSymbol(entry.node, projection),
                    definitions: entry.definitions.map(definition => ({
                        ...rootStamp(definition),
                        path: definition.filePath,
                        line: definition.line,
                        column: definition.column,
                        document: definition.document,
                        ...definition.fileProfile === undefined ? {} : { file_profile: definition.fileProfile },
                        ...definition.onProfile === undefined ? {} : { on_profile: [...definition.onProfile] },
                    })),
                    bindings: entry.bindings.map(binding => ({
                        ...rootStamp(binding),
                        source: toSymbol(binding.source, projection),
                        path: binding.filePath,
                        line: binding.line,
                        column: binding.column,
                        binding_kind: binding.bindingKind,
                        match: binding.match,
                        lookup: binding.lookup,
                    })),
                })),
                total_keys: result.totalKeys,
                truncated: result.truncated,
                unmatched_references: result.unmatchedReferences.map(reference => ({
                    ...rootStamp(reference),
                    source: toSymbol(reference.source, projection),
                    path: reference.filePath,
                    line: reference.line,
                    column: reference.column,
                    binding_kind: reference.bindingKind,
                    lookup: reference.lookup,
                })),
                total_unmatched_references: result.totalUnmatchedReferences,
                unmatched_references_truncated: result.unmatchedReferencesTruncated,
                gaps: result.gaps.map(gap => ({
                    ...rootStamp(gap),
                    kind: gap.kind,
                    ...gap.filePath === undefined ? {} : { path: gap.filePath },
                    ...gap.line === undefined ? {} : { line: gap.line },
                    ...gap.column === undefined ? {} : { column: gap.column },
                    detail: gap.detail,
                })),
                total_gaps: result.totalGaps,
                gaps_truncated: result.gapsTruncated,
            };
        }
        case 'mapping': {
            const result = await ctx.codegraph.query({
                operation: 'mapping',
                projectRoot: root,
                ...args.symbol === undefined ? {} : { symbol: args.symbol },
                ...args.database === undefined ? {} : { database: args.database },
                limit,
            }, signal);
            return {
                operation: 'mapping',
                project_path: root,
                ...result.symbol === undefined ? {} : { symbol: result.symbol },
                ...result.database === undefined ? {} : { database: result.database },
                tables: result.tables.map(table => ({
                    ...table.database === undefined ? {} : { database: table.database },
                    table: table.table,
                    entities: table.entities.map(entity => ({
                        ...rootStamp(entity),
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
                            ...rootStamp(field),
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
                    ...rootStamp(issue),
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
                    ...rootStamp(gap),
                    kind: gap.kind,
                    ...gap.database === undefined ? {} : { database: gap.database },
                    ...gap.dialect === undefined ? {} : { dialect: gap.dialect },
                    ...gap.filePath === undefined ? {} : { path: gap.filePath },
                    ...gap.line === undefined ? {} : { line: gap.line },
                    ...gap.symbol === undefined ? {} : { symbol: gap.symbol },
                    detail: gap.detail,
                })),
            };
        }
        case 'review': {
            const workspaceReview = await collectWorkspaceReview(ctx.get('subprocess'), target.roots
                .filter(item => target.selectedRootId === undefined || item.rootId === target.selectedRootId)
                .map(item => ({ rootId: item.rootId, rootLabel: item.label, path: item.path })), signal);
            if (!workspaceReview.some(entry => entry.available && entry.review !== undefined)) {
                return reviewFallback(ctx, config, args, root, projection, depth, limit, signal, 'git_unavailable', undefined, target, workspaceReview);
            }
            const allHunks = workspaceReview.flatMap(entry => entry.available && entry.review !== undefined
                ? [...entry.review.hunks]
                    .sort((a, b) => a.path.localeCompare(b.path, 'en') || a.newStart - b.newStart)
                    .map(hunk => ({ rootId: entry.rootId, rootLabel: entry.rootLabel, hunk }))
                : []);
            const allSkipped = workspaceReview.flatMap(entry => entry.available && entry.review !== undefined
                ? [...entry.review.skipped]
                    .sort((a, b) => a.path.localeCompare(b.path, 'en'))
                    .map(skip => ({ ...skip, rootId: entry.rootId, rootLabel: entry.rootLabel }))
                : []);
            const allUntracked = workspaceReview.flatMap(entry => entry.available && entry.review !== undefined
                ? entry.review.untracked.map(p => ({ rootId: entry.rootId, rootLabel: entry.rootLabel, path: p }))
                : []);
            const scopedHunks = allHunks.filter(entry => inReviewPath(entry.hunk.path, args.path));
            const scopedSkipped = allSkipped.filter(skip => inReviewPath(skip.path, args.path));
            const scopedUntracked = allUntracked.filter(entry => inReviewPath(entry.path, args.path));
            if (allHunks.length === 0) {
                const reason: ReviewFallbackReason = allSkipped.length === 0 && allUntracked.length === 0 ? 'empty_diff' : 'no_hunks';
                const paths = [...new Set([...scopedSkipped.map(skip => skip.path), ...scopedUntracked.map(entry => entry.path)])];
                return reviewFallback(ctx, config, args, root, projection, depth, limit, signal, reason, {
                    paths: reason === 'empty_diff' ? [] : paths,
                    skipped: scopedSkipped,
                    untracked: scopedUntracked.map(entry => target.roots.length <= 1 || entry.rootId === undefined ? entry.path : `${entry.rootLabel}:${entry.path}`),
                }, target, workspaceReview);
            }
            const keptHunks = scopedHunks.slice(0, limit);
            // Hunks and call-site snippets draw from one total source allowance, but neither may starve
            // the other: reserve up to half (bounded by one site's cap) for call sites, let hunks spend
            // only the rest, then return the reserve so call sites get whatever hunks left plus the reserve.
            const totalSourceChars = Math.max(0, config.maxTotalSourceChars);
            const callSiteReserve = Math.min(Math.floor(totalSourceChars / 2), config.maxSourceChars);
            const budget = { remaining: totalSourceChars - callSiteReserve };
            const hunks: CodegraphValueFor<'review'>['hunks'][number][] = [];
            for (const entry of keptHunks) {
                const hunk = entry.hunk;
                const base = {
                    path: hunk.path,
                    old_start: hunk.oldStart,
                    old_lines: hunk.oldLines,
                    new_start: hunk.newStart,
                    new_lines: hunk.newLines,
                    ...entry.rootId === undefined ? {} : { root_id: entry.rootId },
                    ...entry.rootLabel === undefined ? {} : { root_label: entry.rootLabel },
                };
                if (hunk.newLines === 0) {
                    hunks.push({ ...base, source_omitted: 'deletion_only' });
                    continue;
                }
                if (budget.remaining <= 0) {
                    hunks.push({ ...base, source_omitted: 'budget' });
                    continue;
                }
                const slice = await readSlice(ctx, sourceRootPath(target, entry.rootId), hunk.path, hunk.newStart, hunk.newStart + hunk.newLines - 1, {
                    maxLines: source.maxLines,
                    maxChars: Math.min(source.maxChars, budget.remaining),
                }, signal);
                if (slice.code === null) {
                    hunks.push({ ...base, source_omitted: 'unreadable' });
                    continue;
                }
                budget.remaining -= slice.code.length;
                hunks.push({
                    ...base,
                    code: slice.code,
                    // readSlice sets startLine whenever code is non-null, which the branch above guarantees.
                    ...slice.startLine === undefined ? {} : { code_start_line: slice.startLine },
                    ...slice.truncated ? { code_truncated: true } : {},
                });
            }
            budget.remaining += callSiteReserve;
            const requestFiles = workspaceReview.flatMap(entry => entry.available && entry.review !== undefined
                ? entry.review.files
                    .filter(file => inReviewPath(file.path, args.path))
                    .map(file => ({ rootId: entry.rootId, path: file.path, spans: file.spans.map(span => ({ start: span.start, end: span.end })) }))
                : []);
            const reviewRequest: CodegraphReviewRequest = {
                operation: 'review',
                projectRoot: root,
                workspaceFiles: requestFiles,
                ...args.path === undefined ? {} : { path: args.path },
                depth,
                limit,
            };
            const result = await ctx.codegraph.query(reviewRequest, signal);
            const files = result.files.map(file => {
                const symbolsTotal = file.symbols.length;
                const symbols = args.include_symbols === false
                    ? []
                    : file.symbols.slice(0, args.include_symbols === 'full' ? symbolsTotal : DEFAULT_CHANGED_SYMBOLS);
                return {
                    ...rootStamp(file),
                    path: file.path,
                    indexed: file.indexed,
                    ...file.isTest === true ? { is_test: true } : {},
                    symbols: symbols.map(node => toSymbol(node, projection)),
                    symbols_total: symbolsTotal,
                    symbols_truncated: symbols.length < symbolsTotal,
                    spans: file.spans.map(span => ({ start: span.start, end: span.end })),
                };
            });
            const affected = [];
            for (const entry of result.entries) {
                const snippet = await readSite(ctx, sourceRootPath(target, entry.site?.rootId), entry.site?.file, entry.site?.line, budget, signal);
                affected.push(withSiteOmission(toAffected(entry, projection, snippet), snippet));
            }
            const tests = [];
            for (const entry of result.tests) {
                const snippet = await readSite(ctx, sourceRootPath(target, entry.site?.rootId), entry.site?.file, entry.site?.line, budget, signal);
                tests.push(withSiteOmission(toAffected(entry, projection, snippet), snippet));
            }
            const skipped = scopedSkipped.slice(0, REVIEW_LIST_CAP).map(skip => ({
                path: skip.path,
                reason: skip.reason,
                ...skip.rootId === undefined ? {} : { root_id: skip.rootId },
                ...skip.rootLabel === undefined ? {} : { root_label: skip.rootLabel },
            }));
            const untrackedPaths = scopedUntracked.map(entry => target.roots.length <= 1 || entry.rootId === undefined ? entry.path : `${entry.rootLabel}:${entry.path}`);
            const untracked = untrackedPaths.slice(0, REVIEW_LIST_CAP);
            return {
                operation: 'review',
                project_path: root,
                mode: 'hunks',
                source: 'git',
                git_roots: workspaceReviewGitView(workspaceReview),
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
            };
        }
        case 'explore': {
            const result = await ctx.codegraph.query({
                operation: 'search',
                projectRoot: root,
                query: required(args, 'query'),
                ...args.path === undefined ? {} : { path: args.path },
                ...args.kind === undefined ? {} : { kind: args.kind },
                ...args.language === undefined ? {} : { language: args.language },
                limit,
            }, signal);
            const declarations = declarationsOnly(result.nodes);
            const filesTotal = countFiles(declarations);
            const groups = groupByFile(declarations, maxSourceFiles);
            const budget = { remaining: config.maxTotalSourceChars };
            const options = {
                includeTests: args.include_tests === true,
                includeGenerated: args.include_generated === true,
                budget,
            };
            const files = [];
            for (const group of groups) {
                files.push(await explored(ctx, target, group, projection, { ...source, maxChars: maxSourceChars }, options, signal));
            }
            return {
                operation: 'explore',
                project_path: root,
                files,
                files_total: filesTotal,
                files_truncated: groups.length < filesTotal,
                total: result.total,
                truncated: result.truncated || groups.length < filesTotal,
            };
        }
        case 'context': {
            const task = required(args, 'task');
            const terms = taskTerms(task, config.maxContextTerms, config.contextSynonyms);
            const searched = await Promise.all(terms.map(term => ctx.codegraph.query({
                operation: 'search',
                projectRoot: root,
                query: term,
                ...args.path === undefined ? {} : { path: args.path },
                limit,
            }, signal)));
            const merged = mergeByHits(searched.map(result => declarationsOnly(result.nodes)), Number.MAX_SAFE_INTEGER);
            const ranked = merged.slice(0, limit).map(scored => scored.node);
            const related = await relatedTo(ctx, root, ranked, limit, maxSourceFiles, signal);
            const filesTotal = countFiles(ranked);
            const groups = groupByFile(ranked, maxSourceFiles);
            const budget = { remaining: config.maxTotalSourceChars };
            const options = {
                includeTests: args.include_tests === true,
                includeGenerated: args.include_generated === true,
                budget,
            };
            const files = [];
            for (const group of groups) {
                files.push(await explored(ctx, target, group, projection, { ...source, maxChars: maxSourceChars }, options, signal));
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
            };
        }
        /* v8 ignore next -- exhaustive over the parameter schema's closed operation enum; unreachable. */
        default:
            return assertNever(args.operation, 'tool-codegraph operation');
    }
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
 * @returns the site snippet, or undefined when the edge carried no location. A missing snippet is
 * explicitly marked `site_code_omitted: 'output_budget'` when the allowance is spent and
 * `'unreadable'` when the file or line could not be read.
 */
type SiteCodeOmission = 'output_budget' | 'unreadable';
type SiteSnippetWithOmission = SiteSnippet & { readonly site_code_omitted?: SiteCodeOmission };
/**
 * Carry the local omission marker onto a projected relation/affected/hop view. Projection takes only
 * the read snippet, so the explicit budget/unreadable reason is attached here at the tool boundary.
 */
function withSiteOmission<T extends object>(view: T, snippet: SiteSnippetWithOmission | undefined): T & { readonly site_code_omitted?: SiteCodeOmission } {
    if (snippet?.site_code_omitted === undefined)
        return view;
    return { ...view, site_code_omitted: snippet.site_code_omitted };
}
async function readSite(ctx: Context, root: string, filePath: string | undefined, line: number | undefined, budget: { remaining: number }, signal?: AbortSignal): Promise<SiteSnippetWithOmission | undefined> {
    if (line === undefined || filePath === undefined)
        return undefined;
    if (budget.remaining <= 0)
        return { site_path: filePath, site_code_omitted: 'output_budget' };
    const slice = await readSlice(ctx, root, filePath, line, line, { maxLines: 1, maxChars: budget.remaining }, signal);
    if (slice.code === null)
        return { site_path: filePath, site_code_omitted: 'unreadable' };
    budget.remaining -= slice.code.length;
    return {
        site_path: filePath,
        site_code: slice.code,
        ...slice.truncated ? { site_code_truncated: true } : {},
    };
}
/** Indexing runs currently replacing the graph under each project root, keyed by run token. */
const rebuildsInFlight = new Map<string, Set<symbol>>();
/**
 * Mark one indexing run for a root as in flight. The returned end is idempotent, so a finally block
 * and a catch path can both call it without double-decrementing.
 * @param root - the project root being indexed.
 * @returns the function that clears this run's mark.
 */
function beginRebuild(root: string): () => void {
    const token = Symbol('rebuild');
    const running = rebuildsInFlight.get(root) ?? new Set();
    running.add(token);
    rebuildsInFlight.set(root, running);
    return () => {
        running.delete(token);
        if (running.size === 0)
            rebuildsInFlight.delete(root);
    };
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
async function withFreshness(ctx: Context, root: string, value: CodegraphQueryValue, signal: AbortSignal | undefined, target: ToolTarget): Promise<CodegraphQueryValue> {
    let state;
    try {
        if (await ctx.codegraph.available(root, signal)) {
            const result = await ctx.codegraph.query({ operation: 'status', projectRoot: root }, signal);
            state = {
                indexedAt: result.indexedAt,
                staleFileCount: result.staleFileCount,
                staleFileCountTruncated: result.staleFileCountTruncated,
            };
        }
    }
    catch {
        state = undefined;
    }
    const rebuildKey = target.scope.graphId;
    const rebuilding = (rebuildsInFlight.get(rebuildKey)?.size ?? 0) > 0;
    if (state === undefined && !rebuilding)
        return value;
    const watch = readWatchStateAt(workspaceGraphPaths(target.scope.storeDir, target.scope.graphId));
    const liveRebuild = watch === undefined || watch.watching;
    // A healthy graph is the common case and its freshness says nothing the answer does not already
    // assume. Warnings still travel with the value whenever a rebuild is pending, files drifted, or
    // watching stopped; only the all-clear envelope is dropped.
    if (state !== undefined && state.staleFileCount === 0 && !state.staleFileCountTruncated && !rebuilding && liveRebuild) {
        return value;
    }
    const freshness = {
        indexed_at: state?.indexedAt ?? null,
        stale_files: state?.staleFileCount ?? 0,
        stale_files_truncated: state?.staleFileCountTruncated ?? false,
        rebuilding,
        live_rebuild: liveRebuild,
    };
    return { ...value, freshness } as CodegraphQueryValue;
}
/** How many distinct files a ranked result set spans. */
function countFiles(nodes: readonly { filePath: string }[]): number {
    return new Set(nodes.map(node => node.filePath)).size;
}
/** Whether a project-relative path is inside the review's optional path scope. */
function inReviewPath(path: string, scope: string | undefined): boolean {
    if (scope === undefined)
        return true;
    const normalized = scope.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return normalized === '' || path === normalized || path.startsWith(`${normalized}/`);
}
/**
 * Fall back to the existing changed semantics when git or the hunk parser cannot supply a precise
 * diff. The answer says `mode: changed` and names the reason, so a caller never mistakes it for a
 * hunk-matched review. Known skipped/untracked lists are preserved and capped with totals; when git
 * itself is unavailable those lists are unknown (null), not empty.
 */
type ReviewFallbackReason = 'git_unavailable' | 'empty_diff' | 'no_hunks';
interface ReviewKnown {
    readonly paths?: readonly string[];
    readonly skipped?: readonly (GitReviewSkip & { readonly rootId?: string; readonly rootLabel?: string })[];
    readonly untracked?: readonly string[];
}
async function reviewFallback(ctx: Context, config: ResolvedConfig, args: CodegraphToolArgs, root: string, projection: ProjectionLimits, depth: number, limit: number, signal: AbortSignal | undefined, reason: ReviewFallbackReason, known: ReviewKnown | undefined, target: ToolTarget, workspaceReview: readonly WorkspaceGitReview[] | undefined): Promise<CodegraphValueFor<'review'>> {
    const changedRoots = workspaceReview === undefined
        ? target.roots
            .filter(item => target.selectedRootId === undefined || item.rootId === target.selectedRootId)
            .map(item => ({ rootId: item.rootId, rootLabel: item.label, path: item.path }))
        : workspaceReview.map(entry => ({ rootId: entry.rootId, rootLabel: entry.rootLabel, path: entry.path }));
    const changed = workspaceReview === undefined
        ? await collectWorkspaceChanged(ctx.get('subprocess'), changedRoots, signal)
        : workspaceReview.map(entry => ({
            rootId: entry.rootId,
            rootLabel: entry.rootLabel,
            path: entry.path,
            available: entry.available,
            ...entry.reason === undefined ? {} : { reason: entry.reason },
            files: entry.review === undefined ? [] : [...new Set([
                ...entry.review.files.map(file => file.path),
                ...entry.review.skipped.map(skip => skip.path),
                ...entry.review.untracked,
            ])].sort((a, b) => a.localeCompare(b, 'en')),
        }));
    const workspaceFiles = changed.some(entry => entry.available)
        ? changed.filter(entry => entry.available).flatMap(entry => entry.files.map(path => ({ rootId: entry.rootId, path })))
        : undefined;
    const result = await ctx.codegraph.query({
        operation: 'changed',
        projectRoot: root,
        ...workspaceFiles === undefined ? {} : { workspaceFiles, source: 'git' },
        ...args.path === undefined ? {} : { path: args.path },
        depth,
        limit,
    }, signal);
    const budget = { remaining: config.maxSourceChars };
    const affected = [];
    for (const entry of result.entries) {
        const snippet = await readSite(ctx, sourceRootPath(target, entry.site?.rootId), entry.site?.file, entry.site?.line, budget, signal);
        affected.push(withSiteOmission(toAffected(entry, projection, snippet), snippet));
    }
    const files = result.files.filter(file => inReviewPath(file.path, args.path)).map(file => {
        const symbolsTotal = file.symbols.length;
        const symbols = args.include_symbols === false
            ? []
            : file.symbols.slice(0, args.include_symbols === 'full' ? symbolsTotal : DEFAULT_CHANGED_SYMBOLS);
        return {
            ...rootStamp(file),
            path: file.path,
            indexed: file.indexed,
            ...file.isTest === true ? { is_test: true } : {},
            symbols: symbols.map(node => toSymbol(node, projection)),
            symbols_total: symbolsTotal,
            symbols_truncated: symbols.length < symbolsTotal,
            spans: [],
        };
    });
    const skippedAll = known?.skipped ?? [];
    const untrackedAll = known?.untracked ?? [];
    const skipped = skippedAll.slice(0, REVIEW_LIST_CAP).map(skip => ({
        path: skip.path,
        reason: skip.reason,
        ...rootStamp({ ...skip.rootId === undefined ? {} : { rootId: skip.rootId }, ...skip.rootLabel === undefined ? {} : { rootLabel: skip.rootLabel } }),
    }));
    const untracked = untrackedAll.slice(0, REVIEW_LIST_CAP);
    const symbolsTotal = files.reduce((sum, file) => sum + file.symbols_total, 0);
    return {
        operation: 'review',
        project_path: root,
        mode: 'changed',
        fallback_reason: reason,
        source: result.source,
        ...workspaceReview === undefined ? {} : { git_roots: workspaceReviewGitView(workspaceReview) },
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
    };
}
/**
 * Read one file group's source and pair it with the declarations that selected it.
 *
 * Test files and generated or vendored paths are omitted by default so the budget buys the code
 * the reader owns; both are opt-in per call. When the shared budget is spent, the file and its
 * symbols stay in the answer with `source_omitted: 'budget'`, never an empty code string.
 */
async function explored(ctx: Context, target: ToolTarget, group: FileGroup, projection: ProjectionLimits, source: SourceLimits, options: { includeTests: boolean; includeGenerated: boolean; budget: { remaining: number } }, signal: AbortSignal | undefined): Promise<CodegraphValueFor<'context'>['files'][number]> {
    const view = {
        ...rootStamp({ ...group.rootId === undefined ? {} : { rootId: group.rootId }, ...group.rootLabel === undefined ? {} : { rootLabel: group.rootLabel } }),
        path: group.path,
        symbols: group.nodes.map(node => toSymbol(node, projection)),
    };
    if (group.nodes.some(node => node.isTest === true) && !options.includeTests) {
        return { ...view, code: null, truncated: false, source_omitted: 'test' };
    }
    if (isGeneratedPath(group.path) && !options.includeGenerated) {
        return { ...view, code: null, truncated: false, source_omitted: 'generated' };
    }
    if (options.budget.remaining <= 0) {
        return { ...view, code: null, truncated: false, source_omitted: 'budget' };
    }
    const slice = await readSlice(ctx, sourceRootPath(target, group.rootId), group.path, group.startLine, group.endLine, { ...source, maxChars: Math.min(source.maxChars, options.budget.remaining) }, signal);
    if (slice.code !== null)
        options.budget.remaining -= slice.code.length;
    return {
        ...view,
        code: slice.code,
        ...slice.startLine === undefined ? {} : { code_start_line: slice.startLine },
        truncated: slice.truncated,
    };
}
/**
 * Callers and callees of the highest-ranked declarations a task matched.
 *
 * Only the top declarations are expanded: a task's context is the neighbourhood of what it is about,
 * and querying every match's relations would spend the result budget on the tail of the ranking.
 * @param ctx - the plugin context.
 * @param root - the project root.
 * @param ranked - the task's matched declarations, most relevant first.
 * @param limit - the caller's result limit, already clamped to the configured range; each relation query and the merged list use it.
 * @param maxSourceFiles - how many top declarations have their relations expanded.
 * @param signal - aborts the queries.
 * @returns the merged relations.
 */
async function relatedTo(ctx: Context, root: string, ranked: readonly CodegraphNode[], limit: number, maxSourceFiles: number, signal: AbortSignal | undefined): Promise<CodegraphRelation[]> {
    const seeds = ranked.slice(0, maxSourceFiles);
    const operations = ['callers', 'callees'] as const;
    const batches = await Promise.all(seeds.flatMap(node => operations.map(async operation => (await ctx.codegraph.query({
        operation,
        projectRoot: root,
        symbol: node.qualifiedName,
        limit,
    }, signal)).relations)));
    return mergeRelations(batches, limit);
}
/** Reject a non-positive-integer config value at load, so misconfiguration fails loud. */
function assertPositiveInteger(field: string, value: number): void {
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`tool-codegraph: ${field} must be a positive integer`);
    }
}
/** Reject a timer value Node would clamp instead of scheduling as configured. */
function assertTimer(field: string, value: number): void {
    if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
        throw new Error(`tool-codegraph: ${field} must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`);
    }
}
//# sourceMappingURL=index.js.map
