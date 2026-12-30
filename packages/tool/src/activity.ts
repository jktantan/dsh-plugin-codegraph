/**
 * Per-session tool-call telemetry for the codegraph dashboard.
 *
 * The panel must be able to tell whether codegraph or codegraph_index was *really* invoked in the
 * current session, so records are written at the tool execute wrappers, not from a prompt hint or a
 * cached status. A call that a policy blocks before reaching execute never creates a record; a call
 * that runs and fails is recorded with its error. The tracker is process-local and, when given an
 * {@link ActivityStore}, lazily loads a session's settled history from disk and saves after each
 * call settles so the dashboard survives a host restart.
 * @module @jktantan/dsh-plugin-codegraph-tool/activity
 */
import { canonicalActivitySessionId, MAX_ACTIVITY_RECENT_CALLS } from './activity-store.ts'
import type { ActivityStore, PersistedActivityV1, PersistedToolCallRecord } from './activity-store.ts'

/** The two model-facing tools this package owns. */
export type ToolActivityName = 'codegraph' | 'codegraph_index';

/** One call's request-level identity, captured before the work starts. */
export interface ToolCallRequest {
    readonly tool: ToolActivityName
    readonly operation: string
    readonly subject?: string
}

/** Optional outcome details a tool reports after it resolves successfully. */
export interface ToolCallOutcome {
    readonly background?: boolean
    readonly status?: string
}

/** One tool invocation as rendered by the session dashboard. */
export interface ToolCallRecord {
    /** Monotonic within a session; stable React/UI key. */
    readonly id: number
    readonly tool: ToolActivityName
    readonly operation: string
    readonly subject?: string
    /** Epoch milliseconds when execute began. */
    readonly startedAt: number
    /** Wall duration once settled, or `null` while the call is still running. */
    readonly durationMs: number | null
    /** `true` success, `false` failure, `null` while in flight. */
    readonly ok: boolean | null
    readonly background: boolean
    readonly status?: string
    readonly error?: string
}

/** Aggregate view for one session, newest calls first. */
export interface ToolActivitySummary {
    readonly totalCalls: number
    readonly queryCalls: number
    readonly indexCalls: number
    readonly failedCalls: number
    readonly inFlightCalls: number
    readonly lastCallAt: number | null
    readonly lastTool: ToolActivityName | null
    readonly lastOperation: string | null
    readonly calls: readonly ToolCallRecord[]
}

/** Recorder + reader handed from plugin apply to the tool wrappers and panel routes. */
export interface ToolActivityTracker {
    /**
     * Run one tool body while recording its real invocation and outcome.
     * @param sessionId - owning session, or undefined when the invocation has none (not recorded).
     * @param request - tool name, operation and optional subject.
     * @param work - the actual tool body.
     * @param outcome - optional supplier for background/status details on success.
     * @returns whatever `work` resolves to; rejections pass through unchanged after recording.
     */
    track<T>(
        sessionId: string | undefined,
        request: ToolCallRequest,
        work: () => Promise<T>,
        outcome?: (value: T) => ToolCallOutcome,
    ): Promise<T>
    /** Return the current summary for a session; an unseen session yields zeroed counts and no calls. */
    summary(sessionId: string): ToolActivitySummary
    /** Drop the in-memory state for a session unless it still has an in-flight call. */
    forget(sessionId: string): void
    /** Whether the session currently has an unsettled call in memory. */
    hasInFlight(sessionId: string): boolean
    /** Current queued save for the session, if any; resolves once that save has settled. */
    pendingWrite(sessionId: string): Promise<void> | undefined
}

/** Construction options for {@link createToolActivityTracker}. */
export interface ToolActivityTrackerOptions {
    /** Clock injection for deterministic tests. */
    readonly now?: () => number
    /** Optional persistence port; omit for the original process-local behavior. */
    readonly store?: ActivityStore
}

interface MutableCallRecord {
    readonly id: number
    readonly tool: ToolActivityName
    readonly operation: string
    readonly subject?: string
    readonly startedAt: number
    durationMs: number | null
    ok: boolean | null
    background: boolean
    status?: string
    error?: string
}

interface SessionActivityState {
    nextId: number
    totalCalls: number
    queryCalls: number
    indexCalls: number
    failedCalls: number
    lastCallAt: number | null
    lastTool: ToolActivityName | null
    lastOperation: string | null
    readonly calls: MutableCallRecord[]
}

const MAX_TRACKED_SESSIONS = 200;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function emptySessionState(): SessionActivityState {
    return {
        nextId: 1,
        totalCalls: 0,
        queryCalls: 0,
        indexCalls: 0,
        failedCalls: 0,
        lastCallAt: null,
        lastTool: null,
        lastOperation: null,
        calls: [],
    };
}

function zeroSummary(): ToolActivitySummary {
    return {
        totalCalls: 0,
        queryCalls: 0,
        indexCalls: 0,
        failedCalls: 0,
        inFlightCalls: 0,
        lastCallAt: null,
        lastTool: null,
        lastOperation: null,
        calls: [],
    };
}

function bump(value: number): number {
    return value >= MAX_SAFE ? MAX_SAFE : value + 1;
}

function failureText(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.length > 300 ? message.slice(0, 297) + '...' : message;
}

function stateFromSnapshot(snapshot: PersistedActivityV1): SessionActivityState {
    let maxId = 0;
    const calls: MutableCallRecord[] = snapshot.calls.map((call): MutableCallRecord => {
        if (call.id > maxId) maxId = call.id;
        return {
            id: call.id,
            tool: call.tool,
            operation: call.operation,
            ...call.subject === undefined ? {} : { subject: call.subject },
            startedAt: call.startedAt,
            durationMs: call.durationMs,
            ok: call.ok,
            background: call.background,
            ...call.status === undefined ? {} : { status: call.status },
            ...call.error === undefined ? {} : { error: call.error },
        };
    });
    return {
        nextId: Math.max(snapshot.nextId, maxId + 1, 1),
        totalCalls: snapshot.totalCalls,
        queryCalls: snapshot.queryCalls,
        indexCalls: snapshot.indexCalls,
        failedCalls: snapshot.failedCalls,
        lastCallAt: snapshot.lastCallAt,
        lastTool: snapshot.lastTool,
        lastOperation: snapshot.lastOperation,
        calls,
    };
}

function hasInFlightState(state: SessionActivityState): boolean {
    return state.calls.some(call => call.ok === null);
}

function settledSnapshot(sessionId: string, state: SessionActivityState, updatedAt: number): PersistedActivityV1 {
    const calls: PersistedToolCallRecord[] = [];
    for (const record of state.calls) {
        if (record.ok === null || calls.length >= MAX_ACTIVITY_RECENT_CALLS) continue;
        calls.push({
            id: record.id,
            tool: record.tool,
            operation: record.operation,
            ...record.subject === undefined ? {} : { subject: record.subject },
            startedAt: record.startedAt,
            durationMs: record.durationMs,
            ok: record.ok,
            background: record.background,
            ...record.status === undefined ? {} : { status: record.status },
            ...record.error === undefined ? {} : { error: record.error },
        });
    }
    return {
        version: 1,
        sessionId,
        updatedAt,
        nextId: state.nextId,
        totalCalls: state.totalCalls,
        queryCalls: state.queryCalls,
        indexCalls: state.indexCalls,
        failedCalls: state.failedCalls,
        lastCallAt: state.lastCallAt,
        lastTool: state.lastTool,
        lastOperation: state.lastOperation,
        calls,
    };
}

/**
 * Create a tracker. One instance is shared by the tool wrappers and the panel routes of a single
 * plugin apply; tests can construct their own without touching global state.
 * @param nowOrOptions - clock injection (legacy positional form) or options with clock and store.
 */
export function createToolActivityTracker(nowOrOptions?: (() => number) | ToolActivityTrackerOptions): ToolActivityTracker {
    const options: ToolActivityTrackerOptions = typeof nowOrOptions === 'function'
        ? { now: nowOrOptions }
        : nowOrOptions ?? {};
    const now = options.now ?? Date.now;
    const store = options.store;
    const sessions = new Map<string, SessionActivityState>();
    const saveChains = new Map<string, Promise<void>>();

    function evictIfNeeded(): void {
        let excess = sessions.size - MAX_TRACKED_SESSIONS;
        if (excess <= 0) return;
        for (const [key, state] of sessions) {
            if (excess <= 0) break;
            if (hasInFlightState(state)) continue;
            sessions.delete(key);
            excess -= 1;
        }
    }

    function loadSnapshot(canonical: string): PersistedActivityV1 | undefined {
        if (store === undefined) return undefined;
        try {
            return store.load(canonical);
        } catch {
            return undefined;
        }
    }

    /** State for a tool invocation: existing memory, else loaded history, else empty (cached). */
    function stateFor(canonical: string): SessionActivityState {
        const existing = sessions.get(canonical);
        if (existing !== undefined) return existing;
        const snapshot = loadSnapshot(canonical);
        const state = snapshot === undefined ? emptySessionState() : stateFromSnapshot(snapshot);
        sessions.set(canonical, state);
        evictIfNeeded();
        return state;
    }

    /** State for a read-only summary: only cache sessions whose history actually loaded. */
    function stateForSummary(canonical: string): SessionActivityState | undefined {
        const existing = sessions.get(canonical);
        if (existing !== undefined) return existing;
        const snapshot = loadSnapshot(canonical);
        if (snapshot === undefined) return undefined;
        const state = stateFromSnapshot(snapshot);
        sessions.set(canonical, state);
        evictIfNeeded();
        return state;
    }

    async function persist(canonical: string, state: SessionActivityState): Promise<void> {
        if (store === undefined) return;
        const snapshot = settledSnapshot(canonical, state, now());
        const previous = saveChains.get(canonical) ?? Promise.resolve();
        const next = previous.then(async () => {
            try {
                await store.save(canonical, snapshot);
            } catch {
                // Persistence failures must never affect the tool call or later saves.
            }
        });
        saveChains.set(canonical, next);
        try {
            await next;
        } catch {
            // Unreachable because the chain body swallows every error; keep the guarantee local.
        }
        if (saveChains.get(canonical) === next) saveChains.delete(canonical);
    }

    return {
        async track<T>(
            sessionId: string | undefined,
            request: ToolCallRequest,
            work: () => Promise<T>,
            outcome?: (value: T) => ToolCallOutcome,
        ): Promise<T> {
            const canonical = canonicalActivitySessionId(sessionId);
            if (canonical === undefined) return work();
            const state = stateFor(canonical);
            const startedAt = now();
            state.nextId = state.nextId >= MAX_SAFE ? MAX_SAFE : state.nextId + 1;
            const record: MutableCallRecord = {
                id: state.nextId - 1,
                tool: request.tool,
                operation: request.operation,
                ...request.subject === undefined || request.subject === '' ? {} : { subject: request.subject },
                startedAt,
                durationMs: null,
                ok: null,
                background: false,
            };
            state.totalCalls = bump(state.totalCalls);
            if (request.tool === 'codegraph') state.queryCalls = bump(state.queryCalls);
            else state.indexCalls = bump(state.indexCalls);
            state.lastCallAt = startedAt;
            state.lastTool = request.tool;
            state.lastOperation = request.operation;
            state.calls.unshift(record);
            if (state.calls.length > MAX_ACTIVITY_RECENT_CALLS) state.calls.length = MAX_ACTIVITY_RECENT_CALLS;
            let threw = false;
            let failure: unknown;
            let value: T | undefined;
            try {
                value = await work();
                const details = outcome?.(value as T);
                record.ok = true;
                record.durationMs = Math.max(0, now() - startedAt);
                if (details !== undefined) {
                    record.background = details.background === true;
                    if (details.status !== undefined) record.status = details.status;
                }
            } catch (error) {
                threw = true;
                failure = error;
                record.ok = false;
                record.durationMs = Math.max(0, now() - startedAt);
                record.error = failureText(error);
                state.failedCalls = bump(state.failedCalls);
            }
            await persist(canonical, state);
            if (threw) throw failure;
            return value as T;
        },

        summary(sessionId: string): ToolActivitySummary {
            const canonical = canonicalActivitySessionId(sessionId);
            if (canonical === undefined) return zeroSummary();
            const state = stateForSummary(canonical);
            if (state === undefined) return zeroSummary();
            const calls = state.calls.map((record): ToolCallRecord => ({
                id: record.id,
                tool: record.tool,
                operation: record.operation,
                ...record.subject === undefined ? {} : { subject: record.subject },
                startedAt: record.startedAt,
                durationMs: record.durationMs,
                ok: record.ok,
                background: record.background,
                ...record.status === undefined ? {} : { status: record.status },
                ...record.error === undefined ? {} : { error: record.error },
            }));
            return {
                totalCalls: state.totalCalls,
                queryCalls: state.queryCalls,
                indexCalls: state.indexCalls,
                failedCalls: state.failedCalls,
                inFlightCalls: calls.filter(call => call.ok === null).length,
                lastCallAt: state.lastCallAt,
                lastTool: state.lastTool,
                lastOperation: state.lastOperation,
                calls,
            };
        },

        forget(sessionId: string): void {
            const canonical = canonicalActivitySessionId(sessionId);
            if (canonical === undefined) return;
            const state = sessions.get(canonical);
            if (state !== undefined && hasInFlightState(state)) return;
            sessions.delete(canonical);
        },

        hasInFlight(sessionId: string): boolean {
            const canonical = canonicalActivitySessionId(sessionId);
            if (canonical === undefined) return false;
            const state = sessions.get(canonical);
            return state !== undefined && hasInFlightState(state);
        },

        pendingWrite(sessionId: string): Promise<void> | undefined {
            const canonical = canonicalActivitySessionId(sessionId);
            if (canonical === undefined) return undefined;
            return saveChains.get(canonical);
        },
    };
}
