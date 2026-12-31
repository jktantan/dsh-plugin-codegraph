#!/usr/bin/env node
/**
 * R18 standalone benchmark for dsh-plugin-structgraph.
 *
 * This is the ONLY wall-clock regression gate in the repository. Normal unit tests keep
 * structural invariants only. The script builds a fresh deterministic fixture, indexes it
 * with the native and JS engines (cold and warm cache), runs a fixed query set, and prints
 * one machine-readable JSON document to stdout (human summary goes to stderr).
 *
 * Usage:
 *   node scripts/bench/run.mjs [--files N] [--iterations N] [--query-iterations N]
 *       [--profile] [--threshold 0.2] [--baseline PATH] [--save-baseline [PATH]]
 *       [--no-compare] [--json-out PATH] [--keep-fixture]
 *
 * Exit codes: 0 pass or no baseline; 2 regression over threshold; 1 runtime/setup error.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, stat as fsStat, writeFile } from 'node:fs/promises'
import { Session } from 'node:inspector'
import { arch, cpus, platform, release, totalmem } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import {
  normalizeRootPath,
  rootId,
  rootLabels,
  scopeForRoots,
  workspaceGraphPaths,
} from '../../packages/service/lib/workspace.js'
import { GraphPool } from '../../packages/sqlite/lib/index.js'
import { runStoreQuery } from '../../packages/sqlite/lib/run.js'
import { indexWorkspace } from '../../packages/tree-sitter/lib/workspace-index.js'
import { createBenchFixture, DEFAULT_BENCH_FILES, MIN_BENCH_FILES } from './fixture.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const BASELINE_DIR = join(REPO_ROOT, 'benchmarks', 'baselines')
const NODE_MAJOR = process.versions.node.split('.')[0]
const DEFAULT_BASELINE = join(BASELINE_DIR, platform() + '-' + arch() + '-node' + NODE_MAJOR + '.json')
const DEFAULT_THRESHOLD = 0.2
// 21 samples make p50 the exact median and interpolated p95 the second-highest sample, so one
// scheduler/GC outlier cannot masquerade as a tail regression on a shared machine.
const DEFAULT_INDEX_ITERATIONS = 21
const DEFAULT_QUERY_ITERATIONS = 21
// A full GC between timed samples (never inside a sample) prevents one iteration's garbage from
// producing a multi-hundred-ms p95 outlier in the next. Node has no public gc without --expose-gc.
setFlagsFromString('--expose_gc')
const collectGarbage = runInNewContext('gc')
const GC_BETWEEN_SAMPLES = true
// Untimed passes per scenario warm module loading, the native addon, JS JIT code paths and fresh
// temp-store file allocation. Their samples and peak memory are discarded so cold/warm timings
// describe steady-state indexing rather than first-touch effects (Defender, page cache, tier-up).
const WARMUP_RUNS = 3
const STORE_CONFIG = { maxTraversalNodes: 20000, maxStalenessChecks: 2000 }
const WALK_BASE = {
  exclude: ['node_modules', '.git', '.codegraph', '.structgraph'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: true,
  cacheVerify: 'stat',
}

// Minimal structural ParseCacheFileSystem backed by node:fs. This keeps the bench independent
// of the DSH host while using the same cache contract as production.
const nodeFsPort = {
  async resolve(path) {
    return { targetKey: resolve(String(path)) }
  },
  async stat(target) {
    try {
      const info = await fsStat(target.targetKey)
      return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other' }
    } catch {
      return undefined
    }
  },
  async readText(target) {
    return readFile(target.targetKey, 'utf8')
  },
  async writeText(target, content) {
    await mkdir(dirname(target.targetKey), { recursive: true })
    await writeFile(target.targetKey, content, 'utf8')
    return { targetKey: target.targetKey }
  },
}

function usage() {
  console.error('Usage: node scripts/bench/run.mjs [--files N] [--iterations N] [--query-iterations N]')
  console.error('  [--profile] [--threshold 0.2] [--baseline PATH] [--save-baseline [PATH]]')
  console.error('  [--no-compare] [--json-out PATH] [--keep-fixture]')
}

function positiveInteger(value, flag) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1) throw new Error(flag + ' needs a positive integer, got ' + value)
  return number
}

function parseArgs(argv) {
  const options = {
    files: DEFAULT_BENCH_FILES,
    indexIterations: DEFAULT_INDEX_ITERATIONS,
    queryIterations: DEFAULT_QUERY_ITERATIONS,
    threshold: DEFAULT_THRESHOLD,
    baselinePath: null,
    saveBaseline: false,
    saveBaselinePath: null,
    noCompare: false,
    profile: false,
    jsonOut: null,
    keepFixture: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    // pnpm forwards the conventional `--` separator to the script on some versions.
    if (arg === '--') continue
    if (arg === '--files') options.files = positiveInteger(argv[++index], arg)
    else if (arg === '--iterations') options.indexIterations = positiveInteger(argv[++index], arg)
    else if (arg === '--query-iterations') options.queryIterations = positiveInteger(argv[++index], arg)
    else if (arg === '--threshold') {
      options.threshold = Number(argv[++index])
      if (!Number.isFinite(options.threshold) || options.threshold < 0) throw new Error('--threshold needs a non-negative fraction such as 0.2')
    } else if (arg === '--baseline') options.baselinePath = resolve(argv[++index])
    else if (arg === '--save-baseline') {
      options.saveBaseline = true
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        options.saveBaselinePath = resolve(next)
        index++
      }
    } else if (arg === '--no-compare') options.noCompare = true
    else if (arg === '--profile') options.profile = true
    else if (arg === '--json-out') options.jsonOut = resolve(argv[++index])
    else if (arg === '--keep-fixture') options.keepFixture = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error('unknown benchmark option ' + arg)
  }
  if (options.files < MIN_BENCH_FILES) throw new Error('--files must be >= ' + MIN_BENCH_FILES)
  return options
}

function environmentInfo() {
  const cpuList = cpus()
  return {
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    node: process.version,
    nodeMajor: Number(NODE_MAJOR),
    cpuModel: cpuList[0]?.model ?? 'unknown',
    cpuCount: cpuList.length,
    totalMemoryBytes: totalmem(),
    timestamp: new Date().toISOString(),
  }
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0
  const position = (sorted.length - 1) * fraction
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

function timingSummary(samples) {
  const sorted = samples.slice().sort((left, right) => left - right)
  let sum = 0
  for (const sample of samples) sum += sample
  const mean = samples.length === 0 ? 0 : sum / samples.length
  return {
    samples: samples.length,
    samplesMs: samples.map(round3),
    p50Ms: round3(percentile(sorted, 0.5)),
    p95Ms: round3(percentile(sorted, 0.95)),
    minMs: round3(sorted[0] ?? 0),
    maxMs: round3(sorted[sorted.length - 1] ?? 0),
    meanMs: round3(mean),
  }
}

function createMemorySampler(intervalMs = 10) {
  let timer = null
  let peakHeapUsed = 0
  let peakHeapTotal = 0
  let peakRss = 0
  let samples = 0
  function sample() {
    const usage = process.memoryUsage()
    samples++
    if (usage.heapUsed > peakHeapUsed) peakHeapUsed = usage.heapUsed
    if (usage.heapTotal > peakHeapTotal) peakHeapTotal = usage.heapTotal
    if (usage.rss > peakRss) peakRss = usage.rss
  }
  return {
    start() {
      peakHeapUsed = 0
      peakHeapTotal = 0
      peakRss = 0
      samples = 0
      sample()
      timer = setInterval(sample, intervalMs)
      if (typeof timer.unref === 'function') timer.unref()
      return this
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      sample()
      return {
        peakHeapUsedBytes: peakHeapUsed,
        peakHeapTotalBytes: peakHeapTotal,
        peakRssBytes: peakRss,
        samples,
      }
    },
  }
}

async function fileSize(path) {
  try {
    return (await fsStat(path)).size
  } catch {
    return null
  }
}

function makeIndexTarget(fixture, storeDir) {
  const paths = fixture.roots.map(root => normalizeRootPath(root.path))
  const scope = scopeForRoots(paths, storeDir)
  const refs = scope.roots.map(path => ({ rootId: rootId(path), path }))
  const labels = rootLabels(refs)
  const target = workspaceGraphPaths(storeDir, scope.graphId)
  return {
    scope,
    storeDir,
    graphId: scope.graphId,
    roots: scope.roots.map((path, position) => {
      const id = rootId(path)
      return { rootId: id, path, label: labels.get(id) ?? path, position }
    }),
    databasePath: target.database,
    cachePath: target.cache,
  }
}

function indexInput(target, engine, fsPort) {
  return {
    graphId: target.graphId,
    storeDir: target.storeDir,
    roots: target.roots,
    config: { ...WALK_BASE, engine },
    fs: fsPort,
  }
}

function engineSummary(report) {
  const engine = report.engine
  if (engine === undefined) return { requested: 'unknown', actual: 'none', nativeFiles: 0, fallback: {}, fallbackTotal: 0 }
  const fallback = { ...engine.fallback }
  let fallbackTotal = 0
  for (const value of Object.values(fallback)) fallbackTotal += value
  return {
    requested: engine.requested,
    actual: engine.actual,
    nativeFiles: engine.nativeFiles,
    declined: fallback.declined ?? 0,
    fallback,
    fallbackTotal,
  }
}

function reportMetrics(report) {
  const engine = engineSummary(report)
  return {
    filesIndexed: report.filesIndexed,
    filesReused: report.filesReused,
    filesSkipped: report.filesSkipped,
    filesMinified: report.filesMinified,
    nodeCount: report.nodeCount,
    edgeCount: report.edgeCount,
    unresolvedCount: report.unresolvedCount,
    unresolvedLikelyInternalCount: report.unresolvedLikelyInternalCount,
    languages: report.languages,
    partial: report.partial,
    engine,
  }
}

async function indexOnce(fixture, fsPort, storeDir, engine) {
  const target = makeIndexTarget(fixture, storeDir)
  const started = performance.now()
  const report = await indexWorkspace(indexInput(target, engine, fsPort))
  const elapsedMs = performance.now() - started
  return {
    elapsedMs,
    report,
    target,
    databaseBytes: await fileSize(target.databasePath),
    cacheBytes: await fileSize(target.cachePath),
  }
}

async function runColdScenario(name, engine, fixture, fsPort, iterations) {
  for (let index = 0; index < WARMUP_RUNS; index++) {
    await indexOnce(fixture, fsPort, join(fixture.workspace, 'stores', name + '-warmup-' + index), engine)
  }
  const memory = createMemorySampler().start()
  const samples = []
  const databaseBytesSamples = []
  let primary = null
  let last = null
  for (let index = 0; index < iterations; index++) {
    const storeDir = join(fixture.workspace, 'stores', name + '-' + index)
    collectGarbage()
    const run = await indexOnce(fixture, fsPort, storeDir, engine)
    samples.push(run.elapsedMs)
    databaseBytesSamples.push(run.databaseBytes)
    last = run
    if (index === 0) primary = run
  }
  const peak = memory.stop()
  const metrics = reportMetrics(last.report)
  return {
    scenario: {
      timing: { ...timingSummary(samples), warmupRuns: WARMUP_RUNS },
      memory: peak,
      databaseBytes: last.databaseBytes,
      databaseBytesSamples,
      cacheBytes: last.cacheBytes,
      engine: metrics.engine,
      metrics,
    },
    primary,
  }
}

async function runWarmScenario(fsPort, primary, iterations) {
  for (let index = 0; index < WARMUP_RUNS; index++) {
    await indexWorkspace(indexInput(primary.target, 'rust', fsPort))
  }
  const memory = createMemorySampler().start()
  const samples = []
  const databaseBytesSamples = []
  let last = null
  for (let index = 0; index < iterations; index++) {
    collectGarbage()
    const started = performance.now()
    const report = await indexWorkspace(indexInput(primary.target, 'rust', fsPort))
    const elapsedMs = performance.now() - started
    const databaseBytes = await fileSize(primary.target.databasePath)
    samples.push(elapsedMs)
    databaseBytesSamples.push(databaseBytes)
    last = { report, databaseBytes, cacheBytes: await fileSize(primary.target.cachePath) }
  }
  const peak = memory.stop()
  const metrics = reportMetrics(last.report)
  return {
    timing: { ...timingSummary(samples), warmupRuns: WARMUP_RUNS },
    memory: peak,
    databaseBytes: last.databaseBytes,
    databaseBytesSamples,
    cacheBytes: last.cacheBytes,
    engine: metrics.engine,
    metrics,
  }
}

function buildQuerySet(scope, plan) {
  const symbols = plan.symbols
  function request(body) {
    return { scope, ...body }
  }
  return [
    { name: 'status.freshness', request: request({ operation: 'status' }) },
    { name: 'search.selective', request: request({ operation: 'search', query: symbols.hub, limit: 50 }) },
    { name: 'search.broad', request: request({ operation: 'search', query: 'Unit', limit: 500 }) },
    { name: 'node.hub', request: request({ operation: 'node', symbol: symbols.hub, limit: 100 }) },
    { name: 'callers.hub', request: request({ operation: 'callers', symbol: symbols.hub, limit: 100 }) },
    { name: 'callees.chain', request: request({ operation: 'callees', symbol: symbols.chainFunction, limit: 50 }) },
    { name: 'impact.hub', request: request({ operation: 'impact', symbol: symbols.hub, depth: 2, limit: 100 }) },
    { name: 'tests.hub', request: request({ operation: 'tests', symbol: symbols.hub, depth: 2, limit: 50 }) },
    { name: 'explain.hub', request: request({ operation: 'explain', symbol: symbols.hub, depth: 2, limit: 20 }) },
    { name: 'trace.unit', request: request({ operation: 'trace', from: symbols.chainFunction, to: symbols.hub, maxDepth: 4, maxPaths: 3 }) },
    { name: 'outline.file', request: request({ operation: 'outline', file: symbols.outlineFile, root: 'web', limit: 100 }) },
    { name: 'files.pattern', request: request({ operation: 'files', pattern: '**/units/*.ts', root: 'web', limit: 500 }) },
    { name: 'unresolved.page', request: request({ operation: 'unresolved', limit: 200 }) },
    { name: 'overview.graph', request: request({ operation: 'overview', includeTests: true, limit: 20 }) },
    { name: 'config.keys', request: request({ operation: 'config', limit: 100 }) },
    { name: 'mapping.tables', request: request({ operation: 'mapping', limit: 100 }) },
  ]
}

function validateQuery(name, raw, plan) {
  const symbols = plan.symbols
  let ok = false
  let detail = ''
  if (name === 'status.freshness') {
    ok = raw.kind === 'status' && raw.fileCount === plan.totalCodeFiles
    detail = 'status fileCount must equal ' + plan.totalCodeFiles
  } else if (name === 'search.selective') {
    ok = raw.kind === 'search' && raw.total >= 1 && raw.nodes.some(node => node.name === symbols.hub)
    detail = 'selective search must find ' + symbols.hub
  } else if (name === 'search.broad') {
    ok = raw.kind === 'search' && raw.total > plan.webUnits
    detail = 'broad search total must exceed webUnits ' + plan.webUnits
  } else if (name === 'node.hub') {
    ok = raw.kind === 'node' && raw.node?.name === symbols.hub && raw.incoming.length > 0
    detail = 'node must resolve ' + symbols.hub + ' with incoming relations'
  } else if (name === 'callers.hub') {
    ok = raw.kind === 'callers' && raw.subject?.name === symbols.hub && raw.total > 0 && raw.relations.length > 0
    detail = 'callers must return resolved callers of ' + symbols.hub
  } else if (name === 'callees.chain') {
    ok = raw.kind === 'callees' && raw.subject?.name === symbols.chainFunction && raw.relations.length > 0
    detail = 'callees must resolve callees of ' + symbols.chainFunction
  } else if (name === 'impact.hub') {
    ok = raw.kind === 'impact' && raw.subject?.name === symbols.hub && raw.total > 0 && raw.entries.length > 0
    detail = 'impact must reach callers of ' + symbols.hub
  } else if (name === 'tests.hub') {
    ok = raw.kind === 'tests' && raw.subject?.name === symbols.hub && raw.total > 0 && raw.tests.length > 0
    detail = 'tests must reach indexed tests of ' + symbols.hub
  } else if (name === 'explain.hub') {
    ok = raw.kind === 'explain' && raw.subject?.name === symbols.hub && raw.callers.length > 0 && Array.isArray(raw.tests) && raw.tests.length > 0
    detail = 'explain must include callers and indexed tests of ' + symbols.hub
  } else if (name === 'trace.unit') {
    ok = raw.kind === 'trace' && raw.from?.name === symbols.chainFunction && raw.to?.name === symbols.hub && raw.paths.length > 0
    detail = 'trace must find a path from ' + symbols.chainFunction + ' to ' + symbols.hub
  } else if (name === 'outline.file') {
    ok = raw.kind === 'outline' && raw.nodes.length > 0 && raw.total >= raw.nodes.length && typeof raw.file === 'string' && raw.file.endsWith(symbols.outlineFile)
    detail = 'outline must return declarations of ' + symbols.outlineFile
  } else if (name === 'files.pattern') {
    ok = raw.kind === 'files' && raw.files.length > 0 && raw.total > 0 && raw.files.every(file => file.path.includes('/units/'))
    detail = 'files.pattern must list only unit files'
  } else if (name === 'unresolved.page') {
    ok = raw.kind === 'unresolved' && Array.isArray(raw.sites) && raw.total >= raw.sites.length && raw.total > 0
    detail = 'unresolved must report the fixture unresolved call sites'
  } else if (name === 'overview.graph') {
    ok = raw.kind === 'overview' && raw.files === plan.totalCodeFiles && raw.symbols > 0 && raw.modules.length > 0 && raw.hubs.length > 0
    detail = 'overview must cover ' + plan.totalCodeFiles + ' files, modules and hubs'
  } else if (name === 'config.keys') {
    ok = raw.kind === 'config' && raw.available === true && raw.keys.length > 0 && raw.totalKeys >= plan.javaUnits && raw.sources.length > 0
    detail = 'config must expose Spring keys, sources and bindings'
  } else if (name === 'mapping.tables') {
    ok = raw.kind === 'mapping' && raw.tables.length > 0 && raw.totalTables >= plan.javaUnits
    detail = 'mapping must expose JPA tables for the Java units'
  }
  return { ok, detail }
}

function summarizeResult(raw) {
  const counts = {}
  for (const key of Object.keys(raw).sort()) {
    const value = raw[key]
    if (Array.isArray(value)) counts[key] = value.length
    else if (typeof value === 'number' || typeof value === 'boolean') counts[key] = value
  }
  return {
    kind: raw.kind ?? null,
    fields: Object.keys(raw).sort(),
    counts,
    jsonBytes: Buffer.byteLength(JSON.stringify(raw)),
  }
}

function readTableRows(databasePath) {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const tableRows = new Map()
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all()
    for (const table of tables) {
      const name = String(table.name)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
      const sql = String(table.sql ?? '')
      const virtual = /^CREATE\s+VIRTUAL\s+TABLE/i.test(sql)
      let rows = 0
      try {
        rows = Number(db.prepare('SELECT COUNT(*) AS c FROM "' + name + '"').get().c)
      } catch {
        rows = 0
      }
      tableRows.set(name, { rows, virtual })
    }
    return tableRows
  } finally {
    db.close()
  }
}

function cloneParam(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array)) return { ...value }
  return value
}

class TracedGraphPool extends GraphPool {
  constructor() {
    super(4)
    this.calls = []
    this.traceEnabled = false
  }

  acquireTarget(target) {
    const raw = super.acquireTarget(target)
    if (!this.traceEnabled) return raw
    const calls = this.calls
    return new Proxy(raw, {
      get(database, property) {
        if (property === 'prepare') {
          return sql => {
            const statement = database.prepare(sql)
            return new Proxy(statement, {
              get(handle, method) {
                if (method === 'all' || method === 'get' || method === 'iterate' || method === 'run') {
                  return (...params) => {
                    if (calls.length < 100000) calls.push({ sql, params: params.map(cloneParam) })
                    return handle[method](...params)
                  }
                }
                const value = Reflect.get(handle, method, handle)
                return typeof value === 'function' ? value.bind(handle) : value
              },
            })
          }
        }
        const value = Reflect.get(database, property, database)
        return typeof value === 'function' ? value.bind(database) : value
      },
    })
  }
}

function analyzeCalls(databasePath, calls, tableRows) {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  const tablesScanned = new Set()
  const fullScanPlans = new Set()
  const planErrors = []
  let fullScanSteps = 0
  let estimatedScanRows = 0
  try {
    for (const call of calls) {
      let rows
      try {
        rows = db.prepare('EXPLAIN QUERY PLAN ' + call.sql).all(...call.params)
      } catch (error) {
        planErrors.push(String(error?.message ?? error))
        continue
      }
      for (const row of rows) {
        const detail = String(row.detail ?? '')
        const match = /^SCAN\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(detail)
        if (match === null) continue
        const info = tableRows.get(match[1])
        if (info === undefined || info.virtual) continue
        fullScanSteps++
        tablesScanned.add(match[1])
        estimatedScanRows += info.rows
        fullScanPlans.add(detail)
      }
    }
  } finally {
    db.close()
  }
  return {
    statements: calls.length,
    uniqueStatements: new Set(calls.map(call => call.sql)).size,
    fullScanSteps,
    tablesScanned: [...tablesScanned].sort(),
    estimatedScanRows,
    fullScanPlans: [...fullScanPlans].sort(),
    planErrors,
  }
}

async function traceQuery(databasePath, request, tableRows) {
  const pool = new TracedGraphPool()
  pool.traceEnabled = true
  try {
    const result = await runStoreQuery(pool, STORE_CONFIG, request)
    return { result, scan: analyzeCalls(databasePath, pool.calls.slice(), tableRows) }
  } finally {
    pool.close()
  }
}

async function runQueryPhase(primaryTarget, fixture, options) {
  const pool = new GraphPool(4)
  const entries = buildQuerySet(primaryTarget.scope, fixture.plan)
  for (const entry of entries) await runStoreQuery(pool, STORE_CONFIG, entry.request)
  const samples = new Map(entries.map(entry => [entry.name, []]))
  const memory = createMemorySampler().start()
  for (let round = 0; round < options.queryIterations; round++) {
    collectGarbage()
    for (const entry of entries) {
      const started = performance.now()
      await runStoreQuery(pool, STORE_CONFIG, entry.request)
      const elapsedMs = performance.now() - started
      samples.get(entry.name).push(elapsedMs)
    }
  }
  const peak = memory.stop()
  pool.close()

  const tableRows = readTableRows(primaryTarget.databasePath)
  const queries = []
  for (const entry of entries) {
    const traced = await traceQuery(primaryTarget.databasePath, entry.request, tableRows)
    const validation = validateQuery(entry.name, traced.result, fixture.plan)
    if (!validation.ok) throw new Error('benchmark query ' + entry.name + ' returned an unexpected shape: ' + validation.detail)
    queries.push({
      name: entry.name,
      operation: entry.request.operation,
      timing: timingSummary(samples.get(entry.name)),
      result: { ...summarizeResult(traced.result), validated: validation.detail },
      scan: traced.scan,
    })
  }
  return {
    timing: { queries: queries.length, iterations: options.queryIterations },
    memory: peak,
    scanMethod: 'EXPLAIN QUERY PLAN plus SQLite table row counts: estimatedScanRows sums table rows for every plan step whose detail starts with SCAN <real table>; SEARCH index lookups, virtual FTS tables and subqueries contribute zero. This is a repeatable plan-derived proxy, not sqlite3_stmt_status.',
    queries,
  }
}

function simplifyUrl(url) {
  if (!url) return ''
  if (url.startsWith('file:')) {
    try {
      return relative(REPO_ROOT, fileURLToPath(url)).split(sep).join('/')
    } catch {
      return url
    }
  }
  return url
}

function categoryFor(url, functionName) {
  if (url.startsWith('packages/tree-sitter/lib/')) {
    const file = url.slice('packages/tree-sitter/lib/'.length)
    if (file === 'rust-engine.js') return 'native-bridge (rust-engine.js)'
    if (file === 'extract.js' || file === 'languages.js' || file === 'vue.js') return 'js-extract'
    if (file === 'resolve.js' || file === 'workspace-files.js' || file === 'workspace-packages.js' || file === 'tsconfig-paths.js') return 'resolve'
    if (file === 'schema-v5.js' || file === 'graph-io.js') return 'db-write (schema/graph-io)'
    if (file.startsWith('mybatis') || file.startsWith('sql-')) return 'mybatis-sql'
    if (file.startsWith('spring-config')) return 'spring-config'
    if (file === 'cache.js') return 'parse-cache'
    if (file === 'walk.js' || file === 'minified.js' || file === 'gitignore.js') return 'walk-orchestration'
    if (file === 'workspace-index.js') return 'index-orchestration'
    return 'tree-sitter:' + file
  }
  if (url.startsWith('packages/sqlite/lib/')) return 'sqlite'
  if (url.startsWith('packages/service/lib/')) return 'service'
  if (url.startsWith('node:')) return 'node-runtime'
  if (url.startsWith('wasm://')) return 'wasm-guest (tree-sitter WAT)'
  if (url.includes('web-tree-sitter')) return 'wasm-host (web-tree-sitter)'
  if (url.includes('node_modules/')) return 'dependencies'
  if (functionName === '(idle)') return 'idle'
  if (functionName === '(program)') return 'v8-program'
  if (functionName === '(garbage collector)') return 'v8-gc'
  if (url === '' || url === 'native') return 'native-or-v8-unattributed'
  return 'other'
}

function summarizeProfile(profile) {
  const nodes = profile.nodes ?? []
  let totalSamples = 0
  const rawCategories = new Map()
  const rawFunctions = new Map()
  for (const node of nodes) {
    const hits = node.hitCount ?? 0
    if (hits <= 0) continue
    totalSamples += hits
    const frame = node.callFrame ?? {}
    const url = simplifyUrl(frame.url ?? '')
    const functionName = frame.functionName || '(anonymous)'
    const category = categoryFor(url, functionName)
    rawCategories.set(category, (rawCategories.get(category) ?? 0) + hits)
    const key = functionName + '\t' + url + '\t' + String((frame.lineNumber ?? 0) + 1)
    const existing = rawFunctions.get(key)
    if (existing === undefined) rawFunctions.set(key, { functionName, url, line: (frame.lineNumber ?? 0) + 1, hits })
    else existing.hits += hits
  }
  const durationMs = ((profile.endTime ?? 0) - (profile.startTime ?? 0)) / 1000
  const msPerSample = totalSamples === 0 ? 0 : durationMs / totalSamples
  const categories = [...rawCategories.entries()].map(([name, hits]) => ({
    name,
    selfSamples: hits,
    selfMs: round3(hits * msPerSample),
    selfPercent: totalSamples === 0 ? 0 : round3(hits * 100 / totalSamples),
  })).sort((left, right) => right.selfSamples - left.selfSamples)
  const topFunctions = [...rawFunctions.values()]
    .sort((left, right) => right.hits - left.hits)
    .slice(0, 24)
    .map(entry => ({ ...entry, selfSamples: entry.hits, selfMs: round3(entry.hits * msPerSample), selfPercent: totalSamples === 0 ? 0 : round3(entry.hits * 100 / totalSamples), hits: undefined }))
  return {
    samples: totalSamples,
    durationMs: round3(durationMs),
    msPerSample: round3(msPerSample),
    note: 'V8 CPU profiler self samples (not inclusive). Native addon work generally appears as native-bridge or native/v8-unattributed frames; use it as attribution evidence, not exact native instruction time.',
    categories,
    topFunctions,
  }
}

function postInspector(session, method, params = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    session.post(method, params, (error, result) => {
      if (error) rejectPromise(error)
      else resolvePromise(result)
    })
  })
}

async function profileIndex(label, engine, fixture, fsPort) {
  const storeDir = join(fixture.workspace, 'stores', 'profile-' + label)
  const target = makeIndexTarget(fixture, storeDir)
  const session = new Session()
  session.connect()
  try {
    await postInspector(session, 'Profiler.enable')
    await postInspector(session, 'Profiler.setSamplingInterval', { interval: 1000 })
    await postInspector(session, 'Profiler.start')
    const started = performance.now()
    const report = await indexWorkspace(indexInput(target, engine, fsPort))
    const elapsedMs = performance.now() - started
    const stopped = await postInspector(session, 'Profiler.stop')
    return {
      engine,
      elapsedMs: round3(elapsedMs),
      metrics: reportMetrics(report),
      profile: summarizeProfile(stopped.profile),
    }
  } finally {
    session.disconnect()
  }
}

function closePercent(current, baseline) {
  return baseline === 0 ? (current === 0 ? 0 : null) : round3((current - baseline) * 100 / baseline)
}

function compareReports(current, baseline, threshold) {
  const regressions = []
  const warnings = []
  const improvements = []
  const percentThreshold = round3(threshold * 100)
  if (baseline.fixture?.digest !== current.fixture.digest) {
    return {
      status: 'skipped',
      reason: 'fixture-digest-mismatch',
      thresholdPercent: percentThreshold,
      baselineDigest: baseline.fixture?.digest ?? null,
      currentDigest: current.fixture.digest,
      regressions: [],
      warnings: [],
      improvements: [],
    }
  }
  const baseEnv = baseline.environment ?? {}
  const env = current.environment
  if (baseEnv.platform !== env.platform || baseEnv.arch !== env.arch || baseEnv.nodeMajor !== env.nodeMajor) {
    return {
      status: 'skipped',
      reason: 'environment-mismatch',
      thresholdPercent: percentThreshold,
      baselineEnvironment: { platform: baseEnv.platform, arch: baseEnv.arch, nodeMajor: baseEnv.nodeMajor },
      currentEnvironment: { platform: env.platform, arch: env.arch, nodeMajor: env.nodeMajor },
      regressions: [],
      warnings: [],
      improvements: [],
    }
  }
  let comparedMetrics = 0
  function compareTiming(scopeName, currentTiming, baselineTiming, hard) {
    if (!currentTiming || !baselineTiming) return
    const p50Change = typeof baselineTiming.p50Ms === 'number' && typeof currentTiming.p50Ms === 'number'
      ? closePercent(currentTiming.p50Ms, baselineTiming.p50Ms)
      : null
    for (const metric of ['p50Ms', 'p95Ms']) {
      const before = baselineTiming[metric]
      const after = currentTiming[metric]
      if (typeof before !== 'number' || typeof after !== 'number') continue
      comparedMetrics++
      const changePercent = closePercent(after, before)
      const entry = { metric: scopeName + '.' + metric, baseline: before, current: after, changePercent }
      if (changePercent !== null && changePercent > percentThreshold) {
        // A sustained slowdown moves the median as well as the tail. A p95-only spike is kept as
        // an explicit tail warning: on a shared/CI host one preempted sample can cross 20% even
        // with warmups and inter-sample GC, and must not fail the build without median evidence.
        const sustained = metric === 'p50Ms' || (p50Change !== null && p50Change > percentThreshold)
        if (hard && sustained) regressions.push(entry)
        else warnings.push({ ...entry, tailOnly: true, confirmedByP50: false })
      } else if (changePercent !== null && changePercent < -percentThreshold) improvements.push(entry)
    }
  }
  function compareHardMetric(scopeName, metric, before, after) {
    if (typeof before !== 'number' || typeof after !== 'number') return
    comparedMetrics++
    const changePercent = closePercent(after, before)
    const entry = { metric: scopeName + '.' + metric, baseline: before, current: after, changePercent }
    if (changePercent !== null && changePercent > percentThreshold) regressions.push(entry)
    else if (changePercent !== null && changePercent < -percentThreshold) improvements.push(entry)
  }
  function compareMemory(scopeName, currentMemory, baselineMemory) {
    if (!currentMemory || !baselineMemory) return
    for (const metric of ['peakHeapUsedBytes', 'peakRssBytes']) {
      const before = baselineMemory[metric]
      const after = currentMemory[metric]
      if (typeof before !== 'number' || typeof after !== 'number' || before <= 0) continue
      comparedMetrics++
      const changePercent = closePercent(after, before)
      const entry = { metric: scopeName + '.' + metric, baseline: before, current: after, changePercent }
      if (changePercent !== null && changePercent > percentThreshold) warnings.push(entry)
    }
  }
  for (const scenarioName of Object.keys(current.scenarios)) {
    const currentScenario = current.scenarios[scenarioName]
    const baselineScenario = baseline.scenarios?.[scenarioName]
    if (!currentScenario || !baselineScenario) continue
    compareTiming('scenarios.' + scenarioName + '.timing', currentScenario.timing, baselineScenario.timing, true)
    compareHardMetric('scenarios.' + scenarioName, 'databaseBytes', baselineScenario.databaseBytes, currentScenario.databaseBytes)
    compareMemory('scenarios.' + scenarioName + '.memory', currentScenario.memory, baselineScenario.memory)
    const beforeEngine = baselineScenario.metrics?.engine
    const afterEngine = currentScenario.metrics?.engine
    if (beforeEngine && afterEngine) {
      if (beforeEngine.nativeFiles > 0) {
        comparedMetrics++
        const drop = (beforeEngine.nativeFiles - afterEngine.nativeFiles) * 100 / beforeEngine.nativeFiles
        if (drop > percentThreshold) {
          regressions.push({ metric: 'scenarios.' + scenarioName + '.metrics.engine.nativeFiles', baseline: beforeEngine.nativeFiles, current: afterEngine.nativeFiles, changePercent: round3(-drop) })
        }
      }
      const beforeFallback = beforeEngine.fallback ?? {}
      const afterFallback = afterEngine.fallback ?? {}
      for (const key of Object.keys(afterFallback)) {
        const before = beforeFallback[key] ?? 0
        const after = afterFallback[key] ?? 0
        comparedMetrics++
        if (after > 0 && (before === 0 || (after - before) * 100 / before > percentThreshold)) {
          regressions.push({ metric: 'scenarios.' + scenarioName + '.metrics.engine.fallback.' + key, baseline: before, current: after, changePercent: closePercent(after, before) })
        }
      }
      if (scenarioName === 'warmNative' && beforeEngine.actual === 'none' && afterEngine.actual !== 'none') {
        regressions.push({ metric: 'scenarios.' + scenarioName + '.metrics.engine.actual', baseline: beforeEngine.actual, current: afterEngine.actual, changePercent: null })
      }
    }
    if (scenarioName === 'warmNative') {
      const beforeReuse = baselineScenario.metrics?.filesReused
      const afterReuse = currentScenario.metrics?.filesReused
      if (typeof beforeReuse === 'number' && typeof afterReuse === 'number' && beforeReuse > 0) {
        comparedMetrics++
        const drop = (beforeReuse - afterReuse) * 100 / beforeReuse
        if (drop > percentThreshold) {
          regressions.push({ metric: 'scenarios.' + scenarioName + '.metrics.filesReused', baseline: beforeReuse, current: afterReuse, changePercent: round3(-drop) })
        }
      }
    }
  }
  for (const query of current.queries) {
    const before = baseline.queries?.find(entry => entry.name === query.name)
    if (!before) {
      warnings.push({ metric: 'queries.' + query.name, baseline: null, current: query.timing.p50Ms, changePercent: null })
      continue
    }
    compareTiming('queries.' + query.name + '.timing', query.timing, before.timing, true)
    const beforeRows = before.scan?.estimatedScanRows
    const afterRows = query.scan?.estimatedScanRows
    if (typeof beforeRows === 'number' && typeof afterRows === 'number') {
      comparedMetrics++
      const changePercent = closePercent(afterRows, beforeRows)
      const entry = { metric: 'queries.' + query.name + '.scan.estimatedScanRows', baseline: beforeRows, current: afterRows, changePercent }
      if (afterRows > beforeRows && (beforeRows === 0 || changePercent > percentThreshold)) regressions.push(entry)
      else if (changePercent !== null && changePercent < -percentThreshold) improvements.push(entry)
    }
  }
  return {
    status: regressions.length > 0 ? 'regressed' : warnings.length > 0 ? 'warnings' : 'passed',
    thresholdPercent: percentThreshold,
    timingGate: 'p50 regression > threshold is hard; p95 regression is hard only when p50 regresses too, otherwise it is an explicit tailOnly warning (shared-host scheduler/GC noise)',
    comparedMetrics,
    baselineEnvironment: {
      platform: baseEnv.platform,
      arch: baseEnv.arch,
      node: baseEnv.node,
      cpuModel: baseEnv.cpuModel,
    },
    baselineTimestamp: baseline.environment?.timestamp ?? null,
    regressions,
    warnings,
    improvements,
  }
}

function printSummary(report) {
  console.error('R18 bench fixture=' + report.fixture.id + ' digest=' + report.fixture.digest.slice(0, 12) + ' files=' + report.fixture.plan.totalCodeFiles)
  console.error('environment: ' + report.environment.platform + '-' + report.environment.arch + ' node ' + report.environment.node + ' cpu ' + report.environment.cpuModel + ' x' + report.environment.cpuCount)
  for (const [name, scenario] of Object.entries(report.scenarios)) {
    const engine = scenario.metrics.engine
    console.error('  ' + name + ': p50=' + scenario.timing.p50Ms + 'ms p95=' + scenario.timing.p95Ms + 'ms nativeFiles=' + engine.nativeFiles + ' declined=' + engine.declined + ' fallback=' + engine.fallbackTotal + ' reused=' + scenario.metrics.filesReused + '/' + scenario.metrics.filesIndexed + ' db=' + scenario.databaseBytes + 'B heapPeak=' + scenario.memory.peakHeapUsedBytes + ' rssPeak=' + scenario.memory.peakRssBytes)
  }
  for (const query of report.queries) {
    console.error('  query ' + query.name + ': p50=' + query.timing.p50Ms + 'ms p95=' + query.timing.p95Ms + 'ms scanRows=' + query.scan.estimatedScanRows + ' statements=' + query.scan.statements)
  }
  console.error('  whole-process memory: heapPeak=' + report.memory.peakHeapUsedBytes + ' rssPeak=' + report.memory.peakRssBytes + ' resourceUsageMaxRss=' + report.memory.resourceUsageMaxRssBytes)
  const baseline = report.baseline
  if (baseline === undefined) {
    console.error('baseline: not compared (--no-compare)')
  } else if (baseline.status === 'skipped') {
    console.error('baseline: skipped (' + baseline.reason + ')')
  } else {
    console.error('baseline: ' + baseline.status + ' compared=' + baseline.comparedMetrics + ' regressions=' + baseline.regressions.length + ' warnings=' + baseline.warnings.length + ' threshold=' + baseline.thresholdPercent + '%')
    for (const entry of baseline.regressions) console.error('  REGRESSION ' + entry.metric + ': ' + entry.baseline + ' -> ' + entry.current + ' (' + entry.changePercent + '%)')
    for (const entry of baseline.warnings) console.error('  WARNING ' + entry.metric + ': ' + entry.baseline + ' -> ' + entry.current + ' (' + entry.changePercent + '%)')
  }
  if (report.profile) {
    console.error('profile: native samples=' + report.profile.native.profile.samples + ', js samples=' + report.profile.js.profile.samples)
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }
  const overallSampler = createMemorySampler().start()
  const fixture = await createBenchFixture({ files: options.files })
  let keepFixture = false
  try {
    const fsPort = nodeFsPort
    const coldNative = await runColdScenario('coldNative', 'rust', fixture, fsPort, options.indexIterations)
    const warmNative = await runWarmScenario(fsPort, coldNative.primary, options.indexIterations)
    const coldJs = await runColdScenario('coldJs', 'js', fixture, fsPort, options.indexIterations)
    const queryPhase = await runQueryPhase(coldNative.primary.target, fixture, options)
    const profile = options.profile
      ? {
          native: await profileIndex('native', 'rust', fixture, fsPort),
          js: await profileIndex('js', 'js', fixture, fsPort),
        }
      : undefined
    const memory = overallSampler.stop()
    memory.resourceUsageMaxRssBytes = process.resourceUsage().maxRSS * 1024

    const report = {
      schemaVersion: 1,
      tool: 'structgraph-r18-bench',
      generatedAt: new Date().toISOString(),
      environment: environmentInfo(),
      invocation: {
        files: options.files,
        indexIterations: options.indexIterations,
        warmupRunsPerIndexScenario: WARMUP_RUNS,
        gcBetweenTimedIterations: GC_BETWEEN_SAMPLES,
        queryIterations: options.queryIterations,
        threshold: options.threshold,
        profile: options.profile,
      },
      fixture: {
        id: fixture.id,
        digest: fixture.digest,
        plan: fixture.plan,
      },
      scenarios: {
        coldNative: coldNative.scenario,
        warmNative,
        coldJs: coldJs.scenario,
      },
      queries: queryPhase.queries,
      queryMemory: queryPhase.memory,
      scanMethod: queryPhase.scanMethod,
      memory,
      ...(profile ? { profile } : {}),
    }

    let baselineRecord = null
    if (!options.noCompare) {
      const baselinePath = options.baselinePath ?? DEFAULT_BASELINE
      if (existsSync(baselinePath)) {
        baselineRecord = JSON.parse(readFileSync(baselinePath, 'utf8'))
        report.baseline = {
          path: baselinePath,
          ...compareReports(report, baselineRecord, options.threshold),
        }
      } else if (options.baselinePath !== null) {
        throw new Error('explicit baseline does not exist: ' + baselinePath)
      } else {
        report.baseline = { path: baselinePath, status: 'skipped', reason: 'no-baseline', thresholdPercent: round3(options.threshold * 100) }
      }
    }

    if (options.saveBaseline) {
      const destination = options.saveBaselinePath ?? options.baselinePath ?? DEFAULT_BASELINE
      await mkdir(dirname(destination), { recursive: true })
      const saved = { ...report }
      delete saved.baseline
      await writeFile(destination, JSON.stringify(saved, null, 2) + '\n', 'utf8')
      console.error('saved baseline: ' + destination)
    }
    if (options.jsonOut !== null) {
      await mkdir(dirname(options.jsonOut), { recursive: true })
      await writeFile(options.jsonOut, JSON.stringify(report, null, 2) + '\n', 'utf8')
    }

    printSummary(report)
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    if (report.baseline?.status === 'regressed') process.exitCode = 2

    if (options.keepFixture) {
      keepFixture = true
      console.error('fixture retained at ' + fixture.workspace)
    }
  } finally {
    if (!keepFixture) await fixture.cleanup()
  }
}

await main().catch(error => {
  console.error('bench failed: ' + (error?.stack ?? error))
  process.exitCode = 1
})
