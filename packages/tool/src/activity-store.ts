/**
 * On-disk store for per-session codegraph tool-call activity.
 *
 * Files live under the DSH home (`<DSH_HOME>/codegraph/activity/`) and are addressed by a hash of
 * the canonical session id — never by the raw id — so an arbitrary session id cannot escape the
 * directory, collide with a reserved device name, or exceed filesystem name limits.
 * @module @jktantan/dsh-plugin-codegraph-tool/activity-store
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { ToolActivityName, ToolCallRecord } from './activity.ts'

/** Version stamped into every persisted activity file. */
export const ACTIVITY_FILE_VERSION = 1
/** Hash domain separating activity file names from any other sha256 use. */
export const ACTIVITY_FILE_DOMAIN = 'codegraph-activity-v1'
/** Largest activity file accepted on read or written on save (64 KiB). */
export const MAX_ACTIVITY_FILE_BYTES = 65536
/** Settled calls retained per session in memory and on disk. */
export const MAX_ACTIVITY_RECENT_CALLS = 30
/** Longest accepted raw session id. */
export const MAX_ACTIVITY_SESSION_ID_LENGTH = 512
/** Persisted clipping bounds for individual fields. */
export const MAX_ACTIVITY_OPERATION_CHARS = 64
export const MAX_ACTIVITY_SUBJECT_CHARS = 200
export const MAX_ACTIVITY_ERROR_CHARS = 300
export const MAX_ACTIVITY_STATUS_CHARS = 64
/** Matches exactly the activity files this module owns. */
export const ACTIVITY_FILE_PATTERN = /^s-[0-9a-f]{64}\.json$/
/** Matches the temporary files this module creates beside an activity file. */
export const ACTIVITY_TEMP_FILE_PATTERN = /^\.s-[0-9a-f]{64}\.\d+\.\d+\.tmp$/

/** One persisted call record. Every record is settled (`ok` is a boolean). */
export interface PersistedToolCallRecord extends ToolCallRecord {
    readonly ok: boolean
}

/** The v1 JSON shape stored for one canonical session id. */
export interface PersistedActivityV1 {
    version: 1
    sessionId: string
    updatedAt: number
    nextId: number
    totalCalls: number
    queryCalls: number
    indexCalls: number
    failedCalls: number
    lastCallAt: number | null
    lastTool: ToolActivityName | null
    lastOperation: string | null
    calls: PersistedToolCallRecord[]
}

/** One valid activity file discovered by {@link ActivityStore.list}. */
export interface ActivityFileEntry {
    readonly sessionId: string
    readonly fileName: string
    readonly filePath: string
    readonly snapshot: PersistedActivityV1
}

/** Outcome of removing one session's activity file. */
export type ActivityRemoveResult = 'removed' | 'absent' | 'failed'

/** Persistence port handed to the activity tracker. Implementations never throw. */
export interface ActivityStore {
    /** Load one session's history synchronously; undefined for absent, invalid or unreadable files. */
    load(sessionId: string): PersistedActivityV1 | undefined
    /** Persist a full snapshot asynchronously; failures are swallowed by the implementation. */
    save(sessionId: string, snapshot: PersistedActivityV1): Promise<void>
    /** Remove one session's file; distinguishes an unlink, an already-absent file and a real failure. */
    remove(sessionId: string): Promise<ActivityRemoveResult>
    /** List every valid activity file; corrupt, foreign and unreadable entries are omitted. */
    list(): Promise<ActivityFileEntry[]>
}

/** A file-backed store also exposes its directory for cleanup and diagnostics. */
export interface FileActivityStore extends ActivityStore {
    readonly directory: string
}

/** Options for {@link createFileActivityStore}. */
export interface FileActivityStoreOptions {
    /** Directory holding activity files (normally `<DSH_HOME>/codegraph/activity`). */
    readonly directory: string
    /** Warning sink; defaults to `console.warn` prefixed with `[codegraph]`. */
    readonly warn?: (message: string) => void
    /** Minimum milliseconds between warnings (default 60000). */
    readonly warnIntervalMs?: number
    /** Test seam replacing the final atomic rename of a staged temporary file. */
    readonly renameFile?: (temporary: string, target: string) => Promise<void>
}

/**
 * Normalize a session id for activity storage. Only one leading `session-` prefix is stripped (when
 * the remainder is non-empty); nothing else is trimmed or case-folded.
 * @param raw - caller-supplied session id.
 * @returns the canonical id, or undefined when the id is unusable.
 */
export function canonicalActivitySessionId(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined
    if (raw.length === 0 || raw.trim() === '' || raw.length > MAX_ACTIVITY_SESSION_ID_LENGTH) return undefined
    for (let index = 0; index < raw.length; index += 1) {
        const code = raw.charCodeAt(index)
        if (code <= 0x1f || code === 0x7f) return undefined
    }
    if (raw.startsWith('session-')) {
        const rest = raw.slice('session-'.length)
        if (rest.length > 0) return rest
    }
    return raw
}

/** Hex sha256 of the domain-separated canonical session id. */
export function activityFileHash(canonicalId: string): string {
    return createHash('sha256').update(ACTIVITY_FILE_DOMAIN + '\0' + canonicalId, 'utf8').digest('hex')
}

/** File name for a canonical session id: `s-<sha256>.json`. */
export function activityFileName(canonicalId: string): string {
    return 's-' + activityFileHash(canonicalId) + '.json'
}

/** Absolute file path for a session id, or undefined when the id is invalid. */
export function activityFilePath(directory: string, sessionId: string): string | undefined {
    const canonical = canonicalActivitySessionId(sessionId)
    if (canonical === undefined) return undefined
    return join(directory, activityFileName(canonical))
}

function clip(value: string, max: number): string {
    return value.length > max ? value.slice(0, max - 3) + '...' : value
}

function isNonNegativeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isFiniteInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value)
}

function isToolName(value: unknown): value is ToolActivityName {
    return value === 'codegraph' || value === 'codegraph_index'
}

/** Validate one persisted call record; returns a clean copy or undefined. */
function validateCall(value: unknown): PersistedToolCallRecord | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const raw = value as Record<string, unknown>
    if (!isPositiveInt(raw.id)) return undefined
    if (!isToolName(raw.tool)) return undefined
    if (typeof raw.operation !== 'string' || raw.operation.length === 0 || raw.operation.length > MAX_ACTIVITY_OPERATION_CHARS) return undefined
    if (raw.subject !== undefined && (typeof raw.subject !== 'string' || raw.subject.length > MAX_ACTIVITY_SUBJECT_CHARS)) return undefined
    if (!isFiniteInt(raw.startedAt)) return undefined
    if (raw.durationMs !== null && (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0)) return undefined
    if (typeof raw.ok !== 'boolean') return undefined
    if (typeof raw.background !== 'boolean') return undefined
    if (raw.status !== undefined && (typeof raw.status !== 'string' || raw.status.length > MAX_ACTIVITY_STATUS_CHARS)) return undefined
    if (raw.error !== undefined && (typeof raw.error !== 'string' || raw.error.length > MAX_ACTIVITY_ERROR_CHARS)) return undefined
    return {
        id: raw.id,
        tool: raw.tool,
        operation: raw.operation,
        ...raw.subject === undefined ? {} : { subject: raw.subject },
        startedAt: raw.startedAt,
        durationMs: raw.durationMs,
        ok: raw.ok,
        background: raw.background,
        ...raw.status === undefined ? {} : { status: raw.status },
        ...raw.error === undefined ? {} : { error: raw.error },
    }
}

/**
 * Validate a parsed JSON value as a v1 activity snapshot for the expected canonical id.
 * @returns the clean snapshot, or undefined for any malformed or inconsistent content.
 */
export function validatePersistedActivity(value: unknown, expectedCanonicalId: string): PersistedActivityV1 | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const raw = value as Record<string, unknown>
    if (raw.version !== ACTIVITY_FILE_VERSION) return undefined
    if (typeof raw.sessionId !== 'string' || raw.sessionId !== expectedCanonicalId) return undefined
    if (canonicalActivitySessionId(raw.sessionId) !== expectedCanonicalId) return undefined
    if (!isNonNegativeInt(raw.updatedAt)) return undefined
    if (!isPositiveInt(raw.nextId)) return undefined
    if (!isNonNegativeInt(raw.totalCalls) || !isNonNegativeInt(raw.queryCalls) || !isNonNegativeInt(raw.indexCalls) || !isNonNegativeInt(raw.failedCalls)) return undefined
    if (raw.queryCalls + raw.indexCalls !== raw.totalCalls) return undefined
    if (raw.failedCalls > raw.totalCalls) return undefined
    if (raw.lastCallAt !== null && !isFiniteInt(raw.lastCallAt)) return undefined
    if (raw.lastTool !== null && !isToolName(raw.lastTool)) return undefined
    if (raw.lastOperation !== null && (typeof raw.lastOperation !== 'string' || raw.lastOperation.length === 0 || raw.lastOperation.length > MAX_ACTIVITY_OPERATION_CHARS)) return undefined
    if (!Array.isArray(raw.calls) || raw.calls.length > MAX_ACTIVITY_RECENT_CALLS) return undefined
    if (raw.totalCalls < raw.calls.length) return undefined
    const calls: PersistedToolCallRecord[] = []
    const seenIds = new Set<number>()
    for (const item of raw.calls) {
        const call = validateCall(item)
        if (call === undefined || seenIds.has(call.id)) return undefined
        seenIds.add(call.id)
        calls.push(call)
    }
    return {
        version: ACTIVITY_FILE_VERSION,
        sessionId: expectedCanonicalId,
        updatedAt: raw.updatedAt,
        nextId: raw.nextId,
        totalCalls: raw.totalCalls,
        queryCalls: raw.queryCalls,
        indexCalls: raw.indexCalls,
        failedCalls: raw.failedCalls,
        lastCallAt: raw.lastCallAt,
        lastTool: raw.lastTool,
        lastOperation: raw.lastOperation,
        calls,
    }
}

/**
 * Clip snapshot fields and return compact JSON no larger than {@link MAX_ACTIVITY_FILE_BYTES}.
 * Only settled calls are persisted; when the payload would exceed the cap, the oldest calls are
 * dropped while metadata and counters stay intact.
 */
export function serializePersistedActivity(snapshot: PersistedActivityV1): string {
    const calls: PersistedToolCallRecord[] = []
    for (const call of snapshot.calls) {
        if (call.ok === null || calls.length >= MAX_ACTIVITY_RECENT_CALLS) continue
        calls.push({
            id: call.id,
            tool: call.tool,
            operation: clip(call.operation, MAX_ACTIVITY_OPERATION_CHARS),
            ...call.subject === undefined ? {} : { subject: clip(call.subject, MAX_ACTIVITY_SUBJECT_CHARS) },
            startedAt: call.startedAt,
            durationMs: call.durationMs,
            ok: call.ok,
            background: call.background,
            ...call.status === undefined ? {} : { status: clip(call.status, MAX_ACTIVITY_STATUS_CHARS) },
            ...call.error === undefined ? {} : { error: clip(call.error, MAX_ACTIVITY_ERROR_CHARS) },
        })
    }
    const base: PersistedActivityV1 = {
        ...snapshot,
        version: ACTIVITY_FILE_VERSION,
        lastOperation: snapshot.lastOperation === null ? null : clip(snapshot.lastOperation, MAX_ACTIVITY_OPERATION_CHARS),
        calls,
    }
    let body = JSON.stringify(base) + '\n'
    while (Buffer.byteLength(body, 'utf8') > MAX_ACTIVITY_FILE_BYTES && calls.length > 0) {
        calls.pop()
        body = JSON.stringify(base) + '\n'
    }
    return body
}

function reasonOf(error: unknown): string {
    if (typeof error === 'object' && error !== null) {
        const code = (error as { code?: unknown }).code
        if (typeof code === 'string' && code.length > 0) return code
        const name = (error as { name?: unknown }).name
        if (typeof name === 'string' && name.length > 0) return name
    }
    return 'unknown'
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => { setTimeout(resolve, ms) })
}

/**
 * Create a file-backed activity store. Reads are synchronous and bounded; writes stage a temporary
 * file in the same directory and atomically rename it over the target. Every failure is contained
 * and reported through the throttled warning sink.
 */
export function createFileActivityStore(options: FileActivityStoreOptions): FileActivityStore {
    const directory = options.directory
    const warnSink = options.warn ?? ((message: string) => { console.warn('[codegraph] ' + message) })
    const warnIntervalMs = options.warnIntervalMs ?? 60_000
    let lastWarnAt = -Infinity
    let tempSeq = 0
    function warn(message: string): void {
        const nowMs = Date.now()
        if (nowMs - lastWarnAt < warnIntervalMs) return
        lastWarnAt = nowMs
        try { warnSink(message) } catch { /* logging must never throw */ }
    }
    function renameWithRetry(temporary: string, target: string): Promise<void> {
        if (options.renameFile !== undefined) return options.renameFile(temporary, target)
        const attempt = async (remaining: number): Promise<void> => {
            try {
                await rename(temporary, target)
            } catch (error) {
                const code = (error as { code?: unknown }).code
                if (remaining > 0 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
                    await delay(15 * (3 - remaining))
                    return attempt(remaining - 1)
                }
                throw error
            }
        }
        return attempt(2)
    }
    function readSnapshot(canonical: string, filePath: string): PersistedActivityV1 | undefined {
        try {
            const stat = lstatSync(filePath)
            if (!stat.isFile()) return undefined
            if (stat.size > MAX_ACTIVITY_FILE_BYTES) return undefined
            const text = readFileSync(filePath, 'utf8')
            if (Buffer.byteLength(text, 'utf8') > MAX_ACTIVITY_FILE_BYTES) return undefined
            const parsed: unknown = JSON.parse(text)
            return validatePersistedActivity(parsed, canonical)
        } catch (error) {
            if ((error as { code?: unknown }).code === 'ENOENT') return undefined
            if (error instanceof SyntaxError) return undefined
            warn('activity store load failed (' + reasonOf(error) + ')')
            return undefined
        }
    }
    return {
        directory,
        load(sessionId: string): PersistedActivityV1 | undefined {
            const canonical = canonicalActivitySessionId(sessionId)
            if (canonical === undefined) return undefined
            return readSnapshot(canonical, join(directory, activityFileName(canonical)))
        },
        async save(sessionId: string, snapshot: PersistedActivityV1): Promise<void> {
            const canonical = canonicalActivitySessionId(sessionId)
            if (canonical === undefined || snapshot.sessionId !== canonical) return
            let temporary: string | undefined
            let handle: Awaited<ReturnType<typeof open>> | undefined
            try {
                const body = serializePersistedActivity(snapshot)
                await mkdir(directory, { recursive: true, mode: 0o700 })
                const target = join(directory, activityFileName(canonical))
                tempSeq += 1
                temporary = join(directory, '.' + activityFileName(canonical) + '.' + process.pid + '.' + tempSeq + '.tmp')
                handle = await open(temporary, 'wx', 0o600)
                await handle.writeFile(body, 'utf8')
                try { await handle.sync() } catch { /* fsync is best-effort */ }
                await handle.close()
                handle = undefined
                await renameWithRetry(temporary, target)
                temporary = undefined
            } catch (error) {
                if (handle !== undefined) { try { await handle.close() } catch { /* ignore */ } }
                if (temporary !== undefined) { try { await unlink(temporary) } catch { /* ignore */ } }
                warn('activity store save failed (' + reasonOf(error) + ')')
            }
        },
        async remove(sessionId: string): Promise<ActivityRemoveResult> {
            const canonical = canonicalActivitySessionId(sessionId)
            if (canonical === undefined) return 'absent'
            try {
                await unlink(join(directory, activityFileName(canonical)))
                return 'removed'
            } catch (error) {
                if ((error as { code?: unknown }).code === 'ENOENT') return 'absent'
                warn('activity store remove failed (' + reasonOf(error) + ')')
                return 'failed'
            }
        },
        async list(): Promise<ActivityFileEntry[]> {
            let names: string[]
            try {
                const entries = await readdir(directory, { withFileTypes: true })
                names = entries.filter(entry => entry.isFile() && ACTIVITY_FILE_PATTERN.test(entry.name)).map(entry => entry.name).sort()
            } catch (error) {
                if ((error as { code?: unknown }).code !== 'ENOENT') warn('activity store list failed (' + reasonOf(error) + ')')
                return []
            }
            const result: ActivityFileEntry[] = []
            for (const fileName of names) {
                const filePath = join(directory, fileName)
                let canonical: string | undefined
                try {
                    const stat = lstatSync(filePath)
                    if (!stat.isFile() || stat.size > MAX_ACTIVITY_FILE_BYTES) continue
                    const text = readFileSync(filePath, 'utf8')
                    const parsed: unknown = JSON.parse(text)
                    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
                    const sessionId = (parsed as { sessionId?: unknown }).sessionId
                    canonical = canonicalActivitySessionId(sessionId)
                    if (canonical === undefined || activityFileName(canonical) !== fileName) continue
                } catch {
                    continue
                }
                const snapshot = readSnapshot(canonical, filePath)
                if (snapshot === undefined) continue
                result.push({ sessionId: canonical, fileName, filePath, snapshot })
            }
            return result
        },
    }
}
