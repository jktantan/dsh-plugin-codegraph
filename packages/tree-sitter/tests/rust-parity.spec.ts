/**
 * Parity between this package's own extractor and the native Rust addon, plus the fallback contract
 * that makes the addon optional.
 *
 * The parity cases only run where the addon was actually built: a checkout without a Rust toolchain
 * has no artifact under `crates/indexer-rust/artifacts`, and this package must never require one to
 * pass its own tests. The fallback cases run everywhere regardless, because they are about what
 * happens when the addon is missing, broken, or declines a file — the behaviour every deployment
 * depends on, whether or not it has an artifact at all.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/tests/rust-parity
 */

import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { createParser } from '../src/grammar.ts'
import { extractFile } from '../src/extract.ts'
import type { FileExtraction } from '../src/extract.ts'
import { languageFor } from '../src/languages.ts'
import { candidateModulePaths, extractWithRust, modulePathsFor, installRustEngineForTests, installRustExtractConcurrencyForTests, loadRustEngine, nativeArtifactName, nativePackageModulePath, nativePackageName, RUST_BATCH_SIZE } from '../src/rust-engine.ts'
import type { RustEngine, RustExtractInput, RustExtractionDiagnostics } from '../src/rust-engine.ts'
import { walkAndExtract } from '../src/walk.ts'
import type { WalkConfig } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

/** The addon, loaded once for the whole file — `undefined` when this checkout has no artifact. */
const addon = loadRustEngine()

/** CI's native job sets this: a missing or unloadable addon must fail there instead of skipping. */
const REQUIRE_NATIVE = process.env.CODEGRAPH_REQUIRE_NATIVE === '1'

describe('native addon requirement', () => {
  it.runIf(REQUIRE_NATIVE)('loads the addon the native job built', () => {
    expect(addon, 'CODEGRAPH_REQUIRE_NATIVE=1 but no addon could be loaded').toBeDefined()
  })
})

/** This repository's root, three directories above this test file. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** One seam instance for the whole file: the local backend is stateless. */
const fs = await (async (): Promise<ParseCacheFileSystem> => {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
})()

/** The walk's bounds, matching `walk.spec.ts`: no cache, so every file goes through an extractor. */
const BASE: WalkConfig = {
  exclude: ['node_modules', '.git'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat',
}

/**
 * The shapes the two extractors have to agree on, one file per grammar family: classes with heritage,
 * decorators and static/async members; generics; enums and namespaces; CommonJS exports; JSX; a
 * non-ASCII identifier (whose colunms differ between bytes and UTF-16 code units, which is exactly
 * where a native port drifts); a destructuring binding the rules must reject; and a file whose root
 * node carries a parse error, which the addon may decline outright.
 */
const FIXTURE: Record<string, string> = {
  'src/classes.ts': `
import { readFile } from 'node:fs/promises'
import * as path from 'node:path'
import defaultThing, { helper as renamed } from './helper'

export interface Shape { area(): number }
export type Point = { x: number; y: number }
export enum Colour { Red, Green }

@decorated
export abstract class Base<T> extends Parent implements Shape, Other {
  private static count = 0
  public field: string
  readonly items: number[] = []
  async method(input: T): Promise<number> {
    const local = () => helper(renamed(1))
    return this.field + local()
  }
  static create(): Base<unknown> { return new Base() }
  area() { return 0 }
}

/**
 * Sum the parts.
 * Returns the total.
 */
export function standalone(a: number, b = 2, ...rest: string[]) {
  class Inner { nested() { return standalone(1) } }
  return path.join('a', 'b') + readFile + defaultThing + b + rest.length
}
const 变量 = standalone(1)
export const arrow = async (x: number) => standalone(x)
export default class {}
namespace NS { export const inside = 1 }
`,
  'src/app.tsx': `
import React, { useState } from 'react'
import { Button } from './button'

export function App({ title }: { title: string }) {
  const [count, setCount] = useState(0)
  const handle = () => setCount(count + 1)
  return <div className="app"><Button onClick={handle}>{title}</Button></div>
}

export const View = () => <span>{render(App)}</span>
class Comp extends React.Component<{ a: number }> {
  render() { return <Comp a={this.props.a} /> }
}
`,
  'src/util.js': `
const fs = require('node:fs')
const { join } = require('node:path')
module.exports = { run, helper }
function run(input) { return helper(input) + fs + join }
function helper(x) { return x }
exports.extra = (y) => run(y)
const obj = { method: function () { return run(1) } }
class Klass { static make() { return new Klass() } }
`,
  'src/view.jsx': `
import React from 'react'
export function List({ items }) {
  return <ul>{items.map(item => <li key={item.id}>{item.name}</li>)}</ul>
}
const Memo = React.memo(function Inner(props) { return <List {...props} /> })
`,
  'src/Service.java': `
package com.example;

import java.util.List;
import static java.lang.Math.max;
import java.util.*;

public abstract class Service extends Base implements Runnable {
    public static final int LIMIT = 10;
    private String name;
    protected String 变量 = "v";

    public Service(String name) {
        this.name = name;
        run();
    }

    public void run() {
        this.helper();
        Math.max(1, 2);
        int local = max(1, 2);
    }

    private void helper() {}
    protected abstract void stop();
}

interface Runner extends Runnable, AutoCloseable {
    void extra();
}

record Point(int x, int y) implements Shape {}

enum Color { RED, GREEN }
`,
  'src/edge.ts': `
export const { a, b } = obj
export function f() { if (true) { function g() { return h() } } }
export class A extends mixin(Base) {}
export class B extends (Base as unknown) implements Shape {}
`,
  'src/broken.ts': 'export function oops( {\n  const = ;\n',
}

/**
 * {@link FIXTURE} minus the one file a per-path assertion cannot demand: a file whose root node
 * carries a parse error is expected to be **absent** from the addon's answer (it declines what it
 * cannot vouch for, and the walk parses that path with `extractFile`). Its guarantee is therefore at
 * the walk level — `auto` and `js` must produce byte-identical results — which is asserted below
 * rather than here.
 */
const STRICT_FILES = Object.keys(FIXTURE).filter(path => path !== 'src/broken.ts')

/**
 * An extra workspace to check `auto` against `js` over, when one is named in the environment. The
 * three-file divergence that motivated this check lives in a workspace this repository does not
 * contain, so a run against it has to be opt-in: `CODEGRAPH_PARITY_WORKSPACE=/path/to/repo pnpm test`.
 * Unset (the default, and CI) skips the case instead of failing on a checkout that lacks the dir.
 */
const PARITY_WORKSPACE = process.env['CODEGRAPH_PARITY_WORKSPACE']

/**
 * Real files from this repository, one per package that ships TypeScript plus the one hand-written
 * JavaScript file in the tree. Actual source is where the two implementations meet shapes no fixture
 * would think to include; `vue.ts` additionally pins the regex-with-`<!--` shape whose old-WASM
 * parse error exposed the TypeScript grammar drift against the Rust addon.
 */
const REAL_FILES = [
  'packages/tree-sitter/src/vue.ts',
  'packages/tree-sitter/src/extract.ts',
  'packages/tree-sitter/src/walk.ts',
  'packages/tree-sitter/src/rust-engine.ts',
  'packages/sqlite/src/index.ts',
  'packages/tool/src/index.ts',
  'packages/panel/lib/client.js',
]

/**
 * What this package's own extractor finds in one file, for comparison with the addon's answer.
 * @param path - project-relative path, whose extension picks the grammar.
 * @param text - the file's full text.
 * @returns the extraction.
 */
async function extractWithJsFile(path: string, text: string): Promise<FileExtraction> {
  const spec = languageFor(extname(path))
  if (spec === undefined) throw new Error(`no grammar for ${path}`)
  const parser = await createParser(spec)
  try {
    const tree = parser.parse(text)
    if (tree === null) throw new Error(`parse produced no tree for ${path}`)
    return extractFile(tree, spec)
  } finally {
    parser.delete()
  }
}

/**
 * The addon's input shape for a set of in-memory files.
 * @param files - project-relative path to content.
 * @returns one input per file, with the language its extension resolves to.
 */
function rustInputs(files: Record<string, string>): RustExtractInput[] {
  return Object.entries(files).map(([path, text]) => {
    const spec = languageFor(extname(path))
    if (spec === undefined) throw new Error(`no grammar for ${path}`)
    return { path, language: spec.language, text }
  })
}

/**
 * Write a stand-in addon module that a `require` of its path loads.
 * @param source - the module's CommonJS source.
 * @returns the module's absolute path.
 */
async function writeModule(source: string): Promise<string> {
  const path = join(tmpdir(), `codegraph-rust-engine-${process.pid}-${Math.random().toString(36).slice(2)}.cjs`)
  await writeFile(path, source)
  return path
}

/** One extraction the fake addons below answer with: structurally valid, and empty on purpose. */
const EMPTY_EXTRACTION: FileExtraction = { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }

afterEach(() => {
  vi.restoreAllMocks()
})

// Declared before the parity cases because the report-once assertion has to be the first failure this
// process sees — see the case itself.
describe('rust-engine availability', () => {
  it('reports a missing artifact once per process, in a module instance of its own', async () => {
    // `vi.resetModules()` gives this case an unshared copy of the module, so an earlier (or later)
    // failure elsewhere in the run cannot have already spent the one report it is asserting.
    vi.resetModules()
    const fresh = await import('../src/rust-engine.ts')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const modulePath = join(tmpdir(), `codegraph-absent-${process.pid}`, 'codegraph-indexer.node')
    expect(fresh.loadRustEngine({ modulePath })).toBeUndefined()
    // Second call: a failed path is remembered, so no second `require` and no second log.
    expect(fresh.loadRustEngine({ modulePath })).toBeUndefined()
    expect(errors).toHaveBeenCalledTimes(1)
    expect(String(errors.mock.calls[0]?.[0])).toContain('Rust extraction unavailable')
  })

  it('treats a module without the entry point as unavailable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const modulePath = await writeModule('module.exports = {}\n')
    expect(loadRustEngine({ modulePath })).toBeUndefined()
  })

  it('loads a given artifact once and hands back the same instance', async () => {
    const modulePath = await writeModule('module.exports = { extractWorkspace: () => "{}" }\n')
    const first = loadRustEngine({ modulePath })
    expect(first).toBeDefined()
    expect(loadRustEngine({ modulePath })).toBe(first)
  })
})

describe('rust-engine fallback', () => {
  /**
   * A stand-in addon whose one method is scripted by the case.
   * @param extractWorkspace - what the addon does when called.
   * @returns the double.
   */
  function fakeEngine(extractWorkspace: RustEngine['extractWorkspace']): RustEngine {
    return { extractWorkspace }
  }

  it('answers undefined when there is no addon at all', async () => {
    expect(await extractWithRust(rustInputs({ 'a.ts': 'export const a = 1\n' }), undefined)).toBeUndefined()
  })

  it('never calls the addon for a language it does not handle', async () => {
    const called = vi.fn<RustEngine['extractWorkspace']>(async () => '{}')
    const rusted = await extractWithRust([{ path: 'a.py', language: 'python', text: 'x = 1\n' }], fakeEngine(called))
    expect(rusted?.size).toBe(0)
    expect(called).not.toHaveBeenCalled()
  })

  it('treats unparsable JSON, and JSON of the wrong shape, as no extraction at all', async () => {
    const inputs = rustInputs({ 'a.ts': 'export const a = 1\n' })
    for (const answer of ['not json', 'null', '{}', '{"results":42}']) {
      const diagnostics: RustExtractionDiagnostics = {}
      expect(await extractWithRust(inputs, fakeEngine(async () => answer), diagnostics), answer).toBeUndefined()
      expect(diagnostics.failure, answer).toBe('invalid-response')
      // The out-parameter is optional: callers that only need the verdict still get `undefined`.
      expect(await extractWithRust(inputs, fakeEngine(async () => answer)), answer).toBeUndefined()
    }
  })

  it('keeps every well-formed entry and skips the malformed ones', async () => {
    const answer = JSON.stringify({
      results: [
        null,
        42,
        [],
        { path: 7, extraction: EMPTY_EXTRACTION },
        { path: 'no-extraction.ts' },
        { path: 'kept.ts', extraction: EMPTY_EXTRACTION },
      ],
      supported: ['typescript'],
    })
    const rusted = await extractWithRust(rustInputs({ 'kept.ts': 'export const a = 1\n' }), fakeEngine(async () => answer))
    expect([...(rusted?.keys() ?? [])]).toEqual(['kept.ts'])
    expect(rusted?.get('kept.ts')).toStrictEqual(EMPTY_EXTRACTION)
  })

  it('treats a thrown addon call as no extraction at all', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const inputs = rustInputs({ 'a.ts': 'export const a = 1\n' })
    const engine = fakeEngine(() => { throw new Error('boom') })
    const diagnostics: RustExtractionDiagnostics = {}
    expect(await extractWithRust(inputs, engine, diagnostics)).toBeUndefined()
    expect(diagnostics.failure).toBe('call-failed')
    expect(await extractWithRust(inputs, engine)).toBeUndefined()
  })

  it('splits a large batch at RUST_BATCH_SIZE and merges every answer', async () => {
    const sizes: number[] = []
    const engine = fakeEngine(async (inputs) => {
      sizes.push(inputs.length)
      return JSON.stringify({ results: inputs.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })), supported: [] })
    })
    const files: Record<string, string> = {}
    for (let index = 0; index < RUST_BATCH_SIZE + 1; index++) files[`f${index}.ts`] = 'export const x = 1\n'
    const rusted = await extractWithRust(rustInputs(files), engine)
    expect(sizes).toEqual([RUST_BATCH_SIZE, 1])
    expect(rusted?.size).toBe(RUST_BATCH_SIZE + 1)
  })

  it('caps concurrent addon calls at two across workspaces and hands slots to waiters in order', async () => {
    const gates = new Map<string, () => void>()
    const started: string[] = []
    let active = 0
    let peak = 0
    const engine = fakeEngine(inputs => new Promise<string>(resolve => {
      const path = inputs[0]!.path
      started.push(path)
      active += 1
      peak = Math.max(peak, active)
      gates.set(path, () => {
        gates.delete(path)
        active -= 1
        resolve(JSON.stringify({ results: inputs.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })), supported: [] }))
      })
    }))
    const run = (path: string) => extractWithRust(rustInputs({ [path]: 'export const x = 1\n' }), engine)
    const first = run('a.ts')
    const second = run('b.ts')
    const third = run('c.ts')
    try {
      await vi.waitFor(() => expect(started).toEqual(['a.ts', 'b.ts']))
      expect(peak).toBe(2)
      gates.get('b.ts')?.()
      await vi.waitFor(() => expect(started).toEqual(['a.ts', 'b.ts', 'c.ts']))
      expect(peak).toBe(2)
      gates.get('a.ts')?.()
      gates.get('c.ts')?.()
      const results = await Promise.all([first, second, third])
      expect(results.map(result => [...(result?.keys() ?? [])])).toEqual([['a.ts'], ['b.ts'], ['c.ts']])
    } finally {
      for (const release of [...gates.values()]) release()
      await Promise.allSettled([first, second, third])
    }
  })

  it('honours a test concurrency override and returns a failed call\'s slot to the next waiter', async () => {
    installRustExtractConcurrencyForTests(1)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const started: string[] = []
    let failFirst: (() => void) | undefined
    const engine = fakeEngine(inputs => {
      const path = inputs[0]!.path
      started.push(path)
      if (path === 'a.ts') {
        return new Promise<string>((_resolve, reject) => {
          failFirst = () => reject(new Error('boom'))
        })
      }
      return Promise.resolve(JSON.stringify({ results: inputs.map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })), supported: [] }))
    })
    const first = extractWithRust(rustInputs({ 'a.ts': 'export const x = 1\n' }), engine)
    const second = extractWithRust(rustInputs({ 'b.ts': 'export const x = 1\n' }), engine)
    try {
      await vi.waitFor(() => expect(started).toEqual(['a.ts']))
      failFirst?.()
      expect(await first).toBeUndefined()
      expect([...(await second)?.keys() ?? []]).toEqual(['b.ts'])
      expect(started).toEqual(['a.ts', 'b.ts'])
    } finally {
      installRustExtractConcurrencyForTests(undefined)
      await Promise.allSettled([first, second])
    }
  })
})

describe('walk fallback', () => {
  it('parses one declined file with extractFile and keeps the rest of the batch', async () => {
    const root = await writeProject({
      'a.ts': 'export function a() { return helper() }\n',
      'b.ts': 'export function b() { return 1 }\n',
    })
    installRustEngineForTests({
      extractWorkspace: async inputs => JSON.stringify({
        results: inputs.filter(input => input.path === 'a.ts').map(input => ({ path: input.path, extraction: EMPTY_EXTRACTION })),
        supported: ['typescript'],
      }),
    })
    try {
      const auto = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
      const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
      // `a.ts` carries the addon's answer, so it is empty rather than the definition `a`.
      expect(auto.files.find(file => file.path === 'a.ts')?.extraction).toStrictEqual(EMPTY_EXTRACTION)
      // `b.ts` was not answered for, so it came from `extractFile` — identically to the `'js'` run.
      const expected = js.files.find(file => file.path === 'b.ts')?.extraction
      expect(expected?.definitions).toHaveLength(1)
      expect(auto.files.find(file => file.path === 'b.ts')?.extraction).toStrictEqual(expected)
      // Both engines still report the same set of files: the fallback changes who parsed a file, not
      // what was indexed.
      expect(auto.files.map(file => file.path)).toEqual(js.files.map(file => file.path))
    } finally {
      installRustEngineForTests(undefined)
    }
  })

  it('indexes everything through extractFile when the addon throws', async () => {
    const root = await writeProject({ 'a.ts': 'export function a() { return helper() }\n' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    installRustEngineForTests({ extractWorkspace: () => { throw new Error('boom') } })
    try {
      const rust = await walkAndExtract(root, { ...BASE, engine: 'rust' }, fs)
      const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
      expect(rust.files).toStrictEqual(js.files)
      expect(rust.files[0]?.extraction.definitions.length).toBeGreaterThan(0)
      expect(rust.engine).toStrictEqual({
        requested: 'rust', actual: 'js', nativeFiles: 0,
        fallback: { disabled: 0, unavailable: 0, callFailed: 1, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
      expect(js.engine).toStrictEqual({
        requested: 'js', actual: 'js', nativeFiles: 0,
        fallback: { disabled: 1, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
      })
    } finally {
      installRustEngineForTests(undefined)
    }
  })
})

describe.skipIf(addon === undefined)('rust parity against extractFile', () => {
  it('matches on every fixture file', async () => {
    const inputs = rustInputs(FIXTURE).filter(input => STRICT_FILES.includes(input.path))
    const rusted = await extractWithRust(inputs, addon)
    expect(rusted).toBeDefined()
    for (const input of inputs) {
      const native = rusted?.get(input.path)
      expect(native, `${input.path} is missing from the addon's answer`).toBeDefined()
      expect(native, input.path).toStrictEqual(await extractWithJsFile(input.path, input.text))
    }
  })

  it('produces an identical walk result for a file with a root parse error', async () => {
    const root = await writeProject({
      'src/broken.ts': FIXTURE['src/broken.ts'] ?? '',
      'src/ok.ts': 'export function ok() { return 1 }\n',
    })
    const auto = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
    const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    // Strict on purpose for the extraction: the addon declines the parse-error file and answers the
    // clean one, so what is indexed must be exactly the `js` result. The engine usage is the one
    // thing that differs, and it says which path fell back and why.
    expect(auto.files).toStrictEqual(js.files)
    expect(auto.filesSkipped).toBe(js.filesSkipped)
    expect(auto.filesMinified).toBe(js.filesMinified)
    expect(auto.filesReused).toBe(js.filesReused)
    expect(auto.engine).toStrictEqual({
      requested: 'auto', actual: 'mixed', nativeFiles: 1,
      fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 1, unsupportedLanguage: 0 },
    })
    expect(js.engine).toStrictEqual({
      requested: 'js', actual: 'js', nativeFiles: 0,
      fallback: { disabled: 2, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
    expect(auto.files.map(file => file.path)).toEqual(['src/broken.ts', 'src/ok.ts'])
  })

  it('produces an identical walk result for Vue script blocks and falls back for an errored block', async () => {
    const root = await writeProject({
      'src/App.vue': '<template><div>{{ answer }}</div><Widget @click="run" /></template>\n<script setup lang="ts">\nimport { helper } from \'./helper\'\nexport function run(): number { return helper() }\n</script>\n<script>\nexport const answer = 42\n</script>\n<style scoped>\n.app { color: red; }\n</style>\n',
      'src/Malformed.vue': '<script lang="ts">\nexport const ok = 1\n</script>\n<!-- unclosed',
      'src/Broken.vue': '<script lang="ts">\nexport function broken( {\n</script>\n',
      'src/helper.ts': 'export function helper() { return 1 }\n',
    })
    const auto = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
    const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    expect(auto.files).toStrictEqual(js.files)
    expect(auto.filesSkipped).toBe(js.filesSkipped)
    expect(auto.filesMinified).toBe(js.filesMinified)
    expect(auto.filesReused).toBe(js.filesReused)
    expect(auto.engine).toStrictEqual({
      requested: 'auto', actual: 'mixed', nativeFiles: 3,
      fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 1, unsupportedLanguage: 0 },
    })
    expect(js.engine.actual).toBe('js')
    expect(auto.files.map(file => file.path)).toEqual(js.files.map(file => file.path))
  })

  it.skipIf(PARITY_WORKSPACE === undefined)('produces an identical walk result over an external workspace', async () => {
    const auto = await walkAndExtract(PARITY_WORKSPACE ?? '', { ...BASE, engine: 'auto' }, fs)
    const js = await walkAndExtract(PARITY_WORKSPACE ?? '', { ...BASE, engine: 'js' }, fs)
    expect(auto.files).toStrictEqual(js.files)
    expect(auto.filesSkipped).toBe(js.filesSkipped)
    expect(auto.filesMinified).toBe(js.filesMinified)
    expect(auto.filesReused).toBe(js.filesReused)
    expect(auto.engine.requested).toBe('auto')
    expect(js.engine.requested).toBe('js')
    // Declines vary with the workspace's syntax, so only the invariant is asserted here: every file
    // is attributed to exactly one outcome, and a path the JS engine parsed alone is not native.
    expect(auto.engine.nativeFiles).toBe(auto.files.length - Object.values(auto.engine.fallback).reduce((a, b) => a + b, 0))
  })

  it("matches on this repository's own source files", async () => {
    const inputs: RustExtractInput[] = []
    for (const path of REAL_FILES) {
      const text = await readFile(join(REPO_ROOT, path), 'utf8')
      const spec = languageFor(extname(path))
      if (spec === undefined) throw new Error(`no grammar for ${path}`)
      inputs.push({ path, language: spec.language, text })
    }
    const rusted = await extractWithRust(inputs, addon)
    expect(rusted?.size).toBe(inputs.length)
    for (const input of inputs) {
      const native = rusted?.get(input.path)
      expect(native, `${input.path} is missing from the addon's answer`).toBeDefined()
      expect(native, input.path).toStrictEqual(await extractWithJsFile(input.path, input.text))
    }
  })

  it('produces an identical walk result whichever engine parses the files', async () => {
    const root = await writeProject(FIXTURE)
    const auto = await walkAndExtract(root, { ...BASE, engine: 'auto' }, fs)
    const js = await walkAndExtract(root, { ...BASE, engine: 'js' }, fs)
    // Every extraction field is compared, `filesReused` included: no cache is involved in this walk,
    // so the engine choice must be invisible in the indexed files, not just in the declarations.
    expect(auto.files).toStrictEqual(js.files)
    expect(auto.filesSkipped).toBe(js.filesSkipped)
    expect(auto.filesMinified).toBe(js.filesMinified)
    expect(auto.filesReused).toBe(js.filesReused)
    expect(auto.engine.requested).toBe('auto')
    expect(auto.engine.nativeFiles).toBeGreaterThan(0)
    expect(js.engine.actual).toBe('js')
    // Same files, same order — a declined path falling back must not reorder or drop anything.
    expect(auto.files.map(file => file.path)).toEqual(js.files.map(file => file.path))
    expect(auto.files).toHaveLength(Object.keys(FIXTURE).length)
  })
})

describe('optional native package resolution', () => {
  it('names one package per published platform, and nothing for the rest', () => {
    expect(nativePackageName('darwin', 'arm64')).toBe('@jktantan/dsh-plugin-codegraph-indexer-darwin-arm64')
    expect(nativePackageName('darwin', 'x64')).toBe('@jktantan/dsh-plugin-codegraph-indexer-darwin-x64')
    expect(nativePackageName('linux', 'x64')).toBe('@jktantan/dsh-plugin-codegraph-indexer-linux-x64-gnu')
    expect(nativePackageName('linux', 'arm64')).toBe('@jktantan/dsh-plugin-codegraph-indexer-linux-arm64-gnu')
    expect(nativePackageName('win32', 'x64')).toBe('@jktantan/dsh-plugin-codegraph-indexer-win32-x64-msvc')
    // A platform this project publishes no build for must answer nothing rather than guess a name.
    expect(nativePackageName('freebsd', 'x64')).toBeUndefined()
  })

  it('resolves through the injected resolver, and reports a miss as no addon', () => {
    expect(nativePackageModulePath('darwin', 'arm64', () => '/scratch/addon.node')).toBe('/scratch/addon.node')
    expect(nativePackageModulePath('darwin', 'arm64', () => { throw new Error('not installed') })).toBeUndefined()
    // An unsupported platform never reaches the resolver at all.
    expect(nativePackageModulePath('freebsd', 'x64', () => { throw new Error('must not be called') })).toBeUndefined()
  })

  it('uses the published ABI suffix for local artifacts as well as packages', () => {
    expect(nativeArtifactName('darwin', 'arm64')).toBe('codegraph-indexer.darwin-arm64.node')
    expect(nativeArtifactName('darwin', 'x64')).toBe('codegraph-indexer.darwin-x64.node')
    expect(nativeArtifactName('linux', 'x64')).toBe('codegraph-indexer.linux-x64-gnu.node')
    expect(nativeArtifactName('linux', 'arm64')).toBe('codegraph-indexer.linux-arm64-gnu.node')
    expect(nativeArtifactName('win32', 'x64')).toBe('codegraph-indexer.win32-x64-msvc.node')
    expect(nativeArtifactName('freebsd', 'x64')).toBe('codegraph-indexer.freebsd-x64.node')
  })

  it('offers the package path last, after both local layouts', () => {
    const base = import.meta.url
    // The two local layouts always come first, whether or not this machine happens to have the
    // optional package installed (passing `undefined` falls back to the real resolution).
    const paths = modulePathsFor(base, '/scratch/addon.node')
    expect(paths).toHaveLength(3)
    // Built with `join`, not a POSIX literal: on Windows the same layout is separated by backslashes.
    expect(paths[0]).toContain(join('packages', 'tree-sitter', 'artifacts'))
    expect(paths[1]).toContain(join('crates', 'indexer-rust', 'artifacts'))
    // A checkout build has the same ABI suffix as the platform package's `main`.
    const artifact = nativeArtifactName(process.platform, process.arch)
    if (artifact === undefined) throw new Error(`no native artifact name for ${process.platform}-${process.arch}`)
    expect(basename(paths[0]!)).toBe(artifact)
    expect(basename(paths[1]!)).toBe(artifact)
    // Last, not first: a checkout's own build and a hand-copied artifact stay preferred.
    expect(paths[2]).toBe('/scratch/addon.node')
    // Without an optional package the answer is the two local layouts and nothing else.
    expect(modulePathsFor(base, undefined)).toHaveLength(2)
    // Production resolves the package itself; it must still start with the local layouts.
    expect(candidateModulePaths(base).length).toBeGreaterThanOrEqual(2)
  })
})
