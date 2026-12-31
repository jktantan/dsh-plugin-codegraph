/**
 * Workspace directory walk: find every file this package can extract from, parse it, and hand back
 * one {@link ExtractedFile} per file that was actually indexed.
 *
 * The walk is deliberately simple: `exclude` entries name directory segments to never descend into
 * (not wildcard globs — the default set needs none), and every bound (`maxFileBytes`, `maxFiles`) is
 * a config field the deployment can retune rather than a constant, per the same-name entries this
 * package's `Config` exposes.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/walk
 */

import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { performance } from 'node:perf_hooks'
import { readParseCache } from './cache.ts'
import type { CachedFile, ParseCacheFileSystem } from './cache.ts'
import type { Parser } from 'web-tree-sitter'
import { createParser } from './grammar.ts'
import { extractFile } from './extract.ts'
import type { FileExtraction } from './extract.ts'
import { extractVueFile, extractVueTemplate, mergeVueScriptExtractions, scanVueScriptBlocks } from './vue.ts'
import type { VueScriptScan } from './vue.ts'
import { loadGitignore, matchesGitignore } from './gitignore.ts'
import type { GitignoreRule } from './gitignore.ts'
import { languageFor } from './languages.ts'
import type { LanguageSpec } from './languages.ts'
import { isMinifiedName, looksMinified, measureText } from './minified.ts'
import type { ExtractedFile } from './resolve.ts'
import type { MyBatisSource } from './mybatis.ts'
import type { CodegraphFileIssue, IndexEngineUsage } from '@jktantan/dsh-plugin-codegraph-service'
import { extractWithRust, loadRustEngine, RUST_LANGUAGES } from './rust-engine.ts'
import type { RustExtractInput, RustExtractionDiagnostics } from './rust-engine.ts'

/**
 * Whether one directory entry is excluded from both the index and (for `watcher.ts`) the watch tree —
 * the single definition both consult, so "what the index covers" and "what gets watched" can never
 * drift apart.
 * @param name - the entry's own name (not a path), matched against `excluded` verbatim.
 * @param relativePath - the entry's project-relative path, matched against the `.gitignore` rules.
 * @param isDirectory - whether the entry is a directory, for `.gitignore`'s directory-only rules.
 * @param excluded - directory/file segment names never descended into.
 * @param gitignoreRules - the project's parsed `.gitignore`, or empty when not respected.
 */
export function isExcluded(
  name: string,
  relativePath: string,
  isDirectory: boolean,
  excluded: ReadonlySet<string>,
  gitignoreRules: readonly GitignoreRule[],
): boolean {
  return excluded.has(name) || matchesGitignore(gitignoreRules, relativePath, isDirectory)
}

/**
 * Which extractor parses a candidate file.
 *
 * `'js'` is this package's own `extractFile` for everything — the pre-engine behaviour, kept as an
 * exact escape hatch. `'rust'` prefers the native addon. `'auto'` is `'rust'` when the artifact loads
 * and `'js'` otherwise, which is what a deployment wants: the faster path when it exists, never a
 * failure when it does not. In both non-`'js'` modes a language the addon does not handle — and any
 * single file it declines — is still parsed by `extractFile`. Vue SFCs are native-capable through
 * their script blocks: the scanner and coordinate remapping stay in JS, and every block is sent as
 * its own ECMAScript input. One declined block falls the whole SFC back to `extractVueFile`.
 */
export type EngineMode = 'auto' | 'js' | 'rust'

/** The walk's tunable bounds, mirroring this package's `Config`. */
export interface WalkConfig {
  /** Directory segment names never descended into. */
  readonly exclude: readonly string[]
  /** Files larger than this are skipped and counted, never parsed. */
  readonly maxFileBytes: number
  /** The walk stops discovering new files once this many have been found. */
  readonly maxFiles: number
  /** Files parsed concurrently. */
  readonly concurrency: number
  /** Restrict extraction to these seam language labels when set; every loaded grammar otherwise. */
  readonly languages?: readonly string[]
  /**
   * Which extractor parses a candidate — see {@link EngineMode}. Absent means `'auto'`. The choice
   * never changes the files that are indexed or the answer's shape: both extractors produce the same
   * {@link FileExtraction}, which `rust-parity.spec.ts` pins, so this only trades speed against
   * leaving the process's own parser out of the run.
   */
  readonly engine?: EngineMode
  /**
   * Leave generated (bundled or minified) artifacts out of the index instead of parsing them. See
   * `./minified.ts` for the two signals; a workspace that commits its build output is the case this
   * exists for, since such output is neither gitignored nor declared in `exclude`.
   */
  readonly skipMinified: boolean
  /**
   * Also exclude whatever the project root's `.gitignore` names, unioned with `exclude`. A project
   * that compiles to a gitignored directory (`lib`, `dist`, ...) would otherwise hand the same symbol
   * to the resolver twice — once from source, once from the build output — and "the one unique
   * workspace-wide name wins" call resolution would pick between them arbitrarily.
   */
  readonly respectGitignore: boolean
  /**
   * Reuse the extraction a previous run cached for every file whose content is unchanged, instead of
 * reading and parsing it again. The cache lives under the selected layout's `cache/` directory (`.codegraph/cache` by default, `.codegraph/cache` in legacy workspaces), is read
   * through the host's filesystem seam (the `fs` argument to {@link walkAndExtract}), and is written
   * by the indexer after a run succeeds; a missing or unusable cache simply means every file is
   * parsed.
   */
  readonly reuseParsedCache: boolean
  /**
   * How a cached file is confirmed unchanged before its extraction is reused. `'stat'` compares the
   * modification time and size the cache recorded — no read at all, and enough for a watcher rebuild,
   * whose changes always move mtime. `'hash'` reads the file and compares a SHA-256, which also
   * catches a rewrite that preserved both mtime and size (a checkout restoring an old file) at the
   * cost of the read it would otherwise save.
   */
  readonly cacheVerify: 'stat' | 'hash'
}

/** Wall-clock milliseconds for discovery, cache/preparation, and extraction; diagnostic only. */
export interface WalkTimings {
  readonly discoverMs: number
  readonly prepareMs: number
  readonly extractMs: number
}

/** What the walk produced. */
export interface WalkResult {
  readonly files: ExtractedFile[]
  /** Candidates skipped for a reason other than being generated output: over `maxFileBytes`, or cut
   * off by `maxFiles`. */
  readonly filesSkipped: number
  /** Candidates skipped because they are generated output — see {@link WalkConfig.skipMinified}. */
  readonly filesMinified: number
  /**
   * Files whose extraction came from the parse cache instead of a fresh parse. These are still
   * present in {@link files} and still indexed — the count says how much work the cache saved, not
   * how much of the workspace was left out.
   */
  readonly filesReused: number
  /**
   * True only when this walk took every file from the parse cache with its recorded mtime and size
   * still current, and the cache held no entry the walk did not use. A rewrite would then produce
   * the document that is already on disk, so the caller may skip it.
   */
  readonly parseCacheUnchanged: boolean
  /**
   * Which extractor(s) served the files freshly extracted in this walk. Cache-reused files are in
   * {@link files} but were not extracted by either engine during this run, so they count as neither
   * native nor fallback.
   */
  readonly engine: IndexEngineUsage
  /**
   * Paths this run excluded, skipped, or indexed with parse errors, each carrying the reason. Issues
   * are ordered by path and reason so status/files answers are deterministic.
   */
  readonly issues: CodegraphFileIssue[]
  /** Raw Java, MyBatis XML and SQL sources fed to the data-layer extractor. */
  readonly auxiliarySources: MyBatisSource[]
  /** Real elapsed timings for this walk's phases, rounded to 0.001 ms for a bounded status record. */
  readonly timings: WalkTimings
}

/** Shared candidate budget across the roots of one workspace build. */
export interface WalkBudget {
  readonly limit: number
  used: number
  overflow: number
}

/** Optional multi-root hooks. Omitting them keeps the single-root walk unchanged. */
export interface WalkOptions {
  /** Skip a root-relative path (a directory owned by a more specific listed root, or a file inside it). */
  readonly skipPath?: (relativePath: string, isDirectory: boolean) => boolean
  /** Count candidates against a shared limit instead of this root's own maxFiles. */
  readonly budget?: WalkBudget
  /** Preload the cache for this root; when absent the walk reads its own v4 cache. */
  readonly cache?: ReadonlyMap<string, CachedFile>
}

/** One candidate file the directory scan found, not yet parsed. */
interface Candidate {
  readonly path: string
  readonly absolute: string
  readonly language: string
}

/**
 * Recursively list every candidate file under `projectRoot`, honoring `exclude` and `maxFiles`, and
 * collect the auxiliary Java/MyBatis/SQL sources in the same pass. Reaching `maxFiles` (this root's
 * own cap or the shared budget) aborts the whole traversal immediately and reports one `max_files`
 * issue for the path that crossed the limit, so the caller fails loudly instead of indexing a prefix.
 * @param projectRoot - absolute path of the root to scan.
 * @param config - the walk's bounds.
 * @param signal - aborts the scan.
 * @returns candidates, overflow count, per-file issues, and raw auxiliary sources sorted by path.
 */
async function discover(
  projectRoot: string,
  config: WalkConfig,
  signal?: AbortSignal,
  options?: WalkOptions,
): Promise<{ candidates: Candidate[]; overflow: number; issues: CodegraphFileIssue[]; auxiliarySources: MyBatisSource[] }> {
  const excluded = new Set(config.exclude)
  const gitignoreRules = config.respectGitignore ? await loadGitignore(projectRoot) : []
  const candidates: Candidate[] = []
  const auxiliarySources: MyBatisSource[] = []
  let overflow = 0
  let limitReported = false
  const issues: CodegraphFileIssue[] = []

  async function collectAuxiliary(relativePath: string, absolutePath: string): Promise<void> {
    const ext = posix.extname(relativePath).toLowerCase()
    if (ext !== '.java' && ext !== '.xml' && ext !== '.sql') return
    const language = ext === '.java' ? 'java' : ext === '.xml' ? 'xml' : 'sql'
    // SQL and MyBatis XML mappers are data-layer inputs, not grammar-selected code files: XML is
    // not part of LANGUAGE_TABLE, so gating it on config.languages would drop every mapper under
    // the default configuration. Java entities remain governed by the language selection.
    if (language === 'java' && config.languages !== undefined && !config.languages.includes(language)) return
    if (config.skipMinified && isMinifiedName(relativePath)) return
    try {
      const stats = await stat(absolutePath)
      if (stats.size > config.maxFileBytes) return
      const text = await readFile(absolutePath, 'utf8')
      if (language === 'xml' && !/<mapper\b/.test(text)) return
      if (config.skipMinified && looksMinified(relativePath, measureText(text))) return
      auxiliarySources.push({ path: relativePath, language, text })
    } catch { /* unreadable auxiliary file is simply absent */ }
  }

  async function scan(relativeDir: string): Promise<void> {
    signal?.throwIfAborted()
    const entries = await readdir(posix.join(projectRoot, relativeDir), { withFileTypes: true })
    for (const entry of entries) {
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (options?.skipPath?.(relativePath, entry.isDirectory()) === true) continue
      if (isExcluded(entry.name, relativePath, entry.isDirectory(), excluded, gitignoreRules)) {
        issues.push({
          path: entry.isDirectory() ? `${relativePath}/` : relativePath,
          reason: 'excluded',
          detail: excluded.has(entry.name) ? 'matched the exclude list' : 'matched .gitignore',
          indexed: false,
        })
        continue
      }
      if (entry.isDirectory()) {
        await scan(relativePath)
        if (limitReported) return
        continue
      }
      if (!entry.isFile()) continue
      const extension = posix.extname(entry.name)
      const spec = languageFor(extension)
      if (spec !== undefined && config.languages !== undefined && !config.languages.includes(spec.language)) {
        issues.push({
          path: relativePath,
          reason: 'unsupported_language',
          detail: `language '${spec.language}' is not enabled`,
          indexed: false,
        })
        // A disabled Java candidate is still not auxiliary input (collectAuxiliary gates it too), but
        // non-code auxiliary files such as XML mappers must still be collected below.
      } else if (spec !== undefined) {
        const atLimit = options?.budget !== undefined
          ? options.budget.used >= options.budget.limit
          : candidates.length >= config.maxFiles
        if (atLimit) {
          limitReported = true
          issues.push({
            path: relativePath,
            reason: 'max_files',
            detail: `maxFiles limit (${options?.budget?.limit ?? config.maxFiles}) reached`,
            indexed: false,
          })
          if (options?.budget !== undefined) options.budget.overflow++
          else overflow++
          return
        }
        if (options?.budget !== undefined) options.budget.used++
        candidates.push({ path: relativePath, absolute: posix.join(projectRoot, relativePath), language: spec.language })
      }
      await collectAuxiliary(relativePath, posix.join(projectRoot, relativePath))
    }
  }

  await scan('')
  auxiliarySources.sort((a, b) => a.path.localeCompare(b.path))
  return { candidates, overflow, issues, auxiliarySources }
}

/**
 * One candidate that survived every per-file decision (size, minified shape, cache) and whose text is
 * therefore in memory, waiting for an extractor. Holding the text here is what lets the walk hand a
 * whole batch of files to the native engine in one call instead of parsing each one in turn. A Java
 * candidate's text is also shared with its auxiliary source record rather than retained twice.
 */
interface PendingFile {
  readonly path: string
  readonly language: string
  /** The `LANGUAGE_TABLE` entry the extraction rules come from. */
  readonly spec: LanguageSpec
  readonly text: string
  readonly size: number
  readonly modifiedAt: number
  readonly lineCount: number
}

/** What the walk decided to do with one candidate. */
type CandidateOutcome =
  // The only way a candidate arrives already extracted is the parse cache, which is why this variant
  // carries no "was it reused" flag: it always was, and everything else waits as `pending`.
  | { readonly outcome: 'cached'; readonly file: ExtractedFile; readonly metadataUnchanged: boolean }
  | { readonly outcome: 'minified'; readonly detail: string }
  | { readonly outcome: 'skipped'; readonly reason: 'too_large' | 'unreadable'; readonly detail: string }
  | { readonly outcome: 'pending'; readonly file: PendingFile }

/**
 * The walk's view of a file whose extraction came from the cache: the same record a fresh parse
 * would have produced, with the extraction the cache matched.
 *
 * The modification time and size come from the stat taken just now, not from the cache entry, because
 * the graph records them and `status` measures staleness as `file mtime > recorded mtime`. Under
 * stat verification the two are equal by construction; under hash verification a file whose content
 * matched but whose mtime was touched would otherwise be recorded with the old mtime and reported
 * stale on every later status call, even though the graph describes its exact content.
 * @param path - the candidate's project-relative path, which the cache entry does not store itself.
 * @param cached - the entry this file's content matched.
 * @param stats - the file's stat from this run.
 * @returns the file as the resolver and graph writer expect it.
 */
function reusedFile(path: string, cached: CachedFile, stats: { readonly mtimeMs: number; readonly size: number }): ExtractedFile {
  return {
    path,
    language: cached.language,
    size: stats.size,
    modifiedAt: stats.mtimeMs,
    contentHash: cached.contentHash,
    lineCount: cached.lineCount,
    extraction: cached.extraction,
    ...cached.parseError === true ? { parseError: true } : {},
  }
}

/** Whether a cache hit still carries the mtime and size this run measured. */
function metadataMatches(cached: CachedFile, stats: { readonly mtimeMs: number; readonly size: number }): boolean {
  return cached.modifiedAt === stats.mtimeMs && cached.size === stats.size
}

/**
 * Read one candidate's text and apply every decision that does not need an extractor, or reuse the
 * extraction a previous run cached for it.
 *
 * No parsing happens here on purpose: a fresh file is reported as {@link PendingFile} so that
 * `walkAndExtract` can batch all of them into the native engine at once. That split is why the cache
 * checks, the size bound, and the minified decision must stay in this function — they are the per-file
 * policy the batch above them knows nothing about.
 * @param candidate - the file to read.
 * @param config - the walk's bounds.
 * @param cache - the previous run's extractions, keyed by project-relative path.
 * @param signal - aborts the read.
 * @returns the record a previous run cached for this file, `'minified'` when it was skipped as
 *   generated output, `'skipped'` when it is over {@link WalkConfig.maxFileBytes}, or the pending file
 *   an extractor still has to handle.
 */
async function prepareCandidate(
  candidate: Candidate,
  config: WalkConfig,
  cache: ReadonlyMap<string, CachedFile>,
  signal?: AbortSignal,
): Promise<CandidateOutcome> {
  signal?.throwIfAborted()
  // Checked before the stat and read: a `.min.` name settles it with no I/O at all.
  if (config.skipMinified && isMinifiedName(candidate.path)) {
    return { outcome: 'minified', detail: 'generated output: minified file name' }
  }
  const stats = await stat(candidate.absolute)
  if (stats.size > config.maxFileBytes) {
    return { outcome: 'skipped', reason: 'too_large', detail: `size ${stats.size} exceeds maxFileBytes ${config.maxFileBytes}` }
  }
  const spec = languageFor(posix.extname(candidate.path))
  /* v8 ignore next 2 -- discover() only ever produces a candidate whose extension resolved to a spec. */
  if (spec === undefined) return { outcome: 'skipped', reason: 'unreadable', detail: 'no language specification' }

  // Verified before the parser is even created: this is the whole point of the cache — an unchanged
  // file costs one stat when stat verification is configured, and nothing beyond that.
  const cached = cache.get(candidate.path)
  let text: string | undefined
  signal?.throwIfAborted()
  if (cached !== undefined) {
    if (config.cacheVerify === 'stat') {
      if (cached.modifiedAt === stats.mtimeMs && cached.size === stats.size) {
        return { outcome: 'cached', file: reusedFile(candidate.path, cached, stats), metadataUnchanged: true }
      }
    } else {
      // Content is the only thing this mode trusts, so the read it needs to verify is also the read
      // the parse below would need — a miss here costs nothing extra.
      text = await readFile(candidate.absolute, 'utf8')
      if (createHash('sha256').update(text).digest('hex') === cached.contentHash) {
        return {
          outcome: 'cached',
          file: reusedFile(candidate.path, cached, stats),
          metadataUnchanged: metadataMatches(cached, stats),
        }
      }
    }
  }

  text ??= await readFile(candidate.absolute, 'utf8')
  signal?.throwIfAborted()
  const shape = measureText(text)
  if (config.skipMinified && looksMinified(candidate.path, shape)) {
    return { outcome: 'minified', detail: 'generated output: minified content' }
  }
  // Everything above is filesystem policy; everything below is extraction, and extraction is the one
  // step that can run on the native engine — so this is exactly where the candidate waits for one.
  return {
    outcome: 'pending',
    file: {
      path: candidate.path,
      language: spec.language,
      spec,
      text,
      size: stats.size,
      modifiedAt: stats.mtimeMs,
      lineCount: shape.lineCount,
    },
  }
}

/**
 * Parse one pending file with this package's own extractor.
 * @param file - the file, whose text is already in memory.
 * @param signal - aborts the parse.
 * @returns what the parser found.
 */
/**
 * Per-run JavaScript parser pool. A Parser has mutable parse state, so one instance is leased to a
 * single extraction at a time; idle instances are reused per language, and every instance the run
 * created is deleted when the run ends, including on abort or extraction failure.
 */
class JsParserPool {
  private readonly idle = new Map<string, Parser[]>()
  private readonly all = new Set<Parser>()
  private disposed = false

  async acquire(spec: LanguageSpec): Promise<Parser> {
    const available = this.idle.get(spec.language)?.pop()
    if (available !== undefined) return available
    const parser = await createParser(spec)
    if (this.disposed) {
      parser.delete()
      throw new Error('codegraph-tree-sitter: parser pool disposed')
    }
    this.all.add(parser)
    return parser
  }

  release(spec: LanguageSpec, parser: Parser): void {
    if (this.disposed) return
    let idle = this.idle.get(spec.language)
    if (idle === undefined) {
      idle = []
      this.idle.set(spec.language, idle)
    }
    idle.push(parser)
  }

  dispose(): void {
    // Safe to repeat without a guard: the first call deletes `all` and empties both collections.
    this.disposed = true
    for (const parser of this.all) parser.delete()
    this.all.clear()
    this.idle.clear()
  }
}

async function extractWithJs(
  file: PendingFile,
  signal: AbortSignal | undefined,
  parsers: JsParserPool,
): Promise<{ extraction: FileExtraction; parseError: boolean }> {
  // Vue SFCs have no grammar of their own: scan their script blocks and parse each embedded script
  // with its own language grammar, remapping every position to the original .vue coordinates.
  signal?.throwIfAborted()
  if (file.spec.scriptLanguages !== undefined) {
    const extraction = extractVueFile(file.text, file.spec.scriptLanguages)
    signal?.throwIfAborted()
    return extraction
  }
  const parser = await parsers.acquire(file.spec)
  // Declared outside the `try` so the `finally` can free it: a `const` inside the `try` is not
  // in scope there, and the tree is where a parse keeps its memory.
  let tree: ReturnType<typeof parser.parse> = null
  try {
    signal?.throwIfAborted()
    tree = parser.parse(file.text)
    signal?.throwIfAborted()
    /* v8 ignore next 2 -- createParser() always assigns a language before returning; parse() returns
     * null only when the parser has none. */
    if (tree === null) {
      return {
        extraction: { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] },
        parseError: false,
      }
    }
    // The optional access tolerates a parser stub whose tree has no root node; a real tree always does.
    return { extraction: extractFile(tree, file.spec), parseError: tree.rootNode?.hasError === true }
  } finally {
    // The memory a parse holds lives in the tree, not the parser: a 362 KB source keeps tens of
    // megabytes of AST. Delete the tree per file, then return the parser to the pool; the pool's
    // dispose() deletes every parser the run created, even when extraction throws.
    /* v8 ignore next -- the same impossible null as the check above: parse() returns null only
     * when the parser has no language, which createParser() never returns. */
    tree?.delete()
    parsers.release(file.spec, parser)
  }
}

/**
 * The file record an extraction belongs to: the metadata `prepareCandidate` measured, plus a content
 * hash of the text it read.
 * @param file - the pending file this extraction came from.
 * @param extraction - what an extractor found in it.
 * @returns the file as the resolver, the parse cache, and the graph writer all expect it.
 */
function extractedFile(file: PendingFile, extraction: FileExtraction, parseError = false): ExtractedFile {
  return {
    path: file.path,
    language: file.language,
    size: file.size,
    modifiedAt: file.modifiedAt,
    contentHash: createHash('sha256').update(file.text).digest('hex'),
    lineCount: file.lineCount,
    extraction,
    ...parseError ? { parseError: true } : {},
  }
}

/** One Vue SFC's native plan: its scan plus the synthetic input paths sent for each script block. */
interface VueRustPlan {
  readonly scan: VueScriptScan
  readonly blocks: readonly { readonly index: number; readonly key: string }[]
}

/** The native inputs for one pending batch, plus how to reassemble each Vue file's blocks. */
interface PreparedRustInputs {
  readonly inputs: readonly RustExtractInput[]
  readonly vuePlans: ReadonlyMap<string, VueRustPlan>
}

/**
 * Turn pending files into native inputs. Ordinary files are forwarded unchanged; a Vue SFC is
 * scanned in JS and each supported script block is sent as its own virtual ECMAScript input, so the
 * addon's existing four grammars accelerate Vue without any Vue-specific Rust code. A NUL separator
 * cannot occur in a real workspace path, so virtual block keys never collide with a file path.
 * @param pending - the files waiting for extraction.
 * @returns the inputs to offer the addon and the plans needed to merge Vue answers back.
 */
function prepareRustInputs(pending: readonly PendingFile[]): PreparedRustInputs {
  const inputs: RustExtractInput[] = []
  const vuePlans = new Map<string, VueRustPlan>()
  for (const file of pending) {
    if (file.spec.scriptLanguages === undefined) {
      inputs.push(toRustInput(file))
      continue
    }
    const scan = scanVueScriptBlocks(file.text)
    const blocks: { readonly index: number; readonly key: string }[] = []
    for (const [index, block] of scan.blocks.entries()) {
      const language = file.spec.scriptLanguages[block.lang]
      if (language === undefined) continue
      const key = `${file.path}\u0000vue:${index}`
      blocks.push({ index, key })
      inputs.push({ path: key, language, text: block.content })
    }
    vuePlans.set(file.path, { scan, blocks })
  }
  return { inputs, vuePlans }
}

/**
 * Extract every pending file, native engine first and `extractFile` for whatever it did not answer
 * for, returning the results in the order they were given.
 *
 * The native call is one batch per {@link RUST_BATCH_SIZE} files (see `rust-engine.ts`); a file it
 * did not answer for is parsed here instead. That fallback is per path, not per batch: one broken file
 * costs one `extractFile` call, not the whole workspace's fast path.
 * @param pending - the files waiting for an extractor, in discovery order.
 * @param config - the walk's bounds, for the engine choice and the concurrency of the JS fallback.
 * @param signal - aborts the extraction.
 * @returns one record per pending file, in the same order.
 */
async function extractPending(
  pending: readonly PendingFile[],
  config: WalkConfig,
  signal?: AbortSignal,
): Promise<{ readonly files: ExtractedFile[]; readonly engine: IndexEngineUsage }> {
  const parsers = new JsParserPool()
  try {
    return await extractPendingWithPool(pending, config, signal, parsers)
  } finally {
    parsers.dispose()
  }
}

async function extractPendingWithPool(
  pending: readonly PendingFile[],
  config: WalkConfig,
  signal: AbortSignal | undefined,
  parsers: JsParserPool,
): Promise<{ readonly files: ExtractedFile[]; readonly engine: IndexEngineUsage }> {
  const requested = config.engine ?? 'auto'
  const fallback = {
    disabled: 0,
    unavailable: 0,
    callFailed: 0,
    invalidResponse: 0,
    declined: 0,
    unsupportedLanguage: 0,
  }
  if (pending.length === 0) {
    return { files: [], engine: { requested, actual: 'none', nativeFiles: 0, fallback } }
  }
  // `'js'` never even loads the addon: the mode exists to run exactly the pre-engine code path.
  const engine = config.engine === 'js' ? undefined : loadRustEngine()
  signal?.throwIfAborted()
  if (config.engine === 'js') {
    fallback.disabled = pending.length
    const entries = pending.map((file, index) => ({ index, file }))
    const files = await extractWithJsFallback(entries, config, signal, parsers)
    return { files, engine: { requested, actual: 'js', nativeFiles: 0, fallback } }
  }
  // Every pending file is offered to the engine, including the languages it does not handle: it drops
  // those itself (`RUST_LANGUAGES`), so the walk never keeps a second copy of that list in sync. Vue
  // SFCs are expanded into their script blocks first; a block whose language the addon cannot handle
  // stays unanswered and makes the whole SFC fall back to JS, which keeps error recovery in one place.
  const diagnostics: RustExtractionDiagnostics = {}
  let rusted = new Map<string, FileExtraction>()
  let vuePlans: ReadonlyMap<string, VueRustPlan> = new Map()
  if (engine !== undefined) {
    const prepared = prepareRustInputs(pending)
    vuePlans = prepared.vuePlans
    signal?.throwIfAborted()
    rusted = await extractWithRust(prepared.inputs, engine, diagnostics, signal) ?? new Map<string, FileExtraction>()
    signal?.throwIfAborted()
  }
  const extracted = new Array<ExtractedFile>(pending.length)
  const fallbackEntries: { readonly index: number; readonly file: PendingFile }[] = []
  let nativeFiles = 0
  for (const [index, file] of pending.entries()) {
    signal?.throwIfAborted()
    let extraction = rusted.get(file.path)
    const plan = vuePlans.get(file.path)
    if (extraction === undefined && plan !== undefined) {
      const parts = new Map<number, FileExtraction>()
      let complete = true
      for (const block of plan.blocks) {
        const part = rusted.get(block.key)
        if (part === undefined) {
          complete = false
          break
        }
        parts.set(block.index, part)
      }
      if (complete) {
        extraction = mergeVueScriptExtractions(plan.scan, parts)
        extractVueTemplate(file.text, extraction)
      }
    }
    // A hit is the addon's extraction; a miss is this one path falling back, for any of the reasons
    // `rust-engine.ts` documents — never a reason to distrust the batch. Each miss is attributed to
    // exactly one cause so the status sidecar can tell a missing binary from a declined file.
    if (extraction !== undefined) {
      nativeFiles++
      // A native Vue hit can still have malformed markup outside its script blocks; the scanner's
      // flag is the only parse-error source left, since the addon declines every errored script.
      extracted[index] = extractedFile(file, extraction, plan?.scan.malformed === true)
      continue
    }
    fallbackEntries.push({ index, file })
    // A Vue SFC is native-capable as a container even though its own language label never reaches
    // the addon: its script blocks do. Only a language outside both paths is unsupported.
    const nativeCapable = RUST_LANGUAGES.includes(file.language) || file.spec.scriptLanguages !== undefined
    // Only paths belonging to a failed Rust batch inherit that failure. A path the addon declined
    // in a successful batch stays "declined" even when another batch in the same run failed.
    const failedKind = diagnostics.failedPaths?.get(file.path)
      ?? plan?.blocks.map(block => diagnostics.failedPaths?.get(block.key)).find(kind => kind !== undefined)
    if (!nativeCapable) fallback.unsupportedLanguage++
    else if (engine === undefined) fallback.unavailable++
    else if (failedKind === 'call-failed') fallback.callFailed++
    else if (failedKind === 'invalid-response') fallback.invalidResponse++
    else fallback.declined++
  }
  const parsed = await mapWithConcurrency(fallbackEntries, config.concurrency, async (entry) => {
    const result = await extractWithJs(entry.file, signal, parsers)
    return extractedFile(entry.file, result.extraction, result.parseError)
  }, signal)
  for (let offset = 0; offset < parsed.length; offset++) {
    extracted[fallbackEntries[offset]!.index] = parsed[offset]!
  }
  const fallbackTotal = fallbackEntries.length
  // Pending is non-empty here, so every file is either native or a fallback: zero native files
  // means all JavaScript, and any native hit with no misses means all Rust. `none` was handled above.
  const actual = nativeFiles === 0 ? 'js' : fallbackTotal === 0 ? 'rust' : 'mixed'
  return { files: extracted, engine: { requested, actual, nativeFiles, fallback } }
}

/**
 * Parse fallback paths with the JavaScript extractor in bounded concurrency, writing each result at
 * its original pending index. Used for the `'js'` mode and for every file the addon missed.
 */
async function extractWithJsFallback(
  entries: readonly { readonly index: number; readonly file: PendingFile }[],
  config: WalkConfig,
  signal: AbortSignal | undefined,
  parsers: JsParserPool,
): Promise<ExtractedFile[]> {
  const parsed = await mapWithConcurrency(entries, config.concurrency, async (entry) => {
    const result = await extractWithJs(entry.file, signal, parsers)
    return extractedFile(entry.file, result.extraction, result.parseError)
  }, signal)
  const extracted = new Array<ExtractedFile>(entries.length)
  for (let offset = 0; offset < parsed.length; offset++) {
    extracted[entries[offset]!.index] = parsed[offset]!
  }
  return extracted
}

/**
 * One pending file as the native engine takes it: only the three fields it reads, so the walk's own
 * bookkeeping (stat data, spec, line count) never crosses the boundary.
 * @param file - the pending file.
 * @returns the addon's input shape.
 */
function toRustInput(file: PendingFile): RustExtractInput {
  return { path: file.path, language: file.language, text: file.text }
}

/** Run `tasks` with at most `concurrency` in flight at once, preserving input order in the result. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function worker(): Promise<void> {
    for (;;) {
      signal?.throwIfAborted()
      const index = next++
      if (index >= items.length) return
      // `index < items.length` above guarantees a defined element; `noUncheckedIndexedAccess` just
      // cannot express that.
      const item = items[index]
      /* v8 ignore next */
      if (item === undefined) continue
      results[index] = await task(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return results
}

/**
 * Walk `projectRoot` and parse every candidate file it finds — or reuse the extraction a previous
 * run cached for it.
 *
 * `fs` is a parameter rather than a `WalkConfig` field on purpose: the walk's own directory scan and
 * file reads still go straight to `node:fs` — they compare the mtime and size it stats itself, which
 * is the identity every cache entry is recorded under — and the only seam-mediated work here is the
 * parse cache's read. A capability is not a bound, so it does not belong in the config that mirrors
 * this package's `Config`.
 *
 * Every candidate is read and decided first, then the files needing extraction go to the native
 * engine in batches with `extractFile` as the fallback — see {@link WalkConfig.engine}. The two phases
 * exist so one addon call can cover a whole workspace; neither changes what a per-file decision
 * (size, minified, cache) does.
 * @param projectRoot - absolute path of the workspace to index.
 * @param config - the walk's bounds.
 * @param fs - the filesystem seam the parse cache is read through.
 * @param signal - aborts the walk.
 * @returns the parsed files, how many candidates were skipped (over size, or past `maxFiles`), and
 *   how many files reused a cached extraction.
 */
function roundMs(value: number): number {
  return Math.max(0, Math.round(value * 1000) / 1000)
}

export async function walkAndExtract(
  projectRoot: string,
  config: WalkConfig,
  fs: ParseCacheFileSystem,
  signal?: AbortSignal,
  options?: WalkOptions,
): Promise<WalkResult> {
  const startedAt = performance.now()
  const { candidates, overflow, issues, auxiliarySources } = await discover(projectRoot, config, signal, options)
  const discoveredAt = performance.now()
  const cache = config.reuseParsedCache
    ? options?.cache ?? await readParseCache(fs, projectRoot)
    : new Map<string, CachedFile>()
  const prepared = await mapWithConcurrency(candidates, config.concurrency, async (candidate): Promise<CandidateOutcome> => {
    try {
      return await prepareCandidate(candidate, config, cache, signal)
    } catch (error) {
      // An abort is the caller stopping the run, never a per-file readability fact.
      if (signal?.aborted) throw error
      return {
        outcome: 'skipped',
        reason: 'unreadable',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }, signal)
  signal?.throwIfAborted()
  const pending: PendingFile[] = []
  // Java sources are both grammar candidates and MyBatis/Spring auxiliary inputs. discover() read the
  // auxiliary copy before extraction; once a fresh candidate is prepared, keep only its PendingFile
  // text in both lists so the same source is not retained as two strings through the native batch.
  const javaAuxiliary = new Map<string, number>()
  for (const [index, source] of auxiliarySources.entries()) {
    if (source.language === 'java') javaAuxiliary.set(source.path, index)
  }
  let filesSkipped = overflow
  let filesMinified = 0
  for (const [index, result] of prepared.entries()) {
    /* v8 ignore next -- prepared holds one outcome per candidate, in the same order. */
    const path = candidates[index]?.path ?? ''
    if (result.outcome === 'skipped') {
      filesSkipped++
      issues.push({ path, reason: result.reason, detail: result.detail, indexed: false })
    } else if (result.outcome === 'minified') {
      filesMinified++
      issues.push({ path, reason: 'minified', detail: result.detail, indexed: false })
    } else if (result.outcome === 'pending') {
      pending.push(result.file)
      const auxiliaryIndex = javaAuxiliary.get(path)
      if (auxiliaryIndex !== undefined) {
        auxiliarySources[auxiliaryIndex] = { path: result.file.path, language: 'java', text: result.file.text }
      }
    }
  }
  const preparedAt = performance.now()
  const { files: extracted, engine } = await extractPending(pending, config, signal)
  const extractedAt = performance.now()
  // One pass in discovery order: a cache hit is already a record, a pending file takes the next record
  // `extractPending` produced. Which engine extracted a file therefore never shows in the ordering.
  const files: ExtractedFile[] = []
  let filesReused = 0
  let cacheMetadataChanged = false
  let next = 0
  for (const result of prepared) {
    if (result.outcome === 'skipped' || result.outcome === 'minified') continue
    if (result.outcome === 'pending') {
      const file = extracted[next]
      next++
      /* v8 ignore next 2 -- extractPending() returns exactly one record per pending file, in order. */
      if (file === undefined) continue
      files.push(file)
      if (file.parseError === true) {
        issues.push({ path: file.path, reason: 'parse_error', detail: 'parser reported syntax errors', indexed: true })
      }
      continue
    }
    files.push(result.file)
    if (result.file.parseError === true) {
      issues.push({ path: result.file.path, reason: 'parse_error', detail: 'parser reported syntax errors', indexed: true })
    }
    filesReused++
    if (!result.metadataUnchanged) cacheMetadataChanged = true
  }
  issues.sort((left, right) => left.path.localeCompare(right.path) || left.reason.localeCompare(right.reason))
  // Every current file reused AND the cache has no leftover entry: the document a rewrite would
  // produce is exactly the one just read. A touched file whose content still matches was reused,
  // but its new mtime belongs in the cache so a later status does not keep calling it stale.
  const parseCacheUnchanged = config.reuseParsedCache
    && filesReused === files.length
    && cache.size === files.length
    && !cacheMetadataChanged
  return {
    files, filesSkipped, filesMinified, filesReused, parseCacheUnchanged, engine, issues, auxiliarySources,
    timings: {
      discoverMs: roundMs(discoveredAt - startedAt),
      prepareMs: roundMs(preparedAt - discoveredAt),
      extractMs: roundMs(extractedAt - preparedAt),
    },
  }
}
