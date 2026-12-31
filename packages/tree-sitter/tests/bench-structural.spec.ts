/**
 * R18 structural performance guards. These assertions deliberately contain no wall-clock
 * thresholds: they check accounting, cache reuse, SQLite query plans and output budgets,
 * which are deterministic enough for the ordinary test suite.
 */
import { readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import {
  normalizeRootPath,
  rootId,
  rootLabels,
  scopeForRoots,
  workspaceGraphPaths,
  type CodegraphRequest,
  type CodegraphScope,
} from '@jktantan/dsh-plugin-codegraph-service'
import { GraphPool, type QueryTarget } from '../../sqlite/src/database.ts'
import { runStoreQuery } from '../../sqlite/src/run.ts'
import { applyOutputBudget, OUTPUT_BUDGET_JSON_CHARS, OUTPUT_BUDGET_RENDER_CHARS } from '../../tool/src/output-budget.ts'
import { toSymbol } from '../../tool/src/projection.ts'
import { renderCodegraph } from '../../tool/src/render.ts'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { indexWorkspace } from '../src/workspace-index.ts'
import type { WalkConfig } from '../src/walk.ts'
import { createBenchFixture, type BenchFixture, type BenchFixturePlan } from '../../../scripts/bench/fixture.mjs'

type Any = Record<string, any>

const FILES = 100
const STORE_CONFIG = { maxTraversalNodes: 20_000, maxStalenessChecks: 2_000 } as const

function hasNativeAddon(): boolean {
  const directory = fileURLToPath(new URL('../../../crates/indexer-rust/artifacts/', import.meta.url))
  try {
    return readdirSync(directory).some(name => name.endsWith('.node'))
  } catch {
    return false
  }
}

const nativeAddonPresent = hasNativeAddon()
const indexedEngine: 'rust' | 'js' = nativeAddonPresent ? 'rust' : 'js'

interface RecordedSql { readonly sql: string; readonly params: readonly unknown[] }
interface TableRows { readonly rows: number; readonly virtual: boolean }
interface ScanReport {
  readonly statements: number
  readonly uniqueStatements: number
  readonly fullScanSteps: number
  readonly tablesScanned: readonly string[]
  readonly estimatedScanRows: number
  readonly fullScanPlans: readonly string[]
  readonly planErrors: readonly string[]
}

function cloneParam(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array)) {
    return { ...(value as Record<string, unknown>) }
  }
  return value
}

/** Record every executed SQL statement, then its EXPLAIN QUERY PLAN is analysed after the query. */
class TracedGraphPool extends GraphPool {
  readonly calls: RecordedSql[] = []
  traceEnabled = false

  override acquireTarget(target: QueryTarget): DatabaseSync {
    const database = super.acquireTarget(target)
    if (!this.traceEnabled) return database
    const calls = this.calls
    return new Proxy(database as unknown as Record<PropertyKey, unknown>, {
      get(db, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            const statement = database.prepare(sql)
            return new Proxy(statement as unknown as Record<PropertyKey, unknown>, {
              get(handle, method) {
                const member = Reflect.get(handle, method, handle) as unknown
                if ((method === 'all' || method === 'get' || method === 'iterate' || method === 'run') && typeof member === 'function') {
                  return (...params: unknown[]) => {
                    if (calls.length < 100_000) calls.push({ sql, params: params.map(cloneParam) })
                    return (member as (...args: unknown[]) => unknown).apply(handle, params)
                  }
                }
                return typeof member === 'function' ? (member as (...args: unknown[]) => unknown).bind(handle) : member
              },
            })
          }
        }
        const value = Reflect.get(db, property, db) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(database) : value
      },
    }) as unknown as DatabaseSync
  }
}

function readTableRows(path: string): Map<string, TableRows> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = new Map<string, TableRows>()
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown; sql?: unknown }>
    for (const table of tables) {
      const name = String(table.name)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
      const virtual = /^CREATE\s+VIRTUAL\s+TABLE/i.test(String(table.sql ?? ''))
      let count = 0
      try {
        count = Number((db.prepare('SELECT COUNT(*) AS c FROM "' + name + '"').get() as { c?: unknown }).c)
      } catch {
        count = 0
      }
      rows.set(name, { rows: count, virtual })
    }
    return rows
  } finally {
    db.close()
  }
}

let ctx: Context | undefined
let fixture!: BenchFixture
let plan!: BenchFixturePlan
let scope!: CodegraphScope
let databasePath!: string
let cold!: Awaited<ReturnType<typeof indexWorkspace>>
let warm!: Awaited<ReturnType<typeof indexWorkspace>>
let tableRows!: Map<string, TableRows>

function tableRowCount(name: string): number {
  return tableRows.get(name)?.rows ?? 0
}

function analyzeCalls(calls: readonly RecordedSql[]): ScanReport {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  const tablesScanned = new Set<string>()
  const fullScanPlans = new Set<string>()
  const planErrors: string[] = []
  let fullScanSteps = 0
  let estimatedScanRows = 0
  try {
    for (const call of calls) {
      let rows: Array<{ detail?: unknown }>
      try {
        rows = db.prepare('EXPLAIN QUERY PLAN ' + call.sql).all(...(call.params as never[])) as Array<{ detail?: unknown }>
      } catch (error) {
        planErrors.push(String((error as { message?: unknown })?.message ?? error))
        continue
      }
      for (const row of rows) {
        const detail = String(row.detail ?? '')
        const match = /^SCAN\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(detail)
        if (match === null) continue
        const info = tableRows.get(match[1]!)
        if (info === undefined || info.virtual) continue
        fullScanSteps++
        tablesScanned.add(match[1]!)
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

async function trace(body: Record<string, unknown>): Promise<{ result: Any; scan: ScanReport }> {
  const pool = new TracedGraphPool(4)
  pool.traceEnabled = true
  try {
    const result = await runStoreQuery(pool, STORE_CONFIG, { scope, ...body } as unknown as CodegraphRequest)
    return { result: result as unknown as Any, scan: analyzeCalls(pool.calls.slice()) }
  } finally {
    pool.close()
  }
}

beforeAll(async () => {
  ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  fixture = await createBenchFixture({ files: FILES })
  plan = fixture.plan
  const paths = fixture.roots.map(root => normalizeRootPath(root.path))
  scope = scopeForRoots(paths, fixture.storeRoot)
  const refs = scope.roots.map(path => ({ rootId: rootId(path), path }))
  const labels = rootLabels(refs)
  const graphPaths = workspaceGraphPaths(fixture.storeRoot, scope.graphId)
  databasePath = graphPaths.database
  const config: WalkConfig = {
    exclude: ['node_modules', '.git', '.codegraph', '.structgraph'],
    respectGitignore: true,
    skipMinified: true,
    maxFileBytes: 2_000_000,
    maxFiles: 50_000,
    concurrency: 4,
    reuseParsedCache: true,
    cacheVerify: 'stat',
    engine: indexedEngine,
  }
  const input = {
    graphId: scope.graphId,
    storeDir: fixture.storeRoot,
    roots: scope.roots.map((path, position) => {
      const id = rootId(path)
      return { rootId: id, path, label: labels.get(id) ?? path, position }
    }),
    config,
    fs: ctx.fs as unknown as ParseCacheFileSystem,
  }
  cold = await indexWorkspace(input)
  warm = await indexWorkspace(input)
  tableRows = readTableRows(databasePath)
})

afterAll(async () => {
  try {
    await ctx?.fiber.dispose()
  } finally {
    await fixture?.cleanup()
  }
})

describe('R18 structural benchmark guards', () => {
  it.skipIf(!nativeAddonPresent)('healthy native addon extracts Java, TypeScript and JavaScript with zero fallback', () => {
    expect(cold.filesIndexed).toBe(plan.totalCodeFiles)
    expect(cold.filesReused).toBe(0)
    expect(cold.partial).toBe(false)
    expect(Object.fromEntries(cold.languages.map(entry => [entry.language, entry.fileCount]))).toEqual({
      java: plan.codeFiles.java,
      typescript: plan.codeFiles.typescript,
      javascript: plan.codeFiles.javascript,
    })
    expect(cold.engine).toMatchObject({
      requested: 'rust',
      actual: 'rust',
      nativeFiles: plan.totalCodeFiles,
      fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
  })

  it('second index reuses every unchanged extraction from the persistent parse cache', () => {
    expect(cold.filesReused).toBe(0)
    expect(warm.filesIndexed).toBe(plan.totalCodeFiles)
    expect(warm.filesReused).toBe(plan.totalCodeFiles)
    expect(warm.engine).toMatchObject({
      actual: 'none',
      nativeFiles: 0,
      fallback: { disabled: 0, unavailable: 0, callFailed: 0, invalidResponse: 0, declined: 0, unsupportedLanguage: 0 },
    })
    expect(warm.nodeCount).toBe(cold.nodeCount)
    expect(warm.edgeCount).toBe(cold.edgeCount)
    expect(warm.unresolvedCount).toBe(cold.unresolvedCount)
  })

  it('key query plans stay index-bounded without full scans of hot graph tables', async () => {
    const rootRows = tableRowCount('graph_roots')
    expect(rootRows).toBe(fixture.roots.length)
    const hotTables = ['nodes', 'edges', 'files', 'unresolved_refs', 'data_gaps', 'config_definitions', 'config_references', 'config_sources', 'config_gaps']

    const status = await trace({ operation: 'status' })
    expect(status.result.kind).toBe('status')
    expect(status.result.fileCount).toBe(plan.totalCodeFiles)
    expect(status.scan.planErrors).toEqual([])
    expect(status.scan.tablesScanned).toEqual(['files', 'graph_roots'])
    expect(status.scan.estimatedScanRows).toBeLessThanOrEqual(tableRowCount('files') + rootRows)
    const filePlans = status.scan.fullScanPlans.filter(planText => planText.startsWith('SCAN files'))
    expect(filePlans.length).toBeGreaterThan(0)
    expect(filePlans.every(planText => /USING (?:COVERING )?INDEX/.test(planText))).toBe(true)

    const selective = await trace({ operation: 'search', query: plan.symbols.hub, limit: 50 })
    expect(selective.result.kind).toBe('search')
    expect(selective.result.nodes.some((entry: Any) => entry.name === plan.symbols.hub)).toBe(true)
    expect(selective.scan.planErrors).toEqual([])
    expect(selective.scan.tablesScanned.filter(table => hotTables.includes(table))).toEqual([])
    expect(selective.scan.estimatedScanRows).toBeLessThanOrEqual(rootRows)

    const broad = await trace({ operation: 'search', query: 'Unit', limit: 500 })
    expect(broad.result.kind).toBe('search')
    expect(broad.result.total).toBeGreaterThan(plan.webUnits)
    expect(broad.scan.planErrors).toEqual([])
    expect(broad.scan.tablesScanned.filter(table => hotTables.includes(table))).toEqual([])
    expect(broad.scan.estimatedScanRows).toBeLessThanOrEqual(rootRows)

    const node = await trace({ operation: 'node', symbol: plan.symbols.hub, limit: 100 })
    expect(node.result.kind).toBe('node')
    expect(node.result.node?.name).toBe(plan.symbols.hub)
    expect(node.result.incoming.length).toBeGreaterThan(0)
    expect(node.scan.planErrors).toEqual([])
    expect(node.scan.tablesScanned.filter(table => hotTables.includes(table))).toEqual([])
    expect(node.scan.estimatedScanRows).toBeLessThanOrEqual(rootRows)

    const callers = await trace({ operation: 'callers', symbol: plan.symbols.hub, limit: 100 })
    expect(callers.result.kind).toBe('callers')
    expect(callers.result.subject?.name).toBe(plan.symbols.hub)
    expect(callers.result.total).toBeGreaterThan(0)
    expect(callers.result.relations.length).toBeGreaterThan(0)
    expect(callers.scan.planErrors).toEqual([])
    expect(callers.scan.tablesScanned.filter(table => hotTables.includes(table))).toEqual([])
    expect(callers.scan.estimatedScanRows).toBeLessThanOrEqual(rootRows)

    const callees = await trace({ operation: 'callees', symbol: plan.symbols.chainFunction, limit: 50 })
    expect(callees.result.kind).toBe('callees')
    expect(callees.result.subject?.name).toBe(plan.symbols.chainFunction)
    expect(callees.result.relations.length).toBeGreaterThan(0)
    expect(callees.scan.planErrors).toEqual([])
    expect(callees.scan.tablesScanned.filter(table => hotTables.includes(table))).toEqual([])
    expect(callees.scan.estimatedScanRows).toBeLessThanOrEqual(rootRows)

    for (const [operation, body, check] of [
      ['impact', { operation: 'impact', symbol: plan.symbols.hub, depth: 2, limit: 100 }, (result: Any) => result.entries.length > 0],
      ['tests', { operation: 'tests', symbol: plan.symbols.hub, depth: 2, limit: 50 }, (result: Any) => result.tests.length > 0],
      ['explain', { operation: 'explain', symbol: plan.symbols.hub, depth: 2, limit: 20 }, (result: Any) => result.callers.length > 0 && result.tests.length > 0],
      ['trace', { operation: 'trace', from: plan.symbols.chainFunction, to: plan.symbols.hub, maxDepth: 4, maxPaths: 3 }, (result: Any) => result.paths.length > 0],
      ['outline', { operation: 'outline', file: plan.symbols.outlineFile, root: 'web', limit: 100 }, (result: Any) => result.nodes.length > 0],
      ['unresolved', { operation: 'unresolved', limit: 200 }, (result: Any) => result.sites.length > 0],
      ['files', { operation: 'files', pattern: '**/units/*.ts', root: 'web', limit: 500 }, (result: Any) => result.files.length > 0],
    ] as Array<[string, Record<string, unknown>, (result: Any) => boolean]>) {
      const traced = await trace(body)
      expect(traced.result.kind, operation).toBe(operation)
      expect(check(traced.result), operation).toBe(true)
      expect(traced.scan.planErrors, operation).toEqual([])
      expect(traced.scan.tablesScanned.filter(table => hotTables.includes(table)), operation).toEqual([])
      expect(traced.scan.estimatedScanRows, operation).toBeLessThanOrEqual(rootRows)
    }

    const config = await trace({ operation: 'config', limit: 100 })
    expect(config.result.kind).toBe('config')
    expect(config.result.available).toBe(true)
    expect(config.result.keys.length).toBeGreaterThan(0)
    expect(config.result.totalKeys).toBeGreaterThanOrEqual(config.result.keys.length)
    expect(config.result.totalKeys).toBeGreaterThanOrEqual(plan.javaUnits)
    expect(config.scan.planErrors).toEqual([])
    expect(config.scan.tablesScanned.filter(table => table !== 'graph_roots' && !table.startsWith('config_'))).toEqual([])
    const configRows = ['config_definitions', 'config_gaps', 'config_references', 'config_sources'].reduce((sum, table) => sum + tableRowCount(table), 0)
    expect(config.scan.estimatedScanRows).toBeLessThanOrEqual(configRows + rootRows)

    const mapping = await trace({ operation: 'mapping', limit: 100 })
    expect(mapping.result.kind).toBe('mapping')
    expect(mapping.result.tables.length).toBeGreaterThan(0)
    expect(mapping.result.totalTables).toBeGreaterThanOrEqual(plan.javaUnits)
    expect(mapping.scan.planErrors).toEqual([])
    expect(mapping.scan.tablesScanned.filter(table => table !== 'graph_roots' && table !== 'data_gaps')).toEqual([])
    expect(mapping.scan.estimatedScanRows).toBeLessThanOrEqual(tableRowCount('data_gaps') + rootRows)

    const overview = await trace({ operation: 'overview', includeTests: true, limit: 20 })
    expect(overview.result.kind).toBe('overview')
    expect(overview.result.files).toBe(plan.totalCodeFiles)
    expect(overview.result.symbols).toBeGreaterThan(0)
    expect(overview.result.modules.length).toBeGreaterThan(0)
    expect(overview.result.modules.length).toBeLessThanOrEqual(overview.result.moduleTotal)
    expect(overview.result.hubs.length).toBeGreaterThan(0)
    expect(overview.result.hubs.length).toBeLessThanOrEqual(20)
    expect(overview.result.hubTotal).toBeGreaterThanOrEqual(overview.result.hubs.length)
    expect(overview.result.testMetadata).toBe(true)
    expect(overview.scan.planErrors).toEqual([])
    expect(overview.scan.tablesScanned.filter(table => !['nodes', 'edges', 'files', 'graph_roots'].includes(table))).toEqual([])
    const graphRows = tableRowCount('nodes') + tableRowCount('edges') + tableRowCount('files') + rootRows
    expect(overview.scan.estimatedScanRows).toBeLessThanOrEqual(graphRows)
    expect(overview.scan.fullScanPlans.filter(planText => /^SCAN (nodes|edges|files) /.test(planText)).every(planText => planText.includes('USING COVERING INDEX') || planText.includes('USING INDEX'))).toBe(true)
  })

  it('projects real query results to the public symbol shape and enforces the output budget', async () => {
    const raw = await trace({ operation: 'search', query: 'Unit', limit: 500 })
    expect(raw.result.kind).toBe('search')
    expect(Array.isArray(raw.result.nodes)).toBe(true)
    expect(raw.result.nodes.length).toBeGreaterThan(plan.webUnits)
    expect(raw.result.total).toBeGreaterThanOrEqual(raw.result.nodes.length)
    expect(typeof raw.result.truncated).toBe('boolean')
    const first = raw.result.nodes[0] as Any
    expect(typeof first.filePath).toBe('string')
    expect(typeof first.startLine).toBe('number')

    const projection = { maxDocstringChars: 400, maxSignatureChars: 300, includeDocstrings: false }
    const projected = {
      operation: 'search',
      project_path: fixture.workspace,
      symbols: raw.result.nodes.map((node: Any) => toSymbol(node as Parameters<typeof toSymbol>[0], projection)),
      total: raw.result.total,
      truncated: raw.result.truncated,
    }
    expect(projected.symbols.length).toBe(raw.result.nodes.length)
    const view = projected.symbols[0] as Any
    expect(typeof view.name).toBe('string')
    expect(typeof view.qualified_name).toBe('string')
    expect(typeof view.path).toBe('string')
    expect(typeof view.line).toBe('number')
    expect(typeof view.end_line).toBe('number')
    expect(typeof view.language).toBe('string')
    expect(typeof view.exported).toBe('boolean')
    expect(view).not.toHaveProperty('id')
    expect(view).not.toHaveProperty('filePath')
    expect(JSON.stringify(projected).length).toBeGreaterThan(OUTPUT_BUDGET_JSON_CHARS)

    const budgeted = applyOutputBudget(
      projected as unknown as Parameters<typeof applyOutputBudget>[0],
      { renderChars: OUTPUT_BUDGET_RENDER_CHARS, jsonChars: OUTPUT_BUDGET_JSON_CHARS },
    ) as Any
    expect(budgeted.operation).toBe('search')
    expect(budgeted.total).toBe(projected.total)
    expect(budgeted.symbols.length).toBeLessThan(projected.symbols.length)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.truncated_by).toBe('budget')
    expect(['render', 'json', 'both']).toContain(budgeted.budget_reason)
    expect(Array.isArray(budgeted.budget_omitted)).toBe(true)
    expect(budgeted.budget_omitted).toContain('symbols')
    expect(JSON.stringify(budgeted).length).toBeLessThanOrEqual(OUTPUT_BUDGET_JSON_CHARS)
    const rendered = renderCodegraph(budgeted as Parameters<typeof renderCodegraph>[0])
    expect(rendered.length).toBeLessThanOrEqual(OUTPUT_BUDGET_RENDER_CHARS)
  })
})
