import { chmod, utimes, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { writeParseCache } from '../src/cache.ts'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { DEFAULT_EXCLUDE } from '../src/index.ts'
import { walkAndExtract } from '../src/walk.ts'
import type { WalkResult } from '../src/walk.ts'
import { installRustEngineForTests } from '../src/rust-engine.ts'
import { writeDirectoryLink, writeProject } from './fixture.ts'

/**
 * The host backend the indexer mounts in production, over the real disk: the parse cache reaches its
 * document through `ctx.fs`, so a reuse test has to drive the seam production uses rather than a
 * double that could agree with a wrong port.
 */
async function localFileSystem(): Promise<ParseCacheFileSystem> {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
}

/** One seam instance for the whole file: the backend is stateless, and its config is only a base. */
const fs = await localFileSystem()

const BASE = {
  exclude: ['node_modules', '.git'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat' as const,
}

/** A well-formed empty extraction, as the addon's wire contract returns it. */
const EMPTY_EXTRACTION = { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }

/** The same walk, but reading and writing the parse cache the way the indexer does. */
const REUSE = { ...BASE, reuseParsedCache: true }

/** Reuse gated on content rather than on stat, for the one behavior stat cannot see. */
const HASH = { ...REUSE, cacheVerify: 'hash' as const }

describe('walkAndExtract', () => {
  it('finds files across nested directories and skips excluded ones', async () => {
    const root = await writeProject({
      'src/main.ts': 'export function foo() {}\n',
      'node_modules/dep/index.ts': 'export function ignored() {}\n',
      'README.md': '# not code\n',
    })
    const { files, filesSkipped } = await walkAndExtract(root, BASE, fs)
    expect(files.map(file => file.path).sort()).toEqual(['src/main.ts'])
    expect(filesSkipped).toBe(0)
  })

  it('skips a cargo target tree and a working copy under the default exclude list', async () => {
    // `target` is the entry that keeps a descriptor per directory from being pinned: watcher.ts opens
    // one watch per visited directory, and a root `.gitignore` is the only one consulted, so a crate
    // level `target/` never reaches the walk.
    const root = await writeProject({
      'src/main.ts': 'export function foo() {}\n',
      'crates/x/target/debug/build.rs': 'fn built() {}\n',
      '.scratch/notes.ts': 'export function scratch() {}\n',
      'vendor/dep.ts': 'export function vendored() {}\n',
    })
    const { files } = await walkAndExtract(root, { ...BASE, exclude: DEFAULT_EXCLUDE }, fs)
    expect(files.map(file => file.path)).toEqual(['src/main.ts'])
  })

  it('names the build and working-copy directories in the default exclude list', () => {
    // A default nobody asserts is a default that can be dropped by an unrelated edit.
    for (const name of ['node_modules', 'dist', 'build', 'coverage', '.git', '.codegraph', 'target', '.scratch', 'vendor']) {
      expect(DEFAULT_EXCLUDE).toContain(name)
    }
  })

  it('skips a file over maxFileBytes and counts it', async () => {
    const root = await writeProject({ 'big.ts': `export function foo() {}\n${'x'.repeat(100)}` })
    const { files, filesSkipped } = await walkAndExtract(root, { ...BASE, maxFileBytes: 10 }, fs)
    expect(files).toEqual([])
    expect(filesSkipped).toBe(1)
  })

  it('stops discovering new files once maxFiles is reached and counts the overflow', async () => {
    const root = await writeProject({
      'a.ts': 'export function a() {}\n',
      'b.ts': 'export function b() {}\n',
      'c.ts': 'export function c() {}\n',
    })
    const { files, filesSkipped } = await walkAndExtract(root, { ...BASE, maxFiles: 2 }, fs)
    expect(files).toHaveLength(2)
    expect(filesSkipped).toBe(1)
  })

  it('restricts extraction to the configured languages', async () => {
    const root = await writeProject({
      'a.ts': 'export function a() {}\n',
      'b.py': 'def b():\n    pass\n',
    })
    const { files } = await walkAndExtract(root, { ...BASE, languages: ['python'] }, fs)
    expect(files.map(file => file.path)).toEqual(['b.py'])
  })

  it('produces a real extraction (definitions, size, hash) for each parsed file', async () => {
    const root = await writeProject({ 'a.ts': 'export function foo() { return 1 }\n' })
    const { files } = await walkAndExtract(root, BASE, fs)
    expect(files).toHaveLength(1)
    expect(files[0]?.extraction.definitions).toContainEqual(expect.objectContaining({ name: 'foo' }))
    expect(files[0]?.size).toBeGreaterThan(0)
    expect(files[0]?.lineCount).toBe(2)
    expect(files[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('ignores a file extension no grammar owns', async () => {
    const root = await writeProject({ 'notes.md': '# hello\n', 'a.ts': 'export function a() {}\n' })
    const { files } = await walkAndExtract(root, BASE, fs)
    expect(files.map(file => file.path)).toEqual(['a.ts'])
  })

  it('skips a directory entry that is neither a file nor a directory (a link)', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    await writeDirectoryLink(join(root, 'link.ts'))
    const { files } = await walkAndExtract(root, BASE, fs)
    expect(files.map(file => file.path)).toEqual(['a.ts'])
  })

  it('unions the project .gitignore with the configured exclude list', async () => {
    const root = await writeProject({
      '.gitignore': 'lib/\n*.generated.ts\n',
      'src/a.ts': 'export function a() {}\n',
      'lib/a.ts': 'export function compiled() {}\n',
      'src/a.generated.ts': 'export function generated() {}\n',
      'node_modules/dep/index.ts': 'export function ignored() {}\n',
    })
    const { files } = await walkAndExtract(root, BASE, fs)
    expect(files.map(file => file.path).sort()).toEqual(['src/a.ts'])
  })

  it('ignores the project .gitignore when respectGitignore is false', async () => {
    const root = await writeProject({
      '.gitignore': 'lib/\n',
      'src/a.ts': 'export function a() {}\n',
      'lib/a.ts': 'export function compiled() {}\n',
    })
    const { files } = await walkAndExtract(root, { ...BASE, respectGitignore: false }, fs)
    expect(files.map(file => file.path).sort()).toEqual(['lib/a.ts', 'src/a.ts'])
  })

  it('behaves the same with or without respectGitignore when there is no .gitignore file', async () => {
    const root = await writeProject({ 'src/a.ts': 'export function a() {}\n' })
    const withGitignore = await walkAndExtract(root, BASE, fs)
    const withoutGitignore = await walkAndExtract(root, { ...BASE, respectGitignore: false }, fs)
    expect(withGitignore.files.map(file => file.path)).toEqual(withoutGitignore.files.map(file => file.path))
  })

  it('skips a committed bundle by its line shape, counting it apart from a size skip', async () => {
    const root = await writeProject({
      'src/a.ts': 'export function a() { return 1 }\n',
      'dist-test/js/vendor.js': `var a=1;${'b=2;'.repeat(400)}\n`,
    })
    const { files, filesSkipped, filesMinified } = await walkAndExtract(root, BASE, fs)
    expect(files.map(file => file.path)).toEqual(['src/a.ts'])
    expect(filesMinified).toBe(1)
    expect(filesSkipped).toBe(0)
  })

  it('skips a .min. file by name alone, however ordinary its lines are', async () => {
    const root = await writeProject({
      'src/a.ts': 'export function a() { return 1 }\n',
      'lib/util.min.js': 'export function util() {\n  return 2\n}\n',
    })
    const { files, filesMinified } = await walkAndExtract(root, BASE, fs)
    expect(files.map(file => file.path)).toEqual(['src/a.ts'])
    expect(filesMinified).toBe(1)
  })

  it('indexes generated files when skipMinified is false', async () => {
    const root = await writeProject({ 'bundle.min.js': `var a = 1\n` })
    const { files, filesMinified } = await walkAndExtract(root, { ...BASE, skipMinified: false }, fs)
    expect(files.map(file => file.path)).toEqual(['bundle.min.js'])
    expect(filesMinified).toBe(0)
  })

  it('reports no generated files for a workspace of ordinary source', async () => {
    const root = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const { filesMinified } = await walkAndExtract(root, BASE, fs)
    expect(filesMinified).toBe(0)
  })

  it('completes a js walk when ECMAScript and C++ files contain nested new-expression calls', async () => {
    const source = 'new Foo()()\n'
    const root = await writeProject({
      'a.js': source,
      'a.jsx': source,
      'a.ts': source,
      'a.tsx': source,
      'a.cpp': 'void make() { new Foo()(); }\n',
      'App.vue': '<script>\nnew Foo()()\n</script>\n<script setup lang="ts">\nnew Foo()()\n</script>\n',
    })
    const result = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    expect(result.files.map(file => file.path).sort()).toEqual(['App.vue', 'a.cpp', 'a.js', 'a.jsx', 'a.ts', 'a.tsx'])
    expect(result.filesSkipped).toBe(0)
    for (const file of result.files) {
      expect(file.parseError, file.path).not.toBe(true)
      expect(file.extraction.calls, file.path).toEqual([])
    }
    const vue = result.files.find(file => file.path === 'App.vue')
    expect(vue?.extraction.instantiations.map(instantiation => instantiation.calleeName)).toEqual(['Foo', 'Foo'])
  })
})

describe('walkAndExtract engine modes', () => {
  it('extracts the same files on `js` and default `auto`, differing only in engine usage', async () => {
    const root = await writeProject({
      'src/a.ts': "import { b } from './b'\nexport function a() { return b() }\n",
      'src/b.ts': 'export function b() { return 1 }\n',
      'src/c.py': 'def c():\n    return 1\n',
    })
    const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    const auto = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
    // The engine choice is invisible in the extractions — same files, same order — while each run
    // truthfully records what it requested and which files it handed to the addon.
    expect(auto.files).toStrictEqual(js.files)
    expect(auto.filesSkipped).toBe(js.filesSkipped)
    expect(auto.filesMinified).toBe(js.filesMinified)
    expect(auto.filesReused).toBe(js.filesReused)
    expect(js.engine).toStrictEqual({
      requested: 'js', actual: 'js', nativeFiles: 0,
      fallback: { disabled: 3, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
    expect(auto.engine.requested).toBe('auto')
  })

  it('reports actual none when no file reached extraction', async () => {
    const root = await writeProject({ 'notes.txt': 'not a parsed language\n' })
    const { engine } = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
    expect(engine).toStrictEqual({
      requested: 'auto', actual: 'none', nativeFiles: 0,
      fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
  })

  it('credits every answered file to Rust and requests rust', async () => {
    const root = await writeProject({ 'a.ts': 'export const a = 1\n', 'b.tsx': 'export const b = 2\n' })
    const called = vi.fn(async (inputs: { path: string }[]) => JSON.stringify({
      results: inputs.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })), supported: ['typescript'],
    }))
    installRustEngineForTests({ extractWorkspace: called })
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(called).toHaveBeenCalledTimes(1)
      expect(engine).toStrictEqual({
        requested: 'rust', actual: 'rust', nativeFiles: 2,
        fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
      // The addon's answer wins for both, so neither extraction carries the JS parser's declarations.
      expect(files.map(file => file.extraction)).toStrictEqual([EMPTY_EXTRACTION, EMPTY_EXTRACTION])
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('attributes a per-path miss to declined while keeping the answered Rust files', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n', 'b.ts': 'export function b() {}\n' })
    installRustEngineForTests({
      extractWorkspace: async inputs => JSON.stringify({
        results: inputs.filter(input => input.path === 'a.ts').map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })),
        supported: ['typescript'],
      }),
    })
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(engine).toStrictEqual({
        requested: 'rust', actual: 'mixed', nativeFiles: 1,
        fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 1, unsupportedLanguage: 0 },
      })
      expect(files.find(file => file.path === 'a.ts')?.extraction).toStrictEqual(EMPTY_EXTRACTION)
      expect(files.find(file => file.path === 'b.ts')?.extraction.definitions.map(definition => definition.name)).toEqual(['b'])
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('attributes a thrown batch call to callFailed and parses every file in JS', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    installRustEngineForTests({ extractWorkspace: () => { throw new Error('boom') } })
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(engine).toStrictEqual({
        requested: 'rust', actual: 'js', nativeFiles: 0,
        fallback: { disabled: 0, unavailable: 0, callFailed: 1, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
      expect(files[0]?.extraction.definitions.map(definition => definition.name)).toEqual(['a'])
    } finally {
      installRustEngineForTests(undefined)
      error.mockRestore()
    }
  })

  it('attributes an unparsable addon answer to invalidResponse and falls back to JS', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    installRustEngineForTests({ extractWorkspace: async () => 'not json' })
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
      expect(engine).toStrictEqual({
        requested: 'auto', actual: 'js', nativeFiles: 0,
        fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 1, declined: 0, unsupportedLanguage: 0 },
      })
      expect(files[0]?.extraction.definitions.map(definition => definition.name)).toEqual(['a'])
    } finally {
      installRustEngineForTests(undefined)
      error.mockRestore()
    }
  })

  it('attributes a supported miss for a language outside the native set to unsupportedLanguage', async () => {
    const root = await writeProject({ 'a.py': 'def a():\n    return 1\n', 'b.ts': 'export function b() {}\n' })
    installRustEngineForTests({ extractWorkspace: async inputs => JSON.stringify({
      results: inputs.filter(input => input.path === 'b.ts').map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })),
      supported: ['typescript'],
    }) })
    try {
      // The Python file is outside RUST_LANGUAGES, so it is classified unsupported even while a
      // native engine is installed; the addon only ever sees the TypeScript file.
      const { engine } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(engine).toStrictEqual({
        requested: 'rust', actual: 'mixed', nativeFiles: 1,
        fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 1 },
      })
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('attributes a supported miss to unavailable when no addon is installed', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Simulate a checkout without the optional native artifact even when this machine has built
    // one; clearing the seam afterwards restores the real artifact for the rest of the file.
    installRustEngineForTests(null)
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE }, fs)
      expect(engine).toStrictEqual({
        requested: 'auto', actual: 'js', nativeFiles: 0,
        fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
      expect(files[0]?.extraction.definitions.map(definition => definition.name)).toEqual(['a'])
    } finally {
      installRustEngineForTests(undefined)
      error.mockRestore()
    }
  })

  it('offers Vue script blocks to the native engine and merges their remapped extraction', async () => {
    const root = await writeProject({
      'App.vue': '<template><div /></template>\n<script setup lang="ts">\nexport const n = 1\n</script>\n<script>\nexport const m = 2\n</script>\n',
    })
    const seen: { path: string; language: string; text: string }[] = []
    installRustEngineForTests({
      extractWorkspace: async (inputs) => {
        seen.push(...inputs)
        return JSON.stringify({
          results: inputs.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })),
          supported: ['typescript', 'javascript'],
        })
      },
    })
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(seen.map(input => ({ language: input.language, text: input.text }))).toEqual([
        { language: 'typescript', text: '\nexport const n = 1\n' },
        { language: 'javascript', text: '\nexport const m = 2\n' },
      ])
      expect(seen.every(input => input.path.startsWith('App.vue'))).toBe(true)
      expect(files[0]?.extraction).toStrictEqual(EMPTY_EXTRACTION)
      expect(engine).toStrictEqual({
        requested: 'rust', actual: 'rust', nativeFiles: 1,
        fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('falls back the whole Vue SFC when the native engine declines one script block', async () => {
    const root = await writeProject({
      'App.vue': '<script>\nexport const a = 1\n</script>\n<script setup lang="ts">\nexport const b = 2\n</script>\n',
    })
    const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    installRustEngineForTests({
      extractWorkspace: async inputs => JSON.stringify({
        results: inputs.slice(0, 1).map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })),
        supported: ['javascript'],
      }),
    })
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(files).toStrictEqual(js.files)
      expect(engine).toStrictEqual({
        requested: 'rust', actual: 'js', nativeFiles: 0,
        fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 1, unsupportedLanguage: 0 },
      })
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('keeps malformed Vue markup as parseError on native hits and skips unsupported script langs', async () => {
    const root = await writeProject({
      'Empty.vue': '<template><div /></template>\n',
      'Mixed.vue': '<script lang="coffee">\nexport const ignored = 1\n</script>\n<script>\nexport const kept = 1\n</script>\n<!-- unclosed',
    })
    const seen: { path: string; language: string; text: string }[] = []
    installRustEngineForTests({
      extractWorkspace: async (inputs) => {
        seen.push(...inputs)
        return JSON.stringify({
          results: inputs.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })),
          supported: ['javascript'],
        })
      },
    })
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(seen).toEqual([{ path: 'Mixed.vue\u0000vue:1', language: 'javascript', text: '\nexport const kept = 1\n' }])
      expect(files.find(file => file.path === 'Empty.vue')?.extraction).toStrictEqual(EMPTY_EXTRACTION)
      expect(files.find(file => file.path === 'Empty.vue')?.parseError).toBeUndefined()
      expect(files.find(file => file.path === 'Mixed.vue')?.extraction).toStrictEqual(EMPTY_EXTRACTION)
      expect(files.find(file => file.path === 'Mixed.vue')?.parseError).toBe(true)
      expect(engine).toStrictEqual({
        requested: 'rust', actual: 'rust', nativeFiles: 2,
        fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('attributes Vue to unavailable when no native addon is installed', async () => {
    const root = await writeProject({ 'App.vue': '<script>\nexport const a = 1\n</script>\n' })
    const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    installRustEngineForTests(null)
    try {
      const { files, engine } = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
      expect(files).toStrictEqual(js.files)
      expect(engine).toStrictEqual({
        requested: 'auto', actual: 'js', nativeFiles: 0,
        fallback: { disabled: 0, unavailable: 1, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
    } finally {
      installRustEngineForTests(undefined)
      error.mockRestore()
    }
  })

  it('never consults the native engine on `js`', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() { return 1 }\n' })
    const called = vi.fn(async () => JSON.stringify({ results: [], supported: [] }))
    installRustEngineForTests({ extractWorkspace: called })
    try {
      const { files } = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
      expect(called).not.toHaveBeenCalled()
      expect(files[0]?.extraction.definitions.map(definition => definition.name)).toEqual(['a'])
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('always parses a language the native engine does not handle with extractFile', async () => {
    const root = await writeProject({ 'a.py': 'def a():\n    return 1\n' })
    installRustEngineForTests({ extractWorkspace: async () => JSON.stringify({ results: [], supported: [] }) })
    try {
      const { files } = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      expect(files[0]?.extraction.definitions.map(definition => definition.name)).toEqual(['a'])
    } finally {
      installRustEngineForTests(undefined)
    }
  })
})

/** The declaration names a walk recovered for one path, in file order. */
function declaredNames(result: WalkResult, path: string): string[] {
  const file = result.files.find(candidate => candidate.path === path)
  return (file?.extraction.definitions ?? []).map(def => def.name)
}

describe('walkAndExtract parse cache', () => {
  /** A whole-second modification time every filesystem stores exactly, so a stat comparison is
   * deterministic instead of racing the clock. */
  const FIXED_TIME = new Date('2020-01-02T03:04:05.000Z')

  it('reports no reuse on a run that has no cache to reuse from', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const { files, filesReused } = await walkAndExtract(root, REUSE, fs)
    expect(filesReused).toBe(0)
    expect(files).toHaveLength(1)
  })

  it('reuses an unchanged file\'s cached extraction instead of parsing it again', async () => {
    const root = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n' })
    const first = await walkAndExtract(root, REUSE, fs)
    await writeParseCache(fs, root, first.files)

    const second = await walkAndExtract(root, REUSE, fs)
    expect(second.filesReused).toBe(1)
    expect(second.files).toHaveLength(1)
    expect(second.files[0]?.extraction).toEqual(first.files[0]?.extraction)
    expect(second.files[0]?.contentHash).toBe(first.files[0]?.contentHash)
    expect(second.files[0]?.lineCount).toBe(first.files[0]?.lineCount)
  })

  it('parses a file whose mtime changed even though its size did not', async () => {
    const root = await writeProject({ 'a.ts': 'export function aaa() {}\n' })
    const first = await walkAndExtract(root, REUSE, fs)
    await writeParseCache(fs, root, first.files)

    const target = join(root, 'a.ts')
    // Same length as the cached content, so only the mtime can tell the two apart — and it is moved
    // to a value the cached one cannot share.
    await writeFile(target, 'export function bbb() {}\n')
    await utimes(target, FIXED_TIME, FIXED_TIME)

    const second = await walkAndExtract(root, REUSE, fs)
    expect(second.filesReused).toBe(0)
    expect(declaredNames(second, 'a.ts')).toContain('bbb')
  })

  it('parses a file whose size changed even when its mtime is identical', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const target = join(root, 'a.ts')
    // Pinned before the first run, so the cache records exactly this mtime; pinning it again after
    // the rewrite leaves the size comparison as the only thing between this file and a stale reuse.
    await utimes(target, FIXED_TIME, FIXED_TIME)
    const first = await walkAndExtract(root, REUSE, fs)
    await writeParseCache(fs, root, first.files)

    await writeFile(target, 'export function longerName() {}\n')
    await utimes(target, FIXED_TIME, FIXED_TIME)

    const second = await walkAndExtract(root, REUSE, fs)
    expect(second.filesReused).toBe(0)
    expect(declaredNames(second, 'a.ts')).toContain('longerName')
  })

  it('reuses a cached extraction without reading the file it describes', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const target = join(root, 'a.ts')
    const first = await walkAndExtract(root, REUSE, fs)
    await writeParseCache(fs, root, first.files)

    // Stat still works without read permission, but an actual read would fail — so a run that reaches
    // the parser here has no way to return this file.
    await chmod(target, 0o000)
    try {
      const second = await walkAndExtract(root, REUSE, fs)
      expect(second.filesReused).toBe(1)
      expect(declaredNames(second, 'a.ts')).toEqual(['a'])
    } finally {
      await chmod(target, 0o644)
    }
  })

  it('parses a file the cache does not cover while reusing the ones it does', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n', 'b.ts': 'export function b() {}\n' })
    const first = await walkAndExtract(root, REUSE, fs)
    await writeParseCache(fs, root, first.files.filter(file => file.path === 'a.ts'))

    const second = await walkAndExtract(root, REUSE, fs)
    expect(second.filesReused).toBe(1)
    expect(second.files.map(file => file.path).sort()).toEqual(['a.ts', 'b.ts'])
    expect(declaredNames(second, 'b.ts')).toEqual(['b'])
  })

  it('verifies by content hash when configured, reusing an unchanged file', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const first = await walkAndExtract(root, HASH, fs)
    await writeParseCache(fs, root, first.files)

    const second = await walkAndExtract(root, HASH, fs)
    expect(second.filesReused).toBe(1)
    expect(declaredNames(second, 'a.ts')).toEqual(['a'])
  })

  it('catches a same-size rewrite with a preserved mtime when verifying by hash', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const target = join(root, 'a.ts')
    await utimes(target, FIXED_TIME, FIXED_TIME)
    const first = await walkAndExtract(root, HASH, fs)
    await writeParseCache(fs, root, first.files)

    // Same length, same mtime: stat verification cannot tell these two contents apart, which is the
    // case hash verification exists for.
    await writeFile(target, 'export function b() {}\n')
    await utimes(target, FIXED_TIME, FIXED_TIME)

    const statVerified = await walkAndExtract(root, REUSE, fs)
    expect(statVerified.filesReused).toBe(1)
    expect(declaredNames(statVerified, 'a.ts')).toEqual(['a'])

    const hashVerified = await walkAndExtract(root, HASH, fs)
    expect(hashVerified.filesReused).toBe(0)
    expect(declaredNames(hashVerified, 'a.ts')).toEqual(['b'])
  })

  it('records the current mtime for a hash-matched file that was touched since the cache was written', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const target = join(root, 'a.ts')
    await utimes(target, FIXED_TIME, FIXED_TIME)
    const first = await walkAndExtract(root, HASH, fs)
    await writeParseCache(fs, root, first.files)

    // Identical content, newer mtime: the extraction is still valid, but the graph must describe the
    // file as it is now or `status` would report it stale forever after a plain `touch`.
    const touched = new Date('2021-02-03T04:05:06.000Z')
    await utimes(target, touched, touched)

    const second = await walkAndExtract(root, HASH, fs)
    expect(second.filesReused).toBe(1)
    expect(second.files[0]?.modifiedAt).toBe(touched.getTime())
    expect(second.files[0]?.modifiedAt).not.toBe(first.files[0]?.modifiedAt)
  })

  it('parses every file when reuse is off, even with a cache present', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    const first = await walkAndExtract(root, REUSE, fs)
    await writeParseCache(fs, root, first.files)

    const second = await walkAndExtract(root, BASE, fs)
    expect(second.filesReused).toBe(0)
    expect(declaredNames(second, 'a.ts')).toEqual(['a'])
  })

  it('records why files were excluded, skipped, minified, or failed to parse', async () => {
    const root = await writeProject({
      '.gitignore': 'generated/\n',
      'src/ok.ts': 'export function ok() {}\n',
      'src/broken.ts': 'export function broken( {\n',
      'src/small.min.js': 'export function tiny() {}\n',
      'src/huge.ts': `export function big() { ${'x'.repeat(200)} }\n`,
      'generated/out.ts': 'export function g() {}\n',
      'node_modules/dep/index.ts': 'export function ignored() {}\n',
    })
    const result = await walkAndExtract(root, { ...BASE, maxFileBytes: 80 }, fs)
    expect(result.files.map(file => file.path).sort()).toEqual(['src/broken.ts', 'src/ok.ts'])
    expect(result.files.find(file => file.path === 'src/broken.ts')?.parseError).toBe(true)
    const byReason = (reason: string) => result.issues.filter(issue => issue.reason === reason).map(issue => issue.path).sort()
    expect(byReason('parse_error')).toEqual(['src/broken.ts'])
    expect(byReason('minified')).toEqual(['src/small.min.js'])
    expect(byReason('too_large')).toEqual(['src/huge.ts'])
    expect(byReason('excluded')).toContain('node_modules/')
    expect(byReason('excluded')).toContain('generated/')
  })

  it('records unsupported languages and stops at one max_files overflow signal', async () => {
    const root = await writeProject({
      'src/a.ts': 'export function a() {}\n',
      'src/b.ts': 'export function b() {}\n',
      'src/c.ts': 'export function c() {}\n',
      'tool.py': 'def tool():\n    pass\n',
    })
    const result = await walkAndExtract(root, { ...BASE, languages: ['python'], maxFiles: 1 }, fs)
    expect(result.files.map(file => file.path)).toEqual(['tool.py'])
    expect(result.issues).toContainEqual(expect.objectContaining({ path: 'src/a.ts', reason: 'unsupported_language', indexed: false }))
    expect(result.issues).toContainEqual(expect.objectContaining({ path: 'src/b.ts', reason: 'unsupported_language', indexed: false }))

    const limited = await walkAndExtract(root, { ...BASE, maxFiles: 1 }, fs)
    expect(limited.files.map(file => file.path)).toEqual(['src/a.ts'])
    // Reaching the budget stops the whole walk: only the first offending path is recorded, and the
    // remaining files/directories are never visited or counted individually.
    const overflow = limited.issues.filter(issue => issue.reason === 'max_files')
    expect(overflow).toEqual([expect.objectContaining({ path: 'src/b.ts', indexed: false })])
    expect(limited.filesSkipped).toBe(1)
  })

  it('persists parse_error through the parse cache', async () => {
    const root = await writeProject({ 'src/broken.ts': 'export function broken( {\n' })
    const first = await walkAndExtract(root, { ...REUSE, cacheVerify: 'stat' }, fs)
    expect(first.files[0]?.parseError).toBe(true)
    await writeParseCache(fs, root, first.files)

    const second = await walkAndExtract(root, { ...REUSE, cacheVerify: 'stat' }, fs)
    expect(second.filesReused).toBe(1)
    expect(second.files[0]?.parseError).toBe(true)
    expect(second.issues).toContainEqual(expect.objectContaining({ path: 'src/broken.ts', reason: 'parse_error', indexed: true }))
  })

  it('rethrows a read failure after the caller aborts instead of reporting it unreadable', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() {}\n' })
    let checks = 0
    const signal = {
      get aborted() { return checks > 0 },
      throwIfAborted() {
        checks += 1
        if (checks > 1) throw new Error('walk aborted')
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as AbortSignal
    await expect(walkAndExtract(root, BASE, fs, signal)).rejects.toThrow('walk aborted')
  })

  it('breaks an equal-path tie in the issue list by reason', async () => {
    const root = await writeProject({
      'a.min.js': 'export function a() {}\n',
      'b.ts': `export function b() { ${'x'.repeat(200)} }\n`,
    })
    const original = String.prototype.localeCompare
    const compare = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      if ((this === 'a.min.js' && other === 'b.ts') || (this === 'b.ts' && other === 'a.min.js')) return 0
      return original.call(this, other)
    })
    try {
      const result = await walkAndExtract(root, { ...BASE, maxFileBytes: 80 }, fs)
      expect(result.files).toEqual([])
      expect(result.issues.map(issue => issue.reason)).toEqual(['minified', 'too_large'])
    } finally {
      compare.mockRestore()
    }
  })

  it('reports finite, nonnegative measured discovery, preparation, and extraction phases', async () => {
    const project: Record<string, string> = {}
    for (let i = 0; i < 24; i += 1) project['src/f' + String(i) + '.ts'] = 'export function fn' + String(i) + '(a: number) { return a + ' + String(i) + ' }\n'
    const root = await writeProject(project)
    const started = performance.now()
    const result = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    const elapsed = performance.now() - started
    expect(result.files).toHaveLength(24)
    expect(Object.keys(result.timings).sort()).toEqual(['discoverMs', 'extractMs', 'prepareMs'])
    for (const value of Object.values(result.timings)) {
      expect(Number.isFinite(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
    }
    // These phases really read, prepare and parse the project; this is measured work, not constants.
    expect(result.timings.discoverMs).toBeGreaterThan(0)
    expect(result.timings.prepareMs).toBeGreaterThan(0)
    expect(result.timings.extractMs).toBeGreaterThan(0)
    expect(result.timings.discoverMs + result.timings.prepareMs + result.timings.extractMs).toBeLessThanOrEqual(elapsed + 5)
  })
})
