import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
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
