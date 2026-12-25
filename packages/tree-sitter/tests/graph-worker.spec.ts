import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { IndexEngineUsage } from '@jktantan/dsh-plugin-structgraph-service'
import {
  attachGraphWorker,
  buildGraphJob,
  GraphWorkerClient,
  GraphWorkerUnavailableError,
  installGraphWorkerConstructorForTests,
} from '../src/graph-worker.ts'
import type { GraphBuildCounts, GraphBuildJob, GraphWorkerPort } from '../src/graph-worker.ts'
import type { ExtractedFile } from '../src/resolve.ts'

type Listener = (...args: unknown[]) => void

class FakePort implements GraphWorkerPort {
  static onPost: ((port: FakePort, message: unknown) => void) | undefined
  readonly listeners = new Map<string, Listener[]>()
  readonly posted: unknown[] = []
  terminated = 0
  terminateThrows = false
  postThrows = false

  on(event: 'message' | 'error' | 'exit', listener: Listener): unknown {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  postMessage(message: unknown): void {
    this.posted.push(message)
    if (this.postThrows) throw new Error('post failed')
    FakePort.onPost?.(this, message)
  }

  terminate(): Promise<number> {
    this.terminated += 1
    if (this.terminateThrows) throw new Error('terminate failed')
    return Promise.resolve(0)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }
}

class FakeWorker extends FakePort {
  static instances: FakeWorker[] = []
  static lastCode = ''
  static lastOptions: unknown

  constructor(code: string, options: unknown) {
    super()
    FakeWorker.lastCode = code
    FakeWorker.lastOptions = options
    FakeWorker.instances.push(this)
  }
}

const ENGINE: IndexEngineUsage = {
  requested: 'auto',
  actual: 'none',
  nativeFiles: 0,
  fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
}

const COUNTS: GraphBuildCounts = {
  nodeCount: 1,
  edgeCount: 0,
  unresolvedCount: 0,
  unresolvedLikelyInternalCount: 0,
}

const FILE: ExtractedFile = {
  path: 'src/a.ts',
  language: 'typescript',
  size: 10,
  modifiedAt: 1,
  contentHash: 'hash',
  lineCount: 1,
  extraction: { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] },
}

const roots: string[] = []

afterEach(async () => {
  FakePort.onPost = undefined
  FakeWorker.instances = []
  FakeWorker.lastCode = ''
  FakeWorker.lastOptions = undefined
  installGraphWorkerConstructorForTests(undefined)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sg-graph-worker-'))
  roots.push(root)
  return root
}

function jobFor(root: string, overrides: Partial<GraphBuildJob> = {}): GraphBuildJob {
  return {
    projectRoot: root,
    databasePath: join(root, '.structgraph', 'structgraph.db'),
    files: [FILE],
    indexedAt: 123,
    filesMinified: 0,
    engine: ENGINE,
    issues: [],
    ...overrides,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

describe('buildGraphJob', () => {
  it('resolves and writes a graph, returning the counts the report needs', async () => {
    const root = await tempRoot()
    const counts = await buildGraphJob(jobFor(root))
    expect(counts).toEqual({ nodeCount: 1, edgeCount: 0, unresolvedCount: 0, unresolvedLikelyInternalCount: 0 })
  })
})

describe('the graph worker loop', () => {
  it('answers a successful job and serializes coded, plain and non-Error failures', async () => {
    const root = await tempRoot()
    const blocker = join(root, 'blocker')
    await writeFile(blocker, 'x')
    const port = new FakePort()
    const responses: unknown[] = []
    FakePort.onPost = (_port, message) => { responses.push(message) }
    attachGraphWorker(port)
    port.emit('message', { id: 1, job: jobFor(root) })
    await waitFor(() => responses.length === 1)
    expect(responses[0]).toMatchObject({ id: 1, ok: true, result: COUNTS })
    port.emit('message', { id: 2, job: jobFor(root, { databasePath: join(blocker, 'db') }) })
    await waitFor(() => responses.length === 2)
    expect(responses[1]).toMatchObject({ id: 2, ok: false })
    expect((responses[1] as { error: { code?: string } }).error.code).toEqual(expect.any(String))
    port.emit('message', { id: 3, job: jobFor(root, { files: null as unknown as ExtractedFile[] }) })
    await waitFor(() => responses.length === 3)
    expect(responses[2]).toMatchObject({ id: 3, ok: false })
    expect((responses[2] as { error: { code?: string } }).error.code).toBeUndefined()
    const throwing = { get files(): never { throw 'string failure' } } as unknown as GraphBuildJob
    port.emit('message', { id: 4, job: throwing })
    await waitFor(() => responses.length === 4)
    expect(responses[3]).toMatchObject({ id: 4, ok: false, error: { message: 'string failure' } })
  })
})

describe('the graph worker client', () => {
  it('serializes jobs through one worker and reuses it', async () => {
    const ports: FakePort[] = []
    const client = new GraphWorkerClient(() => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const first = client.run(jobFor('/repo'))
    const second = client.run(jobFor('/repo'))
    await tick()
    expect(ports).toHaveLength(1)
    expect(ports[0]!.posted).toHaveLength(1)
    const firstMessage = ports[0]!.posted[0] as { id: number }
    ports[0]!.emit('message', { id: firstMessage.id, ok: true, result: COUNTS })
    await expect(first).resolves.toEqual(COUNTS)
    await tick()
    expect(ports[0]!.posted).toHaveLength(2)
    const secondMessage = ports[0]!.posted[1] as { id: number }
    expect(secondMessage.id).toBe(firstMessage.id + 1)
    ports[0]!.emit('message', { id: secondMessage.id, ok: true, result: COUNTS })
    await expect(second).resolves.toEqual(COUNTS)
    client.close()
  })

  it('ignores idle and mismatched messages and rebuilds coded or plain errors', async () => {
    const ports: FakePort[] = []
    const client = new GraphWorkerClient(() => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const first = client.run(jobFor('/repo'))
    await tick()
    ports[0]!.emit('message', { id: 1, ok: true, result: COUNTS })
    await expect(first).resolves.toEqual(COUNTS)
    // Idle worker: no pending job.
    ports[0]!.emit('message', { id: 999, ok: true, result: COUNTS })
    const coded = client.run(jobFor('/repo'))
    await tick()
    ports[0]!.emit('message', { id: 999, ok: true, result: COUNTS })
    ports[0]!.emit('message', { id: 2, ok: false, error: { message: 'bad job', code: 'E_BAD' } })
    await expect(coded).rejects.toMatchObject({ message: 'bad job', code: 'E_BAD' })
    const plain = client.run(jobFor('/repo'))
    await tick()
    ports[0]!.emit('message', { id: 3, ok: false, error: { message: 'plain job' } })
    await expect(plain).rejects.toThrow('plain job')
    const bare = client.run(jobFor('/repo'))
    await tick()
    ports[0]!.emit('message', { id: 4, ok: false })
    await expect(bare).rejects.toThrow('graph worker failed')
    client.close()
  })

  it('reports spawn failures as unavailable, preserving Error and non-Error messages', async () => {
    const errorClient = new GraphWorkerClient(() => { throw new Error('spawn failed') })
    await expect(errorClient.run(jobFor('/repo'))).rejects.toBeInstanceOf(GraphWorkerUnavailableError)
    await expect(errorClient.run(jobFor('/repo'))).rejects.toThrow('spawn failed')
    const stringClient = new GraphWorkerClient(() => { throw 'string spawn failure' })
    await expect(stringClient.run(jobFor('/repo'))).rejects.toThrow('string spawn failure')
  })

  it('replaces a worker after a postMessage failure and ignores stale events', async () => {
    const ports: FakePort[] = []
    const client = new GraphWorkerClient(() => {
      const port = new FakePort()
      if (ports.length === 0) port.postThrows = true
      ports.push(port)
      return port
    })
    const failed = client.run(jobFor('/repo'))
    await expect(failed).rejects.toBeInstanceOf(GraphWorkerUnavailableError)
    await expect(failed).rejects.toThrow('post failed')
    ports[0]!.emit('message', { id: 1, ok: true, result: COUNTS })
    ports[0]!.emit('error', new Error('stale error'))
    ports[0]!.emit('exit', 1)
    const next = client.run(jobFor('/repo'))
    await tick()
    expect(ports).toHaveLength(2)
    ports[1]!.emit('message', { id: 2, ok: true, result: COUNTS })
    await expect(next).resolves.toEqual(COUNTS)
    client.close()
  })

  it('handles idle failures, terminate failures and busy exits', async () => {
    const ports: FakePort[] = []
    const client = new GraphWorkerClient(() => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const first = client.run(jobFor('/repo'))
    await tick()
    ports[0]!.emit('message', { id: 1, ok: true, result: COUNTS })
    await expect(first).resolves.toEqual(COUNTS)
    ports[0]!.terminateThrows = true
    ports[0]!.emit('error', 'idle failure')
    expect(ports[0]!.terminated).toBe(1)
    const exited = client.run(jobFor('/repo'))
    await tick()
    expect(ports).toHaveLength(2)
    ports[1]!.emit('exit', 7)
    await expect(exited).rejects.toThrow('graph worker exited with code 7')
    const stringFailure = client.run(jobFor('/repo'))
    await tick()
    expect(ports).toHaveLength(3)
    ports[2]!.emit('error', 'string failure')
    await expect(stringFailure).rejects.toThrow('string failure')
    client.close()
  })

  it('rejects queued and running work when closed and tolerates terminate failures', async () => {
    const idle = new GraphWorkerClient(() => new FakePort())
    idle.close()
    await expect(idle.run(jobFor('/repo'))).rejects.toThrow('graph worker is closed')
    const ports: FakePort[] = []
    const client = new GraphWorkerClient(() => {
      const port = new FakePort()
      ports.push(port)
      return port
    })
    const pending = client.run(jobFor('/repo'))
    await tick()
    ports[0]!.terminateThrows = true
    client.close()
    await expect(pending).rejects.toThrow('graph worker is closed')
    expect(ports[0]!.terminated).toBe(1)
    // Closing before the queued dispatch runs hits the dispatch-time closed guard.
    const racing = new GraphWorkerClient(() => new FakePort())
    const queued = racing.run(jobFor('/repo'))
    racing.close()
    await expect(queued).rejects.toThrow('graph worker is closed')
    // Closing an idle worker terminates it without a pending rejection.
    const idlePorts: FakePort[] = []
    const idleClient = new GraphWorkerClient(() => {
      const port = new FakePort()
      idlePorts.push(port)
      return port
    })
    const done = idleClient.run(jobFor('/repo'))
    await tick()
    idlePorts[0]!.emit('message', { id: 1, ok: true, result: COUNTS })
    await expect(done).resolves.toEqual(COUNTS)
    idleClient.close()
    expect(idlePorts[0]!.terminated).toBe(1)
  })

  it('spawns the built worker entry through the default constructor', async () => {
    installGraphWorkerConstructorForTests(FakeWorker)
    const client = new GraphWorkerClient()
    const pending = client.run(jobFor('/repo'))
    await tick()
    expect(FakeWorker.instances).toHaveLength(1)
    expect(FakeWorker.lastCode).toContain('graph-worker.js')
    expect(FakeWorker.lastOptions).toEqual({ eval: true })
    FakeWorker.instances[0]!.emit('message', { id: 1, ok: true, result: COUNTS })
    await expect(pending).resolves.toEqual(COUNTS)
    client.close()
    installGraphWorkerConstructorForTests(undefined)
  })
})
