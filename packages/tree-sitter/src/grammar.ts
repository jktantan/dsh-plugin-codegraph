/**
 * Lazy, process-cached grammar loading. `Parser.init()` boots one Emscripten runtime shared by every
 * grammar; each `Language` loads the vendored binary named by `vendoredWasmPath` only the first
 * time a matching file is seen. Every shipped grammar is vendored: the package carries only the
 * wasm files it supports instead of depending on an aggregate grammar package at runtime.
 *
 * Loading is lazy and per-language for a concrete reason: the reference implementation this package
 * targets loads its full grammar set eagerly and must run its bundled Node with `--liftoff-only` to
 * survive V8 running out of WASM code space. This harness cannot pass that flag to the Node process
 * that runs it, so it must never load a grammar the workspace does not use.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/grammar
 */

import { fileURLToPath } from 'node:url'
import { Language, Parser } from 'web-tree-sitter'
import type { LanguageSpec } from './languages.ts'

let initialized: Promise<void> | undefined

/** Boot the shared Emscripten runtime exactly once per process. */
function ensureInitialized(): Promise<void> {
  initialized ??= Parser.init()
  return initialized
}

const loaded = new Map<string, Promise<Language>>()

/**
 * The parsed grammar for one language, loading and caching it on first use.
 * @param spec - the language's extraction table entry, naming its wasm file.
 * @returns the loaded grammar, shared by every caller for the process lifetime.
 */
export async function loadGrammar(spec: LanguageSpec): Promise<Language> {
  let pending = loaded.get(spec.language)
  if (pending === undefined) {
    const wasmFile = spec.wasmFile
    if (wasmFile === undefined) {
      throw new Error(`structgraph-tree-sitter: ${spec.language} has no standalone grammar; embedded scripts must be parsed by their own language grammar`)
    }
    pending = (async () => {
      await ensureInitialized()
      if (spec.vendoredWasmPath === undefined) {
        throw new Error(`structgraph-tree-sitter: ${spec.language} names ${wasmFile} but has no vendoredWasmPath`)
      }
      const wasmPath = fileURLToPath(new URL(`../${spec.vendoredWasmPath}`, import.meta.url))
      return Language.load(wasmPath)
    })()
    loaded.set(spec.language, pending)
  }
  return pending
}

/**
 * A parser configured for one language, built fresh per call because `Parser` carries mutable parse
 * state a concurrent caller must not share.
 * @param spec - the language's extraction table entry.
 * @returns a parser ready to parse source in this language.
 */
export async function createParser(spec: LanguageSpec): Promise<Parser> {
  const language = await loadGrammar(spec)
  const parser = new Parser()
  parser.setLanguage(language)
  return parser
}
