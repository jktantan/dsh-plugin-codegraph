import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { LANGUAGE_TABLE, languageFor } from '../src/languages.ts'
import { createParser, loadGrammar } from '../src/grammar.ts'

describe('grammar loading', () => {
  it('loads every standalone grammar from its vendored asset', async () => {
    const standalone = LANGUAGE_TABLE.filter(spec => spec.wasmFile !== undefined)
    for (const spec of standalone) {
      expect(spec.vendoredWasmPath, spec.language).toBe(`grammars/${spec.wasmFile}`)
      const grammar = await loadGrammar(spec)
      expect(grammar.abiVersion, spec.language).toBeGreaterThanOrEqual(13)
    }
  })

  it('ships the grammars without a runtime tree-sitter-wasms dependency', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(manifest.dependencies?.['tree-sitter-wasms']).toBeUndefined()
    expect(manifest.devDependencies?.['tree-sitter-wasm']).toBe('2.0.5')
  })

  it('loads a real grammar and parses with it', async () => {
    const spec = languageFor('.py')
    if (spec === undefined) throw new Error('python spec missing')
    const parser = await createParser(spec)
    const tree = parser.parse('def foo():\n    pass\n')
    expect(tree?.rootNode.type).toBe('module')
    parser.delete()
  })

  it('caches a grammar across calls instead of reloading it', async () => {
    const spec = languageFor('.go')
    if (spec === undefined) throw new Error('go spec missing')
    const first = await loadGrammar(spec)
    const second = await loadGrammar(spec)
    expect(second).toBe(first)
  })

  it('loads distinct grammars for distinct languages', async () => {
    const ts = languageFor('.ts')
    const py = languageFor('.py')
    if (ts === undefined || py === undefined) throw new Error('spec missing')
    const [tsLang, pyLang] = await Promise.all([loadGrammar(ts), loadGrammar(py)])
    expect(tsLang).not.toBe(pyLang)
  })

  it('reuses the vendored Lua grammar across parsers and parses each time without errors', async () => {
    const spec = languageFor('.lua')
    if (spec === undefined) throw new Error('lua spec missing')
    const grammar = await loadGrammar(spec)
    expect(await loadGrammar(spec)).toBe(grammar)
    const first = await createParser(spec)
    const second = await createParser(spec)
    try {
      for (const source of ['local x = 1', 'local function f() return 1 end', 'local M = {}\nfunction M.f() end\n']) {
        const tree = first.parse(source)
        if (tree === null) throw new Error('parse failed')
        expect(tree.rootNode.hasError).toBe(false)
        tree.delete()
      }
      const again = second.parse('local M = {}\nfunction M.f() end\n')
      if (again === null) throw new Error('parse failed')
      expect(again.rootNode.hasError).toBe(false)
      again.delete()
    } finally {
      first.delete()
      second.delete()
    }
  })

  it('exposes the Lua grammar fields that extraction reads', async () => {
    const spec = languageFor('.lua')
    if (spec === undefined) throw new Error('lua spec missing')
    const grammar = await loadGrammar(spec)
    expect(grammar.fields).toEqual(expect.arrayContaining(['arguments', 'field', 'method', 'name', 'value']))
  })

  it('reuses the vendored Solidity grammar across parsers without errors', async () => {
    const spec = languageFor('.sol')
    if (spec === undefined) throw new Error('solidity spec missing')
    const grammar = await loadGrammar(spec)
    expect(await loadGrammar(spec)).toBe(grammar)
    const first = await createParser(spec)
    const second = await createParser(spec)
    try {
      for (const source of [
        'contract A {}',
        'interface I { function ping(uint x) external; }',
        'import {I as J} from "./I.sol";\ncontract B is J { uint public x; function f() external {} }',
      ]) {
        const tree = first.parse(source)
        if (tree === null) throw new Error('parse failed')
        expect(tree.rootNode.hasError).toBe(false)
        tree.delete()
      }
      const again = second.parse('library L { function twice(uint x) internal pure returns (uint) { return x * 2; } }')
      if (again === null) throw new Error('parse failed')
      expect(again.rootNode.hasError).toBe(false)
      again.delete()
    } finally {
      first.delete()
      second.delete()
    }
  })

  it('exposes the Solidity grammar fields that extraction reads', async () => {
    const spec = languageFor('.sol')
    if (spec === undefined) throw new Error('solidity spec missing')
    const grammar = await loadGrammar(spec)
    expect(grammar.fields).toEqual(expect.arrayContaining([
      'alias', 'ancestor', 'body', 'function', 'import_name', 'name', 'source', 'type',
    ]))
  })

  it('reuses the vendored Bash grammar across parsers and parses each case without errors', async () => {
    const spec = languageFor('.sh')
    if (spec === undefined) throw new Error('bash spec missing')
    const grammar = await loadGrammar(spec)
    expect(await loadGrammar(spec)).toBe(grammar)
    const first = await createParser(spec)
    const second = await createParser(spec)
    try {
      for (const source of [
        'foo() { echo hi; }\n',
        'case "$1" in a) run a ;; b) run b ;; esac\n',
        'declare -a xs=(one two)\ncat <<EOF\nhello\nEOF\n',
        'source ./lib.sh\nbuild\n',
      ]) {
        const tree = first.parse(source)
        if (tree === null) throw new Error('parse failed')
        expect(tree.rootNode.hasError).toBe(false)
        tree.delete()
      }
      const again = second.parse('case "$1" in a) run a ;; esac\n')
      if (again === null) throw new Error('parse failed')
      expect(again.rootNode.hasError).toBe(false)
      again.delete()
    } finally {
      first.delete()
      second.delete()
    }
  })

  it('exposes the Bash grammar fields that extraction reads', async () => {
    const spec = languageFor('.sh')
    if (spec === undefined) throw new Error('bash spec missing')
    const grammar = await loadGrammar(spec)
    expect(grammar.fields).toEqual(expect.arrayContaining(['argument', 'body', 'condition', 'name', 'value']))
  })

  it('refuses a standalone grammar entry without a vendored asset path', async () => {
    const spec = languageFor('.py')
    if (spec === undefined) throw new Error('python spec missing')
    const bare = { ...spec, language: 'missing-vendor' }
    delete bare.vendoredWasmPath
    await expect(loadGrammar(bare)).rejects.toThrow('missing-vendor names tree-sitter-python.wasm but has no vendoredWasmPath')
  })

  it('refuses to load a standalone grammar for the Vue SFC container', async () => {
    const spec = languageFor('.vue')
    if (spec === undefined) throw new Error('vue spec missing')
    await expect(loadGrammar(spec)).rejects.toThrow('has no standalone grammar; embedded scripts must be parsed by their own language grammar')
  })

  it('reuses the vendored ReScript grammar across parsers and parses each shape without errors', async () => {
    const spec = languageFor('.res')
    if (spec === undefined) throw new Error('rescript spec missing')
    const grammar = await loadGrammar(spec)
    expect(await loadGrammar(spec)).toBe(grammar)
    const first = await createParser(spec)
    const second = await createParser(spec)
    try {
      for (const source of [
        'let add = (a, b) => a + b\n',
        'type person = {name: string, age: int}\n',
        'module Foo = {\n  let greet = (name) => "Hi " ++ name\n}\n',
        'open Belt.Array\ninclude Helper\nlet run = Helper.greet("A")\n',
        'exception NotFound(string)\nexternal log: string => unit = "console.log"\n',
      ]) {
        const tree = first.parse(source)
        if (tree === null) throw new Error('parse failed')
        expect(tree.rootNode.hasError).toBe(false)
        tree.delete()
      }
      const again = second.parse('module M = {\n  let answer = 42\n}\n')
      if (again === null) throw new Error('parse failed')
      expect(again.rootNode.hasError).toBe(false)
      again.delete()
    } finally {
      first.delete()
      second.delete()
    }
  })

  it('exposes the ReScript grammar fields that extraction reads', async () => {
    const spec = languageFor('.res')
    if (spec === undefined) throw new Error('rescript spec missing')
    const grammar = await loadGrammar(spec)
    expect(grammar.fields).toEqual(expect.arrayContaining([
      'arguments', 'body', 'definition', 'function', 'module', 'name', 'parameters', 'pattern',
      'property', 'record', 'type', 'value',
    ]))
  })

  it('parses a top-level ReScript let with and without a trailing newline', async () => {
    const spec = languageFor('.res')
    if (spec === undefined) throw new Error('rescript spec missing')
    const parser = await createParser(spec)
    try {
      for (const source of ['let x = 1', 'let x = 1\n']) {
        const tree = parser.parse(source)
        if (tree === null) throw new Error('parse failed')
        expect(tree.rootNode.hasError).toBe(false)
        tree.delete()
      }
    } finally {
      parser.delete()
    }
  })

})

describe('grammar load recovery', () => {
  it('retries a rejected runtime boot without pinning the failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const state = { initAttempts: 0, bootFailed: true, loadedPath: '' }
    vi.resetModules()
    vi.doMock('web-tree-sitter', () => ({
      Parser: class {
        static async init() {
          state.initAttempts++
          if (state.bootFailed) throw new Error('runtime boot failed')
        }
        setLanguage() {}
      },
      Language: { load: async (path: string) => { state.loadedPath = path; return { path } } },
    }))
    try {
      const fresh = await import('../src/grammar.ts')
      const py = languageFor('.py')
      if (py === undefined) throw new Error('python spec missing')
      const spec = { ...py, language: 'boot-retry-test' }
      await expect(fresh.loadGrammar(spec)).rejects.toThrow('runtime boot failed')
      expect(state.initAttempts).toBe(1)
      await expect(fresh.loadGrammar(spec)).rejects.toThrow('runtime boot failed')
      expect(state.initAttempts).toBe(2)
      expect(warn).toHaveBeenCalledTimes(2)

      state.bootFailed = false
      const grammar = await fresh.loadGrammar(spec)
      expect(state.initAttempts).toBe(3)
      expect(state.loadedPath).toContain('tree-sitter-python.wasm')
      expect(await fresh.loadGrammar(spec)).toBe(grammar)
      expect(state.initAttempts).toBe(3)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      vi.doUnmock('web-tree-sitter')
      vi.resetModules()
      warn.mockRestore()
    }
  })

  it('shares one warned load attempt, then retries after a rejected grammar decode', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const state = { loadAttempts: 0, decodeFailed: true }
    vi.resetModules()
    vi.doMock('web-tree-sitter', () => ({
      Parser: class {
        static async init() {}
        setLanguage() {}
      },
      Language: {
        async load(path: string) {
          state.loadAttempts++
          if (state.decodeFailed) throw new Error('grammar decode failed')
          return { path }
        },
      },
    }))
    try {
      const fresh = await import('../src/grammar.ts')
      const py = languageFor('.py')
      if (py === undefined) throw new Error('python spec missing')
      const spec = { ...py, language: 'decode-retry-test' }
      const results = await Promise.allSettled([fresh.loadGrammar(spec), fresh.loadGrammar(spec)])
      for (const result of results) {
        expect(result.status).toBe('rejected')
        if (result.status === 'rejected') expect(String(result.reason)).toContain('grammar decode failed')
      }
      expect(state.loadAttempts).toBe(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('failed to load grammar for decode-retry-test')
      expect(warn.mock.calls[0]?.[0]).toContain('grammar decode failed')

      state.decodeFailed = false
      const [first, second] = await Promise.all([fresh.loadGrammar(spec), fresh.loadGrammar(spec)])
      expect(second).toBe(first)
      expect(state.loadAttempts).toBe(2)
      expect(await fresh.loadGrammar(spec)).toBe(first)
      expect(state.loadAttempts).toBe(2)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      vi.doUnmock('web-tree-sitter')
      vi.resetModules()
      warn.mockRestore()
    }
  })

  it('warns with a non-Error boot rejection and still retries the runtime', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const state = { initAttempts: 0, bootFailed: true, loadedPath: '' }
    vi.resetModules()
    vi.doMock('web-tree-sitter', () => ({
      Parser: class {
        static async init() {
          state.initAttempts++
          if (state.bootFailed) throw 'runtime boot offline'
        }
        setLanguage() {}
      },
      Language: { load: async (path: string) => { state.loadedPath = path; return { path } } },
    }))
    try {
      const fresh = await import('../src/grammar.ts')
      const py = languageFor('.py')
      if (py === undefined) throw new Error('python spec missing')
      const spec = { ...py, language: 'boot-string-failure-test' }
      await expect(fresh.loadGrammar(spec)).rejects.toBe('runtime boot offline')
      expect(state.initAttempts).toBe(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('runtime boot offline')
      expect(warn.mock.calls[0]?.[0]).not.toContain('undefined')

      state.bootFailed = false
      const grammar = await fresh.loadGrammar(spec)
      expect(state.initAttempts).toBe(2)
      expect(state.loadedPath).toContain('tree-sitter-python.wasm')
      expect(await fresh.loadGrammar(spec)).toBe(grammar)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      vi.doUnmock('web-tree-sitter')
      vi.resetModules()
      warn.mockRestore()
    }
  })

  it('does not let an overlapping boot attempt clear or delete the newer attempt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const state = { initAttempts: 0, bootFailed: true, loadedPath: '' }
    let fresh: typeof import('../src/grammar.ts')
    let spec: ReturnType<typeof languageFor> & {}
    let inner: Promise<unknown> | undefined
    vi.resetModules()
    vi.doMock('web-tree-sitter', () => ({
      Parser: class {
        static init() {
          state.initAttempts++
          if (state.initAttempts === 1) {
            inner = fresh.loadGrammar(spec)
            return Promise.reject(new Error('overlapping runtime boot failed'))
          }
          if (state.bootFailed) return Promise.reject(new Error('overlapping runtime boot failed'))
          return Promise.resolve()
        }
        setLanguage() {}
      },
      Language: { load: async (path: string) => { state.loadedPath = path; return { path } } },
    }))
    try {
      fresh = await import('../src/grammar.ts')
      const py = languageFor('.py')
      if (py === undefined) throw new Error('python spec missing')
      spec = { ...py, language: 'overlapping-boot-test' }
      const outer = fresh.loadGrammar(spec)
      expect(inner).toBeDefined()
      const results = await Promise.allSettled([outer, inner])
      for (const result of results) {
        expect(result.status).toBe('rejected')
        if (result.status === 'rejected') expect(String(result.reason)).toContain('overlapping runtime boot failed')
      }
      expect(state.initAttempts).toBe(2)
      expect(warn).toHaveBeenCalledTimes(2)

      state.bootFailed = false
      const grammar = await fresh.loadGrammar(spec)
      expect(state.initAttempts).toBe(3)
      expect(state.loadedPath).toContain('tree-sitter-python.wasm')
      expect(await fresh.loadGrammar(spec)).toBe(grammar)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      vi.doUnmock('web-tree-sitter')
      vi.resetModules()
      warn.mockRestore()
    }
  })
})
