/**
 * Self-built code-graph indexer for `ctx.codegraph`. Parses a workspace with `web-tree-sitter` and the
 * grammars vendored under `grammars/` and writes schema version 4 to `<projectRoot>/.codegraph/codegraph.db` —
 * or `.codegraph/codegraph.db` when the workspace already has the legacy `.codegraph/` directory —
 * the same format `@jktantan/dsh-plugin-codegraph-sqlite` reads and the external `codegraph` CLI writes, so
 * a workspace this package indexes becomes queryable through the existing store with no second
 * graph format to disagree with the first.
 *
 * Registers **only an indexer**, never a store: `ctx.codegraph.index()` runs this package, and
 * `ctx.codegraph.query()` is answered by whichever store claims the root afterward. Indexing never
 * runs implicitly from a query — it is a caller-initiated, potentially multi-minute operation, kept
 * out of the seam's read-only query path on purpose.
 *
 * Watching a root runs through `ctx.fs` (see `./watcher.ts`): the package observes each in-scope
 * directory through the host's filesystem seam rather than opening paths itself, so a workspace a
 * backend serves from another execution world is watched where it actually lives, and a backend that
 * cannot watch at all degrades to explicit indexing instead of failing the plugin.
 *
 * A workspace with no index yet is also indexed automatically the first time a session is created in
 * it (`agent/created`), through the host's background-job registry when the composition has one. The
 * graph is most useful on the first `codegraph` query, and a session that starts in an unindexed
 * workspace is exactly the moment a caller would otherwise have to ask for a build by hand. This
 * never runs synchronously inside the event dispatch: creating an agent must not wait on a
 * multi-minute parse, and an index is an optimization, never a precondition for starting work.
 *
 * Namespace plugin (named exports, no default export). Grammars load lazily, one per language, on
 * first sight of a matching file, and stay cached for the process — never eagerly for every grammar
 * this package ships with.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter
 */

import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  CodegraphIndexerId,
  DATABASE_RELATIVE_PATH,
  GRAPH_DIRECTORY,
  LEGACY_GRAPH_DIRECTORY,
  resolveWorkspaceStoreDir,
  rootId,
  rootLabels,
  scopeForRoots,
  workspaceGraphPaths,
} from '@jktantan/dsh-plugin-codegraph-service'
import type {
  CodegraphIndexer,
  CodegraphIndexReport,
  CodegraphScope,
  IndexWatchStateFile,
} from '@jktantan/dsh-plugin-codegraph-service'
import { DEFAULT_JPA_NAMING, DEFAULT_SQL_DATABASE, validateSqlConfig } from './sql-config.ts'
import type { JpaNaming, SqlDatabaseRule } from './sql-config.ts'
import { LANGUAGE_TABLE } from './languages.ts'
import type { EngineMode, WalkConfig } from './walk.ts'
import type { ParseCacheFileSystem } from './cache.ts'
import { writeJsonAtomically } from './graph-io.ts'
import type { WatchFileSystem } from './watcher.ts'
import { decideWatch, readProcVersion } from './watch-policy.ts'
import { indexWorkspace } from './workspace-index.ts'
import { WorkspaceRuntimeManager } from './workspace-manager.ts'
import type { WorkspaceRuntimeLogEvent } from './workspace-manager.ts'
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_EXCLUDE,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
} from './walk-defaults.ts'

export { LANGUAGE_TABLE, languageFor } from './languages.ts'
export type { DefinitionRule, ImportRule, LanguageSpec } from './languages.ts'
export { DEFAULT_JPA_NAMING, DEFAULT_SQL_CONFIG, DEFAULT_SQL_DATABASE, resolveSqlSource, validateSqlConfig } from './sql-config.ts'
export type { JpaNaming, SqlDatabaseConfig, SqlDatabaseRule, SqlDialect } from './sql-config.ts'
export { extractFile } from './extract.ts'
export type { FileExtraction, RawCall, RawDefinition, RawImport } from './extract.ts'
export { loadGitignore, matchesGitignore, parseGitignore } from './gitignore.ts'
export type { GitignoreRule } from './gitignore.ts'
export { resolveWorkspace } from './resolve.ts'
export type { ExtractedFile, GraphEdge, GraphNode, ResolvedGraph, UnresolvedRef } from './resolve.ts'
export { isMinifiedName, looksMinified, measureText, MINIFIED_AVERAGE_LINE_LENGTH } from './minified.ts'
export type { TextShape } from './minified.ts'
export { SCHEMA_VERSION, writeGraph } from './schema.ts'
export { EXTRACTION_CACHE_RELATIVE_PATH, EXTRACTION_CACHE_VERSION, readParseCache, writeParseCache } from './cache.ts'
export type { CachedFile, CacheTarget, CacheTargetInfo, ParseCacheFileSystem } from './cache.ts'
export { isExcluded, walkAndExtract } from './walk.ts'
export type { EngineMode, WalkConfig, WalkResult } from './walk.ts'
// The native engine is part of this package's story even though it is optional at runtime: a
// deployment that wants to know *why* the faster path is not running can call `loadRustEngine()`
// itself and read the answer, instead of inferring it from timings.
export { extractWithRust, loadRustEngine, RUST_BATCH_SIZE, RUST_LANGUAGES } from './rust-engine.ts'
export type { LoadRustEngineOptions, RustEngine, RustExtractInput } from './rust-engine.ts'
export { createWatcher } from './watcher.ts'
export type {
  DegradeReason,
  WatchConfig,
  WatchDirEntry,
  WatchFileSystem,
  WatchTarget,
  Watcher,
} from './watcher.ts'
export { decideWatch, readProcVersion } from './watch-policy.ts'
export type { WatchDecision, WatchPolicyInput } from './watch-policy.ts'
// Git diagnostics stay library functions rather than plugin wiring: nothing in `apply` runs git, so
// `inject` deliberately omits `subprocess` — requiring it would hide this whole indexer from a
// composition that provides none. A caller that wants worktree diagnostics passes `ctx.subprocess`
// to `execGit` itself; installing the git hooks touches no subprocess at all.
export { detectWorktree, execGit } from './worktree.ts'
export type {
  GitExec,
  GitSpawnHandle,
  GitSpawnOutcome,
  GitSpawnPort,
  GitSpawnReader,
  GitSpawnSpec,
  WorktreeInfo,
} from './worktree.ts'
export { HOOK_MARKER_BEGIN, HOOK_MARKER_END, installGitHooks, uninstallGitHooks } from './git-hooks.ts'
export type { GitHooksOptions } from './git-hooks.ts'

/** Cordis plugin name for loader diagnostics. */
export const name = 'codegraph-tree-sitter'

/** Services required by this plugin. */
export const inject = ['codegraph', 'fs']

/** Path of the on-disk graph in the current layout. Use {@link graphPaths} for a real workspace. */
export { DATABASE_RELATIVE_PATH }

/** Default branded identity this indexer reserves on the seam. */
export const DEFAULT_INDEXER_ID = 'codegraph-tree-sitter'

export {
  DEFAULT_CONCURRENCY,
  DEFAULT_EXCLUDE,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
} from './walk-defaults.ts'

/**
 * How many candidate source files a workspace may contain before a **session-start** index declines
 * to run (default 8,000).
 *
 * `maxFiles` above is the bound for a run someone asked for; this one guards the run nobody asked
 * for. A session opened with `cwd` pointing at a home directory or a tool's own data directory can
 * cover tens of thousands of files — a real case reached 21,752 under `~/.dsh`, under the 50,000
 * ceiling, and the Tree-sitter WASM heap died mid-parse while the desktop froze. Declining early
 * costs one `readdir` pass; declining late costs the whole machine.
 */
export const DEFAULT_AUTO_INDEX_MAX_FILES = 8_000

/** Default quiet period after the last change before a watch-triggered refresh runs. */
export const DEFAULT_WATCH_DEBOUNCE_MS = 2_000

/** Default cap on directories watched individually, one watch each, by the fs seam. */
export const DEFAULT_MAX_WATCHED_DIRECTORIES = 4_000

/**
 * Default cap on every OS watch a root may open: its in-scope directories plus the direct files in
 * them (default 6000).
 *
 * The directory cap alone is the wrong measure. `ctx.fs.watch` is chokidar with `depth: 0`, which
 * opens one OS watch for a directory *and one more for every direct file in it* — measured against
 * chokidar 5.0.0 from the host's own bundle, a fixture of 1 directory + 40 files + 3 subdirectories
 * costs 41 file descriptors, not 4. So a tree with 3999 directories was still allowed to open nearly
 * ten thousand watches.
 *
 * 6000 is where that stops, chosen from measured descriptors rather than a round number:
 *
 *  - The measured peak descriptor delta is between 0.6x and 1.0x the entry count (this repository:
 *    223 entries → +190 fds; a 1419-directory tree: 3545 entries → +2138 fds; the synthetic fixture:
 *    41 entries → +41 fds). So the cap is also a descriptor budget, and 6000 entries is at most
 *    ~6000 descriptors.
 *  - macOS's per-process soft limit is 256 by default (`launchctl limit maxfiles`) and its common
 *    hard ceiling is 10240; 6000 leaves room under the hard ceiling for the rest of the host, while
 *    the soft limit is already too small for any watcher at all, so it cannot be the number to plan
 *    against. This machine's `kern.maxfilesperproc` is 92160 and the host process inherits a
 *    1048575 soft limit, where the same cap is 6.5% of one process's budget.
 *  - It sits between the two real workspaces this was measured on with margin both ways: this
 *    repository (223) and a 1419-directory monorepo (3545) keep watching, while `/Users/admin/www`
 *    (21704) degrades before opening a single watch.
 */
export const DEFAULT_MAX_WATCHED_ENTRIES = 6_000

/** Default age past which a session-open refreshes an existing index (ten minutes). */
export const DEFAULT_AUTO_REFRESH_AFTER_MS = 10 * 60 * 1000

/**
 * Default ceiling on one session-start automatic index (fifteen minutes).
 *
 * An automatic run nobody asked for holds its workspace in `autoIndexInFlight`, which is what keeps a
 * burst of sessions from racing two builds over the same files. A run that never settles — a wedged
 * parse, a backend whose abort is ignored — would therefore silence every later session in that
 * workspace for the life of the process. The deadline is the way out: the run is aborted, the root is
 * released, and the reason is recorded next to the graph for whoever asks next.
 */
export const DEFAULT_AUTO_INDEX_TIMEOUT_MS = 15 * 60 * 1000

/**
 * Default number of automatic session-start indexes allowed to run at once (one).
 * Other pinned workspace graphs wait in FIFO order; explicit builds never wait behind this queue.
 */
export const DEFAULT_AUTO_INDEX_CONCURRENCY = 1

/** Plugin configuration: the indexer's identity and every deployment-varying bound on a run. */
export interface Config {
  /**
   * Branded identity to reserve on `ctx.codegraph`. Give each instance its own id when mounting more
   * than one, so a duplicate registration fails at load instead of shadowing the first indexer.
   */
  indexerId?: string
  /** Restrict indexing to these seam language labels when set (default: every grammar this package ships). */
  languages?: string[]
  /** Directory segment names never descended into (default: node_modules, dist, build, coverage, .git). */
  exclude?: string[]
  /**
   * Also exclude whatever the project root's `.gitignore` names, unioned with `exclude` (default
   * true). Build tooling routinely writes compiled output to a gitignored directory outside the
   * default exclude list (`lib`, `out`, ...); indexing that output alongside its own source hands the
   * resolver two same-named declarations of one symbol and makes "the one unique workspace-wide name
   * wins" pick between them arbitrarily. Only a practical subset of gitignore syntax is understood —
   * see `./gitignore.ts`. A project with no root `.gitignore` is unaffected either way.
   */
  respectGitignore?: boolean
  /**
   * Leave generated (bundled or minified) artifacts out of the index instead of parsing them
   * (default true). A workspace that commits its build output — `dist/` in version control so a
   * server can serve it — hands the walk megabytes of bundler output declaring thousands of short
   * mangled names; indexing it both dominates the run's time and collides with real source symbols,
   * making "one unique workspace-wide name wins" refuse calls the duplicates made ambiguous.
   *
   * Two signals, one structural: a `.min.` path segment, or an average line length past
   * {@link MINIFIED_AVERAGE_LINE_LENGTH}. Set false to index such files anyway, or name their
   * directory in `exclude`.
   */
  skipMinified?: boolean
  /** Files larger than this are skipped and counted in the report, never parsed (default 2000000). */
  maxFileBytes?: number
  /** The walk stops discovering new files once this many have been found (default 50000). */
  maxFiles?: number
  /** Files parsed concurrently (default 4). */
  concurrency?: number
  /**
   * Reuse the extraction a previous run cached for every file whose content is unchanged (default
   * true), so a repeat index — or a watch rebuild after one edit — parses only what actually changed
   * instead of the whole workspace. The cache lives at
   * {@link EXTRACTION_CACHE_RELATIVE_PATH} and is rewritten after each successful run. Set false to
   * parse every file every time, at the cost of the full parse each run.
   */
  reuseParsedCache?: boolean
  /**
   * How a cached file's unchanged content is confirmed before its extraction is reused (default
   * `'stat'`): `stat` compares the modification time and size the cache recorded and reads nothing;
   * `hash` re-reads the file and compares a SHA-256, which also catches a rewrite that preserved both
   * mtime and size (a checkout restoring an older file over a newer one). Hash mode still skips the
   * parse and the tree walk, which dominate the per-file cost.
   */
  cacheVerify?: 'stat' | 'hash'
  /**
   * Which extractor parses a file (default `'auto'`): this package's own `extractFile` (`'js'`), the
   * native Rust addon from `crates/indexer-rust` (`'rust'`), or whichever is available (`'auto'`).
   *
   * `'rust'` and `'auto'` hand every TypeScript/JavaScript/JSX/TSX file to the addon in batches and
   * fall back to `extractFile` for anything it does not answer for — a language it does not handle, a
   * file it declines, or a deployment with no built artifact at all. Both paths produce the same
   * extraction, pinned by `rust-parity.spec.ts`, so this setting only trades speed against how the
   * work is scheduled. `'js'` is exactly the behaviour this package had before the addon existed.
   */
  engine?: EngineMode
  /**
   * Watch the workspace for file changes and refresh the index automatically after a successful
   * `index()` call establishes a baseline (default true). Set `watch: false` to keep indexing purely
   * explicit instead.
   *
   * Overridden off by default on a WSL2 kernel watching a path mounted in from the Windows host
   * (`/mnt/<drive>/...`), since inotify does not reliably deliver events over that 9P mount — see
   * `watch-policy.ts`. Set `CODEGRAPH_FORCE_WATCH=1` to watch there anyway, or `CODEGRAPH_NO_WATCH=1`
   * to force watching off everywhere regardless of this option.
   */
  watch?: boolean
  /** Quiet period after the last change before a watch-triggered refresh runs, in ms (default 2000). */
  watchDebounceMs?: number
  /**
   * Hard cap on directories watched individually (default 4000). Watching goes through the host's
   * filesystem seam, whose `watch` covers one directory's direct entries, so a workspace costs one
   * watch per in-scope directory; exceeding this cap degrades that root's watcher rather than
   * covering only part of the tree.
   */
  maxWatchedDirectories?: number
  /**
   * Hard cap on every OS watch a root may open — its in-scope directories plus the direct files in
   * them (default 6000). A `depth: 0` watch on one directory really opens `1 + its direct files`
   * watches, so the directory cap alone lets a wide, shallow tree open thousands of descriptors
   * while still counting as a few dozen directories. Whichever cap trips first degrades the root's
   * watcher; the two report different `DegradeReason` codes.
   */
  maxWatchedEntries?: number
  /**
   * Build a first index automatically, in the background, when a session is created in a workspace
   * that has none (default true). A workspace is only ever auto-indexed once per process and never
   * when its status sidecar already exists, so this cannot rebuild a graph that is already there.
   * Set false to keep every build explicitly requested.
   *
   * Does not need the host's `jobs` service: the build never runs synchronously inside session
   * creation, it runs as a plain background promise, so a composition without background jobs still
   * indexes. A failure is reported through `console.error` and recorded in
   * the layout's `last-error.json` (`.codegraph/last-error.json`, or `.codegraph/last-error.json`
   * for a legacy workspace) for the `status` operation to explain.
   */
  /** Cap on candidate source files a session-start scan may find before it declines to index. */
  autoIndexMaxFiles?: number
  autoIndexOnSession?: boolean
  /**
   * How many automatic session-start indexes may run at the same time (default 1). Remaining
   * graphs wait by graphId; a queued or running graph is reported as building to the panel.
   */
  autoIndexConcurrency?: number
  /**
   * How stale an existing index may be before a new session refreshes it in the background (default
   * 600000, ten minutes). An index older than this is rebuilt on session start using the parse cache,
   * which is milliseconds — and rebuilding is also what restarts the file watcher, since watching
   * only ever begins after a successful index.
   */
  autoRefreshAfterMs?: number
  /**
   * How long one session-start automatic index may run before it is aborted and its workspace
   * released (default 900000, fifteen minutes). See {@link DEFAULT_AUTO_INDEX_TIMEOUT_MS} for why an
   * unanswered run needs a deadline at all.
   */
  autoIndexTimeoutMs?: number
  /**
   * SQL source routing rules: workspace-relative POSIX path globs mapped to a database group and
   * dialect (default `[]`). Rules are evaluated in array order and the first matching rule wins;
   * sources matching none fall back to `defaultDatabase` with the conservative `generic` dialect.
   */
  sqlDatabases?: SqlDatabaseRule[]
  /**
   * Database group for SQL sources no rule matches (default `'default'`). Must be a valid lowercase
   * database name and must not equal any rule's `database`.
   */
  defaultDatabase?: string
  /**
   * Default JPA table/column naming when `@Table(name)` / `@Column(name)` is absent (default
   * `'snake'`). `'literal'` keeps the class/field name before SQL identifier normalization.
   */
  jpaNaming?: JpaNaming
}

// Keep the exported schema typed by the plugin's resolved Config while tolerating newer
// schemastery releases whose defaulted fields infer SchemaOutput<string> (string | Volatile<string>)
// even though a resolved plugin config is always plain data. The cast is type-only.
export const Config = z.object({
  indexerId: z.string().default(DEFAULT_INDEXER_ID),
  languages: z.array(z.string()).default([...new Set(LANGUAGE_TABLE.map(spec => spec.language))]),
  exclude: z.array(z.string()).default(DEFAULT_EXCLUDE),
  respectGitignore: z.boolean().default(true),
  skipMinified: z.boolean().default(true),
  maxFileBytes: z.number().default(DEFAULT_MAX_FILE_BYTES),
  maxFiles: z.number().default(DEFAULT_MAX_FILES),
  concurrency: z.number().default(DEFAULT_CONCURRENCY),
  reuseParsedCache: z.boolean().default(true),
  cacheVerify: z.union([z.const('stat'), z.const('hash')]).default('stat'),
  engine: z.union([z.const('auto'), z.const('js'), z.const('rust')]).default('auto'),
  watch: z.boolean().default(true),
  watchDebounceMs: z.number().default(DEFAULT_WATCH_DEBOUNCE_MS),
  maxWatchedDirectories: z.number().default(DEFAULT_MAX_WATCHED_DIRECTORIES),
  maxWatchedEntries: z.number().default(DEFAULT_MAX_WATCHED_ENTRIES),
  /** Cap on candidate source files a session-start scan may find before it declines to index. */
  autoIndexMaxFiles: z.number().default(DEFAULT_AUTO_INDEX_MAX_FILES),
  autoIndexOnSession: z.boolean().default(true),
  autoIndexConcurrency: z.number().default(DEFAULT_AUTO_INDEX_CONCURRENCY),
  autoRefreshAfterMs: z.number().default(DEFAULT_AUTO_REFRESH_AFTER_MS),
  autoIndexTimeoutMs: z.number().default(DEFAULT_AUTO_INDEX_TIMEOUT_MS),
  sqlDatabases: z.array(z.object({
    database: z.string().required(),
    dialect: z.union([z.const('mysql'), z.const('postgres'), z.const('generic')]).required(),
    include: z.array(z.string()).required(),
  })).default([]),
  defaultDatabase: z.string().default(DEFAULT_SQL_DATABASE),
  jpaNaming: z.union([z.const('snake'), z.const('literal')]).default(DEFAULT_JPA_NAMING),
}) as unknown as z<Config>

type ResolvedConfig = Required<Config>

/**
 * Register the tree-sitter indexer.
 * @param ctx - the plugin context (must inject `codegraph` and `fs`).
 * @param config - the resolved plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig
  assertPositiveInteger('maxFileBytes', resolved.maxFileBytes)
  assertPositiveInteger('maxFiles', resolved.maxFiles)
  assertPositiveInteger('concurrency', resolved.concurrency)
  assertPositiveInteger('watchDebounceMs', resolved.watchDebounceMs)
  assertPositiveInteger('maxWatchedDirectories', resolved.maxWatchedDirectories)
  assertPositiveInteger('maxWatchedEntries', resolved.maxWatchedEntries)
  assertPositiveInteger('autoIndexTimeoutMs', resolved.autoIndexTimeoutMs)
  assertPositiveInteger('autoIndexConcurrency', resolved.autoIndexConcurrency)
  validateSqlConfig({ rules: resolved.sqlDatabases, defaultDatabase: resolved.defaultDatabase })

  // A caller-supplied exclude list replaces the schema default wholesale. The plugin's own graph
  // directories must stay excluded regardless: otherwise the indexer's writes trigger the watcher,
  // which starts another full rebuild, which writes again. Keep the user's entries and add the two
  // owned directories for every run, watcher and auto-index size check.
  const runConfig: ResolvedConfig = {
    ...resolved,
    exclude: [...new Set([...resolved.exclude, GRAPH_DIRECTORY, LEGACY_GRAPH_DIRECTORY])],
  }

  // Watching and the parse cache both go through the host's filesystem seam rather than `node:fs`, so
  // they follow the same execution world the rest of the harness reads: a remote or confined backend
  // watches and caches on its own side, and the cache's read/write pass through the same policy the
  // graph's readers do. The `fs` service is a declared dependency (see `inject`), so it is present
  // whenever `apply` runs. Both ports are read structurally instead of importing
  // `@deepseek-ai/dsh-fs`: that package is not a dependency here, and its `watch` method only exists
  // from host 0.2 onward, while this package supports older peers that have no such member to import.
  const fileSystem = (ctx as Context & { readonly fs: WatchFileSystem & ParseCacheFileSystem }).fs

  /**
   * Per-root tail of the watch-state writes, so two state changes cannot land out of order.
   *
   * A start can degrade in the same turn it begins, and `writeJsonAtomically` is a rename: the second
   * call must not overtake the first, or the sidecar would keep describing the state that came before.
   * @see recordWorkspaceWatchState
   */
  const watchStateWrites = new Map<string, Promise<void>>()

  /**
   * Persist whether a root's watcher is running, so a degradation is visible outside `console.error`.
   *
   * The watcher-degradation fact is the one this plugin used to have nowhere to put: the status
   * sidecar belongs to the indexing run and only ever describes a graph that exists, while watching
   * starts after that run and can stop long afterwards. `watch-state.json` is its own
   * file, written through the same atomic replace, so both readers (the prompt line and `status`)
   * see it without either one racing the indexer.
   *
   * Fire-and-forget and never rejecting on purpose: a hint that cannot be written must not turn a
   * degraded watcher into a failed index call, and the next state change simply rewrites the file.
   * The failure still gets one line, because a diagnostic nobody can see is the bug being fixed.
   * @param root - absolute workspace path.
   * @param state - the state to persist; the last call wins.
   */
  /** Persist one graph's watch state beside its unified graph; never writes into a source root. */
  function recordWorkspaceWatchState(scope: CodegraphScope, state: IndexWatchStateFile): void {
    const key = `workspace:${scope.graphId}`
    const previous = watchStateWrites.get(key) ?? Promise.resolve()
    const next = previous
      .then(async () => {
        const target = workspaceGraphPaths(scope.storeDir, scope.graphId).watchState
        await mkdir(dirname(target), { recursive: true })
        await writeJsonAtomically(target, state)
      })
      .catch((error: unknown) => {
        console.error(`codegraph-tree-sitter: could not record the watch state for workspace graph ${scope.graphId}: ${describeFailure(error)}`)
      })
    watchStateWrites.set(key, next)
  }

  /** Build one unified graph from its ordered root scope (failure recording is owned by the runtime manager). */
  function buildWorkspaceGraph(scope: CodegraphScope, signal: AbortSignal): Promise<CodegraphIndexReport> {
    const paths = scope.roots.map(path => ({ rootId: rootId(path), path }))
    const labels = rootLabels(paths)
    const roots = paths.map((root, position) => ({ ...root, label: labels.get(root.rootId) ?? root.path, position }))
    return indexWorkspace({
      graphId: scope.graphId,
      storeDir: scope.storeDir,
      roots,
      config: walkConfig(runConfig),
      fs: fileSystem,
      sqlConfig: { rules: runConfig.sqlDatabases, defaultDatabase: runConfig.defaultDatabase },
      jpaNaming: runConfig.jpaNaming,
      signal,
    })
  }

  // Prefer the host's public scoped logger facade when present. The manager still keeps its string
  // log/console fallback for headless harnesses and older hosts without a logger service.
  let hostLogEvent: ((event: WorkspaceRuntimeLogEvent) => void) | undefined
  const loggerFactory = (ctx as unknown as { readonly logger?: unknown }).logger
  if (typeof loggerFactory === 'function') {
    try {
      type LoggerFacade = Record<'info' | 'warn' | 'error', (message: unknown) => void>
      const logger = (loggerFactory as (name?: string) => unknown).call(ctx, 'codegraph-tree-sitter') as LoggerFacade
      if (logger !== null && typeof logger === 'object' && typeof logger.info === 'function' && typeof logger.warn === 'function' && typeof logger.error === 'function') {
        hostLogEvent = (event) => { logger[event.level](event) }
      }
    } catch { /* an unavailable logger falls back to the existing string/console path */ }
  }

  const workspaceRuntime = new WorkspaceRuntimeManager(
    {
      autoRefreshAfterMs: runConfig.autoRefreshAfterMs,
      autoIndexMaxFiles: runConfig.autoIndexMaxFiles,
      autoIndexTimeoutMs: runConfig.autoIndexTimeoutMs,
      autoIndexOnSession: runConfig.autoIndexOnSession,
      autoIndexConcurrency: runConfig.autoIndexConcurrency,
      exclude: runConfig.exclude,
      respectGitignore: runConfig.respectGitignore,
      watchDebounceMs: runConfig.watchDebounceMs,
      maxWatchedDirectories: runConfig.maxWatchedDirectories,
      maxWatchedEntries: runConfig.maxWatchedEntries,
      watchAllowed: (roots) => roots.length > 0 && roots.every(root => decideWatch({
        configuredWatch: resolved.watch,
        root,
        env: process.env,
        platform: process.platform,
        procVersion: readProcVersion,
      }).enabled),
    },
    {
      fs: fileSystem,
      build: buildWorkspaceGraph,
      gc: (protectedGraphIds) => {
        // Resolved at call time: a GC queued just before plugin unload must not throw on an inactive context.
        const service = ctx.get('codegraph')
        return service === undefined
          ? Promise.resolve({ deleted: [], retained: [], failed: [] })
          : service.gcWorkspaceGraphs(protectedGraphIds)
      },
      recordWatchState: recordWorkspaceWatchState,
      ...hostLogEvent === undefined ? {} : { logEvent: hostLogEvent },
    },
  )

  const indexer: CodegraphIndexer = {
    id: CodegraphIndexerId(resolved.indexerId),
    async canIndex(target) {
      if (typeof target === 'string') {
        try {
          return (await stat(target)).isDirectory()
        } catch {
          return false
        }
      }
      return target.roots.length > 0
    },
    async index(target, signal) {
      const scope: CodegraphScope = typeof target === 'string'
        ? scopeForRoots([target], resolveWorkspaceStoreDir(process.env))
        : target
      return workspaceRuntime.indexExplicit(scope, signal)
    },
    isBuilding(graphId) {
      return workspaceRuntime.isBuilding(graphId)
    },
  }

  ctx.effect(function* () {
    yield () => {
      workspaceRuntime.shutdown()
    }
    yield ctx.codegraph.subscribeSessionScope(event => {
      if (event.type === 'released') {
        workspaceRuntime.onScopeReleased(event.sessionId)
        return
      }
      // A scope over the root cap is a deliberate refusal: never start building or watching it.
      if (event.resolution.reason === 'too-large') return
      // Every other pin — workspace environment bound, cwd fallback, or subagent single root — is a
      // unified 1..N graph target owned by the same runtime.
      workspaceRuntime.onScopePinned(event.sessionId, event.resolution.scope)
    })
    yield ctx.codegraph.registerIndexer(indexer)
  }, 'codegraph-tree-sitter')
}


/**
 * The text of one failed run, as a reader of the record should see it.
 *
 * An `Error`'s own message is the whole diagnosis; its `String()` form adds a `"Error: "` prefix that
 * only makes the sidecar harder to read. A rejection that is not an `Error` — a provider that throws a
 * string — is still worth recording verbatim.
 * @param reason - whatever the run threw.
 * @returns the message to persist.
 */
function describeFailure(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** Reject a non-positive-integer config value at load, so misconfiguration fails loud. */
function walkConfig(config: ResolvedConfig): WalkConfig {
  return {
    exclude: config.exclude,
    respectGitignore: config.respectGitignore,
    skipMinified: config.skipMinified,
    maxFileBytes: config.maxFileBytes,
    maxFiles: config.maxFiles,
    concurrency: config.concurrency,
    languages: config.languages,
    reuseParsedCache: config.reuseParsedCache,
    cacheVerify: config.cacheVerify,
    engine: config.engine,
  }
}

function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`codegraph-tree-sitter: ${field} must be a positive integer`)
  }
}