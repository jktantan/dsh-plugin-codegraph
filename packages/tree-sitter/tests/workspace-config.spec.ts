import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { rootId, rootLabels, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import type { WalkConfig } from '../src/walk.ts'
import { writeProject } from './fixture.ts'
import { indexWorkspace } from '../src/workspace-index.ts'
import type { WorkspaceIndexInput, WorkspaceIndexRoot } from '../src/workspace-index.ts'

async function localFileSystem(): Promise<ParseCacheFileSystem> {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
}
const fs = await localFileSystem()
const WALK: WalkConfig = {
  exclude: ['node_modules', '.git', '.codegraph', '.structgraph'],
  respectGitignore: true, skipMinified: true, maxFileBytes: 2_000_000, maxFiles: 50_000,
  concurrency: 4, reuseParsedCache: true, cacheVerify: 'stat',
}

function workspaceRoots(paths: readonly string[]): WorkspaceIndexRoot[] {
  const refs = paths.map(path => ({ rootId: rootId(path), path }))
  const labels = rootLabels(refs)
  return refs.map((ref, position) => ({ ...ref, label: labels.get(ref.rootId) ?? ref.path, position }))
}
async function run(paths: readonly string[], overrides: Partial<WorkspaceIndexInput> = {}) {
  const store = await mkdtemp(join(tmpdir(), 'dsh-cg-ws-config-'))
  const roots = workspaceRoots(paths)
  const graphId = workspaceGraphId(roots.map(root => root.rootId))
  const report = await indexWorkspace({ graphId, storeDir: store, roots, config: WALK, fs, indexedAt: 1_700_000_000_000, ...overrides })
  return { report, store, roots, graphId, paths: workspaceGraphPaths(store, graphId) }
}
function all<T>(database: string, sql: string): T[] {
  const db = new DatabaseSync(database, { readOnly: true })
  try { return db.prepare(sql).all() as T[] } finally { db.close() }
}

const APP_YML = 'spring:\n  datasource:\n    url: jdbc:demo\n'
function java(name: string): string {
  return ['package demo;', 'import org.springframework.beans.factory.annotation.Value;', `public class ${name} {`, '  @Value("${spring.datasource.url}")', '  private String url;', '}', ''].join('\n')
}

describe('workspace Spring configuration (schema v5)', () => {
  it('keeps identical YAML keys and Java bindings isolated per root', async () => {
    const rootA = await writeProject({ 'src/main/resources/application.yml': APP_YML, 'src/UseA.java': java('UseA') })
    const rootB = await writeProject({ 'src/main/resources/application.yml': APP_YML, 'src/UseB.java': java('UseB') })
    const { paths, report } = await run([rootA, rootB])
    const idA = rootId(rootA)
    const idB = rootId(rootB)
    const sources = all<{ root_id: string; path: string }>(paths.database, 'SELECT root_id, path FROM config_sources ORDER BY root_id')
    expect(sources).toEqual([{ root_id: idA, path: 'src/main/resources/application.yml' }, { root_id: idB, path: 'src/main/resources/application.yml' }].sort((a, b) => a.root_id.localeCompare(b.root_id)))
    const keys = all<{ id: string; root_id: string; name: string; file_path: string }>(paths.database, "SELECT id, root_id, name, file_path FROM nodes WHERE kind = 'config_key' ORDER BY root_id")
    expect(keys).toHaveLength(2)
    expect(keys.map(key => key.id)).toEqual([`${idA}:config-key:"spring.datasource.url"`, `${idB}:config-key:"spring.datasource.url"`].sort())
    expect(new Set(keys.map(key => key.root_id))).toEqual(new Set([idA, idB]))
    const refs = all<{ root_id: string; source_node_id: string; target_node_id: string }>(paths.database, 'SELECT root_id, source_node_id, target_node_id FROM config_references ORDER BY root_id')
    expect(refs).toHaveLength(2)
    for (const ref of refs) {
      expect(ref.source_node_id.startsWith(`${ref.root_id}:`)).toBe(true)
      expect(ref.target_node_id).toBe(`${ref.root_id}:config-key:"spring.datasource.url"`)
    }
    const bindings = all<{ source: string; target: string }>(paths.database, "SELECT e.source, e.target FROM edges e JOIN nodes n ON n.id = e.target WHERE n.kind = 'config_key' AND e.provenance = 'spring-config'")
    expect(bindings).toHaveLength(2)
    for (const edge of bindings) expect(edge.source.split(':')[0]).toBe(edge.target.split(':')[0])
    const files = all<{ path: string }>(paths.database, 'SELECT path FROM files')
    expect(files.some(file => file.path.endsWith('.yml'))).toBe(false)
    expect(report.filesIndexed).toBe(2)
  })

  it('does not bind a Java consumer in one root to YAML in another root', async () => {
    const rootA = await writeProject({ 'src/main/resources/application.yml': APP_YML })
    const rootB = await writeProject({ 'src/UseB.java': java('UseB') })
    const { paths } = await run([rootA, rootB])
    const idB = rootId(rootB)
    const refs = all<{ root_id: string; target_node_id: string | null }>(paths.database, 'SELECT root_id, target_node_id FROM config_references')
    expect(refs).toEqual([{ root_id: idB, target_node_id: null }])
    expect(all(paths.database, "SELECT id FROM edges WHERE provenance = 'spring-config'")).toEqual([])
    const unmatched = all<{ root_id: string; lookup: string }>(paths.database, 'SELECT root_id, lookup FROM config_references')
    expect(unmatched[0]).toMatchObject({ root_id: idB, lookup: 'spring.datasource.url' })
  })

  it('attributes a nested root YAML source only to the deeper root', async () => {
    const rootA = await writeProject({ 'src/a.ts': 'export function a() { return 1 }\n', 'sub/src/main/resources/application.yml': APP_YML })
    const rootSub = join(rootA, 'sub')
    const { paths } = await run([rootA, rootSub])
    const sources = all<{ root_id: string; path: string }>(paths.database, 'SELECT root_id, path FROM config_sources')
    expect(sources).toEqual([{ root_id: rootId(rootSub), path: 'src/main/resources/application.yml' }])
    const keys = all<{ root_id: string }>(paths.database, "SELECT root_id FROM nodes WHERE kind = 'config_key'")
    expect(keys).toEqual([{ root_id: rootId(rootSub) }])
  })
})
