/**
 * Parser-pool teardown races: an extraction failure disposes the run's parsers while
 * another worker may still be waiting for its parser or about to reuse an idle one.
 * The pool is private to a walk, so these tests control createParser's completion to
 * reproduce the two orderings without relying on timing or real worker threads.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { writeProject } from './fixture.ts'

const state = vi.hoisted(() => {
  const value: any = {
    created: 0,
    deleted: [] as string[],
    parsed: [] as string[],
    treesDeleted: 0,
    factories: [] as ((index: number) => unknown)[],
  }
  value.makeParser = (index: number) => ({
    name: 'p' + index,
    setLanguage() {},
    parse(text: string) {
      value.parsed.push(value.parserNameByCall + ':' + text.trim())
      return {
        text,
        rootNode: { hasError: false },
        delete() { value.treesDeleted++ },
      }
    },
    delete() { value.deleted.push('p' + index) },
  })
  return value
})

vi.mock('../src/grammar.ts', () => ({
  createParser: async (_spec: unknown) => {
    const index = state.created++
    state.parserNameByCall = 'p' + index
    const factory = state.factories[index]
    return factory === undefined ? state.makeParser(index) : await factory(index)
  },
}))

vi.mock('../src/extract.ts', () => ({
  extractFile: (tree: any) => {
    if (String(tree.text).includes('fail')) throw new Error('extract failed on ' + String(tree.rootNode?.path))
    return { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }
  },
}))

import { walkAndExtract } from '../src/walk.ts'

const CONFIG = {
  exclude: ['node_modules', '.git'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 2,
  languages: ['typescript'],
  reuseParsedCache: false,
  cacheVerify: 'stat' as const,
  engine: 'js' as const,
}
const FS = {} as never

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
async function flush(turns = 40) {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

describe('parser pool teardown with in-flight parser creation', () => {
  beforeEach(() => {
    state.created = 0
    state.deleted = []
    state.parsed = []
    state.treesDeleted = 0
    state.factories = []
    state.parserNameByCall = ''
  })

  it('deletes a parser that finishes initializing after an extraction failure disposed the pool', async () => {
    const late = deferred<any>()
    state.factories[0] = () => state.makeParser(0)
    state.factories[1] = () => late.promise
    const root = await writeProject({
      'a.ts': 'export const a = 1\n',
      'b.ts': 'export const b = 2\n',
      'z.ts': 'fail\n',
    })
    const walk = walkAndExtract(root, CONFIG, FS)
    const rejected = expect(walk).rejects.toThrow('extract failed')
    await vi.waitFor(() => expect(state.created).toBe(2))
    await vi.waitFor(() => expect(state.deleted).toEqual(['p0']))
    expect(state.parsed).toHaveLength(2)

    late.resolve(state.makeParser(1))
    await rejected
    await flush()
    expect(state.deleted).toEqual(['p0', 'p1'])
    expect(state.parsed).toHaveLength(2)
  })

  it('finishes an extraction whose reused parser resolves only after the pool was disposed', async () => {
    let releaseReusedParser: (() => void) | undefined
    const parser: any = state.makeParser(0)
    parser.parse = (text: string) => {
      state.parsed.push('p0:' + text.trim())
      if (Object.hasOwn(parser, 'then')) return { text, rootNode: { hasError: false }, delete() { state.treesDeleted++ } }
      // The first lease is an ordinary synchronous parser. Its later reuse is returned through
      // acquire()'s promise, which this thenable holds open until after the pool is torn down.
      Object.defineProperty(parser, 'then', {
        configurable: true,
        value(resolve: (value: unknown) => void) {
          delete parser.then
          releaseReusedParser = () => resolve(parser)
        },
      })
      return { text, rootNode: { hasError: false }, delete() { state.treesDeleted++ } }
    }
    const pendingCreation = deferred<any>()
    state.factories[0] = () => parser
    state.factories[1] = () => pendingCreation.promise
    const root = await writeProject({
      'a.ts': 'export const a = 1\n',
      'b.ts': 'export const b = 2\n',
      'd.ts': 'export const d = 3\n',
    })
    const walk = walkAndExtract(root, CONFIG, FS)
    const rejected = expect(walk).rejects.toThrow('parser creation failed')
    await vi.waitFor(() => expect(releaseReusedParser).toBeTypeOf('function'))
    expect(state.parsed).toEqual(['p0:export const a = 1'])

    pendingCreation.reject(new Error('parser creation failed'))
    await rejected
    expect(state.deleted).toEqual(['p0'])
    expect(state.parsed).toHaveLength(1)

    releaseReusedParser!()
    await flush()
    expect(state.parsed).toEqual(['p0:export const a = 1', 'p0:export const d = 3'])
    expect(state.deleted).toEqual(['p0'])
    expect(state.treesDeleted).toBe(2)
  })
})
