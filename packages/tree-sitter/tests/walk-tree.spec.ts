/**
 * The parse tree has to be freed together with the parser.
 *
 * A real tree cannot report that it was freed, so this file mocks the parser and the extractor and
 * counts `delete()` calls. That is the point: a regression that deletes only the parser -- which
 * leaked ~100 MB per index run, and 1.1 GB across 11 runs before the host ran out of memory -- must
 * fail here instead of only showing up as a dead host hours later.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { writeProject } from './fixture.ts'

const state = vi.hoisted(() => ({
  parser: 0,
  tree: 0,
  throwOnExtract: false,
  created: 0,
  inUse: 0,
  reuseConflicts: 0,
}))

vi.mock('../src/grammar.ts', () => ({
  createParser: async (_spec: { readonly language: string }) => {
    state.created += 1
    let busy = false
    return {
      setLanguage() {},
      parse: () => {
        if (busy) state.reuseConflicts += 1
        busy = true
        state.inUse += 1
        return {
          delete: () => {
            state.tree += 1
            state.inUse -= 1
            busy = false
          },
        }
      },
      delete: () => {
        if (busy) state.reuseConflicts += 1
        state.parser += 1
      },
    }
  },
}))

vi.mock('../src/extract.ts', () => ({
  extractFile: () => {
    if (state.throwOnExtract) throw new Error('extract failed')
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
  concurrency: 1,
  languages: ['typescript'],
  reuseParsedCache: false,
  cacheVerify: 'stat' as const,
  engine: 'js' as const,
}

/** `reuseParsedCache: false` never reads the seam, but the signature still takes one. */
const FS = {} as never

describe('parsing frees the parse tree', () => {
  beforeEach(() => {
    state.parser = 0
    state.tree = 0
    state.throwOnExtract = false
    state.created = 0
    state.inUse = 0
    state.reuseConflicts = 0
  })

  it(`deletes the tree once the extraction is done`, async () => {
    const root = await writeProject({ 'a.ts': 'export const a = 1\n' })
    await walkAndExtract(root, CONFIG, FS)
    expect(state.tree).toBe(1)
    expect(state.parser).toBe(1)
  })

  it(`still deletes the tree when the extraction throws`, async () => {
    state.throwOnExtract = true
    const root = await writeProject({ 'a.ts': 'export const a = 1\n' })
    await expect(walkAndExtract(root, CONFIG, FS)).rejects.toThrow('extract failed')
    expect(state.tree).toBe(1)
    expect(state.parser).toBe(1)
  })

  it('reuses one parser for every file of the same language and frees one tree per file', async () => {
    const root = await writeProject({
      'a.ts': 'export const a = 1\n',
      'b.ts': 'export const b = 2\n',
      'src/c.ts': 'export const c = 3\n',
    })
    const result = await walkAndExtract(root, CONFIG, FS)
    expect(result.files).toHaveLength(3)
    expect(state.tree).toBe(3)
    expect(state.created).toBe(1)
    expect(state.parser).toBe(1)
    expect(state.inUse).toBe(0)
    expect(state.reuseConflicts).toBe(0)
  })

  it('creates one pooled parser per concurrent worker, reuses them, and disposes every parser', async () => {
    const root = await writeProject({
      'a.ts': 'export const a = 1\n',
      'b.ts': 'export const b = 2\n',
      'c.ts': 'export const c = 3\n',
      'd.ts': 'export const d = 4\n',
      'e.ts': 'export const e = 5\n',
      'f.ts': 'export const f = 6\n',
    })
    const result = await walkAndExtract(root, { ...CONFIG, concurrency: 3 }, FS)
    expect(result.files).toHaveLength(6)
    expect(state.tree).toBe(6)
    expect(state.created).toBe(3)
    expect(state.parser).toBe(3)
    expect(state.inUse).toBe(0)
    expect(state.reuseConflicts).toBe(0)
  })

  it('keeps separate pooled parsers for different languages', async () => {
    const root = await writeProject({
      'a.ts': 'export const a = 1\n',
      'b.ts': 'export const b = 2\n',
      'c.js': 'export const c = 3\n',
      'd.js': 'export const d = 4\n',
    })
    const result = await walkAndExtract(root, { ...CONFIG, languages: ['typescript', 'javascript'], concurrency: 1 }, FS)
    expect(result.files).toHaveLength(4)
    expect(state.tree).toBe(4)
    expect(state.created).toBe(2)
    expect(state.parser).toBe(2)
    expect(state.inUse).toBe(0)
    expect(state.reuseConflicts).toBe(0)
  })

  it('disposes every pooled parser and tree when extraction fails across concurrent workers', async () => {
    state.throwOnExtract = true
    const root = await writeProject({
      'a.ts': 'export const a = 1\n',
      'b.ts': 'export const b = 2\n',
      'c.ts': 'export const c = 3\n',
      'd.ts': 'export const d = 4\n',
      'e.ts': 'export const e = 5\n',
      'f.ts': 'export const f = 6\n',
    })
    await expect(walkAndExtract(root, { ...CONFIG, concurrency: 3 }, FS)).rejects.toThrow('extract failed')
    for (let i = 0; i < 20; i++) await Promise.resolve()
    expect(state.tree).toBe(state.created)
    expect(state.parser).toBe(state.created)
    expect(state.created).toBeGreaterThan(0)
    expect(state.created).toBeLessThanOrEqual(3)
    expect(state.inUse).toBe(0)
    expect(state.reuseConflicts).toBe(0)
  })
});
