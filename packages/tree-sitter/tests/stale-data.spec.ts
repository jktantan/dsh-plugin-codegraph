import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeRootPath, rootId, scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import { cleanStaleWorkspaceData, hasStaleWorkspaceData, probeStaleWorkspaceData } from '../src/stale-data.ts'
import { writeWorkspaceGraph } from '../src/schema-v5.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cg-stale-'))
  dirs.push(dir)
  return dir
}

async function writeValidUnifiedGraph(storeDir: string, scope: ReturnType<typeof scopeForRoots>, indexedAt = 500): Promise<string> {
  const paths = workspaceGraphPaths(storeDir, scope.graphId)
  await writeWorkspaceGraph(paths.database, {
    graphId: scope.graphId,
    roots: scope.roots.map((path, position) => ({
      rootId: rootId(path),
      path: normalizeRootPath(path),
      label: path.split('/').filter(Boolean).pop() ?? 'root',
      position,
      available: true,
    })),
    files: [], nodes: [], edges: [], unresolved: [], indexedAt,
  })
  await writeFile(paths.status, JSON.stringify({ indexedAt }))
  return paths.database
}

describe('stale workspace graph detection and cleanup', () => {
  it('reports no stale data for a valid unified graph matching the scope', async () => {
    const base = await tempDir()
    const root = join(base, 'root')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1\n')
    const scope = scopeForRoots([root], join(base, 'store'))
    await writeValidUnifiedGraph(scope.storeDir, scope)
    const report = probeStaleWorkspaceData(scope)
    expect(report).toEqual({ legacyDirectories: [], invalidUnifiedGraph: false, orphanSidecar: false })
    expect(hasStaleWorkspaceData(report)).toBe(false)
    await cleanStaleWorkspaceData(scope, report)
    expect(existsSync(workspaceGraphPaths(scope.storeDir, scope.graphId).database)).toBe(true)
  })

  it('finds both legacy graph directories and removes only generated data', async () => {
    const base = await tempDir()
    const root = join(base, 'root')
    const legacyV4 = join(root, '.codegraph')
    const legacyStruct = join(root, '.structgraph')
    await mkdir(legacyV4, { recursive: true })
    await mkdir(legacyStruct, { recursive: true })
    await writeFile(join(legacyV4, 'codegraph.db'), 'legacy')
    await writeFile(join(legacyStruct, 'structgraph.db'), 'legacy')
    await writeFile(join(root, 'keep.ts'), 'export const keep = 1\n')
    const scope = scopeForRoots([root], join(base, 'store'))
    const report = probeStaleWorkspaceData(scope)
    expect(report.legacyDirectories.map((path) => normalizeRootPath(path)).sort()).toEqual([normalizeRootPath(legacyV4), normalizeRootPath(legacyStruct)].sort())
    expect(hasStaleWorkspaceData(report)).toBe(true)
    await cleanStaleWorkspaceData(scope, report)
    expect(existsSync(legacyV4)).toBe(false)
    expect(existsSync(legacyStruct)).toBe(false)
    expect(await readFile(join(root, 'keep.ts'), 'utf8')).toBe('export const keep = 1\n')
  })

  it('flags a damaged unified database and an orphan status sidecar', async () => {
    const base = await tempDir()
    const root = join(base, 'root')
    await mkdir(root, { recursive: true })
    const scope = scopeForRoots([root], join(base, 'store'))
    const paths = workspaceGraphPaths(scope.storeDir, scope.graphId)
    await mkdir(paths.directory, { recursive: true })
    await mkdir(paths.cache, { recursive: true })
    await writeFile(join(paths.cache, 'extractions.json'), '{}')
    await writeFile(paths.database, 'not a sqlite database')
    await writeFile(paths.status, JSON.stringify({ indexedAt: 999 }))
    await writeFile(paths.failure, JSON.stringify({ failedAt: 1, message: 'old', source: 'auto' }))
    await writeFile(paths.manifest, '{}')
    await writeFile(paths.watchState, '{}')
    const invalid = probeStaleWorkspaceData(scope)
    expect(invalid).toMatchObject({ legacyDirectories: [], invalidUnifiedGraph: true, orphanSidecar: false })
    expect(hasStaleWorkspaceData(invalid)).toBe(true)
    await cleanStaleWorkspaceData(scope, invalid)
    expect(existsSync(paths.database)).toBe(false)
    expect(existsSync(paths.status)).toBe(false)
    expect(existsSync(paths.failure)).toBe(false)
    expect(existsSync(paths.manifest)).toBe(false)
    expect(existsSync(paths.watchState)).toBe(false)
    expect(existsSync(paths.cache)).toBe(false)

    await writeFile(paths.status, JSON.stringify({ indexedAt: 1000 }))
    const orphan = probeStaleWorkspaceData(scope)
    expect(orphan).toMatchObject({ invalidUnifiedGraph: false, orphanSidecar: true })
    await cleanStaleWorkspaceData(scope, orphan)
    expect(existsSync(paths.status)).toBe(false)
  })

  it('rejects a valid v5 database built for a different graph or root set', async () => {
    const base = await tempDir()
    const root = join(base, 'root')
    await mkdir(root, { recursive: true })
    const scope = scopeForRoots([root], join(base, 'store'))
    const paths = workspaceGraphPaths(scope.storeDir, scope.graphId)
    await mkdir(paths.directory, { recursive: true })
    await writeWorkspaceGraph(paths.database, {
      graphId: 'g-00000000000000000000000000000000',
      roots: [{ rootId: rootId(root), path: normalizeRootPath(root), label: 'root', position: 0, available: true }],
      files: [], nodes: [], edges: [], unresolved: [], indexedAt: 100,
    })
    const report = probeStaleWorkspaceData(scope)
    expect(report).toMatchObject({ invalidUnifiedGraph: true, orphanSidecar: false })
    expect(hasStaleWorkspaceData(report)).toBe(true)
  })
})
