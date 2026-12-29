import { access, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphTreeSitter from '../src/index.ts'
import { graphPaths, workspaceStore, writeProject } from './fixture.ts'

const roots: string[] = []
const contexts: Context[] = []
const stores = new Map<string, string>()
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  for (const store of new Set(stores.values())) await rm(store, { recursive: true, force: true })
  stores.clear()
})

async function project(files: Record<string, string>): Promise<string> {
  const root = await writeProject(files)
  roots.push(root)
  stores.set(root, await workspaceStore())
  return root
}

async function index(root: string, config: Record<string, unknown> = {}, signal?: AbortSignal) {
  const store = stores.get(root)
  if (store === undefined) throw new Error('project store not created')
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Codegraph, { workspaceStoreDir: store })
  await ctx.plugin(LocalFileSystem, {})
  await ctx.plugin(CodegraphTreeSitter, { watch: false, engine: 'js', ...config })
  const report = await ctx.codegraph.index(root, signal)
  return { ctx, report }
}

function readDb(root: string): DatabaseSync {
  const store = stores.get(root)
  if (store === undefined) throw new Error('project store not created')
  return new DatabaseSync(graphPaths(root, store).database, { readOnly: true })
}

const JAVA = [
  'package demo;',
  'import org.springframework.beans.factory.annotation.Value;',
  'public class App {',
  '  @Value("${app.name}")',
  '  private String name;',
  '}',
].join('\n')

describe('Spring YAML configuration in the real indexer', () => {
  it('D-02 discovers start and imported YAML even when languages excludes yaml', async () => {
    const root = await project({
      'src/main/resources/application.yml': [
        'spring:',
        '  config:',
        '    import: file:./config/extra.yaml',
        'app:',
        '  name: demo',
      ].join('\n'),
      'config/extra.yaml': 'feature:\n  enabled: true\n',
      'src/App.java': JAVA,
    })
    const { report } = await index(root, { languages: ['typescript'] })
    expect(report.filesIndexed).toBe(0)
    const db = readDb(root)
    const definitions = db.prepare('SELECT key, file_path FROM config_definitions ORDER BY key, file_path').all()
    expect(definitions).toEqual([
      { key: 'app.name', file_path: 'src/main/resources/application.yml' },
      { key: 'feature.enabled', file_path: 'config/extra.yaml' },
    ])
    expect(db.prepare("SELECT count(*) AS c FROM nodes WHERE kind = 'config_key'").get()).toEqual({ c: 2 })
    expect(db.prepare('SELECT path FROM files').all()).toEqual([])
    db.close()
  })

  it('J-08 produces no Java bindings, unmatched references or binding gaps when Java is not indexed', async () => {
    const files = {
      'application.yml': 'app:\n  name: demo\n',
    }
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['languages', await project({ ...files, 'src/App.java': JAVA }), { languages: ['typescript'] }],
      ['exclude', await project({ ...files, 'generated/App.java': JAVA }), { exclude: ['generated'] }],
      ['gitignore', await project({ ...files, 'javasrc/App.java': JAVA, '.gitignore': 'javasrc/\n' }), { respectGitignore: true }],
    ]
    for (const [kind, root, config] of cases) {
      const { report } = await index(root, config)
      expect(report.filesIndexed, kind).toBe(0)
      const db = readDb(root)
      expect(db.prepare("SELECT count(*) AS c FROM config_definitions WHERE key = 'app.name'").get(), kind).toEqual({ c: 1 })
      expect(db.prepare('SELECT count(*) AS c FROM config_references').get(), kind).toEqual({ c: 0 })
      expect(db.prepare('SELECT count(*) AS c FROM config_gaps').get(), kind).toEqual({ c: 0 })
      expect(db.prepare('SELECT path FROM config_sources').all(), kind).toEqual([{ path: 'application.yml' }])
      db.close()
    }
  })

  it('E-03 never persists configuration values, comments or failing literals as graph text', async () => {
    const valueSentinel = 'SENTINEL_VALUE_4d61'
    const commentSentinel = 'SENTINEL_COMMENT_7a62'
    const blockSentinel = 'SENTINEL_BLOCK_8b63'
    const constantSentinel = 'SENTINEL_CONSTANT_9c64'
    const brokenSentinel = 'SENTINEL_BROKEN_0d65'
    const javaSentinelSource = [
      'package demo;',
      'import org.springframework.beans.factory.annotation.Value;',
      'public class App {',
      '  private static final String KEY = "' + constantSentinel + '";',
      '  @Value(KEY)',
      '  private String value;',
      '}',
    ].join('\n')
    const root = await project({
      'src/main/resources/application.yml': [
        '# ' + commentSentinel,
        'app:',
        '  name: ' + valueSentinel,
        '  description: |',
        '    ' + blockSentinel,
      ].join('\n') + '\n',
      'src/main/resources/application-broken.yml': [
        'broken: [' + brokenSentinel,
        'app:',
        '  name: never-read',
      ].join('\n'),
      'src/App.java': javaSentinelSource,
    })
    const { report } = await index(root)
    expect(report.filesIndexed).toBe(1)
    const db = readDb(root)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>
    for (const table of tables) {
      const rows = db.prepare('SELECT * FROM "' + table.name + '"').all()
      const text = JSON.stringify(rows)
      for (const sentinel of [valueSentinel, commentSentinel, blockSentinel, constantSentinel, brokenSentinel]) {
        expect(text, table.name + ' leaked ' + sentinel).not.toContain(sentinel)
      }
    }
    expect(db.prepare('SELECT path FROM files').all()).toEqual([{ path: 'src/App.java' }])
    expect(db.prepare('SELECT count(*) AS c FROM config_definitions').get()).toEqual({ c: 2 })
    db.close()
  })

  it('P-4 propagates a cancelled index signal before any graph is written', async () => {
    const root = await project({
      'application.yml': 'app:\n  name: demo\n',
      'src/App.java': JAVA,
    })
    const controller = new AbortController()
    controller.abort(new Error('cancelled before walk'))
    await expect(index(root, {}, controller.signal)).rejects.toThrow('the workspace index was aborted')
    const store = stores.get(root)!
    await expect(readFile(graphPaths(root, store).database)).rejects.toThrow()
    // A new graph never writes into the source root, not even an empty .codegraph directory.
    await expect(access(join(root, '.codegraph'))).rejects.toThrow()
  })
})
