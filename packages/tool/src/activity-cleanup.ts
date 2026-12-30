/**
 * Cleanup of persisted activity files whose session no longer exists.
 *
 * A saved activity file is removed only when authoritative session sources prove the session is
 * gone and no live/auxiliary/filesystem witness contradicts them. Any source failure, or a host
 * with neither listing APIs nor a readable sessions root, yields `unknown` and keeps the file.
 * @module @jktantan/dsh-plugin-codegraph-tool/activity-cleanup
 */
import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { resolveActivitySessionsDir } from '@jktantan/dsh-plugin-codegraph-service'
import { ACTIVITY_TEMP_FILE_PATTERN, canonicalActivitySessionId } from './activity-store.ts'
import type { ActivityStore } from './activity-store.ts'

/** The minimal host surface cleanup reads; a real Cordis Context satisfies it structurally. */
export interface ActivityCleanupContext {
    get(service: string): unknown
    on?(event: string, listener: (...args: unknown[]) => void): (() => unknown) | undefined
}

/** Tracker capabilities cleanup uses to protect in-flight calls and forget removed sessions. */
export interface ActivityCleanupTracker {
    hasInFlight?(sessionId: string): boolean
    forget?(sessionId: string): void
    pendingWrite?(sessionId: string): Promise<void> | undefined
}

/** Outcome of one reconciliation pass. */
export interface ActivityCleanupReport {
    /** Valid activity files discovered in the store. */
    scanned: number
    /** Files unlinked because their session was proven absent. */
    removed: number
    /** Files already missing on disk when removal was attempted (unlink ENOENT). */
    absent: number
    /** Files left in place (present or unknown). */
    kept: number
    /** Files skipped because a call is still in flight. */
    skipped: number
    /** Files whose removal failed; retried next pass. */
    failed: number
}

/** Options for {@link reconcileActivityFiles}. */
export interface ReconcileActivityOptions {
    /** Sessions root to scan for workspace/session directories; defaults to `<DSH_HOME>/sessions`. */
    readonly sessionsDirectory?: string
    /** Maximum age for leftover temporary files to be reclaimed (default 24 hours). */
    readonly tempMaxAgeMs?: number
    /** Clock injection for tests. */
    readonly now?: () => number
}

/** Options for {@link startActivityCleanup}. */
export interface StartActivityCleanupOptions extends ReconcileActivityOptions {
    /** Delay before the first pass (default 0). */
    readonly initialDelayMs?: number
    /** Interval between periodic passes (default 5 minutes). */
    readonly intervalMs?: number
    /** Delay after a dispose hint before the first follow-up pass (default 1500 ms). */
    readonly hintDelayMs?: number
    /** Delay after a dispose hint before the second follow-up pass (default 10000 ms). */
    readonly hintSettleMs?: number
    /** Warning sink; defaults to console.warn. */
    readonly warn?: (message: string) => void
}

const DEFAULT_INTERVAL_MS = 5 * 60_000
const DEFAULT_HINT_DELAY_MS = 1500
const DEFAULT_HINT_SETTLE_MS = 10_000
const DEFAULT_TEMP_MAX_AGE_MS = 24 * 60 * 60_000

function canonicalList(raw: unknown, map: (item: Record<string, unknown>) => unknown): string[] {
    const result: string[] = []
    if (!Array.isArray(raw)) return result
    for (const item of raw as unknown[]) {
        if (typeof item !== 'object' || item === null) continue
        const id = canonicalActivitySessionId(map(item as Record<string, unknown>))
        if (id !== undefined) result.push(id)
    }
    return result
}

function isLive(ctx: ActivityCleanupContext, canonical: string): boolean {
    for (const serviceName of ['sessions', 'agents'] as const) {
        let service: unknown
        try { service = ctx.get(serviceName) } catch { continue }
        if (typeof service !== 'object' || service === null) continue
        const getter = (service as { get?: unknown }).get
        if (typeof getter !== 'function') continue
        for (const spelling of [canonical, 'session-' + canonical]) {
            try {
                const found = (getter as (id: string) => unknown).call(service, spelling)
                if (found !== undefined && found !== null) return true
            } catch { /* an unavailable lookup is not a witness */ }
        }
    }
    return false
}

interface WitnessSnapshot {
    /** Canonical ids seen by any source that proves existence. */
    present: Set<string>
    /** At least one authoritative listing source answered with an array. */
    proofSourceOk: boolean
    /** At least one available authoritative listing source failed or returned a non-array. */
    proofSourceFailed: boolean
    /** The sessions directory exists and was readable (empty counts as proof). */
    fsProofOk: boolean
    /** Auxiliary per-id existence check (sessionPersistence.stat) when available. */
    statLookup?: (canonical: string) => Promise<'present' | 'absent' | 'unknown'>
}

async function collectWitnesses(ctx: ActivityCleanupContext, sessionsDirectory: string): Promise<WitnessSnapshot> {
    const snapshot: WitnessSnapshot = { present: new Set(), proofSourceOk: false, proofSourceFailed: false, fsProofOk: false }

    const readService = (name: string): unknown => {
        try { return ctx.get(name) } catch { return undefined }
    }

    // Authoritative listing sources: success proves absence when listed arrays omit the id, failure poisons the proof.
    const sessionQuery = readService('sessionQuery')
    if (typeof sessionQuery === 'object' && sessionQuery !== null) {
        const listSessions = (sessionQuery as { listSessions?: unknown }).listSessions
        if (typeof listSessions === 'function') {
            try {
                const listed = await (listSessions as () => unknown).call(sessionQuery)
                if (!Array.isArray(listed)) {
                    snapshot.proofSourceFailed = true
                } else {
                    snapshot.proofSourceOk = true
                    for (const id of canonicalList(listed, item => (item.header as Record<string, unknown> | undefined)?.id)) snapshot.present.add(id)
                }
            } catch {
                snapshot.proofSourceFailed = true
            }
        }
    }

    const persistence = readService('sessionPersistence')
    if (typeof persistence === 'object' && persistence !== null) {
        const list = (persistence as { list?: unknown }).list
        if (typeof list === 'function') {
            try {
                const listed = await (list as (query: Record<string, never>) => unknown).call(persistence, {})
                if (!Array.isArray(listed)) {
                    snapshot.proofSourceFailed = true
                } else {
                    snapshot.proofSourceOk = true
                    for (const id of canonicalList(listed, item => (item.header as Record<string, unknown> | undefined)?.id)) snapshot.present.add(id)
                }
            } catch {
                snapshot.proofSourceFailed = true
            }
        }
        const stat = (persistence as { stat?: unknown }).stat
        if (typeof stat === 'function') {
            snapshot.statLookup = async (canonical: string): Promise<'present' | 'absent' | 'unknown'> => {
                let rejected = false
                for (const spelling of [canonical, 'session-' + canonical]) {
                    try {
                        const found = await (stat as (id: string) => unknown).call(persistence, spelling)
                        if (found !== undefined && found !== null) return 'present'
                    } catch { rejected = true }
                }
                return rejected ? 'unknown' : 'absent'
            }
        }
    }

    // Auxiliary sources: they can only prove presence.
    const registry = readService('workspaceRegistry')
    if (typeof registry === 'object' && registry !== null) {
        const list = (registry as { list?: unknown }).list
        if (typeof list === 'function') {
            try {
                const workspaces = (list as () => unknown).call(registry)
                if (Array.isArray(workspaces)) {
                    for (const workspace of workspaces as unknown[]) {
                        if (typeof workspace !== 'object' || workspace === null) continue
                        const sessionIds = (workspace as { sessionIds?: unknown }).sessionIds
                        if (!Array.isArray(sessionIds)) continue
                        for (const raw of sessionIds as unknown[]) {
                            const id = canonicalActivitySessionId(raw)
                            if (id !== undefined) snapshot.present.add(id)
                        }
                    }
                }
            } catch { /* auxiliary only */ }
        }
    }
    const sessions = readService('sessions')
    if (typeof sessions === 'object' && sessions !== null) {
        const list = (sessions as { list?: unknown }).list
        if (typeof list === 'function') {
            try {
                const listed = (list as () => unknown).call(sessions)
                if (Array.isArray(listed)) {
                    for (const raw of listed as unknown[]) {
                        const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).id : raw
                        const id = canonicalActivitySessionId(value)
                        if (id !== undefined) snapshot.present.add(id)
                    }
                }
            } catch { /* auxiliary only */ }
        }
    }

    // Filesystem witness: <sessions>/<workspace>/<sessionId>/ (one- and two-level names).
    try {
        const workspaces = readdirSync(sessionsDirectory, { withFileTypes: true })
        snapshot.fsProofOk = true
        for (const entry of workspaces) {
            if (!entry.isDirectory()) continue
            const top = canonicalActivitySessionId(entry.name)
            if (top !== undefined) snapshot.present.add(top)
            try {
                const nested = readdirSync(join(sessionsDirectory, entry.name), { withFileTypes: true })
                for (const child of nested) {
                    if (!child.isDirectory()) continue
                    const id = canonicalActivitySessionId(child.name)
                    if (id !== undefined) snapshot.present.add(id)
                }
            } catch { /* one unreadable workspace does not invalidate the root proof */ }
        }
    } catch { /* missing/unreadable sessions root proves nothing */ }

    return snapshot
}

function cleanupExpiredTemps(directory: string, nowMs: number, maxAgeMs: number): void {
    let entries
    try {
        entries = readdirSync(directory, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        if (!entry.isFile() || !ACTIVITY_TEMP_FILE_PATTERN.test(entry.name)) continue
        const filePath = join(directory, entry.name)
        try {
            const stat = lstatSync(filePath)
            if (!stat.isFile()) continue
            if (nowMs - stat.mtimeMs <= maxAgeMs) continue
            unlinkSync(filePath)
        } catch { /* best effort; a leftover temp file is harmless */ }
    }
}

/**
 * Run one cleanup pass over the store's activity files.
 * @returns counts of scanned, removed, kept, skipped and failed files.
 */
async function waitForPendingWrites(tracker: ActivityCleanupTracker | undefined, canonical: string): Promise<void> {
    for (;;) {
        const pending = tracker?.pendingWrite?.(canonical)
        if (pending === undefined) return
        try {
            await pending
        } catch {
            return
        }
        // If the chain was replaced while awaiting, wait for the newer save too. If it is the same
        // already-settled promise (bookkeeping not yet cleaned up), no write remains pending.
        if (tracker?.pendingWrite?.(canonical) === pending) return
    }
}

export async function reconcileActivityFiles(
    ctx: ActivityCleanupContext,
    store: ActivityStore,
    tracker?: ActivityCleanupTracker,
    options: ReconcileActivityOptions = {},
): Promise<ActivityCleanupReport> {
    const report: ActivityCleanupReport = { scanned: 0, removed: 0, absent: 0, kept: 0, skipped: 0, failed: 0 }
    let entries
    try {
        entries = await store.list()
    } catch {
        return report
    }
    const sessionsDirectory = options.sessionsDirectory ?? resolveActivitySessionsDir(process.env)
    const nowMs = (options.now ?? Date.now)()
    let snapshot: WitnessSnapshot
    try {
        snapshot = await collectWitnesses(ctx, sessionsDirectory)
    } catch {
        // Without any witness snapshot nothing can be proven absent.
        report.scanned = entries.length
        report.kept = entries.length
        return report
    }
    for (const entry of entries) {
        report.scanned += 1
        const canonical = entry.sessionId
        try {
            if (tracker?.hasInFlight?.(canonical) === true) {
                report.skipped += 1
                continue
            }
            const present = snapshot.present.has(canonical) || isLive(ctx, canonical)
            if (present) {
                report.kept += 1
                continue
            }
            // A rejected stat is unknown, never proof of absence; a resolved value proves presence.
            let statState: 'present' | 'absent' | 'unknown' = 'absent'
            if (snapshot.statLookup !== undefined) {
                try {
                    statState = await snapshot.statLookup(canonical)
                } catch {
                    statState = 'unknown'
                }
            }
            if (statState !== 'absent') {
                report.kept += 1
                continue
            }
            const provenAbsent = (snapshot.proofSourceOk || snapshot.fsProofOk) && !snapshot.proofSourceFailed
            if (!provenAbsent) {
                report.kept += 1
                continue
            }
            // A settled call keeps its record in memory while its save is still queued. Wait for that
            // save chain before unlinking, then recheck both the tracker and the live/stat witnesses.
            if (tracker?.hasInFlight?.(canonical) === true) {
                report.skipped += 1
                continue
            }
            await waitForPendingWrites(tracker, canonical)
            if (tracker?.hasInFlight?.(canonical) === true) {
                report.skipped += 1
                continue
            }
            if (isLive(ctx, canonical)) {
                report.kept += 1
                continue
            }
            if (snapshot.statLookup !== undefined) {
                let afterState: 'present' | 'absent' | 'unknown' = 'absent'
                try {
                    afterState = await snapshot.statLookup(canonical)
                } catch {
                    afterState = 'unknown'
                }
                if (afterState !== 'absent') {
                    report.kept += 1
                    continue
                }
            }
            const removal = await store.remove(canonical)
            if (removal === 'removed') {
                report.removed += 1
                tracker?.forget?.(canonical)
            } else if (removal === 'absent') {
                report.absent += 1
                tracker?.forget?.(canonical)
            } else {
                report.failed += 1
            }
        } catch {
            report.failed += 1
        }
    }
    const storeDirectory = (store as unknown as { directory?: unknown }).directory
    if (typeof storeDirectory === 'string') {
        cleanupExpiredTemps(storeDirectory, nowMs, options.tempMaxAgeMs ?? DEFAULT_TEMP_MAX_AGE_MS)
    }
    return report
}

/**
 * Start the periodic cleanup loop and lifecycle hint listeners.
 * @returns a disposer that stops timers/listeners without deleting any activity files.
 */
export function startActivityCleanup(
    ctx: ActivityCleanupContext,
    store: ActivityStore,
    tracker?: ActivityCleanupTracker,
    options: StartActivityCleanupOptions = {},
): () => void {
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    const hintDelayMs = options.hintDelayMs ?? DEFAULT_HINT_DELAY_MS
    const hintSettleMs = options.hintSettleMs ?? DEFAULT_HINT_SETTLE_MS
    const warn = options.warn ?? ((message: string) => { console.warn('[codegraph] ' + message) })
    let stopped = false
    let running = false
    let pending = false
    let hintSoon: ReturnType<typeof setTimeout> | undefined
    let hintSettle: ReturnType<typeof setTimeout> | undefined

    const unref = (timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void => {
        const candidate = timer as { unref?: () => void }
        if (typeof candidate.unref === 'function') candidate.unref()
    }

    const run = async (): Promise<void> => {
        if (stopped) return
        if (running) { pending = true; return }
        running = true
        try {
            await reconcileActivityFiles(ctx, store, tracker, options)
        } catch (error) {
            try { warn('activity cleanup failed (' + (error instanceof Error ? error.name : 'unknown') + ')') } catch { /* ignore */ }
        } finally {
            running = false
        }
        if (pending && !stopped) {
            pending = false
            void run()
        }
    }
    const kick = (): void => { void run() }

    const initial = setTimeout(kick, options.initialDelayMs ?? 0)
    unref(initial)
    const interval = setInterval(kick, intervalMs)
    unref(interval)

    const onHint = (): void => {
        if (stopped) return
        if (hintSoon !== undefined) clearTimeout(hintSoon)
        hintSoon = setTimeout(kick, hintDelayMs)
        unref(hintSoon)
        if (hintSettle !== undefined) clearTimeout(hintSettle)
        hintSettle = setTimeout(kick, hintSettleMs)
        unref(hintSettle)
    }
    const offs: Array<() => unknown> = []
    if (typeof ctx.on === 'function') {
        try {
            const offSession = ctx.on('session/disposed', onHint)
            if (typeof offSession === 'function') offs.push(offSession)
        } catch { /* hints are optional */ }
        try {
            const offAgent = ctx.on('agent/disposed', onHint)
            if (typeof offAgent === 'function') offs.push(offAgent)
        } catch { /* hints are optional */ }
    }

    return () => {
        if (stopped) return
        stopped = true
        clearTimeout(initial)
        clearInterval(interval)
        if (hintSoon !== undefined) clearTimeout(hintSoon)
        if (hintSettle !== undefined) clearTimeout(hintSettle)
        hintSoon = undefined
        hintSettle = undefined
        for (const off of offs.splice(0)) {
            try { off() } catch { /* ignore */ }
        }
    }
}
