import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { rootId, rootLabels, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import type { FileExtraction, RawCall, RawDefinition } from '../src/extract.ts'
import { DEFAULT_EXCLUDE } from '../src/index.ts'
import { resolveWorkspace } from '../src/resolve.ts'
import type { ExtractedFile } from '../src/resolve.ts'
import type { RustEngine, RustExtractionDiagnostics, RustExtractInput } from '../src/rust-engine.ts'
import { extractWithRust, installRustEngineForTests, installRustExtractConcurrencyForTests, loadRustEngine, RUST_LANGUAGES } from '../src/rust-engine.ts'
import { LANGUAGE_TABLE } from '../src/languages.ts'
import { writeWorkspaceGraph } from '../src/schema-v5.ts'
import type { WorkspaceWriteInput } from '../src/schema-v5.ts'
import { indexWorkspace } from '../src/workspace-index.ts'
import type { WorkspaceIndexInput, WorkspaceIndexRoot } from '../src/workspace-index.ts'
import type { WalkConfig } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const EMPTY_EXTRACTION: FileExtraction = { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }
const tempDirs: string[] = []
afterEach(() => {
  installRustEngineForTests(undefined)
  installRustExtractConcurrencyForTests(undefined)
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A real signal whose abort fires at a chosen throwIfAborted gate, for testing pre-commit checkpoints. */
function countedSignal(controller: AbortController, reason: Error, abortOnCheck: number) {
  const real = controller.signal
  let checks = 0
  return {
    signal: {
      get aborted() { return real.aborted },
      get reason() { return real.reason },
      throwIfAborted() {
        checks += 1
        if (checks === abortOnCheck && !real.aborted) controller.abort(reason)
        real.throwIfAborted()
      },
      addEventListener: real.addEventListener.bind(real),
      removeEventListener: real.removeEventListener.bind(real),
    } as unknown as AbortSignal,
    checks: () => checks,
  }
}

const graphRoots = [{ rootId: 'r-cancel', path: '/ws/cancel', label: 'cancel', position: 0, available: true }]
function graphInput(indexedAt: number): WorkspaceWriteInput {
  return { graphId: 'g-cancel', roots: graphRoots, files: [], nodes: [], edges: [], unresolved: [], indexedAt }
}
const schemaDir = () => { const dir = mkdtempSync(join(tmpdir(), 'cg-cancel-schema-')); tempDirs.push(dir); return dir }

describe('schema-v5 cancellation checkpoints', () => {
  it('aborts a fresh full write at every checkpoint without leaving a database or temp files', async () => {
    const dir = schemaDir()
    for (let abortAt = 1; abortAt <= 9; abortAt++) {
      const controller = new AbortController()
      const reason = new Error(`cancel fresh write at ${abortAt}`)
      const gate = countedSignal(controller, reason, abortAt)
      const database = join(dir, `fresh-${abortAt}`, 'codegraph.db')
      await expect(writeWorkspaceGraph(database, graphInput(1), gate.signal), `abort at ${abortAt}`).rejects.toBe(reason)
      const parent = join(dir, `fresh-${abortAt}`)
      expect(existsSync(parent) ? readdirSync(parent) : [], `leftovers after abort ${abortAt}`).toEqual([])
    }
  })

  it('rolls back an in-place write at every checkpoint and leaves the committed bytes untouched', async () => {
    const dir = join(schemaDir(), 'existing')
    const database = join(dir, 'codegraph.db')
    await writeWorkspaceGraph(database, graphInput(1))
    const beforeBytes = readFileSync(database)
    const beforeEntries = readdirSync(dir).sort()
    for (let abortAt = 1; abortAt <= 7; abortAt++) {
      const controller = new AbortController()
      const reason = new Error(`cancel in-place write at ${abortAt}`)
      const gate = countedSignal(controller, reason, abortAt)
      await expect(writeWorkspaceGraph(database, graphInput(100 + abortAt), gate.signal), `abort at ${abortAt}`).rejects.toBe(reason)
      expect(readFileSync(database).equals(beforeBytes), `database changed after abort ${abortAt}`).toBe(true)
      expect(readdirSync(dir).sort(), `store changed after abort ${abortAt}`).toEqual(beforeEntries)
    }
  })
})

describe('resolveWorkspace cancellation', () => {
  it('stops inside the pass-two call loop with the caller-supplied abort reason', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled during resolution')
    const definition: RawDefinition = {
      key: '0:0', parentKey: null, kind: 'function', name: 'caller', container: [],
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 20, isExported: true,
      isAsync: false, isStatic: false, isAbstract: false, visibility: null, signature: null,
      docstring: null, typeParameters: [], decorators: [],
    }
    const call: RawCall = { callerKey: '0:0', calleeName: 'helper', line: 1, column: 10, isMemberCall: false }
    let triggered = false
    let reads = 0
    const extraction: FileExtraction = {
      definitions: [definition], imports: [], heritage: [], instantiations: [], typeReferences: [],
      get calls(): RawCall[] {
        reads += 1
        triggered = true
        controller.abort(reason)
        return [call]
      },
    }
    const file: ExtractedFile = {
      path: 'src/a.ts', language: 'typescript', size: 1, modifiedAt: 1, contentHash: 'hash', lineCount: 1, extraction,
    }
    expect(() => resolveWorkspace([file], 10, { signal: controller.signal })).toThrow(reason)
    expect(triggered).toBe(true)
    expect(reads).toBe(1)
  })
})

const localFs = await (async (): Promise<ParseCacheFileSystem> => {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
})()
const WALK: WalkConfig = {
  exclude: [...DEFAULT_EXCLUDE], respectGitignore: true, skipMinified: true,
  maxFileBytes: 2_000_000, maxFiles: 50_000, concurrency: 1,
  reuseParsedCache: true, cacheVerify: 'stat',
}
function workspaceRoots(paths: readonly string[]): WorkspaceIndexRoot[] {
  const refs = paths.map(path => ({ rootId: rootId(path), path }))
  const labels = rootLabels(refs)
  return refs.map((ref, position) => ({ ...ref, label: labels.get(ref.rootId) ?? ref.path, position }))
}
const store = () => { const dir = mkdtempSync(join(tmpdir(), 'cg-cancel-store-')); tempDirs.push(dir); return dir }

describe('indexWorkspace cancellation', () => {
  it('rejects a pre-aborted build before creating the graph directory', async () => {
    const root = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const dir = store()
    const roots = workspaceRoots([root])
    const graphId = workspaceGraphId(roots.map(entry => entry.rootId))
    const paths = workspaceGraphPaths(dir, graphId)
    const controller = new AbortController()
    const reason = new Error('cancelled before walk')
    controller.abort(reason)
    await expect(indexWorkspace({ graphId, storeDir: dir, roots, config: WALK, fs: localFs, indexedAt: 1, signal: controller.signal })).rejects.toBe(reason)
    for (const path of [paths.database, paths.status, paths.manifest, paths.failure, paths.cache]) expect(existsSync(path)).toBe(false)
    expect(existsSync(paths.directory)).toBe(false)
  })

  it('aborts during the second root walk after the first was extracted and publishes no graph, status, manifest or failure', async () => {
    const rootA = await writeProject({ 'src/a.ts': 'export function alpha() { return 1 }\n' })
    const rootB = await writeProject({ 'src/b.ts': 'export function beta() { return 2 }\n' })
    const dir = store()
    const roots = workspaceRoots([rootA, rootB])
    const graphId = workspaceGraphId(roots.map(entry => entry.rootId))
    const paths = workspaceGraphPaths(dir, graphId)
    const controller = new AbortController()
    const reason = new Error('cancelled while walking second root')
    let probes = 0
    const input: WorkspaceIndexInput = {
      graphId, storeDir: dir, roots, config: WALK, fs: localFs, indexedAt: 1, signal: controller.signal,
      probeRoot: async () => {
        probes += 1
        if (probes === 2) controller.abort(reason)
        return 'available'
      },
    }
    await expect(indexWorkspace(input)).rejects.toBe(reason)
    expect(probes).toBe(2)
    for (const path of [paths.database, paths.status, paths.manifest, paths.failure, paths.cache]) expect(existsSync(path)).toBe(false)
    expect(existsSync(paths.directory)).toBe(false)
  })
})

interface ActiveCall { readonly inputs: RustExtractInput[]; readonly resolve: (raw: string) => void; readonly reject: (reason: unknown) => void }

function controllableEngine() {
  let next = 1
  const begun: number[] = []
  const cancelled: number[] = []
  const ended: number[] = []
  const calls: number[] = []
  const active = new Map<number, ActiveCall>()
  const engine: RustEngine = {
    beginExtraction() { const id = next++; begun.push(id); return id },
    cancelExtraction(id) {
      cancelled.push(id)
      const pending = active.get(id)
      if (pending !== undefined) { active.delete(id); pending.reject(new Error('extraction cancelled')) }
    },
    endExtraction(id) { ended.push(id) },
    extractWorkspace(inputs, _rules, cancellationId) {
      if (cancellationId === undefined) throw new Error('expected a cancellation token')
      calls.push(cancellationId)
      return new Promise<string>((resolve, reject) => { active.set(cancellationId, { inputs, resolve, reject }) })
    },
  }
  const release = (id: number): void => {
    const pending = active.get(id)
    if (pending === undefined) throw new Error('no active engine call ' + id)
    active.delete(id)
    pending.resolve(JSON.stringify({
      results: pending.inputs.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })),
      supported: ['typescript'],
    }))
  }
  return { engine, begun, cancelled, ended, calls, active, release }
}

const rustInput = (path: string): RustExtractInput => ({ path, language: 'typescript', text: `export const value = ${JSON.stringify(path)}` })

describe('extractWithRust cancellation', () => {
  it('cancels only the aborted active call and leaves another call and later calls unaffected', async () => {
    const state = controllableEngine()
    const controllerA = new AbortController()
    const reasonA = new Error('cancel call A')
    const first = extractWithRust([rustInput('a.ts')], state.engine, undefined, controllerA.signal)
    await vi.waitFor(() => expect(state.calls).toHaveLength(1))
    const second = extractWithRust([rustInput('b.ts')], state.engine)
    await vi.waitFor(() => expect(state.calls).toHaveLength(2))
    const [idA, idB] = state.begun
    controllerA.abort(reasonA)
    await expect(first).rejects.toBe(reasonA)
    expect(state.cancelled).toEqual([idA])
    expect(state.ended).toEqual([idA])
    expect(state.active.has(idB!)).toBe(true)
    state.release(idB!)
    const secondResult = await second
    expect([...secondResult!.keys()]).toEqual(['b.ts'])
    expect(state.cancelled).toEqual([idA])
    expect(state.ended).toEqual([idA, idB])
    const third = extractWithRust([rustInput('c.ts')], state.engine)
    await vi.waitFor(() => expect(state.calls).toHaveLength(3))
    const idC = state.begun[2]!
    expect(state.cancelled).not.toContain(idC)
    state.release(idC)
    const thirdResult = await third
    expect([...thirdResult!.keys()]).toEqual(['c.ts'])
    expect(state.ended).toContain(idC)
  })

  it('removes an aborted slot waiter without starting its engine call or consuming the held slot', async () => {
    installRustExtractConcurrencyForTests(1)
    const state = controllableEngine()
    const first = extractWithRust([rustInput('a.ts')], state.engine)
    await vi.waitFor(() => expect(state.calls).toHaveLength(1))
    const idA = state.begun[0]!
    const controllerB = new AbortController()
    const reasonB = new Error('cancel waiting call B')
    const second = extractWithRust([rustInput('b.ts')], state.engine, undefined, controllerB.signal)
    await vi.waitFor(() => expect(state.begun).toHaveLength(2))
    const idB = state.begun[1]!
    await Promise.resolve()
    expect(state.calls).toEqual([idA])
    expect(state.active.has(idB)).toBe(false)
    controllerB.abort(reasonB)
    await expect(second).rejects.toBe(reasonB)
    expect(state.cancelled).toEqual([idB])
    expect(state.ended).toEqual([idB])
    expect(state.calls).toEqual([idA])
    expect(state.active.has(idA)).toBe(true)
    state.release(idA)
    const firstResult = await first
    expect([...firstResult!.keys()]).toEqual(['a.ts'])
    const third = extractWithRust([rustInput('c.ts')], state.engine)
    await vi.waitFor(() => expect(state.calls).toHaveLength(2))
    const idC = state.begun[2]!
    expect(state.cancelled).toEqual([idB])
    state.release(idC)
    const thirdResult = await third
    expect([...thirdResult!.keys()]).toEqual(['c.ts'])
    expect(state.ended).toContain(idC)
  })

  it('rejects before registering a token when the signal is already aborted', async () => {
    const state = controllableEngine()
    const controller = new AbortController()
    const reason = new Error('already cancelled')
    controller.abort(reason)
    const diagnostics: RustExtractionDiagnostics = {}
    await expect(extractWithRust([rustInput('a.ts')], state.engine, diagnostics, controller.signal)).rejects.toBe(reason)
    expect(state.begun).toEqual([])
    expect(state.cancelled).toEqual([])
    expect(state.calls).toEqual([])
    expect(diagnostics).toEqual({})
  })
})

const addon = loadRustEngine()
const nativeApi = addon !== undefined
  && typeof addon.beginExtraction === 'function'
  && typeof addon.cancelExtraction === 'function'
  && typeof addon.endExtraction === 'function'
  ? {
      begin: addon.beginExtraction.bind(addon),
      cancel: addon.cancelExtraction.bind(addon),
      end: addon.endExtraction.bind(addon),
      extract: addon.extractWorkspace.bind(addon),
    }
  : undefined
const NATIVE_RULES = JSON.stringify(LANGUAGE_TABLE.filter(spec => RUST_LANGUAGES.includes(spec.language)))

describe('native cancellation tokens', () => {
  it.runIf(nativeApi !== undefined)('cancels a flagged token cooperatively and runs a later token cleanly', async () => {
    const api = nativeApi!
    const id = api.begin()
    try {
      api.cancel(id)
      await expect(api.extract([rustInput('a.ts')], NATIVE_RULES, id)).rejects.toThrow(/cancel/i)
    } finally {
      api.end(id)
    }
    const next = api.begin()
    try {
      const raw = await api.extract([rustInput('a.ts')], NATIVE_RULES, next)
      expect(JSON.parse(raw).results.map((entry: { path: string }) => entry.path)).toEqual(['a.ts'])
    } finally {
      api.end(next)
    }
  })
})
