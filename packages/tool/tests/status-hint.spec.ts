import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatIndexedAt, indexStatusHint, indexStatusHintForTarget, readIndexFailureFile, readIndexStatus, readWatchState, sessionIdOf, watchStateHint, workspaceOf } from '../src/status-hint.ts'
import { resolveWorkspaceStoreDir, rootId, rootLabels, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codegraph-hint-'))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}

/** The unified graph store directory and root label the prompt hint reads for one workspace. */
function graphTarget(root: string): { directory: string; label: string } {
  const scope = scopeForRoots([root], resolveWorkspaceStoreDir(process.env))
  const ids = scope.roots.map(path => rootId(path))
  const labels = rootLabels(scope.roots.map((path, index) => ({ rootId: ids[index]!, path })))
  return {
    directory: workspaceGraphPaths(scope.storeDir, scope.graphId).directory,
    label: labels.get(ids[0]!) ?? scope.roots[0]!,
  }
}

/** Write sidecars into the unified workspace graph store the prompt hint reads. */
async function writeGraphFiles(root: string, files: Record<string, string>): Promise<void> {
  const { directory } = graphTarget(root)
  for (const [path, text] of Object.entries(files)) {
    const target = join(directory, path)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, text)
  }
}

const STATUS = {
  indexedAt: Date.UTC(2026, 10, 3, 1, 57),
  filesIndexed: 337,
  filesMinified: 23,
  nodeCount: 3074,
  edgeCount: 6786,
  unresolvedCount: 8337,
  unresolvedLikelyInternalCount: 2993,
}

const ENGINE = {
  requested: 'auto',
  actual: 'mixed',
  nativeFiles: 4,
  fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2, unsupportedLanguage: 0 },
}

/** One watcher degradation as the watcher records it: watching stopped, with the code that tripped. */
const WATCH = {
  watching: false,
  code: 'WATCH_COST_EXCEEDED',
  at: Date.UTC(2026, 10, 3, 2, 5),
}

const ROOTS = [
  { rootId: 'r-indexed', label: 'alpha', path: '/alpha', coverage: 'indexed' },
  { rootId: 'r-unindexed', label: 'beta', path: '/beta', coverage: 'unindexed' },
  { rootId: 'r-unavailable', label: 'gamma', path: '/gamma', coverage: 'unavailable' },
] as const

const SCOPE = {
  kind: 'graph',
  graphId: 'g-0123456789abcdef0123456789abcdef',
  legacy: false,
  partial: false,
  roots: ROOTS,
}

describe('readIndexStatus', () => {
  it('reads a well-formed summary', async () => {
    const root = await workspace({ '.codegraph/status.json': JSON.stringify(STATUS) })
    expect(readIndexStatus(root)).toEqual(STATUS)
  })

  it('answers undefined when the file is absent', async () => {
    const root = await workspace()
    expect(readIndexStatus(root)).toBeUndefined()
  })

  it('answers undefined when the file is not JSON', async () => {
    const root = await workspace({ '.codegraph/status.json': 'not json' })
    expect(readIndexStatus(root)).toBeUndefined()
  })

  it('answers undefined when the parsed value is JSON null', async () => {
    const root = await workspace({ '.codegraph/status.json': 'null' })
    expect(readIndexStatus(root)).toBeUndefined()
  })

  it('answers undefined for a JSON primitive', async () => {
    const root = await workspace({ '.codegraph/status.json': '42' })
    expect(readIndexStatus(root)).toBeUndefined()
  })

  it('answers undefined when the value is an array carrying none of the fields', async () => {
    const root = await workspace({ '.codegraph/status.json': '[1,2,3]' })
    expect(readIndexStatus(root)).toBeUndefined()
  })

  it('answers undefined when a field is missing', async () => {
    const partial = { ...STATUS } as Record<string, unknown>
    delete partial['unresolvedLikelyInternalCount']
    const root = await workspace({ '.codegraph/status.json': JSON.stringify(partial) })
    expect(readIndexStatus(root)).toBeUndefined()
  })

  it('answers undefined when a field carries the wrong type', async () => {
    const root = await workspace({ '.codegraph/status.json': JSON.stringify({ ...STATUS, filesIndexed: '337' }) })
    expect(readIndexStatus(root)).toBeUndefined()
  })

  it('reads a validated engine block beside the summary', async () => {
    const root = await workspace({ '.codegraph/status.json': JSON.stringify({ ...STATUS, engine: ENGINE }) })
    expect(readIndexStatus(root)).toEqual({ ...STATUS, engine: ENGINE })
  })

  it('keeps the legacy summary shape when the engine block is absent', async () => {
    const root = await workspace({ '.codegraph/status.json': JSON.stringify(STATUS) })
    expect(readIndexStatus(root)).not.toHaveProperty('engine')
  })

  it('reads a validated workspace scope beside the summary', async () => {
    const root = await workspace({ '.codegraph/status.json': JSON.stringify({ ...STATUS, scope: SCOPE }) })
    expect(readIndexStatus(root)).toEqual({ ...STATUS, scope: SCOPE })
  })

  it.each([
    ['a string scope', 'scope'],
    ['a null scope', null],
    ['a non-graph kind', { ...SCOPE, kind: 'workspace' }],
    ['a non-string graphId', { ...SCOPE, graphId: 7 }],
    ['a non-boolean legacy', { ...SCOPE, legacy: 'no' }],
    ['a non-boolean partial', { ...SCOPE, partial: 'yes' }],
    ['a non-array roots', { ...SCOPE, roots: {} }],
    ['a string root', { ...SCOPE, roots: ['root'] }],
    ['a null root', { ...SCOPE, roots: [null] }],
    ['a root without rootId', { ...SCOPE, roots: [{ label: 'alpha', path: '/alpha', coverage: 'indexed' }] }],
    ['a root with a non-string label', { ...SCOPE, roots: [{ ...ROOTS[0], label: 7 }] }],
    ['a root with a non-string path', { ...SCOPE, roots: [{ ...ROOTS[0], path: 7 }] }],
    ['a root with an unknown coverage', { ...SCOPE, roots: [{ ...ROOTS[0], coverage: 'partial' }] }],
  ])('drops a malformed workspace scope carrying %s but keeps the summary', async (_label, scope) => {
    const root = await workspace({ '.codegraph/status.json': JSON.stringify({ ...STATUS, scope }) })
    expect(readIndexStatus(root)).toEqual(STATUS)
    expect(readIndexStatus(root)).not.toHaveProperty('scope')
  })

  it.each([
    ['an unknown requested mode', { ...ENGINE, requested: 'unknown' }],
    ['an unknown actual engine', { ...ENGINE, actual: 'partial' }],
    ['a missing nativeFiles', { ...ENGINE, nativeFiles: undefined }],
    ['a non-numeric nativeFiles', { ...ENGINE, nativeFiles: '4' }],
    ['null fallback', { ...ENGINE, fallback: null }],
    ['missing fallback counts', { ...ENGINE, fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 2 } }],
    ['a non-numeric fallback count', { ...ENGINE, fallback: { ...ENGINE.fallback, declined: '2' } }],
  ])('drops a malformed engine block carrying %s but keeps the summary', async (_label, engine) => {
    for (const raw of [engine, null, 'auto']) {
      const root = await workspace({ '.codegraph/status.json': JSON.stringify({ ...STATUS, engine: raw }) })
      expect(readIndexStatus(root)).toEqual(STATUS)
      expect(readIndexStatus(root)).not.toHaveProperty('engine')
    }
  })
})

describe('formatIndexedAt', () => {
  it('renders UTC at minute precision', () => {
    expect(formatIndexedAt(Date.UTC(2026, 10, 3, 1, 57, 44))).toBe('2026-11-03T01:57Z')
  })
})

describe('indexStatusHint', () => {
  it('names the workspace it cannot see when the session has none', () => {
    expect(indexStatusHint(undefined)).toBe(
      'This session has no workspace bound, so codegraph needs an explicit project_path on every call.',
    )
  })

  it('reports only stable availability from the summary', async () => {
    const root = await workspace()
    await writeGraphFiles(root, { 'status.json': JSON.stringify(STATUS) })
    expect(indexStatusHint(root)).toBe(
      `A code graph for ${graphTarget(root).label} is available. Call codegraph status for counts, freshness and engine details.`,
    )
  })

  it('keeps the prompt text unchanged when only counts, age or engine usage change', async () => {
    const root = await workspace()
    await writeGraphFiles(root, { 'status.json': JSON.stringify(STATUS) })
    const before = indexStatusHint(root)
    await writeGraphFiles(root, {
      'status.json': JSON.stringify({ ...STATUS, indexedAt: STATUS.indexedAt + 60_000, nodeCount: 9, edgeCount: 10, filesMinified: 0, engine: ENGINE }),
    })
    expect(indexStatusHint(root)).toBe(before)
    expect(before).not.toContain(String(STATUS.nodeCount))
    expect(before).not.toContain('Extraction engine')
  })

  it('uses the same availability sentence for an index without a summary', async () => {
    const withGraph = await workspace()
    await writeGraphFiles(withGraph, { 'codegraph.db': '' })
    expect(indexStatusHint(withGraph)).toBe(
      `A code graph for ${graphTarget(withGraph).label} is available. Call codegraph status for counts, freshness and engine details.`,
    )
  })

  it('says so plainly when nothing has been indexed', async () => {
    const empty = await workspace()
    expect(indexStatusHint(empty)).toBe(
      `No code graph exists for ${graphTarget(empty).label} yet. Call codegraph_index once to build one; queries fail until then.`,
    )
  })

  it('appends a watcher degradation to the availability line instead of replacing it', async () => {
    // "The graph exists" and "nothing refreshes it" are both facts about this workspace; a prompt
    // line that dropped either half would mislead about the graph or about the editing loop.
    const root = await workspace()
    await writeGraphFiles(root, {
      'status.json': JSON.stringify({ ...STATUS, filesMinified: 0 }),
      'watch-state.json': JSON.stringify(WATCH),
    })
    const hint = indexStatusHint(root)
    expect(hint).toContain(`A code graph for ${graphTarget(root).label} is available.`)
    expect(hint).toContain('Live rebuilding is NOT running')
    expect(hint).toContain('WATCH_COST_EXCEEDED')
  })

  it('reports partial coverage naming roots that are not fully indexed', async () => {
    const root = await workspace()
    await writeGraphFiles(root, {
      'status.json': JSON.stringify({
        ...STATUS,
        scope: { ...SCOPE, partial: true, roots: ROOTS },
      }),
    })
    const hint = indexStatusHint(root)
    expect(hint).toContain('Coverage is partial; roots not fully indexed: beta, gamma.')
  })

  it('does not report partial coverage when every listed root is indexed', async () => {
    const root = await workspace()
    await writeGraphFiles(root, {
      'status.json': JSON.stringify({
        ...STATUS,
        scope: { ...SCOPE, partial: true, roots: [ROOTS[0]] },
      }),
    })
    expect(indexStatusHint(root)).not.toContain('Coverage is partial')
  })

  it('does not report root coverage when the scope is not partial', async () => {
    const root = await workspace()
    await writeGraphFiles(root, {
      'status.json': JSON.stringify({
        ...STATUS,
        scope: { ...SCOPE, partial: false, roots: ROOTS },
      }),
    })
    expect(indexStatusHint(root)).not.toContain('Coverage is partial')
  })

  it('answers the same no-workspace sentence for an undefined prompt target', () => {
    expect(indexStatusHintForTarget(undefined)).toBe(
      'This session has no workspace bound, so codegraph needs an explicit project_path on every call.',
    )
  })
})

describe('readIndexFailureFile', () => {
  it('reads the failure record written beside a legacy project graph', async () => {
    const failure = { failedAt: Date.UTC(2026, 10, 3, 2, 5), message: 'index failed', source: 'auto' }
    const root = await workspace({ '.codegraph/last-error.json': JSON.stringify(failure) })
    expect(readIndexFailureFile(root)).toEqual(failure)
  })
})

describe('readWatchState', () => {
  it('reads a recorded degradation', async () => {
    const root = await workspace({ '.codegraph/watch-state.json': JSON.stringify(WATCH) })
    expect(readWatchState(root)).toEqual(WATCH)
  })

  it('answers undefined when the file is absent', async () => {
    expect(readWatchState(await workspace())).toBeUndefined()
  })

  it('answers undefined when the file is not JSON', async () => {
    const root = await workspace({ '.codegraph/watch-state.json': 'not json' })
    expect(readWatchState(root)).toBeUndefined()
  })

  it('answers undefined for a JSON null or primitive', async () => {
    for (const raw of ['null', '42']) {
      const root = await workspace({ '.codegraph/watch-state.json': raw })
      expect(readWatchState(root)).toBeUndefined()
    }
  })

  it('answers undefined without a boolean `watching`', async () => {
    for (const raw of [{ at: 1 }, { watching: 'no', at: 1 }]) {
      const root = await workspace({ '.codegraph/watch-state.json': JSON.stringify(raw) })
      expect(readWatchState(root)).toBeUndefined()
    }
  })

  it('answers undefined without a numeric `at`', async () => {
    const root = await workspace({ '.codegraph/watch-state.json': JSON.stringify({ watching: false, at: '1' }) })
    expect(readWatchState(root)).toBeUndefined()
  })

  it('keeps the boolean half when the recorded code is not text', async () => {
    // A record this reader cannot fully trust still carries the fact that matters: watching is off.
    const root = await workspace({
      '.codegraph/watch-state.json': JSON.stringify({ watching: false, code: 7, at: 1 }),
    })
    expect(readWatchState(root)).toEqual({ watching: false, at: 1 })
  })
})

describe('watchStateHint', () => {
  it('says nothing while watching is running', async () => {
    const root = await workspace({ '.codegraph/watch-state.json': JSON.stringify({ watching: true, at: 1 }) })
    expect(watchStateHint(root)).toBe('')
  })

  it('says nothing when no state was ever recorded', async () => {
    expect(watchStateHint(await workspace())).toBe('')
  })

  it('quotes the reason code the watcher recorded', async () => {
    const root = await workspace({ '.codegraph/watch-state.json': JSON.stringify(WATCH) })
    expect(watchStateHint(root)).toBe(
      `Live rebuilding is NOT running for ${root}: watching stopped, so edits will not refresh the `
      + 'graph on their own — run codegraph_index after changes. Reasons code: WATCH_COST_EXCEEDED.',
    )
  })

  it('still reports the degradation when the record carries no code', async () => {
    const root = await workspace({ '.codegraph/watch-state.json': JSON.stringify({ watching: false, at: 1 }) })
    expect(watchStateHint(root)).toContain('Live rebuilding is NOT running')
    expect(watchStateHint(root)).not.toContain('Reasons code')
  })
})

describe('workspaceOf', () => {
  it("reads the public assembly context's session workspace", () => {
    expect(workspaceOf({ session: { header: { cwd: '/repo' } } })).toBe('/repo')
  })

  it('answers undefined for a session without a workspace', () => {
    expect(workspaceOf({ session: {} })).toBeUndefined()
    expect(workspaceOf({ session: { header: {} } })).toBeUndefined()
  })

  it('answers undefined for a blank workspace', () => {
    expect(workspaceOf({ session: { header: { cwd: '   ' } } })).toBeUndefined()
  })

  it('answers undefined for a non-string workspace', () => {
    expect(workspaceOf({ session: { header: { cwd: 42 } } })).toBeUndefined()
  })

  it('answers undefined for an assembly context that carries no session', () => {
    expect(workspaceOf(undefined)).toBeUndefined()
    expect(workspaceOf({})).toBeUndefined()
  })

  it('does not read the private agent field the host also passes', () => {
    expect(workspaceOf({ agent: { session: { header: { cwd: '/repo' } } } })).toBeUndefined()
  })
})

describe('sessionIdOf', () => {
  it("reads the public assembly context's session id", () => {
    expect(sessionIdOf({ session: { id: 'session-1' } })).toBe('session-1')
  })

  it('answers undefined for a missing, blank, or non-string session id', () => {
    expect(sessionIdOf(undefined)).toBeUndefined()
    expect(sessionIdOf({})).toBeUndefined()
    expect(sessionIdOf({ session: {} })).toBeUndefined()
    expect(sessionIdOf({ session: { id: '  ' } })).toBeUndefined()
    expect(sessionIdOf({ session: { id: 42 } })).toBeUndefined()
  })

  it('does not read the private agent field the host also passes', () => {
    expect(sessionIdOf({ agent: { id: 'agent-1' } })).toBeUndefined()
  })
})
