/**
 * Multi-root workspace graph store (SPEC-2 §5): trusted manifests and process-serialized cache GC.
 * All paths live below the deployment store directory; v4 root directories are never scanned.
 */
import { promises as nodeFs } from 'node:fs'
import { basename, join } from 'node:path'
import { rootId, workspaceGraphId } from './workspace.ts'

export const WORKSPACE_MANIFEST_FORMAT = 5
export const WORKSPACE_MANIFEST_FILENAME = 'manifest.json'
const GRAPH_ID_PATTERN = /^g-[0-9a-f]{32}$/

export interface WorkspaceManifestRoot { readonly rootId: string; readonly label: string; readonly path: string }
export interface WorkspaceManifest {
  readonly format: typeof WORKSPACE_MANIFEST_FORMAT
  readonly graphId: string
  readonly roots: readonly WorkspaceManifestRoot[]
  readonly createdAt: number
  readonly lastBuiltAt: number
  readonly lastUsedAt: number
}

/** Minimal filesystem slice used by the store, injectable so GC failure paths are testable. */
export interface WorkspaceStoreFs {
  readdir(path: string): Promise<readonly { readonly name: string; readonly isDirectory: boolean }[]>
  readFile(path: string): Promise<string>
  writeFile(path: string, data: string): Promise<void>
  mkdir(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(path: string): Promise<void>
}

const defaultFs: WorkspaceStoreFs = {
  async readdir(path) {
    const entries = await nodeFs.readdir(path, { withFileTypes: true })
    return entries.map(entry => ({ name: entry.name, isDirectory: entry.isDirectory() }))
  },
  readFile: path => nodeFs.readFile(path, 'utf8'),
  writeFile: (path, data) => nodeFs.writeFile(path, data, 'utf8'),
  async mkdir(path) { await nodeFs.mkdir(path, { recursive: true }) },
  rename: (from, to) => nodeFs.rename(from, to),
  async rm(path) { await nodeFs.rm(path, { recursive: true, force: true }) },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Validate a manifest both on its own and as the identity of the graph directory that holds it. */
export function isTrustedWorkspaceManifest(value: unknown, expectedGraphId?: string): value is WorkspaceManifest {
  if (!isRecord(value) || value.format !== WORKSPACE_MANIFEST_FORMAT) return false
  const graphId = value.graphId
  if (typeof graphId !== 'string' || !GRAPH_ID_PATTERN.test(graphId)) return false
  if (expectedGraphId !== undefined && graphId !== expectedGraphId) return false
  if (!isTimestamp(value.createdAt) || !isTimestamp(value.lastBuiltAt) || !isTimestamp(value.lastUsedAt)) return false
  if (!Array.isArray(value.roots) || value.roots.length === 0) return false
  const rootIds = new Set<string>()
  const paths = new Set<string>()
  const labels = new Set<string>()
  for (const raw of value.roots) {
    if (!isRecord(raw)) return false
    const { rootId: id, label, path } = raw
    if (typeof id !== 'string' || typeof label !== 'string' || label.trim() === '' || typeof path !== 'string' || path === '') return false
    if (rootIds.has(id) || paths.has(path) || labels.has(label)) return false
    if (rootId(path) !== id) return false
    rootIds.add(id); paths.add(path); labels.add(label)
  }
  return workspaceGraphId([...rootIds]) === graphId
}

/** Read and validate `<graphDir>/manifest.json`; malformed or inconsistent manifests are untrusted. */
export async function readManifest(graphDir: string, fs: WorkspaceStoreFs = defaultFs): Promise<WorkspaceManifest | undefined> {
  let text: string
  try {
    text = await fs.readFile(join(graphDir, WORKSPACE_MANIFEST_FILENAME))
  } catch {
    return undefined
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  return isTrustedWorkspaceManifest(parsed, basename(graphDir)) ? parsed : undefined
}

let tempCounter = 0
async function writeAtomic(target: string, text: string, fs: WorkspaceStoreFs): Promise<void> {
  const temp = `${target}.${String(process.pid)}.${String(++tempCounter)}.tmp`
  try {
    await fs.writeFile(temp, text)
    await fs.rename(temp, target)
  } catch (error) {
    try { await fs.rm(temp) } catch { /* best effort cleanup of the staged file */ }
    throw error
  }
}

/** Atomically write a validated manifest, refusing to publish an untrusted graph identity. */
export async function writeManifestAtomic(graphDir: string, manifest: WorkspaceManifest, fs: WorkspaceStoreFs = defaultFs): Promise<void> {
  if (!isTrustedWorkspaceManifest(manifest, basename(graphDir))) {
    throw new Error(`refusing to write an untrusted workspace manifest for ${graphDir}`)
  }
  await fs.mkdir(graphDir)
  await writeAtomic(join(graphDir, WORKSPACE_MANIFEST_FILENAME), JSON.stringify(manifest), fs)
}

/** Move one graph's lastUsedAt forward (never backwards); missing or untrusted manifests are untouched. */
export async function touchLastUsed(storeDir: string, graphId: string, at: number = Date.now(), fs: WorkspaceStoreFs = defaultFs): Promise<boolean> {
  if (!GRAPH_ID_PATTERN.test(graphId)) return false
  const graphDir = join(storeDir, graphId)
  const existing = await readManifest(graphDir, fs)
  if (existing === undefined) return false
  const next = Math.max(existing.lastUsedAt, at)
  if (next === existing.lastUsedAt) return true
  await writeManifestAtomic(graphDir, { ...existing, lastUsedAt: next }, fs)
  return true
}

export interface WorkspaceGcOptions {
  readonly base: string
  readonly protectedGraphIds: Iterable<string>
  readonly now?: number
  readonly ttlMs: number
  readonly maxGraphs: number
  readonly fs?: WorkspaceStoreFs
  readonly log?: (message: string) => void
}

export interface WorkspaceGcFailure { readonly graphId: string; readonly error: string }
export interface WorkspaceGcResult { readonly deleted: readonly string[]; readonly retained: readonly string[]; readonly failed: readonly WorkspaceGcFailure[] }

let gcTail: Promise<unknown> = Promise.resolve()
let isolateCounter = 0

/** Process-serialized GC of `<base>/g-*` graphs with a trusted manifest. Never scans v4 roots. */
export function gcWorkspaceGraphs(options: WorkspaceGcOptions): Promise<WorkspaceGcResult> {
  const run = gcTail.catch(() => undefined).then(() => gcOnce(options))
  gcTail = run.catch(() => undefined)
  return run
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }

async function gcOnce(options: WorkspaceGcOptions): Promise<WorkspaceGcResult> {
  const fs = options.fs ?? defaultFs
  const log = options.log ?? ((message: string) => { console.error(message) })
  const now = options.now ?? Date.now()
  const protectedIds = new Set(options.protectedGraphIds)
  const deleted: string[] = []
  const retained: string[] = []
  const failed: WorkspaceGcFailure[] = []
  let names: readonly { readonly name: string; readonly isDirectory: boolean }[]
  try {
    names = await fs.readdir(options.base)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      log(`codegraph: could not list workspace graph store ${options.base}: ${errorText(error)}`)
    }
    return { deleted, retained, failed }
  }
  const candidates: { readonly graphId: string; readonly dir: string; readonly lastUsedAt: number }[] = []
  for (const entry of [...names].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory || !/^g-/.test(entry.name) || !GRAPH_ID_PATTERN.test(entry.name)) continue
    const dir = join(options.base, entry.name)
    const manifest = await readManifest(dir, fs)
    if (manifest === undefined) continue
    if (protectedIds.has(entry.name)) { retained.push(entry.name); continue }
    candidates.push({ graphId: entry.name, dir, lastUsedAt: manifest.lastUsedAt })
  }
  const remove = async (candidate: { readonly graphId: string; readonly dir: string }): Promise<boolean> => {
    const isolated = `${candidate.dir}.gc-${String(process.pid)}-${String(++isolateCounter)}`
    try {
      await fs.rename(candidate.dir, isolated)
    } catch (error) {
      failed.push({ graphId: candidate.graphId, error: errorText(error) })
      log(`codegraph: could not isolate expired workspace graph ${candidate.graphId}: ${errorText(error)}`)
      return false
    }
    try {
      await fs.rm(isolated)
    } catch (error) {
      failed.push({ graphId: candidate.graphId, error: errorText(error) })
      log(`codegraph: could not delete isolated workspace graph ${candidate.graphId}: ${errorText(error)}`)
      return false
    }
    deleted.push(candidate.graphId)
    return true
  }
  const remaining: typeof candidates = []
  for (const candidate of candidates) {
    if (now - candidate.lastUsedAt > options.ttlMs) {
      if (await remove(candidate)) continue
      retained.push(candidate.graphId)
      continue
    }
    remaining.push(candidate)
  }
  const ttlSurvivors = new Set(remaining.map(candidate => candidate.graphId))
  remaining.sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.graphId.localeCompare(b.graphId))
  while (remaining.length > Math.max(0, options.maxGraphs)) {
    const oldest = remaining.shift()!
    if (await remove(oldest)) { ttlSurvivors.delete(oldest.graphId); continue }
    retained.push(oldest.graphId); ttlSurvivors.delete(oldest.graphId)
  }
  for (const id of ttlSurvivors) retained.push(id)
  retained.sort()
  return { deleted, retained, failed }
}
