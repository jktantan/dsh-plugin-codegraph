import { describe, expect, it } from 'vitest'
import { LANGUAGE_TABLE, languageByName, languageFor } from '../src/languages.ts'

describe('languageFor', () => {
  it('resolves every extension in the table to its language', () => {
    for (const spec of LANGUAGE_TABLE) {
      for (const extension of spec.extensions) {
        expect(languageFor(extension)?.language).toBe(spec.language)
      }
    }
  })

  it('returns undefined for an extension no grammar owns', () => {
    expect(languageFor('.hs')).toBeUndefined()
  })

  it('routes .tsx to the tsx grammar and .ts to the typescript grammar', () => {
    expect(languageFor('.tsx')?.wasmFile).toBe('tree-sitter-tsx.wasm')
    expect(languageFor('.ts')?.wasmFile).toBe('tree-sitter-typescript.wasm')
  })

  it('loads all four ECMAScript grammars from the versions the Rust addon compiles', () => {
    expect(languageFor('.ts')).toMatchObject({
      language: 'typescript',
      vendoredWasmPath: 'grammars/tree-sitter-typescript.wasm',
    })
    expect(languageFor('.tsx')).toMatchObject({
      language: 'tsx',
      vendoredWasmPath: 'grammars/tree-sitter-tsx.wasm',
    })
    for (const extension of ['.js', '.mjs', '.cjs', '.jsx']) {
      expect(languageFor(extension)).toMatchObject({
        wasmFile: 'tree-sitter-javascript.wasm',
        vendoredWasmPath: 'grammars/tree-sitter-javascript.wasm',
      })
    }
  })

  it('routes .lua to the Lua entry and its vendored grammar asset', () => {
    expect(languageFor('.lua')).toMatchObject({
      language: 'lua',
      wasmFile: 'tree-sitter-lua.wasm',
      vendoredWasmPath: 'grammars/tree-sitter-lua.wasm',
    })
  })

  it('routes .sol to the bundled Solidity grammar', () => {
    const spec = languageFor('.sol')
    expect(spec).toMatchObject({ language: 'solidity', wasmFile: 'tree-sitter-solidity.wasm' })
    expect(spec?.vendoredWasmPath).toBeUndefined()
  })

  it('routes .sh and .bash to the Bash entry and its vendored grammar asset', () => {
    for (const extension of ['.sh', '.bash']) {
      expect(languageFor(extension)).toMatchObject({
        language: 'bash',
        wasmFile: 'tree-sitter-bash.wasm',
        vendoredWasmPath: 'grammars/tree-sitter-bash.wasm',
      })
    }
  })

  it('routes .vue to the SFC container that reuses script grammars instead of a wasm of its own', () => {
    const spec = languageFor('.vue')
    expect(spec).toMatchObject({
      language: 'vue',
      scriptLanguages: {
        '': 'javascript',
        javascript: 'javascript',
        js: 'javascript',
        typescript: 'typescript',
        ts: 'typescript',
        jsx: 'jsx',
        tsx: 'tsx',
      },
    })
    expect(spec?.wasmFile).toBeUndefined()
    expect(spec?.vendoredWasmPath).toBeUndefined()
  })

  it('looks a language entry up by its seam label', () => {
    expect(languageByName('typescript')).toBe(languageFor('.ts'))
    expect(languageByName('ghost')).toBeUndefined()
  })

  it('routes .res and .resi to the bundled ReScript grammar', () => {
    for (const extension of ['.res', '.resi']) {
      const spec = languageFor(extension)
      expect(spec).toMatchObject({ language: 'rescript', wasmFile: 'tree-sitter-rescript.wasm' })
      expect(spec?.vendoredWasmPath).toBeUndefined()
    }
  })
})
