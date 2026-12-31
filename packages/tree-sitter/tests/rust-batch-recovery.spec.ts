/**
 * Regression tests for partial batch recovery in the optional Rust extraction engine.
 *
 * A failure in one batch must not discard earlier or later native answers: only the failed
 * batch's paths are absent and therefore fall back to the JavaScript extractor.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import type { FileExtraction } from '../src/extract.ts'
import { extractWithRust, installRustEngineForTests, RUST_BATCH_SIZE } from '../src/rust-engine.ts'
import type { RustEngine, RustExtractInput, RustExtractionDiagnostics } from '../src/rust-engine.ts'
import { walkAndExtract } from '../src/walk.ts'
import type { WalkConfig } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const EMPTY_EXTRACTION: FileExtraction = { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }

function inputs(count: number): RustExtractInput[] {
  return Array.from({ length: count }, (_, index) => ({
    path: `f${index}.ts`,
    language: 'typescript',
    text: `export function f${index}() { return ${index} }\n`,
  }))
}

function batchAnswer(batch: readonly RustExtractInput[]): string {
  return JSON.stringify({ results: batch.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })), supported: ['typescript'] })
}

const FS: ParseCacheFileSystem = await (async () => {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
})()

const BASE: WalkConfig = {
  exclude: ['node_modules', '.git'],
  respectGitignore: false,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat',
}

afterEach(() => {
  installRustEngineForTests(undefined)
  vi.restoreAllMocks()
})

describe('rust batch recovery', () => {
  it('keeps first and last batches when the middle batch fails by three causes', async () => {
    const all = inputs(2 * RUST_BATCH_SIZE + 5)
    const middle = all.slice(RUST_BATCH_SIZE, 2 * RUST_BATCH_SIZE).map(input => input.path)
    const failures = [
      { name: 'thrown call', kind: 'call-failed' as const, fail: async (): Promise<string> => { throw new Error('native batch failed') } },
      { name: 'unparsable JSON', kind: 'invalid-response' as const, fail: async (): Promise<string> => '{not json' },
      { name: 'wrong response shape', kind: 'invalid-response' as const, fail: async (): Promise<string> => JSON.stringify({ results: 'not-an-array' }) },
    ]
    for (const failure of failures) {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const calls: number[] = []
      const engine: RustEngine = {
        extractWorkspace: async (batch) => {
          const batchNumber = calls.push(batch.length) - 1
          return batchNumber === 1 ? failure.fail() : batchAnswer(batch)
        },
      }
      const diagnostics: RustExtractionDiagnostics = {}
      const extracted = await extractWithRust(all, engine, diagnostics)
      expect(calls, failure.name).toEqual([RUST_BATCH_SIZE, RUST_BATCH_SIZE, 5])
      expect(extracted?.size, failure.name).toBe(all.length - middle.length)
      expect([...(extracted?.keys() ?? [])], failure.name).toEqual(all.map(input => input.path).filter(path => !middle.includes(path)))
      expect(diagnostics.failure, failure.name).toBe(failure.kind)
      expect([...(diagnostics.failedPaths?.keys() ?? [])], failure.name).toEqual(middle)
      expect(new Set(diagnostics.failedPaths?.values()), failure.name).toEqual(new Set([failure.kind]))
    }
  })

  it('still returns undefined when every batch fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const diagnostics: RustExtractionDiagnostics = {}
    const extracted = await extractWithRust(inputs(RUST_BATCH_SIZE + 1), { extractWorkspace: async () => { throw new Error('all down') } }, diagnostics)
    expect(extracted).toBeUndefined()
    expect([...(diagnostics.failedPaths?.keys() ?? [])]).toHaveLength(RUST_BATCH_SIZE + 1)
  })

  it('falls back to JavaScript only for the failed middle batch in a real walk', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const files: Record<string, string> = {}
    for (let index = 0; index < 2 * RUST_BATCH_SIZE + 5; index++) files[`f${index}.ts`] = `export function f${index}() { return ${index} }\n`
    const root = await writeProject(files)
    const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, FS)
    let batchCalls = 0
    const failedPaths = new Set<string>()
    installRustEngineForTests({
      extractWorkspace: async (batch) => {
        batchCalls += 1
        if (batchCalls === 2) {
          for (const input of batch) failedPaths.add(input.path)
          throw new Error('middle batch panic')
        }
        return batchAnswer(batch)
      },
    })
    const mixed = await walkAndExtract(root, { ...BASE, engine: 'auto' }, FS)
    expect(batchCalls).toBe(3)
    expect(failedPaths.size).toBe(RUST_BATCH_SIZE)
    expect(mixed.files).toHaveLength(Object.keys(files).length)
    expect(mixed.engine).toStrictEqual({
      requested: 'auto', actual: 'mixed', nativeFiles: 2 * RUST_BATCH_SIZE + 5 - RUST_BATCH_SIZE,
      fallback: { disabled: 0, unavailable: 0, callFailed: RUST_BATCH_SIZE, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
    for (const file of mixed.files) {
      const jsFile = js.files.find(candidate => candidate.path === file.path)
      if (failedPaths.has(file.path)) {
        expect(file.extraction, file.path).toStrictEqual(jsFile?.extraction)
        expect(file.extraction.definitions.length, file.path).toBeGreaterThan(0)
      } else {
        expect(file.extraction, file.path).toStrictEqual(EMPTY_EXTRACTION)
      }
    }
  })
})
