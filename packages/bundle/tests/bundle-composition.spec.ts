import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as BundleHost from '../lib/host.js'

const BUNDLE = '@jktantan/dsh-plugin-codegraph'
const TREE_SITTER = '@jktantan/dsh-plugin-codegraph-tree-sitter'
const CHILDREN = [
  '@jktantan/dsh-plugin-codegraph-service',
  '@jktantan/dsh-plugin-codegraph-sqlite',
  TREE_SITTER,
  '@jktantan/dsh-plugin-codegraph-tool',
  '@jktantan/dsh-plugin-codegraph-panel',
]
const ROWS = [
  { id: 'codegraph-root', name: BUNDLE },
  { id: 'codegraph', name: CHILDREN[0] },
  { id: 'codegraph-sqlite', name: CHILDREN[1] },
  { id: 'codegraph-tree-sitter', name: CHILDREN[2] },
  { id: 'codegraph-tool', name: CHILDREN[3] },
  { id: 'codegraph-panel', name: CHILDREN[4] },
]
const CHILD_META = [
  { name: CHILDREN[0], dir: 'service', titles: { en: 'Codegraph Service', zh: '代码图谱服务' } },
  { name: CHILDREN[1], dir: 'sqlite', titles: { en: 'Codegraph SQLite Store', zh: '代码图谱 SQLite 存储' } },
  { name: CHILDREN[2], dir: 'tree-sitter', titles: { en: 'Codegraph Tree-sitter Indexer', zh: '代码图谱 Tree-sitter 索引器' } },
  { name: CHILDREN[3], dir: 'tool', titles: { en: 'Codegraph Tools', zh: '代码图谱工具' } },
  { name: CHILDREN[4], dir: 'panel', titles: { en: 'Codegraph Panel', zh: '代码图谱面板' } },
]

function readPatchRows() {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  return [...patch.matchAll(/^\s*- id:\s*(\S+)\s*\n\s*name:\s*'([^']+)'/gm)]
    .map(match => ({ id: match[1]!, name: match[2]! }))
}

let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
})

describe('codegraph bundle composition', () => {
  it('mounts every patch row as a real plugin while the root anchor stays loaded', async () => {
    const rows = readPatchRows()
    expect(rows).toEqual(ROWS)
    const ran: string[] = []
    const modules = new Map<string, any>([
      [BUNDLE, BundleHost],
      ...CHILDREN.map(name => [name, { name, apply: () => { ran.push(name) } }] as const),
    ])
    context = new Context()
    await context.plugin(Loader)
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        const module = modules.get(specifier)
        if (module === undefined) throw new Error('unexpected import: ' + specifier)
        return module
      },
    } as unknown as typeof context.loader.internal

    // The profile composes the bundle patch into ordinary loader rows. Each
    // row gets its own entry, so the plugin list can show and toggle each one.
    // The runtime loader accepts a row id here even though its public helper type omits it.
    const createEntry = context.loader.create.bind(context.loader) as (options: { id: string; name: string }) => Promise<string>
    for (const row of rows) await createEntry({ id: row.id, name: row.name })
    await context.loader.await()

    const entries = [...context.loader.entries()]
    expect(entries.map(entry => ({ id: entry.options.id, name: entry.options.name }))).toEqual(ROWS)
    expect([...ran].sort()).toEqual([...CHILDREN].sort())
    // FiberState.active is 2 in the Cordis version this repository tests against.
    expect(entries.map(entry => entry.fiber?.state)).toEqual([2, 2, 2, 2, 2, 2])

    // The no-op root anchor is what DSH Plugin Hub matches by bundle name.
    // It must not own a Group: the five plugins are the patch rows themselves.
    const root = context.loader.resolve('codegraph-root')
    expect(root.options.name).toBe(BUNDLE)
    expect(root.subgroup).toBeUndefined()
    expect(root.fiber?.state).toBe(2)

    // Toggle one child by its row id, the way the profile/Hub does. Its fiber
    // is disposed, the other five entries stay active, and the root entry still
    // carries the bundle name Hub looks for.
    const treeSitter = context.loader.resolve('codegraph-tree-sitter')
    const ranBeforeDisable = [...ran]
    await treeSitter.update({ disabled: true }, false, true)
    await context.loader.await()
    expect(treeSitter.disabled).toBe(true)
    expect(treeSitter.fiber?.state).toBe(4)
    expect(ran).toEqual(ranBeforeDisable)
    expect(context.loader.resolve('codegraph-root').fiber?.state).toBe(2)
    expect(context.loader.resolve('codegraph-root').options.name).toBe(BUNDLE)
    for (const id of ['codegraph', 'codegraph-sqlite', 'codegraph-tool', 'codegraph-panel']) {
      expect(context.loader.resolve(id).fiber?.state).toBe(2)
    }

    // Re-enabling the same row creates a fresh active fiber for that child only.
    await treeSitter.update({ disabled: false }, false, true)
    await context.loader.await()
    expect(treeSitter.disabled).toBe(false)
    expect(treeSitter.fiber?.state).toBe(2)
    expect(ran).toEqual([...ranBeforeDisable, TREE_SITTER])
    expect(context.loader.resolve('codegraph-root').fiber?.state).toBe(2)
  })

  it('ships the root anchor and five independent scoped plugin rows', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(manifest.name).toBe(BUNDLE)
    expect(manifest.main).toBe('./lib/host.js')
    expect(manifest.exports['.']).toBe('./lib/host.js')
    expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.files).toContain('lib/**/*.js')
    expect(manifest.files).toContain('locale/*.json')
    expect(manifest.files).toContain('docs/**/*.md')
    expect(manifest.peerDependencies).toBeUndefined()
    expect(typeof BundleHost.apply).toBe('function')
    expect(readPatchRows()).toEqual(ROWS)
  })

  it('ships exported bilingual metadata for every child row, not just the bundle root', () => {
    for (const child of CHILD_META) {
      const manifest = JSON.parse(readFileSync(new URL(`../../${child.dir}/package.json`, import.meta.url), 'utf8'))
      expect(manifest.name).toBe(child.name)
      expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
      expect(manifest.files).toContain('locale/*.json')
      for (const locale of ['en', 'zh'] as const) {
        const entry = JSON.parse(readFileSync(new URL(`../../${child.dir}/locale/${locale}.json`, import.meta.url), 'utf8'))
        expect(entry.meta.title).toBe(child.titles[locale])
        expect(entry.meta.title).not.toBe(manifest.name)
        expect(typeof entry.meta.description).toBe('string')
        expect(entry.meta.description.length).toBeGreaterThan(20)
        expect(entry.meta.description).not.toContain(manifest.name)
      }
    }
  })

  it.each([
    ['en', 'Codegraph', 'docs/DETAIL.md'],
    ['zh', '代码图谱', 'docs/DETAIL.zh.md'],
  ])('ships valid %s locale metadata and its relative detail document', (locale, title, detailPath) => {
    const entry = JSON.parse(readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8'))
    expect(entry.meta.title).toBe(title)
    expect(typeof entry.meta.description).toBe('string')
    expect(entry.meta.description.length).toBeGreaterThan(20)
    expect(entry.meta.detail).toBe(detailPath)
    // 与官方 plugin-detail 的 detailPath 校验保持一致：包内相对 Markdown 路径。
    expect(entry.meta.detail).not.toContain('\\')
    expect(entry.meta.detail).not.toMatch(/^[A-Za-z][A-Za-z0-9+.-]*:|^\//)
    expect(entry.meta.detail).toMatch(/\.(md|markdown)$/i)
    const segments = entry.meta.detail.split('/')
    expect(segments.length).toBeGreaterThan(1)
    for (const segment of segments) {
      expect(segment).not.toBe('')
      expect(segment).not.toBe('.')
      expect(segment).not.toBe('..')
    }
    const markdown = readFileSync(new URL(`../${entry.meta.detail}`, import.meta.url), 'utf8')
    expect(markdown).toContain('codegraph_index')
    expect(markdown).toContain('.codegraph/')
    expect(markdown).toContain('`codegraph`')
  })
})
