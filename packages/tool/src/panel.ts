/**
 * Host-side HTTP routes behind the session composer's code-graph status entry.
 *
 * Why the tool package owns them: the entry shows the very state this package already reads for its
 * prompt section (the `status.json` sidecar, via `readIndexStatus`) and triggers the very indexer the
 * model-facing tool calls (`ctx.codegraph.index`). A separate host package would have to duplicate
 * that knowledge; here the routes add only a browser-facing entry point, never a second source of
 * truth.
 *
 * The table is deliberately tiny and fixed. `root` is the only browser-supplied input: the composer
 * entry sends the active session's workspace, never a typed path. The route still validates the
 * value and reads only paths derived by `graphPaths(root)`; no caller-supplied filename ever reaches
 * `join`, which keeps "show me this workspace's status" from becoming an arbitrary-file-read
 * primitive.
 *
 * Both routes are registered through conditional injection (`ctx.inject(['webServer'], …)`): a host
 * profile without the web server is a normal deployment, not an error, and losing the composer
 * entry must not hide the model-facing tools that share this plugin's `apply`.
 * @module @jktantan/dsh-plugin-codegraph-tool/panel
 */

import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveWorkspaceStoreDir, rootId, rootLabels, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type {
  CodegraphScope, CodegraphScopeInfo, IndexFailureFile, IndexStatusFile, IndexWatchStateFile,
} from '@jktantan/dsh-plugin-codegraph-service'
import type { SessionScopeInput, SessionScopeResolution } from '@jktantan/dsh-plugin-codegraph-service'
import { readIndexFailureFileAt, readIndexStatusAt, readWatchStateAt } from './status-hint.ts'
import type { ToolActivitySummary, ToolActivityTracker } from './activity.ts'

/** Path prefix every panel route lives under. The browser client hardcodes the same string. */
export const PANEL_ROUTE_PREFIX = '/dsh-plugin-codegraph/api'

/**
 * Largest request body accepted by `reindex`, in bytes.
 *
 * The only body this API accepts is one JSON object with a single path string, so 64 KiB is already
 * two orders of magnitude past the contract. The cap exists so a browser (or anything else reaching
 * the port) cannot make the host buffer an unbounded request.
 */
const MAX_BODY_BYTES = 64 * 1024

/** The panel's slice of the plugin configuration. */
export interface PanelConfig {
  /** Register the routes (default true at the plugin's own schema layer). */
  readonly panel?: boolean
}

/**
 * The request face of a route handler, declared structurally.
 *
 * `@deepseek-ai/dsh-host-webserver` is not a dependency of this package: the service may be absent,
 * and importing its types would tie the install to a host package this plugin is written to live
 * without. In practice the handler receives node's `IncomingMessage`; only these members are read.
 */
export interface PanelRequest {
  /** Origin-form request target, query included (node always supplies it for http). */
  readonly url?: string
  /** HTTP method; node always supplies it. */
  readonly method?: string
  /** Body chunks, used only by `reindex`. */
  [Symbol.asyncIterator](): AsyncIterator<Buffer | string>
}

/**
 * The response face of a route handler, declared structurally for the same reason as
 * {@link PanelRequest}. In practice this is node's `ServerResponse`.
 */
export interface PanelResponse {
  /** HTTP status the handler sets before writing the body. */
  statusCode: number
  /**
   * Set one response header.
   * @param name - header name.
   * @param value - header value.
   */
  setHeader(name: string, value: string): void
  /**
   * End the response.
   * @param body - complete response body.
   */
  end(body?: string): void
}

/** One route registration, as the web server's route table takes it. */
export interface PanelRoute {
  /** Prefix matching: every path under {@link PANEL_ROUTE_PREFIX} reaches {@link handler}. */
  readonly kind: 'prefix'
  /** The claimed path prefix. */
  readonly path: string
  /**
   * Own the full request/response lifecycle.
   * @param req - the incoming request.
   * @param res - the response to write.
   */
  readonly handler: (req: PanelRequest, res: PanelResponse) => void | Promise<void>
}

/** The web server's registration surface, declared structurally. */
export interface PanelWebServer {
  /**
   * Claim one named route.
   * @param route - kind, path, and handler.
   * @returns the disposer removing the registration.
   */
  register(route: PanelRoute): () => void
}

/** A `GET /state` answer: the workspace's last indexing summary, verbatim. */
export interface PanelStateResponse {
  /** This answer carries data. */
  readonly ok: true
  /** The workspace this answer describes, echoed back so the client can name its source. */
  readonly root: string
  /**
   * The persisted summary, returned as-is so the client renders what the indexer wrote. When the
   * indexer recorded a language breakdown the sidecar includes the optional `languages`, so the
   * client renders that row; when it is absent the client omits the row rather than showing an
   * empty label. This route only performs a fixed relative-path file read.
   */
  readonly status: IndexStatusFile
  /**
   * Files the store found modified or missing since the index was built, or `null` when no store
   * could answer. `null` is deliberately distinct from `0`: an unavailable freshness check must not
   * be rendered as "up to date".
   */
  readonly staleFileCount: number | null
  /** Whether {@link staleFileCount} is a lower bound because the store stopped checking early. */
  readonly staleFileCountTruncated: boolean
  /** The newest recorded indexing failure, or `null` when there is no trustworthy failure record. */
  readonly failure: IndexFailureFile | null
}

/**
 * A `GET /state?sessionId=…` answer for a session bound to a multi-root workspace graph. Unlike the
 * single-root response this can describe an index that does not exist yet (`indexed:false`), so the
 * panel can offer a first build without inventing counts.
 */
export interface PanelWorkspaceStateResponse {
  /** This answer carries data. */
  readonly ok: true
  /** The session's primary root, echoed only after the session itself was authorized. */
  readonly root: string
  /** The resolved graph scope, one coverage entry per root. */
  readonly scope: CodegraphScopeInfo
  /** Whether a unified graph exists for the scope. */
  readonly indexed: boolean
  /**
   * Whether a build for this graph is running or waiting for its automatic concurrency slot.
   * While true the panel shows the building state, and {@link failure} only describes an older run.
   */
  readonly building?: boolean
  /** The persisted summary, or `null` before the first build. */
  readonly status: IndexStatusFile | null
  /** Files the store found modified or missing, or `null` when freshness is unknown. */
  readonly staleFileCount: number | null
  /** Whether the stale count is a lower bound. */
  readonly staleFileCountTruncated: boolean
  /** The newest recorded indexing failure, or `null`. */
  readonly failure: IndexFailureFile | null
  /** Watch state when the graph is being watched, or `null`. */
  readonly watch: IndexWatchStateFile | null
  /**
   * Actual model-facing tool invocations recorded for this session. Present on session-scoped
   * responses when the plugin supplied its tracker; absent on explicit-root requests, which have no
   * session. Counts include zero so the dashboard can prove no call happened in this session.
   */
  readonly activity?: ToolActivitySummary
}

/** A `POST /reindex` answer: one indexing run finished. */
export interface PanelReindexResponse {
  /** The rebuild finished. */
  readonly ok: true
  /** One line naming what the run wrote. */
  readonly message: string
  /** Stable identifier clients use to render {@link message} in their own UI language. */
  readonly messageKey: 'panel.reindexSuccess'
  /** Counts substituted into the localized success template. */
  readonly messageParams: Readonly<{ files: number; nodes: number }>
}

/** Why a workspace has no readable index summary. */
export type PanelStateFailureReason = 'missing' | 'legacy' | 'unreadable'

/**
 * Stable identifiers for the browser-facing panel messages.
 *
 * The older `message` field stays in Chinese for existing clients. New clients prefer this key
 * over that legacy sentence, so the same server reply can render in either UI language.
 */
export type PanelMessageKey =
  | 'panel.unknownEndpoint'
  | 'panel.requestFailed'
  | 'panel.invalidRoot'
  | 'panel.sessionUnavailable'
  | 'panel.sessionTooLarge'
  | 'panel.rootSessionConflict'
  | 'panel.stateUnreadable'
  | 'panel.stateLegacy'
  | 'panel.stateMissing'
  | 'panel.reindexBusy'
  | 'panel.reindexSuccess'
  | 'panel.reindexFailed'
  | 'panel.bodyTooLarge'
  | 'panel.bodyInvalidJson'

/** Scalar values substituted into a localized message template. */
export type PanelMessageParams = Readonly<Record<string, string | number>>

/** The answer every failed route call carries, whatever its HTTP status. */
export interface PanelErrorResponse {
  /** No data accompanies this answer. */
  readonly ok: false
  /** The workspace this answer is about, when the route could resolve one. */
  readonly root?: string
  /** One line the panel shows verbatim. */
  readonly message: string
  /**
   * Stable localization identifier for the primary sentence. Absent on an older server; the client
   * then falls back to {@link message}.
   */
  readonly messageKey?: PanelMessageKey
  /** Counts or values substituted into the localized template, when it has placeholders. */
  readonly messageParams?: PanelMessageParams
  /**
   * Raw error text for an unexpected failure. Diagnostics deliberately stay untranslated so the
   * underlying cause is not lost; clients show them below the localized primary sentence.
   */
  readonly diagnostic?: string
  /**
  * The state failure this answer describes. `missing` and `legacy` both render as "not built" and
   * offer a first build; `unreadable` renders as a failure the user can retry. Absent on answers
   * that are not about a workspace's index (bad input, unknown route).
   */
  readonly reason?: PanelStateFailureReason
  /** The newest recorded indexing failure for the workspace, when the route reached that point. */
  readonly failure?: IndexFailureFile | null
}

/** Any JSON body these routes can write. */
type PanelBody = PanelWorkspaceStateResponse | PanelReindexResponse | PanelErrorResponse

/** One route's decision: an HTTP status plus the JSON body describing it. */
interface RouteResult {
  /** HTTP status to send. */
  readonly code: number
  /** JSON body to send. */
  readonly body: PanelBody
}

/** What reading a request body produced. */
type BodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string; readonly messageKey: 'panel.bodyTooLarge' | 'panel.bodyInvalidJson' }

/** Workspaces with an indexing run in flight, so a second click cannot start a parallel rebuild. */
const activeReindexes = new Set<string>()

/**
 * Register the panel's HTTP routes when the host composition provides a web server.
 *
 * Returns nothing on purpose: the registration is a lifecycle effect that the plugin's fiber disposes,
 * and a profile without the service simply never runs the callback. The try/catch is defence for an
 * exotic context whose `inject` rejects synchronously; the panel is optional, so it must never fail
 * plugin startup.
 * @param ctx - the plugin context (must carry `codegraph`; `webServer` is optional).
 * @param config - the resolved plugin configuration.
 */
export function registerPanelRoutes(ctx: Context, config: PanelConfig, activity?: ToolActivityTracker): void {
  if (config.panel === false) return
  try {
    ctx.inject(['webServer'], child => {
      const webServer = (child as Context & { webServer: PanelWebServer }).webServer
      child.effect(
        () => webServer.register({
          kind: 'prefix',
          path: PANEL_ROUTE_PREFIX,
          handler: (req, res) => handleRequest(ctx, req, res, activity),
        }),
        'codegraph: composer status api',
      )
    })
  } catch (error) {
    console.warn('[codegraph] webServer service unavailable; the composer status entry cannot load its data:', error)
  }
}

/**
 * Answer one request routed under the panel prefix.
 *
 * A thrown handler becomes a 400 from the web server itself with no body the client can render, so
 * every failure this module can foresee is turned into its own JSON answer here; the catch-all only
 * covers a malformed request target or a defect, and exists so the client still gets the `ok:false`
 * shape it knows how to display.
 * @param ctx - the plugin context carrying `codegraph`.
 * @param req - the incoming request.
 * @param res - the response to write.
 * @returns settles once the response is written.
 */
async function handleRequest(ctx: Context, req: PanelRequest, res: PanelResponse, activity?: ToolActivityTracker): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // Trailing slashes are tolerated so `/state/` and `/state` are the same route; the client never
    // sends one, but a hand-typed probe might.
    const route = url.pathname.slice(PANEL_ROUTE_PREFIX.length).replace(/\/+$/u, '')
    const method = (req.method ?? 'GET').toUpperCase()
    if (route === '/state' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId')
      if (sessionId !== null) {
        // A session-scoped request is authorized by the session itself (its live pin, or a live agent
        // resolved now). Client-supplied roots are ignored so a crafted root cannot redirect it.
        const target = resolvePanelSession(ctx, sessionId)
        if (target === 'too-large') {
          respond(res, sessionTooLarge(ctx))
          return
        }
        if (target === undefined) {
          respond(res, sessionUnavailable())
          return
        }
        const state = await workspaceStateResult(ctx, target.scope, target.root)
        if (state.body.ok === true && 'scope' in state.body && activity !== undefined) {
          respond(res, { ...state, body: { ...state.body, activity: activity.summary(sessionId) } })
          return
        }
        respond(res, state)
        return
      }
      // The composer entry supplies the active session's workspace itself. There is no server-side
      // fallback to "some open session": that could describe a workspace other than the one whose
      // stats row was clicked. A request without a root is a client defect, not a guessable default.
      const root = workspaceRoot(url.searchParams.get('root'))
      if (root === undefined) {
        respond(res, invalidRoot())
        return
      }
      // Explicit root requests describe the one-root unified graph for that path.
      const scope = scopeForRoot(ctx, root)
      respond(res, await workspaceStateResult(ctx, scope, root))
      return
    }
    if (route === '/reindex' && method === 'POST') {
      respond(res, await reindexResult(ctx, req))
      return
    }
    respond(res, { code: 404, body: { ok: false, message: '未知的面板接口', messageKey: 'panel.unknownEndpoint' } })
  } catch (error) {
    respond(res, { code: 500, body: { ok: false, message: String(error), messageKey: 'panel.requestFailed', diagnostic: String(error) } })
  }
}

/** The agent registry face needed to find a live session by id. */
interface PanelAgentRegistry {
  get?(id: string): { readonly session?: {
    readonly id?: string
    readonly header?: { readonly cwd?: string; readonly origin?: string }
    readonly snapshotEvents?: () => readonly unknown[]
  } } | undefined
}

interface PanelSessionScopeApi {
  pinnedSessionScope?(sessionId: string): SessionScopeResolution | undefined
  resolveSessionScope?(session: SessionScopeInput & { readonly session?: unknown }): SessionScopeResolution
}

/**
 * Resolve one browser-supplied session id to an authorized panel target.
 * `'too-large'` stays distinct from an unknown session so the browser can explain the real cause.
 */
type PanelSessionTarget =
  | { readonly scope: CodegraphScope; readonly root: string }
  | 'too-large'

function panelService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
  const fromGetter = typeof getter === 'function' ? getter.call(ctx, name) : undefined
  if (fromGetter !== undefined) return fromGetter as T
  return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
}

/**
 * Resolve a session id through the same rules the tools use: the pinned scope wins for the current
 * turn, otherwise a live agent's session is resolved on the fly. Unknown or inaccessible ids yield
 * no target, and the response never carries a root path for them.
 */
function resolvePanelSession(ctx: Context, rawSessionId: string): PanelSessionTarget | undefined {
  const sessionId = rawSessionId.trim()
  if (sessionId === '' || sessionId.includes('\0') || sessionId.length > 512) return undefined
  const codegraph = panelService<PanelSessionScopeApi>(ctx, 'codegraph')
  const agents = panelService<PanelAgentRegistry>(ctx, 'agents')
  const agent = agents?.get?.(sessionId)
  const session = agent?.session
  const parentSession = (session?.header as { readonly parentSession?: unknown } | undefined)?.parentSession
  let resolution: SessionScopeResolution | undefined = codegraph?.pinnedSessionScope?.(sessionId)
  if (resolution === undefined && session !== undefined && typeof codegraph?.resolveSessionScope === 'function' && typeof session.snapshotEvents === 'function') {
    try {
      resolution = codegraph.resolveSessionScope({
        id: typeof session.id === 'string' ? session.id : sessionId,
        ...(typeof session.header?.cwd === 'string' ? { cwd: session.header.cwd } : {}),
        ...(session.header?.origin === 'subagent' || session.header?.origin === 'side' || session.header?.origin === 'rewind' ? { origin: session.header.origin } : {}),
        ...(typeof parentSession === 'string' ? { parentSession } : {}),
        session,
      })
    } catch {
      // A session whose events cannot be read is treated like an unknown one: refuse rather than guess a root.
      return undefined
    }
  }
  if (resolution === undefined) {
    // A live agent without a pinned or resolvable session scope gets no target. Its cwd is never
    // promoted to a single-root target here: that bypassed workspace root lists and scope limits.
    return undefined
  }
  if (resolution.reason === 'too-large') return 'too-large'
  const scope: CodegraphScope = resolution.scope
  const root = typeof session?.header?.cwd === 'string' && scope.roots.includes(session.header.cwd)
    ? session.header.cwd
    : scope.roots[0]
  return root === undefined ? undefined : { scope, root }
}

/** The workspace options the codegraph service exposes, when present. */
function workspaceOptions(ctx: Context): { readonly storeDir?: string; readonly maxWorkspaceRoots?: number } | undefined {
  const codegraph = panelService<{ workspaceStoreOptions?: () => { readonly storeDir?: string; readonly maxWorkspaceRoots?: number } }>(ctx, 'codegraph')
  return codegraph?.workspaceStoreOptions?.()
}

/** The effective store directory, honoring the service's own deployment config. */
function scopeForRoot(ctx: Context, root: string): CodegraphScope {
  const storeDir = workspaceOptions(ctx)?.storeDir ?? resolveWorkspaceStoreDir(process.env)
  return scopeForRoots([root], storeDir)
}

/** Build a scope report before a graph exists (or when only the sidecar answered). */
function fallbackScopeInfo(scope: CodegraphScope, coverage: 'indexed' | 'unindexed'): CodegraphScopeInfo {
  const ids = scope.roots.map(path => rootId(path))
  const labels = rootLabels(scope.roots.map((path, index) => ({ rootId: ids[index]!, path })))
  return {
    kind: 'graph',
    graphId: scope.graphId,
    legacy: false,
    roots: scope.roots.map((path, index) => ({
      rootId: ids[index]!,
      label: labels.get(ids[index]!) ?? path,
      path,
      coverage,
    })),
    partial: false,
  }
}

/** A non-negative finite count from the store, or zero when it exposes no such counter. */
function finitePanelCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * Build the structurally complete minimal status when the database is published but `status.json`
 * is missing or unreadable. The store's status answer carries files, nodes, edges, languages and
 * indexedAt; counters it does not expose (generated-file and unresolved-site totals) stay zero
 * rather than inventing figures or returning a null status next to `indexed: true`.
 */
function synthesizeStatusFromQuery(current: Record<string, unknown>): IndexStatusFile {
  const rawLanguages = current['languages']
  const languages = Array.isArray(rawLanguages)
    ? rawLanguages.flatMap((entry) => {
        if (typeof entry !== 'object' || entry === null) return []
        const language = (entry as { language?: unknown }).language
        const fileCount = (entry as { fileCount?: unknown }).fileCount
        return typeof language === 'string' && typeof fileCount === 'number' && Number.isFinite(fileCount) && fileCount >= 0
          ? [{ language, fileCount }]
          : []
      })
    : []
  return {
    indexedAt: finitePanelCount(current['indexedAt']),
    filesIndexed: finitePanelCount(current['fileCount']),
    filesMinified: finitePanelCount(current['filesMinified']),
    nodeCount: finitePanelCount(current['nodeCount']),
    edgeCount: finitePanelCount(current['edgeCount']),
    unresolvedCount: finitePanelCount(current['unresolvedCount']),
    unresolvedLikelyInternalCount: finitePanelCount(current['unresolvedLikelyInternalCount']),
    ...(languages.length > 0 ? { languages } : {}),
  }
}

/** The answer a session id that does not name a live, scoped session gets; it never names a path. */
function sessionUnavailable(): RouteResult {
  return {
    code: 404,
    body: {
      ok: false,
      message: '会话不存在或当前进程无法访问该会话',
      messageKey: 'panel.sessionUnavailable',
    },
  }
}

/** The answer for a session whose workspace exceeds the configured root limit; it names no path. */
function sessionTooLarge(ctx: Context): RouteResult {
  const limit = workspaceOptions(ctx)?.maxWorkspaceRoots
  return {
    code: 400,
    body: {
      ok: false,
      message: typeof limit === 'number'
        ? `会话工作区包含的根目录过多（最多 ${limit} 个）`
        : '会话工作区包含的根目录过多',
      messageKey: 'panel.sessionTooLarge',
      ...(typeof limit === 'number' ? { messageParams: { maxWorkspaceRoots: limit } } : {}),
    },
  }
}

/**
 * Answer GET /state for a session bound to a multi-root workspace graph.
 * The v5 sidecars live at the workspace store path, never under a source root.
 */
async function workspaceStateResult(ctx: Context, scope: CodegraphScope, root: string): Promise<RouteResult> {
  const paths = workspaceGraphPaths(scope.storeDir, scope.graphId)
  const statusSidecar = readIndexStatusAt(paths)
  const rawFailure = readIndexFailureFileAt(paths) ?? null
  const watch = readWatchStateAt(paths) ?? null
  const building = ctx.codegraph.isGraphBuilding?.(scope.graphId) === true
  let current: Record<string, unknown> | undefined
  let indexed = false
  let staleFileCount: number | null = null
  let staleFileCountTruncated = false
  try {
    const answer = await ctx.codegraph.query({ operation: 'status', scope })
    current = answer as unknown as Record<string, unknown>
    indexed = current['indexed'] === true || (statusSidecar !== undefined && current['indexed'] !== false)
    if (typeof current['staleFileCount'] === 'number') staleFileCount = current['staleFileCount']
    staleFileCountTruncated = current['staleFileCountTruncated'] === true
  } catch (error) {
    if (statusSidecar === undefined) {
      return {
        code: 500,
        body: { ok: false, root, message: String(error), messageKey: 'panel.requestFailed', diagnostic: String(error) },
      }
    }
    indexed = true
  }
  const queryScope = current?.['scope']
  const scopeInfo = typeof queryScope === 'object' && queryScope !== null && (queryScope as { kind?: unknown }).kind === 'graph'
    ? queryScope as CodegraphScopeInfo
    : fallbackScopeInfo(scope, indexed ? 'indexed' : 'unindexed')
  // A published database must always be paired with a structurally complete status. If its
  // sidecar disappeared or was unreadable, synthesize the required counters from the store's own
  // status answer instead of handing the client the illegal `indexed: true, status: null` pair.
  const status = statusSidecar ?? (indexed && current?.['indexed'] === true ? synthesizeStatusFromQuery(current) : null)
  const effectiveIndexed = indexed && status !== null
  // An in-progress (running or queued) build supersedes an earlier failure; so does a published
  // status at least as new as the failure record. Neither may surface as a terminal red failure.
  const failure = building || (rawFailure !== null && effectiveIndexed && status !== null && rawFailure.failedAt <= status.indexedAt)
    ? null
    : rawFailure
  return {
    code: 200,
    body: {
      ok: true,
      root,
      scope: effectiveIndexed ? { ...scopeInfo, partial: (queryScope as CodegraphScopeInfo | undefined)?.partial ?? scopeInfo.partial } : scopeInfo,
      indexed: effectiveIndexed,
      building,
      status: effectiveIndexed ? status : null,
      staleFileCount: effectiveIndexed ? staleFileCount : null,
      staleFileCountTruncated: effectiveIndexed ? staleFileCountTruncated : false,
      failure,
      watch,
    },
  }
}

/**
 * Validate and rebuild one workspace's graph.
 *
 * The in-flight set is process-wide and keyed by the resolved root: two browser tabs, or one
 * double-clicked button, must not start two runs over the same files. The entry is dropped in a
 * `finally` so a failed run does not lock the workspace until restart.
 * @param ctx - the plugin context carrying `codegraph`.
 * @param req - the request whose body names the workspace.
 * @returns the reindex answer.
 */
async function reindexResult(ctx: Context, req: PanelRequest): Promise<RouteResult> {
  const read = await readJsonBody(req)
  if (!read.ok) return { code: 400, body: { ok: false, message: read.message, messageKey: read.messageKey } }
  const sessionId = sessionIdField(read.value)
  let target: { readonly key: string; readonly root: string; readonly scope: CodegraphScope } | undefined
  if (sessionId !== undefined) {
    if (rootField(read.value) !== undefined) {
      return { code: 400, body: { ok: false, message: 'root 与 sessionId 只能提供一个', messageKey: 'panel.rootSessionConflict' } }
    }
    const resolved = resolvePanelSession(ctx, sessionId)
    if (resolved === 'too-large') return sessionTooLarge(ctx)
    if (resolved === undefined) return sessionUnavailable()
    target = { key: `graph:${resolved.scope.graphId}`, root: resolved.root, scope: resolved.scope }
  } else {
    const root = workspaceRoot(rootField(read.value))
    if (root === undefined) return invalidRoot()
    const scope = scopeForRoot(ctx, root)
    target = { key: `graph:${scope.graphId}`, root, scope }
  }
  if (activeReindexes.has(target.key)) {
    return { code: 409, body: { ok: false, message: '这个工作区正在重建', messageKey: 'panel.reindexBusy' } }
  }
  activeReindexes.add(target.key)
  try {
    const report = await ctx.codegraph.index(target.scope)
    return {
      code: 200,
      body: {
        ok: true,
        message: `已重建：${report.filesIndexed} 文件 / ${report.nodeCount} 符号`,
        messageKey: 'panel.reindexSuccess',
        messageParams: { files: report.filesIndexed, nodes: report.nodeCount },
      },
    }
  } catch (error) {
    return {
      code: 500,
      body: { ok: false, message: String(error), messageKey: 'panel.reindexFailed', diagnostic: String(error) },
    }
  } finally {
    activeReindexes.delete(target.key)
  }
}

/**
 * Read a JSON request body under the size cap.
 * @param req - the request to consume.
 * @returns the parsed value, or the one-line reason it cannot be used.
 */
async function readJsonBody(req: PanelRequest): Promise<BodyResult> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) return { ok: false, message: '请求体过大', messageKey: 'panel.bodyTooLarge' }
    chunks.push(buffer)
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { ok: false, message: '请求体不是合法 JSON', messageKey: 'panel.bodyInvalidJson' }
  }
}

/**
 * The `root` member of a parsed request body, unvalidated.
 * @param body - whatever `JSON.parse` produced.
 * @returns the raw member, or `undefined` when the body is not an object.
 */
function rootField(body: unknown): unknown {
  if (typeof body !== 'object' || body === null) return undefined
  return (body as Record<string, unknown>).root
}

/** The `sessionId` member of a parsed request body, when it is a string. */
function sessionIdField(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = (body as Record<string, unknown>).sessionId
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * Validate a browser-supplied workspace root.
 *
 * Only absolute paths to existing directories are accepted. That is not just an error check: it is
 * the entire allow-list for what this module can read, because everything after it is one constant
 * relative path. A NUL byte is rejected explicitly rather than left to `fs` — it can only appear in a
 * crafted target, and `fs` error text would otherwise become the panel's displayed message.
 * @param value - the raw query/body value.
 * @returns the trimmed absolute directory, or `undefined` when it is not one.
 */
function workspaceRoot(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const root = value.trim()
  if (root === '' || root.includes('\0') || !isAbsolute(root)) return undefined
  try {
    return statSync(root).isDirectory() ? root : undefined
  } catch {
    return undefined
  }
}

/** The one answer an invalid `root` gets, kept in one place so both routes phrase it alike. */
function invalidRoot(): RouteResult {
  return { code: 400, body: { ok: false, message: 'root 必须是一个存在的绝对路径', messageKey: 'panel.invalidRoot' } }
}

/**
 * Write one JSON answer.
 * @param res - the response to write.
 * @param result - status and body.
 */
function respond(res: PanelResponse, result: RouteResult): void {
  res.statusCode = result.code
  // The data is a live snapshot of a directory the user is editing; a cached copy would be a lie.
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(result.body))
}
