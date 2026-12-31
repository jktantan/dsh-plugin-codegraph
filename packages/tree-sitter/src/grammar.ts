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
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/grammar
 */

import { fileURLToPath } from 'node:url'
import { Language, Parser } from 'web-tree-sitter'
import type { LanguageSpec } from './languages.ts'

let initialized: Promise<void> | undefined

/**
 * Boot the shared Emscripten runtime once per process. A failed boot is not cached: clearing the
 * entry lets a later attempt retry instead of pinning every grammar to one transient failure.
 */
function ensureInitialized(): Promise<void> {
  if (initialized === undefined) {
    const pending = Parser.init()
    initialized = pending
    void pending.catch(() => {
      if (initialized === pending) initialized = undefined
    })
  }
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
      throw new Error(`codegraph-tree-sitter: ${spec.language} has no standalone grammar; embedded scripts must be parsed by their own language grammar`)
    }
    const attempt = (async () => {
      await ensureInitialized()
      if (spec.vendoredWasmPath === undefined) {
        throw new Error(`codegraph-tree-sitter: ${spec.language} names ${wasmFile} but has no vendoredWasmPath`)
      }
      const wasmPath = fileURLToPath(new URL(`../${spec.vendoredWasmPath}`, import.meta.url))
      return Language.load(wasmPath)
    })()
    loaded.set(spec.language, attempt)
    // A rejected load is evicted so a later call can retry, and reported exactly once for the whole
    // attempt regardless of how many callers awaited it. The original rejection still reaches callers.
    void attempt.catch((cause: unknown) => {
      if (loaded.get(spec.language) === attempt) loaded.delete(spec.language)
      const detail = cause instanceof Error ? cause.message : String(cause)
      console.warn(`[codegraph] failed to load grammar for ${spec.language}: ${detail}`)
    })
    pending = attempt
  }
  return pending
}

/**
 * A parser configured for one language. `Parser` carries mutable parse state, so callers that
 * reuse one across files must never use it concurrently; callers that need concurrency build a
 * separate parser per worker.
 * @param spec - the language's extraction table entry.
 * @returns a parser ready to parse source in this language.
 */
export async function createParser(spec: LanguageSpec): Promise<Parser> {
  const language = await loadGrammar(spec)
  const parser = new Parser()
  parser.setLanguage(language)
  return parser
}
