/**
 * Host-side HTTP routes behind the session composer's code-graph status entry.
 *
 * Why the tool package owns them: the entry shows the very state this package already reads for its
 * prompt section (the `status.json` sidecar, via `readIndexStatus`) and triggers the very indexer the
 * model-facing tool calls (`ctx.structgraph.index`). A separate host package would have to duplicate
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
 * @module @jktantan/dsh-plugin-structgraph-tool/panel
 */

import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { graphPaths } from '@jktantan/dsh-plugin-structgraph-service'
import type { IndexFailureFile, IndexStatusFile } from '@jktantan/dsh-plugin-structgraph-service'
import { readIndexFailureFile, readIndexStatus } from './status-hint.ts'

/** Path prefix every panel route lives under. The browser client hardcodes the same string. */
export const PANEL_ROUTE_PREFIX = '/dsh-plugin-structgraph/api'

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
   * The persisted summary, returned as-is so the client renders what the indexer wrote. The sidecar
   * carries no language breakdown, so the client omits that row rather than showing an empty label;
   * deriving one is more work than this route — a fixed relative-path file read — is meant to do.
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
type PanelBody = PanelStateResponse | PanelReindexResponse | PanelErrorResponse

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
 * @param ctx - the plugin context (must carry `structgraph`; `webServer` is optional).
 * @param config - the resolved plugin configuration.
 */
export function registerPanelRoutes(ctx: Context, config: PanelConfig): void {
  if (config.panel === false) return
  try {
    ctx.inject(['webServer'], child => {
      const webServer = (child as Context & { webServer: PanelWebServer }).webServer
      child.effect(
        () => webServer.register({
          kind: 'prefix',
          path: PANEL_ROUTE_PREFIX,
          handler: (req, res) => handleRequest(ctx, req, res),
        }),
        'structgraph: composer status api',
      )
    })
  } catch (error) {
    console.warn('[structgraph] webServer service unavailable; the composer status entry cannot load its data:', error)
  }
}

/**
 * Answer one request routed under the panel prefix.
 *
 * A thrown handler becomes a 400 from the web server itself with no body the client can render, so
 * every failure this module can foresee is turned into its own JSON answer here; the catch-all only
 * covers a malformed request target or a defect, and exists so the client still gets the `ok:false`
 * shape it knows how to display.
 * @param ctx - the plugin context carrying `structgraph`.
 * @param req - the incoming request.
 * @param res - the response to write.
 * @returns settles once the response is written.
 */
async function handleRequest(ctx: Context, req: PanelRequest, res: PanelResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // Trailing slashes are tolerated so `/state/` and `/state` are the same route; the client never
    // sends one, but a hand-typed probe might.
    const route = url.pathname.slice(PANEL_ROUTE_PREFIX.length).replace(/\/+$/u, '')
    const method = (req.method ?? 'GET').toUpperCase()
    if (route === '/state' && method === 'GET') {
      // The composer entry supplies the active session's workspace itself. There is no server-side
      // fallback to "some open session": that could describe a workspace other than the one whose
      // stats row was clicked. A request without a root is a client defect, not a guessable default.
      const root = workspaceRoot(url.searchParams.get('root'))
      if (root === undefined) {
        respond(res, invalidRoot())
        return
      }
      respond(res, await stateResult(ctx, root))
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

/**
 * Read the workspace's persisted indexing summary, its freshness, and its last failure.
 *
 * The sidecar stays the source of the displayed counts: it is what this installation's indexer last
 * wrote, engine telemetry included. Freshness is the one field the sidecar lacks — only a store can
 * compare the indexed mtimes with the filesystem — so `ctx.structgraph.query` supplies it. A store
 * that cannot answer leaves the count as `null`, never as zero, while the rest of the summary stays
 * useful.
 * @param ctx - the plugin context carrying `structgraph`.
 * @param root - an already validated absolute workspace root.
 * @returns the status answer, or the failure that explains why there is none.
 */
async function stateResult(ctx: Context, root: string): Promise<RouteResult> {
  const failure = readIndexFailureFile(root) ?? null
  const status = readIndexStatus(root)
  if (status !== undefined) {
    let staleFileCount: number | null = null
    let staleFileCountTruncated = false
    try {
      const current = await ctx.structgraph.query({ operation: 'status', projectRoot: root })
      staleFileCount = current.staleFileCount
      staleFileCountTruncated = current.staleFileCountTruncated
    } catch {
      // The sidecar still describes the last completed build. "Freshness unknown" is a weaker
      // answer than failing the whole status card, and is rendered as a placeholder, not as zero.
    }
    return {
      code: 200,
      body: { ok: true, root, status, staleFileCount, staleFileCountTruncated, failure },
    }
  }
  const paths = graphPaths(root)
  if (existsSync(paths.status)) {
    // The file is there but the read or the shape check rejected it: corrupt, truncated, or written by
    // something other than an indexer. A rebuild is the only repair the status entry can offer.
    return {
      code: 400,
      body: {
        ok: false, root, reason: 'unreadable', message: '索引状态文件无法解析，先跑一次 structgraph_index 重建',
        messageKey: 'panel.stateUnreadable', failure,
      },
    }
  }
  const legacy = existsSync(paths.database)
  return {
    code: 404,
    body: {
      ok: false,
      root,
      reason: legacy ? 'legacy' : 'missing',
      message: legacy
        ? '这个工作区的索引由旧版本构建，没有状态摘要；先跑一次 structgraph_index 重建'
        : '这个工作区还没有索引，先跑一次 structgraph_index',
      messageKey: legacy ? 'panel.stateLegacy' : 'panel.stateMissing',
      failure,
    },
  }
}

/**
 * Validate and rebuild one workspace's graph.
 *
 * The in-flight set is process-wide and keyed by the resolved root: two browser tabs, or one
 * double-clicked button, must not start two runs over the same files. The entry is dropped in a
 * `finally` so a failed run does not lock the workspace until restart.
 * @param ctx - the plugin context carrying `structgraph`.
 * @param req - the request whose body names the workspace.
 * @returns the reindex answer.
 */
async function reindexResult(ctx: Context, req: PanelRequest): Promise<RouteResult> {
  const read = await readJsonBody(req)
  if (!read.ok) return { code: 400, body: { ok: false, message: read.message, messageKey: read.messageKey } }
  const root = workspaceRoot(rootField(read.value))
  if (root === undefined) return invalidRoot()
  if (activeReindexes.has(root)) {
    return { code: 409, body: { ok: false, message: '这个工作区正在重建', messageKey: 'panel.reindexBusy' } }
  }
  activeReindexes.add(root)
  try {
    const report = await ctx.structgraph.index(root)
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
    activeReindexes.delete(root)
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
